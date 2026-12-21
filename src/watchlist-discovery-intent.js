// ADR 0232, AIR-697. A captured handoff re-arms only a same-generation owner that stopped because the lap
// was complete or the backlog was empty. Continuation and the starting owner commit in one batch. A crash
// after that batch leaves the successor id in place; the next call creates that id and does not write again.
// An interrupted or backoff continuation is left untouched. Capture off and a schema below 59 do nothing.

const WATCHLIST_REARM_REASONS=new Set(['complete','backlog_empty']);

function watchlistInstanceId(programmeRunId,series){
 const compact=String(programmeRunId||'').replace(/[^0-9A-Za-z]/g,'').slice(0,32)||'none';
 const n=Number.isInteger(series)&&series>=0?series:0;
 return `discovery_${compact}_${n}`;
}
function itemRemainder(status){
 return !!status&&['remaining','cheapRemaining','deferred','waitingRetry'].some(name=>status[name]>0);
}
function statusPinnedToHop(status,continuation,published){
 return !!status&&status.programmeRunId===published&&typeof continuation?.hopId==='string'&&continuation.hopId&&status.hopId===continuation.hopId&&!status.error;
}
function drainedContinuation(workflow,continuation,published){
 if(!continuation||continuation.programmeRunId!==published||continuation.retryAt||continuation.stage==='interrupted'||continuation.stage==='error')return false;
 if(['backoff','interrupted','error'].includes(continuation.reason))return false;
 if(workflow?.reason==='complete')return continuation.stage==='complete'&&continuation.reason==null&&continuation.remainingChunks===0;
 if(workflow?.reason==='backlog_empty')return continuation.stage==='paused'&&continuation.reason==='chunk_budget'&&continuation.remainingChunks===0;
 return false;
}
function admittedSuccessor(workflow,continuation,published){
 if(workflow?.ownerKind!=='watchlist'||continuation?.reason!=='watchlist_admission'||continuation.programmeRunId!==published)return false;
 if(!workflow?.instanceId||workflow.programmeRunId!==published||!Number.isInteger(workflow.series))return false;
 return workflow.instanceId===watchlistInstanceId(published,workflow.series);
}

function classifyWatchlistWake({capture,sourceAhead,pendingHandoff,watermark,current,nextDue,workflow,continuation,status,now,published}){
 if(capture!=='capture')return {action:'dormant',reason:'capture_off'};
 if(!Number.isInteger(watermark)||!Number.isInteger(current)||watermark>current)return {action:'fail_closed',reason:'watchlist_unreadable'};
 if(nextDue!=null&&!Number.isFinite(Date.parse(nextDue)))return {action:'fail_closed',reason:'watchlist_unreadable'};
 const due=typeof nextDue==='string'&&Date.parse(nextDue)<=now;
 const owed=sourceAhead===true||pendingHandoff===true||due;
 if(!owed)return {action:'idle',reason:'handed_off'};
 if(!workflow||!published||workflow.programmeRunId!==published)return {action:'fail_closed',reason:'stale_generation'};
 if(!continuation?.programmeRunId||continuation.programmeRunId!==published)return {action:'fail_closed',reason:'continuation_guard'};
 if(workflow.recovery?.quarantined||workflow.reason==='recovery_exhausted')return {action:'fail_closed',reason:'recovery_exhausted'};
 const recoveryDue=Date.parse(workflow.recovery?.dueAt||'');
 if(Number.isFinite(recoveryDue)&&recoveryDue>now)return {action:'waiting',reason:'recovery_waiting',dueAt:workflow.recovery.dueAt};
 const phase=workflow.phase;
 if((phase==='starting'||phase==='uncertain')&&admittedSuccessor(workflow,continuation,published))return {action:phase==='uncertain'?'reconcile':'attach',reason:phase==='uncertain'?'lost_create':'admitted',instanceId:workflow.instanceId,series:workflow.series};
 if(['running','waiting'].includes(phase)&&workflow.instanceId)return {action:'reuse',reason:'live_owner',instanceId:workflow.instanceId,series:workflow.series??0};
 if(phase==='starting'||phase==='uncertain')return {action:'fail_closed',reason:'owner_unreadable'};
 if(!drainedContinuation(workflow,continuation,published))return {action:'fail_closed',reason:'continuation_guard'};
 if(phase==='stopped'&&WATCHLIST_REARM_REASONS.has(workflow.reason)){
  // AIR-970: a drained complete / backlog_empty owner is not owed work. Watchlist must not invent a
  // remainingChunks ≥ 1 hop until the item queue has a real remainder. A leftover chunk budget is not that remainder.
  if(!itemRemainder(status))return {action:'idle',reason:'queue_empty'};
  if(!statusPinnedToHop(status,continuation,published))return {action:'fail_closed',reason:'continuation_guard'};
  const series=(Number.isInteger(workflow.series)?workflow.series:0)+1;
  return {action:'rearm',reason:due&&!sourceAhead&&!pendingHandoff?'due_retry':'source_ahead',series};
 }
 return {action:'fail_closed',reason:'owner_unreadable'};
}

