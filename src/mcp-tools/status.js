// AIR-1085 (ADR 0293): system_info, system_status and automation_status of `/mcp/site`. Read-only: every fact comes from an existing domain reader (the status footer's own assembly and classifier,
// the stored Monitor verdicts, the executor read models); nothing is judged twice, written, or asked of a provider. Free text of a record is never returned: only codes, times, numbers and booleans.
// A source that cannot be read is `unknown`, never healthy and never 0. What the Worker does not observe (the external Scheduled Task registry) is `unknown`.
const COMPONENTS=['epg','discovery','letterboxd_ratings','letterboxd_watchlist','producer','catalog_enrichment','person_enrichment','posters','predictions','recovery','external_tasks'];
// component -> the id of its row in the footer's classification, and the footer sources whose failed read voids a calm verdict of that row.
const ROWS={epg:['epg',['sync','publication']],discovery:['resolver',['discovery_queue']],letterboxd_ratings:['letterboxd_ratings',['ratings']],letterboxd_watchlist:['letterboxd_watchlist',['watchlist_membership','watchlist_ingest']],
 producer:['canonical_producer',['canonical_producer']],person_enrichment:['person_enrichment',['person_enrichment']],posters:['posters',['posters']],predictions:['predictions',['queue','run','lease','prediction_runs']]};
const CALM=['healthy','running','waiting','off'];
const CODE=/^[A-Za-z0-9_.:+-]{1,100}$/;
const code=value=>typeof value==='string'&&CODE.test(value)?value:null;
// The bounded projection of a stored record: scalars only, one level of nesting; a string that is not a code or a time is dropped.
function safe(value,depth=2){
 if(value===null||typeof value==='boolean')return value;
 if(typeof value==='number')return Number.isFinite(value)?value:null;
 if(typeof value==='string')return code(value);
 if(depth<=0||typeof value!=='object')return null;
 if(Array.isArray(value))return value.slice(0,20).map(item=>safe(item,depth-1));
 return Object.fromEntries(Object.entries(value).slice(0,40).map(([key,item])=>[key,safe(item,depth-1)]));
}
const pick=(value,keys,depth)=>value&&typeof value==='object'?Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,safe(value[key],depth)])):null;
const attempt=async load=>{try{return {ok:true,value:await load()};}catch{return {ok:false,value:null};}};
const UNREADABLE={unreadable:true};
const detailOf=async(load,project)=>{const read=await attempt(load);if(!read.ok)return UNREADABLE;return read.value===null||read.value===undefined?null:project(read.value);};

const orchestration=model=>pick(model,['mode','health','phase','runKey','epoch','lastDurableProgressAt','dueAt','nextWakeAt','cooldownUntil','failure','quarantine'],2);
const DETAILS={
 epg:env=>detailOf(()=>syncStatus(env),run=>({...pick(run,['runId','stage','updatedAt','remaining','failures','priorAttemptError']),errorCode:run.error?epgErrorCode(run.error):null,orchestration:orchestration(run.orchestration)})),
 discovery:env=>detailOf(()=>discoveryOperationalStatus(env),view=>({...pick(view,['observedAt','programmeRunId','publishedProgrammeRunId','unavailable']),queue:pick(view.queue,['state','reason','eligible','lastChunkAt','checkpointAt','allowedAt','provenAt'],1),
  discovery:pick(view.discovery,['state','reason','nextAction','remainingChunks','retryAt','nextCatchUpAt'],1),continuationHealth:pick(view.continuationHealth,['status','lease','interruptions'],1),lastCheckpoint:pick(view.lastCheckpoint,['stage','reason','at','failedAt','failureKind','failureConstraint'],1),authority:pick(view.authority,['state','mode','cause'],1)})),
 letterboxd_ratings:env=>detailOf(()=>LetterboxdRatings.status(env),status=>({...pick(status,['pipeline','storage','freshness'],2),run:pick(status.run,['state','phase','cause','stale','startedAt','lastStepAt','endedAt'],1),diary:pick(status.diary,['lastOutcome','stopReason','lastAttemptAt','lastSuccessAt'],1),orchestration:orchestration(status.orchestration)})),
 letterboxd_watchlist:env=>detailOf(async()=>typeof LetterboxdSync==='undefined'||!env?.DB?null:LetterboxdSync.readModel(env,{now:Date.now()}),model=>({...pick(model,['mode','health','missedRecent','quarantine','failure'],2),slot:pick(model.slot,['key','dueAt','status','phase','closedAt'],1),source:pick(model.sources?.watchlist,['lastSuccessAt','lastOutcome','reason','block','evidence','stale','warning'],2)}))
};

