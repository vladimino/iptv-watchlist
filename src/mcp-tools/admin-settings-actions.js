// AIR-1091 (ADR 0293): the channel, Catalog Enrichment, identity-work and lid re-check actions of admin_preview / admin_execute. Each one calls the function behind the Admin route of the same
// action (src/admin/channels.js, settings.js, identity-owner-action.js, lid-recheck.js), never the route and its browser checks. The publication already verified the configured owner.
// Not here: a playlist that does not fit the 64 KiB request, every step that uploads the Letterboxd ZIP, and the identity steps of the archive flow that ADR 0292 retires.
const text=max=>({type:'string',minLength:1,maxLength:max});
const objects=max=>({type:'array',maxItems:max,items:{type:'object'}});
const properties={
 groups:objects(100),entries:objects(4000),sourceSha256:{type:'string',pattern:'^[0-9a-f]{64}$'},expectedRevision:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},
 channelId:text(200),policy:{type:'string',enum:['deny_all','discover','known_only','']},categoryKey:{type:'string',maxLength:160},note:{type:'string',maxLength:500},
 enrichmentControl:{type:'string',enum:['pause','resume']},enrichmentFilmId:{type:'string',pattern:'^film:[A-Za-z0-9:._-]{1,190}$'},enrichmentPart:{type:'string',enum:['core','credits','localization']},
 enrichmentSource:{type:'string',enum:['letterboxd','tmdb','wikidata']},enrichmentRows:objects(60),personExecutor:{type:'string',enum:['on','off']},
 lane:{type:'string',enum:['diary_identity','diary_backlog','watchlist_admission']},lids:{type:'array',minItems:1,maxItems:50,items:{type:'string',pattern:'^[A-Za-z0-9_-]{1,80}$'}},
 ownerDecision:{type:'string',enum:['requeue','dismiss']},why:text(200),checkVersion:text(200),ledgerRows:objects(50),slugs:{type:'object'},lid:{type:'string',pattern:'^[A-Za-z0-9_-]{1,80}$'},
};
const register=spec=>mcpAdminAction({properties,...spec});
const owner=env=>String(env.ADMIN_OWNER_EMAIL||'').trim().toLowerCase();
const refuse=(refusal,status,extra={})=>Response.json({error:refusal,refusal,...extra},{status});
const capability=(id,maxWritesPerRecord=1)=>({id,version:1,subjectKinds:[id],healthActionCode:id,budget:{maxRecords:1,maxWritesPerRecord}});
const observed=async(id,subjectId,pin,state,details)=>({pin,subject:{kind:id,id:subjectId},records:[{id:subjectId,version:await adminDigest(JSON.stringify(state))}],details});
// Proof that THIS confirmation ran: the framework's own execution mark. A replay of it answers without a second write.
const executed=stored=>Boolean(stored.executedAt);
const replayed=()=>Response.json({ok:true,outcome:'applied',replayed:true});

// ---- channels (ADR 0187): the writer's compare-and-swap is the revision; an import of the stored plan writes nothing ----
const snapshotOf=async env=>{
 if(!env.DB)return {error:channelError('channel_authority_unavailable',503,{reason:'unavailable'})};
 const snapshot=await EpgChannelD1.readSnapshot(env.DB);
 return snapshot.ok?{snapshot}:{error:channelUnavailable(snapshot,env)};
};
const channelState=async(channelId,env)=>{
 const {error,snapshot}=await snapshotOf(env);
 if(error)return {error};
 const channel=snapshot.channels.get(channelId);
 if(!channel)return {error:channelError('unknown_channel',404)};
 return {state:{revision:snapshot.revision,channel:EpgChannelAdmin.channelView(channel,snapshot.categories,null),
  categories:[...snapshot.categories.values()].map(category=>({key:category.categoryKey,name:category.name,policy:category.policy}))}};
};
const channelRead=async(channelId,env)=>{const {error,state}=await channelState(channelId,env);return error||Response.json(state);};

