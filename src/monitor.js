// AIR-349. The Cloudflare-native monitor of the four production streams (EPG, Discovery, Ratings, prediction queue), independent of any
// ChatGPT Task. It reads bounded status facts that the domains already keep (never the Discovery ledger, never programme.json), judges
// them with the pure MonitorPolicy, keeps its control state in D1 (`monitor_control`, `monitor_incident`, ADR 0272) and sends actionable alerts to an owner-approved
// webhook. It only diagnoses and reports: no recovery, no force, no reset, no write to any domain record.
// MONITOR is a permanent emergency gate: off (default; any other value is off too) does nothing, no tick, no alert, no dead-man ping; on runs the hourly tick
// and sends alerts through the channel MONITOR_TRANSPORT selects. When its own state cannot be read or written it stays silent and does not ping the dead-man
// URL (owner decision 1): there is no other store and no fallback. Concatenated into the Worker: one global, no exports.
const Monitor=(()=>{
 // STATE_KEY is the retired R2 document: read only for the one-time import and its mark (ADR 0272 decision 6), removed with node N5.
 const STATE_KEY='monitor/state.json',SCHEMA_VERSION=1,CONTRACT_VERSION=1,SEND_TIMEOUT_MS=10000,TEST_COOLDOWN_MS=10*60000,SEND_BUDGET=5,SEND_FAIL_STOP=2;
 const LEASE_MS=10*60000,IMPORT_ATTEMPTS=3,TEXT_MAX=2000;
 const policy=()=>MonitorPolicy;
 const iso=ms=>new Date(ms).toISOString();
 const mode=env=>env?.MONITOR==='on'?'on':'off';
 const httpsUrl=value=>{try{const url=new URL(String(value||''));return url.protocol==='https:'?url.toString():null;}catch{return null;}};
 const guarded=async work=>{try{return await work();}catch{return {error:true};}};
 const log=fields=>{try{console.log(JSON.stringify({event:'monitor',...fields}));}catch{}};

 // ---- the control state in D1 (ADR 0272 decision 2). Every statement is bounded: the one control row by primary key, at most one incident row per issue key.
 // A failure carries one fixed code; nothing of the database error or of a stored value is logged.
 const fault=code=>Object.assign(new Error(code),{monitorCode:code});
 const UNAVAILABLE='monitor_state_unavailable',INVALID='monitor_state_invalid',REFUSED='monitor_import_refused';
 const stamp=value=>{const ms=typeof value==='number'?value:Date.parse(value||'');return Number.isFinite(ms)?new Date(ms).toISOString():null;};
 const isObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
 const parsed=(text,check)=>{if(text===null||text===undefined)return null;let value=null;try{value=JSON.parse(text);}catch{throw fault(INVALID);}if(!check(value))throw fault(INVALID);return value;};
 const CONTROL_SQL='SELECT * FROM monitor_control WHERE id=1';
 const INCIDENTS_SQL='SELECT * FROM monitor_incident ORDER BY issue_key';
 const COLUMNS=['issue_key','phase','stream','severity','critical','first_seen_at','seen','send_count','last_sent_at','send_day','sends_today','metrics','metrics_at',
  'msg_id','msg_kind','msg_queue_seq','msg_queued_at','msg_critical','msg_text','msg_first_seen_at','msg_observed_at','msg_metrics','msg_metrics_at','msg_ended_at','msg_recovery_reason','msg_recovery_progress_at'];
 const MESSAGE_KINDS=['alert','reminder','escalation','recovery'];

 // A missing row, an unknown contract version or a row that does not validate is never treated as absent: the caller writes, sends and pings nothing.
 function checkControl(row){
  if(!row||row.contract_version!==CONTRACT_VERSION||![0,1].includes(row.ratings_superseded)||(row.imported_at!==null&&row.import_source===null))throw fault(INVALID);
  const streams=parsed(row.status_streams,value=>Array.isArray(value)&&value.every(item=>isObject(item)&&typeof item.stream==='string'&&typeof item.state==='string'&&Array.isArray(item.issues)&&item.issues.every(entry=>isObject(entry)&&typeof entry.key==='string')));
  return {...row,streams:streams||[],producerClock:parsed(row.producer_clock,isObject)};
 }
 function checkIncident(row){
  const open=row.phase==='open';
  if(!open&&row.phase!=='recovering')throw fault(INVALID);
  if(open&&(!Number.isFinite(Date.parse(row.first_seen_at||''))||!(row.seen>=1)||row.send_count===null||row.msg_kind==='recovery'))throw fault(INVALID);
  if(!open&&row.msg_kind!=='recovery')throw fault(INVALID);
  if(row.msg_id!==null&&!MESSAGE_KINDS.includes(row.msg_kind))throw fault(INVALID);
  parsed(row.metrics,isObject);parsed(row.msg_metrics,isObject);
  return row;
 }
 const database=env=>{if(!env?.DB)throw fault(UNAVAILABLE);return env.DB;};
 const query=async work=>{try{return await work();}catch(error){if(error?.monitorCode)throw error;throw fault(UNAVAILABLE);}};
 async function readControl(env){return checkControl(await query(()=>database(env).prepare(CONTROL_SQL).first()));}
 async function readState(env){
  const control=await readControl(env);
  const rows=(await query(()=>database(env).prepare(INCIDENTS_SQL).all())).results||[];
  return {control,rows:rows.map(checkIncident)};
 }

 // The rows as the shape the pure policy and the tick work on: open alert entries, the queue in its order and the clocks.
 function toDocument({control,rows}){
  const issues={},outbox=[];
  for(const row of rows){
   if(row.phase==='open')issues[row.issue_key]={severity:'degraded',critical:row.critical===1,firstSeenAt:row.first_seen_at,seen:row.seen,lastSentAt:row.last_sent_at,sendCount:row.send_count,sendDay:row.send_day,sendsToday:row.sends_today,stream:row.stream,
    ...(row.metrics===null?{}:{metrics:JSON.parse(row.metrics),metricsAt:row.metrics_at})};
   if(row.msg_id===null)continue;
   const recovery=row.msg_kind==='recovery',item={id:row.msg_id,kind:row.msg_kind,key:row.issue_key,severity:recovery?'healthy':'degraded',stream:row.stream,queueSeq:row.msg_queue_seq,queuedAt:row.msg_queued_at};
   if(recovery){if(row.msg_critical===1)item.wasCritical=true;}else item.critical=row.msg_critical===1;
   for(const [column,name] of [['msg_text','message'],['msg_first_seen_at','firstSeenAt'],['msg_observed_at','observedAt'],['msg_metrics_at','metricsAt'],['msg_ended_at','endedAt'],['msg_recovery_reason','recoveryReason'],['msg_recovery_progress_at','recoveryProgressAt']])if(row[column]!==null)item[name]=row[column];
   if(row.msg_metrics!==null)item.metrics=JSON.parse(row.msg_metrics);
   outbox.push(item);
  }
  outbox.sort((a,b)=>a.queueSeq-b.queueSeq);
  const predictions=control.prediction_progress_at||control.prediction_unknown_since?{progressAt:control.prediction_progress_at,progressBasis:control.prediction_progress_basis,unknownSince:control.prediction_unknown_since}:null;
  return {alerts:{issues},outbox,predictions,discovery:{unknownSince:control.discovery_unknown_since},canonicalProducer:control.producerClock,
   legacy:control.ratings_superseded?{ratings:{supersededBy:'letterboxd_sync'}}:null,holdUntil:control.hold_until,
   lastDeliveryFailure:control.delivery_failure_at?{at:control.delivery_failure_at,reason:control.delivery_failure_reason}:null,
   cancelledUndelivered:control.cancelled_undelivered,queueSequence:control.queue_sequence};
 }

 // One row per issue key: the open incident with its one pending message folded in, or the recovery waiting for delivery.
 function toRows({alerts,outbox}){
  const rows=new Map(),blank=key=>Object.fromEntries(COLUMNS.map(column=>[column,column==='issue_key'?key:null]));
  for(const [key,entry] of Object.entries(alerts.issues)){
   const first=stamp(entry.firstSeenAt),row=blank(key);
   rows.set(key,Object.assign(row,{phase:'open',stream:entry.stream||key.split('_')[0],severity:'degraded',critical:policy().isCritical(entry)?1:0,first_seen_at:first,seen:entry.seen||1,send_count:entry.sendCount||0,last_sent_at:stamp(entry.lastSentAt),
    send_day:entry.sendDay||(stamp(entry.lastSentAt)||first||'').slice(0,10)||null,sends_today:entry.sendsToday||0},entry.metrics?{metrics:JSON.stringify(entry.metrics),metrics_at:stamp(entry.metricsAt)||first}:{}));
  }
  for(const item of outbox){
   const recovery=item.kind==='recovery';
   let row=rows.get(item.key);
   if(recovery){row=Object.assign(blank(item.key),{phase:'recovering',stream:item.stream||item.key.split('_')[0]});rows.set(item.key,row);}
   Object.assign(row,{msg_id:item.id,msg_kind:item.kind,msg_queue_seq:item.queueSeq,msg_queued_at:stamp(item.queuedAt),msg_critical:(recovery?item.wasCritical===true:policy().isCritical(item))?1:0,
    msg_text:item.message?String(item.message).slice(0,TEXT_MAX):null,msg_first_seen_at:stamp(item.firstSeenAt),msg_observed_at:recovery?null:stamp(item.observedAt),
    msg_metrics:item.metrics?JSON.stringify(item.metrics):null,msg_metrics_at:item.metrics?stamp(item.metricsAt):null,msg_ended_at:recovery?stamp(item.endedAt):null,
    msg_recovery_reason:recovery&&item.recoveryReason?String(item.recoveryReason).slice(0,40):null,msg_recovery_progress_at:recovery?stamp(item.recoveryProgressAt):null});
  }
  return rows;
 }

 // Every write carries the lease token and its expiry, so a holder that lost or outlived its lease changes nothing.
 const FENCE='EXISTS (SELECT 1 FROM monitor_control WHERE id=1 AND lease_token=? AND lease_expires_at>?)';
 const fence=token=>[token,iso(Date.now())];
 const bind=(env,sql,...params)=>database(env).prepare(sql).bind(...params);
 const upsert=(env,token,row)=>bind(env,'INSERT INTO monitor_incident ('+COLUMNS.join(',')+') SELECT '+COLUMNS.map(()=>'?').join(',')+' WHERE '+FENCE+' ON CONFLICT(issue_key) DO UPDATE SET '+COLUMNS.slice(1).map(column=>column+'=excluded.'+column).join(','),
  ...COLUMNS.map(column=>row[column]??null),...fence(token));
 // One transaction. The closing read says whether the lease was still held, so whether the fenced statements applied, and gives the delivery hold as committed.
 async function commit(env,token,statements){
  const [ , at]=fence(token);
  const results=await query(()=>database(env).batch([...statements,bind(env,'SELECT (lease_token IS ? AND lease_expires_at>?) AS held, hold_until FROM monitor_control WHERE id=1',token,at)]));
  const last=results.at(-1)?.results?.[0];
  return {held:last?.held===1,holdUntil:last?.hold_until??null};
 }
 const setControl=(env,token,assignments,params)=>bind(env,'UPDATE monitor_control SET '+assignments+' WHERE id=1 AND lease_token=? AND lease_expires_at>?',...params,...fence(token));
 // A delivery hold only moves forward: the later of the stored and the new one; a hold that has not expired is never cleared.
 const HOLD_SQL='hold_until=CASE WHEN ? IS NOT NULL AND (hold_until IS NULL OR hold_until<?) THEN ? WHEN hold_until>? THEN hold_until ELSE NULL END';
 const holdParams=(next,now)=>[next,next,next,iso(now)];

 async function takeLease(env){
  const token=crypto.randomUUID(),wall=Date.now();
  const row=await query(()=>bind(env,'UPDATE monitor_control SET lease_token=?, lease_expires_at=? WHERE id=1 AND contract_version=? AND (lease_token IS NULL OR lease_expires_at<=?) RETURNING id',token,iso(wall+LEASE_MS),CONTRACT_VERSION,iso(wall)).first());
  return row?token:null;
 }
 async function releaseLease(env,token){
  const row=await query(()=>bind(env,'UPDATE monitor_control SET lease_token=NULL, lease_expires_at=NULL WHERE id=1 AND lease_token=? RETURNING id',token).first());
  return !!row;
 }

 // ---- the one-time import of the R2 document and its mark (ADR 0272 decision 6). Removed with node N5.
 function importedDocument(doc){
  const refuse=()=>{throw fault(REFUSED);};
  if(doc===null)return {alerts:{issues:{}},outbox:[]};
  const issues=doc.alerts===undefined?{}:doc.alerts?.issues,queued=doc.outbox===undefined?[]:doc.outbox;
  if(!isObject(issues)||!Array.isArray(queued)||!Object.values(issues).every(isObject))refuse();
  const alerts={issues:{}};
  for(const [key,entry] of Object.entries(issues))alerts.issues[key]={...entry,severity:'degraded',critical:policy().isCritical(entry)};
  const keys=new Set(),outbox=[];let cancelled=0;
  for(const raw of queued){
   if(!isObject(raw)||typeof raw.key!=='string'||typeof raw.id!=='string'||!MESSAGE_KINDS.includes(raw.kind)||keys.has(raw.key))refuse();
   keys.add(raw.key);
   const item=policy().normalizeMessage(raw),open=Object.prototype.hasOwnProperty.call(alerts.issues,item.key);
   // As the queue reconciliation of a tick: a recovery of an issue that is open again is dropped, a queued alert with no open incident is cancelled and counted.
   if(item.kind==='recovery'){if(open)continue;}else if(!open){cancelled++;continue;}
   outbox.push({...item,queueSeq:outbox.length+1});
  }
  return {alerts,outbox,cancelled};
 }
 async function replaceState(env,token,doc,source){
  const next=importedDocument(doc),rows=toRows(next),clocks=doc||{},predictions=clocks.predictions?.progressBasis==='evidence'?clocks.predictions:{unknownSince:clocks.predictions?.unknownSince};
  const hold=stamp(clocks.holdUntil),failure=stamp(clocks.lastDeliveryFailure?.at),progress=stamp(predictions.progressAt);
  const done=await commit(env,token,[bind(env,'DELETE FROM monitor_incident WHERE '+FENCE,...fence(token)),...[...rows.values()].map(row=>upsert(env,token,row)),
   setControl(env,token,'import_source=?, imported_at=NULL, status_overall=NULL, status_streams=NULL, prediction_progress_at=?, prediction_progress_basis=?, prediction_unknown_since=?, discovery_unknown_since=?, producer_clock=?, ratings_superseded=?, hold_until=?, delivery_failure_at=?, delivery_failure_reason=?, last_test_at=?, cancelled_undelivered=?, queue_sequence=?, heartbeat_at=?',
    [source,progress,progress?'evidence':null,stamp(predictions.unknownSince),stamp(clocks.discovery?.unknownSince),isObject(clocks.canonicalProducer)?JSON.stringify(clocks.canonicalProducer):null,
     clocks.legacy?.ratings?.supersededBy==='letterboxd_sync'?1:0,hold,failure,failure?String(clocks.lastDeliveryFailure.reason||'unknown').slice(0,60):null,stamp(clocks.lastTestAt),
     (Number(clocks.cancelledUndelivered)||0)+(next.cancelled||0),next.outbox.length,stamp(clocks.heartbeatAt)])]);
  if(!done.held)throw fault(UNAVAILABLE);
 }
 const finishImport=async(env,token,now)=>{if(!(await commit(env,token,[setControl(env,token,'imported_at=coalesce(imported_at,?)',[iso(now)])])).held)throw fault(UNAVAILABLE);};
 // Under the lease, before anything else: the object alone decides.
 async function syncImport(env,token,now){
  for(let attempt=0;attempt<IMPORT_ATTEMPTS;attempt++){
   const control=await readControl(env);
   const object=await query(()=>env.BUCKET.get(STATE_KEY));
   let doc=null;
   if(object){
    try{doc=await object.json();}catch{throw fault(REFUSED);}
    if(!isObject(doc)||doc.schemaVersion!==SCHEMA_VERSION)throw fault(REFUSED);
    if(typeof doc.import_source==='string'){
     // The mark is never imported, so it cannot wipe incidents.
     if(doc.import_source!==control.import_source)throw fault(REFUSED);
     if(control.imported_at===null)await finishImport(env,token,now);
     return;
    }
   }else{
    if(control.imported_at!==null)return;
    // Nothing was ever imported from an object, or an empty import is repeated. An object that vanished between the two steps of an import is not "absent".
    if(control.import_source!==null&&control.import_source!=='absent')throw fault(REFUSED);
   }
   const source=object?object.etag:'absent';
   await replaceState(env,token,doc,source);
   const mark={schemaVersion:SCHEMA_VERSION,import_source:source,updatedAt:iso(now),alerts:{issues:{}},outbox:[],catalogPostersBaselineAt:doc?.catalogPostersBaselineAt??null,catalogPostersSeenAt:doc?.catalogPostersSeenAt??null};
   const written=await query(()=>env.BUCKET.put(STATE_KEY,JSON.stringify(mark),{httpMetadata:{contentType:'application/json'},onlyIf:object?{etagMatches:object.etag}:{etagDoesNotMatch:'*'}}));
   if(written){await finishImport(env,token,now);return;}
   // Refused: the older writer moved the object. Read it again and repeat.
  }
  throw fault(REFUSED);
 }

 // The stored clocks the Footer reads: one indexed row. Throws when D1 or the state is unreadable; never writes.
 async function footerClocks(env){
  const control=await readControl(env),doc=toDocument({control,rows:[]});
  return {canonicalProducer:doc.canonicalProducer,predictions:doc.predictions};
 }

 // ---- facts: cheap reads only, each stream isolated so one unreadable source never hides the others.
 const publicationTime=async(env,runId)=>(await env.DB.prepare('SELECT published_at FROM published_epg_generation WHERE programme_run_id=?').bind(runId).first())?.published_at||null;
 const epgFacts=env=>guarded(async()=>{
  const run=await loadJSON(env,'sync.json');
  let pub=null,authority='r2';
  if(typeof PublishedEpg!=='undefined'){try{pub=await PublishedEpg.currentGeneration(env);authority=pub?'d1':'r2';}catch{authority='unreadable';}}
  if(!pub&&authority!=='unreadable'){const mirror=await loadJSON(env,EPG_GENERATION_KEY).catch(()=>null);if(mirror?.programmeRunId)pub={programmeRunId:mirror.programmeRunId};}
  const publishedRunId=pub?.programmeRunId||null;
  // ADR 0272 decision 1: the completed run's own record when it names the published run, else the publication record; neither: the time is unknown, never "now".
  let publishedAt=null;
  if(publishedRunId){
   publishedAt=run?.stage==='complete'&&run.runId===publishedRunId&&run.updatedAt?run.updatedAt:env?.DB?await publicationTime(env,publishedRunId):null;
   if(!publishedAt)return {error:true};
  }
  const text=String(run?.error||'');
  return {authority,publishedRunId,publishedAt,runError:!!run?.error&&run.stage!=='complete',resourceLimit:/1102|exceeded.*(memory|cpu)|memory limit/i.test(text),stage:run?.stage||null};
 });
 // AIR-598: one consistent read through the shared Discovery reader (src/discovery.js `readDiscoveryEvidence`) and its one classification (`queue`); the policy
 // judges owed work, emptiness and eligibility only from that classification, never from the raw continuation reason. A record that cannot be read is unreadable.
 const discoveryFacts=(env,now,pubRunId)=>guarded(async()=>{
  const executor='workflow';
  const evidence=await readDiscoveryEvidence(env,{now});
  if(evidence.authority?.state==='unavailable'||evidence.unavailable.some(name=>['authority','status','continuation','workflow'].includes(name)))throw new Error('discovery_unreadable');
  const queue=discoveryQueueState(evidence,now);
  const {continuation,lease,status:last,workflow}=evidence.records;
  const health=typeof continuationHealth==='function'?continuationHealth(continuation,lease,last,now,pubRunId)?.status||null:null;
  let readout=null;
  if(executor==='workflow'&&typeof discoveryExecutorReadout==='function')readout=await discoveryExecutorReadout(env,continuation,{workflow,queue}).catch(()=>null);
  const reason=String(readout?.recovery?.reason||readout?.reason||'');
  // Times of the published generation only: the policy reads them from `queue` (lastChunkAt, checkpointAt, allowedAt), never from another generation's record.
  return {executor,continuation:continuation||null,queue,health,lastChunkFinishedAt:queue.lastChunkAt,publishedRunId:pubRunId,
   readout:readout?{stalled:!!readout.stalled,quarantined:!!(readout.recovery?.quarantined||readout.quarantined)}:null,resourceLimit:/1102|memory/i.test(reason)};
 });
 const ratingsFacts=(env,now)=>guarded(async()=>{
  if(typeof RatingsOrchestration==='undefined')throw new Error('unavailable');
  return await RatingsOrchestration.readModel(env,now);
 });
 // ADR 0186: the Letterboxd Sync slot read model, supplied only while the executor is switching or cloudflare, so a dormant executor adds no stream.
 const letterboxdFacts=(env,now)=>guarded(async()=>{
  if(typeof LetterboxdSync==='undefined'||!env?.DB)return null;
  const model=await LetterboxdSync.readModel(env,{now});
  // A CONFIRMED external selection is a fact of its own (`{mode:'external'}`), distinct from absent facts (null: no reader or no database) and from an unreadable model (an error).
  return model.mode==='external'?{mode:'external'}:{...model,identityCheck:await identityCheckFacts(env,now)};
 });
 // AIR-599 / ADR 0207 decision 4b: ONE fact reader of the shared Letterboxd check (both callers), read only: the newest evidence of an answered check, the due Diary entries, the backlog (a cap refusal only when the document has no free place for it: `capFull`; at its bound: `backlog_full`), the due ledger rows and the ledger rows pending longer than 14 days. The last answer (`lastCheckAt`) is the LATEST of the document's `lastCheckAt` (not stored by
 // the Stage C rows), the newest charged check of the entries (both callers) and the newest resolved ledger row (Watchlist successes). A Diary success deletes its entry and leaves no time, so it is not seen. With none, the clock starts at the oldest owed item.
 const identityCheckFacts=async(env,now)=>{
  if(typeof LetterboxdFacts==='undefined'||typeof LetterboxdDiaryIdentity==='undefined'||typeof LetterboxdFacts.readDiaryIdentity!=='function')return null;
  try{
   // ONE read of the shared document (ADR 0221 decision 1): its entries and its backlog are one snapshot, so the capacity and the waiting ids are judged from the same committed version.
   const doc=await LetterboxdFacts.readDiaryIdentity(env),backlog={ids:doc.backlog||{}};
   const D=LetterboxdDiaryIdentity,cap=D.MAX_ATTEMPTS;
   const entries=Object.values(doc.films||{}).filter(Boolean).filter(entry=>entry.reason!=='owner_dismissed');
   // Work still owed an answer (ADR 0252: the attempt cap ends nothing, so an entry past the former cap is owed too): an entry that is due now, or retained after a transport or not-now outcome (its retry time may be in the future: it is waiting, not done).
   const owed=entries.filter(entry=>(!(Date.parse(entry.nextAttemptAt)>now)||['transport','not_now','intent'].includes(D.classify(entry.reason))));
   const stamp=entry=>String(entry.queuedAt||entry.lastAttemptAt||'');
   const charged=entries.filter(entry=>['gone','definite'].includes(D.classify(entry.reason))).map(entry=>String(entry.lastAttemptAt||'')).filter(Boolean).sort();
   const ledger=typeof WatchlistD1!=='undefined'&&typeof WatchlistD1.admissionReport==='function'?await WatchlistD1.admissionReport(env,{now,overdueBefore:new Date(now-14*86400000).toISOString(),retainedReasons:[...D.TRANSPORT_REASONS]}):{ok:false};
   const backlogEntries=Object.values(backlog.ids||{}).filter(Boolean);
   const backlogCount=backlogEntries.length;
   // AIR-691: a non-empty backlog is the ordinary queue (an owner requeue or createMissing puts an id there whatever the free room); only a document with no free place for a waiting id is a cap refusal. Every entry but an
   // evictable `owner_dismissed` one holds a place (the same count the Diary phase uses for its free slots).
   const capacity=Number.isInteger(LetterboxdFacts.DIARY_IDENTITY_CAP)?LetterboxdFacts.DIARY_IDENTITY_CAP:200,held=entries.length,capFull=backlogCount>0&&held>=capacity;
   // The oldest place of any owed work: the baseline of "never answered" (every owed item has a durable queue time: its entry, its backlog record or its first-seen snapshot header).
   const times=[...owed.map(stamp),...backlogEntries.map(item=>String(item.queuedAt||'')),ledger.ok&&ledger.oldestWorkAt?String(ledger.oldestWorkAt):''].filter(Boolean).sort();
   const answers=[typeof doc.lastCheckAt==='string'?doc.lastCheckAt:'',charged.at(-1)||'',ledger.ok&&ledger.lastAnswerAt?String(ledger.lastAnswerAt):''].filter(Boolean).sort();
   return {lastCheckAt:answers.at(-1)||null,work:owed.length+backlogCount+(ledger.ok?ledger.pendingDue:0),oldestWorkAt:times[0]||null,atCap:entries.filter(entry=>(Number(entry.attempts)||0)>=cap).length,backlog:backlogCount,capHeld:held,capacity,capFull,backlogFull:backlogCount>=LetterboxdFacts.DIARY_BACKLOG_CAP,ledgerUnreadable:!ledger.ok,overdue:ledger.ok?ledger.overdue:null,overdueUnknown:ledger.ok?ledger.overdueUnknown:null};
  }catch{return {error:'unreadable'};}
 };
 // AIR-556. Prediction progress is confirmed work only, read through the same helpers as the Footer (enrichment.js: queue slices, retry budget, run
 // history, one 60-minute no-progress threshold). Progress is a productive batch or a drained run that proved an empty queue, taken from the run history,
 // the queue's own last batch and this document's stored clock (AIR-596, ADR 0210). A heartbeat, `already_running`, a noop wake-up, a queue recount, a moved
 // processed counter (it says a run completed since the last tick, not when) and a lost monitor document are never progress, and an unknown time is never "now":
 // without any evidence the clock starts at the first tick that saw eligible work (`unknownSince`, persisted), so the silence is bounded, not hidden.
 const predictionFacts=(env,now,previous)=>guarded(async()=>{
  let queue,computed=null;
  if(typeof PredictionComputedDiagnostics==='undefined'){
   queue=await loadJSON(env,predictionQueueKey);
   if(!queue)return {present:false};
  }else{
   const reader=PredictionComputedDiagnostics.readerFor(env);
   if(!reader)throw new Error('prediction_computed_diagnostics_unavailable');
   const loaded=await reader.operation({
    legacy:async()=>({computed:false,queue:await loadJSON(env,predictionQueueKey)}),
    filmId:async()=>({computed:true,inputs:await reader.monitorInputs()}),
   });
   if(!loaded.computed){queue=loaded.queue;if(!queue)return {present:false};}
   else computed=loaded.inputs;
  }
  const [latest,runs,lease]=await Promise.all([
   loadJSON(env,ENRICHMENT_KEY+'latest-run.json').catch(()=>null),
   diagnosticHistory(env,20).then(history=>history.runs).catch(()=>null),
   loadJSON(env,RUNNER_LEASE_KEY).catch(()=>null)]);
  const shared=computed?predictionProgressFacts({queue:{lastBatch:null,pending:null},runs,latestRun:latest,lease,now,slices:computed.slices}):predictionProgressFacts({queue,runs,latestRun:latest,lease,now});
  const slices=shared.slices;
  const evidenceAt=shared.lastProgressAt?Date.parse(shared.lastProgressAt):null;
  const processedTotal=computed?null:Number.isInteger(queue.metrics?.hotProcessedTotal)?queue.metrics.hotProcessedTotal:null;
  // Only a stored progress time that came from evidence is carried over: an earlier build stamped `now` when it had none.
  const known=Date.parse(predictionStoredClockAt(previous,now)||'');
  const candidates=[evidenceAt,Number.isFinite(known)?known:null].filter(value=>Number.isFinite(value)&&value<=now+300000);
  const lastProgressMs=candidates.length?Math.max(...candidates):null;
  // The unknown-age clock runs only across ticks that observed eligible work with no progress evidence: idle, deferred and unreadable ticks reset it, so work
  // that becomes eligible is measured from the first tick that saw it, never from an earlier quiet tick.
  const observingEligible=lastProgressMs===null&&Number.isInteger(shared.eligibleNow)&&shared.eligibleNow>0;
  const unknownSince=observingEligible?(Number.isFinite(Date.parse(previous?.unknownSince||''))?previous.unknownSince:iso(now)):null;
  // The orphan chain is counted after the progress time actually used, so a carried clock does not re-count starts that an evicted success preceded.
  const orphanStarts=predictionOrphansAfter(predictionRunEvidence({run:latest,recentRuns:runs,now}),lastProgressMs??-Infinity,now);
  const stall=predictionStallAssessment({now,sinceMs:lastProgressMs,eligibleNow:shared.eligibleNow,nextRetryAtMs:slices.nextRetryAt?Date.parse(slices.nextRetryAt):null,activeRun:shared.activeRun,activeStartedAtMs:shared.activeStartedAtMs,observedSinceMs:unknownSince?Date.parse(unknownSince):null,orphanStarts});
  return {present:true,pendingCount:computed?computed.pendingCount:Array.isArray(queue.pending)?queue.pending.length:null,processedTotal,lastProgressAt:lastProgressMs===null?null:iso(lastProgressMs),unknownSince,
   eligibleNow:shared.eligibleNow,outstanding:slices.outstanding,retryExhausted:slices.retryExhausted,nextRetryAt:slices.nextRetryAt,stall,activeRun:shared.activeRun,
   blockedReason:computed?null:queue.lastBatch?.stage==='blocked'?String(queue.lastBatch.reason||'').slice(0,40):null};
 });
 // AIR-816 (ADR 0244 node D8a): the poster stream is the canonical coverage from read-only D1, the same derivation Admin shows. It never throws: an unreadable coverage
 // says so itself. The weekly writer's checkpoint is not read here; its two write-once markers stay in the document, unchanged, for the footer row that still reads them.
 const catalogPosterFacts=env=>guarded(async()=>typeof CanonicalPosterRead==='undefined'?null:(await CanonicalPosterRead.canonicalPosterCoverage(env)).coverage);
 // AIR-572 / AIR-593. The canonical Producer, from bounded READ-ONLY D1: ONE reader (`CanonicalProducerWorkflow.readProducerMonitorFacts`, exactly three SQL
 // statements: the published (P,g) with its publication time, the chain by primary key, the run of that generation by index). No join over a catalog, no scan, no
 // write. The streak start (`noProgressSince`) survives a rollover of the published generation and is cleared only by proven progress. While the delivery hold is
 // on nothing is read and the clock is cleared, so lifting the hold gives the live Producer a full no-progress window (never an instant alert).
 // The clock and the facts are the pure `MonitorPolicy.canonicalProducerFacts`; the Footer calls this same reader with the stored clock and never writes it.
 // Failures (n_failed) and strikes are not progress. Answers null when the module is not bundled, {error:true} when a read fails.
 // `readOnly` (the Footer): the reader clock, which never dates progress by the read itself, and `clockState` of the stored clock it was given.
 const canonicalProducerFacts=(env,now,previous,{readOnly=false,previousReadable=true}={})=>guarded(async()=>{
  if(typeof CanonicalProducerWorkflow==='undefined'||!env?.DB)return null;
  if(CanonicalProducerWorkflow.PRODUCER_DELIVERY_HOLD===true)return policy().canonicalProducerFacts({held:true,now});
  const prior=typeof previous?.lastLabel==='string'&&previous.lastLabel&&previous.closed!==true?previous.lastLabel:null;
  const read=await CanonicalProducerWorkflow.readProducerMonitorFacts(env,{prior});
  return policy().canonicalProducerFacts({read,previous,now,readOnly,previousReadable});
 });
 // AIR-605: the Catalog Enrichment Producer from bounded READ-ONLY D1 reads (`CatalogEnrichmentStore.readMonitorFacts`). D1 is the authority of every fact: the Monitor keeps no enrichment clock or R2 record. A missing schema or control
 // row is a neutral fact, a read failure is {error:true}, and an unbundled module answers null.
 const catalogEnrichmentFacts=(env,now)=>guarded(async()=>{
  if(typeof CatalogEnrichmentStore==='undefined'||!env?.DB)return null;
  return CatalogEnrichmentStore.readMonitorFacts(env,{now});
 });
 // AIR-981 U3: the Person Enrichment status from the SAME shared read model as Events and the footer (`PersonEnrichmentStatus.readPersonEnrichmentStatus`), SHALLOW only (index-bounded; `deep` is an unindexed scan and never runs here).
// The lane is the Person executor's; `tickProgressAt`/`tickClosedAt` are its bounded `personProgressAt`/`personClosedAt`. Zero writes. Null when the module is not bundled, {error:true} when the read throws.
const personEnrichmentFacts=(env,now,catalogEnrichment)=>guarded(async()=>{
 if(typeof PersonEnrichmentStatus==='undefined'||!env?.DB)return null;
 const catalog=catalogEnrichment&&!catalogEnrichment.error?catalogEnrichment:null;
 // ADR 0289: the lane of the status model is the Person executor's own; the progress clocks still come from the catalog read
 const lane=catalog?.configured&&typeof CatalogEnrichmentStore?.readPersonLane==='function'?await CatalogEnrichmentStore.readPersonLane(env,catalog.control?.state):catalog;
 return PersonEnrichmentStatus.readPersonEnrichmentStatus(env,{now,sharedLane:lane,tickProgressAt:typeof catalog?.personProgressAt==='string'?catalog.personProgressAt:null,tickClosedAt:catalog?.personClosedAt??null});
});
 async function collect(env,now,state){
  const epg=await epgFacts(env);
  const [discovery,ratings,predictions,catalogPosters,letterboxd,canonicalProducer,catalogEnrichment]=await Promise.all([discoveryFacts(env,now,epg?.publishedRunId||null),ratingsFacts(env,now),predictionFacts(env,now,state?.predictions||null),catalogPosterFacts(env),letterboxdFacts(env,now),canonicalProducerFacts(env,now,state?.canonicalProducer||null),catalogEnrichmentFacts(env,now)]);
  const personEnrichment=await personEnrichmentFacts(env,now,catalogEnrichment);
  return {epg,discovery,ratings,predictions,...(catalogPosters===null?{}:{catalogPosters}),...(letterboxd?.mode==='external'?{letterboxdExternal:true}:letterboxd===null?{}:{letterboxd}),...(canonicalProducer===null?{}:{canonicalProducer}),...(catalogEnrichment===null?{}:{catalogEnrichment}),...(personEnrichment===null?{}:{personEnrichment})};
 }

 // ---- delivery: one transport chosen by deliberate configuration. `MONITOR_TRANSPORT` absent or `webhook` is the generic JSON webhook
 // (MONITOR_WEBHOOK_URL); `telegram` is the Telegram Bot API `sendMessage` (AIR-365); any other value is invalid and fails closed.
 // Neither payload carries titles, ratings, credentials or private data. A transport answers {ok, reason, retryAfterMs?}: reasons are fixed
 // codes, never response bodies, URLs or configuration values.
 const transportName=env=>{const value=env?.MONITOR_TRANSPORT;return value===undefined||value===null||value===''||value==='webhook'?'webhook':value==='telegram'?'telegram':'invalid';};
 // The token and chat id come only from Cloudflare secrets/bindings and are shape-checked; the destination is the fixed Bot API endpoint.
 const TELEGRAM_TOKEN=/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/,TELEGRAM_CHAT=/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;
 const telegramConfig=env=>{const token=typeof env?.MONITOR_TELEGRAM_BOT_TOKEN==='string'?env.MONITOR_TELEGRAM_BOT_TOKEN.trim():'',chat=typeof env?.MONITOR_TELEGRAM_CHAT_ID==='string'?env.MONITOR_TELEGRAM_CHAT_ID.trim():'';return TELEGRAM_TOKEN.test(token)&&TELEGRAM_CHAT.test(chat)?{token,chat}:null;};
 const channelReady=env=>{const name=transportName(env);return name==='telegram'?!!telegramConfig(env):name==='webhook'?!!httpsUrl(env?.MONITOR_WEBHOOK_URL):false;};
 // Plain text only (no markup mode is requested), so nothing is interpreted. The human-facing text (ADR 0206 decision 9) is rendered by the pure
 // MonitorMessage from the message's own fields: fixed Russian labels and emoji, typed metrics, Madrid times, the stable id as the last line.
 const telegramText=(message,overall,now)=>MonitorMessage.telegramText(message,{overall,now});
 const HOLD_MAX_MS=3600000,HOLD_DEFAULT_MS=60000;
 async function sendTelegram(env,message,overall,now){
  const config=telegramConfig(env);
  if(!config)return {ok:false,reason:'config_invalid'};
  let response;
  try{
   response=await fetch('https://api.telegram.org/bot'+config.token+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(SEND_TIMEOUT_MS),
    body:JSON.stringify({chat_id:config.chat,text:telegramText(message,overall,now),disable_web_page_preview:true})});
  }catch(error){return {ok:false,reason:error?.name==='TimeoutError'||error?.name==='AbortError'?'timeout':'network'};}
  let body=null;
  try{body=await response.json();}catch{body=null;}
  if(response.ok&&body&&body.ok===true)return {ok:true,reason:null};
  if(response.status===429){
   const seconds=Number(body?.parameters?.retry_after)||Number(response.headers?.get?.('retry-after'))||0;
   return {ok:false,reason:'rate_limited',retryAfterMs:Math.min(HOLD_MAX_MS,seconds>0?seconds*1000:HOLD_DEFAULT_MS)};
  }
  if(!body)return {ok:false,reason:response.ok?'malformed_response':'http_'+response.status};
  return {ok:false,reason:response.ok?'telegram_not_ok':'http_'+response.status};
 }
 async function sendWebhook(env,message,overall,now){
  const url=httpsUrl(env?.MONITOR_WEBHOOK_URL);
  if(!url)return {ok:false,reason:'config_invalid'};
  try{
   const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(SEND_TIMEOUT_MS),
    body:JSON.stringify({source:'iptv-monitor',id:message.id||null,at:iso(now),kind:message.kind,severity:message.severity,critical:message.critical===true,stream:message.stream,key:message.key,message:message.message,overall})});
   return response.ok?{ok:true,reason:null}:{ok:false,reason:'http_'+response.status};
  }catch(error){return {ok:false,reason:error?.name==='TimeoutError'||error?.name==='AbortError'?'timeout':'network'};}
 }
 async function sendMessage(env,message,overall,now){
  const name=transportName(env);
  if(name==='telegram')return sendTelegram(env,message,overall,now);
  if(name==='webhook')return sendWebhook(env,message,overall,now);
  return {ok:false,reason:'transport_invalid'};
 }
 // The external dead-man ping: an HTTPS GET to a service that alerts when it stops arriving. A Worker cannot observe its own total outage.
 async function heartbeat(env){
  const url=httpsUrl(env?.MONITOR_HEARTBEAT_URL);
  if(!url)return null;
  try{const response=await fetch(url,{method:'GET',signal:AbortSignal.timeout(SEND_TIMEOUT_MS)});return response.ok;}catch{return false;}
 }

 // One scheduled evaluation. Never throws into the cron handler.
 async function run(env,{now=Date.now()}={}){
  const current=mode(env);
  if(current==='off')return {ran:false,reason:'off'};
  let lease=null;
  try{
   // Validated before the first write: an invalid state is left exactly as it is.
   await readState(env);
   lease=await takeLease(env);
   if(!lease){log({mode:current,error:'monitor_lease_held'});return {ran:false,reason:'lease_held'};}
   await syncImport(env,lease,now);
   const state=await readState(env),doc=toDocument(state);
   const facts=await collect(env,now,doc);
   // AIR-596: an open predictions_no_progress incident (its alert entry) is passed to the policy, which keeps it open while the verdict cannot be read
   // and recovers it only on confirmed progress or proven absence of eligible work.
   const openPrediction=doc.alerts?.issues?.predictions_no_progress||null;
   // AIR-598: the open Discovery incident (either key) and the clock of an unconfirmed queue state are passed the same way: an unreadable or unconfirmed tick
   // keeps the incident open instead of recovering it, and an unconfirmed state is measured from the first tick that observed it.
   const discoveryKey=['discovery_stalled','discovery_unconfirmed'].find(key=>doc.alerts?.issues?.[key])||null;
   const openDiscovery=discoveryKey?{key:discoveryKey,...doc.alerts.issues[discoveryKey]}:null;
   const evaluation=policy().evaluateAll(facts,{predictions:{...(doc.predictions||{}),noProgressOpenSince:openPrediction?.firstSeenAt||null,openMetrics:openPrediction?.metrics||null,openMetricsAt:openPrediction?.metricsAt||null},
    alertsOpen:doc.alerts?.issues||{},legacy:doc.legacy||null,
    discovery:{open:openDiscovery,unknownSince:doc.discovery?.unknownSince||null},
    // AIR-692: the open canonical Producer no-progress incident is carried through an unready/unreadable tick or a stop without newer progress (no spurious recovery).
    canonicalProducer:{open:doc.alerts?.issues?.canonical_producer_no_progress?{key:'canonical_producer_no_progress',...doc.alerts.issues.canonical_producer_no_progress}:null}},now,{dailyDue:OrchestrationPolicy.dailyDue});
   const plan=policy().planAlerts(evaluation.issues,doc.alerts||{issues:{}},now,{retiredKeys:evaluation.retiredKeys});
   // Commit before delivery, under the lease: the plan's alert state and its messages with stable ids. Only the lease holder sends, so concurrent ticks never
   // both send. A message that is not delivered stays on its row and is retried with the same id. Delivery is at-least-once: a crash after the transport accepted
   // a message, or a failed settlement, repeats it, and the stable `id` lets the receiver drop the repeat. An undelivered message is kept until it is delivered.
   // Alert accounting (lastSentAt, sendCount, sendsToday) moves only when delivery succeeds, so a failed send never spends the cooldown or the
   // daily quota, and an alert that was never delivered raises no recovery: if its issue clears first it is cancelled and counted.
   const alerts=plan.state,prior=doc.alerts?.issues||{},day=iso(now).slice(0,10);
   // ADR 0206: a message queued before the retirement of `needs_owner` keeps its id (the receiver still drops a repeat) and is delivered as `degraded`, critical.
   const outbox=doc.outbox.map(item=>({...item}));
   let cancelled=doc.cancelledUndelivered,sequence=doc.queueSequence;
   // Reconcile the queue with the current issues: a pending alert of a cleared issue is cancelled (counted), and a pending recovery of an issue
   // that is active again is superseded (the new alert replaces it), so an obsolete "Recovered" is never sent.
   for(let index=outbox.length-1;index>=0;index--){
    const item=outbox[index];
    // AIR-951: a message of a key retired by a confirmed authority (the legacy daily Ratings issues) is dropped from the queue without delivery: neither its alert nor its recovery is evidence about the data.
    if((evaluation.retiredKeys||[]).includes(item.key)||(evaluation.retiredKeyPrefixes||[]).some(prefix=>String(item.key).startsWith(prefix))){outbox.splice(index,1);continue;}
    if(item.kind==='recovery'){if(alerts.issues[item.key])outbox.splice(index,1);}
    else if(!alerts.issues[item.key]){outbox.splice(index,1);cancelled++;}
   }
   for(const message of plan.sends){
    if(message.kind==='recovery'){
     // AIR-596: the prediction recovery names why it recovered (confirmed progress, or no eligible work), from the facts this tick evaluated.
     if(message.key==='predictions_no_progress'){const facts=evaluation.streams.find(stream=>stream.stream==='predictions')?.facts;message.message=policy().predictionRecoveryMessage(facts);
      if(['progress','no_eligible_work','retry_wait'].includes(facts?.recovery)){message.recoveryReason=facts.recovery;if(facts.recovery==='progress'&&facts.lastProgressAt)message.recoveryProgressAt=facts.lastProgressAt;}}
     // AIR-598: a Discovery stall recovered by the shared classification names its reason (a proven empty queue, the EPG-priority pause), never progress.
     if(message.key==='discovery_stalled'||message.key==='discovery_unconfirmed'){const facts=evaluation.streams.find(stream=>stream.stream==='discovery')?.facts,recovery=policy().discoveryRecovery(facts);message.message=recovery.message;if(recovery.reason)message.recoveryReason=recovery.reason;}
     outbox.push({...message,id:message.key+'|recovery|'+iso(now),queuedAt:iso(now),queueSeq:++sequence});continue;
    }
    const entry=alerts.issues[message.key],before=prior[message.key]||null;
    entry.lastSentAt=before?.lastSentAt||null;entry.sendCount=before?.sendCount||0;entry.sendsToday=before?.sendDay===day?before.sendsToday||0:0;
    const pending=outbox.find(item=>item.key===message.key&&item.kind!=='recovery');
    // `observedAt` is the tick this content describes (ADR 0206 decision 9); the id and queue time of a pending message stay as they were.
    if(pending){pending.severity=message.severity;pending.critical=message.critical===true;pending.message=message.message;pending.observedAt=iso(now);if(message.metrics)pending.metrics=message.metrics;else delete pending.metrics;if(message.metricsAt)pending.metricsAt=message.metricsAt;else delete pending.metricsAt;if(pending.kind!=='alert')pending.kind=message.kind;}
    else outbox.push({...message,id:message.key+'|'+message.kind+'|'+iso(now),queuedAt:iso(now),observedAt:iso(now),queueSeq:++sequence});
   }
   const rows=toRows({alerts,outbox}),before=new Map(state.rows.map(row=>[row.issue_key,JSON.stringify(COLUMNS.map(column=>row[column]))]));
   const predictions=facts.predictions?.present?{progressAt:facts.predictions.lastProgressAt,unknownSince:facts.predictions.unknownSince}:doc.predictions;
   const producerClock=facts.canonicalProducer&&!facts.canonicalProducer.error?(facts.canonicalProducer.clock||null):doc.canonicalProducer;
   const streams=evaluation.streams.map(stream=>({stream:stream.stream,state:stream.state,issues:stream.issues.map(item=>({key:item.key,severity:item.severity,critical:item.critical===true}))}));
   const progress=stamp(predictions?.progressAt);
   const committed=await commit(env,lease,[
    ...[...before.keys()].filter(key=>!rows.has(key)).map(key=>bind(env,'DELETE FROM monitor_incident WHERE issue_key=? AND '+FENCE,key,...fence(lease))),
    ...[...rows.values()].filter(row=>before.get(row.issue_key)!==JSON.stringify(COLUMNS.map(column=>row[column]??null))).map(row=>upsert(env,lease,row)),
    setControl(env,lease,'status_overall=?, status_streams=?, prediction_progress_at=?, prediction_progress_basis=?, prediction_unknown_since=?, discovery_unknown_since=?, producer_clock=?, ratings_superseded=?, cancelled_undelivered=?, queue_sequence=?, heartbeat_at=?',
     [evaluation.overall,JSON.stringify(streams),progress,progress?'evidence':null,stamp(predictions?.unknownSince),stamp(evaluation.streams.find(stream=>stream.stream==='discovery')?.facts?.unknownSince),
      producerClock?JSON.stringify(producerClock):null,evaluation.legacy?1:0,cancelled,sequence,iso(now)]),
   ]);
   if(!committed.held){log({mode:'on',overall:evaluation.overall,claimed:false});return {ran:true,mode:'on',overall:evaluation.overall,sent:0,failed:0,saved:false};}
   // Delivery is budgeted per tick: at most SEND_BUDGET attempts, and the tick stops after SEND_FAIL_STOP consecutive failures (the channel is
   // evidently down), so a long outage costs a bounded number of HTTP timeouts and never holds the cron or the other monitor work hostage.
   // The queue is FIFO, an attempted-but-failed message moves to the tail so one bad message cannot starve the rest, and whatever is not attempted
   // waits for the next tick. A rate limit (Telegram 429) is not slept on: its retry_after becomes a persisted hold, and ticks before it make no attempt.
   const queued=[...outbox].sort((a,b)=>a.queueSeq-b.queueSeq);
   const delivered=new Set(),failedIds=new Set();
   let attempts=0,streak=0,holdUntil=null,lastFailure=doc.lastDeliveryFailure,succeeded=false;
   const held=Date.parse(committed.holdUntil||'')>now;
   for(const message of held?[]:queued){
    if(attempts>=SEND_BUDGET||streak>=SEND_FAIL_STOP)break;
    attempts++;
    const result=await sendMessage(env,message,evaluation.overall,now);
    if(result.ok){delivered.add(message.id);streak=0;succeeded=true;}
    else{failedIds.add(message.id);streak++;lastFailure={at:iso(now),reason:result.reason};if(result.retryAfterMs){holdUntil=iso(now+result.retryAfterMs);break;}}
   }
   let saved=true;
   if(attempts){
    // ADR 0206: a delivered alert-type message settles at its successful delivery, not at the time it was queued: the reminder interval counts from
    // `now`, and the send is charged to the UTC day of delivery. Settled by message id.
    const day=iso(now).slice(0,10),failure=succeeded&&!failedIds.size?null:lastFailure;
    try{
     const settled=await commit(env,lease,[
      ...queued.filter(item=>delivered.has(item.id)).map(item=>item.kind==='recovery'
       ?bind(env,'DELETE FROM monitor_incident WHERE msg_id=? AND phase=? AND '+FENCE,item.id,'recovering',...fence(lease))
       :bind(env,'UPDATE monitor_incident SET msg_id=NULL, msg_kind=NULL, msg_queue_seq=NULL, msg_queued_at=NULL, msg_critical=NULL, msg_text=NULL, msg_first_seen_at=NULL, msg_observed_at=NULL, msg_metrics=NULL, msg_metrics_at=NULL, last_sent_at=?, send_count=send_count+1, sends_today=CASE WHEN send_day=? THEN sends_today+1 ELSE 1 END, send_day=? WHERE msg_id=? AND phase=? AND '+FENCE,iso(now),day,day,item.id,'open',...fence(lease))),
      ...queued.filter(item=>failedIds.has(item.id)).map(item=>bind(env,'UPDATE monitor_incident SET msg_queue_seq=? WHERE msg_id=? AND '+FENCE,++sequence,item.id,...fence(lease))),
      setControl(env,lease,HOLD_SQL+', delivery_failure_at=?, delivery_failure_reason=?, queue_sequence=?',[...holdParams(holdUntil,now),failure?.at??null,failure?String(failure.reason||'unknown').slice(0,60):null,sequence]),
     ]);
     saved=settled.held;
    }catch{saved=false;}
   }
   const released=await releaseLease(env,lease);lease=null;
   // The ping only when every state read and write succeeded (ADR 0272 decisions 3 and 4).
   if(saved&&released)await heartbeat(env);
   log({mode:'on',overall:evaluation.overall,issues:evaluation.issues.map(item=>item.key),sent:delivered.size,failed:failedIds.size,pending:queued.length-delivered.size,attempts,saved});
   return {ran:true,mode:'on',overall:evaluation.overall,sent:delivered.size,failed:failedIds.size,pending:queued.length-delivered.size,saved};
  }catch(error){
   const reason={[UNAVAILABLE]:'unavailable',[INVALID]:'invalid_state',[REFUSED]:'import_refused'}[error?.monitorCode]||'error';
   log({mode:current,error:error?.monitorCode||String(error?.message||'error').slice(0,120)});return {ran:false,reason};
  }finally{
   if(lease)await releaseLease(env,lease).catch(()=>null);
  }
 }

 // The stored result as a pure read: nothing is evaluated, written or sent. An unreadable or invalid state is never healthy: `stored: false`, `unavailable: true`.
 async function status(env,now=Date.now()){
  let control=null,rows=[],unavailable=false;
  try{({control,rows}=await readState(env));}catch{unavailable=true;}
  const imported=!!control?.imported_at,doc=imported?toDocument({control,rows}):null;
  const heartbeatAt=Date.parse((imported&&control.heartbeat_at)||'');
  return {mode:mode(env),readAt:iso(now),stored:imported,...(unavailable?{unavailable:true}:{}),heartbeatAt:Number.isFinite(heartbeatAt)?iso(heartbeatAt):null,heartbeatAgeMs:Number.isFinite(heartbeatAt)?Math.max(0,now-heartbeatAt):null,
   outbox:doc?doc.outbox.length:0,outboxOldestAt:doc?doc.outbox.map(item=>item.queuedAt).sort()[0]||null:null,cancelledUndelivered:doc?.cancelledUndelivered||0,overall:(imported&&control.status_overall)||null,
   streams:imported?control.streams:[],
   openIssues:Object.entries(doc?.alerts.issues||{}).map(([key,entry])=>({key,severity:entry.severity,critical:entry.critical===true,firstSeenAt:entry.firstSeenAt,sendCount:entry.sendCount})),
   transport:transportName(env),alerting:channelReady(env),holdUntil:doc?.holdUntil||null,lastDeliveryFailure:doc?.lastDeliveryFailure||null,deadman:!!httpsUrl(env?.MONITOR_HEARTBEAT_URL),sideEffects:'none'};
 }

 // A synthetic test message through the real channel. It changes only the test stamp and the delivery hold, each by a conditional update; it takes no lease.
 async function test(env,now=Date.now()){
  // A synthetic message is an outward send and a write: only MONITOR=on may do it.
  if(mode(env)!=='on')return {sent:false,reason:'off'};
  if(!channelReady(env))return {sent:false,reason:'no_channel'};
  let control;
  // The whole state is validated: an invalid row anywhere sends and writes nothing.
  try{({control}=await readState(env));}catch{return {sent:false,reason:'unavailable'};}
  if(!control.imported_at)return {sent:false,reason:'not_imported'};
  if(Date.parse(control.hold_until||'')>now)return {sent:false,reason:'rate_limited',holdUntil:control.hold_until};
  const last=Date.parse(control.last_test_at||'');
  if(Number.isFinite(last)&&now-last<TEST_COOLDOWN_MS)return {sent:false,reason:'recent',lastTestAt:control.last_test_at};
  // Claim first: the cooldown stamp is committed before the message is sent, so concurrent requests cannot both send.
  try{
   const claimed=await query(()=>bind(env,'UPDATE monitor_control SET last_test_at=? WHERE id=1 AND contract_version=? AND imported_at IS NOT NULL AND (last_test_at IS NULL OR last_test_at<=?) AND (hold_until IS NULL OR hold_until<=?) RETURNING id',iso(now),CONTRACT_VERSION,iso(now-TEST_COOLDOWN_MS),iso(now)).first());
   if(!claimed)return {sent:false,reason:'concurrent'};
  }catch{return {sent:false,reason:'unavailable'};}
  const result=await sendMessage(env,{id:'monitor_test|'+iso(now),kind:'test',severity:'test',stream:'monitor',key:'monitor_test',message:'Test alert from the IPTV monitor. No incident.'},control.status_overall||'unknown',now);
  if(!result.ok){
   const hold=result.retryAfterMs?iso(now+result.retryAfterMs):null;
   await query(()=>database(env).batch([
    bind(env,'UPDATE monitor_control SET last_test_at=? WHERE id=1 AND last_test_at=?',control.last_test_at,iso(now)),
    bind(env,'UPDATE monitor_control SET '+HOLD_SQL+' WHERE id=1',...holdParams(hold,now)),
   ])).catch(()=>null);
   return {sent:false,reason:'delivery_failed'};
  }
  return {sent:true,at:iso(now)};
 }
 return {STATE_KEY,mode,run,status,test,collect,footerClocks,canonicalProducerFacts,internals:{telegramText}};
})();
