// AIR-882 (ADR 0245 node P2, Accepted). The DORMANT relational Predictions repository over the inert schema of migration 0064 (AIR-832, applied inertly by AIR-873).
// Nothing in the Worker, the runner, a route, a script or the planner imports this file: tests/film-prediction-repository.mjs proves that by import closure and by name. The legacy
// authority (prediction_pointer, prediction_fingerprint, prediction_lineage, prediction_queue, prediction_profile and the R2 bodies) keeps serving unchanged.
//
// What it is: reads by canonical `film.id` and guarded atomic D1 batches over the relational tables. What it is not: a second authority, an alias-key owner, a queue, a comparator
// (P4), a selection planner (P5), a read facade (P17), an importer (P8/P10) or a lifecycle for merge and split. It never creates a Film and never accepts a key that is not a film.id.
//
// Contract (the section numbers are those of ADR 0245):
//  * Reads (3): a list of N Films is a keyed read of N pointers through `json_each`, never a collection read. Outcomes are typed per Film: `present`, `conflict`, `absent`, `redirected`
//    (the id is a retired source of film_redirect), `unknown_film` (no film row) and `unknown` (the owning read failed). A failed read is never `absent`.
//  * Writes (3, 8, 10): one guarded D1 batch per committed Film. The batch starts with the FENCE the repository itself builds from a structured input with the existing shared builders
//    (`writerGuardStatement` of the migration control, `leaseGuardStatement` of the runner lease/epoch/gate, optionally `markerGuard` of the auxiliary authority generation); an arbitrary
//    statement list is never accepted as a fence. The migration-control guard is required by every write, the lease by every run-bound write (a version, a generation, retry state). Then come the OWNER
//    guard (the Film exists and is not the source of a redirect) and the POINTER guard (the pointer is still exactly what the writer read, including a conflict pointer's reason and its independent
//    current generation). Any failed condition rolls the whole batch back, so a refusal leaves no row behind. The refusal is classified afterwards by a read.
//  * Immutability (2): content, generation, version, assessment, basis, lineage, reconciliation and profile rows are inserted once. A row that already exists is an EXACT replay (reused) or a
//    COLLISION (refused, `idempotency_collision`); the repository never updates one. The only attribute mutation is the one-way `invalidated_at` of a generation occurrence.
//  * Pointer (2): the current version and, independently, the current usable fingerprint generation. A new generation of identical content moves only the second reference; the version keeps
//    its exact immutable binding. A version that stops being current is appended to lineage in the same batch, after the pointer moved (the schema refuses a lineage row for the current version).
//  * Redirect, merge and split (9, 16): ownership moves by film_redirect. No version, generation or basis row is rewritten; a writer holding a stale owner is refused by the owner guard of its
//    own batch. The lifecycle itself is not implemented here.
//  * Staged-row deletion (3): the structured `stage` input (Film, item digest, holding run, auxiliary authority generation) is turned into the existing digest-fenced stage-drop contract
//    (`stageSettleStatements` with `expectDelete`) in the SAME batch: the delete must remove exactly that row (`changes()=1`), so a wrong, changed or missing stage refuses the whole composed
//    mutation and a commit removes exactly its row.
//  * Identity (2): the fingerprint hash, the content digest and the version id are verified against the canonical body with the existing canonical JSON contract; they are never accepted as claims.
//  * Historical import (AIR-922, ADR 0245 node P8 gap G1): `planHistoricalImport` / `importHistorical` are the LEASE-FREE writer of the P4 decision for one Film. No runner lease, no fabricated `generated_with`
//    basis or run identity, no model call, no timestamp winner. The structured fence is the migration-control guard only (the activation bit it observed is pinned and a lease is refused); the owner and pointer guards
//    are the same as every write. Generations are imported as `legacy_import` occurrences with the provenance they prove, versions with their exact binding, non-chosen versions as typed lineage, every P4 record as a
//    reconciliation row whose relational target exists in the same batch, retry or hold state as the ADR 0152 row. The plan is a list of statements that composes with the P8 apply and acknowledgement in one batch.
//  * Bounds: a statement carries at most 100 bound parameters and 100 KB (the D1 constraints the existing writers already honour); a payload that does not fit is a typed refusal
//    `payload_too_large`, never a truncation. There is no row cap, no stop ceiling and no statement count ceiling invented here.
import {notRemoved,removalAware} from './film-removal-sql.js';
import {sha256Hex} from './sha256-sync.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {leaseGuardStatement} from './prediction-d1.js';
import {writerGuardStatement} from './prediction-migration-control.js';
import {markerGuard,stageSettleStatements} from './prediction-aux-d1.js';
import {BASIS_COLUMNS,BASIS_VERSION} from './prediction-model-input.js';
import {verifyOperation,ACK_BATCH_STATEMENTS} from './prediction-shadow-backfill.js';
import * as Rec from './film-prediction-reconciler.js';
import {chunkText,PROFILE_CHUNK_BYTES,lineageWithoutPublication} from './prediction-profile-store.js';

export const BIND_LIMIT=100;                    // equals PREDICTION_BIND_LIMIT of the legacy writer (asserted by the test)
export const STATEMENT_BYTES=100*1024;          // equals PREDICTION_STATEMENT_BYTES
// The addressed allowance of ONE stored body (a version payload, the current content body) in `readState`: the per-statement bound every existing writer honours (a body above it could not have been written by them), not a new product cap.
// A larger stored body (a historical or imported row) is answered with a typed resource refusal and is never truncated.
export const STATE_PAYLOAD_BYTES=STATEMENT_BYTES;
export const HISTORY_WINDOW=80;                 // the existing retention window of the history a reader returns (PREDICTION_HISTORY_LIMIT); evidence rows beyond it are never deleted
export const READ_CHUNK=200;                    // Films per addressed read statement: an engineering batch size, never a limit
export {PROFILE_CHUNK_BYTES,chunkText};        // the chunk size the P1 measurement fixed (at most 6 rows for the 60,000 character validator cap)
export const RECONCILIATION_PAGE=100;

const encoder=new TextEncoder();
const HEX64=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONFIDENCE=['low','medium','high'];
const PRODUCED=['generated','partial'];
const LINEAGE_REASONS=['superseded','reconciled_equivalent','reconciled_dominated','stale_vs_compatible','conflict_evidence','unproven'];
const CAS_PREFIX='UPDATE prediction_domain_cas SET ok=';
const text=value=>typeof value==='string'&&value.length>0;
const integer=(value,min=0)=>Number.isInteger(value)&&value>=min;
const iso=value=>typeof value==='string'&&ISO.test(value);
const iso24=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value);

export class FilmPredictionError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='FilmPredictionError';this.code=code;}}
const refuse=(refusal,detail)=>({ok:false,refusal,detail:detail??null});

// ---- the addressed read statements (exported: the query-plan tests explain exactly these) -------------------------------------------------------------------------------------------
// The octets one projected row costs, computed inside the statement: the UTF-8 octets of every text column plus 8 per numeric column (an absent text column costs 0). Every history statement
// below is bounded in the SAME statement: the rows are numbered by a running total of those octets and only the rows whose running total fits the allowance (the last parameter) are returned,
// so a row beyond the allowance is never materialized. `total_rows` is the number of rows the statement matched before the allowance, so a cut is told apart from a smaller result.
const octetsSql=(texts,numbers)=>'('+texts.map(c=>`COALESCE(LENGTH(CAST(${c} AS BLOB)),0)`).concat(numbers.length?[String(8*numbers.length)]:[]).join('+')+')';
const guardedRows=(order,inner,texts,numbers)=>`SELECT g.* FROM (SELECT s.*,SUM(s.rb) OVER (ORDER BY ${order} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS run,COUNT(*) OVER () AS total_rows FROM (SELECT r.*,${octetsSql(texts,numbers)} AS rb FROM (${inner}) r) s) g WHERE g.run<=? ORDER BY g.run`;
const LINEAGE_WINDOW_SQL='SELECT l.film_id,l.version_id,l.replaced_at,l.reason,l.detail_json FROM film_prediction_lineage l WHERE l.film_id=? AND l.version_id IS NOT (SELECT p.version_id FROM film_prediction_pointer p WHERE p.film_id=l.film_id) ORDER BY l.replaced_at DESC,l.version_id DESC LIMIT ?';
// AIR-919 (P17c): the field-narrow read of the view consumers. By `film.id`, never a scan. The prediction is the verified payload of the pointed version (no assessment, basis or lineage). The fingerprint is
// ONLY the generation the pointer designates as current (ADR 0245 decision 2: the pointer designates the current usable generation, historical occurrences are evidence): no inference by timestamp, no
// ordering of occurrences. A Film with no pointer, or a pointer whose current designation is NULL, has no designated current generation; whether occurrences exist at all is one indexed EXISTS probe, so a
// proven absence is told apart from an undesignated (unproved) current. Every text column is bounded in the statement: a payload or features body over its allowance is not materialized (its octet count is).
export const VIEW_PAYLOAD_MAX_BYTES=65536;
export const VIEW_FEATURES_MAX_BYTES=48000;
export const VIEW_STATEMENTS=Object.freeze({
 prediction:'SELECT p.film_id,p.state,p.reason,p.version_id,v.predicted_rating,v.probability_4plus,v.confidence,v.profile_version,v.profile_hash,v.prediction_prompt_version,v.run_id,v.generated_at,v.bound_fingerprint_generation_id,v.bound_fingerprint_hash,v.bound_fingerprint_schema_version,(SELECT g.origin FROM film_prediction_fingerprint_generation g WHERE g.film_id=p.film_id AND g.generation_event_id=v.bound_fingerprint_generation_id) AS bound_origin,LENGTH(CAST(v.payload_json AS BLOB)) AS payload_bytes,CASE WHEN LENGTH(CAST(v.payload_json AS BLOB))<=? THEN v.payload_json END AS payload_json,v.payload_sha256 FROM film_prediction_pointer p LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.film_id IN (SELECT value FROM json_each(?))',
 fingerprint:'SELECT w.value AS film_id,p.film_id AS pointer_film,p.current_fingerprint_generation_id AS current_event_id,g.generation_event_id,g.fingerprint_hash,g.schema_version,g.prompt_version,g.invalidated_at,LENGTH(CAST(f.features_json AS BLOB)) AS features_bytes,CASE WHEN LENGTH(CAST(f.features_json AS BLOB))<=? THEN f.features_json END AS features_json,f.content_sha256,EXISTS(SELECT 1 FROM film_prediction_fingerprint_generation h WHERE h.film_id=w.value) AS has_generations FROM json_each(?) w LEFT JOIN film_prediction_pointer p ON p.film_id=w.value LEFT JOIN film_prediction_fingerprint_generation g ON g.film_id=w.value AND g.generation_event_id=p.current_fingerprint_generation_id LEFT JOIN film_prediction_fingerprint f ON f.film_id=g.film_id AND f.fingerprint_hash=g.fingerprint_hash',
});
// AIR-919 (P17c part 2): the exact sets of the prediction population, by indexed aggregates over the owning tables (never a key set): `pointers` = Films that have a pointer row, `conflicts` = pointers in state conflict, `designated` = present pointers that
// designate a current fingerprint generation, `generationFilms` = Films with at least one generation occurrence. None of them is "all canonical Films": a Film with no prediction domain row is in no set, and no consumer may present one of them as the Film population.
export const POPULATION_STATEMENT='SELECT (SELECT COUNT(*) FROM film_prediction_pointer WHERE '+notRemoved('film_prediction_pointer.film_id')+') AS pointers,(SELECT COUNT(*) FROM film_prediction_pointer WHERE state=\'conflict\' AND '+notRemoved('film_prediction_pointer.film_id')+') AS conflicts,(SELECT COUNT(*) FROM film_prediction_pointer WHERE state=\'present\' AND current_fingerprint_generation_id IS NOT NULL AND '+notRemoved('film_prediction_pointer.film_id')+') AS designated,(SELECT COUNT(DISTINCT film_id) FROM film_prediction_fingerprint_generation WHERE '+notRemoved('film_prediction_fingerprint_generation.film_id')+') AS generation_films';
// AIR-919 (P17c part 2): the canonical keyset page of the `/api/enrichment/view` traversal. The ids of the page come from the pointer (the owning table, primary-key order), their typed facts from `readViewFacts` (the one field-narrow view read),
// and the PUBLIC projection keys of each Film from its own trusted, non-conflicting external ids (a Letterboxd id is the lid key, a TMDB id is `tmdb_<n>`): only proven links, no alias guessing, no holder authority. An id that is not trusted or is conflicting is not a key.
export const VIEW_PAGE_IDS_STATEMENT='SELECT film_id FROM film_prediction_pointer WHERE film_id>? AND '+notRemoved('film_prediction_pointer.film_id')+' ORDER BY film_id LIMIT ?';
// AIR-1195 / ADR 0311: the Film rows of a PRESENTATION read (view and state), with `live` 0 for a removed Film. Writers keep `READ_STATEMENTS.films`: removed is never absent to them.
const PRESENTED_FILMS_SQL='SELECT id,'+notRemoved('film.id')+' AS live FROM film WHERE id IN (SELECT value FROM json_each(?))';
export const VIEW_PAGE_KEYS_STATEMENT='SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND scheme IN (\'tmdb\',\'letterboxd\') AND trusted=1 AND conflicting=0';
const LINEAGE_ORDER='s.replaced_at DESC,s.version_id DESC';
const GENERATION_ORDER='s.generation_event_id';
export const READ_STATEMENTS=Object.freeze({
 films:'SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))',
 redirects:'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))',
 pointers:'SELECT p.film_id,p.state,p.version_id,p.current_fingerprint_generation_id,p.reason,p.updated_at,v.predicted_rating,v.probability_4plus,v.confidence,v.profile_version,v.profile_hash,v.prediction_prompt_version,v.run_id,v.generated_at AS version_generated_at,v.bound_fingerprint_generation_id,v.bound_fingerprint_hash,v.bound_fingerprint_schema_version,v.payload_sha256,v.created_at AS version_created_at FROM film_prediction_pointer p LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.film_id IN (SELECT value FROM json_each(?))',
 version:'SELECT * FROM film_prediction_version WHERE film_id=? AND version_id=?',
 generation:'SELECT * FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id=?',
 generationReplay:'SELECT * FROM film_prediction_fingerprint_generation WHERE film_id=? AND run_id=? AND input_digest=? AND discriminator=?',
 generationsByContent:'SELECT * FROM film_prediction_fingerprint_generation WHERE film_id=? AND fingerprint_hash=? ORDER BY generated_at,generation_event_id',
 content:'SELECT * FROM film_prediction_fingerprint WHERE film_id=? AND fingerprint_hash=?',
 assessment:'SELECT * FROM film_prediction_assessment WHERE film_id=? AND version_id=?',
 basisOfVersion:'SELECT * FROM film_prediction_basis WHERE film_id=? AND version_id=?',
 basisOfGeneration:'SELECT * FROM film_prediction_basis WHERE film_id=? AND generation_event_id=?',
 lineage:'SELECT l.version_id,l.replaced_at,l.reason,l.detail_json FROM film_prediction_lineage l WHERE l.film_id=? AND l.version_id IS NOT (SELECT p.version_id FROM film_prediction_pointer p WHERE p.film_id=l.film_id) ORDER BY l.replaced_at DESC,l.version_id DESC LIMIT ?',
 lineageCount:'SELECT COUNT(*) AS n FROM film_prediction_lineage l WHERE l.film_id=? AND l.version_id IS NOT (SELECT p.version_id FROM film_prediction_pointer p WHERE p.film_id=l.film_id)',
 // The history-only count: examined entries are bounded by the window + 1 ("more evidence than the window"), never the whole lineage.
 lineageCountBounded:'SELECT l.version_id FROM film_prediction_lineage l WHERE l.film_id=? AND l.version_id IS NOT (SELECT p.version_id FROM film_prediction_pointer p WHERE p.film_id=l.film_id) LIMIT ?',
 // Generation FACTS of the occurrences a history names (the exact bound one of each version and the independent current one): provenance columns, `produced_fields_json` only up to a bound, never the legacy record or the evidence bodies.
 generationFacts:guardedRows(GENERATION_ORDER,`SELECT generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,run_id,produced,LENGTH(CAST(produced_fields_json AS BLOB)) AS produced_fields_bytes,CASE WHEN LENGTH(CAST(produced_fields_json AS BLOB))<=? THEN produced_fields_json END AS produced_fields_json,generated_at,invalidated_at FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id IN (SELECT value FROM json_each(?))`,['r.generation_event_id','r.fingerprint_hash','r.prompt_version_source','r.origin','r.run_id','r.produced','r.produced_fields_json','r.generated_at','r.invalidated_at'],['r.schema_version','r.prompt_version','r.produced_fields_bytes']),
 // The recheck of those occurrences: identity and the one mutable attribute (the one-way invalidation).
 // How many of the named occurrences exist (at most the named ids): tells a cut by the allowance from a smaller answer when the allowance leaves no row at all.
 generationCount:'SELECT COUNT(*) AS n FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id IN (SELECT value FROM json_each(?))',
 generationTokens:guardedRows(GENERATION_ORDER,`SELECT generation_event_id,fingerprint_hash,invalidated_at FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id IN (SELECT value FROM json_each(?))`,['r.generation_event_id','r.fingerprint_hash','r.invalidated_at'],[]),
 // The history read of the window (P17a): the version FACTS of each replaced version, never the payload body, and `detail_json` only up to a byte bound (its length is always reported).
 lineageFacts:guardedRows(LINEAGE_ORDER,`SELECT t.version_id,t.replaced_at,t.reason,LENGTH(CAST(t.detail_json AS BLOB)) AS detail_bytes,CASE WHEN LENGTH(CAST(t.detail_json AS BLOB))<=? THEN t.detail_json END AS detail_json,v.predicted_rating,v.probability_4plus,v.confidence,v.profile_version,v.profile_hash,v.prediction_prompt_version,v.run_id,v.generated_at,v.bound_fingerprint_generation_id,v.bound_fingerprint_hash,v.bound_fingerprint_schema_version,v.payload_sha256,json_extract(v.payload_json,'$.matchSignals') AS match_signals_json,json_extract(v.payload_json,'$.mainRisk') AS main_risk,json_extract(v.payload_json,'$.moodLabels') AS mood_labels_json FROM (${LINEAGE_WINDOW_SQL}) t JOIN film_prediction_version v ON v.film_id=t.film_id AND v.version_id=t.version_id`,['r.version_id','r.replaced_at','r.reason','r.detail_json','r.confidence','r.profile_hash','r.run_id','r.generated_at','r.bound_fingerprint_generation_id','r.bound_fingerprint_hash','r.payload_sha256','r.match_signals_json','r.main_risk','r.mood_labels_json'],['r.detail_bytes','r.predicted_rating','r.probability_4plus','r.profile_version','r.prediction_prompt_version','r.bound_fingerprint_schema_version']),
 // The model's narrative fields of the CURRENT version, for the same history read (the window above holds replaced versions only). Bounded by the payload's own validation.
 currentNarrative:"SELECT json_extract(v.payload_json,'$.matchSignals') AS match_signals_json,json_extract(v.payload_json,'$.mainRisk') AS main_risk,json_extract(v.payload_json,'$.moodLabels') AS mood_labels_json FROM film_prediction_pointer p JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.film_id=?",
 // The recheck of that window: only what identifies and fences it.
 lineageTokens:guardedRows(LINEAGE_ORDER,`SELECT t.version_id,t.replaced_at,t.reason,LENGTH(CAST(t.detail_json AS BLOB)) AS detail_bytes,v.payload_sha256,v.bound_fingerprint_generation_id FROM (${LINEAGE_WINDOW_SQL}) t JOIN film_prediction_version v ON v.film_id=t.film_id AND v.version_id=t.version_id`,['r.version_id','r.replaced_at','r.reason','r.payload_sha256','r.bound_fingerprint_generation_id'],['r.detail_bytes']),
 // P17b (AIR-918): the narrow addressed projections of `readState`, keyed through the pointer in the SAME D1 batch as the pointer reads (one coherent observation, no second round trip that a concurrent commit could split).
 // The version: its payload and the digests that verify it, never the assessment or the basis. The generations: the current usable one and the one the version is bound to (one row when they are the same occurrence),
 // their identity and provenance columns; the content body (`features_json`) only for the CURRENT generation, the bound one is identified by its hash and schema and needs no body.
 // The payload is bounded IN the statement: its UTF-8 octets are always reported (`payload_bytes`) and the body is materialized only up to the addressed allowance (STATE_PAYLOAD_BYTES, the existing per-statement write bound), so an oversized historical row is a typed resource answer and is never read into the Worker.
 stateVersion:'SELECT v.version_id,LENGTH(CAST(v.payload_json AS BLOB)) AS payload_bytes,CASE WHEN LENGTH(CAST(v.payload_json AS BLOB))<=? THEN v.payload_json END AS payload_json,v.payload_sha256 FROM film_prediction_pointer p JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.film_id=?',
 stateGenerations:'SELECT g.generation_event_id,g.fingerprint_hash,g.schema_version,g.prompt_version,g.origin,g.produced,g.generated_at,g.invalidated_at,(g.generation_event_id=p.current_fingerprint_generation_id) AS is_current,(g.generation_event_id=v.bound_fingerprint_generation_id) AS is_bound,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id THEN LENGTH(CAST(c.features_json AS BLOB)) END AS features_bytes,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id AND LENGTH(CAST(c.features_json AS BLOB))<=? THEN c.features_json END AS features_json,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id THEN c.content_sha256 END AS content_sha256,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id THEN c.fingerprint_hash END AS content_hash,g.prompt_version_source,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id THEN LENGTH(CAST(g.evidence_json AS BLOB)) END AS evidence_json_bytes,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id AND LENGTH(CAST(g.evidence_json AS BLOB))<=? THEN g.evidence_json END AS evidence_json,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id THEN LENGTH(CAST(g.produced_fields_json AS BLOB)) END AS produced_fields_json_bytes,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id AND LENGTH(CAST(g.produced_fields_json AS BLOB))<=? THEN g.produced_fields_json END AS produced_fields_json,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id THEN LENGTH(CAST(g.legacy_record_json AS BLOB)) END AS legacy_record_json_bytes,CASE WHEN g.generation_event_id=p.current_fingerprint_generation_id AND LENGTH(CAST(g.legacy_record_json AS BLOB))<=? THEN g.legacy_record_json END AS legacy_record_json FROM film_prediction_pointer p LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id JOIN film_prediction_fingerprint_generation g ON g.film_id=p.film_id AND (g.generation_event_id=p.current_fingerprint_generation_id OR g.generation_event_id=v.bound_fingerprint_generation_id) LEFT JOIN film_prediction_fingerprint c ON c.film_id=g.film_id AND c.fingerprint_hash=g.fingerprint_hash WHERE p.film_id=?',
 retry:'SELECT * FROM film_prediction_retry WHERE film_id IN (SELECT value FROM json_each(?))',
 reconciliation:'SELECT * FROM film_prediction_reconciliation WHERE film_id=? AND (historical_key>? OR (historical_key=? AND version_ref>?)) ORDER BY historical_key,version_ref LIMIT ?',
 reconciliationExact:'SELECT * FROM film_prediction_reconciliation WHERE film_id=? AND historical_key=? AND version_ref=?',
 // the historical import (AIR-922): every read is keyed by the Film primary-key prefix or by `json_each` over primary keys, never a scan
 // the import reads HEADERS: the stored payload (up to a full statement) is compared through its stored SHA-256 (the immutable `payload_sha256` column), the fingerprint content through `content_sha256`, so the returned bytes do not grow with the payloads
 versionsByIds:'SELECT film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_sha256,created_at FROM film_prediction_version WHERE film_id=? AND version_id IN (SELECT value FROM json_each(?))',
 assessmentsByIds:'SELECT * FROM film_prediction_assessment WHERE film_id=? AND version_id IN (SELECT value FROM json_each(?))',
 generationsByIds:'SELECT * FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id IN (SELECT value FROM json_each(?))',
 contentsByHashes:'SELECT film_id,fingerprint_hash,content_sha256 FROM film_prediction_fingerprint WHERE film_id=? AND fingerprint_hash IN (SELECT value FROM json_each(?))',
 lineageByIds:'SELECT * FROM film_prediction_lineage WHERE film_id=? AND version_id IN (SELECT value FROM json_each(?))',
 // G4-A (ADR 0245 Amendment 1): the recovery family is the EXISTING 0024 family, read in place and keyed by the canonical Film. One bounded read per mapped record, never a scan of the family.
 recoveryRevision:'SELECT revision FROM prediction_recovery_revision WHERE id=1',
 recoveryIntentOf:'SELECT * FROM prediction_recovery_intent WHERE cohort_id=? AND canonical_film_id=?',
 recoveryCohortOf:'SELECT * FROM prediction_recovery_cohort WHERE cohort_id=?',
 recoveryActiveOf:'SELECT cohort_id,film_id,canonical_film_id FROM prediction_recovery_intent WHERE canonical_film_id=? AND state=\'active\' LIMIT 3',
 decisionLatestByKeys:'SELECT d.* FROM film_prediction_reconciliation_decision d WHERE d.film_id=? AND (d.historical_key,d.version_ref) IN (SELECT json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\') FROM json_each(?)) AND d.decision_seq=(SELECT MAX(x.decision_seq) FROM film_prediction_reconciliation_decision x WHERE x.film_id=d.film_id AND x.historical_key=d.historical_key AND x.version_ref=d.version_ref)',
 reconciliationByKeys:'SELECT * FROM film_prediction_reconciliation WHERE film_id=? AND (historical_key,version_ref) IN (SELECT json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\') FROM json_each(?))',
 profileHeader:'SELECT * FROM prediction_profile_record WHERE version=?',
 profileChunks:'SELECT ordinal,chunk_text FROM prediction_profile_chunk WHERE version=? ORDER BY ordinal',
});

