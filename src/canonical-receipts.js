// AIR-374 P2c (ADR 0119; ADR 0117 owner decision 5; parent ADR 0099). The durable CANONICAL WRITE RECEIPT protocol over the D1 table `canonical_write_receipt` (schema 19,
// migrations/0019_canonical_write_receipt.sql). DORMANT: nothing in the Worker imports this module, it is not bundled, and no route, job or cron calls it. The migration is
// introduced in code only; applying it to production D1 is a separate owner GO.
//
// The protocol (owner decision 5: a cross-domain operation into canonical Film/Person has a durable receipt, a stable request id, bounded safe retries and a separate reconciliation):
//   0. BASELINE first (once, at the activation boundary), in two retryable insert-only steps with nothing derived from an earlier read: `recordBaseline` copies canonical_revision in ONE fenced batch (a single
//      SELECT) whose watermark counts and highest revisions are computed in SQL from the copied rows (a failure leaves no row and is retried), then writes the SEAL (the per-kind digests, computed from the immutable
//      copied rows) last; `verifyBaseline` recomputes everything read-only. A revision at or below its baseline entry predates receipts: it is `pre_receipt_baseline`, never given a fabricated receipt and never
//      reported `unreceipted`. A revision ABOVE it with no applied receipt is `unreceipted` and makes `readUnreceipted` non-clean; a baseline that does not verify makes it non-clean too. A receipt cannot be
//      inserted before the baseline is sealed.
//   1. PENDING. The receipt row is inserted (state `pending`, attempt 1, the planned-content digest, the marker generation) in a batch carrying the same fence head as every canonical
//      mutation. If that insert is refused, nothing was written to canonical.
//   2. COMMIT. The writer runs its own fenced commit (src/canonical-mutations.js `fenced.commit`, unchanged).
//   3. APPLIED, ATOMICALLY (owner decision, PR #530 comment 6802553275: the ONLY mode a production adapter may use): the writer appends `appliedStatements()` to its OWN fenced batch, AFTER the revision
//      bump, so the canonical mutation and the receipt's move to `applied` commit together or not at all: a lost answer cannot leave a landed write without its receipt, and the receipt can never say
//      `applied` for a write that rolled back. `defineOperation`/`operationRegistry`/`receiptedWrite` REFUSE (`receipt_atomic_required`) anything that is not `atomic:true`, unless it carries a named
//      exception record (id, review, proof, ownerAcceptance) whose id is in APPROVED_EXCEPTIONS: that list is EMPTY, no operation has an exception, and the separate-mark path below is a legacy mechanism
//      that exists only behind it, never a default and not approved for P3. Under `atomic` this module never marks applied by a second batch: a writer that returns without the receipt applied leaves it
//      `unknown` (`atomic_mark_missing`).
//      LEGACY, exception-gated only: a second batch marks `applied` after the writer returned. If the answer or the mark is lost the receipt stays `pending`, and only OPERATION-SPECIFIC EVIDENCE can settle it
//      as applied (see 4): a content digest alone cannot, because another actor may independently reach identical final content and a later writer may overwrite it.
//      A definite rollback marks `failed` (known NOT applied), a permanent refusal `abandoned`, any other outcome `unknown`; a `pending` receipt past its window is treated like `unknown`.
//   4. RECONCILE by READBACK, never by assumption. A due non-terminal receipt is settled from what its operation's `readback` returns: {digest, revision, evidence?}.
//      - Valid EVIDENCE: the readback carries `evidence` {requestId, target:{kind,id}, appliedRevision, contentDigest}, written by the operation inside the writer's own batch, and THIS module validates it against
//        the receipt (same request id, target and content digest; appliedRevision is the revision after the planned one). Valid: the receipt becomes `applied`, even if the content was overwritten since, and the
//        writer does not run again. Any other shape or value (another request, target, revision or digest, a forged shape) is `evidence_invalid`: abandoned for review, never applied, whatever the content is.
//      - A digest equal to the planned one WITHOUT evidence is `content_unproven`: the receipt is never marked applied; it is abandoned for review (`content_match_unproven`), because
//        the identical content may be someone else's write. It is reported in `needsReview`.
//      - Anything else did not land: the SAME request id is retried, at most `maxAttempts` times on a stored backoff, but only after the retry is re-validated (see 5).
//   5. STALE REVISION. A retry reads the CURRENT canonical revision. If it equals the revision the receipt was planned against, the retry runs. If an unrelated writer advanced it, the
//      retry is never blind: the operation's `revalidate(env,receipt,{currentRevision,observed})` must answer `proceed` (the writer re-checked its preconditions and re-plans against
//      `currentRevision`); `superseded` abandons the receipt (`superseded_by_newer_revision`); no `revalidate`, or any other answer, abandons it for repair
//      (`stale_revision_needs_repair`). The writer's own revision CAS still refuses anything planned against an older revision, so newer content is never overwritten by default.
//   An observed canonical change (a `canonical_revision` row ABOVE its baseline) with no applied receipt for its revision is `unreceipted`, reported and never treated as safe.
//
// What it stores and never stores: operation kind, origin, target (kind, id), the SHA-256 digest of the planned content, revisions, the marker generation, state, attempts, due time,
// timestamps and a short lowercase error class. No payload, no title, no name, no message text, no personal data. The error class is the error CODE, never its message.
// The table is writable only while the marker is `d1`/`open` (a trigger); at `r2` and `prepared` it stays empty and nothing here reaches it (`assertWritable` refuses first).
// APPEND-ONLY during initial stabilization: nothing here deletes, prunes, expires, archives or rewrites a terminal row (a trigger refuses it too); `abandoned` stays visible (`listAttention`). The 7-day rule below
// is about the state of an operation (abandon instead of retry), not about deleting rows. Retention and lifecycle are an owner decision that returns later, after growth and cost are measured.
import {assertWritable,database,dropGateReuse,failed,many,one,readAuthority,readWriterGate,reuseSchemaFact} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {canonicalJson,digestOf} from './canonical-digest.js';
export {canonicalJson,digestOf};
import {isMeasuredScope,measureSchemaPresent,settledMeasure} from './canonical-receipt-measure.js';

export const RECEIPT_MIN_VERSION=19;
export const RECEIPT_STATES=Object.freeze(['pending','applied','failed','unknown','abandoned']);
const NON_TERMINAL=['pending','failed','unknown'];
// SAFE INITIAL DEFAULTS (owner-reviewable, ADR 0119): attempts counts every attempt including the first; the backoff after the n-th failed attempt is backoffMs[n-1] (the last entry
// repeats); an in-flight (`pending`) attempt owns the receipt for attemptWindowMs; a receipt older than abandonAfterMs is abandoned instead of retried. The table caps attempts at 16.
export const RETRY_POLICY=Object.freeze({maxAttempts:5,backoffMs:Object.freeze([60000,300000,1800000,7200000]),attemptWindowMs:120000,abandonAfterMs:7*24*60*60*1000});
export const RECONCILE_LIMIT_MAX=50;
// The baseline copies at most this many canonical_revision rows in one statement; a larger table is refused (a bounded activation step, not a bulk job).
export const BASELINE_CAP=5000;
// ATOMIC MODE IS REQUIRED (owner decision, PR #530 comment 6802553275): a production adapter performs its canonical mutation AND the receipt transition to `applied` in the SAME fenced batch.
// The separate-mark path (a second batch after the writer returned) exists ONLY as a named exception, and an exception is accepted only when its id is in this list. NO operation has one today:
// the list is empty, and adding an entry needs an independent review, a safety proof and an owner acceptance id recorded in the exception record. It is a legacy mechanism, never a default.
export const APPROVED_EXCEPTIONS=Object.freeze([]);
// The closed set of operation kinds the P2a/P2b writers and the P3 producers register under. The SQL column accepts any lowercase identifier; this list is the code-reviewed set.
// `identity_evidence` (AIR-601, ADR 0213 decision 4): the evidence-only operation of the identity evidence ledger (src/identity-evidence.js, dormant), target the bound Film.
// `person_enrichment_portrait` (AIR-757, ADR 0236 decision 8): the portrait source row of the Person Enrichment writer port, target the canonical Person, beside `person_enrichment_name`.
export const OPERATION_KINDS=Object.freeze(['film_mutation','film_merge','film_facts','film_credits','film_metadata','film_dimension','film_sync_state','film_membership','person_mutation','film_external_ids','person_state','localization_conflict','localization_source','film_admission','film_retention','tmdb_retirement','identity_evidence','film_localization_projection','film_localization_reconcile','film_dimension_retire','person_owner_command','person_enrichment_name','person_enrichment_portrait']);
const IDENT=/^[a-z][a-z0-9_]{0,63}$/;
const REQUEST_ID=/^[A-Za-z0-9:._/=+@-]{1,200}$/;
const DIGEST=/^[0-9a-f]{64}$/;
// Definite refusals that retrying the same content cannot fix: the receipt is abandoned at once (it needs a person or a repair, and says so).
// `identity_evidence_present` (ADR 0213): the evidence-only batch rolled back because ANOTHER request recorded the same evidence key; nothing of this receipt landed and a replay
// could never land it, so the receipt is abandoned with that class, never applied.
const PERMANENT=new Set(['film_person_invalid','film_person_redirect','identity_collision','person_role_collision','credit_ordinal_conflict','film_person_reference','film_person_bounded','identity_evidence_present','person_key_claim_conflict','person_credit_conflict']);
// Definite not-applied refusals that a re-read and a replay can fix (the batch rolled back whole).
const RETRYABLE=new Set(['film_person_fence','film_person_revision_conflict','film_person_precondition','film_person_held','film_person_not_open','localization_owner_moved','localization_owner_unavailable','localization_inputs_moved','canonical_person_schema']);

