// ADR 0232, AIR-697. A captured handoff re-arms only a same-generation owner that stopped because the lap
// was complete or the backlog was empty. The continuation write and the successor create are two commits.
// A crash after the continuation write leaves that reason in place; the next call creates the same series
// and does not write the continuation again. Capture off and a schema below 59 do nothing.

const WATCHLIST_REARM_REASONS=new Set(['complete','backlog_empty']);

function classifyWatchlistWake({capture,sourceAhead,pendingHandoff,watermark,current,nextDue,workflow,continuation,now,published}){
 if(capture!=='capture')return {action:'dormant',reason:'capture_off'};
 if(!Number.isInteger(watermark)||!Number.isInteger(current)||watermark>current)return {action:'fail_closed',reason:'watchlist_unreadable'};
 if(nextDue!=null&&!Number.isFinite(Date.parse(nextDue)))return {action:'fail_closed',reason:'watchlist_unreadable'};
 const due=typeof nextDue==='string'&&Date.parse(nextDue)<=now;
 const owed=sourceAhead===true||pendingHandoff===true||due;
 if(!owed)return {action:'idle',reason:'handed_off'};
 if(!workflow||!published||workflow.programmeRunId!==published)return {action:'fail_closed',reason:'stale_generation'};
 if(continuation?.programmeRunId&&continuation.programmeRunId!==published)return {action:'fail_closed',reason:'stale_generation'};
 if(workflow.recovery?.quarantined||workflow.reason==='recovery_exhausted')return {action:'fail_closed',reason:'recovery_exhausted'};
 const recoveryDue=Date.parse(workflow.recovery?.dueAt||'');
 if(Number.isFinite(recoveryDue)&&recoveryDue>now)return {action:'waiting',reason:'recovery_waiting',dueAt:workflow.recovery.dueAt};
 const phase=workflow.phase;
 if(['starting','running','waiting'].includes(phase)&&workflow.instanceId)return {action:'reuse',reason:'live_owner',instanceId:workflow.instanceId,series:workflow.series??0};
 if(phase==='uncertain'&&workflow.instanceId)return {action:'reconcile',reason:'lost_create',instanceId:workflow.instanceId,series:workflow.series??0};
 if(phase==='stopped'&&WATCHLIST_REARM_REASONS.has(workflow.reason)){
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

async function ensureWatchlistDiscovery(env,nowMs){
 const now=Number.isFinite(nowMs)?nowMs:Date.now();
 if(typeof discoveryWorkflowAdmission!=='function'||typeof readHandoffSummary!=='function'||typeof createWorkflowInstance!=='function'||typeof discoveryInstanceId!=='function')return {started:false,action:'fail_closed',reason:'workflow_unavailable'};
 const admitted=await discoveryWorkflowAdmission(env);
 if(!admitted.ok)return {started:false,action:'fail_closed',reason:admitted.reason,...(admitted.windowUntil!==undefined?{windowUntil:admitted.windowUntil}:{})};
 let summary;
 try{summary=await readHandoffSummary(env);}catch{return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};}
 if(!summary?.ok)return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};
 if(!summary.present||summary.capture!=='capture')return {started:false,action:'dormant',reason:summary.present?'capture_off':'schema_absent'};
 let lease;
 try{lease=await DiscoveryAuthority.readLease(env);}catch{return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};}
 if(!lease?.handled)return {started:false,action:'fail_closed',reason:'watchlist_unreadable'};
 if(lease.lease&&Number(lease.lease.expiresAt)>now)return {started:false,action:'fail_closed',reason:'busy'};
 const state=await readWorkflowState(env);
 const stored=await readContinuation(env);
 const plan=classifyWatchlistWake({capture:'capture',sourceAhead:summary.sourceAhead===true,pendingHandoff:summary.pendingHandoff===true,watermark:summary.watermark,current:summary.current,nextDue:summary.nextDue,workflow:state.record,continuation:stored.record,now,published:admitted.programmeRunId});
 if(plan.action!=='rearm'&&plan.action!=='reconcile')return {started:false,...plan};
 const workflow=state.record;
 if(plan.action==='reconcile')return createWorkflowInstance(env,admitted.programmeRunId,workflow.series||0,workflow.instanceId,state.etag,workflow.recovery||null,workflow);
 const ready=stored.record?.reason==='watchlist_admission'&&stored.record.programmeRunId===admitted.programmeRunId&&Number(stored.record.remainingChunks)>0;
 if(!ready){
  const next={...(stored.record||{}),stage:'scheduled',reason:'watchlist_admission',programmeRunId:admitted.programmeRunId,remainingChunks:Math.max(1,Number(stored.record?.remainingChunks)||0),retryAt:null,nextCatchUpAt:null,at:new Date(now).toISOString()};
  let written;
  try{written=await DiscoveryAuthority.writeContinuation(env,next,stored.etag);}
  catch(error){return watchlistRefusal(error)||{started:false,action:'fail_closed',reason:'continuation_unconfirmed'};}
  if(!written?.saved)return {started:false,action:'fail_closed',reason:'continuation_unconfirmed'};
 }
 const series=(Number.isInteger(workflow?.series)?workflow.series:0)+1;
 return createWorkflowInstance(env,admitted.programmeRunId,series,discoveryInstanceId(admitted.programmeRunId,series),state.etag,null,workflow);
}