function watchlistRefusal(error){
 if(error?.code==='discovery_window')return {started:false,action:'fail_closed',reason:'projector_window',windowUntil:error.window?.expiresAt??null};
 if(error?.code==='discovery_epg_priority')return {started:false,action:'fail_closed',reason:'epg_priority',windowUntil:Number.isFinite(Date.parse(error?.priority?.nextCatchUpAt))?Date.parse(error.priority.nextCatchUpAt):null};
 return null;
}

// AIR-697 / ADR 0232 decisions 2 and 7: a proven-empty item queue must not invent a hop (AIR-970), but a pending
// handoff, a source-ahead version or a due acknowledgement still needs receipts and targeted settlement. The
// existing chunk path is the only writer today; this lease is the same Discovery fence those writes already use,
// then it is released. Busy, a foreign holder, a window and the EPG pause leave the rows pending for the next tick.
async function settleIdleWatchlistHandoff(env,summary,programmeRunId,now){
 const owed=summary.sourceAhead===true||summary.pendingHandoff===true||(typeof summary.nextDue==='string'&&Number.isFinite(Date.parse(summary.nextDue))&&Date.parse(summary.nextDue)<=now);
 if(!owed)return {ok:true,outcome:'idle'};
 const record=typeof recordPendingReceipts==='function'?recordPendingReceipts:(typeof WatchlistDiscoveryAck!=='undefined'?WatchlistDiscoveryAck.recordPendingReceipts:null);
 if(typeof DiscoveryAuthority?.acquireLease!=='function'||typeof record!=='function')return {ok:false,reason:'workflow_unavailable'};
 let taken;
 try{taken=await DiscoveryAuthority.acquireLease(env,{programmeRunId});}
 catch(error){return watchlistRefusal(error)||{ok:false,reason:'continuation_unconfirmed'};}
 if(!taken?.lease?.id)return {ok:true,outcome:'busy'};
 try{
  try{await record(env,{leaseId:taken.lease.id,programmeGeneration:programmeRunId,clock:()=>now});}catch{}
  const settle=typeof settleReadyReceipts==='function'?settleReadyReceipts:(typeof WatchlistDiscoverySettle!=='undefined'?WatchlistDiscoverySettle.settleReadyReceipts:null);
  if(typeof settle==='function'){
   const normalize=typeof epgTitleParts==='function'?text=>epgTitleParts(text).normalizedTitle:undefined;
   const binding=typeof AvailabilityBinding!=='undefined'?AvailabilityBinding:null;
   const candidatesFor=typeof WatchlistDiscoveryCoverage!=='undefined'&&normalize?filmId=>WatchlistDiscoveryCoverage.lookupCoverage(env,{filmId,programmeGeneration:programmeRunId,normalize,binding}):null;
   const assign=typeof DiscoveryAuthority.assignObservationSlots==='function'
    ?(key,filmId)=>DiscoveryAuthority.assignObservationSlots(env,{observationKey:key,programmeRunId,expectedFilmId:filmId},{lease:taken.lease})
    :async()=>({outcomes:{},skipped:[],reason:null});
   try{await settle(env,{leaseId:taken.lease.id,programmeGeneration:programmeRunId,candidatesFor,binding,assign,clock:()=>now});}catch{}
  }
  const advance=typeof advanceHandoff==='function'?advanceHandoff:(typeof WatchlistDiscoveryAck!=='undefined'?WatchlistDiscoveryAck.advanceHandoff:null);
  if(typeof advance==='function')try{await advance(env,{now});}catch{}
  return {ok:true,outcome:'settled'};
 }finally{
  if(typeof DiscoveryAuthority.releaseLease==='function')try{await DiscoveryAuthority.releaseLease(env,taken.lease);}catch{}
 }
}

