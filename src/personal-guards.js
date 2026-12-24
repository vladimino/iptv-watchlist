// AIR-840 (ADR 0246 node I5a). The shared cross-stage guards of the Personal fact batches, ported EXACTLY from the legacy
// Ratings writers: the Diary-identity reservation (`effectGuard`), the admission operation-history and owned-attempt assertions
// (`admissionGuards`), the Letterboxd Sync mode epoch (`ratingsFence.guard` of `fencedEnv`), the legacy executor fence
// (`ratingsFence {key, etag, letterboxdRevision, watchlistGuard}`) and the Sync's producer fence (`producerFence` kind
// `letterboxd`). ADR 0246 decision 6.2(a): every guard shape the legacy builder accepts today is accepted by the new fact batch
// builder, so atomic guards survive a stage flip; each statement below is byte-identical to the one the legacy batch carries
// (pinned against the legacy constants in tests/personal-guards.mjs), only the builder that assembles the batch changes.
//
// The predicates read the REAL schema: the I5b `personal_diary_identity` rows (the reservation; the C-open predicate refuses
// it until the Stage C marker is open at its flip generation), `canonical_write_receipt` + `film_person_cas`,
// `letterboxd_sync_mode` + `letterboxd_sync_fence`, and, for the external executor fence only, the executor document in
// `ratings_document`. The document forms of the reservation and of the candidate fence are retired (AIR-1039).
// Contract: docs/reference/integrations/letterboxd-user-facts.md ("Relational Personal facts"), docs/reference/data/d1-schema.md.

export class PersonalGuardError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalGuardError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalGuardError(code,detail);

// ---- the Diary-identity reservation (`effectGuard`) ----
// The one contract of the check-reservation fence of a Letterboxd identity effect, consumed unchanged by the Ratings, canonical
// and Personal fact writers through `env.effectGuard = {sql, params}` (`LetterboxdFacts.reservationGuard` builds it here).
// It reads I5b `personal_diary_identity.reservation_check_id` and requires Stage C open at its flip generation, so it fails
// closed before the flip and while C is held or moved. It asserts the TOKEN (the reservation still on the entry), not the
// wall clock. The effect guard wrapper over `ratings_domain_cas` trips its CHECK when the predicate is false.
export const RESERVATION_ROWS_SQL="(EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='open' AND generation=flip_generation) AND EXISTS (SELECT 1 FROM personal_diary_identity WHERE reservation_check_id=?))";
export function reservationGuard(checkId){
 if(typeof checkId!=='string'||!/^[\w-]{8,80}$/.test(checkId))return null;
 return {sql:RESERVATION_ROWS_SQL,params:[checkId]};
}
export const RESERVATION_ROWS_WRAPPER='UPDATE ratings_domain_cas SET ok=CASE WHEN '+RESERVATION_ROWS_SQL+' THEN 1 ELSE 0 END WHERE id=1';
export function effectGuardStatement(guard){
 if(!guard||typeof guard!=='object'||!Array.isArray(guard.params)||guard.sql!==RESERVATION_ROWS_SQL||guard.params.length!==1)throw refuse('invalid_guard','effect_guard');
 return [RESERVATION_ROWS_WRAPPER,[...guard.params]];
}