// ---- pure helpers ----

// Canonical JSON: object keys sorted, undefined dropped. The planned-content digest and the readback digest must be computed through this ONE function.
// The stable request id: the same source event gives the same id on every attempt. `source` is whatever identifies the event in its own domain (a key, a run id and a position);
// only its digest enters the id, so the stored id carries no source text.
export async function requestIdOf({origin,operation,source}){
 if(!IDENT.test(origin||'')||!OPERATION_KINDS.includes(operation)||source===undefined||source===null||source==='')throw failed('film_person_invalid');
 return origin+':'+operation+':'+(await digestOf(source));
}
export function backoffMs(attempts,policy=RETRY_POLICY){
 if(!Number.isInteger(attempts)||attempts<1)throw failed('film_person_invalid');
 return policy.backoffMs[Math.min(attempts-1,policy.backoffMs.length-1)];
}
const plus=(iso,ms)=>new Date(Date.parse(iso)+ms).toISOString();
const timeOf=iso=>{const value=Date.parse(iso);if(!Number.isFinite(value))throw failed('film_person_invalid');return value;};
// The stored short class of an error: its code when it is a lowercase identifier, otherwise `unclassified`. A message is never stored.
export function errorClassOf(error){const code=String(error?.code||'');return IDENT.test(code)?code:'unclassified';}
// How a failed attempt settles: `abandoned` (permanent), `failed` (definitely not applied, retryable) or `unknown` (anything else: the outcome is not known).
export function classify(error){
 const errorClass=errorClassOf(error);
 return {errorClass,outcome:PERMANENT.has(errorClass)?'abandoned':RETRYABLE.has(errorClass)?'failed':'unknown'};
}
export function normalizeRequest(input){
 const target=input?.target;
 const request={
  requestId:input?.requestId,operation:input?.operation,origin:input?.origin,
  target:{kind:target?.kind,id:target?.id},expectedRevision:input?.expectedRevision,digest:input?.digest,
 };
 if(!REQUEST_ID.test(request.requestId||'')||!IDENT.test(request.operation||'')||!OPERATION_KINDS.includes(request.operation)||!IDENT.test(request.origin||''))throw failed('film_person_invalid');
 if(request.target.kind==='film'?!/^film:.+/.test(request.target.id||''):request.target.kind==='person'?!/^person:.+/.test(request.target.id||''):true)throw failed('film_person_invalid');
 if(request.target.id.length>300||!Number.isInteger(request.expectedRevision)||request.expectedRevision<0||!DIGEST.test(request.digest||''))throw failed('film_person_invalid');
 return request;
}
function view(row){
 return row&&{
  requestId:row.request_id,operation:row.operation,origin:row.origin,target:{kind:row.target_kind,id:row.target_id},contentDigest:row.content_digest,
  plannedRevision:Number(row.planned_revision),appliedRevision:row.applied_revision==null?null:Number(row.applied_revision),markerGeneration:Number(row.marker_generation),
  state:row.state,attempts:Number(row.attempts),nextAttemptAt:row.next_attempt_at,errorClass:row.error_class,createdAt:row.created_at,updatedAt:row.updated_at,settledAt:row.settled_at,
 };
}
const COLUMNS='request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,applied_revision,marker_generation,state,attempts,next_attempt_at,error_class,created_at,updated_at,settled_at';
// Same request id, same operation, origin, target and content: the replay is the same request. Anything else under that id is a conflict.
function sameRequest(row,request){
 return row.operation===request.operation&&row.origin===request.origin&&row.target.kind===request.target.kind&&row.target.id===request.target.id&&row.contentDigest===request.digest;
}

// STRUCTURED request-specific evidence, validated by this module against the receipt: exactly {requestId, target:{kind,id}, appliedRevision, contentDigest}, where requestId, target and contentDigest equal the
// receipt's and appliedRevision is the revision right after the one the receipt was planned against. The adapter produces it from evidence its own writer batch wrote (an operation-level marker carrying the request
// id); a wrong request id, another target, another revision, another digest or any other shape is invalid, and final matching content is never sufficient.
export function validEvidence(evidence,receipt){
 if(!evidence||typeof evidence!=='object')return false;
 if(Object.keys(evidence).sort().join(',')!=='appliedRevision,contentDigest,requestId,target')return false;
 const target=evidence.target;
 if(!target||typeof target!=='object'||Object.keys(target).sort().join(',')!=='id,kind')return false;
 return evidence.requestId===receipt.requestId&&target.kind===receipt.target.kind&&target.id===receipt.target.id&&evidence.contentDigest===receipt.contentDigest
  &&evidence.appliedRevision===receipt.plannedRevision+1;
}
// What a readback proves about a receipt. `applied`: its evidence validates against THIS receipt. `evidence_invalid`: evidence was supplied and does not validate (forged, another request, target, revision or
// digest): for review, never applied whatever the content is. `content_unproven`: the planned content is there but there is no evidence (another actor may have reached it): never applied. `absent`: not there.
// A readback may DECLARE a permanent refusal instead of observing the target: `{disposition:'abandon',errorClass}` (a producer whose source moved on, ADR 0123). It is not an observation: the receipt is abandoned
// with that error class (pending/failed/unknown -> abandoned, attempts untouched) and is never replayed. Anything else (a malformed class included) is an ordinary observation.
export function abandonOf(observed){
 return observed&&typeof observed==='object'&&observed.disposition==='abandon'&&IDENT.test(observed.errorClass||'')?observed.errorClass:null;
}
export function judgeReadback(observed,receipt){
 if(observed&&observed.evidence!==undefined)return validEvidence(observed.evidence,receipt)?'applied':'evidence_invalid';
 if(observed&&observed.digest===receipt.contentDigest)return 'content_unproven';
 return 'absent';
}

// The pure reconciliation plan. receipts: stored receipts as `readReceipt` shows them; observed: {[requestId]: {digest,revision,proof?}|null} for the targets already read (a missing key means NOT
// read yet, null means the target was read and holds nothing); marker: {state,generation} from readAuthority; now: ISO time. It reads nothing and writes nothing.
// Actions: `readback` (read the target first), `mark_applied` (the readback carried valid evidence of this request's own effect), `needs_review` (the content is there but unproven, or the evidence is invalid), `replay` (retry with the SAME
// request id, after the stale-revision check of the pass; `replan` is true when the marker generation moved), `abandon` (bounded: attempts exhausted or too old). Everything else is `waiting`
// with its reason, or `attention` (an abandoned receipt: a known failure that needs repair, never silently dropped).
export function reconcilePlan({receipts,observed={},marker,now,policy=RETRY_POLICY}){
 const plan={actions:[],waiting:[],attention:[],counts:{applied:0,abandoned:0,pending:0,failed:0,unknown:0}};
 const at=timeOf(now);
 const ordered=[...(receipts||[])].sort((a,b)=>String(a.nextAttemptAt||'').localeCompare(String(b.nextAttemptAt||''))||(a.requestId<b.requestId?-1:1));
 for(const receipt of ordered){
  plan.counts[receipt.state]=(plan.counts[receipt.state]||0)+1;
  if(receipt.state==='applied')continue;
  if(receipt.state==='abandoned'){plan.attention.push({requestId:receipt.requestId,reason:receipt.errorClass||'abandoned'});continue;}
  if(!NON_TERMINAL.includes(receipt.state))continue;
  if(at<timeOf(receipt.nextAttemptAt)){plan.waiting.push({requestId:receipt.requestId,reason:receipt.state==='pending'?'in_flight':'backoff',dueAt:receipt.nextAttemptAt});continue;}
  if(marker?.state!=='open'){plan.waiting.push({requestId:receipt.requestId,reason:'marker_not_open',dueAt:receipt.nextAttemptAt});continue;}
  const seen=observed[receipt.requestId];
  if(seen===undefined){plan.actions.push({requestId:receipt.requestId,action:'readback'});continue;}
  const verdict=judgeReadback(seen,receipt);
  if(verdict==='applied'){plan.actions.push({requestId:receipt.requestId,action:'mark_applied',revision:seen.evidence.appliedRevision});continue;}
  if(verdict==='evidence_invalid'){plan.actions.push({requestId:receipt.requestId,action:'needs_review',reason:'evidence_invalid'});continue;}
  if(verdict==='content_unproven'){plan.actions.push({requestId:receipt.requestId,action:'needs_review',reason:'content_match_unproven'});continue;}
  if(receipt.attempts>=policy.maxAttempts){plan.actions.push({requestId:receipt.requestId,action:'abandon',reason:'attempts_exhausted'});continue;}
  if(at-timeOf(receipt.createdAt)>policy.abandonAfterMs){plan.actions.push({requestId:receipt.requestId,action:'abandon',reason:'expired'});continue;}
  plan.actions.push({requestId:receipt.requestId,action:'replay',attempt:receipt.attempts+1,replan:receipt.markerGeneration!==marker.generation});
 }
 return plan;
}