// The Catalog Enrichment Producer has no footer row: the Monitor's own bounded reader and verdict.
async function catalogEnrichment(env){
 const base={component:'catalog_enrichment',state:'unknown',code:'unreadable',lastSuccessAt:null,lastFailureAt:null};
 const read=await attempt(async()=>{if(!env?.DB)throw new Error('no_database');const now=Date.now(),facts=await CatalogEnrichmentStore.readMonitorFacts(env,{now});return {facts,verdict:MonitorPolicy.evaluateCatalogEnrichment(facts,now)};});
 if(!read.ok)return base;
 const {facts,verdict}=read.value,status=code(verdict.facts?.status)??'unreadable';
 const state=status==='unreadable'||status==='not_configured'?'unknown':status==='not_active'?'off':verdict.state==='delayed'?'waiting':['healthy','waiting','degraded'].includes(verdict.state)?verdict.state:'unknown';
 return {...base,state,code:verdict.issues?.[0]?.key??status,detail:facts?.configured?{...pick(facts,['progressAt','lastTick','run','leaseUntil','due','attention','repair','transport'],3),issues:verdict.issues.slice(0,5).map(item=>code(item.key))}:pick(facts,['configured','reason'])};
}

// The status footer's `state` part: the one classification of these automations. It reads only.
async function footerRows(env){
 const read=await attempt(()=>footerStatus(env,'state'));
 const answer=read.value,rows=new Map((answer?.integrations?.sources??[]).map(row=>[row.id,row]));
 return {answer,rows,unreadable:read.ok?(answer.degraded??[]):['status_footer']};
}
function footerComponent(name,{rows,unreadable}){
 const [id,sources]=ROWS[name],row=rows.get(id),failed=sources.filter(source=>unreadable.includes(source));
 if(!row)return {component:name,state:'unknown',code:'not_observed',lastSuccessAt:null,lastFailureAt:null,...(failed.length?{unreadable:failed}:{})};
 const {id:_id,role:_role,state,code:rowCode,lastSuccessAt,lastFailureAt,...rest}=row,voided=failed.length&&CALM.includes(state);
 return {component:name,...(row.paused?{paused:true}:{}),state:voided?'unknown':code(state)??'unknown',code:voided?'source_unreadable':code(rowCode)??'no_data',lastSuccessAt:safe(lastSuccessAt),lastFailureAt:safe(lastFailureAt),...(failed.length?{unreadable:failed}:{}),observation:safe(rest)};
}
const FAILING_HEALTH=['failed','failed_permanent','stalled','degraded'];
// Catalog Enrichment has no footer-row verdict here (the Monitor's is used), so the owner's pause is applied to it from the footer read: only «stop all» holds it.
function pausedEnrichment(row,{answer,unreadable}){
 const calm=['healthy','running','waiting'].includes(row.state);
 if(answer?.integrations?.stoppedAll)return {...row,paused:true,...(calm?{state:'off',code:'background_paused'}:{})};
 return calm&&unreadable.some(source=>source==='background_pause'||source==='status_footer')?{...row,state:'unknown',code:'background_pause_unreadable'}:row;
}
// Recovery and quarantine as the executor read models report them. An unreadable model keeps the answer unknown.
async function recovery(env){
 const names=['epg','discovery','letterboxd_ratings','letterboxd_watchlist'];
 const details=await Promise.all(names.map(name=>DETAILS[name](env)));
 const observed=names.map((name,i)=>{
  const detail=details[i],model=name==='epg'||name==='letterboxd_ratings'?detail?.orchestration:name==='discovery'?detail?.continuationHealth:detail;
  return {component:name,readable:!!detail&&!detail.unreadable&&!detail.unavailable?.length&&!['unknown','unreadable'].includes(model?.health),quarantined:!!model?.quarantine||model?.health==='quarantined',failureCode:code(model?.failure?.code),health:code(model?.health??model?.status)};
 });
 const quarantined=observed.filter(item=>item.quarantined);
 const failing=observed.some(item=>FAILING_HEALTH.includes(item.health)),readable=observed.every(item=>item.readable);
 return {component:'recovery',state:quarantined.length||failing?'degraded':readable?'healthy':'unknown',code:quarantined.length?'quarantined':failing?'executor_unhealthy':readable?'no_quarantine_observed':'source_unreadable',lastSuccessAt:null,lastFailureAt:null,detail:{observed}};
}
// The last Prediction run as the footer `state` part read it: status, stop reason code and times. An unread run is unreadable, never "no run".
const predictionRun=({answer,unreadable})=>['run','status_footer'].some(name=>unreadable.includes(name))?UNREADABLE:safe(answer?.lastRun??null);
// The Worker sees only the calls an external Task made to it, never whether the Task exists, is enabled or ran without calling.
function externalTasks(footer){
 return {component:'external_tasks',state:'unknown',code:'task_registry_not_observed',lastSuccessAt:null,lastFailureAt:null,detail:{registry:'unknown',workerObservedPredictionRun:predictionRun(footer)}};
}
async function monitor(env){
 const read=await attempt(()=>Monitor.status(env));
 // Without a stored state there is no verdict and no count: unknown (null), never 0.
 if(!read.ok||read.value.unavailable||!read.value.stored)return {mode:code(read.value?.mode),stored:false,state:'unknown',overall:null,openIssues:null,openIssueCount:null,outbox:null};
 const value=read.value;
 return {...pick(value,['mode','stored','overall','heartbeatAt','heartbeatAgeMs','outbox','outboxOldestAt','alerting']),openIssues:safe(value.openIssues.slice(0,20),2),openIssueCount:value.openIssues.length};
}
async function components(env,names,withDetail){
 const footer=await footerRows(env);
 const rows=await Promise.all(names.map(async name=>{
  if(name==='catalog_enrichment'){const {detail,...own}=await catalogEnrichment(env),row=pausedEnrichment(own,footer);return withDetail?{...row,detail}:row;}
  if(name==='recovery'){const {detail,...row}=await recovery(env);return withDetail?{...row,detail}:row;}
  if(name==='external_tasks'){const {detail,...row}=externalTasks(footer);return withDetail?{...row,detail}:row;}
  const {observation,...row}=footerComponent(name,footer);
  if(!withDetail)return row;
  const detail=name==='predictions'?{lastRun:predictionRun(footer)}:DETAILS[name]?await DETAILS[name](env):undefined;
  return {...row,observation,...(detail===undefined?{}:{detail})};
 }));
 return {rows,stoppedAll:footer.answer?.integrations?.stoppedAll===true};
}
// external_tasks is permanently unobserved, so it does not make the whole system unknown. An open issue of a running Monitor keeps the system from reading healthy,
// and so does «stop all»: with nothing worse to report the system is `paused`.
function overall(rows,stored,stoppedAll){
 const judged=rows.filter(row=>row.component!=='external_tasks').map(row=>row.state);
 const openIssue=stored.mode==='on'&&stored.openIssueCount>0;
 return judged.includes('failed')?'failed':openIssue||judged.some(state=>state==='degraded'||state==='stale')?'degraded':judged.includes('unknown')?'unknown':stoppedAll?'paused':'healthy';
}
const answer=body=>mcpPayload(200,{...body,sideEffects:'none'});
const tool=(name,title,description,properties,handler)=>({definition:{name,title,description,inputSchema:{type:'object',properties,additionalProperties:false},annotations:MCP_READ},handler});