async function ensureWatchlistDiscovery(env,nowMs){
 const now=Number.isFinite(nowMs)?nowMs:Date.now();
 const readSummary=typeof readHandoffSummary==='function'?readHandoffSummary:(typeof WatchlistDiscoveryAck!=='undefined'?WatchlistDiscoveryAck.readHandoffSummary:null);
 if(typeof discoveryWorkflowAdmission!=='function'||typeof readSummary!=='function'||typeof createWorkflowInstance!=='function'||typeof discoveryInstanceId!=='function')return {started:false,action:'fail_closed',reason:'workflow_unavailable'};
 const admitted=await discoveryWorkflowAdmission(env);
 if(!admitted.ok)return {started:false,action:'fail_closed',reason:admitted.reason,...(admitted.windowUntil!==undefined?{windowUntil:admitted.windowUntil}:{})};
 let summary;
 try{summary=await readSummary(env);}catch{return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};}
 if(!summary?.ok)return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};
 if(!summary.present||summary.capture!=='capture')return {started:false,action:'dormant',reason:summary.present?'capture_off':'schema_absent'};
 // Post-close handoff reconcile (ADR 0232 decision 2). Best effort: a refusal leaves the handoff pending and never blocks the wake decision below.
 if(summary.sourceAhead===true||summary.pendingHandoff===true){
  const advance=typeof advanceHandoff==='function'?advanceHandoff:(typeof WatchlistDiscoveryAck!=='undefined'?WatchlistDiscoveryAck.advanceHandoff:null);
  if(typeof advance==='function'){
   let moved=null;
   try{moved=await advance(env,{now});}catch{moved=null;}
   if(moved?.advanced>0){
    // The summary after an advance is read under the same contract as the first one: an unreadable, absent or non-capture reading fails closed (capture proven off is dormant) and keeps the durable advance.
    let again;
    try{again=await readSummary(env);}catch{return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};}
    if(!again?.ok)return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};
    if(!again.present||again.capture!=='capture')return {started:false,action:'dormant',reason:again.present?'capture_off':'schema_absent'};
    summary=again;
   }
  }
 }
 let lease;
 try{lease=await DiscoveryAuthority.readLease(env);}catch{return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};}
 if(!lease?.handled)return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};
 if(lease.lease&&Number(lease.lease.expiresAt)>now)return {started:false,action:'fail_closed',reason:'busy'};
 const state=await readWorkflowState(env);
 const stored=await readContinuation(env);
 let status=null;
 try{status=typeof loadJSON==='function'?await loadJSON(env,'epg/discovery-status.json'):null;}catch{return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};}
 const plan=classifyWatchlistWake({capture:'capture',sourceAhead:summary.sourceAhead===true,pendingHandoff:summary.pendingHandoff===true,watermark:summary.watermark,current:summary.current,nextDue:summary.nextDue,workflow:state.record,continuation:stored.record,status,now,published:admitted.programmeRunId});
 if(!['rearm','reconcile','attach'].includes(plan.action)){
  if(plan.action==='idle'&&plan.reason==='queue_empty'){
   let idle;
   try{idle=await settleIdleWatchlistHandoff(env,summary,admitted.programmeRunId,now);}
   catch(error){return watchlistRefusal(error)||{started:false,...plan};}
   if(idle?.action==='fail_closed')return {started:false,...idle};
  }
  return {started:false,...plan};
 }
 const workflow=state.record;
 if(plan.action==='reconcile'||plan.action==='attach'){
  return claimAdmittedInstance(env,{programmeRunId:admitted.programmeRunId,instanceId:plan.instanceId,series:plan.series,captureGeneration:summary.captureGeneration,workflowRevision:workflowRevisionOf(state.etag),continuationRevision:continuationRevisionOf(stored.etag),workflowRecord:workflow,recovery:workflow.recovery||null,now});
 }
 const series=plan.series;
 const instanceId=discoveryInstanceId(admitted.programmeRunId,series);
 const carry={...(workflow.report?{report:workflow.report}:{}),...(Array.isArray(workflow.outbox)?{outbox:workflow.outbox}:{}),...(workflow.rollover&&typeof workflow.rollover==='object'?{rollover:workflow.rollover}:{})};
 const useful={...(workflow.lastUsefulProgressAt?{lastUsefulProgressAt:workflow.lastUsefulProgressAt}:{}),...(workflow.usefulProgressTrackedSince?{usefulProgressTrackedSince:workflow.usefulProgressTrackedSince}:{})};
 const owner={schemaVersion:1,...carry,...useful,ownerKind:'watchlist',programmeRunId:admitted.programmeRunId,series,instanceId,phase:'starting',updatedAt:new Date(now).toISOString(),waitingUntil:null,reason:null,chunksThisInstance:0,lastProgress:null,recovery:null,versionId:null,createdVersionId:typeof discoveryWorkerVersion==='function'?discoveryWorkerVersion(env):null};
 const next={...(stored.record||{}),stage:'scheduled',reason:'watchlist_admission',programmeRunId:admitted.programmeRunId,remainingChunks:Math.max(1,Number(stored.record?.remainingChunks)||0),retryAt:null,nextCatchUpAt:null,at:new Date(now).toISOString()};
 let written;
 try{written=await DiscoveryAuthority.rearmWatchlistDiscovery(env,{programmeRunId:admitted.programmeRunId,continuationEtag:stored.etag,workflowEtag:state.etag,continuationRecord:next,workflowRecord:owner,captureGeneration:summary.captureGeneration,now});}
 catch(error){return watchlistRefusal(error)||{started:false,action:'fail_closed',reason:'continuation_unconfirmed'};}
 if(!written?.saved)return {started:false,action:'fail_closed',reason:'continuation_unconfirmed'};
 const admittedState=await readWorkflowState(env);
 const admittedRecord=admittedState.record;
 const admittedContinuation=await readContinuation(env);
 if(admittedRecord?.ownerKind!=='watchlist'||admittedRecord.instanceId!==instanceId)return {started:false,action:'fail_closed',reason:'continuation_unconfirmed'};
 return claimAdmittedInstance(env,{programmeRunId:admitted.programmeRunId,instanceId,series,captureGeneration:summary.captureGeneration,workflowRevision:workflowRevisionOf(admittedState.etag),continuationRevision:continuationRevisionOf(admittedContinuation.etag),workflowRecord:admittedRecord,recovery:null,now});
}
function workflowRevisionOf(etag){return String(etag||'').startsWith('d1:workflow:')?Number(String(etag).slice('d1:workflow:'.length)):NaN;}
function continuationRevisionOf(etag){return String(etag||'').startsWith('d1:')&&!String(etag||'').startsWith('d1:workflow:')?Number(String(etag).slice(3)):NaN;}
async function claimAdmittedInstance(env,{programmeRunId,instanceId,series,captureGeneration,workflowRevision,continuationRevision,workflowRecord,recovery,now}){
 if(workflowRecord?.ownerKind!=='watchlist'||workflowRecord.instanceId!==instanceId||workflowRecord.phase==='stopped'||workflowRecord.recovery?.quarantined)return {started:false,action:'fail_closed',reason:'continuation_unconfirmed',programmeRunId,instanceId,series};
 let claimed;
 try{claimed=await DiscoveryAuthority.confirmWatchlistAdmission(env,{programmeRunId,instanceId,series,captureGeneration,workflowRevision,continuationRevision,workflowRecord,now});}
 catch(error){return watchlistRefusal(error)||{started:false,action:'fail_closed',reason:'continuation_unconfirmed'};}
 if(!claimed?.saved)return {started:false,action:'fail_closed',reason:'continuation_unconfirmed',programmeRunId,instanceId,series};
 const created=await createWorkflowInstance(env,programmeRunId,series,instanceId,null,recovery,workflowRecord,{claimed:true});
 return {started:created.started===true,action:created.started?'attached':'fail_closed',reason:created.reason,programmeRunId,instanceId,series,...(created.dueAt?{dueAt:created.dueAt}:{}),...(created.windowUntil!==undefined?{windowUntil:created.windowUntil}:{})};
}