// Observed canonical changes without an applied receipt. changes: [{kind,id,revision}] (the canonical_revision rows); receipts: stored receipts; baseline: {'kind|id': revision} recorded at
// activation (absent entry: 0). A revision at or below its baseline entry is `pre_receipt_baseline`: it predates receipts, is listed apart and is NOT unreceipted. Above it, a change is covered only
// by an APPLIED receipt of the same target whose applied revision is that revision; a target with a non-terminal receipt is reported `receipt_not_applied`, one with none `no_receipt`: both are
// `unreceipted` and `safe` is false while either exists. An absent receipt is never read as "fine".
export function unreceiptedChanges({changes,receipts,baseline={}}){
 const applied=new Set(),open=new Set();
 for(const receipt of receipts||[]){
  const key=receipt.target.kind+'|'+receipt.target.id;
  if(receipt.state==='applied')applied.add(key+'|'+receipt.appliedRevision);
  else if(NON_TERMINAL.includes(receipt.state))open.add(key);
 }
 const unreceipted=[],preReceiptBaseline=[];let covered=0;
 for(const change of changes||[]){
  if(!(Number(change.revision)>=1))continue;
  const key=change.kind+'|'+change.id;
  if(applied.has(key+'|'+Number(change.revision))){covered++;continue;}
  if(Number(change.revision)<=Number(baseline[key]||0)){preReceiptBaseline.push({kind:change.kind,id:change.id,revision:Number(change.revision)});continue;}
  unreceipted.push({kind:change.kind,id:change.id,revision:Number(change.revision),reason:open.has(key)?'receipt_not_applied':'no_receipt'});
 }
 return {unreceipted,preReceiptBaseline,covered,safe:unreceipted.length===0};
}

// ---- the registration point ----

// What a P2a/P2b writer (or a P3 producer adapter) registers for one operation kind:
//   readback(env,target,receipt) -> {digest,revision,evidence?}|null  the content digest of what the target holds NOW (digestOf over the same canonical form as the planned digest) and, when the operation
//                                    wrote request-id evidence inside the writer's own batch, `evidence` {requestId,target:{kind,id},appliedRevision,contentDigest} (validated by `validEvidence`, never trusted as a flag);
//   replay(env,receipt,ctx)      -> {revision}                    runs the writer's fenced commit again with the same request id, planned against ctx.currentRevision;
//   revalidate(env,receipt,ctx)  -> 'proceed'|'superseded'        optional: called only when the entity revision moved since planning; the writer re-checks its preconditions. Without it a moved
//                                    revision abandons the receipt for repair;
//   atomic: true                 the writer appends ctx.appliedStatements() to its own batch (the rule for every writer that can; the separate mark is the weaker path).
// An operation registers with `atomic:true` or not at all, unless it carries a named `exception` {id, review, proof, ownerAcceptance} whose id is approved (`approved` is a test seam; production
// callers never pass it, so only APPROVED_EXCEPTIONS counts). Anything else is refused with `receipt_atomic_required`.
export function exceptionOf(spec,approved=APPROVED_EXCEPTIONS){
 if(spec?.atomic===true)return null;
 const exception=spec?.exception;
 const named=exception&&typeof exception==='object'&&[exception.id,exception.review,exception.proof,exception.ownerAcceptance].every(value=>typeof value==='string'&&value.length>=3);
 if(!named||!approved.includes(exception.id))throw failed('receipt_atomic_required');
 return Object.freeze({id:exception.id,review:exception.review,proof:exception.proof,ownerAcceptance:exception.ownerAcceptance});
}
export function defineOperation(spec,{approved=APPROVED_EXCEPTIONS}={}){
 if(!OPERATION_KINDS.includes(spec?.operation)||typeof spec.readback!=='function'||typeof spec.replay!=='function'||(spec.revalidate!==undefined&&typeof spec.revalidate!=='function'))throw failed('film_person_invalid');
 const exception=exceptionOf(spec,approved);
 return Object.freeze({operation:spec.operation,readback:spec.readback,replay:spec.replay,revalidate:spec.revalidate,atomic:spec.atomic===true,exception});
}
export function operationRegistry(specs=[],{approved=APPROVED_EXCEPTIONS}={}){
 const map=new Map();
 for(const spec of specs){
  if(map.has(spec.operation))throw failed('film_person_invalid');
  if(spec.atomic!==true&&!spec.exception)throw failed('receipt_atomic_required');
  if(spec.atomic!==true)exceptionOf(spec,approved);
  map.set(spec.operation,spec);
 }
 return map;
}

// ---- storage ----

// `no_schema` (schema below 19, or the table absent), `no_baseline` (schema 19 but the activation baseline is not recorded) or `ready`.
export async function receiptsStatus(env){
 const db=database(env);
 if(!db)return 'no_schema';
 try{
  const row=await one(db,"SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='canonical_write_receipt') AS present,(SELECT COUNT(*) FROM canonical_receipt_baseline_seal) AS baseline");
  if(!(Number(row?.version)>=RECEIPT_MIN_VERSION&&Number(row?.present)===1))return 'no_schema';
  return Number(row?.baseline)===1?'ready':'no_baseline';
 }catch{return 'no_schema';}
}
export async function receiptsAvailable(env){return (await receiptsStatus(env))!=='no_schema';}