mcpPublish('/mcp/site',{instructions:'system_info describes the deployed Worker, system_status is the one-line health of every automation and automation_status gives the stored causes; to explain a failure start with system_status, then call automation_status for that component. unknown means not observed, never healthy.',tools:[
 tool('system_info','System information','Read the deployed Worker version and the effective value of every registered feature flag. It reads no storage and no secret.',{},async(_args,{env})=>{
  const report=featureFlagReport(env),version=env.CF_VERSION_METADATA;
  return answer({readAt:report.readAt,server:{name:'iptv-watchlist',workerVersion:pick(version,['id','tag','timestamp'])??null},flags:report.flags.map(flag=>pick(flag,['name','state','valid','issue','effective','retired','unmetRequirements'])),summary:report.summary});
 }),
 tool('system_status','System status','Read one health line per automation (EPG, Discovery, Letterboxd Ratings and Watchlist, Producer, Catalog and Person Enrichment, Posters, Predictions, recovery, external Tasks) and the stored Monitor verdict. The external Scheduled Task registry is not observed by the Worker and is unknown.',{},async(_args,{env})=>{
  const [{rows,stoppedAll},stored]=await Promise.all([components(env,COMPONENTS,false),monitor(env)]);
  return answer({observedAt:new Date().toISOString(),overall:overall(rows,stored,stoppedAll),...(stoppedAll?{stoppedAll}:{}),components:rows,monitor:stored});
 }),
 tool('automation_status','Automation status','Explain why an automation failed or is late: state, code, last success and failure times and the stored causes (failure class and code, stop reason, quarantine, open Monitor issues). Pass component for one automation; without it every automation is listed. Codes, times and counts only, no provider text.',{component:{type:'string',enum:COMPONENTS}},async(args,{env})=>{
  if(args.component!==undefined&&!COMPONENTS.includes(args.component))return {result:mcpToolError('"component" must be one of '+COMPONENTS.join(', ')+'.')};
  const [{rows,stoppedAll},stored]=await Promise.all([components(env,args.component?[args.component]:COMPONENTS,true),monitor(env)]);
  return answer({observedAt:new Date().toISOString(),...(stoppedAll?{stoppedAll}:{}),components:rows,monitor:stored});
 })
]});
