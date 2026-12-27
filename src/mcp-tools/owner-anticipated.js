// AIR-1124 (ADR 0285, ADR 0293): «Особо жду» on /mcp/site. The read is the list of GET /api/anticipated (`listAnticipated`, the one active predicate); the write is the `anticipated_bell`
// action (a list of Films, all or nothing) of admin_preview / admin_execute over the writer and Events of POST /api/anticipated (`setAnticipationsVisible`). No second reader or writer. Unavailable is never an empty list.
const PAGE_DEFAULT=20,PAGE_MAX=50;
const anticipatedAnswer=(body,isError=false)=>({result:{content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})}});

const titlesOf=async(env,ids)=>{try{return (await CanonicalReadModel.displayTitles(env,ids)).titles;}catch{return new Map();}};
async function anticipatedGet(args,{env}){
 const limit=args.limit??PAGE_DEFAULT,offset=args.offset??0;
 if(!Number.isInteger(limit)||limit<1||limit>PAGE_MAX||!Number.isInteger(offset)||offset<0)return anticipatedAnswer({error:'invalid_arguments'},true);
 try{
  const items=await FilmAnticipation.listAnticipated(env),page=items.slice(offset,offset+limit);
  const titles=page.length?await titlesOf(env,page.map(item=>item.filmId)):new Map();
  const films=[];
  for(const item of page){
   const facts=await AnticipationEvents.readAnticipationFilmFacts(env,item.filmId);
   films.push({...item,title:titles.get(item.filmId)?.value??null,originalTitle:facts.originalTitle,year:facts.year});
  }
  return anticipatedAnswer({contract:FilmAnticipation.ANTICIPATION_CONTRACT,total:items.length,films,nextOffset:offset+page.length<items.length?offset+page.length:null});
 }catch(error){logAnticipatedFault('mcp_read',error);return anticipatedAnswer({error:'anticipated_unavailable'},true);}
}

mcpPublish('/mcp/site',{instructions:'anticipated_get lists the active «Особо жду» subscriptions; the bell is set or cleared by the admin action anticipated_bell.',tools:[
 {definition:{name:'anticipated_get',title:'«Особо жду»',description:'The Films the owner subscribed to with the «Особо жду» bell, oldest first, active subscriptions only. An error means unknown, never none. At most '+PAGE_MAX+' Films a page: pass nextOffset back as offset.',
   inputSchema:{type:'object',properties:{limit:{type:'integer'},offset:{type:'integer'}},additionalProperties:false},annotations:MCP_READ},handler:anticipatedGet},
]});

// ---- the bell ----
const bellRefuse=(refusal,status=409,extra={})=>Response.json({error:refusal,refusal,...extra},{status});
const bellUnavailable=(stage,error)=>{logAnticipatedFault(stage,error);return bellRefuse('anticipated_unavailable',503);};
// Every changed Film costs about 35 D1 statements in one run, batched ones included, (identity, title, Event batch, read back) and D1 allows 1000 queries an invocation, so the list is far shorter than the channel lists.
const BELL_LIST_MAX=25;
const bellFilmIds={type:'array',minItems:1,maxItems:BELL_LIST_MAX,items:{type:'string',minLength:1,maxLength:300}};
const bellChangeList={type:'array',minItems:1,maxItems:BELL_LIST_MAX,items:{type:'object',properties:{bellFilmId:{type:'string'},value:{type:'string',enum:['on','off']}},required:['bellFilmId','value'],additionalProperties:false}};
// -> {films:[{bellFilmId,found,filmId,anticipated,subscribedAt}]} in the asked order, or {error}. The identity reads and refusals are those of POST /api/anticipated; one unresolved Film refuses the list.
async function bellSubjects(env,ids){
 try{
  const resolved=[];
  for(const bellFilmId of ids){
   const found=await FilmAggregateResolver.resolveFilmIdentity(env,bellFilmId,{seed:{specs:[]}});
   if(found.verdict==='invalid')return {error:bellRefuse('invalid_request',400,{bellFilmId})};
   if(found.verdict==='unavailable')return {error:bellUnavailable('resolve',{code:found.reason})};
   if(found.verdict!=='found'&&found.verdict!=='redirected')return {error:bellRefuse('film_not_in_catalog',409,{bellFilmId})};
   // ADR 0311: the owner action answers not found for a removed Film (a subscription cannot exist at removal).
   if(found.removed)return {error:bellRefuse('film_not_in_catalog',409,{bellFilmId})};
   resolved.push({bellFilmId,found,filmId:found.filmId});
  }
  if(new Set(resolved.map(item=>item.filmId)).size!==resolved.length)return {error:bellRefuse('duplicate_film',400)};
  // The list read refuses an unreadable table or Diary domain: a state that cannot be listed is not previewed.
  const active=new Map((await FilmAnticipation.listAnticipated(env)).map(item=>[item.filmId,item.subscribedAt]));
  return {films:resolved.map(item=>({...item,anticipated:active.has(item.filmId),subscribedAt:active.get(item.filmId)??null}))};
 }catch(error){return {error:bellUnavailable('mcp_subject',error)};}
}
const bellRow=({bellFilmId,filmId,anticipated,subscribedAt})=>({bellFilmId,filmId,anticipated,subscribedAt});
const bellRead=async(ids,env)=>{const {error,films}=await bellSubjects(env,ids);return error||Response.json({films:films.map(bellRow)});};
const bellStateVersion=state=>state.anticipated?'on:'+state.subscribedAt:'off';
// -> {changes:[{bellFilmId,value}]} or {error}. The entry keys are closed here: the argument check of the framework does not look inside an entry.
const bellEntries=entries=>entries.every(entry=>Object.keys(entry).sort().join(',')==='bellFilmId,value'&&typeof entry.bellFilmId==='string'&&entry.bellFilmId&&entry.bellFilmId.length<=300&&(entry.value==='on'||entry.value==='off'))
 ?{changes:entries}:{error:bellRefuse('invalid_change',400)};