// ---- the operation key (AIR-600 R1; ADR 0207 decision 3, owner choice 0207-U1 = K2; schema 39, migrations/0039_receipt_operation_key.sql) ----
// An optional, nullable `operation_key` names the ITEM an attempt works on (`admission:<kind>:<code>`, `evidence:<evidence_key>`), so a retry finds every earlier attempt of that item whatever its
// request id, target or digest. The protocol that reads, settles and reserves under a key is src/receipt-operation-key.js; this module only writes the key with the receipt it inserts, under an
// assertion of the key's observed history. A receipt written WITHOUT a key is exactly what it was before schema 39 (no statement, column or check of a keyed write applies to it).
export const OPERATION_KEY_MIN_VERSION=39;
// ADR 0252: a key has NO lifetime capacity (the former cap of 100 and its refusal `operation_key_history_exhausted` are removed). Growth is bounded by the callers' retry cadence, and reads are bounded by the protocol, never by the total.
// Whether the receipt table has the operation key column (schema 39). An unreadable catalog throws (the caller's own query would fail the same way).
async function keyedColumn(env){
 // A present column only moves forward. A positive answer is reused inside an existing gateReuse; absence is read every time and kept nowhere.
 return reuseSchemaFact(env,'receipt_keyed_column',async()=>Number((await one(database(env),"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='canonical_write_receipt' AND sql LIKE '%operation_key%'"))?.n)===1,value=>value===true);
}
// The operation key of a stored receipt, or null (no key, or no such column).
async function operationKeyOfReceipt(env,requestId){
 if(!(await keyedColumn(env)))return null;
 return (await one(database(env),'SELECT operation_key FROM canonical_write_receipt WHERE request_id=?',[requestId]))?.operation_key??null;
}
// A lowercase namespace, a colon, then the request id alphabet; at most 200. An identifier, never a payload (the SQL CHECK is the same rule, the namespace length aside).
const OPERATION_KEY=/^[a-z][a-z0-9_]{0,31}:[A-Za-z0-9:._/=+@-]+$/;
export function normalizeOperationKey(value){
 if(typeof value!=='string'||value.length<3||value.length>200||!OPERATION_KEY.test(value))throw failed('film_person_invalid');
 return value;
}
// The HISTORY FINGERPRINT of a key: how many receipts it has and how many of them are `applied`. Receipts are append-only and never deleted, so it changes whenever any caller reserves or applies
// under the key; an abandon or a retry changes neither number, which is why every keyed assertion also requires that no unresolved receipt exists (see operationHistoryCondition).
export function normalizeFingerprint(value){
 const count=value?.count,applied=value?.applied;
 if(!Number.isInteger(count)||!Number.isInteger(applied)||count<0||applied<0||applied>count)throw failed('film_person_invalid');
 return {count,applied};
}
// `ready` (schema 39 or later with the column, its unique index and its trigger), `absent` (below 39 with none of them: today's schema; legacy receipts work, keyed ones are refused) or `invalid`
// (anything in between: a partial apply). An unreadable probe throws `film_person_unavailable`; a keyed caller writes nothing unless this answers `ready`.
// AIR-965: one `sqlite_master` scan of the four named objects, plus the contract version. The previous statement counted the same catalog three times. Classification is unchanged.
export const OPERATION_KEY_PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT json_group_array(json_object('type',type,'name',name,'sql',sql)) FROM sqlite_master WHERE name IN ('canonical_write_receipt','canonical_write_receipt_operation_unresolved','canonical_write_receipt_operation_history','canonical_write_receipt_operation_key_immutable')) AS objects";
const OPERATION_KEY_INDEXES=new Set(['canonical_write_receipt_operation_unresolved','canonical_write_receipt_operation_history']);
function operationKeyObjects(raw){
 let list=raw;
 if(typeof raw==='string'){
  try{list=JSON.parse(raw);}catch{throw failed('film_person_unavailable');}
 }
 if(list==null)list=[];
 if(!Array.isArray(list))throw failed('film_person_unavailable');
 let col=0,idx=0,trg=0;
 for(const item of list){
  if(!item||typeof item!=='object')throw failed('film_person_unavailable');
  if(item.type==='table'&&item.name==='canonical_write_receipt'&&String(item.sql||'').includes('operation_key'))col=1;
  else if(item.type==='index'&&OPERATION_KEY_INDEXES.has(item.name))idx++;
  else if(item.type==='trigger'&&item.name==='canonical_write_receipt_operation_key_immutable')trg=1;
 }
 return col+idx+trg;
}
export async function operationKeyStatus(env){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let row;
 try{
  row=await one(db,OPERATION_KEY_PROBE_SQL);
 }catch(error){throw failed('film_person_unavailable',error);}
 let objects;
 try{objects=operationKeyObjects(row?.objects);}catch(error){throw failed('film_person_unavailable',error);}
 const version=Number(row?.version);
 if(version>=OPERATION_KEY_MIN_VERSION&&objects===4)return 'ready';
 if(Number.isFinite(version)&&version<OPERATION_KEY_MIN_VERSION&&objects===0)return 'absent';
 return 'invalid';
}
export async function assertOperationKeyReady(env){
 const status=await reuseSchemaFact(env,'operation_key',()=>operationKeyStatus(env),value=>value==='ready');
 if(status==='absent')throw failed('receipt_operation_key_missing');
 if(status!=='ready')throw failed('receipt_operation_key_invalid');
}
// ONE SQL boolean over this database: the key's history still has the observed fingerprint AND no unresolved receipt exists under it. A keyed reservation asserts it in the same batch as its
// insert; a writer that finalizes a terminal outcome without reserving asserts it inside its OWN batch (each domain wraps it in its own assertion statement), so the loser of a race writes nothing.
export function operationHistoryCondition({origin,operationKey,fingerprint}){
 if(!IDENT.test(origin||''))throw failed('film_person_invalid');
 const key=normalizeOperationKey(operationKey),seen=normalizeFingerprint(fingerprint);
 return {
  sql:"(SELECT COUNT(*) FROM canonical_write_receipt WHERE origin=? AND operation_key=?)=? AND (SELECT COUNT(*) FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND state='applied')=? AND NOT EXISTS (SELECT 1 FROM canonical_write_receipt WHERE origin=? AND operation_key=? AND state IN ('pending','failed','unknown'))",
  params:[origin,key,seen.count,origin,key,seen.applied,origin,key],
 };
}
// AIR-675 / ADR 0217 decision 8a: a keyed reservation may carry ONE compare-and-swap of the owner re-check intent in the SAME batch as the receipt insert, so two requests with one `requestId` cannot both own the intent and an
// attempt that lost the intent writes no receipt. Internal code only, never request input; only the exact shape is accepted: the intent `UPDATE` that sets the owner and raises the revision, matched on `state='open'` and the
// revision read, and its `changes()` assertion. A refused batch (the intent moved) is `operation_key_moved` like any lost reservation, so the caller replans.
const RESERVE_INTENT=/^UPDATE lid_recheck_intent SET attempt_request_id=\?,revision=revision\+1,updated_at=\? WHERE request_id=\? AND state='open' AND revision=\?$/;
function reserveExtraOf(input){
 const extra=input?.reserveExtra;
 if(extra===undefined||extra===null)return [];
 if(!Array.isArray(extra)||extra.length!==1||!Array.isArray(extra[0])||typeof extra[0][0]!=='string'||!RESERVE_INTENT.test(extra[0][0])||!Array.isArray(extra[0][1])||extra[0][1].length!==4)throw failed('film_person_invalid');
 return [[extra[0][0],extra[0][1]],[fenced.assertSql('changes()>=1'),[]]];
}
function keyedOf(input){
 if(input?.operationKey===undefined&&input?.history===undefined)return null;
 return {operationKey:normalizeOperationKey(input.operationKey),history:normalizeFingerprint(input.history)};
}
// A producer must refuse to write canonical while this throws: without a receipt table the absence of a record proves nothing.
export async function assertReceiptsAvailable(env){if((await receiptsStatus(env))==='no_schema')throw failed('receipt_schema_missing');}
// ... and while the activation baseline is not recorded: no receipt may exist before it, and no change could be told from a pre-receipt one.
async function assertReceiptsReady(env){
 const status=await receiptsStatus(env);
 if(status==='no_schema')throw failed('receipt_schema_missing');
 if(status==='no_baseline')throw failed('receipt_baseline_missing');
}

export async function readReceipt(env,requestId){
 const db=database(env);
 return view(await one(db,'SELECT '+COLUMNS+' FROM canonical_write_receipt WHERE request_id=?',[requestId]));
}
// `origin` (P3-0b) limits the list to the receipts one producer created, in SQL, so another origin's rows never use up the limit. It must be a lowercase identifier or null (everything).
export async function listReceipts(env,{states=NON_TERMINAL,dueBefore=null,limit=RECONCILE_LIMIT_MAX,origin=null}={}){
 const db=database(env);
 if(origin!==null&&!IDENT.test(origin||''))throw failed('film_person_invalid');
 const cap=Math.min(Math.max(Number(limit)||1,1),RECONCILE_LIMIT_MAX);
 const list=states.filter(state=>RECEIPT_STATES.includes(state));
 if(!list.length)return [];
 // AIR-600 (PR #995 review): a receipt with an operation key belongs to the keyed protocol (src/receipt-operation-key.js), which abandons and reserves anew; the legacy reconciler never selects,
 // replays, settles or abandons one, and keyed rows never use up its bounded window. Below schema 39 there is no such column and the list is exactly what it was.
 const where=(await keyedColumn(env)?'operation_key IS NULL AND ':'')+'state IN ('+list.map(()=>'?').join(',')+')'+(dueBefore?' AND next_attempt_at<=?':'')+(origin!==null?' AND origin=?':'');
 return (await many(db,'SELECT '+COLUMNS+' FROM canonical_write_receipt WHERE '+where+' ORDER BY next_attempt_at,request_id LIMIT ?',[...list,...(dueBefore?[dueBefore]:[]),...(origin!==null?[origin]:[]),cap])).map(view);
}

async function currentRevisionOf(env,target){
 return Number((await one(database(env),'SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind=? AND id=?),0) AS revision',[target.kind,target.id]))?.revision??0);
}

