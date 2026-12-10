// AIR-600 R1 (ADR 0207 decision 3, owner choice 0207-U1 = K2; an amendment of ADR 0119). The RECEIPT OPERATION KEY protocol over `canonical_write_receipt.operation_key` (schema 39,
// migrations/0039_receipt_operation_key.sql): how a retry finds every earlier attempt of the same ITEM and decides from durable state, never from timing. The shared foundation of A1 (admissions)
// and C1 (catalog enrichment). DORMANT: no Worker route, job, cron or producer calls it, and with the column absent every function here refuses before any write (`receipt_operation_key_missing`);
// receipts written without a key are untouched.
//
// The protocol (ADR 0207 decision 3, "Reconcile, then reserve"):
//   1. READ the key in ONE statement (one snapshot): the per-state COUNTS (the HISTORY FINGERPRINT {count, applied, abandoned}, over every receipt of the key) and a BOUNDED set of rows (the unresolved
//      receipt, at most one by the partial unique index). Receipts are append-only, so any reservation or application under the key moves the fingerprint. ADR 0252: a key has NO lifetime cap.
//   2. SETTLE the unresolved set: a `pending` receipt inside its window is a live attempt and is never stolen (`wait`, non-terminal); any other unresolved receipt (`pending` past its window, `failed`,
//      `unknown`) is moved to `abandoned` (`superseded_by_retry`) by a fenced update matched on its request id, state, attempts and key. Its tail (matched on state `pending` and the attempt) can then
//      never land, and `abandoned` is terminal. A miss re-reads the history.
//   3. VALIDATE against CURRENT state, authority first (ADR 0252 decision 3): an applied receipt is never trusted on its own, and no applied row is walked. The caller's `witness` reads its current
//      authority once and answers `null` (every applied receipt is historical: proceed) or the filter(s) of the receipt that could witness the current state; ONE bounded query per filter fetches
//      the newest eligible applied receipt, and the optional `validate` answers `settled` (the admission or effect this work needs is in place: report it, do not write) or `historical`.
//      A key with an applied receipt and no `witness` refuses (`operation_key_validation_required`): there is no default full walk.
//   4. The caller reacquires its source (outside this module).
//   5. RESERVE or FINALIZE atomically against the observed history: a reservation is a keyed `receiptedWrite` whose insert asserts the fingerprint and that no unresolved receipt exists; a terminal
//      outcome that reserves nothing asserts the same condition inside the writer's own batch (`historyGuard`). A failed assertion makes this attempt the LOSER: it wrote nothing and replans from step 1.
// Request ids under a key carry the history ordinal (`keyedRequestIdOf`): the same source at the same durable history gives the same id, and a reservation after an abandoned attempt gets a new one
// (an abandoned id is terminal and can never be reused).
import {assertWritable,database,failed,many,one,readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {RETRY_POLICY,assertOperationKeyReady,errorClassOf,normalizeFingerprint,normalizeOperationKey,operationHistoryCondition,receiptedWrite,requestIdOf} from './canonical-receipts.js';

// Bounded replans of one call: a caller that keeps losing races stops with `wait` / `contended` instead of looping.
export const OPERATION_KEY_ROUNDS=4;
// The class an abandon of step 2 stores. It is a supersession by the protocol, not a failure that needs repair.
export const SUPERSEDED_BY_RETRY='superseded_by_retry';
const IDENT=/^[a-z][a-z0-9_]{0,63}$/;
const UNRESOLVED=new Set(['pending','failed','unknown']);
const REDIRECT_HOPS=8;
const COLUMNS='request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,applied_revision,marker_generation,state,attempts,next_attempt_at,error_class,created_at,updated_at,settled_at,operation_key';
const timeOf=iso=>{const value=Date.parse(iso);if(!Number.isFinite(value))throw failed('film_person_invalid');return value;};
const clockOf=now=>typeof now==='function'?now:()=>(now??new Date().toISOString());

function view(row){
 return {
  requestId:row.request_id,operation:row.operation,origin:row.origin,target:{kind:row.target_kind,id:row.target_id},contentDigest:row.content_digest,
  plannedRevision:Number(row.planned_revision),appliedRevision:row.applied_revision==null?null:Number(row.applied_revision),markerGeneration:Number(row.marker_generation),
  state:row.state,attempts:Number(row.attempts),nextAttemptAt:row.next_attempt_at,errorClass:row.error_class,createdAt:row.created_at,updatedAt:row.updated_at,settledAt:row.settled_at,
  operationKey:row.operation_key,
 };
}
function scopeOf({origin,operationKey}){
 if(!IDENT.test(origin||''))throw failed('film_person_invalid');
 return {origin,operationKey:normalizeOperationKey(operationKey)};
}

// ---- pure ----

// ONLY for a COMPLETE list of the key's receipts (a test fixture). The runtime fingerprint comes from the snapshot's counts (`readOperationHistory`); a fingerprint over a filtered list is a defect.
export function fingerprintOf(receipts){
 const list=receipts||[];
 return {count:list.length,applied:list.filter(receipt=>receipt.state==='applied').length,abandoned:list.filter(receipt=>receipt.state==='abandoned').length};
}
export function sameFingerprint(a,b){return !!a&&!!b&&a.count===b.count&&a.applied===b.applied&&(a.abandoned??0)===(b.abandoned??0);}
// The plan of steps 2 and 3 for one snapshot: `live` (pending inside its window: wait), `stale` (every other unresolved receipt: abandon), `applied` (validate against current state, newest first)
// and the fingerprint. It reads nothing and writes nothing.
export function planHistory({receipts,fingerprint,now}){
 const at=timeOf(now);
 const plan={live:[],stale:[],applied:[],abandoned:0,fingerprint:fingerprint||fingerprintOf(receipts)};
 for(const receipt of receipts||[]){
  if(receipt.state==='applied')plan.applied.push(receipt);
  else if(receipt.state==='abandoned')plan.abandoned++;
  else if(receipt.state==='pending'&&at<timeOf(receipt.nextAttemptAt))plan.live.push(receipt);
  else if(UNRESOLVED.has(receipt.state))plan.stale.push(receipt);
 }
 plan.applied.sort((a,b)=>String(b.settledAt||'').localeCompare(String(a.settledAt||''))||(a.requestId<b.requestId?-1:1));
 return plan;
}
// The request id of an attempt under a key: the origin, the operation, the key, the history ordinal (the fingerprint count it reserves against) and the caller's own source identity (its content
// digest, never the content). Deterministic from durable state; no clock enters it.
export async function keyedRequestIdOf({origin,operation,operationKey,ordinal,source}){
 if(!Number.isInteger(ordinal)||ordinal<0)throw failed('film_person_invalid');
 return requestIdOf({origin,operation,source:{operationKey:normalizeOperationKey(operationKey),ordinal,source}});
}
// The condition a terminal outcome asserts in its own batch: {sql, params}, ONE boolean expression (the history still has this fingerprint and nothing is unresolved under the key). Each writer wraps
// it in its own assertion statement (the canonical domain: `historyAssertion`; the Watchlist ledger and the Ratings fence take caller guards).
export function historyGuard({origin,operationKey,fingerprint}){return operationHistoryCondition({origin,operationKey,fingerprint});}
// The same condition as one statement of a fenced canonical batch (film_person_cas): a false condition fails the CHECK and rolls the whole batch back.
// AIR-672 / ADR 0217 decision 5b: the OWNED-ATTEMPT assertion of a batch that is not the canonical batch (the inferred import's Ratings link batch). One [sql, params] boolean: the receipt of this key is still `pending` with exactly
// this request id and attempt number and is not past its window at `now`. An expired or abandoned attempt (ADR 0207 step 2) is `abandoned`, so its late effect fails the batch whole. The Ratings tables and the receipts
// live in one D1 database, so this is a statement of the very same batch as the effect.
// The deadline is compared with the time the DATABASE executes the statement at (`now` omitted: SQLite's UTC clock in the receipts' own ISO convention), so a batch that was built in time but is delayed past the deadline before it
// runs still fails. A caller may pass `now` (an ISO string) to bind a fixed instant instead; that variant is for the deterministic unit tests and is not accepted by the Ratings carrier.
export function ownedAttemptCondition({origin,operationKey,requestId,attempt,now}){
 const scope=scopeOf({origin,operationKey});
 if(typeof requestId!=='string'||!requestId||!Number.isInteger(attempt)||attempt<1||(now!==undefined&&(typeof now!=='string'||!now)))throw failed('film_person_invalid');
 const head="EXISTS (SELECT 1 FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND request_id=? AND state='pending' AND attempts=? AND next_attempt_at>";
 if(now===undefined)return {sql:head+"strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params:[scope.origin,scope.operationKey,requestId,attempt]};
 return {sql:head+'?)',params:[scope.origin,scope.operationKey,requestId,attempt,now]};
}
export function historyAssertion(scope){const guard=historyGuard(scope);return [fenced.assertSql(guard.sql),guard.params];}

// ---- storage ----

// Step 1: ONE statement (one snapshot): the per-state counts of the key and a BOUNDED set of rows. -> {origin, operationKey, fingerprint:{count, applied, abandoned}, receipts (the unresolved receipts: at most one by the
// partial unique index, never more than UNRESOLVED_ROWS_MAX), witnesses (per witness spec the newest eligible applied receipt, or null)}. Counting is index work over the covering index; what is bounded is the
// transferred result. Abandoned and applied rows are counted, never read, except a witness. `witness` is a spec or a list of specs: {digest?, targetKind?, targetIds?, requestIds?} (ADR 0252 decision 3). Read-only.
const UNRESOLVED_ROWS_MAX=16;
// ADR 0249: a D1 statement carries at most 100 bound parameters. Every statement here binds a CONSTANT number (the count/unresolved statement 4, a witness statement at most 6 + IDS_MAX), whatever the number of
// redirect sources, named sources or receipts; no list of ids is ever concatenated across statements. The number of witness statements is the caller's own number of specs (no cap, no truncation) and they are
// sent in D1 batches of BATCH_STATEMENTS_MAX, each batch re-reading the counts so a moved key is detected (the fingerprint returned is the LAST one read).
const IDS_MAX=40;
const BATCH_STATEMENTS_MAX=24;
const UNRESOLVED_LIST="('pending','failed','unknown')";
function witnessSelect(spec,origin,operationKey){
 const where=["origin=?","operation_key=?","state='applied'"];
 const params=[origin,operationKey];
 if(spec.digest!==undefined){if(typeof spec.digest!=='string'||!spec.digest)throw failed('film_person_invalid');where.push('content_digest=?');params.push(spec.digest);}
 if(spec.targetKind!==undefined){if(typeof spec.targetKind!=='string'||!spec.targetKind)throw failed('film_person_invalid');where.push('target_kind=?');params.push(spec.targetKind);}
 // `filmId`: the Film itself and every Film that redirects to it within REDIRECT_HOPS, resolved INSIDE the statement by the indexed `film_redirect_by_target` (no id list, no fan-in cap, constant binds).
 if(spec.filmId!==undefined){
  if(typeof spec.filmId!=='string'||!spec.filmId)throw failed('film_person_invalid');
  where.push("target_kind='film'");
  where.push('target_id IN (WITH RECURSIVE sources(id,depth) AS (SELECT ?,0 UNION SELECT r.from_id,s.depth+1 FROM film_redirect r JOIN sources s ON r.to_film_id=s.id WHERE s.depth<'+REDIRECT_HOPS+') SELECT id FROM sources)');
  params.push(spec.filmId);
 }
 for(const [field,column] of [['targetIds','target_id'],['requestIds','request_id']]){
  if(spec[field]===undefined)continue;
  const ids=spec[field];
  if(!Array.isArray(ids)||!ids.length||ids.length>IDS_MAX||ids.some(id=>typeof id!=='string'||!id))throw failed('film_person_invalid');
  where.push(column+' IN ('+ids.map(()=>'?').join(',')+')');params.push(...ids);
 }
 return {sql:"SELECT 'witness' AS part,"+COLUMNS+' FROM (SELECT '+COLUMNS+' FROM canonical_write_receipt WHERE '+where.join(' AND ')+' ORDER BY settled_at DESC,request_id LIMIT 1)',params};
}
export async function readOperationHistory(env,scope,{witness}={}){
 const {origin,operationKey}=scopeOf(scope);
 await assertOperationKeyReady(env);
 const specs=witness===undefined||witness===null?[]:Array.isArray(witness)?witness:[witness];
 // the first SELECT of a UNION ALL names the columns of every row: each padded column carries its own name
 const pad=COLUMNS.split(',').map(column=>(column==='state'?'state':column==='attempts'?'COUNT(*)':'NULL')+' AS '+column).join(',');
 const head=[
  {sql:"SELECT 'count' AS part,"+pad+' FROM canonical_write_receipt WHERE origin=? AND operation_key=? GROUP BY state',params:[origin,operationKey]},
  {sql:"SELECT 'row' AS part,"+COLUMNS+' FROM (SELECT '+COLUMNS+' FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND state IN '+UNRESOLVED_LIST+' ORDER BY created_at,request_id LIMIT '+UNRESOLVED_ROWS_MAX+')',params:[origin,operationKey]},
 ];
 const headSql=head.map(part=>part.sql).join(' UNION ALL ');
 const headParams=head.flatMap(part=>part.params);
 const selects=specs.map(spec=>witnessSelect(spec,origin,operationKey));
 const db=database(env);
 let fingerprint=null;
 let receipts=[];
 const witnesses=specs.map(()=>null);
 const fold=(rows)=>{
  const next={count:0,applied:0,abandoned:0};
  const unresolved=[];
  for(const row of rows){
   if(row.part==='count'){const n=Number(row.attempts);next.count+=n;if(row.state==='applied')next.applied+=n;if(row.state==='abandoned')next.abandoned+=n;}
   else if(row.part==='row')unresolved.push(view(row));
  }
  return {fingerprint:next,unresolved};
 };
 if(!selects.length){
  const folded=fold(await many(db,headSql,headParams));
  return {origin,operationKey,receipts:folded.unresolved,witnesses,fingerprint:folded.fingerprint,coherent:true};
 }
 // One D1 batch per BATCH_STATEMENTS_MAX witness statements; the first statement of every batch is the count/unresolved read. The observation is COMPLETE only when every batch answered and every batch saw the
 // same fingerprint (receipts are append-only, so a moved key shows in the counts). A different fingerprint is an INCOMPLETE observation (`coherent:false`, no witnesses): the caller replans and never consumes a
 // mixed set. A missing or failed batch result fails closed (it is never read as empty counts or an empty witness). D1 runs one batch in one transaction; the SQLite stand-in only models separate reads.
 for(let at=0;at<selects.length;at+=BATCH_STATEMENTS_MAX){
  const slice=selects.slice(at,at+BATCH_STATEMENTS_MAX);
  const outs=await db.batch([db.prepare(headSql).bind(...headParams),...slice.map(item=>db.prepare(item.sql).bind(...item.params))]);
  if(!Array.isArray(outs)||outs.length!==slice.length+1||outs.some(out=>!out||out.success===false||!Array.isArray(out.results)))throw failed('film_person_unavailable');
  const folded=fold(outs[0].results);
  if(fingerprint&&!sameFingerprint(fingerprint,folded.fingerprint))return {origin,operationKey,receipts:folded.unresolved,witnesses:specs.map(()=>null),fingerprint:folded.fingerprint,coherent:false};
  fingerprint=folded.fingerprint;receipts=folded.unresolved;
  slice.forEach((item,offset)=>{const row=outs[offset+1].results[0];if(row)witnesses[at+offset]=view(row);});
 }
 return {origin,operationKey,receipts,witnesses,fingerprint,coherent:true};
}

// ADR 0252 decision 3, the access path of every caller whose authority names a Film: the spec of the newest applied receipt whose target is `filmId` or a Film that redirects to it within REDIRECT_HOPS, resolved
// by the statement itself (constant binds, no ancestor or fan-in cap). `extra` ({digest?}) narrows it. Kept async for its callers.
export async function filmWitnessSpecs(env,filmId,extra={}){
 return [{...extra,filmId}];
}

// Step 2, one receipt: `abandoned` (`superseded_by_retry`) in a batch fenced by the marker generation and matched on the receipt's request id, state, attempts and key. true when it moved it, false when
// the receipt was no longer in that state (another caller settled, retried or applied it: re-read). Any other refusal throws.
async function abandonStale(env,gate,receipt,now){
 const db=database(env);
 if(!db||typeof db.batch!=='function')throw failed('film_person_unavailable');
 const statements=[...fenced.head(gate,[]),
  ["UPDATE canonical_write_receipt SET state='abandoned',error_class=?,next_attempt_at=NULL,updated_at=?,settled_at=? WHERE request_id=? AND state=? AND attempts=? AND origin=? AND operation_key=?",[SUPERSEDED_BY_RETRY,now,now,receipt.requestId,receipt.state,receipt.attempts,receipt.origin,receipt.operationKey]],
  [fenced.assertSql('changes()>=1'),[]]];
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return true;}
 catch(error){
  if(!/CHECK constraint failed/i.test(String(error?.message||error)))throw failed('film_person_unavailable',error);
  let again;
  try{again=await readAuthority(env);}catch{throw failed('film_person_unavailable',error);}
  if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_fence',error);
  return false;
 }
}

// The current identity of a target: a Film follows `film_redirect` (a merge) to the Film that holds it now, at most a few hops; a Person is itself. A redirect that does not resolve refuses.
export async function currentTargetOf(env,target){
 if(target?.kind!=='film')return {kind:target?.kind,id:target?.id};
 const db=database(env);
 let id=target.id;
 for(let hop=0;hop<=REDIRECT_HOPS;hop++){
  const row=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[id]);
  if(!row)return {kind:'film',id,redirected:id!==target.id};
  id=row.to_film_id;
 }
 throw failed('film_person_redirect');
}

