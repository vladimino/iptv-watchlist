// AIR-756 (ADR 0236 section 5-7). The PERSON LANE: the glue between the Person executor (`person-enrichment-executor.js`, ADR 0290) and the Person Enrichment storage, producer and writer. With the `person` scope row off every
// entry point reads that one row and answers "nothing"; nothing here writes while the scope is off.
//   consume   one Person signal inbox pass (the shared inbox, guarded, exactly once);
//   peek      the next due unit per class (live: cohorts live and new, background: history), by the indexed due selection;
//   run       ONE unit through stepWork and the production writer port, with the production reader;
//   ai        one eligible batch through stepAi, only when the caller injected a runner (`src/worker.js` passes the native Workers AI runner, null without the `AI` binding).
import {readScope,runnableSignals,consumeSignal,dueWork,dueAiRetries,signalsOfPersons} from './person-enrichment-store.js';
import {stepWork,stepAi} from './person-enrichment-producer.js';
import {commitPersonEnrichment} from './person-enrichment-writer.js';
import {settlePersonReceipts} from './canonical-person-owner-editor.js';
import {readPersonForEnrichment} from './canonical-person-reader.js';
import {personClass} from './person-enrichment-plan.js';
import {database,many,one} from './film-person-authority.js';

export const AI_PAGE=20;
export const COHORT_CLASS=Object.freeze({live:'live',new:'live',history:'background'});
// A signal armed by a causal emitter (a Person created or changed after activation) is `new`; only the bootstrap sweep is `history`. A Person of a Watchlist or programme Film is served as `live` at PICK time (ADR 0287), never by a stored label.
export const cohortOfSignal=signal=>signal.cause==='bootstrap'?'history':'new';

export async function scopeOn(env){
 const scope=await readScope(env);
 return scope.activated===1&&scope.enabled===1?scope:null;
}
// ADR 0290 amendment: who does Person work. One `projection_run` row; absent or any other value: the Catalog Enrichment drain; `executor`: the separate Person executor. Every guarded Person write asserts the lease of the selected owner (`personLeaseGuard`).
export const OWNER_PROJECTION='person_enrichment_executor';
export async function personExecutorSelected(env){
 const row=await one(database(env),'SELECT outcome FROM projection_run WHERE projection=?',[OWNER_PROJECTION]);
 return row?.outcome==='executor';
}
// With `expected` (a boolean) the switch is a compare-and-swap on the selection the caller saw: `changed:false` when it moved, and nothing is written.
export async function setPersonExecutor(env,{on,by,at,expected}){
 const fenced=typeof expected==='boolean';
 const statement=database(env).prepare('INSERT INTO projection_run (projection,finished_at,outcome,summary_json) VALUES (?,?,?,?) ON CONFLICT(projection) DO UPDATE SET finished_at=excluded.finished_at,outcome=excluded.outcome,summary_json=excluded.summary_json'+(fenced?" WHERE (projection_run.outcome='executor') IS ? RETURNING projection":''))
  .bind(OWNER_PROJECTION,at,on?'executor':'drain',JSON.stringify({by}),...(fenced?[expected?1:0]:[]));
 const written=fenced?await statement.first():await statement.run();
 const executor=await personExecutorSelected(env);
 return fenced?{executor,changed:Boolean(written)}:{executor};
}
// -> number of signals consumed. `canStart` is the drain's own statement-budget predicate, asked before EVERY consume (a consume is one guarded batch).
export async function consumeSignals(env,{scope,generation,leaseId,now,canStart,limit=50}){
 return consumeList(env,{signals:await runnableSignals(env,{now,limit}),generation,leaseId,now,canStart});
}
// The pending signals of the given Persons, ahead of the FIFO inbox (ADR 0287 priority).
export async function consumeSignalsOf(env,{ids,generation,leaseId,now,canStart,limit}){
 return consumeList(env,{signals:await signalsOfPersons(env,{ids,now,limit}),generation,leaseId,now,canStart});
}
async function consumeList(env,{signals,generation,leaseId,now,canStart}){
 let consumed=0;
 for(const signal of signals){
  if(!canStart())break;
  const result=await consumeSignal(env,{signal,generation,leaseId,now,cohort:cohortOfSignal(signal)});
  if(result.consumed)consumed++;
 }
 return consumed;
}
// The head of each class: the earliest due unit of the live cohorts and of history. The Persons of Watchlist and programme Films are selected apart, from the Films' credits (`person-enrichment-priority.js`, ADR 0287), and take the
// live class ahead of these heads. Within history the overdue AI name retries go first (owner decision 2026-12-25); they stay in the background class. `skip` holds unit keys that came back without progress in this run. `aiOn`: an `ai` row is dispatched only when an AI runner is configured.
export async function peekDue(env,{now,skip,aiOn=false}){
 const out={live:null,background:null};
 for(const cohort of ['live','new','history']){
  const open=row=>!skip.has(unitKey(row));
  let work=cohort==='history'&&aiOn?(await dueAiRetries(env,{now,limit:10})).find(open):undefined;
  work??=(await dueWork(env,{now,cohort,limit:10,aiOn})).find(open);
  const klass=personClass(cohort);
  if(work&&(!out[klass]||String(work.dueSince)<String(out[klass].dueSince)))out[klass]=work;
 }
 return out;
}
export const unitKey=work=>`${work.personId}|${work.part}|${work.source}`;
export const productionDeps=({fetchImpl,aiRunner,coordinator=null,token=''}={})=>({readPerson:readPersonForEnrichment,commit:(env,input)=>commitPersonEnrichment(env,input),fetchImpl,aiRunner,coordinator,token});