// Verifies the activation baseline READ-ONLY: recomputes, from the baseline rows, the per-kind count, highest revision and digest and compares them with what the watermark proved at the boundary,
// checks the entries total, that the boundary generation is not ahead of the marker, and that no entity regressed below its baseline revision. {ok, reasons:[...]}; never throws for a bad baseline.
export async function verifyBaseline(env){
 const db=database(env);
 const reasons=[];
 const mark=await one(db,'SELECT marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision FROM canonical_receipt_watermark WHERE id=1');
 if(!mark)return {ok:false,reasons:['watermark_missing']};
 const seal=await one(db,'SELECT film_digest,person_digest FROM canonical_receipt_baseline_seal WHERE id=1');
 if(!seal)reasons.push('seal_missing');
 const rows=await many(db,'SELECT kind,id,revision FROM canonical_receipt_baseline ORDER BY kind,id LIMIT ?',[BASELINE_CAP+1]);
 if(rows.length>BASELINE_CAP)reasons.push('baseline_oversized');
 else{
  const proof=await proofOf(rows);
  if(Number(mark.entries)!==rows.length)reasons.push('entries_mismatch');
  for(const kind of ['film','person']){
   if(Number(mark[kind+'_count'])!==proof[kind].count)reasons.push('count_mismatch:'+kind);
   if(Number(mark[kind+'_max_revision'])!==proof[kind].max)reasons.push('max_mismatch:'+kind);
   if(seal&&seal[kind+'_digest']!==proof[kind].digest)reasons.push('digest_mismatch:'+kind);
  }
 }
 let live=null;
 try{live=await readAuthority(env);}catch{reasons.push('marker_unreadable');}
 if(live&&Number(mark.marker_generation)>live.generation)reasons.push('generation_ahead');
 const regressed=await one(db,'SELECT COUNT(*) AS n FROM canonical_receipt_baseline b WHERE NOT EXISTS (SELECT 1 FROM canonical_revision r WHERE r.kind=b.kind AND r.id=b.id AND r.revision>=b.revision)');
 if(Number(regressed?.n??0)>0)reasons.push('revision_regressed');
 return {ok:reasons.length===0,reasons};
}

// Observed canonical changes ABOVE their activation baseline with no applied receipt for their current revision, bounded, and the count of revisions that predate receipts. The baseline is verified
// first: a baseline that does not verify makes the answer non-clean (`safe` false, `baseline.ok` false) whatever else it says. A revision above the baseline without an applied receipt is
// `unreceipted`: a post-boundary mutation cannot read clean without a genuine receipt, and no receipt is ever fabricated for history.
export async function readUnreceipted(env,{limit=100}={}){
 await assertReceiptsReady(env);
 const db=database(env);
 const cap=Math.min(Math.max(Number(limit)||1,1),500);
 const baseline=await verifyBaseline(env);
 const rows=await many(db,"SELECT r.kind AS kind,r.id AS id,r.revision AS revision,EXISTS (SELECT 1 FROM canonical_write_receipt o WHERE o.target_kind=r.kind AND o.target_id=r.id AND o.state IN ('pending','failed','unknown')) AS has_open FROM canonical_revision r LEFT JOIN canonical_receipt_baseline b ON b.kind=r.kind AND b.id=r.id WHERE r.revision>COALESCE(b.revision,0) AND NOT EXISTS (SELECT 1 FROM canonical_write_receipt w WHERE w.target_kind=r.kind AND w.target_id=r.id AND w.applied_revision=r.revision) ORDER BY r.kind,r.id LIMIT ?",[cap]);
 const pseudo=rows.filter(row=>Number(row.has_open)===1).map(row=>({target:{kind:row.kind,id:row.id},state:'pending',appliedRevision:null}));
 const below=await one(db,'SELECT COUNT(*) AS n FROM canonical_revision r JOIN canonical_receipt_baseline b ON b.kind=r.kind AND b.id=r.id WHERE r.revision<=b.revision');
 const changes=unreceiptedChanges({changes:rows,receipts:pseudo});
 return {...changes,preReceiptBaselineCount:Number(below?.n??0),baseline,safe:changes.safe&&baseline.ok};
}

// Receipts that need a person: every `abandoned` receipt (never silently discarded), every `unknown` one, with the reason class. `needs_review` marks the classes that say a human must look
// (content match without proof, an atomic writer that did not apply its receipt, a stale revision, a superseded one). Read-only and bounded; there is no cleanup of any kind.
const REVIEW_CLASSES=new Set(['content_match_unproven','evidence_invalid','atomic_mark_missing','stale_revision_needs_repair','superseded_by_newer_revision']);
export async function listAttention(env,{limit=100}={}){
 await assertReceiptsAvailable(env);
 const cap=Math.min(Math.max(Number(limit)||1,1),500);
 const rows=(await many(database(env),"SELECT "+COLUMNS+" FROM canonical_write_receipt WHERE state IN ('abandoned','unknown') ORDER BY updated_at DESC,request_id LIMIT ?",[cap])).map(view);
 return rows.map(row=>({...row,needsReview:REVIEW_CLASSES.has(row.errorClass)}));
}

const INSERT='INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?)';
// The keyed insert (schema 39): the same row plus its operation key. Used only by a caller that passes `operationKey`; the plain INSERT above stays the statement of every other receipt.
const INSERT_KEYED='INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?)';
const CHANGED=fenced.assertSql('changes()>=1');
const FROM='WHERE request_id=? AND state=? AND attempts=?';

// The statements that mark this attempt's receipt applied INSIDE a writer's own fenced batch: they read the entity revision AFTER the writer's BUMP, so they must come after it. If the receipt is no
// longer this attempt's pending row the assertion fails and the writer's whole batch rolls back (the content never commits without its receipt being the current attempt).
export function appliedStatements({requestId,attempt,target,now}){
 return fenced.appliedTail({requestId,attempt,target,now});
}

async function writeBatch(env,gate,statements){
 const db=database(env);
 if(!db||typeof db.batch!=='function')throw failed('film_person_unavailable');
 const all=[...fenced.head(gate,[]),...statements];
 try{await db.batch(all.map(([sql,params])=>db.prepare(sql).bind(...params)));}
 catch(error){
  dropGateReuse(env);
  const message=String(error?.message||error);
  if(/UNIQUE constraint failed: canonical_receipt_watermark/i.test(message))throw failed('receipt_baseline_exists',error);
  // The partial unique index of schema 39 (one unresolved receipt per origin and operation key) names its columns, the primary key names request_id.
  if(/UNIQUE constraint failed: canonical_write_receipt\.origin/i.test(message))throw failed('operation_key_in_flight',error);
  if(/UNIQUE constraint failed: canonical_write_receipt/i.test(message))throw failed('receipt_exists',error);
  const trigger=/canonical_receipt_([a-z_]+)/.exec(message);
  if(trigger)throw failed('canonical_receipt_'+trigger[1],error);
  if(/CHECK constraint failed/i.test(message)){
   let again;
   try{again=await readAuthority(env);}catch{throw failed('film_person_unavailable',error);}
   if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_fence',error);
   if(await fenced.letterboxdEpochMoved(db,gate))throw failed('letterboxd_epoch_fence',error);
   throw failed('receipt_state_conflict',error);
  }
  throw failed('film_person_unavailable',error);
 }
}

// The per-kind proof of a set of (kind, id, revision) rows: count, highest revision, and the SHA-256 of the ordered (id, revision) pairs (the same function records and verifies it).
async function proofOf(rows){
 const out={film:{count:0,max:0,digest:null},person:{count:0,max:0,digest:null}};
 for(const kind of ['film','person']){
  const list=rows.filter(row=>row.kind===kind).sort((x,y)=>x.id<y.id?-1:x.id>y.id?1:0).map(row=>[row.id,Number(row.revision)]);
  out[kind]={count:list.length,max:list.reduce((m,[,r])=>Math.max(m,r),0),digest:await digestOf(list)};
 }
 return out;
}
// The activation baseline, in two retryable steps, nothing derived from an earlier read (see the migration): (1) ONE fenced batch copies canonical_revision in a single SELECT and inserts the watermark whose counts and
// highest revisions are computed in SQL FROM THE ROWS JUST COPIED (a trigger refuses a watermark that disagrees with them), after asserting in the batch that canonical_revision holds at most `cap` rows. The batch is one
// transaction: a failure leaves NO row, and the step is retried. (2) the seal (the committed pointer, written last) stores the per-kind digests, computed from the IMMUTABLE copied rows. If only the seal is missing
// (a failure between the steps), calling this again completes it from the same rows. WHO RECORDS IT: the activation operation of the owner-authorized `open` flip, under the same lease and window, once. Refused while the
// marker is not `open`, once sealed (`receipt_baseline_exists`), and above `cap` rows (`baseline_over_capacity`; a paged baseline with a committed pointer is the documented follow-up, not built). It never creates a
// receipt: the revisions it covers are `pre_receipt_baseline`, not retrospectively receipted.
export async function recordBaseline(env,{now=()=>new Date().toISOString(),cap=BASELINE_CAP}={}){
 await assertReceiptsAvailable(env);
 const gate=assertWritable(await readAuthority(env));
 const db=database(env);
 const at=typeof now==='function'?now():now;
 const state=await one(db,'SELECT (SELECT COUNT(*) FROM canonical_receipt_watermark) AS mark,(SELECT COUNT(*) FROM canonical_receipt_baseline_seal) AS seal');
 if(Number(state?.seal)===1)throw failed('receipt_baseline_exists');
 let resumed=true;
 if(Number(state?.mark)===0){
  const count=Number((await one(db,'SELECT COUNT(*) AS n FROM canonical_revision'))?.n??0);
  if(count>cap)throw failed('baseline_over_capacity');
  await writeBatch(env,gate,[
   [fenced.assertSql('(SELECT COUNT(*) FROM canonical_revision)<=?'),[cap]],
   ['INSERT INTO canonical_receipt_baseline (kind,id,revision) SELECT kind,id,revision FROM canonical_revision',[]],
   ["INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) SELECT 1,?,COUNT(*),COALESCE(SUM(kind='film'),0),COALESCE(MAX(CASE WHEN kind='film' THEN revision END),0),COALESCE(SUM(kind='person'),0),COALESCE(MAX(CASE WHEN kind='person' THEN revision END),0),? FROM canonical_receipt_baseline",[gate.generation,at]],
  ]);
  resumed=false;
 }
 const rows=await many(db,'SELECT kind,id,revision FROM canonical_receipt_baseline ORDER BY kind,id LIMIT ?',[cap+1]);
 const proof=await proofOf(rows);
 await writeBatch(env,gate,[['INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,?,?,?)',[proof.film.digest,proof.person.digest,at]]]);
 return {entries:rows.length,generation:gate.generation,takenAt:at,resumed,film:{count:proof.film.count,max:proof.film.max,digest:proof.film.digest},person:{count:proof.person.count,max:proof.person.max,digest:proof.person.digest}};
}