register({
 name:'channel_import',summary:'replace the channel classification with one COMPLETE parsed playlist (groups, entries); a cut list unlists channels, and one over the 64 KiB request limit is UI-only',
 preview:{required:['groups','entries'],read:(args,env)=>channelPreview(env,args)},
 confirm:{required:['groups','entries','sourceSha256','expectedRevision']},
 capability:capability('channel_import',10),
 async observe({groups,entries,sourceSha256,expectedRevision},env){
  const response=await channelPreview(env,{groups,entries}),body=await response.json();
  if(!response.ok)return Response.json(body,{status:response.status});
  if(body.revision!==expectedRevision)return refuse('stale_revision',409,{currentRevision:body.revision});
  return observed('channel_import','channels','revision.'+body.revision,[groups,entries,sourceSha256,body.revision],body.preview);
 },
 applied:executed,
 run:(confirmation,env,stored)=>{const {groups,entries,sourceSha256,expectedRevision}=stored.args;return channelImport(env,{groups,entries,sourceSha256,expectedRevision,requestId:confirmation.idempotencyKey,confirm:true});},
 readback:async(confirmation,env)=>{const {error,snapshot}=await snapshotOf(env);return error||Response.json({revision:snapshot.revision,channels:snapshot.channels.size,categories:snapshot.categories.size});},
});
for(const [name,kind,field,summary] of [['channel_override','override','policy','set the owner policy of one channel (channelId; an empty policy clears it)'],['channel_category','category','categoryKey','set the owner category of one channel (channelId; an empty categoryKey clears it)']]){
 register({
  name,summary,
  preview:{required:['channelId'],read:({channelId},env)=>channelRead(channelId,env)},
  confirm:{required:['channelId',field,'expectedRevision'],optional:['note']},
  capability:capability(name),
  async observe(args,env){
   const {error,state}=await channelState(args.channelId,env);
   if(error)return error;
   if(state.revision!==args.expectedRevision)return refuse('stale_revision',409,{currentRevision:state.revision});
   return observed(name,args.channelId,'revision.'+state.revision,[args[field],args.note??null,state.revision],state);
  },
  applied:executed,
  run:(confirmation,env,stored)=>{const {channelId,expectedRevision,note}=stored.args;return channelDecision(env,{channelId,expectedRevision,note,[field]:stored.args[field]||null,requestId:confirmation.idempotencyKey,confirm:true},kind);},
  readback:(confirmation,env,stored)=>channelRead(stored.args.channelId,env),
 });
}

// ---- Catalog Enrichment (ADR 0211, 0219, 0290) ----
const settingsRead=async env=>{
 const state=await catalogEnrichmentEffective(env);
 return state.configured?{state}:{error:refuse('not_eligible',409,{reason:state.reason})};
};
const controlRead=async env=>{const {error,state}=await settingsRead(env);return error||Response.json({control:state.control,scopes:state.scopes,draining:state.draining});};
register({
 name:'catalog_enrichment_control',summary:'pause or resume Catalog Enrichment (enrichmentControl)',
 preview:{read:(args,env)=>controlRead(env)},
 confirm:{required:['enrichmentControl','expectedRevision']},
 capability:capability('catalog_enrichment_control'),
 async observe({enrichmentControl,expectedRevision},env){
  const {error,state}=await settingsRead(env);
  if(error)return error;
  const control=state.control;
  if(control.revision!==expectedRevision)return refuse('stale_revision',409,{control});
  return observed('catalog_enrichment_control','catalog_enrichment','revision.'+control.revision,[enrichmentControl,control.state,control.revision],{control});
 },
 applied:executed,
 async run(confirmation,env,stored){
  if(stored.executedAt)return replayed();
  const {enrichmentControl,expectedRevision}=stored.args,input=catalogEnrichmentRequest({action:enrichmentControl,expectedRevision,requestId:confirmation.idempotencyKey});
  return input.error?refuse(input.error,400):catalogEnrichmentApply(env,input,owner(env));
 },
 readback:(confirmation,env)=>controlRead(env),
});