const bellSplit=(changes,films)=>{
 const moves=films.map((film,index)=>film.anticipated!==(changes[index].value==='on'));
 return {changedFilmIds:films.filter((film,index)=>moves[index]).map(film=>film.filmId),unchangedFilmIds:films.filter((film,index)=>!moves[index]).map(film=>film.filmId)};
};
mcpAdminAction({
 name:'anticipated_bell',summary:'set or clear the «Особо жду» bell of up to '+BELL_LIST_MAX+' Films at once, all or nothing (bellFilmId is tmdb_<n>, film:<id> or a Letterboxd id); preview reads the current bells, confirm takes bellChanges [{bellFilmId, value "on" or "off"}]',
 properties:{bellFilmIds,bellChanges:bellChangeList},
 preview:{required:['bellFilmIds'],read:({bellFilmIds:ids},env)=>bellRead(ids,env)},
 confirm:{required:['bellChanges']},
 capability:{id:'anticipated_bell',version:2,subjectKinds:['film'],healthActionCode:'anticipated_bell',budget:{maxRecords:1,maxWritesPerRecord:5},compensation:{kind:'manual'}},
 async observe({bellChanges},env){
  const input=bellEntries(bellChanges);
  if(input.error)return input.error;
  const {error,films}=await bellSubjects(env,input.changes.map(change=>change.bellFilmId));
  if(error)return error;
  const held=films.map(film=>({filmId:film.filmId,version:bellStateVersion(film)}));
  const digest=await adminDigest(JSON.stringify([held,input.changes.map(change=>change.value)]));
  return {pin:'bell.'+digest.slice(0,32),subject:{kind:'film',id:'films'},records:[{id:'films',version:digest}],details:{films:films.map(bellRow),...bellSplit(input.changes,films)},state:held};
 },
 applied:stored=>Boolean(stored.executedAt),
 async run(confirmation,env,stored){
  // A confirmation of the earlier single-Film contract has no list; it expires within ten minutes of the deploy.
  const changes=stored.args.bellChanges;
  if(!changes)return bellRefuse('confirmation_mismatch');
  // An executed confirmation is only replayed: writing again would undo a later change of the owner.
  if(stored.executedAt)return Response.json({ok:true,outcome:'applied',replayed:true});
  const {error,films}=await bellSubjects(env,changes.map(change=>change.bellFilmId));
  if(error)return error;
  // A merge that moved a Film, or a bell that moved since the confirmation and is not already as asked, refuses the whole list.
  const stale=films.filter((film,index)=>film.filmId!==stored.state[index].filmId||film.anticipated!==(changes[index].value==='on')&&bellStateVersion(film)!==stored.state[index].version);
  if(stale.length)return bellRefuse('state_changed',409,{bellFilmIds:stale.map(film=>film.bellFilmId)});
  const answer=bellSplit(changes,films);
  try{await AnticipationEvents.setAnticipationsVisible(env,films.map((film,index)=>({filmId:film.filmId,anticipated:changes[index].value==='on',describe:()=>anticipationEventFilm(env,film.found)})));}
  catch(error){return bellUnavailable('write',error);}
  return Response.json({ok:true,outcome:answer.changedFilmIds.length?'applied':'noop',...answer});
 },
 readback:(confirmation,env,stored)=>bellRead((stored.args.bellChanges||[]).map(change=>change.bellFilmId),env),
});
