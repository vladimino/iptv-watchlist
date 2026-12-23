// AIR-756 (ADR 0236 section 5-7). The PERSON LANE of the existing Catalog Enrichment drain: the glue between the drain loop and the Person Enrichment storage, producer and writer. DORMANT: with the `person` scope row off
// (the default) every entry point reads that one row and answers "nothing", so the drain behaves exactly as before; nothing here writes while the scope is off. There is NO second scheduler, queue or lease: the lane runs inside
// the drain's own lease, control generation, statement budget and handover, and the Film side keeps its priority (Person history shares the one-in-eight background share, see person-enrichment-plan.js).
//   consume   one Person signal inbox pass (the shared inbox, guarded, exactly once);
//   peek      the next due unit per class (live: cohorts live and new, background: history), by the indexed due selection;
//   run       ONE unit through stepWork and the production writer port, with the production reader;
//   ai        one eligible batch through stepAi, only when the caller injected a runner (`src/worker.js` passes the native Workers AI runner, null without the `AI` binding).
import {readScope,runnableSignals,consumeSignal,dueWork,demotedSignals} from './person-enrichment-store.js';
import {stepWork,stepAi} from './person-enrichment-producer.js';
import {commitPersonEnrichment} from './person-enrichment-writer.js';
import {settlePersonReceipts} from './canonical-person-owner-editor.js';
import {readPersonForEnrichment} from './canonical-person-reader.js';
import {personClass} from './person-enrichment-plan.js';
import {database,many} from './film-person-authority.js';

export const AI_PAGE=20;
export const COHORT_CLASS=Object.freeze({live:'live',new:'live',history:'background'});
// A signal armed by a causal emitter (a Person created or changed after activation) is `new`; only the bootstrap sweep is `history`. A history Person turns `live` at PICK time (see `peekDue`), never by a stored label.
export const cohortOfSignal=signal=>signal.cause==='bootstrap'?'history':'new';