export async function runUnit(env,{work,generation,leaseId,now,fetchImpl,coordinator=null,aiRunner=null}){
 // an `ai` row is the AI step's own retry state: it is dispatched to the AI step ONLY (never to a TMDB/Wikidata lookup, whatever key the Person holds)
 if(work.source==='ai')return runAiUnit(env,{work,aiRunner,generation,leaseId,now});
 // the SAME fetch, coordinator (shared cooldown) and TMDB read token the Film fetchers use; the token is read from the Worker env here and never stored
 return stepWork(env,{work,deps:productionDeps({fetchImpl,coordinator,token:typeof env?.TMDB_API_READ_ACCESS_TOKEN==='string'?env.TMDB_API_READ_ACCESS_TOKEN:''}),generation,leaseId,now});
}

// ---- AI: historical Persons whose external lookups are all answered and that still have no sufficient name ----
// The page is selected in SQL from the typed state (both lookups terminal, no live retry, no answered AI row); the exact eligibility (sufficient name, input digest, original) is the producer's own check.
// The planner's facts of ONE Person for the AI step: the persisted display, the typed key inventory, the terminal state of both external lookups and the Person's own plan epoch (the parent epoch of every AI outcome).
async function aiFacts(env,{personId,planEpoch,cohort}){
 const person=await readPersonForEnrichment(env,personId);
 if(!person)return null;
 const lookups={};
 for(const state of await many(database(env),"SELECT source,status FROM person_enrichment_state WHERE person_id=? AND part='name' AND source IN ('tmdb','wikidata')",[personId]))lookups[state.source]=state.status==='complete'||state.status==='complete_with_gaps'?'done':state.status==='not_applicable'?'absent':'pending';
 return {personId,cohort,effective:person.effective,keys:person.keys,lookups,original:person.original,aliases:[],revision:person.revision,parentEpoch:Number(planEpoch),planEpoch:Number(planEpoch)};
}
// `ids`: the same selection over these Persons only (ADR 0287 priority).
// A Person with a sufficient external name is left out in SQL (the producer would refuse them every time, `sufficient_name`). The predicate is deliberately no wider than the shared name policy: a Russian, value-bound,
// verified TMDB or Wikidata source row of a member record. An unverified, Latin or dictionary-era name does not exclude; a reviewed owner name is left to the producer. `until` bounds the wrapped part of one walk.
const proofText=path=>`json_type(l.provenance_json,'${path}')='text' AND trim(json_extract(l.provenance_json,'${path}'))<>''`;
const NAMED_SQL=`EXISTS (SELECT 1 FROM person_record r CROSS JOIN person_localization_source l ON l.person_id=r.record_id WHERE r.person_id=p.person_id AND l.source IN ('tmdb','wikidata')
  AND ((l.source='wikidata' AND json_extract(l.provenance_json,'$.kind')='ru_label') OR (l.source='tmdb' AND json_extract(l.provenance_json,'$.kind') IN ('ru_translation','aka')))
  AND json_extract(l.provenance_json,'$.language')='ru' AND json_extract(l.provenance_json,'$.languageBasis')='explicit' AND trim(json_extract(l.provenance_json,'$.languageValue'))=trim(l.value) AND l.value GLOB '*[А-Яа-яЁё]*'
  AND ${proofText('$.proof.key')} AND ${proofText('$.proof.responseDigest')})`;
