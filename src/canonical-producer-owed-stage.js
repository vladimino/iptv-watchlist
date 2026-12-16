// AIR-953 / ADR 0241 decision 9, S8b. INERT. Nothing in the Worker imports this module: `runProducerWorkflow` does not pass `owedAdmission`, so the live
// Producer pass, the Discovery sweep and the EPG film_facts writer are unchanged. Activation (AIR-954) is the single wiring of `owedAdmissionGate` into the
// pass `beforePassComplete` of `src/canonical-producer-workflow.js` (and `retryOwedAdmission` beside `retryEpgProducerResultsFenced`), under its own GO.
//
// It reuses the accepted S8a mechanism (src/canonical-producer-admission-handoff.js) and adds no queue, table, flag or authority. One stage call, inside the
// pass, after the plan's units have a durable outcome and before the completion claim:
//   1. select the owed movies (keyset pages of the snapshot's listed Watchlist ids and of current Discovery movies, no reverse lookup, no mandatory LID);
//   2. hand them off: one Producer slice per page records the pending film_admission receipt and the open film_facts unit together;
//   3. recover the admission of each movie through its existing owner (reconcileDiscoveryMovie / the Watchlist writer's trusted claim), movie by movie;
//   4. resume the owed film_facts with requireExisting:true and settle each unit only after its facts are written;
//   5. return the acknowledged run row, so the completion claim is made on the live revision and the live open count (an owed unit still open is `open`,
//      never a false `current`).
// A systemic code stops the pass; a movie-scoped failure leaves that unit open and never stops its siblings.
import {database,failed,one} from './film-person-authority.js';
import {readRun} from './canonical-producer-store.js';
import {OWED_CODE,SYNTHETIC_RECEIPT_WINDOW_MS,selectOwedAdmission,handoffOwed,recoverOwedAdmission,resumeOwedFacts,settleOwedReceipt} from './canonical-producer-admission-handoff.js';

export const OWED_PAGE_LIMIT=50;
export const OWED_MAX_PAGES=40;
const SYSTEMIC=new Set(['film_person_unavailable','film_person_held','film_person_not_open','film_person_fence','producer_cas_lost','producer_not_owner']);
// Every owed unit of THIS run is taken by the resume of the same stage: its readiness is the trusted owner the admission just produced (compute first), not a
// backoff clock. A unit whose owner is still absent is skipped by the resume at the cost of one indexed read.
const HORIZON_MS=366*24*3600*1000;
const iso=ms=>new Date(ms).toISOString();

// env must carry the pass fence (`producerFence`), exactly as the pass itself does. params: {listed (raw Watchlist ids of the snapshot), at, now?, limit?, maxPages?, clock?, deadlineAt?, observe?}.
// Returns the gate answer of `beforePassComplete`: undefined (nothing owed, nothing changed), {run}, {stop:true,code}, or {yield:true,deadline:true} when the deadline came first.
// The driver's same-run `left_plan` sweep settles a live unit that the current plan does not hold. An owed unit is deliberately not a plan entry, so the pass
// names it: a film_facts unit with the owed code whose synthetic film_admission receipt is still pending. Everything else is swept exactly as before.
export function retainOwedUnit(env){
 return async row=>{
  if(row?.kind!=='film_facts'||row.code!==OWED_CODE)return false;
  const receipt=await one(database(env),"SELECT 1 AS present FROM canonical_write_receipt WHERE operation='film_admission' AND origin='epg' AND target_id=? AND state='pending' LIMIT 1",[row.unit_id]);
  return Boolean(receipt);
 };
}