// Steps 1 to 3. -> {status:'wait', reason:'in_flight'|'contended', ...} (non-terminal: nothing to do now)
//                | {status:'settled', receipt, currentTarget, fingerprint} (an applied attempt that witnesses the current state: report it, write nothing)
//                | {status:'clear', fingerprint, ordinal, historical, abandoned} (nothing unresolved, nothing settled: reacquire, then reserve or finalize against `fingerprint`).
// `witness({history})` -> null | spec | [spec] is the caller's current-authority check (ADR 0252 decision 3); it is required whenever the key has an applied receipt. null: every applied receipt is historical and no
// applied row is read. A spec ({digest?, targetKind?, targetIds?, requestIds?}) selects the newest eligible applied receipt by ONE bounded query; `validate(receipt, {currentTarget, history})` -> 'settled' | 'historical'
// (default 'settled') is the caller's check of that receipt. A fingerprint that moved between the two statements replans.
export async function reconcileOperationKey(env,{origin,operationKey,now,rounds=OPERATION_KEY_ROUNDS}={},{witness,validate}={}){
 const scope=scopeOf({origin,operationKey});
 const clock=clockOf(now);
 const abandoned=[];
 for(let round=0;round<rounds;round++){
  const history=await readOperationHistory(env,scope);
  const plan=planHistory({receipts:history.receipts,fingerprint:history.fingerprint,now:clock()});
  if(plan.live.length){
   const first=[...plan.live].sort((a,b)=>String(a.nextAttemptAt).localeCompare(String(b.nextAttemptAt)))[0];
   return {status:'wait',reason:'in_flight',requestId:first.requestId,dueAt:first.nextAttemptAt,fingerprint:history.fingerprint,abandoned};
  }
  if(plan.stale.length){
   // Abandon every stale attempt, then read again: a miss means another caller moved that receipt, and the next snapshot shows how.
   const gate=assertWritable(await readAuthority(env));
   for(const receipt of plan.stale)if(await abandonStale(env,gate,receipt,clock()))abandoned.push(receipt.requestId);
   continue;
  }
  const historical=[];
  if(history.fingerprint.applied>0){
   if(typeof witness!=='function')throw failed('operation_key_validation_required');
   const spec=await witness({history});
   if(spec!==null&&spec!==undefined){
    const again=await readOperationHistory(env,scope,{witness:spec});
    if(again.coherent===false||!sameFingerprint(again.fingerprint,history.fingerprint))continue;
    let moved=false;
    const found=again.witnesses.filter(Boolean).sort((a,b)=>String(b.settledAt||'').localeCompare(String(a.settledAt||''))||(a.requestId<b.requestId?-1:1));
    for(const receipt of found){
     const currentTarget=await currentTargetOf(env,receipt.target);
     // The spec that selected this receipt names the Film it witnesses: the receipt's target must still resolve to it NOW (a redirect moved between the SQL read and this resolution is a changed authority, not settlement).
     const specOf=(Array.isArray(spec)?spec:[spec])[again.witnesses.indexOf(receipt)];
     if(specOf?.filmId!==undefined&&currentTarget.id!==specOf.filmId){moved=true;break;}
     const verdict=typeof validate==='function'?await validate(receipt,{currentTarget,history}):'settled';
     if(verdict==='settled'){
      // Authority moved between the caller's read and this verdict (a redirect, a merge, an admission row changed): a stale selection must not turn into `present`. Re-read the caller's authority; a different
      // answer replans from the snapshot.
      const second=await witness({history});
      if(JSON.stringify(second??null)!==JSON.stringify(spec??null)){moved=true;break;}
      return {status:'settled',receipt,currentTarget,fingerprint:history.fingerprint,abandoned};
     }
     if(verdict!=='historical')throw failed('operation_key_validation_required');
     historical.push({receipt,currentTarget});
    }
    if(moved)continue;
   }
  }
  return {status:'clear',fingerprint:history.fingerprint,ordinal:history.fingerprint.count,historical,abandoned};
 }
 return {status:'wait',reason:'contended',abandoned};
}