const enrichmentRows=async(filmId,env)=>{
 if(!env.DB)return refuse('unavailable',503);
 const rows=(await env.DB.prepare('SELECT part,source,slot,status,reason,updated_at FROM catalog_enrichment_state WHERE film_id=? ORDER BY part,source,slot').bind(filmId).all()).results||[];
 return Response.json({filmId,rows:rows.map(row=>({part:row.part,source:row.source,slot:Number(row.slot),status:row.status,reason:row.reason,updatedAt:row.updated_at}))});
};
const retryInput=(args,requestId)=>catalogEnrichmentRequest({action:'retry',filmId:args.enrichmentFilmId,part:args.enrichmentPart,source:args.enrichmentSource,expectedRows:args.enrichmentRows,requestId});
register({
 name:'catalog_enrichment_retry',summary:'retry the failed Catalog Enrichment rows of one Film (enrichmentFilmId; enrichmentRows are the preview rows)',
 preview:{required:['enrichmentFilmId'],read:({enrichmentFilmId},env)=>enrichmentRows(enrichmentFilmId,env)},
 confirm:{required:['enrichmentFilmId','enrichmentRows'],optional:['enrichmentPart','enrichmentSource']},
 capability:capability('catalog_enrichment_retry',10),
 async observe(args,env){
  const input=retryInput(args,args.idempotencyKey);
  if(input.error)return refuse(input.error,400);
  const response=await enrichmentRows(args.enrichmentFilmId,env),body=await response.json();
  if(!response.ok)return Response.json(body,{status:response.status});
  const current=new Set(body.rows.map(row=>JSON.stringify([row.part,row.source,row.slot,row.status,row.updatedAt])));
  if(!input.expectedRows.every(row=>current.has(JSON.stringify([row.part,row.source,row.slot,row.status,row.updatedAt]))))return refuse('stale_rows',409,{current:body.rows});
  return observed('catalog_enrichment_retry',args.enrichmentFilmId,'rows',[input.expectedRows,input.part??null,input.source??null],body);
 },
 applied:executed,
 async run(confirmation,env,stored){
  if(stored.executedAt)return replayed();
  const input=retryInput(stored.args,confirmation.idempotencyKey);
  return input.error?refuse(input.error,400):catalogEnrichmentApply(env,input,owner(env));
 },
 readback:(confirmation,env,stored)=>enrichmentRows(stored.args.enrichmentFilmId,env),
});

const executorRead=async env=>{const {error,state}=await settingsRead(env);return error||(state.personExecutor?Response.json({personExecutor:state.personExecutor}):refuse('unavailable',503));};
register({
 name:'person_enrichment_executor',summary:'switch the Person enrichment executor on or off (personExecutor)',
 preview:{read:(args,env)=>executorRead(env)},
 confirm:{required:['personExecutor']},
 capability:capability('person_enrichment_executor'),
 async observe({personExecutor},env){
  const response=await executorRead(env),body=await response.json();
  if(!response.ok)return Response.json(body,{status:response.status});
  const selected=body.personExecutor.selected;
  return {...await observed('person_enrichment_executor','person_executor',selected?'selected.on':'selected.off',[personExecutor,selected],body),state:{selected}};
 },
 applied:executed,
 async run(confirmation,env,stored){
  if(stored.executedAt)return replayed();
  const input=catalogEnrichmentRequest({action:'person_executor_'+stored.args.personExecutor,requestId:confirmation.idempotencyKey});
  return input.error?refuse(input.error,400):catalogEnrichmentApply(env,{...input,expectedSelected:stored.state.selected},owner(env));
 },
 readback:(confirmation,env)=>executorRead(env),
});