export async function scopeOn(env){
 const scope=await readScope(env);
 return scope.activated===1&&scope.enabled===1?scope:null;
}
// -> number of signals consumed. `canStart` is the drain's own statement-budget predicate, asked before EVERY consume (a consume is one guarded batch).
export async function consumeSignals(env,{scope,generation,leaseId,now,canStart,limit=50}){
 return consumeList(env,{signals:await runnableSignals(env,{now,limit}),generation,leaseId,now,canStart});
}
// AIR-1003: the pending signals of the demoted Persons, ahead of the FIFO inbox.
export async function consumeDemoted(env,{ids,generation,leaseId,now,canStart,limit}){
 return consumeList(env,{signals:await demotedSignals(env,{ids,now,limit}),generation,leaseId,now,canStart});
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
// The Persons of `ids` that have a credit on a LIVE Film: a Film on the Watchlist or a programme/watchlist member of the pinned published EPG generation (the same facts the Film side reads as `personal` and `available`). One indexed read
// (credits by Person, then the Film keys), derived at PICK time and never stored. An unreadable fact is no promotion (the Person stays in its stored class).
export async function liveCredited(env,ids){
 if(!ids.length)return new Set();
 try{
  const rows=await many(database(env),`SELECT DISTINCT c.person_id FROM film_person_credit_record c WHERE c.person_id IN (SELECT value FROM json_each(?)) AND (EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=c.film_id)
   OR EXISTS (SELECT 1 FROM published_epg_member m WHERE m.film_id=c.film_id AND m.kind IN ('programme','watchlist') AND m.programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id IS NOT NULL)))`,[JSON.stringify(ids)]);
  return new Set(rows.map(row=>row.person_id));
 }catch{return new Set();}
}
// The head of each class: the earliest due unit of the live cohorts and of history. A history unit whose Person is credited on a live Film is promoted to the live class at pick time, so live work never waits behind the backlog; the
// rest of history keeps the background share. `skip` holds unit keys that came back without progress in this run. `aiOn`: an `ai` row is dispatched only when an AI runner is configured.
export async function peekDue(env,{now,skip,aiOn=false}){
 const out={live:null,background:null};
 for(const cohort of ['live','new','history']){
  const rows=(await dueWork(env,{now,cohort,limit:cohort==='history'?25:10,aiOn})).filter(row=>!skip.has(unitKey(row)));
  const live=cohort==='history'?await liveCredited(env,[...new Set(rows.map(row=>row.personId))]):null;
  const seen=new Set(); // the first unit of each resulting class in this window: a history window yields its first promotable unit and its first background unit
  for(const work of rows){
   const klass=cohort==='history'&&live.has(work.personId)?'live':personClass(cohort);
   if(seen.has(klass))continue;
   seen.add(klass);
   if(!out[klass]||String(work.dueSince)<String(out[klass].dueSince))out[klass]=work;
  }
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
// `ids` (AIR-1003): the same selection over these Persons only, and only over the ones that still have no external name.
// A Person with a sufficient external name is left out in SQL (the producer would refuse them every time, `sufficient_name`). The predicate is deliberately no wider than the shared name policy: a Russian, value-bound,
// verified TMDB or Wikidata source row of a member record. An unverified, Latin or bridge name does not exclude; a reviewed owner name is left to the producer. `until` bounds the wrapped part of one walk.
const proofText=path=>`json_type(l.provenance_json,'${path}')='text' AND trim(json_extract(l.provenance_json,'${path}'))<>''`;
const NAMED_SQL=`EXISTS (SELECT 1 FROM person_record r CROSS JOIN person_localization_source l ON l.person_id=r.record_id WHERE r.person_id=p.person_id AND l.source IN ('tmdb','wikidata')
  AND ((l.source='wikidata' AND json_extract(l.provenance_json,'$.kind')='ru_label') OR (l.source='tmdb' AND json_extract(l.provenance_json,'$.kind') IN ('ru_translation','aka')))
  AND json_extract(l.provenance_json,'$.language')='ru' AND json_extract(l.provenance_json,'$.languageBasis')='explicit' AND trim(json_extract(l.provenance_json,'$.languageValue'))=trim(l.value) AND l.value GLOB '*[А-Яа-яЁё]*'
  AND ${proofText('$.proof.key')} AND ${proofText('$.proof.responseDigest')})`;
export async function aiPage(env,{now,after=null,until=null,limit=AI_PAGE,ids=null}){
 const only=ids?` AND p.person_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM person_localization_source l WHERE l.person_id=p.person_id AND l.source IN ('tmdb','wikidata'))`:'';
 const rows=await many(database(env),`SELECT p.person_id,p.plan_epoch,p.cohort FROM person_enrichment_state p WHERE p.part='person' AND p.cohort='history' AND p.status='active' AND p.person_id>?${until===null?'':' AND p.person_id<=?'}
  AND NOT ${NAMED_SQL}
  AND NOT EXISTS (SELECT 1 FROM person_enrichment_state w WHERE w.person_id=p.person_id AND w.part='name' AND w.source IN ('tmdb','wikidata') AND w.status IN ('due','deferred_repair','needs_attention'))
  AND NOT EXISTS (SELECT 1 FROM person_enrichment_state a WHERE a.person_id=p.person_id AND a.part='name' AND a.source='ai' AND (a.status IN ('complete','complete_with_gaps','not_applicable') OR COALESCE(a.retry_at,'')>? OR a.status='due'))${only}
  ORDER BY p.person_id LIMIT ?`,[after??'',...(until===null?[]:[until]),now,...(ids?[JSON.stringify(ids)]:[]),limit]);
 const persons=[];
 for(const row of rows){
  const facts=await aiFacts(env,{personId:row.person_id,planEpoch:row.plan_epoch,cohort:row.cohort});
  if(facts)persons.push(facts);
 }
 return {persons,next:rows.length===limit?rows[rows.length-1].person_id:null};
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