// Step 5, reservation: a keyed receipted write against the observed fingerprint. -> what `receiptedWrite` returns. Throws `operation_key_moved` / `operation_key_in_flight` when this attempt lost.
export async function reserveOperationKey(env,{operationKey,fingerprint,...input},hooks){
 return receiptedWrite(env,{...input,operationKey,history:normalizeFingerprint(fingerprint)},hooks);
}

const LOST=new Set(['operation_key_moved','operation_key_in_flight']);
// The whole protocol with bounded replans. spec: {origin, operationKey, now?, policy?, rounds?}. hooks:
//   witness(ctx) / validate(receipt, ctx)                         step 3 (see reconcileOperationKey);
//   decide(ctx)             -> one decision, after the history is clear (ctx: {fingerprint, ordinal, historical, abandoned}); this is where the caller reacquires its source:
//     {kind:'reserve', request:{operation, target, expectedRevision, digest, source?, requestId?, policy?}, write:{run, readback, revalidate?, atomic:true}}
//        reserve under the key (the request id defaults to keyedRequestIdOf over `source`, or the digest) and run the writer through receiptedWrite;
//     {kind:'finalize', write:async guard=>result}
//        a terminal outcome that reserves nothing: the caller's write carries `guard` ({sql, params}) inside its own batch and answers {refused:true} when its batch was refused;
//     {kind:'none', result}
//        nothing to write.
// -> {status:'wait'|'settled'|'reserved'|'finalized'|'refused'|'none', ...}. `refused` is a finalize refused with the history unchanged (another guard of the caller's batch failed). A lost race
// (the reservation's or the finalize's assertion) replans from step 1, at most `rounds` times; then `wait` / `contended`. Other errors propagate after nothing was reported.
export async function runOperationKey(env,{origin,operationKey,now,policy=RETRY_POLICY,rounds=OPERATION_KEY_ROUNDS}={},hooks={}){
 const scope=scopeOf({origin,operationKey});
 if(typeof hooks.decide!=='function')throw failed('film_person_invalid');
 const clock=clockOf(now);
 let replans=0;
 for(let round=0;round<rounds;round++){
  const state=await reconcileOperationKey(env,{...scope,now:clock,rounds},{witness:hooks.witness,validate:hooks.validate});
  if(state.status!=='clear')return {...state,replans};
  const ctx={fingerprint:state.fingerprint,ordinal:state.ordinal,historical:state.historical,abandoned:state.abandoned};
  const decision=await hooks.decide(ctx);
  if(decision?.kind==='none')return {status:'none',result:decision.result,fingerprint:state.fingerprint,replans};
  if(decision?.kind==='reserve'){
   const request=decision.request||{};
   const requestId=request.requestId??await keyedRequestIdOf({origin:scope.origin,operation:request.operation,operationKey:scope.operationKey,ordinal:state.ordinal,source:request.source??request.digest});
   try{
    const outcome=await reserveOperationKey(env,{requestId,operation:request.operation,origin:scope.origin,target:request.target,expectedRevision:request.expectedRevision,digest:request.digest,
     operationKey:scope.operationKey,fingerprint:state.fingerprint,now:clock,policy:request.policy||policy,...(request.reserveExtra?{reserveExtra:request.reserveExtra}:{})},decision.write);
    return {status:'reserved',requestId,outcome,fingerprint:state.fingerprint,replans};
   }catch(error){
    if(LOST.has(errorClassOf(error))){replans++;continue;}
    throw error;
   }
  }
  if(decision?.kind==='finalize'&&typeof decision.write==='function'){
   const guard=historyGuard({...scope,fingerprint:state.fingerprint});
   const result=await decision.write(guard);
   if(result?.refused!==true)return {status:'finalized',result,fingerprint:state.fingerprint,replans};
   // Refused: lost the race only if the history moved; otherwise another guard of the caller's batch refused it, and that is the caller's answer.
   const after=await readOperationHistory(env,scope);
   if(sameFingerprint(after.fingerprint,state.fingerprint)&&!after.receipts.length)return {status:'refused',result,fingerprint:state.fingerprint,replans};
   replans++;
   continue;
  }
  throw failed('film_person_invalid');
 }
 return {status:'wait',reason:'contended',replans};
}