// ---- small helpers ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
const bytesOf=value=>encoder.encode(value).length;
function literalBytes(value){
 if(value==null)return 4;
 if(typeof value==='number'||typeof value==='boolean')return String(value).length;
 const s=String(value);
 return 2+bytesOf(s)+(s.split("'").length-1);
}
// The D1 constraints of one statement. A statement that does not fit is a typed refusal of the whole write, before anything is sent.
function budgetProblem(statements){
 for(const [sql,params=[]] of statements){
  if(params.length>BIND_LIMIT)return 'bind_limit';
  if(bytesOf(sql)+params.reduce((sum,value)=>sum+literalBytes(value),0)>STATEMENT_BYTES)return 'statement_bytes';
 }
 return null;
}
const cas=(condition,params=[])=>[CAS_PREFIX+'('+condition+') WHERE id=1',params];
// The EXACT shadow-operation control guard of the migration-control row, the same condition the P8 acknowledgement carries (activation, the three baselines, the fence epoch, no new-authority commit and both authority modes):
// a fence and reopen, a changed activation or mode between the read and the batch moves one of them and the whole batch refuses. It is a pin the caller took from the P8 operation token, not a second control mechanism.
const OPERATION_PIN_KEYS=['activatedSeq','fenceEpoch'];
function operationPinProblem(op){
 if(!op||typeof op!=='object'||Array.isArray(op))return 'operation';
 if(!OPERATION_PIN_KEYS.every(key=>Number.isInteger(op[key])&&op[key]>=0))return 'operation_counters';
 if(!op.baselines||!['main','aux','recovery'].every(key=>Number.isInteger(op.baselines[key])&&op.baselines[key]>=0))return 'operation_baselines';
 if(!op.modes||op.modes.main!=='d1'||op.modes.aux!=='d1')return 'operation_modes';   // the P8 snapshot readiness requires both authority markers in D1 mode
 if(!HEX64.test(op.digest||''))return 'operation_digest';   // the digest of the verified P8 operation binding: every plan and the acknowledgement carry the SAME one
 return null;
}
function verifiedOperationPin(operation){
 let verified;try{verified=verifyOperation(operation);}catch{return {problem:'operation_invalid'};}
 const token=verified.token,pin={activatedSeq:token.activatedSeq,fenceEpoch:token.fenceEpoch,baselines:token.baselines,modes:token.modes,digest:verified.digest};
 const problem=operationPinProblem(pin);
 return problem?{problem}:{pin,operation:verified};
}
const operationGuard=op=>cas('SELECT COUNT(*) FROM prediction_migration_control WHERE id=1 AND state=\'open\' AND journal_active=1 AND activated_seq=? AND main_gen0=? AND aux_gen0=? AND recovery_rev0=? AND fence_epoch=? AND new_commits=0 AND (SELECT mode FROM prediction_domain_authority WHERE id=1)=? AND (SELECT mode FROM prediction_aux_authority WHERE id=1)=?',
 [op.activatedSeq,op.baselines.main,op.baselines.aux,op.baselines.recovery,op.fenceEpoch,op.modes.main,op.modes.aux]);
const ownerCas=filmId=>cas('SELECT COUNT(*) FROM film f WHERE f.id=? AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id)',[filmId]);
const intentGuard=(runId,filmId,versionId)=>cas("SELECT COUNT(*) FROM prediction_run r, json_each(r.document_json,'$.pending') p WHERE r.run_id=? AND json_extract(r.document_json,'$.status')='running' AND json_extract(r.document_json,'$.recoveredByRunId') IS NULL AND p.key=? AND json_extract(p.value,'$.versionId')=?",[runId,filmId,versionId]);
const runOpenGuard=runId=>cas("SELECT COUNT(*) FROM prediction_run WHERE run_id=? AND json_extract(document_json,'$.status')='running' AND json_extract(document_json,'$.recoveredByRunId') IS NULL",[runId]);
function pointerCas(filmId,expected){
 if(expected.state==='absent')return cas('SELECT COUNT(*) FROM (SELECT 1) WHERE NOT EXISTS (SELECT 1 FROM film_prediction_pointer WHERE film_id=?)',[filmId]);
 if(expected.state==='conflict')return cas("SELECT COUNT(*) FROM film_prediction_pointer WHERE film_id=? AND state='conflict' AND reason IS ? AND current_fingerprint_generation_id IS ?",[filmId,expected.reason,expected.currentGenerationId]);
 return cas("SELECT COUNT(*) FROM film_prediction_pointer WHERE film_id=? AND state='present' AND version_id=? AND current_fingerprint_generation_id IS ?",[filmId,expected.versionId,expected.currentGenerationId]);
}
// The fence is BUILT here from a structured input with the existing shared guard builders; a caller-supplied statement list is never trusted as one.
//   control    required by every write: the migration-control row is `open`, and `journalActive` (when given) pins the activation bit the writer observed
//   lease      required by every run-bound write (version, generation, retry state): the runner lease of that run, its epoch and its submit-gate token, unexpired
//   authority  optional: the auxiliary prediction authority generation the writer observed (the existing marker guard)
//   runOpen    optional ({runId}): the run record of the lease is still `running` and has not been recovered by a successor, checked INSIDE the batch (a terminal write that raced the commit refuses it)
// Separate operation-specific migration and cutover authorization is untouched: this adds no second control mechanism, it only refuses a write that omits the existing ones.
function fenceOf(fence,{run}){
 if(!fence||typeof fence!=='object'||Array.isArray(fence))return {problem:'fence_required',detail:'fence'};
 const {control=null,lease=null,authority=null,runOpen=null,gate=null}=fence;
 if(!control||typeof control!=='object')return {problem:'fence_required',detail:'control'};
 if(control.journalActive!==undefined&&typeof control.journalActive!=='boolean')return {problem:'invalid_input',detail:'fence_control'};
 if(run&&!lease)return {problem:'fence_required',detail:'lease'};
 if(lease!==null&&(typeof lease!=='object'||!text(lease.runId)||!Number.isInteger(lease.epoch)||!text(lease.token)))return {problem:'invalid_input',detail:'fence_lease'};
 if(authority!==null&&(typeof authority!=='object'||!Number.isInteger(authority.generation)))return {problem:'invalid_input',detail:'fence_authority'};
 if(runOpen!==null&&(typeof runOpen!=='object'||!text(runOpen.runId)||(lease&&runOpen.runId!==lease.runId)||(runOpen.intent!==undefined&&(!text(runOpen.intent?.filmId)||!text(runOpen.intent?.versionId)))))return {problem:'invalid_input',detail:'fence_run_open'};
 if(gate!==null&&(typeof gate!=='object'||typeof gate.condition!=='string'||!/^SELECT /.test(gate.condition)||gate.condition.includes(';')||!Array.isArray(gate.binds)||gate.binds.some(b=>!['string','number'].includes(typeof b))))return {problem:'invalid_input',detail:'fence_gate'};
 return {runId:lease?lease.runId:null,statements:[writerGuardStatement(control.journalActive),...(lease?[leaseGuardStatement(lease)]:[]),...(authority?[markerGuard(authority)]:[]),...(runOpen?[runOpenGuard(runOpen.runId),...(runOpen.intent?[intentGuard(runOpen.runId,runOpen.intent.filmId,runOpen.intent.versionId)]:[])]:[]),...(gate?[cas(gate.condition,gate.binds)]:[])]};
}
// The staged row a commit settles, as structured input: {authority:{generation}, itemDigest, heldByRunId}. The Film is the commit's own Film.
function stageOf(filmId,stage,at){
 if(stage===undefined||stage===null)return {statements:[],key:null};
 if(typeof stage!=='object'||Array.isArray(stage)||!text(stage.itemDigest)||(stage.heldByRunId!=null&&!text(stage.heldByRunId))||!stage.authority||!Number.isInteger(stage.authority.generation))return {problem:'stage_invalid'};
 if(stage.filmId!==undefined&&stage.filmId!==filmId)return {problem:'stage_film_mismatch'};
 const held=stage.heldByRunId??null;
 return {key:{filmId,itemDigest:stage.itemDigest,heldByRunId:held},statements:stageSettleStatements(stage.authority,filmId,stage.itemDigest,held,()=>Date.parse(at),{expectDelete:true})};
}
// The pointer observation a write decides on, in one canonical shape (so equality never depends on key order)
function normalizeExpected(expected){
 if(expected.state==='present')return {state:'present',versionId:expected.versionId,currentGenerationId:expected.currentGenerationId??null};
 if(expected.state==='conflict')return {state:'conflict',reason:expected.reason??null,currentGenerationId:expected.currentGenerationId??null};
 return {state:'absent'};
}
function expectedProblem(expected){
 if(!expected||typeof expected!=='object')return 'expected_pointer_required';
 if(expected.state==='absent')return null;
 if(expected.state==='present'&&text(expected.versionId)&&(expected.currentGenerationId==null||text(expected.currentGenerationId)))return null;
 if(expected.state==='conflict'&&text(expected.reason)&&(expected.currentGenerationId==null||text(expected.currentGenerationId)))return null;
 return 'expected_pointer_invalid';
}
export const expectedFromOutcome=outcome=>outcome?.state==='present'?{state:'present',versionId:outcome.versionId,currentGenerationId:outcome.currentGenerationId??null}:outcome?.state==='conflict'?{state:'conflict',reason:outcome.reason??null,currentGenerationId:outcome.currentGenerationId??null}:outcome?.state==='absent'?{state:'absent'}:null;

// ---- canonical identities (ADR 0245 decision 2): the SAME canonical JSON contract the legacy fingerprint and body hashes use (`fingerprintBodyFromPointer`, canonical key order, SHA-256 of the UTF-8 text)
// Fingerprint content: the hash covers the body without its own `fingerprintHash`; `featuresJson` is the canonical text of the body (with the hash) and `contentSha256` is the digest of exactly those stored bytes.
export function fingerprintIdentityOf(body){
 if(!body||typeof body!=='object'||Array.isArray(body))throw new FilmPredictionError('invalid_input','fingerprint_body');
 const {fingerprintHash:_own,...hashed}=body;
 const fingerprintHash=sha256Hex(canonicalJson(hashed));
 const featuresJson=canonicalJson({...hashed,fingerprintHash});
 return {fingerprintHash,featuresJson,contentSha256:sha256Hex(featuresJson)};
}
function fingerprintProblem(g){
 if(!HEX64.test(g.fingerprintHash||'')||!HEX64.test(g.contentSha256||'')||!text(g.featuresJson)||g.featuresJson.length>12000||g.featuresJson.length<2)return 'fingerprint_content_invalid';
 let body;try{body=JSON.parse(g.featuresJson);}catch{return 'generation_json_invalid';}
 if(!body||typeof body!=='object'||Array.isArray(body))return 'fingerprint_content_invalid';
 const {fingerprintHash:own,...hashed}=body;
 if(own!==undefined&&own!==g.fingerprintHash)return 'fingerprint_identity_mismatch';
 if(sha256Hex(canonicalJson(hashed))!==g.fingerprintHash)return 'fingerprint_identity_mismatch';
 if(sha256Hex(g.featuresJson)!==g.contentSha256)return 'fingerprint_digest_mismatch';
 return null;
}
// A stored content row is checked the same way on every read: it is evidence, a mismatch is `unknown`, never served.
const contentRowProblem=row=>row?fingerprintProblem({fingerprintHash:row.fingerprint_hash,contentSha256:row.content_sha256,featuresJson:row.features_json}):null;
// Prediction version: `version_id` is the canonical content hash of the prediction body (the payload object).
export const versionIdOf=payload=>sha256Hex(canonicalJson(payload));
// the model fields the payload carries are the same facts the outcome columns duplicate; any other field a payload carries under the existing names must agree too
const PAYLOAD_COLUMNS=[['predictedRating','predictedRating',true],['probability4Plus','probability4Plus',true],['confidence','confidence',true],['tasteProfileVersion','profileVersion',false],['tasteProfileHash','profileHash',false],['predictionPromptVersion','predictionPromptVersion',false],['runId','runId',true],['generatedAt','generatedAt',false]];
// A current submit record (`src/enrichment.js` stamps `filmId`, `fingerprintHash` and `fingerprintSchemaVersion` on every generated prediction) names its own Film and the fingerprint it was made from:
// those facts must equal the Film written and the generation the version binds to, not merely hash to the version id. A missing field is a contradiction. Historical records are the importer's (P8).
function payloadBindingProblem(payload,filmId,bound){
 if(payload.filmId!==filmId)return 'payload_film';
 if(payload.fingerprintHash!==bound.hash)return 'payload_fingerprint';
 if(payload.fingerprintSchemaVersion!==bound.schema)return 'payload_fingerprint_schema';
 return null;
}
function versionIdentityProblem(version,payload,lenient=false){
 if(versionIdOf(payload)!==version.versionId)return 'version_identity_mismatch';
 for(const [key,field,required] of PAYLOAD_COLUMNS){
  if(!(key in payload)){if(required&&!lenient)return 'payload_outcome_mismatch';continue;}
  if(payload[key]!==(version[field]??null))return 'payload_outcome_mismatch';
 }
 return null;
}

// AIR-919 (P1.2a): the view read serves a verified payload only when the version ROW proves it belongs to this Film and this binding. It follows the contract P17b delivered for `readState` (one contract, not a
// second): the payload hashes to the version id and agrees with the duplicated outcome columns; a NATIVE payload names this canonical Film and the bound generation's hash and schema exactly; a payload of an IMPORTED
// version (the bound generation's origin is `legacy_import`) keeps its original hashed body: the Film is owned by the row (the version and its bound generation are rows of this Film by the foreign key), a payload fact is
// compared only where the payload carries it, and a historical spelling of the Film in `payload.filmId` is NOT proved here: it is returned as `payloadFilmSpelling` for the identity bridge of the caller to prove (the reader
// resolves it through the shared identity contract and refuses a spelling that does not resolve to this Film). A foreign `film:` id, or any other Film spelling on a native payload, is refused. Nothing is guessed.
function viewVersionProblem(row,payload,filmId){
 const version={versionId:row.version_id,predictedRating:row.predicted_rating,probability4Plus:row.probability_4plus,confidence:row.confidence,profileVersion:row.profile_version,profileHash:row.profile_hash,predictionPromptVersion:row.prediction_prompt_version,runId:row.run_id,generatedAt:row.generated_at};
 const identity=versionIdentityProblem(version,payload,row.bound_origin==='legacy_import');
 if(identity)return {problem:identity};
 const imported=row.bound_origin==='legacy_import';
 let spelling=null;
 if(payload.filmId!==filmId){
  if(!imported||(payload.filmId!==undefined&&(typeof payload.filmId!=='string'||!payload.filmId||payload.filmId.startsWith('film:'))))return {problem:'payload_film'};
  if(payload.filmId!==undefined)spelling=payload.filmId;
 }
 const lacks=value=>imported&&value===undefined;
 if(!lacks(payload.fingerprintHash)&&payload.fingerprintHash!==row.bound_fingerprint_hash)return {problem:'payload_fingerprint'};
 if(!lacks(payload.fingerprintSchemaVersion)&&payload.fingerprintSchemaVersion!==row.bound_fingerprint_schema_version)return {problem:'payload_fingerprint_schema'};
 return {problem:null,imported,spelling};
}
// Pure: the pointer row and the designated-generation row of ONE existing Film -> its typed view facts (the contract is described at `readViewFacts`, which uses this for every Film).
export function viewFactsOfRows(id,row,g){
 const entry={state:'absent',prediction:null,fingerprint:null,fingerprintState:'none'};
 if(row?.state==='conflict'){entry.state='conflict';entry.reason=row.reason;}
 else if(row){
  const fail=reason=>Object.assign(entry,{state:'unknown',reason});
  if(row.payload_bytes==null)fail('pointer_names_unreadable_version');
  else if(row.payload_json==null)fail('payload_oversize');
  else if(sha256Hex(row.payload_json)!==row.payload_sha256)fail('payload_digest_mismatch');
  else{
   try{
    const payload=JSON.parse(row.payload_json);
    const checked=viewVersionProblem(row,payload,id);
    if(checked.problem)fail(checked.problem);
    else{entry.prediction=payload;entry.state='present';entry.versionId=row.version_id;entry.boundGenerationId=row.bound_fingerprint_generation_id;entry.attribution=checked.imported?'imported':'native';if(checked.spelling)entry.payloadFilmSpelling=checked.spelling;}
   }catch{fail('payload_unreadable');}
  }
 }
 if(g?.current_event_id!=null&&g.generation_event_id==null){Object.assign(entry,{fingerprintState:'unknown',fingerprintReason:'current_generation_unreadable'});}
 else if(g?.generation_event_id!=null){
  if(g.features_bytes==null)Object.assign(entry,{fingerprintState:'unknown',fingerprintReason:'content_missing'});
  else if(g.features_json==null)Object.assign(entry,{fingerprintState:'unknown',fingerprintReason:'content_oversize'});
  else if(contentRowProblem({fingerprint_hash:g.fingerprint_hash,content_sha256:g.content_sha256,features_json:g.features_json}))Object.assign(entry,{fingerprintState:'unknown',fingerprintReason:'content_integrity'});
  else{
   try{entry.fingerprint={generationEventId:g.generation_event_id,fingerprintHash:g.fingerprint_hash,schemaVersion:g.schema_version,promptVersion:g.prompt_version,invalidatedAt:g.invalidated_at??null,features:JSON.parse(g.features_json)};entry.fingerprintState='current';}
   catch{Object.assign(entry,{fingerprintState:'unknown',fingerprintReason:'content_unreadable'});}
  }
 }
 else if(g&&Number(g.has_generations)===1)entry.fingerprintState='undesignated';
 return entry;
}
// AIR-649: the two view statements of ONE Film for a caller's own D1 batch. The caller has already proved the Film exists and is no redirect source.
// The footer's set-wise identity flag (SQL over `e.film_id`): the Film has a prediction pointer or a fingerprint generation. Without either, `readViewFacts` answers `absent` and `none`.
export const FILM_HAS_VIEW_FACTS_SQL='(EXISTS (SELECT 1 FROM film_prediction_pointer p WHERE p.film_id=e.film_id) OR EXISTS (SELECT 1 FROM film_prediction_fingerprint_generation g WHERE g.film_id=e.film_id))';
export const filmViewStatements=filmId=>[[VIEW_STATEMENTS.prediction,[VIEW_PAYLOAD_MAX_BYTES,JSON.stringify([filmId])]],[VIEW_STATEMENTS.fingerprint,[VIEW_FEATURES_MAX_BYTES,JSON.stringify([filmId])]]];
export const generationEventIdOf=({runId,filmId,inputDigest,discriminator=0})=>[runId,filmId,inputDigest,String(discriminator)].join('|');

// A counted database's budget refusal is a request-level fact, never a per-Film `unknown`: reads rethrow it so the caller types it.
export const isBudgetError=error=>error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded';
const rowsOf=result=>result?.results??[];
// AIR-919 (P17c part 2 review P1.6): the strict reading of the NEW traversal seams. A missing or malformed D1 result is NOT an empty answer: it throws, so a failed page is never read as a proven end of traversal (the older lenient `rowsOf` stays for the existing readers).
const strictRowsOf=result=>{if(!result||!Array.isArray(result.results))throw new FilmPredictionError('page_result_missing');return result.results;};

const same=(a,b)=>canonicalJson(a)===canonicalJson(b);

