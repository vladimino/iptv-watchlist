// AIR-1090 (ADR 0293): the Film and Person actions of admin_preview / admin_execute. Each one calls the writer behind the Admin route of the same action (filmTitleApply, filmMetaExecute, adminOwnerEditor),
// never the route and its browser checks. None of these writers issues an expiring confirmation, so the framework issues it; `applied` answers true only on a durable record of THIS confirmation's execution.
const text=max=>({type:'string',minLength:1,maxLength:max});
const count={type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER};
const ids=max=>({type:'array',minItems:1,maxItems:max,items:text(300)});
const properties={
 canonicalFilmId:text(200),titleValue:text(200),titleMode:{type:'string',enum:['alias','manual']},titleEffect:{type:'string',enum:['promote','add_alias']},titleBasis:text(500),titleVersion:text(200),
 catalogOperation:{type:'string',enum:['remove','restore']},
 metaOperation:{type:'string',enum:['set','lock','release','revert','refresh']},metaField:text(40),metaValue:text(8000),historyRef:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},expectedRevision:count,expectedRows:{type:'array',minItems:1,maxItems:10,items:{type:'object'}},
 personId:text(300),revision:count,ownerOperation:{type:'string',enum:['prefer','add_alias','reject','reverse','detach']},ownerValue:text(200),recordId:text(300),keyScheme:text(40),recordIds:ids(200),
 personIds:ids(50),revisions:{type:'object'},mergeId:text(200),
};
const register=spec=>mcpAdminAction({properties,...spec});
const refuse=(refusal,status=409,extra={})=>Response.json({error:refusal,refusal,...extra},{status});
// A writer's refusal keeps its body; `refusal` is added so every action refuses in one shape.
const asRefusal=async response=>{const body=await response.json();return Response.json({...body,refusal:body.refusal??body.reason??body.error},{status:response.ok?409:response.status});};
const capability=(id,kind,writes)=>({id,version:1,subjectKinds:[kind],healthActionCode:id,budget:{maxRecords:1,maxWritesPerRecord:writes},compensation:{kind:'manual'}});
const scope=(kind,id,version,details,pin)=>({pin,subject:{kind,id},records:[{id,version}],details});
const pinned=async(prefix,value)=>prefix+'.'+(await adminDigest(JSON.stringify(value))).slice(0,32);

// ---- Film title review (owner-reviews, compare-and-swap on the title version, replay by requestId) ----
const titleSubject=async(filmId,env)=>{
 let found;
 try{found=await adminReviewSubject(env,{filmId});}
 catch(error){const code=error?.code==='programme_unavailable'||error?.code==='published_epg_unavailable'?'programme_unavailable':'storage_unavailable';return refuse(code,503);}
 if(found.state==='ambiguous')return refuse('ambiguous_review_subject');
 return found.state==='member'?found.record:refuse('missing_film',404);
};
const titleRead=async({canonicalFilmId},env)=>{const film=await titleSubject(canonicalFilmId,env);return film instanceof Response?asRefusal(film):Response.json({filmId:canonicalFilmId,titleReview:titleReviewState(film)});};
const titleCommand=(args,film,requestId)=>({filmId:film.id,requestId,mode:args.titleMode,value:args.titleValue,expectedVersion:args.titleVersion,...(args.titleBasis===undefined?{}:{basis:args.titleBasis}),...(args.titleEffect===undefined?{}:{effect:args.titleEffect})});
register({
 name:'film_title_review',summary:'set the preferred Russian title of one Film or add a variant; titleVersion is the one preview returned',
 preview:{required:['canonicalFilmId'],read:titleRead},
 confirm:{required:['canonicalFilmId','titleValue','titleMode','titleVersion'],optional:['titleEffect','titleBasis']},
 capability:capability('film_title_review','film',2),
 async observe(args,env){
  const film=await titleSubject(args.canonicalFilmId,env);
  if(film instanceof Response)return asRefusal(film);
  // A requestId that is already in the audit belongs to another execution: a confirmation must never inherit it.
  if((film.titleReviews||[]).some(review=>review.requestId===args.idempotencyKey))return refuse('idempotency_conflict');
  const planned=applyTitleReview(film,titleCommand(args,film,args.idempotencyKey),new Date().toISOString());
  if(!planned.ok)return refuse(planned.reason,filmTitleStatus(planned.reason),filmTitleError(planned));
  if(!planned.changed)return refuse('no_change',409,{reason:planned.reason??null});
  return scope('film',args.canonicalFilmId,args.titleVersion,{titleReview:titleReviewState(film),after:titleReviewState(planned.film).preferred,review:planned.review},await pinned('title',[args.titleVersion,args.titleValue,args.titleMode,args.titleEffect??null,args.titleBasis??null]));
 },
 async applied(stored,env){
  const film=await titleSubject(stored.args.canonicalFilmId,env);
  return !(film instanceof Response)&&(film.titleReviews||[]).some(review=>review.requestId===stored.confirmation.idempotencyKey);
 },
 async run(confirmation,env,stored){
  const film=await titleSubject(stored.args.canonicalFilmId,env);
  if(film instanceof Response)return asRefusal(film);
  const response=await filmTitleApply(env,film.storedId,titleCommand(stored.args,film,confirmation.idempotencyKey));
  return response.ok?response:asRefusal(response);
 },
 readback:(confirmation,env,stored)=>titleRead(stored.args,env),
});