async function transition(env,gate,row,change,now){
 const where=[row.requestId,row.state,row.attempts];
 const statements={
  // ADR 0244 (node D1): `settle` writes the exact-proof `settled` measurement with the applied move, for a scoped receipt only. Without it the statement is unchanged (the columns need the receipt measurement migration, applied by node D2).
  applied:()=>{const measure=change.settle===true&&isMeasuredScope(row.origin,row.operation)?settledMeasure():null;return [["UPDATE canonical_write_receipt SET state='applied',applied_revision=?,error_class=NULL,next_attempt_at=NULL,updated_at=?,settled_at=?"+(measure?','+measure.sets:'')+" "+FROM,[change.revision,now,now,...(measure?measure.values:[]),...where]]];},
  failed:()=>[["UPDATE canonical_write_receipt SET state=?,error_class=?,next_attempt_at=?,updated_at=? "+FROM,[change.state,change.errorClass,change.nextAttemptAt,now,...where]]],
  abandoned:()=>[["UPDATE canonical_write_receipt SET state='abandoned',error_class=?,next_attempt_at=NULL,updated_at=?,settled_at=? "+FROM,[change.errorClass,now,now,...where]]],
  retry:()=>[["UPDATE canonical_write_receipt SET state='pending',planned_revision=?,marker_generation=?,attempts=attempts+1,next_attempt_at=?,updated_at=? "+FROM,[change.plannedRevision,gate.generation,change.nextAttemptAt,now,...where]]],
 }[change.kind]();
 await writeBatch(env,gate,[...statements,[CHANGED,[]]]);
}

// Runs one attempt whose receipt is already `pending` at `attempt`, then settles it. A run error never escapes as a throw from here: it is returned, after the receipt is marked (a failed
// mark leaves the receipt `pending`, which reconciliation treats as unknown). With `atomic`, the writer must have applied the receipt in its own batch: this function never marks it applied.
async function finishAttempt(env,{gate,row,attempt,run,clock,policy,atomic=false,currentRevision}){
 let result;
 try{
  result=await run({gate,requestId:row.requestId,attempt,target:row.target,currentRevision,appliedStatements:()=>appliedStatements({requestId:row.requestId,attempt,target:row.target,now:clock()})});
 }catch(error){
  const {errorClass,outcome}=classify(error);
  const now=clock();
  const current={...row,state:'pending',attempts:attempt};
  try{
   if(outcome==='abandoned')await transition(env,gate,current,{kind:'abandoned',errorClass},now);
   else await transition(env,gate,current,{kind:'failed',state:outcome,errorClass,nextAttemptAt:plus(now,backoffMs(attempt,policy))},now);
  }catch{/* the marker moved or the database refused: the receipt stays pending and is settled by readback */}
  return {ran:true,state:'pending',error,errorClass,outcome};
 }
 let after=null;
 try{after=await readReceipt(env,row.requestId);}catch{/* settled below */}
 // A post-write read miss (throw or empty) of an already-applied atomic receipt is applied, not unknown. Retry once on a miss only: a pending row is the non-atomic path, not a miss.
 if(after==null){
  try{after=await readReceipt(env,row.requestId);}catch{/* settled below */}
 }
 if(after?.state==='applied')return {ran:true,state:'applied',result,receipt:after};
 // AIR-807: an explicit, VERIFIED release. A writer that deliberately did not apply its receipt returns `{released:true, errorClass}`; the receipt is abandoned here by a fenced transition (changes()>=1) and read back. Only that
 // explicit result takes this path: every other non-applied atomic result is still `atomic_mark_missing`, and a release that cannot be confirmed by the readback is `release_unconfirmed` (unknown, needs review), never a clean abandon.
 if(atomic&&result&&result.released===true&&typeof result.errorClass==='string'){
  let back=null;
  // The transition and its readback are SEPARATE attempts: a committed transition whose reply is lost still reads back as released, and only an unavailable readback is unknown.
  try{await transition(env,gate,{...row,state:'pending',attempts:attempt},{kind:'abandoned',errorClass:result.errorClass},clock());}catch{/* the reply may be lost after a commit: the readback decides */}
  try{back=await readReceipt(env,row.requestId);}catch{/* unconfirmed below */}
  if(back?.state==='abandoned'&&back.errorClass===result.errorClass&&back.attempts===attempt)return {ran:true,state:'abandoned',released:true,errorClass:result.errorClass,result,receipt:back};
  return {ran:true,state:'unknown',result,needsReview:true,errorClass:'release_unconfirmed'};
 }
 if(atomic){
  try{const now=clock();await transition(env,gate,{...row,state:'pending',attempts:attempt},{kind:'failed',state:'unknown',errorClass:'atomic_mark_missing',nextAttemptAt:plus(now,backoffMs(attempt,policy))},now);}catch{/* stays pending, or already applied */}
  try{after=await readReceipt(env,row.requestId);}catch{/* unknown below */}
  if(after?.state==='applied')return {ran:true,state:'applied',result,receipt:after};
  return {ran:true,state:'unknown',result,needsReview:true,errorClass:'atomic_mark_missing'};
 }
 let revision=Number.isInteger(result?.revision)&&result.revision>=0?result.revision:null;
 try{
  if(revision===null)revision=await currentRevisionOf(env,row.target);
  await transition(env,gate,{...row,state:'pending',attempts:attempt},{kind:'applied',revision},clock());
 }catch{return {ran:true,state:'pending',result,markFailed:true};}
 return {ran:true,state:'applied',result};
}

// Applies one planned action to a due receipt. A `replay` first reads the CURRENT revision: unchanged since planning, the retry proceeds; moved by an unrelated writer, it proceeds only when the
// operation's `revalidate` says so (the writer re-checked its preconditions), otherwise the receipt is abandoned for repair or as superseded. Returns {state,...} or {retry:{currentRevision}}.
async function applyAction(env,gate,row,action,{revalidate,observed,clock,policy,settle=false}){
 const now=clock();
 if(action.action==='mark_applied'){
  // Default (every caller before node D3, and every receipt outside the measured scope): ONE transition, exactly as before ADR 0244 node D1, on a pre-apply and on a migrated gate-off schema alike.
  if(!(settle===true&&isMeasuredScope(row.origin,row.operation))){
   await transition(env,gate,row,{kind:'applied',revision:action.revision,settle},now);
   return {state:'applied',settled:'readback'};
  }
  // OPT-IN scoped settle (node D3 enables it; ADR 0244 decision 15, D0 finding F1), for EVERY state a settle can start from. Each transition is decided from a RE-READ of the actual receipt, never from a copy of the row held across a
  // CAS: a lost race, a new attempt (the proof belongs to ONE attempt and is never reused for another), an independent actor that already settled this attempt (confirmed by the readback, never by a second write) or a lost reply
  // after a commit is classified by what the database now holds. Only a stale `pending` receipt needs the separator: it first moves to `unknown` through the existing `atomic_mark_missing` path, so a settle is never a move
  // from `pending` (the transition table is not widened). A receipt that is already `failed` or `unknown` (the normal historical exact-proof settle) goes straight to the final transition.
  const sameAttempt=back=>back!==null&&back.requestId===row.requestId&&back.attempts===row.attempts&&back.plannedRevision===row.plannedRevision&&back.target.kind===row.target.kind&&back.target.id===row.target.id;
  const appliedAs=back=>sameAttempt(back)&&back.state==='applied'&&back.appliedRevision===action.revision;
  let current=row;
  if(row.state==='pending'){
   try{await transition(env,gate,row,{kind:'failed',state:'unknown',errorClass:'atomic_mark_missing',nextAttemptAt:plus(now,backoffMs(row.attempts,policy))},now);}catch{/* the reply may be lost after a commit, or the CAS was lost: the re-read decides */}
   const middle=await readReceipt(env,row.requestId);
   if(appliedAs(middle))return {state:'applied',settled:'readback'};
   if(!sameAttempt(middle)||middle.state!=='unknown')throw failed('film_person_transition');
   current=middle;
  }
  try{await transition(env,gate,current,{kind:'applied',revision:action.revision,settle},now);}
  catch(error){
   let after=null;
   try{after=await readReceipt(env,row.requestId);}catch{throw error;}
   if(appliedAs(after))return {state:'applied',settled:'readback'};
   throw error;
  }
  return {state:'applied',settled:'readback'};
 }
 if(action.action==='needs_review'){await transition(env,gate,row,{kind:'abandoned',errorClass:action.reason},now);return {state:'abandoned',reason:action.reason,needsReview:true};}
 if(action.action==='abandon'){await transition(env,gate,row,{kind:'abandoned',errorClass:action.reason},now);return {state:'abandoned',reason:action.reason};}
 const currentRevision=await currentRevisionOf(env,row.target);
 if(currentRevision!==row.plannedRevision){
  const verdict=typeof revalidate==='function'?await revalidate(env,row,{currentRevision,observed}):'stale';
  if(verdict!=='proceed'){
   const reason=verdict==='superseded'?'superseded_by_newer_revision':'stale_revision_needs_repair';
   await transition(env,gate,row,{kind:'abandoned',errorClass:reason},now);
   return {state:'abandoned',reason};
  }
 }
 await transition(env,gate,row,{kind:'retry',plannedRevision:currentRevision,nextAttemptAt:plus(now,policy.attemptWindowMs)},now);
 return {retry:{currentRevision}};
}