// A name refused before the stronger model was introduced (owner decision 2026-12-25) is selected once more; `stepAi` marks the row `strong` with the answer, which closes this door. No reset write and no migration.
const NOT_YET_STRONG=`(a.status='complete_with_gaps' AND COALESCE(a.reason,'') IN ('model_null','model_exhausted') AND COALESCE(a.gaps_json,'') NOT LIKE '%"strong"%')`;
// One page reads at most `AI_WINDOW` Persons by id, matched or not: almost every historical Person still has a due lookup, so an unbounded page read them all to find `limit` matches. `next` is the last Person of a full
// page, else the end of the window; null only at the end of the list (or of `until`). `ids` is bounded by itself.
export const AI_WINDOW=1000;
export async function aiPage(env,{now,after=null,until=null,limit=AI_PAGE,ids=null,window=AI_WINDOW}){
 const edge=ids?null:(await many(database(env),'SELECT id FROM person WHERE id>? ORDER BY id LIMIT 1 OFFSET ?',[after??'',window-1]))[0]?.id??null;
 const bounded=edge!==null&&(until===null||edge<until),upper=bounded?edge:until;
 const only=ids?' AND p.person_id IN (SELECT value FROM json_each(?))':'';
 const rows=await many(database(env),`SELECT p.person_id,p.plan_epoch,p.cohort FROM person_enrichment_state p WHERE p.part='person' AND p.cohort='history' AND p.status='active' AND p.person_id>?${upper===null?'':' AND p.person_id<=?'}
  AND NOT ${NAMED_SQL}
  AND NOT EXISTS (SELECT 1 FROM person_enrichment_state w WHERE w.person_id=p.person_id AND w.part='name' AND w.source IN ('tmdb','wikidata') AND w.status IN ('due','deferred_repair','needs_attention'))
  AND NOT EXISTS (SELECT 1 FROM person_enrichment_state a WHERE a.person_id=p.person_id AND a.part='name' AND a.source='ai' AND ((a.status IN ('complete','complete_with_gaps','not_applicable') AND NOT ${NOT_YET_STRONG}) OR COALESCE(a.retry_at,'')>? OR a.status='due'))${only}
  ORDER BY p.person_id LIMIT ?`,[after??'',...(upper===null?[]:[upper]),now,...(ids?[JSON.stringify(ids)]:[]),limit]);
 const persons=[];
 for(const row of rows){
  const facts=await aiFacts(env,{personId:row.person_id,planEpoch:row.plan_epoch,cohort:row.cohort});
  if(facts)persons.push(facts);
 }
 return {persons,next:rows.length===limit?rows[rows.length-1].person_id:bounded?edge:null};
}
// ONE due `ai` row (a retry after a failed, partial or unanswered model response, or a split re-arm): the same step, the same typed state and backoff, for that one Person. The Person's own cohort (not the work row's) is
// the historical test. -> {ran, results?, settled?}: `ran:false` with `settled>0` is progress (the row left the due set as not applicable).
export async function runAiUnit(env,{work,aiRunner,generation,leaseId,now}){
 if(typeof aiRunner!=='function')return {ran:false,reason:'ai_off'};
 const parent=await many(database(env),"SELECT cohort FROM person_enrichment_state WHERE person_id=? AND part='person'",[work.personId]);
 const facts=await aiFacts(env,{personId:work.personId,planEpoch:work.parentEpoch??0,cohort:parent[0]?.cohort??'history'});
 if(!facts)return {ran:false,reason:'person_gone'};
 return runAi(env,{persons:[facts],aiRunner,generation,leaseId,now});
}
export async function runAi(env,{persons,aiRunner,generation,leaseId,now}){
 if(typeof aiRunner!=='function'||!persons.length)return {ran:false,reason:aiRunner?'none':'ai_off'};
 return stepAi(env,{persons,deps:productionDeps({aiRunner}),generation,leaseId,now});
}

// ---- settlement: the durable receipts of the name writes and of the owner commands (pending / unknown after a lost acknowledgment or a restart) ----
// Correlation needs no remembered id: `personNameOperation` reads the effect back by the request id stamped in its rows, and an owner command is matched to its stored decision by recomputing the request id (`durableOwnerReplan`).
// One bounded pass per run, both origins.
export async function settleNameReceipts(env,{now,limit=20}){
 return settlePersonReceipts(env,{now,limit});
}