// ---- Film metadata (ADR 0214): the route's command, whose requestId is the idempotency key; its command row is the receipt ----
const metaRead=async({canonicalFilmId},env)=>{
 if(!env.DB)return refuse('unavailable',503);
 try{const view=await filmMetaRead(env,canonicalFilmId,{history:{cursor:null}});return view.found?Response.json(view):refuse('not_found',404);}
 catch(error){return error?.code==='film_person_invalid'?refuse('not_found',404):refuse('unavailable',503);}
};
// -> the route's command body, or null when metaValue is not JSON.
const metaBody=(args,requestId)=>{
 const body={action:args.metaOperation,requestId,expectedRevision:args.expectedRevision};
 if(args.metaField!==undefined)body.field=args.metaField;
 if(args.historyRef!==undefined)body.historyRef=args.historyRef;
 if(args.expectedRows!==undefined)body.expectedRows=args.expectedRows;
 if(args.metaValue!==undefined)try{body.value=JSON.parse(args.metaValue);}catch{return null;}
 return body;
};
const metaRecorded=async(env,requestId)=>(await filmMetaCommandRow(env.DB,requestId));
register({
 name:'film_metadata',summary:'set, lock, release, revert or refresh the metadata of one Film (metaValue is JSON text; expectedRevision is the preview revision; refresh takes the core rows of the preview as expectedRows)',
 preview:{required:['canonicalFilmId'],read:metaRead},
 confirm:{required:['canonicalFilmId','metaOperation','expectedRevision'],optional:['metaField','metaValue','historyRef','expectedRows']},
 capability:capability('film_metadata','film',10),
 async observe(args,env){
  const body=metaBody(args,args.idempotencyKey);
  if(!body)return refuse('invalid_value',400);
  const command=filmMetaRequest(body);
  if(command.error)return refuse(command.error,400);
  if(!env.DB)return refuse('unavailable',503);
  const recorded=await metaRecorded(env,args.idempotencyKey);
  if(recorded.absent)return refuse('schema_absent');
  if(recorded.row)return refuse('idempotency_conflict');
  const control=await FilmMetadataProvenance.readControl(env.DB);
  if(control===null)return refuse('schema_absent');
  if(control.mode==='off')return refuse('provenance_off');
  const response=await metaRead(args,env),view=await response.json();
  if(!response.ok)return Response.json(view,{status:response.status});
  if(view.redirectedTo)return refuse('redirected',409,{redirectedTo:view.redirectedTo});
  if(view.revision!==args.expectedRevision)return refuse('stale_revision',409,{revision:view.revision});
  const digest=filmMetaDigest(args.canonicalFilmId,command);
  return scope('film',args.canonicalFilmId,String(view.revision),{command,current:command.field?view.fields[command.field]:null,locks:view.locks,c1:command.action==='refresh'?view.c1?.rows??null:undefined},'meta.'+digest.slice(0,32));
 },
 async applied(stored,env){
  const command=filmMetaRequest(metaBody(stored.args,stored.confirmation.idempotencyKey)),recorded=await metaRecorded(env,stored.confirmation.idempotencyKey);
  return Boolean(recorded.row)&&recorded.row.command_digest===filmMetaDigest(stored.args.canonicalFilmId,command);
 },
 async run(confirmation,env,stored){
  const response=await filmMetaExecute(env,stored.args.canonicalFilmId,metaBody(stored.args,confirmation.idempotencyKey));
  return response.ok?response:asRefusal(response);
 },
 readback:(confirmation,env,stored)=>metaRead(stored.args,env),
});