// ONE cross-domain write with its durable receipt. input: {requestId,operation,origin,target:{kind,id},expectedRevision,digest,now?,policy?}. hooks: {run,readback,revalidate?,atomic?}.
//   run({gate,requestId,attempt,target,currentRevision,appliedStatements}) -> {revision?}  the writer's fenced commit (with `atomic`, it appends appliedStatements() to its own batch);
//   readback(env,target,receipt) -> {digest,revision,proof?}|null                         the same readback an operation registers for reconciliation;
//   revalidate(env,receipt,{currentRevision,observed}) -> 'proceed'|'superseded'          needed to retry after another writer advanced the entity revision.
// A new request id records `pending` first and then runs. An existing id never runs while its attempt is in flight or backing off; once due it is first settled from the readback (applied only on
// proof of this request, content alone is `needs_review`), and only if the planned effect is absent is it retried (bounded, revalidated against the current revision) with the same id. A different
// operation, target or content under an id is `receipt_conflict`. A run error is rethrown after the receipt is marked. Needs the schema AND the activation baseline.
export async function receiptedWrite(env,input,hooks){
 const request=normalizeRequest(input);
 // AIR-600 R1: an operation key and its observed history are validated with the request, before anything is read (see the reservation below).
 const keyed=keyedOf(input);
 const reserveExtra=reserveExtraOf(input);
 if(reserveExtra.length&&!keyed)throw failed('film_person_invalid');
 // Atomic mode is the only mode unless the hooks carry an approved named exception (see APPROVED_EXCEPTIONS); this is checked before anything is read or written.
 const atomic=hooks?.atomic===true;
 if(!atomic)exceptionOf({exception:hooks?.exception},hooks?.approvedExceptions||APPROVED_EXCEPTIONS);
 const policy=input.policy||RETRY_POLICY,clock=input.now||(()=>new Date().toISOString());
 // AIR-599 / ADR 0207 decision 4b: through the Letterboxd Sync's fenced env every receipt transition (reserve, retry, settle) asserts the Sync epoch too.
 const status=await reuseSchemaFact(env,'receipts',()=>receiptsStatus(env),value=>value==='ready');
 if(status==='no_schema')throw failed('receipt_schema_missing');
 const gate=fenced.bindLetterboxdFence(env,assertWritable(await readWriterGate(env)));
 if(status==='no_baseline')throw failed('receipt_baseline_missing');
 // AIR-664: an operation that froze authority pins at its approval passes them as `approvedPins`: the RESERVATION of the receipt and any retry or proof settlement of it are asserted under those pins in
 // the same batch (never under only the marker generation read fresh). The write's own batch carries the same pins through its writer. The failure bookkeeping of finishAttempt stays on the plain gate.
 const approvedPins=input.approvedPins===undefined||input.approvedPins===null?null:fenced.approvedPinsOf(input.approvedPins);
 const guarded=approvedPins?fenced.bindApprovedPins({...gate},approvedPins):gate;
 // AIR-600 R1: with `operationKey` and `history` the receipt is RESERVED under its key: the insert carries the key and, in the same batch, asserts that the key's history still has the fingerprint
 // the caller observed and holds no unresolved receipt. Any other outcome (the history moved, another attempt is unresolved, this id already exists) is `operation_key_moved` or
 // `operation_key_in_flight` before the writer runs: the caller replans from the history (src/receipt-operation-key.js). A keyed receipt is never replayed under its id; it is abandoned and reserved anew.
 if(keyed)await assertOperationKeyReady(env);
 let row=await readReceipt(env,request.requestId),created=false;
 if(!row){
  const now=clock();
  const values=[request.requestId,request.operation,request.origin,request.target.kind,request.target.id,request.digest,request.expectedRevision,gate.generation,'pending',plus(now,policy.attemptWindowMs),now,now];
  try{
   if(keyed){
    const guard=operationHistoryCondition({origin:request.origin,operationKey:keyed.operationKey,fingerprint:keyed.history});
    await writeBatch(env,guarded,[[fenced.assertSql(guard.sql),guard.params],[INSERT_KEYED,[...values,keyed.operationKey]],...reserveExtra]);
   }else await writeBatch(env,guarded,[[INSERT,values]]);
   created=true;
   row={requestId:request.requestId,operation:request.operation,origin:request.origin,target:request.target,contentDigest:request.digest,plannedRevision:request.expectedRevision,appliedRevision:null,markerGeneration:gate.generation,state:'pending',attempts:1,nextAttemptAt:plus(now,policy.attemptWindowMs),errorClass:null,createdAt:now,updatedAt:now,settledAt:null,...(keyed?{operationKey:keyed.operationKey}:{})};
  }catch(error){
   // A keyed batch refused with the marker unchanged failed its history assertion: another caller reserved or settled under the key meanwhile.
   if(keyed&&error.code==='receipt_state_conflict')throw failed('operation_key_moved',error);
   if(error.code!=='receipt_exists')throw error;
   row=await readReceipt(env,request.requestId);
   if(!row)throw failed('film_person_unavailable');
  }
 }
 // Under a key an id that already exists is another caller's reservation of the same content at the same history: this attempt is the loser.
 if(keyed&&!created)throw failed('operation_key_moved');
 // Without a key, an existing receipt that HAS one is never replayed, settled or abandoned here: it belongs to the keyed protocol.
 if(!keyed&&!created&&(await operationKeyOfReceipt(env,row.requestId))!==null)throw failed('receipt_conflict');
 if(!sameRequest(row,request))throw failed('receipt_conflict');
 if(row.state==='applied')return {ran:false,state:'applied',already:true,receipt:row};
 if(row.state==='abandoned')return {ran:false,state:'abandoned',receipt:row};
 // AIR-653: an owner-run operation passes `noReplay`: an id that already has an unsettled receipt is never replayed, settled or retried by this call. It is reported as `receipt_prior_attempt` BEFORE anything is read or
 // written for it; the owner decides on a separately approved recovery. Ordinary producers never pass it, so their retry behavior is unchanged.
 if(!created&&input.noReplay===true)throw failed('receipt_prior_attempt');
 let attempt=row.attempts,currentRevision=request.expectedRevision;
 if(!created){
  const now=clock();
  const due=reconcilePlan({receipts:[row],observed:{},marker:gate,now,policy});
  if(due.waiting.length)return {ran:false,state:row.state,reason:due.waiting[0].reason,nextAttemptAt:row.nextAttemptAt,receipt:row};
  if(typeof hooks?.readback!=='function')throw failed('receipt_readback_required');
  const observed=(await hooks.readback(env,row.target,row))??null;
  const declared=abandonOf(observed);
  const action=declared?{action:'abandon',reason:declared}:reconcilePlan({receipts:[row],observed:{[row.requestId]:observed},marker:gate,now,policy}).actions[0];
  // ADR 0244 node D3: the scoped exact settle is taken only on a schema that actually carries the measurement columns, probed lazily on this
  // existing-request branch (the hot new-request path pays no probe); on a pre-0063 schema the settle stays the single pre-D1 transition.
  const settleOn=input.settle===true&&await measureSchemaPresent(database(env));
  const outcome=await applyAction(env,guarded,row,action,{revalidate:hooks.revalidate,observed,clock,policy,settle:settleOn});
  if(!outcome.retry)return {ran:false,...outcome};
  attempt=row.attempts+1;currentRevision=outcome.retry.currentRevision;
 }
 const outcome=await finishAttempt(env,{gate,row,attempt,run:hooks.run,clock,policy,atomic,currentRevision});
 if(outcome.error)throw outcome.error;
 return {...outcome,attempt};
}