// ---- identity work: owner requeue / dismiss of the shared Letterboxd check (ADR 0207 decision 4b) ----
const checkRead=async({lane,lids},env)=>{
 if(typeof LetterboxdFacts==='undefined'||typeof WatchlistD1==='undefined')return refuse('reader_unavailable',503);
 const [{doc,version},ledger]=await Promise.all([LetterboxdFacts.readDiaryIdentityVersioned(env),WatchlistD1.admissionRowsOf(env,lids)]);
 if(!ledger.ok)return refuse('ledger_'+ledger.reason,503);
 return Response.json({lane,version:version??null,entries:Object.fromEntries(lids.map(lid=>[lid,doc.films[lid]??null])),backlog:Object.fromEntries(lids.map(lid=>[lid,doc.backlog[lid]??null])),rows:ledger.rows});
};
const checkInput=args=>identityOwnerRequest({action:args.ownerDecision,lane:args.lane,lids:args.lids,why:args.why,version:args.checkVersion??null,
 ...(args.ledgerRows===undefined?{}:{rows:args.ledgerRows}),...(args.slugs===undefined?{}:{slugs:args.slugs})});
register({
 name:'identity_work_owner_action',summary:'requeue or dismiss lids of the shared Letterboxd check (lane, lids, ownerDecision, why; checkVersion is the preview version, omitted when it is null)',
 preview:{required:['lane','lids'],read:(args,env)=>checkRead(args,env)},
 confirm:{required:['lane','lids','ownerDecision','why'],optional:['checkVersion','ledgerRows','slugs']},
 capability:capability('identity_work_owner_action',10),
 async observe(args,env){
  const input=checkInput(args);
  if(input.error)return refuse(input.error,400);
  const response=await checkRead(args,env),body=await response.json();
  if(!response.ok)return Response.json(body,{status:response.status});
  if(body.version!==input.version)return refuse('stale_revision',409,{version:body.version});
  return observed('identity_work_owner_action',input.lane,'check',[input,body.rows],body);
 },
 applied:executed,
 async run(confirmation,env,stored){
  if(stored.executedAt)return replayed();
  const input=checkInput(stored.args);
  return input.error?refuse(input.error,400):identityOwnerApply(env,input,owner(env));
 },
 readback:(confirmation,env,stored)=>checkRead(stored.args,env),
});

// ---- lid re-check (ADR 0217 decision 8a): one lid; the idempotency key is its requestId, so a repeat of the run makes progress and a settled request is answered by readback ----
const lidState=async(lid,env)=>{
 if(typeof LetterboxdLidAttach==='undefined')return {error:refuse('reader_unavailable',503)};
 try{
  await LetterboxdLidAttach.attachGates(env);
  return {plan:await LetterboxdLidAttach.planAttachState(env,{lid})};
 }catch(error){
  const code=typeof error?.code==='string'?error.code:'unavailable';
  return {error:refuse(code,LID_RECHECK_REFUSALS[code]||503,{reason:error?.reason??null,writerState:error?.writerState??null})};
 }
};
const lidIntent=(confirmation,env)=>LetterboxdLidAttach.readIntent(env,confirmation.idempotencyKey);
register({
 name:'letterboxd_lid_recheck',summary:'re-check one lid-only Film at Letterboxd and TMDB and attach its movie (lid)',
 preview:{required:['lid'],read:async({lid},env)=>{const {error,plan}=await lidState(lid,env);return error||Response.json({lid,...plan});}},
 confirm:{required:['lid']},
 capability:{...capability('letterboxd_lid_recheck',10),budget:{maxRecords:1,maxWritesPerRecord:10,externalCallsPerRecord:8}},
 async observe({lid},env){
  const {error,plan}=await lidState(lid,env);
  if(error)return error;
  if(plan.outcome!=='attachable')return refuse('not_eligible',409,{reason:plan.reason??plan.outcome});
  return observed('letterboxd_lid_recheck',lid,'revision.'+plan.revision,plan,{lid,...plan});
 },
 applied:async(stored,env)=>(await lidIntent(stored.confirmation,env))?.state==='settled',
 run:(confirmation,env,stored)=>lidRecheckApply(env,{lid:stored.args.lid,requestId:confirmation.idempotencyKey},owner(env)),
 readback:async(confirmation,env)=>Response.json({intent:await lidIntent(confirmation,env)}),
});