// ---- «Убрать из каталога» / restore (ADR 0311): the writer of the Admin card; the idempotency key is the decision's request id, so its row is the receipt ----
const catalogRead=async({canonicalFilmId},env)=>{
 try{
  const state=await FilmRemovalOwner.readFilmRemovalState(env,canonicalFilmId);
  if(state.state==='absent')return refuse('not_found',404);
  if(state.state==='unavailable')return refuse('schema_absent');
  return Response.json({filmId:canonicalFilmId,...state,...(state.state==='live'?{removal:await FilmRemovalOwner.previewFilmRemoval(env,canonicalFilmId)}:{})});
 }catch(error){return error?.code==='film_person_invalid'?refuse('not_found',404):refuse('unavailable',503);}
};
register({
 name:'film_catalog',summary:'remove one Film from the catalogue (it is hidden, not deleted) or restore it; refused while it holds a rating, a viewing, a Watchlist membership or «Особо жду»',
 preview:{required:['canonicalFilmId'],read:catalogRead},
 confirm:{required:['canonicalFilmId','catalogOperation']},
 capability:capability('film_catalog','film',4),
 async observe(args,env){
  const response=await catalogRead(args,env),view=await response.json();
  if(!response.ok)return Response.json(view,{status:response.status});
  if(view.state==='merged')return refuse('redirected',409,{redirectedTo:view.to});
  const wanted=args.catalogOperation==='remove'?'live':'removed';
  if(view.state!==wanted)return refuse('no_change');
  if(view.removal?.result==='refused')return refuse('has_owner_facts',409,{reasons:view.removal.reasons});
  return scope('film',args.canonicalFilmId,view.state,view,await pinned('catalog',[args.catalogOperation,view.state,view.removedAt??null]));
 },
 async applied(stored,env){
  return Boolean(await env.DB.prepare('SELECT 1 AS x FROM film_catalog_removal_decision WHERE request_id=?').bind(stored.confirmation.idempotencyKey).first());
 },
 async run(confirmation,env,stored){
  const {canonicalFilmId,catalogOperation}=stored.args,remove=catalogOperation==='remove';
  // A repeat of this confirmation answers its own receipt and writes nothing, whatever happened since.
  if(await this.applied(stored,env))return Response.json({result:remove?'removed':'restored',idempotent:true});
  const answer=await (remove?FilmRemovalOwner.removeFilm:FilmRemovalOwner.restoreFilm)(env,canonicalFilmId,{origin:'mcp',requestId:confirmation.idempotencyKey});
  return answer.result===(remove?'removed':'restored')?Response.json(answer):refuse(answer.result==='refused'?'has_owner_facts':answer.result,409,answer.reasons?{reasons:answer.reasons}:{});
 },
 readback:(confirmation,env,stored)=>catalogRead(stored.args,env),
});

// ---- Person owner commands, merge and undo (ADR 0270): adminOwnerEditor is the scope gate, the typed statuses and the two-step writer of the Admin card ----
const editor=async(env,personId,command)=>{const response=await adminOwnerEditor(env,personId,{personId,...command});return response.ok?response:asRefusal(response);};
const ownerInput=args=>{
 const input={action:args.ownerOperation,personId:args.personId,revision:args.revision};
 if(args.recordIds!==undefined)input.recordIds=args.recordIds;
 if(args.recordId!==undefined)input.recordId=args.recordId;
 if(args.keyScheme!==undefined)input.scheme=args.keyScheme;
 if(args.ownerValue!==undefined)input.value=args.ownerValue;
 return input;
};
const mergeInput=args=>({action:'merge',personIds:args.personIds,revisions:args.revisions});
const undoInput=args=>({action:'undo',personId:args.personId,revision:args.revision,mergeId:args.mergeId});
const personOf=input=>input.action==='merge'?String(input.personIds?.[0]):input.personId;
const ledger=(personId,env)=>editor(env,personId,{ownerLedger:true});
const PROVEN=['applied','replayed','noop'];
const personAction=({name,summary,preview,confirm,input,read})=>register({
 name,summary,preview:{...preview,read:read??((args,env)=>editor(env,personOf(input(args)),{ownerPreview:input(args)}))},confirm,
 capability:capability(name,'person',10),
 async observe(args,env){
  const command=input(args),personId=personOf(command),response=await editor(env,personId,{ownerPreview:command});
  if(!response.ok)return response;
  const {preview:planned}=await response.json();
  return scope('person',personId,planned.digest,planned,planned.digest);
 },
 // The command id is a digest of the input alone, so the same stored effect can come from the Admin card: only the framework's own execution mark proves this confirmation ran.
 applied:stored=>Boolean(stored.executedAt),
 async run(confirmation,env,stored){
  const command=input(stored.args),response=await editor(env,personOf(command),{ownerConfirm:{input:command,digest:confirmation.pin}});
  if(!response.ok)return response;
  const body=await response.json();
  // The framework marks every success as executed, and the mark lets an expired confirmation run again. So only a proven outcome is a success: `skipped` (route closed), `unknown`, `pending`,
  // `abandoned`, `absent` or anything new is a refusal, or this confirmation could write after its expiry.
  const state=body.result?.state;
  return PROVEN.includes(state)?Response.json(body):refuse(state==='skipped'?'writer_not_open':'not_proven',409,{result:body.result??null});
 },
 readback:(confirmation,env,stored)=>ledger(personOf(input(stored.args)),env),
});
personAction({
 name:'person_owner_command',summary:'prefer a name, add a name variant, reject or restore a key row, or detach records of one Person',
 input:ownerInput,
 preview:{required:['personId','ownerOperation','revision'],optional:['ownerValue','recordId','keyScheme','recordIds']},
 confirm:{required:['personId','ownerOperation','revision'],optional:['ownerValue','recordId','keyScheme','recordIds']},
});
personAction({
 name:'person_merge',summary:'merge Persons who are the same human (revisions is {personId: revision})',
 input:mergeInput,
 preview:{required:['personIds','revisions']},confirm:{required:['personIds','revisions']},
});
personAction({
 name:'person_merge_undo',summary:'undo one merge a Person survived (preview with personId alone lists the merges)',
 input:undoInput,
 preview:{required:['personId'],optional:['revision','mergeId']},confirm:{required:['personId','revision','mergeId']},
 read:(args,env)=>args.mergeId===undefined?ledger(args.personId,env):editor(env,args.personId,{ownerPreview:undoInput(args)}),
});