// The store bounds one slice at SLICE_STATEMENT_CAP (48) statements, four of them fixed; one owed movie costs at most three (the receipt, the unit result, and the
// bump of a result that already exists). A selection page is therefore handed off in chunks of OWED_HANDOFF_CHUNK, one Producer slice each. A chunk that holds a
// movie the handoff cannot bind (a Discovery payload without a verified year) is handed off movie by movie, so that movie stays unrecorded and its siblings are
// recorded. A systemic code is returned, never swallowed.
export const OWED_HANDOFF_CHUNK=10;
async function handoffEach(env,{run,items,at}){
 let current=run,moved=false;const kept=[];
 for(let i=0;i<items.length;i+=OWED_HANDOFF_CHUNK){
  const chunk=items.slice(i,i+OWED_HANDOFF_CHUNK);
  const one=async group=>{
   const done=await handoffOwed(env,{run:current,fingerprint:current.fingerprint,items:group,at});
   if(done.state==='skipped')return false;
   current=done.run;moved=true;kept.push(...group);return true;
  };
  try{if(!(await one(chunk)))return {stop:'film_person_not_open'};}
  catch(error){
   if(error?.code!=='film_person_precondition')rethrow(error);
   for(const item of chunk){
    try{if(!(await one([item])))return {stop:'film_person_not_open'};}
    catch(inner){if(inner?.code!=='film_person_precondition')rethrow(inner);}
   }
  }
 }
 return {run:moved?current:null,items:kept};
}
function rethrow(error){throw error;}

export function owedAdmissionGate(env,{listed=[],at,limit=OWED_PAGE_LIMIT,maxPages=OWED_MAX_PAGES,clock=Date.now,deadlineAt=Infinity,observe}={}){
 if(typeof at!=='string'||!Number.isFinite(Date.parse(at))||!Array.isArray(listed))throw failed('film_person_invalid');
 return async ({run}={}) => {
  if(!run)throw failed('film_person_invalid');
  const seen=[];
  let current=run,changed=false,watchAfter='',discoveryAfter='';
  for(let page=0;page<maxPages;page++){
   if(clock()>=deadlineAt)return {yield:true,deadline:true,...(changed?{run:current}:{})};
   const picked=await selectOwedAdmission(env,{listed,limit,afterListed:watchAfter,afterDiscovery:discoveryAfter});
   const moved=picked.watchAfter!==watchAfter||picked.discoveryAfter!==discoveryAfter;
   watchAfter=picked.watchAfter;discoveryAfter=picked.discoveryAfter;
   if(picked.items.length){
    const handed=await handoffEach(env,{run:current,items:picked.items,at});
    if(handed.stop)return {stop:true,code:handed.stop,...(changed?{run:current}:{})};
    if(handed.run){current=handed.run;changed=true;}
    for(const item of handed.items){
     seen.push(item.target);
     try{await recoverOwedAdmission(env,item,{now:at});}
     catch(error){
      // A movie-scoped refusal leaves this unit open; a systemic code ends the pass for every sibling.
      if(SYSTEMIC.has(error?.code))return {stop:true,code:error.code,run:current};
     }
    }
   }
   if(!moved)break;
  }
  const resume=await resumeOwedFacts(env,{run:current,now:iso(Date.parse(at)+HORIZON_MS),at,commitStops:false});
  if(typeof observe==='function'){try{observe({handedOff:seen.length,resumed:resume.resumed.length,skipped:resume.skipped.length});}catch{/* observation only */}}
  if(resume.stopped)return {stop:true,code:resume.code,run:current};
  if(resume.state==='superseded')return {stop:true,code:'producer_generation_superseded'};
  // The synthetic film_admission receipt of a unit whose facts are settled is closed with the same owner proof (`settled_by_film_admission`); a pending one would otherwise stay in the receipt drain.
  // The synthetic receipt has no executor, so its in-flight window (SYNTHETIC_RECEIPT_WINDOW_MS) is spent by definition; the settlement is stamped after it, as `receiptedWrite` only closes a receipt that is due.
  const settleAt=iso(Date.parse(at)+SYNTHETIC_RECEIPT_WINDOW_MS);
  for(const id of resume.resumed){
   try{await settleOwedReceipt(env,{target:id,movie:id.split(':').pop()},{at:settleAt});}
   catch(error){if(SYSTEMIC.has(error?.code))return {stop:true,code:error.code,run:current};}
  }
  if(!changed&&!resume.resumed.length)return undefined;
  const fresh=await readRun(env,{origin:'epg',runKey:current.run_key});
  return {run:fresh||current};
 };
}