// ---- the repository --------------------------------------------------------------------------------------------------------------------------------------------------------------------
export const IMPORT_READ_BYTES=40*STATEMENT_BYTES;   // 40 statement allowances: what one Film's keyed import read may return (header projections, bounded by the stored statement-sized rows and the requested keys)
export function createFilmPredictionRepository(db,{now=()=>new Date().toISOString(),importReadBytes=IMPORT_READ_BYTES,decisionHistory=false}={}){
 if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw new FilmPredictionError('d1_binding_required');
 const stamp=()=>{const at=now();if(!iso(at))throw new FilmPredictionError('clock_invalid');return at;};
 const one=async(sql,params)=>(await db.prepare(sql).bind(...params).first())??null;
 const many=async(sql,params)=>rowsOf(await db.prepare(sql).bind(...params).all());
 // reads that must be consistent with each other travel in one D1 batch (reads only)
 const batchRead=async list=>(await db.batch(list.map(([sql,params])=>db.prepare(sql).bind(...params)))).map(rowsOf);
 const chunksOf=ids=>{const out=[];for(let i=0;i<ids.length;i+=READ_CHUNK)out.push(ids.slice(i,i+READ_CHUNK));return out;};

 // ------------------------------------------------------------------ reads
 // One keyed read of N Films: for every chunk the Film rows, the redirect rows and the pointers (with the pointed version). One batch, no scan.
 // AIR-925 (P8 consumer): one digest per Film over the EXACT durable disposition the shadow import owns (pointer row, the lineage set, the retry control row). A bounded keyed read (100 Films per batch),
 // used to prove a resumed import prefix and the final readback are the rows the checkpoint recorded, not merely a pointer that exists.
 async function readDurableDigests(filmIds){
  const ids=[...new Set(filmIds)],out=new Map(ids.map(id=>[id,null]));
  for(let i=0;i<ids.length;i+=100){
   const json=JSON.stringify(ids.slice(i,i+100));
   const [pointers,lineage,retries,reconciliations,decisions]=(await db.batch([
    db.prepare('SELECT * FROM film_prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id').bind(json),
    db.prepare('SELECT * FROM film_prediction_lineage WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id, version_id').bind(json),
    db.prepare('SELECT * FROM film_prediction_retry WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id').bind(json),
    db.prepare('SELECT * FROM film_prediction_reconciliation WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id, historical_key, version_ref').bind(json),
    // the G5 decision history (staged table): owned by the import exactly like the observation rows; absent only in a world that has not installed the staged candidate
    decisionHistory?db.prepare('SELECT * FROM film_prediction_reconciliation_decision WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id, historical_key, version_ref, decision_seq').bind(json):db.prepare('SELECT 1 WHERE 0'),
   ])).map(rowsOf);
   const by=rows=>{const m=new Map();for(const row of rows){if(!m.has(row.film_id))m.set(row.film_id,[]);m.get(row.film_id).push(row);}return m;};
   const P=by(pointers),L=by(lineage),R=by(retries),O=by(reconciliations),D=by(decisions);
   for(const id of ids.slice(i,i+100))out.set(id,sha256Hex(canonicalJson({pointer:P.get(id)||[],lineage:L.get(id)||[],retry:R.get(id)||[],reconciliation:O.get(id)||[],decisions:D.get(id)||[]})));
  }
  return out;
 }

 // AIR-925 (P8 consumer): the durable keyed witness of the offline snapshot artifact (staged `film_prediction_shadow_artifact`, one row per Film of a shadow pass). Reads are bounded pages; the
 // advance statements are returned to be composed into the SAME batch as the acknowledgement they belong to (a CAS on the previous digest, an insert for an admitted Film).
 const WITNESS_PAGE=200;
 async function readArtifactWitness(passId){
  const out=new Map();let after='';
  try{
   for(;;){
    const rows=rowsOf(await db.prepare('SELECT film_id, holder_digest, evolved_json, applied_seq FROM film_prediction_shadow_artifact WHERE pass_id=? AND film_id>? ORDER BY film_id LIMIT ?').bind(passId,after,WITNESS_PAGE).all());
    for(const row of rows)out.set(row.film_id,row);
    if(rows.length<WITNESS_PAGE)return out;
    after=rows[rows.length-1].film_id;
   }
  }catch(error){
   if(/no such table/i.test(String(error?.message||error)))return null;
   throw error;
  }
 }
 async function seedArtifactWitness(passId,rows){
  for(let i=0;i<rows.length;i+=50)await db.batch(rows.slice(i,i+50).map(row=>db.prepare('INSERT INTO film_prediction_shadow_artifact(pass_id,film_id,holder_digest,evolved_json,applied_seq) VALUES (?,?,?,NULL,0)').bind(passId,row.filmId,row.digest)));
 }
 // The supplement pass (AIR-1103) re-states a BASELINE row only: the holders a repaired import consumed. A row a journal advance has written is never touched (the CAS matches `applied_seq`=0 and no evolved holders), so the
 // caller reads the witness back to prove every row took.
 async function rewriteArtifactBaseline(passId,rows){
  for(let i=0;i<rows.length;i+=50)await db.batch(rows.slice(i,i+50).map(row=>db.prepare('UPDATE film_prediction_shadow_artifact SET holder_digest=? WHERE pass_id=? AND film_id=? AND holder_digest=? AND applied_seq=0 AND evolved_json IS NULL').bind(row.digest,passId,row.filmId,row.held)));
 }
 function artifactWitnessAdvance(passId,filmId,digest,json,seq,held){
  if(held)return [
   ['UPDATE prediction_domain_cas SET ok=CASE WHEN (SELECT COUNT(*) FROM film_prediction_shadow_artifact WHERE pass_id=? AND film_id=? AND holder_digest=?)=1 THEN 1 ELSE 0 END WHERE id=1',[passId,filmId,held]],
   ['UPDATE film_prediction_shadow_artifact SET holder_digest=?, evolved_json=?, applied_seq=? WHERE pass_id=? AND film_id=? AND holder_digest=?',[digest,json,seq,passId,filmId,held]],
  ];
  return [['INSERT INTO film_prediction_shadow_artifact(pass_id,film_id,holder_digest,evolved_json,applied_seq) VALUES (?,?,?,?,?)',[passId,filmId,digest,json,seq]]];
 }

 // AIR-925 (G4-A consumer): the revision and the cohort rows of the EXISTING 0024 recovery family for the cohorts a journal batch names (one keyed batch, at most RECOVERY_READ_MAX cohorts). Read only; the family keeps its
 // own writer and authority, the shadow consumer proves coverage against these rows and never writes them.
 async function readRecoveryState(cohortIds,filmIds=[]){
  const ids=[...new Set(cohortIds)],films=[...new Set(filmIds)];
  if(ids.length>RECOVERY_READ_MAX||films.length>RECOVERY_READ_MAX)return {unavailable:'recovery_coverage_too_large'};
  try{
   const [revision,cohorts,intents,active]=await batchRead([
    ['SELECT revision FROM prediction_recovery_revision WHERE id=1',[]],
    ['SELECT * FROM prediction_recovery_cohort WHERE cohort_id IN (SELECT value FROM json_each(?)) ORDER BY cohort_id',[JSON.stringify(ids)]],
    ['SELECT * FROM prediction_recovery_intent WHERE cohort_id IN (SELECT value FROM json_each(?)) ORDER BY cohort_id, canonical_film_id',[JSON.stringify(ids)]],
    ["SELECT canonical_film_id, COUNT(*) n FROM prediction_recovery_intent WHERE state='active' AND canonical_film_id IN (SELECT value FROM json_each(?)) GROUP BY canonical_film_id",[JSON.stringify(films)]],
   ]);
   return {revision:revision[0]?.revision??null,cohorts:new Map(cohorts.map(row=>[row.cohort_id,row])),intents:new Map(intents.map(row=>[row.cohort_id+'|'+row.canonical_film_id,row])),active:new Map(active.map(row=>[row.canonical_film_id,row.n])),films};
  }catch(error){
   if(isBudgetError(error))throw error;
   return {unavailable:'recovery_family_unreadable'};
  }
 }

 // AIR-925 (G4-A baseline): the destination family must hold exactly the pinned inventory before a receipt exists. Every pinned cohort (cohort-only ones included) is read in bounded chunks and compared on its immutable
 // columns; the stored revision is never behind the pinned one; at the SAME revision the cohort and intent COUNTS must equal the inventory (no unexpected member), and a lifecycle that differs is only legal when the stored
 // revision is strictly ahead (the journal then proves the intervening history). Read only: nothing is written into the family.
 async function recoveryBaselineProof({revision,cohorts=[],intentCount=0}){
  try{
   const out=await batchRead([[READ_STATEMENTS.recoveryRevision,[]],['SELECT COUNT(*) n FROM prediction_recovery_cohort',[]],['SELECT COUNT(*) n FROM prediction_recovery_intent',[]]]);
   const stored=out[0][0]?.revision;
   if(!Number.isInteger(stored))return {problem:'recovery_revision_unreadable'};
   // the baseline is taken at EXACTLY the pinned revision: a destination ahead is refused and the snapshot re-reviewed (a larger revision alone proves no history); one behind is unproven
   if(stored<revision)return {problem:'recovery_revision_behind',stored,pinned:revision};
   if(stored>revision)return {problem:'recovery_revision_ahead',stored,pinned:revision};
   if(out[1][0].n!==cohorts.length||out[2][0].n!==intentCount)return {problem:'recovery_membership_mismatch',stored:{cohorts:out[1][0].n,intents:out[2][0].n},pinned:{cohorts:cohorts.length,intents:intentCount}};
   for(let i=0;i<cohorts.length;i+=RECOVERY_READ_MAX){
    const chunk=cohorts.slice(i,i+RECOVERY_READ_MAX);
    const rows=(await batchRead([['SELECT * FROM prediction_recovery_cohort WHERE cohort_id IN (SELECT value FROM json_each(?))',[JSON.stringify(chunk.map(c=>c.cohortId))]]]))[0];
    const by=new Map(rows.map(row=>[row.cohort_id,row]));
    for(const c of chunk){
     const row=by.get(c.cohortId);
     if(!row)return {problem:'recovery_row_missing',cohortId:c.cohortId};
     if(COHORT_FIELDS.some(([a,b])=>(c[a]??null)!==(row[b]??null)))return {problem:'recovery_row_conflict',cohortId:c.cohortId};
     const same=c.state===row.state&&(c.cancelledAt??null)===(row.cancelled_at??null);
     if(!same)return {problem:'recovery_lifecycle_conflict',cohortId:c.cohortId};
    }
   }
   return {problem:null,revision:stored};
  }catch(error){
   if(isBudgetError(error))throw error;
   return {problem:'recovery_family_unreadable'};
  }
 }

 // AIR-925 (G4-A consumer): the commit-time witness of the recovery coverage proof. The returned statements are composed into the SAME batch as the acknowledgement they support.
 // The proof is EXACT: the revision is the one observed with the rows, every observed cohort and intent row must still be identical in every column (lifecycle, cancelled_at/closed_at, tmdb, lid included) and the
 // active-intent count of each touched canonical Film must be the observed one. A change after the coverage read (a legal later lifecycle included) fails the guard and rolls the whole batch back: the next pass reads again.
 function recoveryWitnessStatements({observed}){
  const out=[];
  if(!observed||!Number.isInteger(observed.revision))return out;
  out.push(cas('SELECT COUNT(*) FROM prediction_recovery_revision WHERE id=1 AND revision=?',[observed.revision]));
  for(const c of observed.cohorts.values())out.push(cas('SELECT COUNT(*) FROM prediction_recovery_cohort WHERE cohort_id=? AND idempotency_key=? AND scope_hash=? AND request_digest=? AND mode=? AND film_count=? AND state=? AND created_at=? AND expires_at=? AND cancelled_at IS ?',[c.cohort_id,c.idempotency_key,c.scope_hash,c.request_digest,c.mode,c.film_count,c.state,c.created_at,c.expires_at,c.cancelled_at??null]));
  for(const n of observed.intents.values())out.push(cas('SELECT COUNT(*) FROM prediction_recovery_intent WHERE cohort_id=? AND canonical_film_id=? AND film_id IS ? AND tmdb IS ? AND lid IS ? AND mode=? AND prediction_token=? AND fingerprint_token IS ? AND state=? AND created_at=? AND expires_at=? AND closed_at IS ?',[n.cohort_id,n.canonical_film_id,n.film_id??null,n.tmdb??null,n.lid??null,n.mode,n.prediction_token,n.fingerprint_token??null,n.state,n.created_at,n.expires_at,n.closed_at??null]));
  for(const film of observed.films)out.push(cas("SELECT CASE WHEN (SELECT COUNT(*) FROM prediction_recovery_intent WHERE state='active' AND canonical_film_id=?)=? THEN 1 ELSE 0 END",[film,observed.active.get(film)??0]));
  return out;
 }

 // The exact revision fence of the baseline: composed into the initial acknowledgement transaction. Every recovery write bumps the revision (enforced by the family's own triggers), so a cohort or intent that moved after the proof fails this guard.
 function recoveryRevisionFence(revision){return Number.isInteger(revision)?[cas('SELECT COUNT(*) FROM prediction_recovery_revision WHERE id=1 AND revision=?',[revision])]:[];}

 async function readCurrent(filmIds){
  const ids=[...new Set(filmIds)];
  const result=Object.create(null);
  for(const id of ids)if(!text(id)||!id.startsWith('film:'))result[id]={state:'unknown_film',reason:'not_a_film_id'};
  const valid=ids.filter(id=>!result[id]);
  for(const chunk of chunksOf(valid)){
   try{
    const json=JSON.stringify(chunk);
    const [films,redirects,pointers]=await batchRead([[READ_STATEMENTS.films,[json]],[READ_STATEMENTS.redirects,[json]],[READ_STATEMENTS.pointers,[json]]]);
    const present=new Set(films.map(row=>row.id)),moved=new Map(redirects.map(row=>[row.from_id,row.to_film_id])),pointer=new Map(pointers.map(row=>[row.film_id,row]));
    for(const id of chunk){
     if(moved.has(id))result[id]={state:'redirected',to:moved.get(id)};
     else if(!present.has(id))result[id]={state:'unknown_film',reason:'no_film_row'};
     else if(!pointer.has(id))result[id]={state:'absent'};
     else result[id]=outcomeOf(pointer.get(id));
    }
   }catch(error){if(isBudgetError(error))throw error;for(const id of chunk)result[id]={state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)};}
  }
  return result;
 }

 // AIR-919: the typed view facts of N Films, field-narrow (see VIEW_STATEMENTS). Per Film: `state` of the PREDICTION (`present|conflict|absent|redirected|unknown_film|unknown`), `prediction` (the verified payload
 // object or null) and, independently, `fingerprintState` with `fingerprint`: `current` (the generation the pointer designates, verified content), `none` (no generation occurrence exists at all: proven
 // absence), `undesignated` (occurrences exist but no pointer designates a current one: the current is NOT proved and none is invented, withheld), or `unknown` (with `fingerprintReason`). A failure of one
 // fact never discards the other. The hash, schema, prompt and invalidation come from the verified ROWS; the stored body is checked against them, never trusted for them. A payload or content that is oversize,
 // unreadable, whose digest or identity does not match is `unknown`, never served. One batch of four statements per chunk, statements and rows are bounded by the chunk.
 async function readViewFacts(filmIds){
  const ids=[...new Set(filmIds)];
  const result=Object.create(null);
  const empty=(state,extra)=>({state,prediction:null,fingerprint:null,fingerprintState:'unknown',...extra});
  for(const id of ids)if(!text(id)||!id.startsWith('film:'))result[id]=empty('unknown_film',{reason:'not_a_film_id'});
  const valid=ids.filter(id=>!result[id]);
  for(const chunk of chunksOf(valid)){
   try{
    const json=JSON.stringify(chunk);
    const [films,redirects,pointers,generations]=await removalAware(sql=>batchRead([[sql(PRESENTED_FILMS_SQL),[json]],[READ_STATEMENTS.redirects,[json]],[VIEW_STATEMENTS.prediction,[VIEW_PAYLOAD_MAX_BYTES,json]],[VIEW_STATEMENTS.fingerprint,[VIEW_FEATURES_MAX_BYTES,json]]]));
    const removed=new Set(films.filter(row=>Number(row.live)===0).map(row=>row.id)),present=new Set(films.map(row=>row.id)),moved=new Map(redirects.map(row=>[row.from_id,row.to_film_id])),pointer=new Map(pointers.map(row=>[row.film_id,row])),generation=new Map(generations.map(row=>[row.film_id,row]));
    for(const id of chunk){
     if(moved.has(id)){result[id]=empty('redirected',{to:moved.get(id)});continue;}
     if(!present.has(id)){result[id]=empty('unknown_film',{reason:'no_film_row'});continue;}
     if(removed.has(id)){result[id]=empty('unknown_film',{reason:'film_removed'});continue;}
     result[id]=viewFactsOfRows(id,pointer.get(id),generation.get(id));
    }
   }catch(error){if(isBudgetError(error))throw error;for(const id of chunk)result[id]=empty('unknown',{reason:'read_failed',detail:String(error?.message||error).slice(0,160)});}
  }
  return result;
 }

 // AIR-919 (P17c part 2): the footer's facts of N canonical Films. Integrity is the contract of `readViewFacts` and is NOT re-implemented or weakened here: each chunk of READ_CHUNK Films is read through it (payload and content digests, identity and outcome agreement, oversize
 // bounds in the statements, typed conflict, redirect, unknown and undesignated states), and only then projected to the fields the freshness, effective-confidence and coverage rules read; the verified bodies are dropped before the next chunk, so no global payload map is held.
 // Per Film: `state` of the PREDICTION (`present|conflict|absent|redirected|unknown_film|unknown` with `reason`), `prediction` (a projection of the verified payload, or null), and independently `fingerprintState` (`current|none|undesignated|unknown`) with `fingerprintHash` and
 // `impactFeatures` (the bound-to-hash facet of the CURRENT generation: plot mechanics and execution of its verified content). The EXACT verified ids the canonical recovery/material provider needs ride along, never the bodies: `versionId` and `boundGenerationId` (the occurrence the version is bound to) with the prediction, `currentGenerationId` (the occurrence the pointer designates) with the fingerprint; each is withheld (`null`) with the fact it identifies, independently of the other. An unproved fact is `unknown`, never absent, zero or fresh. An imported payload that names a historical spelling is `unknown` (`payload_film_spelling_unproved`)
 // unless the caller's `proveSpelling(spelling,filmId)` (the shared identity bridge, injected; never a second resolver) answers `true`.
 const FOOTER_PREDICTION_KEYS=['predictedRating','probability4Plus','confidence','confidenceAssessment','tasteProfileVersion','tasteProfileHash','predictionPromptVersion','fingerprintHash','fingerprintSchemaVersion','generatedAt','runId'];
 async function footerFactsOf(id,entry,proveSpelling){
  const out={state:entry.state,prediction:null,fingerprintState:entry.fingerprintState,fingerprintHash:null,impactFeatures:null,versionId:null,boundGenerationId:null,currentGenerationId:null};
  if(entry.reason!==undefined)out.reason=entry.reason;
  if(entry.to!==undefined)out.to=entry.to;
  if(entry.fingerprintReason!==undefined)out.fingerprintReason=entry.fingerprintReason;
  if(entry.state==='present'){
   if(entry.payloadFilmSpelling!==undefined&&!(typeof proveSpelling==='function'&&await proveSpelling(entry.payloadFilmSpelling,id)===true)){out.state='unknown';out.reason='payload_film_spelling_unproved';}
   else{out.prediction={};for(const key of FOOTER_PREDICTION_KEYS)if(Object.hasOwn(entry.prediction,key))out.prediction[key]=entry.prediction[key];out.versionId=entry.versionId??null;out.boundGenerationId=entry.boundGenerationId??null;}
  }
  const g=entry.fingerprint;
  if(entry.fingerprintState==='current'&&g){
   out.fingerprintHash=g.fingerprintHash;out.currentGenerationId=g.generationEventId??null;
   out.impactFeatures={fingerprintHash:g.fingerprintHash,fingerprintSchemaVersion:g.schemaVersion,fingerprintPromptVersion:g.promptVersion,invalidatedAt:g.invalidatedAt??null,plotMechanics:g.features?.plotMechanics,execution:g.features?.execution};
  }
  return out;
 }
 async function readFooterFacts(filmIds,{proveSpelling=null}={}){
  const out=Object.create(null);
  for(const chunk of chunksOf([...new Set(filmIds)])){
   const facts=await readViewFacts(chunk);
   for(const id of chunk)out[id]=await footerFactsOf(id,facts[id],proveSpelling);
  }
  return out;
 }
 // AIR-919: the canonical POPULATION (see POPULATION_STATEMENT). Exactly ONE row of four nonnegative integers or the read fails closed: a missing result, no row, several rows or a malformed aggregate is never read as zero.
 async function readPopulation(){
  const rows=strictRowsOf((await removalAware(sql=>db.batch([db.prepare(sql(POPULATION_STATEMENT)).bind()])))?.[0]);
  if(rows.length!==1)throw new FilmPredictionError('population_unreadable','row_count');
  const r=rows[0],count=value=>{if(!Number.isSafeInteger(value)||value<0)throw new FilmPredictionError('population_unreadable','not_a_count');return value;};
  return {pointers:count(r.pointers),conflicts:count(r.conflicts),designated:count(r.designated),generationFilms:count(r.generation_films)};
 }
 // The page seams take the existing internal allowance as their ceiling (not a cap on the total number of Films, which a traversal covers page by page) and refuse anything else: a negative or zero LIMIT must never reach SQLite (LIMIT -1 is the whole table).
 const pageLimitOf=limit=>{if(!Number.isInteger(limit)||limit<1||limit>READ_CHUNK)throw new FilmPredictionError('invalid_page_limit',String(limit));return limit;};
 const pageCursorOf=after=>{if(after==null)return '';if(typeof after!=='string'||!after.startsWith('film:'))throw new FilmPredictionError('invalid_page_cursor');return after;};
 // AIR-919: one keyset page (the pointer's primary key order) of the mood facts of canonical Films. The labels come ONLY from verified facts (`readViewFacts`): a prediction or fingerprint that is conflicted, unknown, undesignated, oversize or fails its digest or
 // identity check contributes no labels and marks the Film `unverified` (never silently dropped as "no moods"). An imported payload that names a historical SPELLING is not a permanent loss: its verified labels are withheld as `unproved` until the shared identity bridge
 // `proveSpelling(spelling,filmId)` (injected, answering exactly `true`) proves the spelling for THIS Film, and the page exposes the `spelling` itself so the consumer can also prove it per page, with its own captures closed by its fence, before folding. The independent verified fingerprint
 // labels are kept either way. `next` is the last film id of a full page, null only at a proven end (a missing page result throws).
 async function readMoodPage(after=null,limit=READ_CHUNK,{proveSpelling=null}={}){
  const size=pageLimitOf(limit),cursor=pageCursorOf(after);
  const idRows=strictRowsOf((await removalAware(sql=>db.batch([db.prepare(sql(VIEW_PAGE_IDS_STATEMENT)).bind(cursor,size)])))?.[0]);
  const ids=idRows.map(r=>r.film_id);
  if(!ids.length)return {items:[],next:null};
  const facts=await readViewFacts(ids);
  const labels=value=>Array.isArray(value)&&value.every(x=>typeof x==='string')?value:undefined;
  const items=[];
  for(const id of ids){
   const entry=facts[id];
   let unverified=!(entry.state==='present'||entry.state==='absent')||entry.fingerprintState==='unknown'||entry.fingerprintState==='undesignated';
   const item={filmId:id,state:entry.state,fingerprintState:entry.fingerprintState,fingerprint:null,prediction:null};
   if(entry.state==='present'&&Object.hasOwn(entry.prediction,'moodLabels')){
    const l=labels(entry.prediction.moodLabels);
    if(!l)unverified=true;
    else if(entry.payloadFilmSpelling===undefined)item.prediction={moodLabels:l};
    else{
     item.spelling=entry.payloadFilmSpelling;
     if(typeof proveSpelling==='function'&&await proveSpelling(entry.payloadFilmSpelling,id)===true)item.prediction={moodLabels:l};
     else{item.unproved=true;unverified=true;}
    }
   }
   else if(entry.state==='present'&&entry.payloadFilmSpelling!==undefined){item.spelling=entry.payloadFilmSpelling;if(!(typeof proveSpelling==='function'&&await proveSpelling(entry.payloadFilmSpelling,id)===true)){item.unproved=true;unverified=true;}}
   if(entry.fingerprintState==='current'&&Object.hasOwn(entry.fingerprint.features,'moodLabels')){const l=labels(entry.fingerprint.features.moodLabels);if(l)item.fingerprint={moodLabels:l};else unverified=true;}
   item.unverified=unverified;
   items.push(item);
  }
  return {items,next:ids.length===size?ids[ids.length-1]:null};
 }

 // AIR-919: one page of the canonical view traversal after `after`. `next` is the last film id of a full page, null only at a proven end. Each item: `{filmId,facts,candidateKeys:{tmdb:[..],lid:[..]}}`.
 // `candidateKeys` are CANDIDATES, not proved public aliases: they are the Film's own trusted, non-conflicting external-id rows. The shared identity contract (`resolveFilmIdentityBatch`: retirement, competing claims, redirects, grammar, fences) is the proof,
 // and the consumer (P17e) must run it for each candidate before projecting it as a public key; nothing here is a verified alias.
 async function readViewPage(after=null,limit=READ_CHUNK){
  const size=pageLimitOf(limit),cursor=pageCursorOf(after);
  const idRows=strictRowsOf((await removalAware(sql=>db.batch([db.prepare(sql(VIEW_PAGE_IDS_STATEMENT)).bind(cursor,size)])))?.[0]);
  const ids=idRows.map(r=>r.film_id);
  if(!ids.length)return {items:[],next:null};
  const keyRows=strictRowsOf((await db.batch([db.prepare(VIEW_PAGE_KEYS_STATEMENT).bind(JSON.stringify(ids))]))?.[0]);
  const keys=new Map(ids.map(id=>[id,{tmdb:[],lid:[]}]));
  for(const r of keyRows){const k=keys.get(r.film_id);if(!k)continue;if(r.scheme==='tmdb'&&/^[1-9]\d{0,11}$/.test(String(r.value)))k.tmdb.push('tmdb_'+r.value);else if(r.scheme==='letterboxd'&&text(String(r.value)))k.lid.push(String(r.value));}
  const facts=await readViewFacts(ids);
  return {items:ids.map(id=>({filmId:id,facts:facts[id],candidateKeys:keys.get(id)})),next:ids.length===size?ids[ids.length-1]:null};
 }

 // The whole current picture of one Film: pointer, the exact version, the generation it is bound to AND the independent current usable generation, assessment, both bases of each owner,
 // the retention window of lineage, retry state and the first page of reconciliation rows.
 async function readFilm(filmId,{history=HISTORY_WINDOW}={}){
  const current=(await readCurrent([filmId]))[filmId];
  if(current.state==='unknown'||current.state==='unknown_film'||current.state==='redirected')return {filmId,current};
  try{
   const out={filmId,current};
   if(current.state==='present'){
    out.version=await readVersion(filmId,current.versionId);
    if(out.version.state!=='present')return {filmId,current:{state:'unknown',reason:'pointer_names_unreadable_version'}};
    out.boundGeneration=await readGeneration(filmId,current.boundGenerationId);
    out.currentGeneration=current.currentGenerationId?await readGeneration(filmId,current.currentGenerationId):null;
    out.assessment=out.version.assessment;
    out.basis={version:out.version.basis,boundGeneration:out.boundGeneration.state==='present'?out.boundGeneration.basis:null,currentGeneration:out.currentGeneration?.state==='present'?out.currentGeneration.basis:null};
   }else if(current.state==='conflict'&&current.currentGenerationId){
    out.currentGeneration=await readGeneration(filmId,current.currentGenerationId);
   }
   out.lineage=await readLineage(filmId,{limit:history});
   out.retry=(await readRetry([filmId]))[filmId];
   out.reconciliation=await readReconciliation(filmId);
   return out;
  }catch(error){if(isBudgetError(error))throw error;return {filmId,current:{state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)}};}
 }

 // P17b (AIR-918): the BOUNDED addressed state of ONE Film for an ordinary per-Film consumer. ONE D1 batch of five keyed statements (the film, redirect and pointer rows of `readCurrent`, the version by the pointer, the
 // generations by the pointer), so the pointer, the exact version and both generations are one coherent observation. No lineage window, retry row, reconciliation page, assessment or basis; the content body is read
 // for the current generation only. The version payload and the current content are verified exactly as every other read verifies them (digest, canonical identity, hash); a failure of the CURRENT generation evidence
 // withdraws that fact alone (`fingerprintProblem`), never the prediction, and a failure of the version withdraws the Film state (`unknown`). `cost` reports the statements and the octets actually materialized.
 // A Film without a pointer is `absent`: a generation occurrence recorded before any version is evidence, never a current generation guessed from history.
 const OCTETS=new TextEncoder();
 const rowOctets=rows=>rows.reduce((sum,row)=>sum+Object.values(row).reduce((inner,value)=>inner+(value==null?0:typeof value==='string'?OCTETS.encode(value).length:8),0),0);
 async function readState(filmId){
  if(!text(filmId)||!filmId.startsWith('film:'))return {filmId,current:{state:'unknown_film',reason:'not_a_film_id'}};
  let batch;
  try{
   const json=JSON.stringify([filmId]);
   batch=await removalAware(sql=>batchRead([[sql(PRESENTED_FILMS_SQL),[json]],[READ_STATEMENTS.redirects,[json]],[READ_STATEMENTS.pointers,[json]],[READ_STATEMENTS.stateVersion,[STATE_PAYLOAD_BYTES,filmId]],[READ_STATEMENTS.stateGenerations,[STATE_PAYLOAD_BYTES,STATE_PAYLOAD_BYTES,STATE_PAYLOAD_BYTES,STATE_PAYLOAD_BYTES,filmId]]]));
  }catch(error){if(isBudgetError(error))throw error;return {filmId,current:{state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)}};}
  const [films,redirects,pointers,versions,generations]=batch;
  // The cost is what was actually materialized (UTF-8 octets of the returned rows); `allowance` is the bound of one stored body and `observedBodyOctets` the octets the stored bodies really hold, reported even when a body was not read.
  const observed=(versions[0]?.payload_bytes??0)+Math.max(0,...generations.map(g=>(Number(g.features_bytes)||0)+(Number(g.evidence_json_bytes)||0)+(Number(g.produced_fields_json_bytes)||0)+(Number(g.legacy_record_json_bytes)||0)));
  const cost={statements:5,octets:rowOctets(films)+rowOctets(redirects)+rowOctets(pointers)+rowOctets(versions)+rowOctets(generations),allowance:STATE_PAYLOAD_BYTES,observedBodyOctets:observed};
  if(redirects.length)return {filmId,current:{state:'redirected',to:redirects[0].to_film_id},cost};
  if(!films.length)return {filmId,current:{state:'unknown_film',reason:'no_film_row'},cost};
  if(Number(films[0].live)===0)return {filmId,current:{state:'unknown_film',reason:'film_removed'},cost};
  if(!pointers.length)return {filmId,current:{state:'absent'},cost};
  const current=outcomeOf(pointers[0]);
  const out={filmId,current,version:null,boundGeneration:null,currentGeneration:null,cost};
  const unknown=(reason,detail)=>({filmId,current:{state:'unknown',reason,...(detail?{detail}:{})},cost});
  try{
   if(current.state==='present'){
    const row=versions[0];
    if(!row)return unknown('pointer_names_unreadable_version');
    // A body above the allowance is a typed resource answer (never truncated, never read): the Film state is unavailable, not absent.
    if(row.payload_json==null)return unknown('payload_too_large',row.payload_bytes+' > '+STATE_PAYLOAD_BYTES);
    if(sha256Hex(row.payload_json)!==row.payload_sha256)return unknown('payload_digest_mismatch');
    const payload=JSON.parse(row.payload_json);
    if(versionIdOf(payload)!==row.version_id)return unknown('version_identity_mismatch');
    out.version={state:'present',versionId:row.version_id,payload};
    const bound=generations.find(g=>Number(g.is_bound)===1);
    if(!bound)return unknown('bound_generation_unreadable');
    out.boundGeneration={state:'present',row:bound};
   }
   if(current.currentGenerationId){
    // The CURRENT generation is independent evidence: a missing row or an unreadable body withdraws the current fingerprint alone, never the exact version and its bound generation.
    const row=generations.find(g=>Number(g.is_current)===1);
    if(!row)out.currentGeneration={state:'missing',reason:'current_generation_unreadable'};
    else{
     const content={fingerprint_hash:row.content_hash,content_sha256:row.content_sha256,features_json:row.features_json};
     const problem=row.features_json==null?(row.features_bytes!=null&&Number(row.features_bytes)>STATE_PAYLOAD_BYTES?'content_too_large':'content_integrity'):contentRowProblem(content)?'content_integrity':null;
     out.currentGeneration={state:'present',row,invalidated:row.invalidated_at!==null,content,contentProblem:problem};
    }
   }
   return out;
  }catch(error){if(isBudgetError(error))throw error;return {filmId,current:{state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)},cost};}
 }

 async function readVersion(filmId,versionId){
  try{
   const row=await one(READ_STATEMENTS.version,[filmId,versionId]);
   if(!row)return {state:'absent'};
   const [assessment,basis]=await Promise.all([one(READ_STATEMENTS.assessment,[filmId,versionId]),many(READ_STATEMENTS.basisOfVersion,[filmId,versionId])]);
   // the payload is evidence: its digest is verified on every read, a mismatch is `unknown`, never silently served
   if(sha256Hex(row.payload_json)!==row.payload_sha256)return {state:'unknown',reason:'payload_digest_mismatch'};
   const payload=JSON.parse(row.payload_json);
   if(versionIdOf(payload)!==row.version_id)return {state:'unknown',reason:'version_identity_mismatch'};
   return {state:'present',filmId,versionId,row,payload,assessment:assessment?JSON.parse(assessment.assessment_json):null,basis:basisMap(basis)};
  }catch(error){if(isBudgetError(error))throw error;return {state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)};}
 }
 async function readGeneration(filmId,eventId){
  try{
   const row=await one(READ_STATEMENTS.generation,[filmId,eventId]);
   if(!row)return {state:'absent'};
   const [content,basis]=await Promise.all([one(READ_STATEMENTS.content,[filmId,row.fingerprint_hash]),many(READ_STATEMENTS.basisOfGeneration,[filmId,eventId])]);
   if(contentRowProblem(content))return {state:'unknown',reason:'content_integrity'};
   return {state:'present',filmId,eventId,row,invalidated:row.invalidated_at!==null,content,basis:basisMap(basis)};
  }catch(error){if(isBudgetError(error))throw error;return {state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)};}
 }
 async function readGenerationsByContent(filmId,fingerprintHash){return many(READ_STATEMENTS.generationsByContent,[filmId,fingerprintHash]);}
 // The history a reader returns is the existing retention window (80 newest); `total` counts every evidence row, which is never deleted.
 async function readLineage(filmId,{limit=HISTORY_WINDOW}={}){
  const [rows,total]=await Promise.all([many(READ_STATEMENTS.lineage,[filmId,limit]),one(READ_STATEMENTS.lineageCount,[filmId])]);
  return {window:limit,total:total?.n??0,rows};
 }
 // One batch (rows + evidence count). `tokensOnly` selects the identity projection of the recheck.
 // The history read of the retention window, bounded in the statement by the byte allowance `maxBytes` (rows, the bounded probe included). Returns the rows that fit, the probe (`total` entries, at most window + 1),
 // the octets actually materialized and `truncated` when the allowance cut the window short (the caller answers `over_cap`, never a shorter history).
 const PROBE_ENTRY_OCTETS=64;
 const octetsOf=rows=>rows.reduce((sum,row)=>sum+(Number(row.rb)||0),0);
 const plain=rows=>rows.map(({rb,run,total_rows,...rest})=>rest);
 async function readLineageFacts(filmId,{limit=HISTORY_WINDOW,detailMaxBytes=2000,tokensOnly=false,maxBytes=2**31}={}){
  const reserve=(limit+1)*PROBE_ENTRY_OCTETS,allowance=Math.max(0,maxBytes-reserve);
  const [rows,probe,narrative=[]]=await batchRead([tokensOnly?[READ_STATEMENTS.lineageTokens,[filmId,limit,allowance]]:[READ_STATEMENTS.lineageFacts,[detailMaxBytes,filmId,limit,allowance]],[READ_STATEMENTS.lineageCountBounded,[filmId,limit+1]],...(tokensOnly?[]:[[READ_STATEMENTS.currentNarrative,[filmId]]])]);
  const total=probe.length,matched=rows.length?Number(rows[0].total_rows):Math.min(limit,total);
  const probeOctets=probe.reduce((sum,row)=>sum+new TextEncoder().encode(String(row.version_id)).length,0);
  return {window:limit,total,more:total>limit,rows:plain(rows),currentNarrative:narrative[0]??null,bytes:octetsOf(rows)+probeOctets+rowOctets(narrative),truncated:rows.length<Math.min(limit,Math.max(total,matched))};
 }
 async function readGenerationFacts(filmId,eventIds,{tokensOnly=false,producedFieldsMaxBytes=1000,maxBytes=2**31}={}){
  const ids=[...new Set((eventIds||[]).filter(id=>typeof id==='string'&&id))];
  if(!ids.length)return {rows:[],bytes:0,truncated:false};
  const json=JSON.stringify(ids);
  const [rows,count]=await batchRead([tokensOnly?[READ_STATEMENTS.generationTokens,[filmId,json,Math.max(0,maxBytes)]]:[READ_STATEMENTS.generationFacts,[producedFieldsMaxBytes,filmId,json,Math.max(0,maxBytes)]],[READ_STATEMENTS.generationCount,[filmId,json]]]);
  return {rows:plain(rows),bytes:octetsOf(rows),truncated:rows.length<Number(count[0]?.n??0)};
 }
 // The rows the terminal Event names: the Films' years and, per `[filmId,versionId]` pair of this run, that immutable version's rating and assessment.
 async function readEventFacts(filmIds,pairs){
  const years=await many('SELECT film_id,year FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))',[JSON.stringify(filmIds)]);
  const versions=pairs.length?await many("SELECT v.film_id,v.predicted_rating,a.assessment_json FROM json_each(?) j CROSS JOIN film_prediction_version v ON v.film_id=json_extract(j.value,'$[0]') AND v.version_id=json_extract(j.value,'$[1]') LEFT JOIN film_prediction_assessment a ON a.film_id=v.film_id AND a.version_id=v.version_id",[JSON.stringify(pairs)]):[];
  const originals=new Map((await many('SELECT id,original_title FROM film WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(filmIds)])).map(row=>[row.id,row.original_title]));
  return {years,versions,originals};
 }
 async function readRetry(filmIds){
  const out=Object.create(null);
  for(const id of filmIds)out[id]={state:'absent'};
  for(const chunk of chunksOf([...new Set(filmIds)])){
   try{for(const row of await many(READ_STATEMENTS.retry,[JSON.stringify(chunk)]))out[row.film_id]={state:'present',row};}
   catch(error){if(isBudgetError(error))throw error;for(const id of chunk)out[id]={state:'unknown',reason:'read_failed'};}
  }
  return out;
 }
 async function readReconciliation(filmId,{after=null,limit=RECONCILIATION_PAGE}={}){
  const [key,ref]=after?[after.historicalKey,after.versionRef]:['',''];
  const rows=await many(READ_STATEMENTS.reconciliation,[filmId,key,key,ref,limit]);
  const last=rows[rows.length-1];
  return {rows,next:rows.length===limit?{historicalKey:last.historical_key,versionRef:last.version_ref}:null};
 }

 // ------------------------------------------------------------------ the shared commit path
 async function commit(statements,{filmId,expected=null,generations=[],stage=null}){
  const problem=budgetProblem(statements);
  if(problem)return refuse('payload_too_large',problem);
  try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));return null;}
  catch(error){return classify(error,{filmId,expected,generations,stage});}
 }
 // The batch is atomic, so a failed statement left nothing behind; what failed is read back. A CAS failure is told apart by the facts the guards compare.
 async function classify(error,{filmId,expected,generations,stage}){
  const message=String(error?.message||error);
  if(/CHECK constraint failed: ok = 1/.test(message)){
   if(filmId){
    const current=(await readCurrent([filmId]))[filmId];
    if(current.state==='redirected'||current.state==='unknown_film')return refuse('stale_owner',current.state);
    if(current.state==='unknown')return refuse('unavailable','read_after_refusal_failed');
    if(expected&&!same(expectedFromOutcome(current),expected))return refuse('pointer_moved',current.state);
    try{
     // a generation the write relies on stopped being usable between the pre-read and the batch
     for(const eventId of generations){const row=await one(READ_STATEMENTS.generation,[filmId,eventId]);if(!row||row.invalidated_at!==null)return refuse('binding_mismatch','generation_invalidated');}
     // the staged row the commit had to settle is no longer exactly that row
     if(stage){const row=await one('SELECT 1 AS n FROM prediction_batch_stage WHERE film_id=? AND item_digest=? AND held_by_run_id IS ?',[stage.filmId,stage.itemDigest,stage.heldByRunId]);if(!row)return refuse('stage_changed','the staged item is missing or changed');}
    }catch{return refuse('unavailable','read_after_refusal_failed');}
   }
   return refuse('fence_lost');
  }
  if(/UNIQUE constraint failed|PRIMARY KEY/i.test(message))return refuse('concurrent_commit',message.slice(0,160));
  if(/film_prediction_immutable|constraint failed|FOREIGN KEY/i.test(message))return refuse('constraint_violation',message.slice(0,160));
  return refuse('unavailable',message.slice(0,160));
 }

 // ------------------------------------------------------------------ generation and content
 // Validates and shapes one NEW generation occurrence of a Film (origin `submit`); the content row is deduplicated by hash, the occurrence never is.
 function generationShape(filmId,g,at){
  if(!g||!text(g.runId)||g.runId.length>100||!text(g.inputDigest)||g.inputDigest.length>128)return {problem:'generation_submit_identity_required'};
  const discriminator=g.discriminator??0;
  if(!integer(discriminator))return {problem:'generation_discriminator_invalid'};
  const content=fingerprintProblem(g);
  if(content)return {problem:content};
  if(JSON.parse(g.featuresJson).fingerprintSchemaVersion!==g.schemaVersion)return {problem:'fingerprint_schema_mismatch'};
  if(!integer(g.schemaVersion,1)||!integer(g.promptVersion,1))return {problem:'generation_versions_invalid'};
  if(!PRODUCED.includes(g.produced)||!iso(g.generatedAt))return {problem:'generation_provenance_invalid'};
  if(g.produced==='partial'&&!Array.isArray(g.producedFields))return {problem:'generation_partial_needs_fields'};
  if(g.produced==='generated'&&g.producedFields!=null)return {problem:'generation_fields_only_when_partial'};
  if(g.evidence!=null&&(typeof g.evidence!=='object'||Array.isArray(g.evidence)))return {problem:'generation_json_invalid'};
  const eventId=generationEventIdOf({runId:g.runId,filmId,inputDigest:g.inputDigest,discriminator});
  if(eventId.length>300)return {problem:'generation_event_id_too_long'};
  return {eventId,discriminator,row:{
   film_id:filmId,generation_event_id:eventId,fingerprint_hash:g.fingerprintHash,schema_version:g.schemaVersion,prompt_version:g.promptVersion,prompt_version_source:'recorded',origin:'submit',run_id:g.runId,input_digest:g.inputDigest,discriminator,
   produced:g.produced,produced_fields_json:g.produced==='partial'?JSON.stringify(g.producedFields):null,generated_at:g.generatedAt,legacy_record_json:null,evidence_json:g.evidence==null?null:canonicalJson(g.evidence),invalidated_at:null,created_at:at}};
 }
 const generationInsert=row=>['INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,run_id,input_digest,discriminator,produced,produced_fields_json,generated_at,legacy_record_json,evidence_json,invalidated_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  [row.film_id,row.generation_event_id,row.fingerprint_hash,row.schema_version,row.prompt_version,row.prompt_version_source,row.origin,row.run_id,row.input_digest,row.discriminator,row.produced,row.produced_fields_json,row.generated_at,row.legacy_record_json,row.evidence_json,row.invalidated_at,row.created_at]];
 const contentInsert=(filmId,g,at)=>['INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (?,?,?,?,?)',[filmId,g.fingerprintHash,g.featuresJson,g.contentSha256,at]];
 // every immutable caller-supplied field of the occurrence, the evidence map compared canonically; only created_at (storage time) and the one-way invalidated_at are excluded
 const evidenceKey=json=>{if(json==null)return null;try{return canonicalJson(JSON.parse(json));}catch{return '\u0000invalid';}};
 const sameGeneration=(stored,row)=>['generation_event_id','fingerprint_hash','schema_version','prompt_version','prompt_version_source','origin','run_id','input_digest','discriminator','produced','produced_fields_json','generated_at','legacy_record_json'].every(key=>(stored[key]??null)===(row[key]??null))&&evidenceKey(stored.evidence_json)===evidenceKey(row.evidence_json);

 // The basis columns of P3 (`persistedBasisOf` / `assertCommittable`), recorded as `generated_with` of exactly one owner. The state, digest and source coherence the schema enforces is checked here first.
 function basisShape(basis){
  if(!basis||typeof basis!=='object')return {problem:'basis_required'};
  if(BASIS_COLUMNS.some(column=>!(column in basis)))return {problem:'basis_columns_incomplete'};
  if(Number(basis.basis_version)!==BASIS_VERSION)return {problem:'basis_version_unsupported'};
  for(const name of ['year','runtime','synopsis','genres']){
   const state=basis[name+'_state'];
   if(!['present','missing','unknown'].includes(state)||(state==='present')!==(basis[name+'_digest']!=null)||(basis[name+'_digest']==null)!==(basis[name+'_digest_source']==null))return {problem:'basis_incoherent'};
   if(basis[name+'_digest']!=null&&!HEX64.test(basis[name+'_digest']))return {problem:'basis_incoherent'};
  }
  if(!['present','missing','unknown'].includes(basis.original_title_state)||(basis.original_title_state==='present')!==(basis.original_title!=null))return {problem:'basis_incoherent'};
  if(!['present','missing','unknown'].includes(basis.credits_state)||(basis.credits_state==='present')!==(basis.credits_signature!=null))return {problem:'basis_incoherent'};
  return {row:Object.fromEntries(BASIS_COLUMNS.map(column=>[column,basis[column]]))};
 }
 const basisInsert=(filmId,owner,columns,at)=>['INSERT INTO film_prediction_basis (film_id,version_id,generation_event_id,role,basis_status,observed_at,'+BASIS_COLUMNS.join(',')+',recorded_at) VALUES (?,?,?,?,?,?,'+BASIS_COLUMNS.map(()=>'?').join(',')+',?)',
  [filmId,owner.versionId??null,owner.generationEventId??null,'generated_with',null,null,...BASIS_COLUMNS.map(column=>columns[column]),at]];
 const sameBasis=(stored,columns)=>BASIS_COLUMNS.every(column=>(stored[column]??null)===(columns[column]??null));

 // One pre-read that serves a write: the owner (Film row and redirect), the pointer, and whatever stored rows the write would insert.
 async function preRead(filmId,{versionId=null,generation=null,generationRef=null,pointerGeneration=null}){
  const batch=[[READ_STATEMENTS.films,[JSON.stringify([filmId])]],[READ_STATEMENTS.redirects,[JSON.stringify([filmId])]],[READ_STATEMENTS.pointers,[JSON.stringify([filmId])]]];
  const slots={};
  const add=(name,sql,params)=>{slots[name]=batch.length;batch.push([sql,params]);};
  if(versionId){add('version',READ_STATEMENTS.version,[filmId,versionId]);add('assessment',READ_STATEMENTS.assessment,[filmId,versionId]);add('versionBasis',READ_STATEMENTS.basisOfVersion,[filmId,versionId]);}
  if(generation){
   add('generation',READ_STATEMENTS.generation,[filmId,generation.eventId]);
   add('replay',READ_STATEMENTS.generationReplay,[filmId,generation.row.run_id,generation.row.input_digest,generation.row.discriminator]);
   add('content',READ_STATEMENTS.content,[filmId,generation.row.fingerprint_hash]);
   add('generationBasis',READ_STATEMENTS.basisOfGeneration,[filmId,generation.eventId]);
  }
  if(generationRef)add('ref',READ_STATEMENTS.generation,[filmId,generationRef]);
  if(pointerGeneration)add('pointerGeneration',READ_STATEMENTS.generation,[filmId,pointerGeneration]);
  const out=await batchRead(batch);
  const redirect=out[1][0]??null,exists=out[0].length===1,pointerRow=out[2][0]??null;
  const get=name=>slots[name]===undefined?null:out[slots[name]];
  return {exists,redirect,pointer:pointerRow?outcomeOf(pointerRow):{state:'absent'},get};
 }
 // the identity and pointer gate common to every Film write; returns a refusal or the pointer outcome the write decides on
 function gate(filmId,expected,fence,stage,at,{run=true}={}){
  if(!text(filmId)||!filmId.startsWith('film:'))return {refusal:refuse('invalid_input','film_id')};
  const built=fenceOf(fence,{run});
  if(built.problem)return {refusal:refuse(built.problem,built.detail)};
  const staged=stageOf(filmId,stage,at);
  if(staged.problem)return {refusal:refuse('invalid_input',staged.problem)};
  const bad=expectedProblem(expected);
  if(bad)return {refusal:refuse('invalid_input',bad)};
  return {fence:built.statements,runId:built.runId,stage:staged,expected:normalizeExpected(expected)};
 }

 // ------------------------------------------------------------------ writes
 // Records one new fingerprint generation occurrence (and its content row) with its own `generated_with` basis. It moves the pointer's current usable generation when a pointer exists
 // (the version stays current: same content, a new occurrence), and writes no pointer when the Film has none yet (a pointer needs a version). The commit returns the event id to bind to.
 async function recordGeneration({filmId,expected:observed,generation,basis,fence,stage=null,now:at=stamp()}){
  const g=gate(filmId,observed,fence,stage,at);
  if(g.refusal)return g.refusal;
  const expected=g.expected;
  const shape=generationShape(filmId,generation,at);
  if(shape.problem)return refuse('invalid_input',shape.problem);
  const basisOut=basisShape(basis);
  if(basisOut.problem)return refuse('invalid_input',basisOut.problem);
  let read;
  try{read=await preRead(filmId,{generation:shape});}catch(error){return refuse('unavailable','pre_read_failed');}
  const stale=ownerRefusal(read,expected);
  if(stale)return stale;
  const stored=read.get('generation')[0]??null,replay=read.get('replay')[0]??null,content=read.get('content')[0]??null,basisRows=read.get('generationBasis');
  const statements=[...g.fence,ownerCas(filmId),pointerCas(filmId,expected)];
  if(content&&(content.features_json!==generation.featuresJson||content.content_sha256!==generation.contentSha256))return refuse('idempotency_collision','fingerprint_content');
  if(stored||replay){
   const found=stored??replay;
   if(found.generation_event_id!==shape.eventId||!sameGeneration(found,shape.row))return refuse('idempotency_collision','generation');
   const storedBasis=basisRows.find(row=>row.role==='generated_with');
   if(!storedBasis||!sameBasis(storedBasis,basisOut.row))return refuse('idempotency_collision','generation_basis');
   return {ok:true,outcome:'replay',wrote:false,filmId,generationEventId:found.generation_event_id};
  }
  if(shape.row.run_id!==g.runId)return refuse('fence_run_mismatch','generation_run');
  if(!content)statements.push(contentInsert(filmId,generation,at));
  else statements.push(cas('SELECT COUNT(*) FROM film_prediction_fingerprint WHERE film_id=? AND fingerprint_hash=? AND content_sha256=?',[filmId,generation.fingerprintHash,generation.contentSha256]));
  statements.push(generationInsert(shape.row),basisInsert(filmId,{generationEventId:shape.eventId},basisOut.row,at));
  if(expected.state!=='absent'){
   statements.push(['UPDATE film_prediction_pointer SET current_fingerprint_generation_id=?,updated_at=? WHERE film_id=?',[shape.eventId,at,filmId]],cas('changes()'));
  }
  statements.push(...g.stage.statements);
  const refusal=await commit(statements,{filmId,expected,stage:g.stage.key});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId,generationEventId:shape.eventId};
 }

 // One guarded batch per committed Film: version, its optional assessment, its `generated_with` basis, the (new or referenced) generation, the pointer move, the lineage row of the replaced version,
 // the retry row delete and the caller's staged-row delete. Either all of it commits or none of it.
 async function commitVersion({filmId,expected:observed,version,generation=null,generationRef=null,basis,generationBasis=null,assessment=null,lineageReason='superseded',lineageDetail=null,fence,stage=null,now:at=stamp()}){
  const g=gate(filmId,observed,fence,stage,at);
  if(g.refusal)return g.refusal;
  const expected=g.expected;
  if(!version||!HEX64.test(version.versionId||'')||!text(version.payloadJson)||!HEX64.test(version.profileHash||''))return refuse('invalid_input','version');
  if(!(version.predictedRating>=0.5&&version.predictedRating<=5&&version.predictedRating*2===Math.round(version.predictedRating*2))||!(version.probability4Plus>=0&&version.probability4Plus<=1)||!CONFIDENCE.includes(version.confidence)||!integer(version.profileVersion,1)||!integer(version.predictionPromptVersion,1))return refuse('invalid_input','version_outcome');
  if(version.runId!=null&&(!text(version.runId)||version.runId.length>100))return refuse('invalid_input','version_run_id');
  if(version.generatedAt!=null&&!iso(version.generatedAt))return refuse('invalid_input','version_generated_at');
  if(!!generation===!!generationRef)return refuse('invalid_input','exactly_one_of_generation_or_generationRef');
  if(!LINEAGE_REASONS.includes(lineageReason))return refuse('invalid_input','lineage_reason');
  let payload;try{payload=JSON.parse(version.payloadJson);if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new Error('object');}catch{return refuse('invalid_input','payload_json');}
  const payloadSha=sha256Hex(version.payloadJson);
  if(version.payloadSha256!=null&&version.payloadSha256!==payloadSha)return refuse('payload_digest_mismatch');
  // the version identity and the duplicated outcome columns are facts of the canonical payload, never claims
  const identity=versionIdentityProblem(version,payload);
  if(identity)return refuse(identity==='version_identity_mismatch'?'version_identity_mismatch':'invalid_input',identity);
  let assessmentJson=null;
  if(assessment!=null){assessmentJson=typeof assessment==='string'?assessment:JSON.stringify(assessment);try{JSON.parse(assessmentJson);}catch{return refuse('invalid_input','assessment_json');}if(bytesOf(assessmentJson)<2||bytesOf(assessmentJson)>3000)return refuse('invalid_input','assessment_bytes');}
  const versionBasis=basisShape(basis);
  if(versionBasis.problem)return refuse('invalid_input',versionBasis.problem);
  let shape=null,generationBasisOut=null;
  if(generation){
   shape=generationShape(filmId,generation,at);
   if(shape.problem)return refuse('invalid_input',shape.problem);
   generationBasisOut=basisShape(generationBasis);
   if(generationBasisOut.problem)return refuse('invalid_input',generationBasisOut.problem);
  }else if(!text(generationRef))return refuse('invalid_input','generationRef');
  let read;
  const pointerGeneration=expected.state==='absent'?null:expected.currentGenerationId;   // a conflict pointer keeps its independent generation too
  try{read=await preRead(filmId,{versionId:version.versionId,generation:shape,generationRef,pointerGeneration});}catch(error){return refuse('unavailable','pre_read_failed');}
  const stale=ownerRefusal(read,expected);
  if(stale)return stale;
  // ---- the generation this version is bound to
  let bound;   // {eventId,hash,schema}
  const statements=[...g.fence,ownerCas(filmId),pointerCas(filmId,expected)];
  const relied=[];   // generations the batch relies on to be usable at commit time
  let newGeneration=false;
  const storedVersion=read.get('version')[0]??null,historical=storedVersion!==null;   // a stored version is only ever an exact replay: no new binding is written for it
  if(generation){
   const stored=read.get('generation')[0]??null,replay=read.get('replay')[0]??null,content=read.get('content')[0]??null,basisRows=read.get('generationBasis');
   if(content&&(content.features_json!==generation.featuresJson||content.content_sha256!==generation.contentSha256))return refuse('idempotency_collision','fingerprint_content');
   const found=stored??replay;
   if(found){
    if(found.generation_event_id!==shape.eventId||!sameGeneration(found,shape.row))return refuse('idempotency_collision','generation');
    const storedBasis=basisRows.find(row=>row.role==='generated_with');
    if(!storedBasis||!sameBasis(storedBasis,generationBasisOut.row))return refuse('idempotency_collision','generation_basis');
    // an exact replay of the occurrence is historical evidence; a NEW version binds only to a still usable one, checked here and again inside the batch
    if(found.invalidated_at!==null&&!historical)return refuse('binding_mismatch','generation_invalidated');
    relied.push(found.generation_event_id);
    statements.push(cas('SELECT COUNT(*) FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id=? AND fingerprint_hash=? AND schema_version=? AND invalidated_at IS NULL',[filmId,found.generation_event_id,found.fingerprint_hash,found.schema_version]));
   }else{
    if(shape.row.run_id!==g.runId)return refuse('fence_run_mismatch','generation_run');
    newGeneration=true;
    statements.push(content?cas('SELECT COUNT(*) FROM film_prediction_fingerprint WHERE film_id=? AND fingerprint_hash=? AND content_sha256=?',[filmId,generation.fingerprintHash,generation.contentSha256]):contentInsert(filmId,generation,at),generationInsert(shape.row),basisInsert(filmId,{generationEventId:shape.eventId},generationBasisOut.row,at));
   }
   bound={eventId:shape.eventId,hash:shape.row.fingerprint_hash,schema:shape.row.schema_version};
  }else{
   const ref=read.get('ref')[0]??null;
   if(!ref)return refuse('binding_mismatch','generation_not_found_for_film');
   if(ref.invalidated_at!==null&&!historical)return refuse('binding_mismatch','generation_invalidated');
   bound={eventId:ref.generation_event_id,hash:ref.fingerprint_hash,schema:ref.schema_version};
   relied.push(ref.generation_event_id);
   statements.push(cas('SELECT COUNT(*) FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id=? AND fingerprint_hash=? AND schema_version=? AND invalidated_at IS NULL',[filmId,bound.eventId,bound.hash,bound.schema]));
  }
  // ---- the version binds to exactly this Film and this generation, and a NEW version is issued by the run whose lease fences the write (a historical generation of another run may be referenced)
  const binding=payloadBindingProblem(payload,filmId,bound);
  if(binding)return refuse('binding_mismatch',binding);
  if(!historical&&version.runId!==g.runId)return refuse('fence_run_mismatch','version_run');
  // ---- the version, exact replay or collision
  const versionRow={film_id:filmId,version_id:version.versionId,predicted_rating:version.predictedRating,probability_4plus:version.probability4Plus,confidence:version.confidence,profile_version:version.profileVersion,profile_hash:version.profileHash,prediction_prompt_version:version.predictionPromptVersion,run_id:version.runId??null,generated_at:version.generatedAt??null,bound_fingerprint_generation_id:bound.eventId,bound_fingerprint_hash:bound.hash,bound_fingerprint_schema_version:bound.schema,payload_json:version.payloadJson,payload_sha256:payloadSha};
  if(storedVersion){
   if(!Object.keys(versionRow).every(key=>storedVersion[key]===versionRow[key]))return refuse('idempotency_collision','version');
   const storedBasis=read.get('versionBasis').find(row=>row.role==='generated_with'),storedAssessment=read.get('assessment')[0]??null;
   if(!storedBasis||!sameBasis(storedBasis,versionBasis.row)||(storedAssessment?storedAssessment.assessment_json:null)!==assessmentJson)return refuse('idempotency_collision','version_children');
   if(expected.state==='present'&&expected.versionId===version.versionId&&read.pointer.state==='present'&&read.pointer.versionId===version.versionId&&!newGeneration)return {ok:true,outcome:'replay',wrote:false,filmId,versionId:version.versionId,generationEventId:bound.eventId};
   return refuse('version_exists_not_current','a stored version becomes current only through the reconciler (P4)');
  }
  statements.push(['INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [filmId,version.versionId,versionRow.predicted_rating,versionRow.probability_4plus,versionRow.confidence,versionRow.profile_version,versionRow.profile_hash,versionRow.prediction_prompt_version,versionRow.run_id,versionRow.generated_at,bound.eventId,bound.hash,bound.schema,versionRow.payload_json,payloadSha,at]]);
  if(assessmentJson!==null)statements.push(['INSERT INTO film_prediction_assessment (film_id,version_id,assessment_json,created_at) VALUES (?,?,?,?)',[filmId,version.versionId,assessmentJson,at]]);
  statements.push(basisInsert(filmId,{versionId:version.versionId},versionBasis.row,at));
  // ---- the pointer: the version moves; the current usable generation is the new occurrence, or the independent one the pointer already names while it is still usable
  const previousGeneration=read.get('pointerGeneration')?.[0]??null;
  const keepPointerGeneration=!newGeneration&&previousGeneration&&previousGeneration.invalidated_at===null&&previousGeneration.fingerprint_hash===bound.hash;
  const currentGeneration=keepPointerGeneration?previousGeneration.generation_event_id:bound.eventId;
  if(keepPointerGeneration){
   // the retained independent generation was chosen from the pre-read: it must still be usable when the batch runs
   relied.push(previousGeneration.generation_event_id);
   statements.push(cas('SELECT COUNT(*) FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id=? AND fingerprint_hash=? AND invalidated_at IS NULL',[filmId,previousGeneration.generation_event_id,previousGeneration.fingerprint_hash]));
  }
  if(expected.state==='absent')statements.push(["INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,reason,updated_at) VALUES (?,'present',?,?,NULL,?)",[filmId,version.versionId,currentGeneration,at]]);
  else{
   statements.push(["UPDATE film_prediction_pointer SET state='present',version_id=?,current_fingerprint_generation_id=?,reason=NULL,updated_at=? WHERE film_id=?",[version.versionId,currentGeneration,at,filmId]],cas('changes()'));
   if(expected.state==='present')statements.push(['INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason,detail_json) VALUES (?,?,?,?,?)',[filmId,expected.versionId,at,lineageReason,lineageDetail==null?null:JSON.stringify(lineageDetail)]]);
  }
  statements.push(['DELETE FROM film_prediction_retry WHERE film_id=?',[filmId]],...g.stage.statements);
  const refusal=await commit(statements,{filmId,expected,generations:relied,stage:g.stage.key});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId,versionId:version.versionId,generationEventId:bound.eventId,currentGenerationId:currentGeneration,replacedVersionId:expected.state==='present'?expected.versionId:null};
 }

 // One-way invalidation of one occurrence (the only attribute mutation of evidence). Replaying it keeps the first timestamp. The content row and every other occurrence are untouched.
 async function invalidateGeneration({filmId,eventId,fence,now:at=stamp()}){
  if(!text(filmId)||!filmId.startsWith('film:')||!text(eventId)||!iso(at))return refuse('invalid_input','invalidate');
  const built=fenceOf(fence,{run:false});if(built.problem)return refuse(built.problem,built.detail);
  let read;try{read=await preRead(filmId,{generationRef:eventId});}catch{return refuse('unavailable','pre_read_failed');}
  const stale=ownerRefusal(read,null);if(stale)return stale;
  const row=read.get('ref')[0]??null;
  if(!row)return refuse('generation_not_found');
  if(row.invalidated_at!==null)return {ok:true,outcome:'replay',wrote:false,filmId,eventId,invalidatedAt:row.invalidated_at};
  const refusal=await commit([...built.statements,ownerCas(filmId),['UPDATE film_prediction_fingerprint_generation SET invalidated_at=? WHERE film_id=? AND generation_event_id=? AND invalidated_at IS NULL',[at,filmId,eventId]],cas('changes()')],{filmId});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId,eventId,invalidatedAt:at};
 }

 // The pointer becomes `conflict` (current unknown, with its reason); the replaced version is kept as lineage `conflict_evidence`. Other candidates are appended by `appendLineage`.
 async function markConflict({filmId,expected:observed,reason,lineageDetail=null,fence,now:at=stamp()}){
  const g=gate(filmId,observed,fence,null,at,{run:false});
  if(g.refusal)return g.refusal;
  const expected=g.expected;
  if(!text(reason)||reason.length>200)return refuse('invalid_input','reason');
  if(expected.state==='conflict')return refuse('invalid_input','already_conflict');
  let read;try{read=await preRead(filmId,{pointerGeneration:expected.state==='present'?expected.currentGenerationId:null});}catch{return refuse('unavailable','pre_read_failed');}
  const stale=ownerRefusal(read,expected);if(stale)return stale;
  const statements=[...g.fence,ownerCas(filmId),pointerCas(filmId,expected)];
  const keep=expected.state==='present'?expected.currentGenerationId:null;
  if(expected.state==='absent')statements.push(["INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,reason,updated_at) VALUES (?,'conflict',NULL,NULL,?,?)",[filmId,reason,at]]);
  else statements.push(["UPDATE film_prediction_pointer SET state='conflict',version_id=NULL,current_fingerprint_generation_id=?,reason=?,updated_at=? WHERE film_id=?",[keep,reason,at,filmId]],cas('changes()'),['INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason,detail_json) VALUES (?,?,?,?,?)',[filmId,expected.versionId,at,'conflict_evidence',lineageDetail==null?null:JSON.stringify(lineageDetail)]]);
  const refusal=await commit(statements,{filmId,expected});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId};
 }

 // Appends one lineage row for a stored version that is not current. Exact replay is reused; a different reason or detail for the same version is a collision.
 async function appendLineage({filmId,expected:observed,versionId,reason,detail=null,fence,now:at=stamp()}){
  const g=gate(filmId,observed,fence,null,at,{run:false});
  if(g.refusal)return g.refusal;
  const expected=g.expected;
  if(!HEX64.test(versionId||'')||!LINEAGE_REASONS.includes(reason))return refuse('invalid_input','lineage');
  if(expected.state==='present'&&expected.versionId===versionId)return refuse('invalid_input','version_is_current');
  let read;try{read=await preRead(filmId,{versionId});}catch{return refuse('unavailable','pre_read_failed');}
  const stale=ownerRefusal(read,expected);if(stale)return stale;
  if(!read.get('version')[0])return refuse('binding_mismatch','version_not_found_for_film');
  const existing=await one('SELECT reason,detail_json FROM film_prediction_lineage WHERE film_id=? AND version_id=?',[filmId,versionId]);
  const detailJson=detail==null?null:JSON.stringify(detail);
  if(existing)return existing.reason===reason&&existing.detail_json===detailJson?{ok:true,outcome:'replay',wrote:false,filmId,versionId}:refuse('idempotency_collision','lineage');
  const refusal=await commit([...g.fence,ownerCas(filmId),pointerCas(filmId,expected),['INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason,detail_json) VALUES (?,?,?,?,?)',[filmId,versionId,at,reason,detailJson]]],{filmId,expected});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId,versionId};
 }

 // Append-only reconciliation evidence for one Film (P4 and P8 decide the rows; this stores them). Every row is an exact replay or a new row; none is updated.
 async function recordReconciliation({filmId,expected:observed,rows,fence,now:at=stamp()}){
  const g=gate(filmId,observed,fence,null,at,{run:false});
  if(g.refusal)return g.refusal;
  const expected=g.expected;
  if(!Array.isArray(rows)||!rows.length)return refuse('invalid_input','rows');
  const shaped=[];
  for(const r of rows){
   if(!text(r?.historicalKey)||r.historicalKey.length>200||!text(r.versionRef)||r.versionRef.length>200||!['prediction','fingerprint'].includes(r.kind)||!['chosen_current','lineage','unproven'].includes(r.classification)||!text(r.reason)||r.reason.length>80||!integer(r.comparatorVersion,1))return refuse('invalid_input','reconciliation_row');
   if(r.contentHash!=null&&!HEX64.test(r.contentHash))return refuse('invalid_input','reconciliation_content_hash');
   if((r.kind==='prediction'&&r.generationEventId!=null)||(r.kind==='fingerprint'&&r.versionId!=null))return refuse('invalid_input','reconciliation_owner'); // the target is nullable: unproven evidence has no relational owner (never fabricated), a chosen row needs one (next check)
   if(r.classification==='chosen_current'&&r.versionId==null&&r.generationEventId==null)return refuse('invalid_input','reconciliation_chosen_needs_owner');
   let explanation;try{explanation=typeof r.explanation==='string'?r.explanation:JSON.stringify(r.explanation);JSON.parse(explanation);}catch{return refuse('invalid_input','reconciliation_explanation');}
   shaped.push({film_id:filmId,historical_key:r.historicalKey,version_ref:r.versionRef,kind:r.kind,content_hash:r.contentHash??null,source_object_key:r.sourceObjectKey??null,classification:r.classification,reason:r.reason,version_id:r.versionId??null,generation_event_id:r.generationEventId??null,comparator_version:r.comparatorVersion,explanation_json:explanation});
  }
  if(new Set(shaped.map(r=>r.historical_key+'\u0000'+r.version_ref)).size!==shaped.length)return refuse('invalid_input','duplicate_reconciliation_row');
  let read;try{read=await preRead(filmId,{});}catch{return refuse('unavailable','pre_read_failed');}
  const stale=ownerRefusal(read,expected);if(stale)return stale;
  const statements=[...g.fence,ownerCas(filmId),pointerCas(filmId,expected)];
  let fresh=0;
  for(const r of shaped){
   const stored=await one(READ_STATEMENTS.reconciliationExact,[filmId,r.historical_key,r.version_ref]);
   if(stored){
    if(!Object.keys(r).every(key=>stored[key]===r[key]))return refuse('idempotency_collision','reconciliation');
    continue;
   }
   fresh++;
   statements.push(['INSERT INTO film_prediction_reconciliation (film_id,historical_key,version_ref,kind,content_hash,source_object_key,classification,reason,version_id,generation_event_id,comparator_version,explanation_json,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [r.film_id,r.historical_key,r.version_ref,r.kind,r.content_hash,r.source_object_key,r.classification,r.reason,r.version_id,r.generation_event_id,r.comparator_version,r.explanation_json,at]]);
  }
  if(!fresh)return {ok:true,outcome:'replay',wrote:false,filmId,rows:0};
  const refusal=await commit(statements,{filmId,expected});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId,rows:fresh};
 }

 // Retry or hold control state (ADR 0152): the only mutable per-Film settle state. Saved under the fence; a successful commitVersion deletes it in its own batch.
 async function saveRetry({filmId,attempts,retryAt=null,failedAt,kind,lastRunId=null,validationSummary=null,expected:observed=null,observedRetry=null,fence,now:at=stamp()}){
  if(!text(filmId)||!filmId.startsWith('film:')||!integer(attempts,1)||(retryAt!=null&&!iso(retryAt))||!iso(failedAt)||!text(kind)||kind.length>80||(lastRunId!=null&&(!text(lastRunId)||lastRunId.length>100)))return refuse('invalid_input','retry');
  const built=fenceOf(fence,{run:true});if(built.problem)return refuse(built.problem,built.detail);
  let summary=null;if(validationSummary!=null){try{summary=typeof validationSummary==='string'?validationSummary:JSON.stringify(validationSummary);JSON.parse(summary);}catch{return refuse('invalid_input','retry_summary');}}
  let read;try{read=await preRead(filmId,{});}catch{return refuse('unavailable','pre_read_failed');}
  const stale=ownerRefusal(read,null);if(stale)return stale;
  // an optional pointer observation: a retry that is healed late must not outlive a success that moved the pointer meanwhile (the commit deletes the retry row in its own batch)
  let expected=null;
  if(observed!==null){const bad=expectedProblem(observed);if(bad)return refuse('invalid_input',bad);expected=normalizeExpected(observed);}
  const retryCas=observedRetry===null?[]:[observedRetry.state==='absent'?cas('SELECT NOT EXISTS (SELECT 1 FROM film_prediction_retry WHERE film_id=?)',[filmId]):cas('SELECT COUNT(*) FROM film_prediction_retry WHERE film_id=? AND attempts=? AND last_run_id IS ? AND updated_at=? AND retry_at IS ? AND kind=? AND failed_at=? AND validation_summary_json IS ?',[filmId,observedRetry.attempts,observedRetry.lastRunId??null,observedRetry.updatedAt,observedRetry.retryAt??null,observedRetry.kind,observedRetry.failedAt,observedRetry.validationSummary??null])];
  const refusal=await commit([...built.statements,ownerCas(filmId),...(expected?[pointerCas(filmId,expected)]:[]),...retryCas,['INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(film_id) DO UPDATE SET attempts=excluded.attempts,retry_at=excluded.retry_at,failed_at=excluded.failed_at,kind=excluded.kind,last_run_id=excluded.last_run_id,validation_summary_json=excluded.validation_summary_json,updated_at=excluded.updated_at',[filmId,attempts,retryAt,failedAt,kind,lastRunId,summary,at]]],{filmId,expected});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId};
 }
 async function clearRetry({filmId,fence}){
  if(!text(filmId)||!filmId.startsWith('film:'))return refuse('invalid_input','film_id');
  const built=fenceOf(fence,{run:true});if(built.problem)return refuse(built.problem,built.detail);
  const refusal=await commit([...built.statements,ownerCas(filmId),['DELETE FROM film_prediction_retry WHERE film_id=?',[filmId]]],{filmId});
  return refusal??{ok:true,outcome:'committed',wrote:true,filmId};
 }

 // ------------------------------------------------------------------ the D1-native profile (header plus bounded chunk rows, no R2 key)
 // A profile version is immutable: the same version with the same hash, digest, size and chunking is a replay, anything else is a collision. This writer writes `active` 0: only the
 // AIR-1192 owner switch and a publication on the switched store activate a record (src/prediction-profile-store.js).
 async function saveProfile({version,profileHash,body,lineage=null,fence,now:at=stamp()}){
  if(!integer(version,1)||!HEX64.test(profileHash||'')||!text(body))return refuse('invalid_input','profile');
  const built=fenceOf(fence,{run:false});if(built.problem)return refuse(built.problem,built.detail);
  const chunks=chunkText(body,PROFILE_CHUNK_BYTES),contentSha256=sha256Hex(body),total=bytesOf(body);
  let lineageJson=null;if(lineage!=null){try{lineageJson=typeof lineage==='string'?lineage:JSON.stringify(lineage);JSON.parse(lineageJson);}catch{return refuse('invalid_input','profile_lineage');}}
  let header;try{header=await one(READ_STATEMENTS.profileHeader,[version]);}catch{return refuse('unavailable','pre_read_failed');}
  if(header){
   // AIR-1192: once the store is switched the active record IS the authority the caller read; it is never rewritten and never a collision.
   if(header.active===1&&header.profile_hash===profileHash)return {ok:true,outcome:'replay',wrote:false,version};
   const sameHeader=header.profile_hash===profileHash&&header.content_sha256===contentSha256&&header.total_bytes===total&&header.chunk_count===chunks.length&&header.origin==='d1'&&(header.lineage_json??null)===lineageJson;
   return sameHeader?{ok:true,outcome:'replay',wrote:false,version}:refuse('idempotency_collision','profile_version');
  }
  const statements=[...built.statements,['INSERT INTO prediction_profile_record (version,profile_hash,origin,legacy_r2_key,content_sha256,total_bytes,chunk_count,lineage_json,active,created_at) VALUES (?,?,?,?,?,?,?,?,0,?)',[version,profileHash,'d1',null,contentSha256,total,chunks.length,lineageJson,at]],
   ...chunks.map((chunk,ordinal)=>['INSERT INTO prediction_profile_chunk (version,ordinal,chunk_text) VALUES (?,?,?)',[version,ordinal,chunk]])];
  const refusal=await commit(statements,{});
  return refusal??{ok:true,outcome:'committed',wrote:true,version,chunks:chunks.length,totalBytes:total};
 }
 // The roundtrip: header and chunks are read back and the body is returned only if its digest, size and chunk count equal the header (otherwise `unknown`, never a partial body).
 async function readProfile(version){
  try{
   const header=await one(READ_STATEMENTS.profileHeader,[version]);
   if(!header)return {state:'absent'};
   const chunks=await many(READ_STATEMENTS.profileChunks,[version]);
   const body=chunks.map(chunk=>chunk.chunk_text).join('');
   if(chunks.length!==header.chunk_count||chunks.some((chunk,index)=>chunk.ordinal!==index)||bytesOf(body)!==header.total_bytes||sha256Hex(body)!==header.content_sha256)return {state:'unknown',reason:'profile_integrity'};
   return {state:'present',version,profileHash:header.profile_hash,origin:header.origin,body,active:header.active===1,chunkCount:chunks.length,totalBytes:header.total_bytes,contentSha256:header.content_sha256,lineage:header.lineage_json==null?null:lineageWithoutPublication(JSON.parse(header.lineage_json))};
  }catch(error){if(isBudgetError(error))throw error;return {state:'unknown',reason:'read_failed',detail:String(error?.message||error).slice(0,160)};}
 }

 // ------------------------------------------------------------------ the lease-free historical import (AIR-922, ADR 0245 node P8 gap G1)
 // The retry or hold record of one Film as the typed ADR 0152 row. `undefined` leaves the stored row alone, `null` says the historical source holds none (a stored row is removed under a compare-and-swap on exactly
 // what was read), an object sets it. An ambiguous mapping (the comparator's `mapControlRecords` found differing records of several spellings) holds the WHOLE Film: no timestamp winner, nothing written.

 function recoveryOf(records,filmId,operationScope){
  // Recovery intents, cohorts and revisions keep their EXISTING family (0024: prediction_recovery_cohort / _intent / _revision, ADR 0245 decisions 2 and 8: film.id ownership, no new table here). A mapped record is validated
  // against the real 0024 constraints and carried with every fact, and the result is NEVER applied here: `deferred_not_applied` is an explicit integration blocker for the cutover closure. An absent source is
  // `not_supplied` and an incomplete one `incomplete`: neither is "none", only a supplied, complete, revisioned and empty mapping is `none_proven`.
  const rec=records.recovery;
  if(rec===undefined||rec===null)return recoveryResult({status:'not_supplied',blocker:'recovery_source_absent'});
  if(!plainObject(rec))return {refusal:refuse('invalid_input','recovery')};
  const mapped=Array.isArray(rec.mapped)?rec.mapped:[];
  if(mapped.some(item=>item?.filmId!==filmId))return {refusal:refuse('mixed_identity','recovery')};
  if(!(Number.isInteger(rec.revision)&&rec.revision>=0))return {refusal:refuse('invalid_input','recovery_revision_missing')};
  for(const item of mapped){
   if(!plainObject(item)||!Array.isArray(item.sourceKeys)||!item.sourceKeys.length||item.sourceKeys.some(key=>!text(key)))return {refusal:refuse('invalid_input','recovery_record')};
   const cohort=item.record?.cohort,intent=item.record?.intent;
   // the real 0024 constraints, column by column (cohort identity, scope, digests, count, lifecycle; intent storage spelling, tokens, lifecycle and the cohort's own mode and expiry)
   if(!plainObject(cohort)||!/^pr_[0-9a-f]{24}$/.test(cohort.cohortId||'')||!/^[A-Za-z0-9_-]{16,80}$/.test(cohort.idempotencyKey||'')||!HEX64.test(cohort.scopeHash||'')||!HEX64.test(cohort.requestDigest||'')||!RECOVERY_MODES.includes(cohort.mode)
    ||!Number.isInteger(cohort.filmCount)||cohort.filmCount<1||cohort.filmCount>50||!['active','cancelled'].includes(cohort.state)||!iso24(cohort.createdAt)||!iso24(cohort.expiresAt)||cohort.expiresAt<=cohort.createdAt
    ||(cohort.cancelledAt!=null&&!iso24(cohort.cancelledAt))||((cohort.state==='cancelled')!==(cohort.cancelledAt!=null)))return {refusal:refuse('invalid_input','recovery_cohort')};
   if(!plainObject(intent)||intent.cohortId!==cohort.cohortId||intent.canonicalFilmId!==filmId||(intent.filmId!=null&&!/^[A-Za-z0-9_-]{1,80}$/.test(intent.filmId))||intent.mode!==cohort.mode||!text(intent.predictionToken)||intent.predictionToken.length<3||intent.predictionToken.length>300
    ||(intent.fingerprintToken!=null&&(!text(intent.fingerprintToken)||intent.fingerprintToken.length<2||intent.fingerprintToken.length>200||intent.mode!=='fingerprint_and_prediction'))||(intent.tmdb!=null&&!/^[0-9]{1,12}$/.test(intent.tmdb))||(intent.lid!=null&&(!text(intent.lid)||intent.lid.length>40))
    ||!['active','settled','cancelled'].includes(intent.state)||!iso24(intent.createdAt)||!iso24(intent.expiresAt)||intent.expiresAt!==cohort.expiresAt||(intent.closedAt!=null&&!iso24(intent.closedAt))||((intent.state==='active')!==(intent.closedAt==null)))return {refusal:refuse('invalid_input','recovery_intent')};
  }
  // G4-A: at most ONE active intent per canonical Film (the historical spelling is provenance and may be absent for a canonical-only Film)
  const activeByFilm=new Set();
  for(const item of mapped){const intent=item.record.intent;if(intent.state==='active'){if(activeByFilm.has(intent.canonicalFilmId))return {refusal:refuse('invalid_input','recovery_intent_active_not_unique')};activeByFilm.add(intent.canonicalFilmId);}}
  // Evidence status, NEVER a baseline or closure receipt (G4 applies recovery): a supplied mapping needs the exact source scope (the pinned inventory digest it was read under) AND a complete, revisioned traversal; an empty mapping
  // is `none_proven` only when the source explicitly proved absence (`absenceProven`), otherwise the mapping is simply missing.
  // The scope must be the inventory observation of THIS verified operation (its token's pinned `source.inventoryDigest`), not merely a digest-shaped string: a mapping read under another observation, or withdrawn by a
  // failed closing observation (G3 `withdrawn`), is typed `unavailable` and carries no mapping, never `none_proven` or a mapping to apply.
  if(text(rec.withdrawn))return recoveryResult({status:'unavailable',blocker:'recovery_withdrawn',revision:rec.revision,sourceScope:null});
  if(HEX64.test(rec.sourceScope||'')&&rec.sourceScope!==operationScope)return recoveryResult({status:'unavailable',blocker:'recovery_scope_mismatch',revision:rec.revision,sourceScope:null});
  const scoped=HEX64.test(rec.sourceScope||''),complete=rec.complete===true&&scoped;
  const status=!complete?'incomplete':mapped.length?'deferred_not_applied':rec.absenceProven===true?'none_proven':'missing_mapping';
  const blocker=!scoped?'recovery_scope_missing':rec.complete!==true?'recovery_coverage_incomplete':mapped.length?'recovery_family_not_in_0064':rec.absenceProven===true?null:'recovery_mapping_missing';
  return recoveryResult({status,blocker,revision:rec.revision,mapped,sourceScope:scoped?rec.sourceScope:null});
 }
 // Read-only coverage proof of the mapped recovery records against the existing family. `covered_in_place`: every mapped cohort and intent is stored exactly, no other active intent of the Film exists (an unmapped or
 // second active alias is `conflict_fenced`, never settled by a timestamp) and the stored revision has not moved behind the pinned one. A missing row, a moved lifecycle or an unreadable family are typed and never covered.
 const RECOVERY_READ_MAX=50;
 const COHORT_FIELDS=[['cohortId','cohort_id'],['idempotencyKey','idempotency_key'],['scopeHash','scope_hash'],['requestDigest','request_digest'],['mode','mode'],['filmCount','film_count'],['createdAt','created_at'],['expiresAt','expires_at']];
 const INTENT_FIELDS=[['cohortId','cohort_id'],['filmId','film_id'],['canonicalFilmId','canonical_film_id'],['tmdb','tmdb'],['lid','lid'],['mode','mode'],['predictionToken','prediction_token'],['fingerprintToken','fingerprint_token'],['createdAt','created_at'],['expiresAt','expires_at']];
 async function recoveryCoverage(filmId,recovery){
  if(recovery.status==='none_proven'){
   // an absence proof must not silently pass an unexpected active intent of this canonical Film in the destination family
   try{
    const active=(await batchRead([[READ_STATEMENTS.recoveryActiveOf,[filmId]]]))[0];
    if(active.length)return {...recovery,status:'conflict_fenced',blocker:'recovery_unexpected_active_intent',receipt:false,coverage:{inPlace:false,aliases:active.map(r=>({cohortId:r.cohort_id,filmId:r.film_id}))}};
   }catch(error){if(isBudgetError(error))throw error;return {...recovery,status:'unavailable',blocker:'recovery_family_unreadable',receipt:false};}
   return recovery;
  }
  if(recovery.status!=='deferred_not_applied')return recovery;
  const typed=(status,blocker,extra={})=>({...recovery,status,blocker,receipt:false,coverage:{inPlace:status==='covered_in_place',...extra}});
  if(recovery.records.length>RECOVERY_READ_MAX)return typed('unavailable','recovery_coverage_too_large',{records:recovery.records.length});
  let revision,intents,cohorts,active;
  try{
   const reads=[[READ_STATEMENTS.recoveryRevision,[]],[READ_STATEMENTS.recoveryActiveOf,[filmId]],...recovery.records.flatMap(({record})=>[[READ_STATEMENTS.recoveryIntentOf,[record.intent.cohortId,filmId]],[READ_STATEMENTS.recoveryCohortOf,[record.cohort.cohortId]]])];
   const out=await batchRead(reads);
   revision=out[0][0]?.revision;active=out[1];
   intents=recovery.records.map((_,i)=>out[2+2*i][0]??null);cohorts=recovery.records.map((_,i)=>out[3+2*i][0]??null);
  }catch(error){if(isBudgetError(error))throw error;return typed('unavailable','recovery_family_unreadable');}
  if(!Number.isInteger(revision))return typed('unavailable','recovery_revision_unreadable');
  // an active intent of this canonical Film that the source mapping does not carry, or two active spellings of it: fenced as evidence
  const mappedActive=new Set(recovery.records.filter(({record})=>record.intent.state==='active').map(({record})=>record.intent.cohortId));
  const aliases=active.filter(row=>!mappedActive.has(row.cohort_id)||active.length>1&&new Set(active.map(r=>r.film_id)).size>1);
  const mismatch=[],missing=[],moved=[],illegal=[];
  recovery.records.forEach(({record},i)=>{
   const cohort=cohorts[i],intent=intents[i];
   if(!cohort||!intent){missing.push(record.intent.cohortId);return;}
   const bad=[...COHORT_FIELDS.filter(([a,b])=>(record.cohort[a]??null)!==(cohort[b]??null)).map(([a])=>'cohort.'+a),...INTENT_FIELDS.filter(([a,b])=>(record.intent[a]??null)!==(intent[b]??null)).map(([a])=>'intent.'+a)];
   if(bad.length)mismatch.push({cohortId:record.intent.cohortId,fields:bad});
   else{
    // only a LEGAL forward transition is a move: an active row may have closed (cohort: active->cancelled; intent: active->settled|cancelled, closed_at set). A closed row is final: a reversed lifecycle or a changed
    // closed_at/cancelled_at is a conflict, never a move.
    const cohortSame=record.cohort.state===cohort.state&&(record.cohort.cancelledAt??null)===(cohort.cancelled_at??null);
    const intentSame=record.intent.state===intent.state&&(record.intent.closedAt??null)===(intent.closed_at??null);
    const cohortLegal=cohortSame||(record.cohort.state==='active'&&cohort.state==='cancelled'&&cohort.cancelled_at!=null);
    const intentLegal=intentSame||(record.intent.state==='active'&&(intent.state==='settled'||intent.state==='cancelled')&&intent.closed_at!=null);
    if(!cohortLegal||!intentLegal)illegal.push({cohortId:record.intent.cohortId,cohort:cohortSame?'same':cohortLegal?'forward':'illegal',intent:intentSame?'same':intentLegal?'forward':'illegal'});
    else if(!cohortSame||!intentSame)moved.push(record.intent.cohortId);
   }
  });
  const facts={storedRevision:revision,sourceRevision:recovery.revision};
  if(aliases.length)return typed('conflict_fenced','recovery_active_alias_conflict',{...facts,aliases:aliases.map(r=>({cohortId:r.cohort_id,filmId:r.film_id}))});
  if(mismatch.length)return typed('conflict_fenced','recovery_row_conflict',{...facts,mismatch});
  if(illegal.length)return typed('conflict_fenced','recovery_lifecycle_conflict',{...facts,illegal});
  if(missing.length)return typed('row_missing','recovery_row_missing',{...facts,missing});
  if(revision<recovery.revision)return typed('revision_unproven','recovery_revision_behind',facts);
  if(moved.length&&revision<=recovery.revision)return typed('conflict_fenced','recovery_lifecycle_conflict',{...facts,illegal:moved.map(cohortId=>({cohortId,reason:'moved_without_newer_revision'}))});
  if(moved.length||revision>recovery.revision)return typed('moved_forward','recovery_family_moved',{...facts,moved});
  return typed('covered_in_place',null,facts);
 }
 function recoveryResult({status,blocker,revision=null,mapped=[],sourceScope=null}){
  const recovery={status,blocker,receipt:false,sourceScope,mapped:mapped.length,revision,sourceKeys:mapped.flatMap(item=>item.sourceKeys).sort(),records:mapped.map(item=>({sourceKeys:[...item.sourceKeys].sort(),record:item.record}))};
  return {recovery};
 }
 function importControlOf(filmId,records,scope){
  const none={retry:undefined,recovery:{status:'not_supplied',blocker:'recovery_source_absent',receipt:false,sourceScope:null,mapped:0,revision:null,sourceKeys:[],records:[]}};
  if(records==null)return none;
  if(!plainObject(records))return {refusal:refuse('invalid_input','control_records')};
  const ambiguous=[...(records.retryAmbiguous?[records.retryAmbiguous]:[]),...(Array.isArray(records.recovery?.ambiguous)?records.recovery.ambiguous:[])];
  if(ambiguous.length)return {refusal:refuse('control_ambiguous',ambiguous.flatMap(item=>(Array.isArray(item?.sources)?item.sources:[]).map(source=>String(source?.key))).sort().join(','))};
  const rv=recoveryOf(records,filmId,scope);
  if(rv.refusal)return rv;
  const recovery=rv.recovery;
  if(records.retry===undefined)return {retry:undefined,recovery};
  if(records.retry===null)return {retry:null,recovery};
  const entry=records.retry;
  if(!plainObject(entry)||entry.filmId!==filmId)return {refusal:refuse('mixed_identity','retry')};
  // the typed adapter for the loader's retry entry: the journal PARITY descriptor ({state, reason, until}) carries the EXACT legacy record beside it (`record`); the descriptor must be exactly the one that record derives (a record
  // that is not the one the descriptor describes is refused), and only the exact record becomes the row. A flat legacy record is accepted as is.
  let r=entry.record;
  if(plainObject(r)&&plainObject(r.record)&&('state' in r||'until' in r||'reason' in r)){
   const inner=r.record,derived={state:Number.isInteger(inner.attempts)&&inner.attempts>=10?'held':'retry',reason:inner.kind||inner.scope||'retry',until:inner.retryAt??null};
   if(r.state!==derived.state||r.reason!==derived.reason||(r.until??null)!==derived.until)return {refusal:refuse('invalid_input','retry_descriptor_mismatch')};
   r={...inner,kind:inner.kind??inner.scope};
  }
  // the legacy retry record carries a NUMERIC retryAt (epoch milliseconds); a journal descriptor ({state, reason, until}) is not the ADR 0152 row and is never guessed into one
  if(plainObject(r)&&('state' in r||'until' in r)&&!('attempts' in r))return {refusal:refuse('invalid_input','retry_descriptor_not_a_row')};
  const retryAt=r?.retryAt==null?null:typeof r.retryAt==='number'?(Number.isFinite(r.retryAt)&&r.retryAt>0&&r.retryAt<=8.64e15?new Date(r.retryAt).toISOString():'invalid'):r.retryAt;   // a finite, representable epoch only (an out-of-range value would throw)
  if(!plainObject(r)||!integer(r.attempts,1)||(retryAt!==null&&!iso(retryAt))||!iso(r.failedAt)||!text(r.kind)||r.kind.length>80||(r.lastRunId!=null&&(!text(r.lastRunId)||r.lastRunId.length>100)))return {refusal:refuse('invalid_input','retry_record')};
  let summary=null;
  // the legacy queue record keeps the ADR 0152 summary as `validation`; the typed row calls it `validationSummary`
  const legacySummary=r.validationSummary??r.validation;
  if(legacySummary!=null){summary=typeof legacySummary==='string'?legacySummary:canon(legacySummary);try{JSON.parse(summary);}catch{return {refusal:refuse('invalid_input','retry_summary')};}}
  return {retry:{attempts:r.attempts,retry_at:retryAt,failed_at:r.failedAt,kind:r.kind,last_run_id:r.lastRunId??null,validation_summary_json:summary},recovery};
 }
 const sameRetry=(stored,want)=>['attempts','retry_at','failed_at','kind','last_run_id'].every(key=>(stored[key]??null)===(want[key]??null))&&evidenceKey(stored.validation_summary_json)===evidenceKey(want.validation_summary_json);
 const retryCas=stored=>cas('SELECT COUNT(*) FROM film_prediction_retry WHERE film_id=? AND attempts=? AND retry_at IS ? AND failed_at=? AND kind=? AND last_run_id IS ? AND validation_summary_json IS ?',[stored.film_id,stored.attempts,stored.retry_at,stored.failed_at,stored.kind,stored.last_run_id,stored.validation_summary_json]);

 // One keyed read serves the plan: the owner, the pointer and, by primary key only, the stored rows the import would insert (versions, assessments, generations, content, lineage, retry, the Film's reconciliation rows).
 async function importRead(filmId,set,replacedId,reconciliationKeys,currentGenerationId=null){
  const ids=JSON.stringify([...new Set([...set.versions.map(v=>v.versionId),...(replacedId?[replacedId]:[])])]);
  const events=JSON.stringify([...new Set([...set.generations.map(g=>g.eventId),...(currentGenerationId?[currentGenerationId]:[])])]),hashes=JSON.stringify([...new Set(set.generations.map(g=>g.hash))]),film=JSON.stringify([filmId]);
  const reads=[[READ_STATEMENTS.films,[film]],[READ_STATEMENTS.redirects,[film]],[READ_STATEMENTS.pointers,[film]],
   [READ_STATEMENTS.versionsByIds,[filmId,ids]],[READ_STATEMENTS.assessmentsByIds,[filmId,ids]],[READ_STATEMENTS.generationsByIds,[filmId,events]],[READ_STATEMENTS.contentsByHashes,[filmId,hashes]],[READ_STATEMENTS.lineageByIds,[filmId,ids]],
   [READ_STATEMENTS.retry,[film]],[READ_STATEMENTS.reconciliationByKeys,[filmId,JSON.stringify(reconciliationKeys)]],...(decisionHistory?[[READ_STATEMENTS.decisionLatestByKeys,[filmId,JSON.stringify(reconciliationKeys)]]]:[])];
  // the same D1 allowance as a write (binds, SQL bytes, escaped literal bytes): a Film that does not fit is a typed stop, never a truncated read
  const problem=budgetProblem(reads);
  if(problem)return {problem};
  const [films,redirects,pointers,versions,assessments,generations,contents,lineage,retry,reconciliation,decisions=[]]=await batchRead(reads);
  const by=(rows,key)=>new Map(rows.map(row=>[row[key],row]));
  const lists=[films,redirects,pointers,versions,assessments,generations,contents,lineage,retry,reconciliation,decisions];
  const readRows=lists.reduce((n,list)=>n+list.length,0),readBytes=lists.reduce((n,list)=>n+list.reduce((m,row)=>m+bytesOf(JSON.stringify(row)),0),0);
  // the MEASURED envelope of what actually came back, every projection included (owner, redirect and pointer too): keyed reads return at most one row per requested key, and the bytes stay within the import allowance
  const keys=[1,1,1,JSON.parse(ids).length,JSON.parse(ids).length,JSON.parse(events).length,JSON.parse(hashes).length,JSON.parse(ids).length,1,reconciliationKeys.length,reconciliationKeys.length];
  if(lists.some((list,at)=>list.length>keys[at]))return {problem:'rows'};
  if(readBytes>importReadBytes)return {problem:'bytes'};
  return {readRows,readBytes,exists:films.length===1,redirect:redirects[0]??null,pointer:pointers[0]?outcomeOf(pointers[0]):{state:'absent'},versions:by(versions,'version_id'),assessments:by(assessments,'version_id'),generations:by(generations,'generation_event_id'),contents:by(contents,'fingerprint_hash'),
   lineage:by(lineage,'version_id'),retry:retry[0]??null,reconciliation:new Map(reconciliation.map(row=>[row.historical_key+'\u0000'+row.version_ref,row])),decisions:new Map(decisions.map(row=>[row.historical_key+'\u0000'+row.version_ref,row]))};
 }

 // Plans one Film's import as statements. It writes nothing. `holders` are the stored facts the comparator decided on and `reconciled` its output (see `historicalImportSetOf`); `expected` is the pointer the caller read.
 // The plan is idempotent (every row that already exists is an exact replay and is not written again; a different row under the same identity is a collision), fail-closed on a stale owner or pointer, a lost fence,
 // an ambiguous mapping, an unprovable fact and a decision that does not match the rows, and it never touches another Film. `body` (everything after `fence`) is what a caller composes with the acknowledgement.
 async function planHistoricalImport({filmId,expected:observed,holders,reconciled,controlRecords=null,identity=null,provider=null,sourceObservation=null,currentOccurrence,fence,now:at=stamp()}){
  const g=gate(filmId,observed,fence,null,at,{run:false});
  if(g.refusal)return g.refusal;
  if(fence.lease!==undefined&&fence.lease!==null)return refuse('invalid_input','fence_lease_forbidden');   // an import has no run: a lease would be a fabricated one
  // an import is a shadow-phase write: the activation bit must be ON and the exact operation pin (the P8 token's activation, baselines, epoch and modes) is mandatory, so a stale plan after a fence/reopen or against another operation refuses
  if(fence.control.journalActive!==true)return refuse('fence_required','control.journalActive');
  // The operation is the FULL P8 operation binding, verified by the P8 module's own pure verification (token digest and operation digest recomputed from their bodies): a forged operation, however well-formed its digest, fails
  // here. The SQL pin is DERIVED from its verified token, never accepted beside it.
  const operation=verifiedOperationPin(fence.control.operation);
  if(operation.problem)return refuse('fence_required','control.'+operation.problem);
  const importFence=[...g.fence,operationGuard(operation.pin)];
  const expected=g.expected;
  // The decision is verified at the trusted seam by RECOMPUTING it with the same comparator the caller injects (`provider.recompute`, the P4 `reconcileHolders` with the pinned resolver and assessor): the writer owns no
  // second comparator and trusts no caller-rehashed assertion; a decision that is not exactly the recomputed one (classification, pointer, attribution, completeness) is refused.
  if(typeof provider?.recompute!=='function')return refuse('invalid_input','provider_required');
  // The OBSERVATION the holders, spellings and recompute come from must be the one this verified operation pinned: the G3 source pin ({loaderVersion, inventoryDigest}, the loader's `sourcePinOf`: identity, canonical mapping and
  // comparison context) is required beside the holders AND on the provider, and both must equal the verified token's `source`. A valid operation B can never be planned with the holders/decision of another valid observation A.
  const pinned=operation.operation.token.source,samePin=pin=>plainObject(pin)&&pin.loaderVersion===pinned.loaderVersion&&pin.inventoryDigest===pinned.inventoryDigest;
  if(!plainObject(sourceObservation))return refuse('fence_required','source_observation_required');
  if(!samePin(sourceObservation))return refuse('fence_required','source_observation_mismatch');
  if(!samePin(provider.sourcePin))return refuse('fence_required','provider_source_mismatch');
  let recomputed;try{recomputed=await provider.recompute({film:filmId,holders,source:{loaderVersion:pinned.loaderVersion,inventoryDigest:pinned.inventoryDigest}});}catch{return refuse('unavailable','recompute_failed');}
  if(canon(recomputed)===null||canon(recomputed)!==canon(reconciled))return refuse('import_decision_mismatch','recomputed');
  const set=historicalImportSetOf({filmId,holders,reconciled,identity});
  if(!set.ok)return refuse(set.refusal,set.detail);
  const control=importControlOf(filmId,controlRecords,operation.operation.token.source.inventoryDigest);
  if(control.refusal)return control.refusal;
  const rowsIn=importReconciliationRowsOf(set,reconciled),wanted=[];
  for(const r of rowsIn){
   if(r.versionRef.length>200||r.historicalKey.length>200||r.reason.length>80)return refuse('invalid_input','reconciliation_row');
   wanted.push({film_id:filmId,historical_key:r.historicalKey,version_ref:r.versionRef,kind:r.kind,content_hash:r.contentHash,source_object_key:r.sourceObjectKey,classification:r.classification,reason:r.reason,version_id:r.versionId??null,generation_event_id:r.generationEventId??null,comparator_version:r.comparatorVersion,explanation_json:canon(r.explanation)});
  }
  if(wanted.some(row=>row.explanation_json===null))return refuse('invalid_input','reconciliation_explanation');
  // the reads are keyed by exactly what this import would write: a Film whose keyed bindings do not fit one statement cannot be handled atomically under the real allowance, a typed stop and never a truncation
  const reconciliationKeys=wanted.map(row=>[row.historical_key,row.version_ref]);
  let read;
  try{read=await importRead(filmId,set,expected.state==='present'?expected.versionId:null,reconciliationKeys,expected.currentGenerationId??null);}catch(error){if(isBudgetError(error))throw error;return refuse('unavailable','pre_read_failed');}
  if(read.problem)return refuse('payload_too_large','film_read_'+read.problem);
  const stale=ownerRefusal({redirect:read.redirect,exists:read.exists,pointer:read.pointer},expected);
  if(stale)return stale;
  // G4-A: the mapped recovery records are PROVEN against the existing 0024 family (read-only, never replayed into it); the family stays the one authority and legacy serving is untouched.
  const recoveryProof=await recoveryCoverage(filmId,control.recovery);
  const body=[],decisionChanged=[],rows={fingerprint:0,generation:0,invalidation:0,version:0,assessment:0,lineage:0,pointer:0,retry:0,reconciliation:0,decision:0},reused={fingerprint:0,generation:0,version:0,assessment:0,lineage:0,retry:0,reconciliation:0};
  const decision=set.decision,chosen=set.versions.find(v=>v.klass==='chosen')??null;
  // ---- content, then occurrences: exact replay or collision, forward-only invalidation
  const contentDone=new Set();
  for(const gen of set.generations){
   if(!contentDone.has(gen.hash)){
    contentDone.add(gen.hash);
    const stored=read.contents.get(gen.hash);
    if(stored){if(stored.content_sha256!==gen.content.contentSha256)return refuse('idempotency_collision','fingerprint_content');reused.fingerprint++;}
    else{body.push(contentInsert(filmId,gen.content,at));rows.fingerprint++;}
   }
   const stored=read.generations.get(gen.eventId);
   if(stored){
    if(!sameGeneration(stored,gen.row))return refuse('idempotency_collision','generation');
    reused.generation++;
    // the one legitimate mutation, forward only: the source says the occurrence is invalidated and the stored one is not yet. A stored invalidation is never undone and keeps its first timestamp.
    if(stored.invalidated_at===null&&gen.row.invalidated_at!==null){body.push(['UPDATE film_prediction_fingerprint_generation SET invalidated_at=? WHERE film_id=? AND generation_event_id=? AND invalidated_at IS NULL',[gen.row.invalidated_at,filmId,gen.eventId]],cas('changes()'));rows.invalidation++;}
   }else{body.push(generationInsert({film_id:filmId,...gen.row,created_at:at}));rows.generation++;}
  }
  // ---- versions (and their optional assessment): exact replay or collision
  for(const v of set.versions){
   const stored=read.versions.get(v.versionId),storedAssessment=read.assessments.get(v.versionId)??null;
   if(stored){
    if(!Object.entries(v.row).every(([key,value])=>key==='payload_json'||stored[key]===value))return refuse('idempotency_collision','version');
    if((storedAssessment?storedAssessment.assessment_json:null)!==v.assessmentJson)return refuse('idempotency_collision','version_assessment');
    reused.version++;if(storedAssessment)reused.assessment++;
   }else{
    body.push(['INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
     [filmId,v.versionId,v.row.predicted_rating,v.row.probability_4plus,v.row.confidence,v.row.profile_version,v.row.profile_hash,v.row.prediction_prompt_version,v.row.run_id,v.row.generated_at,v.row.bound_fingerprint_generation_id,v.row.bound_fingerprint_hash,v.row.bound_fingerprint_schema_version,v.row.payload_json,v.row.payload_sha256,at]]);rows.version++;
    if(v.assessmentJson!==null){body.push(['INSERT INTO film_prediction_assessment (film_id,version_id,assessment_json,created_at) VALUES (?,?,?,?)',[filmId,v.versionId,v.assessmentJson,at]]);rows.assessment++;}
   }
   // G5-A: a displaced proven version may win again (A to B to A). Its lineage row is immutable history and stays; the non-current history a reader returns excludes the version the pointer holds.
  }
  // ---- the pointer: only the transitions the reconciler owns. Anything else is a typed hold, never a guess.
  const lineage=new Map();   // versionId -> {reason, detail}: the replaced and the non-chosen versions
  for(const v of set.versions)if(v.klass!=='chosen')lineage.set(v.versionId,{reason:v.klass,detail:{comparatorVersion:decision.comparatorVersion,historicalKeys:v.records.map(r=>r.holder).sort(),explanation:v.records.map(r=>r.explanation)}});
  // The pointer's CURRENT generation is a source fact of its own, modelled separately from the chosen version's immutable bound generation: it is the verified observed current (see below), never the bound occurrence by
  // default and never the latest timestamp. A generation is usable only while NO source says it is invalidated: the incoming row, the stored one (an invalidation already recorded is never undone) AND an invalidation
  // carried by THIS batch. Every generation relied on is guarded below by its exact observed invalidation state.
  const relied=new Set();
  const invalidNow=id=>(read.generations.get(id)?.invalidated_at??null)!==null||(set.generations.find(gen=>gen.eventId===id)?.row.invalidated_at??null)!==null;
  // The source current is a VERIFIED source fact: the occurrence the loader read as the holder's observed current (`evidenceKind: observed_current`), never one that is only journal-proven history, never the bound one by default
  // and never a timestamp winner. `currentOccurrence` is a confirmation of that fact, not a nomination: `undefined` = unspecified (the verified observed current, if any), a string = must be exactly the verified observed
  // current, `null` = the caller asserts proven absence (refused when the source proves a current). Two observed currents are ambiguous, and an unproven nomination is refused instead of adopting the bound event.
  // Only the observed current of a holder that carries the CHOSEN version counts (another spelling's live row is another holder's fact).
  const chosenHolders=new Set(chosen?chosen.records.map(r=>r.holder):[]);
  const observedCurrents=set.generations.filter(gen=>gen.evidenceKind==='observed_current'&&gen.keys.some(k=>chosenHolders.has(k.split('\u0000')[1]))).map(gen=>gen.eventId);
  if(observedCurrents.length>1)return refuse('invalid_input','current_occurrence_ambiguous');
  const sourceCurrent=observedCurrents[0]??null;
  if(typeof currentOccurrence==='string'&&!set.generations.some(gen=>gen.eventId===currentOccurrence)&&!read.generations.has(currentOccurrence))return refuse('invalid_input','current_occurrence_unknown');
  if(currentOccurrence!==undefined&&currentOccurrence!==sourceCurrent)return refuse('invalid_input','current_occurrence_unproven');
  const wantId=sourceCurrent;
  const usableGeneration=chosen&&wantId&&!invalidNow(wantId)?wantId:null;
  if(chosen)relied.add(chosen.boundEventId);
  const pointerStatements=[],holdsEarly=[];
  if(decision.outcome==='chosen'){
   if(expected.state==='absent'){pointerStatements.push(["INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,reason,updated_at) VALUES (?,'present',?,?,NULL,?)",[filmId,chosen.versionId,usableGeneration,at]]);}
   else if(expected.state==='present'&&expected.versionId===chosen.versionId){
    // The pointer already names the chosen version; the immutable version row is never rewritten. A stored current that stays valid after THIS batch is kept unless the source names a different usable current
    // explicitly; a missing, invalidated or being-invalidated one is replaced by the usable candidate, or cleared to NULL (the same state as an initial import of an invalidated occurrence) in the same guarded batch,
    // so no successful state ever names an invalidated generation.
    const storedCurrent=expected.currentGenerationId??null,keep=storedCurrent!==null&&!invalidNow(storedCurrent);
    if(storedCurrent!==null)relied.add(storedCurrent);
    // a verified observed current (usable or invalidated) is the source's word; with none, a stored current that is still valid is kept
    const target=wantId!==null?usableGeneration:currentOccurrence===null?null:keep?storedCurrent:null;
    if(target!==storedCurrent)pointerStatements.push(["UPDATE film_prediction_pointer SET current_fingerprint_generation_id=?,updated_at=? WHERE film_id=? AND state='present' AND version_id=? AND current_fingerprint_generation_id IS ?",[target,at,filmId,chosen.versionId,storedCurrent]],cas('changes()'));
   }
   else{
    pointerStatements.push(["UPDATE film_prediction_pointer SET state='present',version_id=?,current_fingerprint_generation_id=?,reason=NULL,updated_at=? WHERE film_id=?",[chosen.versionId,usableGeneration,at,filmId]],cas('changes()'));
    if(expected.state==='present'&&!lineage.has(expected.versionId))lineage.set(expected.versionId,{reason:'superseded',detail:{comparatorVersion:decision.comparatorVersion,replacedBy:chosen.versionId}});
   }
  }else if(decision.outcome==='unresolvable'){
   if(expected.state==='absent')pointerStatements.push(["INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,reason,updated_at) VALUES (?,'conflict',NULL,NULL,?,?)",[filmId,IMPORT_CONFLICT_REASON,at]]);
   else if(expected.state==='conflict'){if(expected.reason!==IMPORT_CONFLICT_REASON)return refuse('pointer_transition_unsupported','conflict_reason_differs');}   // a retained current invalidated by this batch is cleared below
   else{
    const keepCurrent=expected.currentGenerationId&&!invalidNow(expected.currentGenerationId)?expected.currentGenerationId:null;
    if(expected.currentGenerationId)relied.add(expected.currentGenerationId);
    pointerStatements.push(["UPDATE film_prediction_pointer SET state='conflict',version_id=NULL,current_fingerprint_generation_id=?,reason=?,updated_at=? WHERE film_id=?",[keepCurrent,IMPORT_CONFLICT_REASON,at,filmId]],cas('changes()'));
    if(!lineage.has(expected.versionId))lineage.set(expected.versionId,{reason:'conflict_evidence',detail:{comparatorVersion:decision.comparatorVersion,replacedByConflict:true}});
   }
  }   // unproven: no version is proven, the pointer's version/state is not touched
  // Whatever the decision, an existing pointer must not keep naming an occurrence THIS batch invalidates (or that is already invalidated): the current is cleared under the exact observed-state CAS (state, version and
  // current as observed), in the same batch as the invalidation. A conflict pointer keeps a still-valid current. This repairs the existing invariant only; it is not re-promotion.
  if(!pointerStatements.length&&(expected.state==='present'||expected.state==='conflict')&&expected.currentGenerationId&&invalidNow(expected.currentGenerationId)){
   relied.add(expected.currentGenerationId);
   pointerStatements.push(["UPDATE film_prediction_pointer SET current_fingerprint_generation_id=NULL,updated_at=? WHERE film_id=? AND state=? AND version_id IS ? AND current_fingerprint_generation_id IS ?",[at,filmId,expected.state,expected.state==='present'?expected.versionId:null,expected.currentGenerationId]],cas('changes()'));
  }
  // ...and that is never a silent success: an existing pointer whose evidence the authoritative source no longer proves (removed, invalidated or contradicted) is a typed HOLD the operator must see before any acknowledgement
  const holds=[...holdsEarly];
  if((decision.outcome==='unproven'||decision.outcome==='unavailable')&&expected.state==='present')holds.push({code:'pointer_no_longer_proven',versionId:expected.versionId,outcome:decision.outcome});
  if(usableGeneration!==null){relied.add(usableGeneration);
   // a usable generation inserted by THIS batch has no observed row to guard up front: it must still be un-invalidated when the pointer moves onto it
   if(pointerStatements.length&&!read.generations.has(usableGeneration))pointerStatements.unshift(cas('SELECT COUNT(*) FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id=? AND invalidated_at IS NULL',[filmId,usableGeneration]));}
  body.push(...pointerStatements);if(pointerStatements.length)rows.pointer++;
  // ---- lineage (after the pointer move: the schema refuses a lineage row for the current version)
  for(const [versionId,item] of [...lineage].sort((a,b)=>cmp(a[0],b[0]))){
   const detailJson=canon(item.detail),stored=read.lineage.get(versionId);
   // G5-A: with the decision history installed the lineage row is the immutable FIRST statement of why the version stopped being current; a later, different relation (it is displaced again, by another winner) is a later
   // append-only DECISION, never a collision and never a rewrite of this row. Without the history table the original strictness stays.
   if(stored){if(!decisionHistory&&(stored.reason!==item.reason||evidenceKey(stored.detail_json)!==evidenceKey(detailJson)))return refuse('idempotency_collision','lineage');reused.lineage++;continue;}
   body.push(['INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason,detail_json) VALUES (?,?,?,?,?)',[filmId,versionId,at,item.reason,detailJson]]);rows.lineage++;
  }
  // ---- retry or hold control state
  if(control.retry!==undefined){
   const stored=read.retry,want=control.retry;
   if(want===null){if(stored){body.push(retryCas(stored),['DELETE FROM film_prediction_retry WHERE film_id=?',[filmId]]);rows.retry++;}}
   else if(!stored){body.push(['INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) VALUES (?,?,?,?,?,?,?,?)',[filmId,want.attempts,want.retry_at,want.failed_at,want.kind,want.last_run_id,want.validation_summary_json,at]]);rows.retry++;}
   else if(sameRetry(stored,want))reused.retry++;
   else{body.push(retryCas(stored),['UPDATE film_prediction_retry SET attempts=?,retry_at=?,failed_at=?,kind=?,last_run_id=?,validation_summary_json=?,updated_at=? WHERE film_id=?',[want.attempts,want.retry_at,want.failed_at,want.kind,want.last_run_id,want.validation_summary_json,at,filmId]]);rows.retry++;}
  }
  // ---- reconciliation evidence (append-only)
  for(const row of wanted){
   const stored=read.reconciliation.get(row.historical_key+'\u0000'+row.version_ref);
   if(stored){
    // The identity of the observed SOURCE is immutable: the same historical reference naming other bytes is a collision. The DECISION columns are the comparator's classification at the time of the observation; a row has no
    // decision dimension in its key and is never rewritten, so a later different decision (new evidence moved the pointer) is carried by the pointer and the lineage rows and REPORTED here, never silently dropped.
    if(stored.kind!==row.kind||(stored.content_hash??null)!==row.content_hash||(stored.source_object_key??null)!==row.source_object_key)return refuse('idempotency_collision','reconciliation_source');
    // G5-A: the effective decision of a source is its highest appended decision, else the first observation. A different later decision is APPENDED (decisionHistory), never written over the observation; without the
    // history table it stays the typed block below.
    const effective=read.decisions.get(row.historical_key+'\u0000'+row.version_ref)??stored;
    const sameDecision=['classification','reason','version_id','generation_event_id','comparator_version'].every(key=>(effective[key]??null)===(row[key]??null))&&evidenceKey(effective.explanation_json)===evidenceKey(row.explanation_json);
    // Same classification, reason and version: only provenance detail (event reference or explanation) moved, e.g. a forward-only invalidation of the occurrence; the effective decision stands.
    if(sameDecision||(['classification','reason','version_id'].every(key=>(effective[key]??null)===(row[key]??null))))reused.reconciliation++;
    else if(decisionHistory){
     const last=read.decisions.get(row.historical_key+'\u0000'+row.version_ref)?.decision_seq??0;
     // the observed highest sequence is guarded exactly: a concurrent decision moves it and the whole batch aborts
     if(last>0)body.push(cas('SELECT COUNT(*) FROM film_prediction_reconciliation_decision WHERE film_id=? AND historical_key=? AND version_ref=? AND decision_seq=?',[filmId,row.historical_key,row.version_ref,last]));
     else body.push(cas('SELECT 1-COUNT(*) FROM film_prediction_reconciliation_decision WHERE film_id=? AND historical_key=? AND version_ref=?',[filmId,row.historical_key,row.version_ref]));
     body.push(['INSERT INTO film_prediction_reconciliation_decision (film_id,historical_key,version_ref,decision_seq,classification,reason,version_id,generation_event_id,comparator_version,explanation_json,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [filmId,row.historical_key,row.version_ref,last+1,row.classification,row.reason,row.version_id,row.generation_event_id,row.comparator_version,row.explanation_json,at]]);rows.decision++;
    }
    else decisionChanged.push({historicalKey:row.historical_key,versionRef:row.version_ref,kind:row.kind,stored:{classification:effective.classification,reason:effective.reason},decided:{classification:row.classification,reason:row.reason}});
    continue;
   }
   body.push(['INSERT INTO film_prediction_reconciliation (film_id,historical_key,version_ref,kind,content_hash,source_object_key,classification,reason,version_id,generation_event_id,comparator_version,explanation_json,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [row.film_id,row.historical_key,row.version_ref,row.kind,row.content_hash,row.source_object_key,row.classification,row.reason,row.version_id,row.generation_event_id,row.comparator_version,row.explanation_json,at]]);rows.reconciliation++;
  }
  // The guards every executable plan carries, a replay included, for every mutable fact it relied on: the owner, the pointer, the retry state (stored or absent) and the relied-on current generation still not invalidated.
  const retryGuard=read.retry?retryCas(read.retry):cas('SELECT 1-COUNT(*) FROM film_prediction_retry WHERE film_id=?',[filmId]);
  if(expected.currentGenerationId)relied.add(expected.currentGenerationId);
  // exact observed-state CAS for every relied-on STORED generation (forward-only invalidation: the observed state is what the decision was computed from)
  const generationGuard=[...relied].filter(id=>read.generations.has(id)).sort().map(id=>cas('SELECT COUNT(*) FROM film_prediction_fingerprint_generation WHERE film_id=? AND generation_event_id=? AND invalidated_at IS ?',[filmId,id,read.generations.get(id).invalidated_at??null]));
  const guards=[ownerCas(filmId),pointerCas(filmId,expected),retryGuard,...generationGuard];
  // A plan that is not safely executable is BLOCKED by contract: it never composes and never commits. A hold (an existing pointer no longer proven, an unavailable current generation) and a changed durable decision (G5: the
  // observation row keeps the old classification) cannot advance an acknowledgement.
  const blockers=[...holds.map(h=>h.code),...(decisionChanged.length?['reconciliation_decision_changed']:[])];
  if(blockers.length)return {...refuse('plan_blocked',blockers.join(',')),blocked:true,filmId,holds,decisionChanged,evidenceOnly:set.evidenceOnly,fenced:set.fenced};
  const statements=body.length?[...importFence,...guards,...body]:[];
  const bodyOut=body.length?[...guards,...body]:[];
  const budget=budgetProblem([...importFence,...guards,...bodyOut]);
  if(budget)return refuse('payload_too_large',budget);
  const accounting={reads:10,readRows:read.readRows,readBytes:read.readBytes,statements:statements.length,bytes:statements.reduce((sum,item)=>sum+statementBytes(item),0),rows,reused,decisionChanged:decisionChanged.length,evidenceOnly:set.evidenceOnly.length,fenced:set.fenced.length};
  return {ok:true,outcome:body.length?'planned':'replay',wrote:false,filmId,decision,fence:importFence,guards,operationDigest:operation.pin.digest,body:bodyOut,statements,expected,accounting,decisionChanged,holds,evidenceOnly:set.evidenceOnly,fenced:set.fenced,recovery:recoveryProof};
 }
 // Plans and commits ONE Film in its own guarded batch. A refusal leaves no row; an exact replay writes nothing; an uncertain receipt (`unavailable`) is read back by the caller and never retried here.
 async function importHistorical(input){
  const plan=await planHistoricalImport(input);
  return plan.ok?commitHistoricalImport(plan):plan;
 }
 // Commits exactly the given plan of `planHistoricalImport` in its own guarded batch: the fence and the guards of the plan refuse whatever moved since it was read.
 async function commitHistoricalImport(plan){
  if(!plan.statements.length){
   // a replay is verified, not assumed: its fence and every guard run in a batch that writes nothing
   const refusal=await commit([...plan.fence,...plan.guards],{filmId:plan.filmId,expected:plan.expected});
   return refusal??{...plan,verified:true};
  }
  const refusal=await commit(plan.statements,{filmId:plan.filmId,expected:plan.expected});
  return refusal??{...plan,outcome:'committed',wrote:true};
 }

 function ownerRefusal(read,expected){
  if(read.redirect)return refuse('stale_owner','redirected_to '+read.redirect.to_film_id);
  if(!read.exists)return refuse('stale_owner','unknown_film');
  if(expected&&!same(expectedFromOutcome(read.pointer),expected))return refuse('pointer_moved',read.pointer.state);
  return null;
 }

 // Bounded, key-addressed evidence of a run's own commits: the (film, version) pairs the run's durable settlement intents name, read through the primary key, and the in-batch guard that exactly `count` of them exist.
 async function readVersionPairs(pairs){
  if(!Array.isArray(pairs)||!pairs.length)return [];
  return many('SELECT v.film_id AS film_id, v.version_id AS version_id, v.payload_sha256 AS payload_sha256, v.run_id AS run_id FROM json_each(?) j JOIN film_prediction_version v ON v.film_id=json_extract(j.value,\'$[0]\') AND v.version_id=json_extract(j.value,\'$[1]\')',[JSON.stringify(pairs)]);
 }
 const versionPairsCountGuard=(pairs,count)=>cas('SELECT (SELECT count(*) FROM json_each(?) j JOIN film_prediction_version v ON v.film_id=json_extract(j.value,\'$[0]\') AND v.version_id=json_extract(j.value,\'$[1]\'))=?',[JSON.stringify(pairs),count]);
 return {readEventFacts,readVersionPairs,versionPairsCountGuard,readCurrent,readRecoveryState,recoveryWitnessStatements,recoveryBaselineProof,recoveryRevisionFence,readDurableDigests,readArtifactWitness,rewriteArtifactBaseline,seedArtifactWitness,artifactWitnessAdvance,readState,readViewFacts,readFooterFacts,readPopulation,readMoodPage,readViewPage,readFilm,readVersion,readGeneration,readGenerationsByContent,readLineage,readLineageFacts,readGenerationFacts,readRetry,readReconciliation,readProfile,
  recordGeneration,commitVersion,invalidateGeneration,markConflict,appendLineage,recordReconciliation,saveRetry,clearRetry,saveProfile,planHistoricalImport,commitHistoricalImport,importHistorical};
}

// ---- pure helpers -------------------------------------------------------------------------------------------------------------------------------------------------------------------------
function outcomeOf(row){
 if(row.state==='conflict')return {state:'conflict',reason:row.reason,currentGenerationId:row.current_fingerprint_generation_id??null,updatedAt:row.updated_at};
 return {state:'present',versionId:row.version_id,currentGenerationId:row.current_fingerprint_generation_id??null,boundGenerationId:row.bound_fingerprint_generation_id,boundFingerprintHash:row.bound_fingerprint_hash,boundSchemaVersion:row.bound_fingerprint_schema_version,
  predictedRating:row.predicted_rating,probability4Plus:row.probability_4plus,confidence:row.confidence,profileVersion:row.profile_version,profileHash:row.profile_hash,predictionPromptVersion:row.prediction_prompt_version,runId:row.run_id,generatedAt:row.version_generated_at,payloadSha256:row.payload_sha256,updatedAt:row.updated_at};
}
const basisMap=rows=>({generated_with:rows.find(row=>row.role==='generated_with')??null,observed_baseline:rows.find(row=>row.role==='observed_baseline')??null});
// Splits text into chunks of at most `max` UTF-8 bytes on code point boundaries; joining them gives the text back exactly.

// ---- AIR-922 (ADR 0245 node P8, gap G1): the typed mapping of one P4 decision to the rows of a lease-free historical import -------------------------------------------------------------------------
// PURE: no I/O, no clock. Inputs are the stored facts a loader handed to the comparator (`holders`) and the comparator's own output (`reconciled`: `result` and `records`). Every record is bound to the exact raw
// stored entry it was decided on (its `factDigest`), so a fact that changed after the decision refuses the import (`import_facts_changed`) and a holder entry without a record is never silently dropped. Everything the
// writer stores is re-verified here from the bodies: the fingerprint identity, the version identity, the outcome, the exact binding and the provenance. Nothing is inferred (an absent legacy fact is a typed
// non-importable reason, never a default) and no relational owner is invented: a record that cannot be a row stays evidence with a null target.
export const IMPORT_CONFLICT_REASON='reconciler_unresolvable';
const RECOVERY_MODES=['prediction_only','fingerprint_and_prediction'];
const IMPORT_LINEAGE=['reconciled_dominated','reconciled_equivalent','stale_vs_compatible','conflict_evidence'];
const PROMPT_SOURCES=['recorded','defaulted_absent'];
const plainObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const recordKey=(kind,holder,ref)=>kind+'\u0000'+holder+'\u0000'+ref;
const canon=value=>{try{return canonicalJson(value);}catch{return null;}};

function importGenerationShape(entry,record,spellings){
 const bad=problem=>({problem});
 if(!plainObject(entry))return bad('generation_unreadable');
 if(!text(entry.eventId)||entry.eventId.length>300||entry.eventId!==record.ref)return bad('generation_identity');
 if(!HEX64.test(entry.contentHash||'')||(record.contentHash!==undefined&&record.contentHash!==entry.contentHash))return bad('generation_content_hash');
 if(!plainObject(entry.body))return bad('generation_body_missing');
 // Evidence-only occurrences never become rows: the loader's own typed disposition (`importable`) is authoritative and fail-closed, and an occurrence that is only a restoration or a first immutable record is not an
 // occurrence of this Film's history. A fabricated basis is never accepted.
 if(entry.importable!==true)return bad('generation_not_importable'+(text(entry.importBlock)?':'+entry.importBlock:''));
 if(entry.basis!==undefined&&entry.basis!=='unknown_legacy')return bad('generation_basis');
 // The identity scheme is BOUND by the verified source format (`identity`, the shared P4 contract `FINGERPRINT_IDENTITY_SCHEMES`) and exactly ONE formula is evaluated (never tried in turn): `legacy_full_body` is the legacy
 // `writeFingerprint` hash of `{...content, filmId}` (inline evidence and `filmId` included; ONLY the inline map is evidence, a separate one is never consumed); `separated_evidence` hashes the features and consumes an evidence map
 // only together with the verified digest of exactly that map.
 if(!Rec.FINGERPRINT_IDENTITY_SCHEMES.includes(entry.identity))return bad('fingerprint_identity_required');
 const {fingerprintHash:own,evidence:embedded,...features}=entry.body;
 if(own!==undefined&&own!==entry.contentHash)return bad('fingerprint_identity_mismatch');
 if(entry.body.filmId!==undefined&&!(typeof entry.body.filmId==='string'&&spellings.has(entry.body.filmId)))return bad('generation_foreign_film');
 if(!Rec.fingerprintBodyIdentityOk(entry.body,entry.contentHash,entry.identity))return bad('fingerprint_identity_mismatch');
 let identity;
 try{identity=fingerprintIdentityOf(entry.identity==='legacy_full_body'?entry.body:features);}catch{return bad('fingerprint_content_invalid');}
 if(identity.featuresJson.length>12000||identity.featuresJson.length<2)return bad('fingerprint_too_large');
 let evidenceValue;
 if(entry.identity==='legacy_full_body'){
  if(entry.evidence!==undefined)return bad(canon(entry.evidence)!==canon(embedded)?'evidence_mismatch':'evidence_unverified');
  evidenceValue=embedded;
 }else{
  if(entry.evidence!==undefined&&embedded!==undefined&&canon(entry.evidence)!==canon(embedded))return bad('evidence_mismatch');
  evidenceValue=entry.evidence!==undefined?entry.evidence:embedded;
  if(evidenceValue!=null&&(!HEX64.test(entry.evidenceDigest||'')||Rec.evidenceDigestOf(evidenceValue)!==entry.evidenceDigest))return bad('evidence_unverified');
 }
 if(entry.evidenceKind!==undefined&&!['observed_current','journal_proven'].includes(entry.evidenceKind))return bad('generation_evidence_kind');
 // The verified SOURCE object: its key, and the digest of exactly the body the occurrence carries (the loader verified it when it read the object); a body that does not hash to its source digest is never imported.
 if(!plainObject(entry.source)||!text(entry.source.objectKey)||entry.source.objectKey.length>400||!HEX64.test(entry.source.contentHash||'')||entry.source.contentHash!==sha256Hex(canon(entry.body)??''))return bad('generation_source_digest');
 if(!integer(entry.schema,1)||!integer(entry.prompt,1))return bad('generation_versions_invalid');
 if(features.fingerprintSchemaVersion!==undefined&&features.fingerprintSchemaVersion!==entry.schema)return bad('fingerprint_schema_mismatch');
 if(!PROMPT_SOURCES.includes(entry.promptSource)||(entry.promptSource==='defaulted_absent'&&entry.prompt!==1))return bad('prompt_version_source');
 if(!['generated','partial','unknown'].includes(entry.produced))return bad('generation_produced');
 if(entry.generatedAt!=null&&!iso(entry.generatedAt))return bad('generation_generated_at');
 if(entry.produced!=='unknown'&&entry.generatedAt==null)return bad('generation_provenance_incomplete');
 const fields=entry.producedFields==null?null:entry.producedFields;
 if(fields!==null&&(entry.produced!=='partial'||!Array.isArray(fields)))return bad('generation_fields');
 if(entry.invalidatedAt!=null&&!iso(entry.invalidatedAt))return bad('generation_invalidated_at');
 if(entry.legacyRecord!=null&&!plainObject(entry.legacyRecord))return bad('generation_legacy_record');
 const evidence=evidenceValue;
 const evidenceJson=evidence==null?null:canon(evidence),legacyJson=entry.legacyRecord==null?null:canon(entry.legacyRecord);
 if((evidence!=null&&evidenceJson===null)||(entry.legacyRecord!=null&&legacyJson===null))return bad('generation_evidence');
 return {eventId:entry.eventId,evidenceKind:entry.evidenceKind??null,hash:entry.contentHash,content:{fingerprintHash:identity.fingerprintHash,featuresJson:identity.featuresJson,contentSha256:identity.contentSha256},
  row:{generation_event_id:entry.eventId,fingerprint_hash:entry.contentHash,schema_version:entry.schema,prompt_version:entry.prompt,prompt_version_source:entry.promptSource,origin:'legacy_import',run_id:null,input_digest:null,discriminator:0,
   produced:entry.produced,produced_fields_json:fields===null?null:JSON.stringify(fields),generated_at:entry.generatedAt??null,legacy_record_json:legacyJson,evidence_json:evidenceJson,invalidated_at:entry.invalidatedAt??null}};
}

function importVersionShape(filmId,entry,record,bound,spellings){
 const bad=problem=>({problem});
 const payload=entry?.payload;
 if(!plainObject(payload))return bad('payload_required');   // a proof-only version has no body to store: it stays evidence
 const payloadJson=canon(payload);
 if(payloadJson===null)return bad('payload_unserializable');
 const versionId=sha256Hex(payloadJson);
 if(versionId!==entry.versionId||record.ref!==entry.versionId)return bad('version_identity_mismatch');
 const o=entry.outcome;
 if(!plainObject(o)||payload.predictedRating!==o.predictedRating||payload.probability4Plus!==o.probability4Plus||payload.confidence!==o.confidence)return bad('payload_outcome_mismatch');
 if(!(o.predictedRating>=0.5&&o.predictedRating<=5&&o.predictedRating*2===Math.round(o.predictedRating*2))||!(o.probability4Plus>=0&&o.probability4Plus<=1)||!CONFIDENCE.includes(o.confidence))return bad('outcome_invalid');
 const pick=(payloadValue,entryValue)=>payloadValue!==undefined?(entryValue!==undefined&&entryValue!==payloadValue?Symbol.for('contradiction'):payloadValue):entryValue;
 const profileVersion=pick(payload.tasteProfileVersion,entry.profileVersion),profileHash=pick(payload.tasteProfileHash,entry.tasteProfileHash),promptVersion=pick(payload.predictionPromptVersion,entry.predictionPromptVersion);
 if([profileVersion,profileHash,promptVersion].some(value=>typeof value==='symbol'))return bad('class_mismatch');
 if(!integer(profileVersion,1))return bad('profile_version_missing');
 if(!HEX64.test(profileHash||''))return bad('profile_hash_invalid');
 if(!integer(promptVersion,1))return bad('prediction_prompt_version_missing');
 if(payload.runId!==undefined&&(!text(payload.runId)||payload.runId.length>100))return bad('version_run_id');
 if(payload.generatedAt!==undefined&&!iso(payload.generatedAt))return bad('version_generated_at');
 // the exact binding: the payload facts that are present must be the facts of the bound occurrence, and a Film spelling of another canonical Film is a mixed identity
 // every binding fact must be PRESENT and equal to the bound occurrence's: an absent identity, hash, schema or prompt is not a binding
 if(typeof payload.filmId!=='string'||!payload.filmId)return bad('payload_film_missing');
 if(payload.filmId.startsWith('film:')?payload.filmId!==filmId:!spellings.has(payload.filmId))return bad(payload.filmId.startsWith('film:')?'mixed_identity':'payload_foreign_film');
 if(payload.fingerprintHash!==bound.hash)return bad('payload_fingerprint');
 if(payload.fingerprintSchemaVersion!==bound.row.schema_version)return bad('payload_fingerprint_schema');
 if(payload.fingerprintPromptVersion!==undefined&&payload.fingerprintPromptVersion!==bound.row.prompt_version)return bad('payload_fingerprint_prompt');
 if(payload.predictionPromptVersion===undefined&&entry.predictionPromptVersion===undefined)return bad('prediction_prompt_version_missing');
 let assessmentJson=null;
 if(entry.assessment!=null){assessmentJson=typeof entry.assessment==='string'?entry.assessment:canon(entry.assessment);try{JSON.parse(assessmentJson);}catch{return bad('assessment_json');}if(bytesOf(assessmentJson)<2||bytesOf(assessmentJson)>3000)return bad('assessment_bytes');}
 // the verified SOURCE object of the version: its key and the digest of exactly the body (payload) the version carries
 if(plainObject(payload)&&(!plainObject(entry.source)||!text(entry.source.objectKey)||entry.source.objectKey.length>400||!HEX64.test(entry.source.contentHash||'')||entry.source.contentHash!==sha256Hex(canon(payload)??'')))return bad('version_source_digest');
 return {versionId,payloadJson,assessmentJson,boundEventId:bound.eventId,
  row:{predicted_rating:o.predictedRating,probability_4plus:o.probability4Plus,confidence:o.confidence,profile_version:profileVersion,profile_hash:profileHash,prediction_prompt_version:promptVersion,run_id:payload.runId??null,generated_at:payload.generatedAt??null,
   bound_fingerprint_generation_id:bound.eventId,bound_fingerprint_hash:bound.hash,bound_fingerprint_schema_version:bound.row.schema_version,payload_json:payloadJson,payload_sha256:sha256Hex(payloadJson)}};
}

export function historicalImportSetOf({filmId,holders,reconciled,identity=null}){
 const bad=(refusal,detail)=>({ok:false,refusal,detail:detail??null});
 if(!text(filmId)||!filmId.startsWith('film:'))return bad('invalid_input','film_id');
 if(!Array.isArray(holders)||!plainObject(reconciled)||!plainObject(reconciled.result)||!Array.isArray(reconciled.records))return bad('invalid_input','import_source');
 // the pinned identity is MANDATORY: the historical spellings the trusted resolver proved to be this Film (never derived from the untrusted payloads themselves)
 // spellings prove holder payloads belong to the Film: a Film with NO holders (a canonical-only recovery or retry Film) genuinely has none, and none is invented
 if(!Array.isArray(identity?.spellings)||(!identity.spellings.length&&holders.length))return bad('invalid_input','identity_spellings_required');
 const result=reconciled.result;
 if(!['chosen','unresolvable','unproven'].includes(result.outcome))return bad('import_unavailable',String(result.reason??result.outcome));
 if(!integer(result.comparatorVersion,1))return bad('invalid_input','comparator_version');
 const byHolder=new Map();let entries=0;const proven=new Set(identity.spellings.filter(x=>typeof x==='string'&&x));
 for(const h of holders){
  if(!plainObject(h)||!text(h.key)||byHolder.has(h.key))return bad('import_source_inconsistent','holder');
  // a typed source problem of the holder (its current fingerprint failed verification) is never imported over
  if(Array.isArray(h.sourceProblems)&&h.sourceProblems.length)return bad('import_source_inconsistent','holder_source_problem');
  const versions=Array.isArray(h.versions)?h.versions:[],generations=Array.isArray(h.generations)?h.generations:[];
  entries+=versions.length+generations.length;
  byHolder.set(h.key,{versions:new Map(versions.map(v=>[v?.versionId,v])),gens:new Map(generations.map(g=>[g?.eventId,g]))});
 }
 // parity by record: every stored entry has exactly one record and every record names a stored entry, so nothing is dropped and nothing is invented
 if(reconciled.records.length!==entries)return bad('import_facts_changed','records_do_not_cover_inventory');
 const seen=new Set(),versionCandidates=[],generationCandidates=[],evidenceOnly=[],fenced=[],spellings=new Set(Array.isArray(identity?.spellings)?identity.spellings.filter(x=>typeof x==='string'&&x):[]);
 for(const r of reconciled.records){
  if(!plainObject(r)||!['prediction','generation'].includes(r.kind)||!text(r.holder)||!text(r.ref)||typeof r.classification!=='string')return bad('import_facts_changed','record');
  const key=recordKey(r.kind,r.holder,r.ref);
  if(seen.has(key))return bad('import_facts_changed','duplicate_record');
  seen.add(key);
  const holder=byHolder.get(r.holder),entry=holder?(r.kind==='prediction'?holder.versions.get(r.ref):holder.gens.get(r.ref)):undefined,digest=entry===undefined?null:canon(entry);
  if(digest===null||sha256Hex(digest)!==r.factDigest)return bad('import_facts_changed',r.kind+':'+r.holder+':'+r.ref);
  // the record must describe THIS entry: the digest binds the raw entry, these bind what the decision claims about it (source, identity, binding, outcome), so a record copied from another holder or altered is refused
  const claims=r.kind==='prediction'?[['boundGeneration',entry.boundGeneration??null],['outcome',entry.outcome??null],['source',entry.source??null]]:[['contentHash',entry.contentHash],['schema',entry.schema],['prompt',entry.prompt],['produced',entry.produced],['generatedAt',entry.generatedAt??null],['invalidatedAt',entry.invalidatedAt??null],['source',entry.source??null]];
  for(const [field,value] of claims)if(r[field]!==undefined&&canon(r[field])!==canon(value))return bad('import_facts_changed','record_'+field+':'+r.holder+':'+r.ref);
  if(r.classification.startsWith('fenced:')){fenced.push({kind:r.kind,holder:r.holder,ref:r.ref,fence:r.classification.slice(7)});continue;}
  // holder membership: anything that is not fenced must come from a historical spelling the trusted resolver proved to be THIS Film
  if(!proven.has(r.holder))return bad('import_source_inconsistent','holder_foreign_film:'+r.holder);
  if(r.kind==='prediction'){
   if(r.classification==='unproven'){evidenceOnly.push({kind:'prediction',holder:r.holder,ref:r.ref,reason:'unproven'});continue;}
   if(r.classification!=='chosen'&&!IMPORT_LINEAGE.includes(r.classification))return bad('import_classification_invalid',r.classification);
   if(r.integrity!=='ok')return bad('import_integrity_not_ok',r.holder+':'+r.ref);
   versionCandidates.push({record:r,entry});
  }else{
   if(r.classification!=='bound'&&r.classification!=='lineage')return bad('import_classification_invalid',r.classification);
   generationCandidates.push({record:r,entry});
  }
 }
 // generations first (a version binds to one): the same occurrence seen under several holders is one row and must agree exactly
 const generations=new Map(),generationProblems=new Map();
 for(const {record,entry} of generationCandidates){
  const shaped=importGenerationShape(entry,record,spellings);
  if(shaped.problem){generationProblems.set(recordKey('generation',record.holder,record.ref),shaped.problem);evidenceOnly.push({kind:'generation',holder:record.holder,ref:record.ref,reason:shaped.problem});continue;}
  const key=recordKey('generation',record.holder,record.ref),prior=generations.get(shaped.eventId);
  if(prior){if(canon(prior.row)!==canon(shaped.row)||canon(prior.content)!==canon(shaped.content))return bad('import_generation_conflict',shaped.eventId);prior.keys.push(key);if(prior.evidenceKind!==shaped.evidenceKind)prior.evidenceKind=null;}   // holders that disagree on how the occurrence was proven prove no current
  else generations.set(shaped.eventId,{...shaped,keys:[key]});
 }
 const versions=new Map();
 for(const {record,entry} of versionCandidates){
  const bound=generations.get(entry.boundGeneration)??null;
  const own=bound&&bound.keys.includes(recordKey('generation',record.holder,entry.boundGeneration));
  const shaped=own?importVersionShape(filmId,entry,record,bound,spellings):{problem:generationProblems.get(recordKey('generation',record.holder,entry.boundGeneration))??'bound_generation_not_importable'};
  if(shaped.problem){
   if(record.classification==='chosen')return bad('chosen_not_importable',shaped.problem);
   evidenceOnly.push({kind:'prediction',holder:record.holder,ref:record.ref,reason:shaped.problem});
   continue;
  }
  const key=recordKey('prediction',record.holder,record.ref),prior=versions.get(shaped.versionId);
  if(prior){
   if(canon(prior.row)!==canon(shaped.row)||prior.assessmentJson!==shaped.assessmentJson||prior.boundEventId!==shaped.boundEventId)return bad('import_version_conflict',shaped.versionId);
   prior.records.push(record);prior.keys.push(key);
  }else versions.set(shaped.versionId,{...shaped,records:[record],keys:[key]});
 }
 // one lineage class per version: the chosen record wins over a duplicate of itself under another spelling; differing lineage classes of one version are ambiguous (lineage is immutable, no guess)
 for(const v of versions.values()){
  const classes=new Set(v.records.map(r=>r.classification));
  if(classes.has('chosen'))v.klass='chosen';
  else if(classes.size===1)v.klass=[...classes][0];
  else return bad('import_classification_ambiguous',v.versionId);
 }
 const list=[...versions.values()].sort((a,b)=>cmp(a.versionId,b.versionId)),chosen=list.filter(v=>v.klass==='chosen');
 if(result.outcome==='chosen'){
  const p=result.pointer;
  if(!plainObject(p)||p.filmId!==filmId||chosen.length!==1||chosen[0].versionId!==p.predictionVersion||chosen[0].boundEventId!==p.fingerprintGeneration)return bad('import_decision_mismatch','chosen_version');
 }else if(chosen.length||(result.outcome==='unproven'&&list.length))return bad('import_decision_mismatch',result.outcome);
 const importable=new Set([...list.flatMap(v=>v.keys),...[...generations.values()].flatMap(g=>g.keys)]);
 return {ok:true,filmId,decision:{outcome:result.outcome,comparatorVersion:result.comparatorVersion,versionId:chosen[0]?.versionId??null,generationEventId:chosen[0]?.boundEventId??null},
  versions:list,generations:[...generations.values()].sort((a,b)=>cmp(a.eventId,b.eventId)),evidenceOnly,fenced,recordKeys:importable};
}
const cmp=(a,b)=>a<b?-1:a>b?1:0;

// The reconciliation rows of one import: one row per non-fenced comparator record (parity by record), the relational target only when this import stores that row, the observed source identity kept separate
// from the reference. Equal to the comparator's own row builder for the same targets (asserted by the test); a demoted record carries the reason it could not become a row.
export function importReconciliationRowsOf(set,reconciled){
 const rows=[],demoted=new Map(set.evidenceOnly.map(e=>[recordKey(e.kind,e.holder,e.ref),e.reason]));
 for(const r of reconciled.records){
  if(r.classification.startsWith('fenced:'))continue;
  const key=recordKey(r.kind,r.holder,r.ref),stored=set.recordKeys.has(key),chosen=r.classification==='chosen'||r.classification==='bound';
  const classification=chosen?'chosen_current':r.classification==='unproven'?'unproven':'lineage';
  const source=plainObject(r.source)?r.source:{};
  const hash=r.kind==='prediction'?(source.contentHash??null):(HEX64.test(r.contentHash||'')?r.contentHash:null);
  const base={historicalKey:r.holder,versionRef:r.ref,kind:r.kind==='prediction'?'prediction':'fingerprint',contentHash:HEX64.test(hash||'')?hash:null,sourceObjectKey:typeof source.objectKey==='string'&&source.objectKey?source.objectKey:null,classification,reason:r.classification,comparatorVersion:set.decision.comparatorVersion};
  const note=demoted.has(key)&&r.classification!=='unproven'?{notImported:demoted.get(key)}:{};
  rows.push(r.kind==='prediction'
   ?{...base,versionId:stored?r.ref:null,explanation:{...(r.explanation??{step:0}),integrity:r.integrity??null,boundGeneration:r.boundGeneration??null,...note}}
   :{...base,generationEventId:stored?r.ref:null,explanation:{generation:true,schema:r.schema??null,prompt:r.prompt??null,produced:r.produced??null,invalidated:r.invalidatedAt!=null,sourceDigest:HEX64.test(source.contentHash||'')?source.contentHash:null,...note}});
 }
 return rows;
}

// Composes the plans of several Films into ONE statement list for a single D1 batch: the shared fence once, then the body of each Film that has something to write (a replay carries nothing). The caller appends
// the P8 acknowledgement statements; the batch is atomic, so the Films and the acknowledgement commit or roll back together. Plans with another fence cannot be composed.
const statementBytes=([sql,params=[]])=>bytesOf(sql)+params.reduce((sum,value)=>sum+literalBytes(value),0);
export function composeImportPlans(plans,{operation:supplied}={}){
 if(!Array.isArray(plans))throw new FilmPredictionError('invalid_input','plans');
 // The composition boundary is bound to the SAME verified operation the acknowledgement is built from: the operation is verified here (P8's pure verification), and every plan must carry its digest AND its exact control
 // guard. A plan built for another operation, or by forging a digest beside a different pin, cannot be composed with this acknowledgement.
 const bound=verifiedOperationPin(supplied);
 if(bound.problem)throw new FilmPredictionError('invalid_input','operation_required: '+bound.problem);
 const expectedGuard=canonicalJson(operationGuard(bound.pin));
 let fence=null,operationDigest=null;const statements=[],films=[];
 for(const plan of plans){
  if(!plan||plan.blocked===true)throw new FilmPredictionError('invalid_input','plan_blocked');
  if(!plan||plan.ok!==true||!Array.isArray(plan.body)||!Array.isArray(plan.fence)||!Array.isArray(plan.guards)||!text(plan.filmId)||!HEX64.test(plan.operationDigest||''))throw new FilmPredictionError('invalid_input','plan');
  if(plan.operationDigest!==bound.pin.digest||!plan.fence.some(item=>canonicalJson(item)===expectedGuard))throw new FilmPredictionError('invalid_input','operation_mismatch');
  operationDigest=plan.operationDigest;
  if(films.includes(plan.filmId))throw new FilmPredictionError('invalid_input','duplicate_film');
  // EVERY plan, a replay included, is checked against the one shared operation fence: a replay is evidence for an acknowledgement only if its owner, pointer and retry state are still the ones it read
  const key=canonicalJson(plan.fence);
  if(fence===null){fence=key;statements.push(...plan.fence);}else if(fence!==key)throw new FilmPredictionError('invalid_input','fence_mismatch');
  statements.push(...(plan.body.length?plan.body:plan.guards));films.push(plan.filmId);
 }
 const budget=budgetProblem(statements);
 if(budget)throw new FilmPredictionError('payload_too_large',budget);
 // the ONE batch of the operation holds this composition AND its mandatory acknowledgement: it must fit the operation's reviewed write allowance (guard-only replays count like any statement)
 const allowance=bound.operation.limits?.maxWriteStatements;
 if(allowance!==undefined&&statements.length+ACK_BATCH_STATEMENTS>allowance)throw new FilmPredictionError('payload_too_large','composed_statements');
 // Recovery is evidence only here: the composed batch can NEVER support a recovery coverage claim or a baseline/closure receipt (G4 owns applying the recovery family), whatever statuses the plans carry.
 const PROVEN=['covered_in_place','none_proven'],recovery={claimable:plans.length>0&&plans.every(plan=>PROVEN.includes(plan.recovery?.status)),owner:'G4',statuses:Object.fromEntries(plans.map(plan=>[plan.filmId,plan.recovery?.status??'not_supplied']))};
 return {statements,films,operationDigest,recovery,accounting:{statements:statements.length,bytes:statements.reduce((sum,item)=>sum+statementBytes(item),0)}};
}
