// ADR 0232, AIR-697. The Watchlist wake reads one handoff summary and either stops, reuses the live owner,
// or re-arms a terminal continuation. Capture off and a schema below 59 do nothing. This file writes no acknowledgement.

function classifyWatchlistWake({capture,sourceAhead,pendingHandoff,watermark,current,nextDue,workflow,continuation,now}){
 if(capture!=='capture')return {action:'dormant',reason:'capture_off'};
 if(!Number.isInteger(watermark)||!Number.isInteger(current))return {action:'fail_closed',reason:'unavailable'};
 const due=typeof nextDue==='string'&&Date.parse(nextDue)<=now;
 const owed=sourceAhead===true||pendingHandoff===true||due;
 const phase=workflow?.phase||null;
 const live=['starting','running','waiting'].includes(phase);
 if(!owed)return {action:'idle',reason:'handed_off'};
 if(live&&workflow?.instanceId)return {action:'reuse',reason:'live_owner',instanceId:workflow.instanceId,series:workflow.series??0};
 if(phase==='uncertain'&&workflow?.instanceId)return {action:'reconcile',reason:'lost_create',instanceId:workflow.instanceId,series:workflow.series??0};
 const stopped=phase==='stopped'||phase===null||continuation?.stage==='complete'||continuation?.reason==='idle'||continuation?.remainingChunks===0;
 if(!stopped)return {action:'fail_closed',reason:'owner_unreadable'};
 const series=(Number.isInteger(workflow?.series)?workflow.series:0)+1;
 return {action:'rearm',reason:due&&!sourceAhead&&!pendingHandoff?'due_retry':'source_ahead',series,instanceId:workflow?.programmeRunId?'discovery_'+workflow.programmeRunId+'_'+series:null};
}

async function readWatchlistWakeFacts(env,now){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function')return {action:'dormant',reason:'no_binding'};
 let version,wake,watermark,current,pending,due;
 try{
  version=await db.prepare('SELECT version FROM schema_contract WHERE id=1').first();
  if(!version||Number(version.version)<59)return {action:'dormant',reason:'schema_absent'};
  wake=await db.prepare('SELECT mode FROM watchlist_discovery_wake WHERE id=1').first();
  if(wake?.mode!=='capture')return {action:'dormant',reason:'capture_off'};
  watermark=await db.prepare('SELECT version FROM watchlist_discovery_watermark WHERE id=1').first();
  current=await db.prepare('SELECT version FROM watchlist_current WHERE id=1').first();
  pending=await db.prepare("SELECT 1 AS n FROM watchlist_effect INDEXED BY watchlist_effect_handoff WHERE effect='discovery_handoff' AND status<>'done' LIMIT 1").first();
  due=await db.prepare("SELECT due_at AS due FROM watchlist_discovery_ack INDEXED BY watchlist_discovery_ack_due WHERE state='pending' ORDER BY due_at LIMIT 1").first();
 }catch{return {action:'fail_closed',reason:'unavailable'};}
 let workflow=null,continuation=null;
 try{
  if(typeof DiscoveryAuthority!=='undefined'){
   const readW=await DiscoveryAuthority.readWorkflow(env);
   const readC=await DiscoveryAuthority.readContinuation(env);
   if(!readW?.handled||!readC?.handled)return {action:'fail_closed',reason:'unavailable'};
   workflow=readW.record;continuation=readC.record;
  }
 }catch{return {action:'fail_closed',reason:'unavailable'};}
 return classifyWatchlistWake({capture:'capture',sourceAhead:Number(current?.version)>Number(watermark?.version),pendingHandoff:Boolean(pending),watermark:watermark?Number(watermark.version):null,current:current?Number(current.version):null,nextDue:due?.due??null,workflow,continuation,now});
}

async function ensureWatchlistDiscovery(env,now){
 const plan=await readWatchlistWakeFacts(env,Number.isFinite(now)?now:Date.now());
 if(plan.action!=='rearm'&&plan.action!=='reconcile')return {started:false,...plan};
 if(plan.action==='rearm'&&typeof DiscoveryAuthority!=='undefined'){
  const current=await DiscoveryAuthority.readContinuation(env);
  const record={...(current.record||{}),stage:'scheduled',reason:'watchlist_admission',remainingChunks:1,retryAt:null,nextCatchUpAt:null};
  const written=await DiscoveryAuthority.writeContinuation(env,record,current.etag);
  if(!written?.saved)return {started:false,action:'fail_closed',reason:'continuation_unconfirmed'};
 }
 if(typeof ensureDiscoveryWorkflow!=='function')return {started:false,action:'fail_closed',reason:'workflow_unavailable'};
 return ensureDiscoveryWorkflow(env);
}