// ---- the admission assertions (`admissionGuards`) ----
// Byte-identical assertion wrapper of `fenced.assertSql` (`src/canonical-mutations.js`) and acceptance of
// `admissionGuardStatements` (`src/ratings-d1.js`): the operation-history fingerprint condition of
// `operationHistoryCondition` (the canonical receipts module) and the owned-attempt condition of `ownedAttemptCondition`
// (`src/receipt-operation-key.js`, database-time form only; the bound-`now` test variant is not accepted here, exactly as the
// legacy carrier refuses it) both ride as this one statement shape.
export const assertSql=condition=>'INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ('+condition+') THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
export const ADMISSION_GUARD=/^INSERT INTO film_person_cas \(id,ok\) VALUES \(1,\(SELECT CASE WHEN EXISTS \(SELECT 1 FROM film_person_cas WHERE id=1\) AND (?:\(\(SELECT COUNT\(\*\) FROM canonical_write_receipt WHERE origin=\? AND operation_key=\?\)=\? AND |\(EXISTS \(SELECT 1 FROM canonical_write_receipt WHERE origin=\? AND operation_key=\? AND request_id=\? AND state='pending' AND attempts=\? AND next_attempt_at>strftime\('%Y-%m-%dT%H:%M:%fZ','now'\)\)\) THEN 1 ELSE 0 END\)\) ON CONFLICT\(id\) DO UPDATE SET ok=excluded\.ok$)/;
export function admissionGuardStatement(condition){
 if(!condition||typeof condition!=='object'||typeof condition.sql!=='string'||!Array.isArray(condition.params))throw refuse('invalid_guard','admission_condition');
 const statement=[assertSql(condition.sql),[...condition.params]];
 if(!ADMISSION_GUARD.test(statement[0])||statement[1].length>100)throw refuse('invalid_guard','admission_condition');
 return statement;
}
export function admissionGuardStatements(list){
 if(list===undefined||list===null)return [];
 if(!Array.isArray(list)||list.length>64)throw refuse('invalid_guard','admission_guards');
 return list.map(entry=>{
  const item=typeof entry==='function'?entry():entry;
  if(Array.isArray(item)){
   if(typeof item[0]!=='string'||!ADMISSION_GUARD.test(item[0])||!Array.isArray(item[1])||item[1].length>100)throw refuse('invalid_guard','admission_guard');
   return [item[0],[...item[1]]];
  }
  return admissionGuardStatement(item);
 });
}

// ---- the Letterboxd Sync mode epoch (`ratingsFence.guard`, `fencedEnv`) ----
// Byte-identical to `FENCE_GUARD_SQL` / `SCAN_GUARD_SQL` (`src/letterboxd-sync.js`). The legacy carrier accepts any
// caller-supplied guard statement; the only producers are `fencedEnv` and the Sync ratings adapter, both of which build
// exactly the epoch form, so the new builder accepts only these two texts (an arbitrary SQL carrier is refused, not ported).
export const EPOCH_GUARD_SQL="INSERT INTO letterboxd_sync_fence (id, ok) SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM letterboxd_sync_mode WHERE id = 1 AND mode = 'cloudflare' AND epoch = ?) THEN 1 ELSE 0 END WHERE true ON CONFLICT (id) DO UPDATE SET ok = excluded.ok";
export const SCAN_GUARD_SQL="INSERT INTO letterboxd_sync_fence (id, ok) SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM letterboxd_sync_mode WHERE id = 1 AND mode = 'cloudflare' AND epoch = ? AND (drain IS NULL OR (drain <> 'scan_stopped' AND drain NOT LIKE 'scan_stopped+%'))) THEN 1 ELSE 0 END WHERE true ON CONFLICT (id) DO UPDATE SET ok = excluded.ok";
const checkEpoch=epoch=>{if(!Number.isInteger(epoch)||epoch<0)throw refuse('invalid_guard','epoch');return epoch;};
export function syncEpochStatement(epoch){return [EPOCH_GUARD_SQL,[checkEpoch(epoch)]];}
export function scanEpochStatement(epoch){return [SCAN_GUARD_SQL,[checkEpoch(epoch)]];}

// ---- the legacy executor fence (`ratingsFence {key, etag, ...}`) ----
// Byte-identical port of the second branch of `epochFenceBase` (`src/ratings-d1.js`): the executor mode document is unchanged
// since the step was admitted (`etag: null` asserts it does not exist yet), optionally with the Letterboxd mode revision the
// admission saw and the Watchlist-open clause.
export const EXECUTOR_ETAG_SQL="UPDATE ratings_domain_cas SET ok=CASE WHEN (SELECT COUNT(*) FROM ratings_document WHERE key=? AND part=0 AND (? IS NULL OR etag=?))=? THEN 1 ELSE 0 END WHERE id=1";
export const EXECUTOR_REVISION_SQL="UPDATE ratings_domain_cas SET ok=CASE WHEN COALESCE((SELECT revision FROM letterboxd_sync_mode WHERE id=1),0)=? AND (NOT EXISTS (SELECT 1 FROM letterboxd_sync_mode WHERE id=1) OR (SELECT mode FROM letterboxd_sync_mode WHERE id=1)='external') THEN 1 ELSE 0 END WHERE id=1";
export const EXECUTOR_REVISION_WATCHLIST_SQL="UPDATE ratings_domain_cas SET ok=CASE WHEN COALESCE((SELECT revision FROM letterboxd_sync_mode WHERE id=1),0)=? AND (NOT EXISTS (SELECT 1 FROM letterboxd_sync_mode WHERE id=1) OR (SELECT mode FROM letterboxd_sync_mode WHERE id=1)='external') AND (COALESCE((SELECT epoch FROM letterboxd_sync_mode WHERE id=1),0)=0 OR (SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='epg' AND writes='open')=1) THEN 1 ELSE 0 END WHERE id=1";
export function executorFenceStatements(fence){
 if(!fence||typeof fence!=='object'||typeof fence.key!=='string'||!fence.key||!(fence.etag===null||(typeof fence.etag==='string'&&fence.etag)))throw refuse('invalid_guard','executor_fence');
 const statements=[[EXECUTOR_ETAG_SQL,[fence.key,fence.etag,fence.etag,fence.etag===null?0:1]]];
 if(fence.letterboxdRevision!==undefined){
  if(!Number.isInteger(fence.letterboxdRevision))throw refuse('invalid_guard','executor_revision');
  statements.push([fence.watchlistGuard===true?EXECUTOR_REVISION_WATCHLIST_SQL:EXECUTOR_REVISION_SQL,[fence.letterboxdRevision]]);
 }
 return statements;
}
// The whole `ratingsFence` carrier, in the legacy builder's shapes and order (the sync-epoch guard OR the executor etag forms).
export function ratingsFenceStatements(fence){
 if(fence===undefined||fence===null)return [];
 if(typeof fence!=='object')throw refuse('invalid_guard','ratings_fence');
 if(fence.guard!==undefined){
  const guard=fence.guard;
  if(!Array.isArray(guard)||(guard[0]!==EPOCH_GUARD_SQL&&guard[0]!==SCAN_GUARD_SQL)||!Array.isArray(guard[1])||guard[1].length!==1||!Number.isInteger(guard[1][0])||guard[1][0]<0)throw refuse('invalid_guard','epoch_guard');
  return [[guard[0],[guard[1][0]]]];
 }
 return executorFenceStatements(fence);
}

// ---- the Sync producer fence (`producerFence` kind `letterboxd`) ----
// Byte-identical to `fenceStatements` for kind `letterboxd` (`src/canonical-producer-fence.js`): every canonical commit of a
// Letterboxd step asserts the mode is still `cloudflare` at this epoch. The Personal fact effects of a Sync step carry this
// fence beside the epoch guard of `fencedEnv`. The `chain`, `retry` and `dictionary` kinds fence the EPG producer's own
// batches, never a Personal fact batch, and are refused here rather than ported.
export const PRODUCER_LETTERBOXD_SQL=assertSql("EXISTS (SELECT 1 FROM letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=?)");
export function producerFenceStatements(fence){
 if(fence===undefined||fence===null)return [];
 if(typeof fence!=='object'||fence.kind!=='letterboxd')throw refuse('invalid_guard','producer_fence_kind');
 return [[PRODUCER_LETTERBOXD_SQL,[checkEpoch(fence.epoch)]]];
}

// ---- the carrier translation ----
// The concrete interface of ADR 0246 decision 6.2(a): an env carrying the legacy carriers (`ratingsFence`, `effectGuard`,
// `admissionGuards`, `producerFence`) yields the exact statements its legacy batch would carry, in the legacy epoch-fence order
// with the producer fence last. Internal code only, never request input.
export function guardsFromEnv(env){
 if(!env||typeof env!=='object')throw refuse('invalid_guard','env');
 return [
  ...ratingsFenceStatements(env.ratingsFence),
  ...(env.effectGuard===undefined||env.effectGuard===null?[]:[effectGuardStatement(env.effectGuard)]),
  ...admissionGuardStatements(env.admissionGuards),
  ...producerFenceStatements(env.producerFence),
 ];
}

// ---- the lid-only settlement (ADR 0217 decisions 5b and 5c) ----
// Byte-identical to `lidOnlySettlementGuard` and `lidOnlyRowFence` (`src/letterboxd-admission-d1.js`), pinned in
// tests/personal-guards.mjs: the complete ownership of the lid by its Film (alone, with the attempt's own proof and applied
// receipt, or with the request id as well) and the exact revision of the candidate row the attempt read. Only these texts
// with their own parameter count are accepted.
const LID_OWNED="(SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd' AND value=?)=1"
 +" AND EXISTS (SELECT 1 FROM film_external_id WHERE scheme='letterboxd' AND value=? AND film_id=? AND trusted=1 AND conflicting=0)"
 +' AND EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=? AND film_id=?)'
 +' AND EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)';
const LID_REPLAY=LID_OWNED+' AND EXISTS (SELECT 1 FROM film_lid_admission WHERE lid=? AND proof_digest=?)'
 +" AND EXISTS (SELECT 1 FROM canonical_write_receipt WHERE operation_key=? AND state='applied' AND content_digest=?";
const LID_SETTLEMENT_SQL=new Map([[assertSql(LID_OWNED),7],[assertSql(LID_REPLAY+')'),11],[assertSql(LID_REPLAY+' AND request_id=?)'),12]]);
// The candidate fence (AIR-1007): the candidate row at the revision the attempt read, with Stage C open at its flip generation.
const CANDIDATE_ROW_SQL=assertSql("EXISTS (SELECT 1 FROM personal_rated_candidate WHERE archive_sha256=? AND code=? AND rev=?) AND EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='open' AND generation=flip_generation)");
function lidOnlyGuardAccepted(sql,params){
 if(sql===CANDIDATE_ROW_SQL)return params.length===3;
 return LID_SETTLEMENT_SQL.get(sql)===params.length;
}

// ---- the builder's own stage and ownership assertions, when a caller passes them as extra guards ----
// Exact texts with their parameter counts: any other condition over `personal_guard` is refused (ADR 0246 decision 6.2).
export const STAGE_OPEN_SQL="EXISTS (SELECT 1 FROM personal_stage WHERE stage=? AND state='open' AND generation=flip_generation AND generation=?)";
export const STAGE_OPEN_GUARD_SQL='UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' THEN 1 ELSE 0 END WHERE id=1';
export const LID_OWNER_GUARD_SQL="UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_external_id WHERE scheme='letterboxd' AND value=? AND film_id=? AND trusted=1 AND conflicting=0) THEN 1 ELSE 0 END WHERE id=1";
export const ALIAS_OWNER_GUARD_SQL='UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0) THEN 1 ELSE 0 END WHERE id=1';
const PERSONAL_GUARDS=new Map([[STAGE_OPEN_GUARD_SQL,2],[LID_OWNER_GUARD_SQL,2],[ALIAS_OWNER_GUARD_SQL,3]]);

// ---- the slice fence of the legacy writers (ADR 0246 decision 6.2(b)) ----
// One statement per Personal slice, shipped before the flip and carried by the LEGACY writers (in `src/ratings-d1.js`; this
// builder is the same predicate for the new builder's fixtures and for any writer that builds its own batch): it passes only
// while no flip is recorded for the slice, and refuses the whole batch in every later marker state — held, closed or reopened
// at another generation — so a stale legacy writer can never reopen against retired keys after its slice has flipped
// (roll-forward only; the recorded `flip_generation` is the durable never-again mark). It names only its own stage: flipping
// A never refuses a B or C writer. The new fact writer needs no slice fence for its own stage: its stage guard already
// requires the slice open at its flip generation, the exact complement.
export const SLICES=Object.freeze(['A','B','C']);
const SLICE_TARGETS=new Set(['ratings_domain_cas','personal_guard']);
export function sliceFenceStatement(stage,target='ratings_domain_cas'){
 if(!SLICES.includes(stage))throw refuse('invalid_guard','slice');
 if(!SLICE_TARGETS.has(target))throw refuse('invalid_guard','slice_target');
 return ['UPDATE '+target+' SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage=? AND flip_generation IS NOT NULL) THEN 1 ELSE 0 END WHERE id=1',[stage]];
}

// ADR 0246 decision 6.2(a,d): the executor etag/revision fence predicates over the executor document, a Stage C document that
// stops being authoritative when C flips even though it is retained until retirement. A new-writer batch carrying it therefore
// also asserts the C slice condition (no flip recorded for C), so it fails closed atomically after the flip instead of
// authorizing a fact from a non-authoritative document. Guards over active independent tables (admission receipts, the Sync
// mode, the Stage C rows) are unaffected.
const DOCUMENT_GUARD_SQL=new Set([EXECUTOR_ETAG_SQL,EXECUTOR_REVISION_SQL,EXECUTOR_REVISION_WATCHLIST_SQL]);
export function documentGuardsCondition(guards){
 const list=guards??[];
 if(!Array.isArray(list)||!list.some(item=>Array.isArray(item)&&DOCUMENT_GUARD_SQL.has(item[0])))return [];
 return [sliceFenceStatement('C','personal_guard')];
}

// ---- acceptance of built guard statements by the new fact builder ----
// The exact shapes only, each pinned to its text above: the three `personal_guard` assertions of the builder's callers, the
// reservation and executor wrappers over `ratings_domain_cas`, the admission and lid-only settlement assertions over `film_person_cas`, the
// Sync epoch fence and the letterboxd producer fence. Anything else is refused before any statement runs.
const EXACT_SQL=new Set([EXECUTOR_ETAG_SQL,EXECUTOR_REVISION_SQL,EXECUTOR_REVISION_WATCHLIST_SQL,EPOCH_GUARD_SQL,SCAN_GUARD_SQL,PRODUCER_LETTERBOXD_SQL]);
export function validateGuardStatements(list){
 if(list===undefined||list===null)return [];
 if(!Array.isArray(list)||list.length>64)throw refuse('invalid_guard','guards');
 return list.map(item=>{
  if(!Array.isArray(item)||typeof item[0]!=='string'||!Array.isArray(item[1])||item[1].length>100)throw refuse('invalid_guard','guard');
  const [sql,params]=item;
  const ok=sql===RESERVATION_ROWS_WRAPPER?params.length===1:EXACT_SQL.has(sql)||ADMISSION_GUARD.test(sql)||PERSONAL_GUARDS.get(sql)===params.length||lidOnlyGuardAccepted(sql,params);
  if(!ok)throw refuse('invalid_guard','guard_shape');
  return [sql,[...params]];
 });
}
