// AIR-756 (ADR 0236 section 5-7). The PERSON LANE of the existing Catalog Enrichment drain: the glue between the drain loop and the Person Enrichment storage, producer and writer. DORMANT: with the `person` scope row off
// (the default) every entry point reads that one row and answers "nothing", so the drain behaves exactly as before; nothing here writes while the scope is off. There is NO second scheduler, queue or lease: the lane runs inside
// the drain's own lease, control generation, statement budget and handover, and the Film side keeps its priority (Person history shares the one-in-eight background share, see person-enrichment-plan.js).
//   consume   one Person signal inbox pass (the shared inbox, guarded, exactly once);
//   peek      the next due unit per class (live: cohorts live and new, background: history), by the indexed due selection;
//   run       ONE unit through stepWork and the production writer port, with the production reader;
//   ai        one eligible batch through stepAi, only when the caller injected a runner (the Workflow shell injects none while AI is off).
import {readScope,runnableSignals,consumeSignal,dueWork} from './person-enrichment-store.js';
import {stepWork,stepAi} from './person-enrichment-producer.js';
import {commitPersonEnrichment,personNameOperation,PERSON_ENRICHMENT_ORIGIN} from './person-enrichment-writer.js';
import {operationRegistry,reconcileReceipts} from './canonical-receipts.js';
import {readPersonForEnrichment} from './canonical-person-reader.js';
import {personClass} from './person-enrichment-plan.js';
import {database,many} from './film-person-authority.js';

export const AI_PAGE=20;
export const COHORT_CLASS=Object.freeze({live:'live',new:'live',history:'background'});
// A causal emission (a live admission, a change) is a Person of the live class; a bootstrap signal is history until its credits say live.
export const cohortOfSignal=(signal,scope)=>signal.cause==='bootstrap'?'history':(scope.cutoffAt?'new':'history');

export async function scopeOn(env){
 const scope=await readScope(env);
 return scope.activated===1&&scope.enabled===1?scope:null;
}
// -> number of signals consumed. `canStart` is the drain's own statement-budget predicate, asked before EVERY consume (a consume is one guarded batch).
export async function consumeSignals(env,{scope,generation,leaseId,now,canStart,limit=50}){
 let consumed=0;
 for(const signal of await runnableSignals(env,{now,limit})){
  if(!canStart())break;
  const result=await consumeSignal(env,{signal,generation,leaseId,now,cohort:cohortOfSignal(signal,scope)});
  if(result.consumed)consumed++;
 }
 return consumed;
}
// The head of each class: the earliest due unit of the live cohorts and of history. `skip` holds unit keys that came back without progress in this run.
export async function peekDue(env,{now,skip}){
 const out={live:null,background:null};
 for(const cohort of ['live','new','history']){
  const rows=await dueWork(env,{now,cohort,limit:10});
  const work=rows.find(row=>!skip.has(unitKey(row)));
  const klass=personClass(cohort);
  if(work&&(!out[klass]||String(work.dueSince)<String(out[klass].dueSince)))out[klass]=work;
 }
 return out;
}
export const unitKey=work=>`${work.personId}|${work.part}|${work.source}`;
export const productionDeps=({fetchImpl,aiRunner}={})=>({readPerson:readPersonForEnrichment,commit:(env,input)=>commitPersonEnrichment(env,input),fetchImpl,aiRunner});

export async function runUnit(env,{work,generation,leaseId,now,fetchImpl}){
 return stepWork(env,{work,deps:productionDeps({fetchImpl}),generation,leaseId,now});
}

// ---- AI: historical Persons whose external lookups are all answered and that still have no sufficient name ----
// The page is selected in SQL from the typed state (both lookups terminal, no live retry, no answered AI row); the exact eligibility (sufficient name, input digest, original) is the producer's own check.
export async function aiPage(env,{now,after=null,limit=AI_PAGE}){
 const rows=await many(database(env),`SELECT p.person_id,p.plan_epoch,p.cohort FROM person_enrichment_state p WHERE p.part='person' AND p.cohort='history' AND p.status='active' AND p.person_id>?
  AND NOT EXISTS (SELECT 1 FROM person_enrichment_state w WHERE w.person_id=p.person_id AND w.part='name' AND w.source IN ('tmdb','wikidata') AND w.status IN ('due','deferred_repair','needs_attention'))
  AND NOT EXISTS (SELECT 1 FROM person_enrichment_state a WHERE a.person_id=p.person_id AND a.part='name' AND a.source='ai' AND (a.status IN ('complete','complete_with_gaps') OR COALESCE(a.retry_at,'')>?))
  ORDER BY p.person_id LIMIT ?`,[after??'',now,limit]);
 const persons=[];
 for(const row of rows){
  const person=await readPersonForEnrichment(env,row.person_id);
  if(!person)continue;
  const lookups={};
  for(const state of await many(database(env),"SELECT source,status FROM person_enrichment_state WHERE person_id=? AND part='name' AND source IN ('tmdb','wikidata')",[row.person_id]))lookups[state.source]=state.status==='complete'||state.status==='complete_with_gaps'?'done':state.status==='not_applicable'?'absent':null;
  persons.push({personId:row.person_id,cohort:row.cohort,effective:person.effective,keys:person.keys,lookups,original:person.original,aliases:[],revision:person.revision,parentEpoch:Number(row.plan_epoch),planEpoch:Number(row.plan_epoch)});
 }
 return {persons,next:rows.length===limit?rows[rows.length-1].person_id:null};
}
export async function runAi(env,{persons,aiRunner,generation,leaseId,now}){
 if(typeof aiRunner!=='function'||!persons.length)return {ran:false,reason:aiRunner?'none':'ai_off'};
 return stepAi(env,{persons,deps:productionDeps({aiRunner}),generation,leaseId,now});
}

// ---- settlement: the durable receipts of the name writes (pending / unknown after a lost acknowledgment or a restart) ----
// Correlation needs no remembered id: `personNameOperation` reads the effect back by the request id stamped in its rows, and the unit is re-driven by its own due state. One bounded pass per run.
export async function settleNameReceipts(env,{now,limit=20}){
 const result=await reconcileReceipts(env,{operations:operationRegistry([personNameOperation({now:()=>now})]),origin:PERSON_ENRICHMENT_ORIGIN,now:()=>now,limit,settle:true});
 return result.applied.length+result.replayed.length+result.abandoned.length;
}