// The reconciler's one pass (a later P3 reconciler calls this; nothing calls it today and nothing schedules it): reads at most `limit` DUE non-terminal receipts, reads each target through its
// registered operation, applies the pure plan (mark applied on proof, needs review, abandon, replay with the same request id after the stale-revision check) and returns what it did. `now` is
// passed in; there is no timer.
// `origin` (P3-0b) restricts the pass to the receipts of ONE producer (a producer reconciles only what it created, inline, after its own run); without it the pass covers every origin.
export async function reconcileReceipts(env,{operations,now=()=>new Date().toISOString(),limit=20,policy=RETRY_POLICY,origin=null,settle=false}={}){
 if(origin!==null&&!IDENT.test(origin||''))throw failed('film_person_invalid');
 await assertReceiptsAvailable(env);
 const clock=typeof now==='function'?now:()=>now;
 const at=clock();
 // AIR-599: a reconcile pass running through the Letterboxd Sync's fenced env settles receipts only under the running Sync epoch.
 const gate=fenced.bindLetterboxdFence(env,await readAuthority(env));
 // Node D3 capability gate, as in `receiptedWrite`: without the measurement schema a requested settle is the legacy single transition.
 const settleOn=settle===true&&await measureSchemaPresent(database(env));
 const due=await listReceipts(env,{dueBefore:at,limit,origin});
 const result={marker:gate.state,origin,considered:due.length,applied:[],replayed:[],abandoned:[],needsReview:[],waiting:[],failed:[]};
 if(gate.state!=='open'){result.waiting=due.map(row=>({requestId:row.requestId,reason:'marker_not_open'}));return result;}
 const observed={},missing=new Set();
 for(const row of due){
  const operation=operations?.get?.(row.operation);
  if(!operation){missing.add(row.requestId);result.waiting.push({requestId:row.requestId,reason:'operation_unregistered'});continue;}
  let seen;
  try{seen=(await operation.readback(env,row.target,row))??null;}catch{
   // A readback that cannot run (an unreadable database) waits, but never forever: past the receipt's age bound it is abandoned like any other receipt.
   missing.add(row.requestId);
   if(timeOf(at)-timeOf(row.createdAt)>policy.abandonAfterMs){
    try{await transition(env,gate,row,{kind:'abandoned',errorClass:'readback_expired'},clock());result.abandoned.push({requestId:row.requestId,reason:'readback_expired'});}catch(error){result.failed.push({requestId:row.requestId,outcome:'unsettled',errorClass:errorClassOf(error)});}
   }else result.waiting.push({requestId:row.requestId,reason:'readback_failed'});
   continue;
  }
  const declared=abandonOf(seen);
  if(declared){
   missing.add(row.requestId);
   try{await transition(env,gate,row,{kind:'abandoned',errorClass:declared},clock());result.abandoned.push({requestId:row.requestId,reason:declared});}catch(error){result.failed.push({requestId:row.requestId,outcome:'unsettled',errorClass:errorClassOf(error)});}
   continue;
  }
  observed[row.requestId]=seen;
 }
 const byId=new Map(due.map(row=>[row.requestId,row]));
 const plan=reconcilePlan({receipts:due.filter(row=>!missing.has(row.requestId)),observed,marker:gate,now:at,policy});
 for(const action of plan.actions){
  const row=byId.get(action.requestId);
  const operation=operations.get(row.operation);
  try{
   const outcome=await applyAction(env,gate,row,action,{revalidate:operation.revalidate,observed:observed[row.requestId],clock,policy,settle:settleOn});
   if(outcome.retry){
    const run=ctx=>operation.replay(env,row,ctx);
    const finished=await finishAttempt(env,{gate,row,attempt:row.attempts+1,run,clock,policy,atomic:operation.atomic,currentRevision:outcome.retry.currentRevision});
    if(finished.state==='applied')result.replayed.push(row.requestId);
    else result.failed.push({requestId:row.requestId,outcome:finished.outcome||finished.state,errorClass:finished.errorClass||null});
   }else if(outcome.needsReview)result.needsReview.push(row.requestId);
   else if(outcome.state==='applied')result.applied.push(row.requestId);
   else result.abandoned.push({requestId:row.requestId,reason:outcome.reason});
  }catch(error){result.failed.push({requestId:row.requestId,outcome:'unsettled',errorClass:errorClassOf(error)});}
 }
 result.waiting.push(...plan.waiting);
 result.attention=plan.attention;
 return result;
}

// AIR-930 (Controller decision B1): bounded recovery of ONE orphaned attempt. An owner-run operation passes `noReplay`, so a receipt whose attempt died before its atomic batch (a killed operator) stays `pending` and is met as
// `receipt_prior_attempt`; the owner recovers it explicitly. This is NOT a sweep and NOT a replay: it addresses ONE request id, verifies the receipt is exactly the one the caller expects (operation, origin, target and any
// further pinned field), refuses a keyed receipt (it belongs to the keyed protocol), refuses while the attempt window is still open or the marker is not open at the receipt's generation, and then performs the existing fenced
// exact CAS transition to `abandoned` (`WHERE request_id=? AND state=? AND attempts=?`). A late commit of the dead attempt is impossible afterwards: the writer's own batch asserts that the receipt is still this attempt's pending
// row (`appliedStatements`), so the whole batch rolls back. The row is never deleted and `attempts` is never reset. A lost reply is classified by a re-read: an abandoned receipt of this exact class and attempt is the same
// success, never a second write. -> {state:'abandoned',already?}|{state:'applied'}|{state:'waiting',reason}|{state:'refused',reason}|{state:'absent'}.
export async function abandonOrphanReceipt(env,{requestId,expect,errorClass='operator_orphan_attempt',now=()=>new Date().toISOString(),policy=RETRY_POLICY}={}){
 if(typeof requestId!=='string'||!requestId||!IDENT.test(errorClass)||!expect||typeof expect.operation!=='string'||typeof expect.origin!=='string'||!expect.target||typeof expect.target.kind!=='string'||typeof expect.target.id!=='string')throw failed('film_person_invalid');
 await assertReceiptsAvailable(env);
 const clock=typeof now==='function'?now:()=>now;
 const gate=fenced.bindLetterboxdFence(env,assertWritable(await readWriterGate(env)));
 const row=await readReceipt(env,requestId);
 if(!row)return {state:'absent'};
 const exact=row.operation===expect.operation&&row.origin===expect.origin&&row.target.kind===expect.target.kind&&row.target.id===expect.target.id
  &&(expect.digest===undefined||row.contentDigest===expect.digest)&&(expect.attempts===undefined||row.attempts===expect.attempts)&&(expect.markerGeneration===undefined||row.markerGeneration===expect.markerGeneration);
 if(!exact)return {state:'refused',reason:'receipt_not_exact'};
 if((await operationKeyOfReceipt(env,row.requestId))!==null)return {state:'refused',reason:'keyed_receipt'};
 if(row.state==='applied')return {state:'applied',receipt:row};
 if(row.state==='abandoned')return row.errorClass===errorClass?{state:'abandoned',already:true,receipt:row}:{state:'refused',reason:'abandoned_other_class'};
 if(row.state!=='pending'&&row.state!=='unknown'&&row.state!=='failed')return {state:'refused',reason:'state_not_recoverable'};
 const at=clock();
 if(gate.state!=='open'||gate.generation!==row.markerGeneration)return {state:'refused',reason:'marker_moved'};
 if(timeOf(at)<timeOf(row.nextAttemptAt))return {state:'waiting',reason:'attempt_window_open',nextAttemptAt:row.nextAttemptAt};
 let thrown=null;
 try{await transition(env,gate,row,{kind:'abandoned',errorClass},at);}catch(error){thrown=error;}
 const after=await readReceipt(env,requestId);
 if(after&&after.requestId===row.requestId&&after.attempts===row.attempts&&after.state==='abandoned'&&after.errorClass===errorClass)return {state:'abandoned',receipt:after};
 if(after&&after.state==='applied')return {state:'applied',receipt:after};
 throw thrown||failed('film_person_transition');
}
