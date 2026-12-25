// AIR-925 (ADR 0245 node P8): the dormant offline operator that wires the delivered pieces into one reproducible cycle.
// Pieces: the P8 protocol (prediction-shadow-backfill.js, AIR-888), the lease-free import writer (film-prediction-repository.js, AIR-922),
// the legacy-holder loader and the P4 comparator (prediction-legacy-holder-loader.js, film-prediction-reconciler.js, AIR-923),
// the durable acknowledgement carrier (prediction_shadow_ack, migration 0075, AIR-924) and the P18 journal (prediction-migration-control.js).
//
// The Worker, a route and MCP do not import this file. The only script importer is the inert production caller
// scripts/prediction-shadow-operator-production.mjs, which stays write-closed until a later L3 GO. Every database handle,
// object reader and identity resolver is injected. `runOfflineCycle` writes only when the caller passes commit:true
// on those injected handles. It never enables the journal, never flips a marker and never reads the live corpus.
// Contract: docs/reference/data/prediction-shadow-backfill.md. Procedure: docs/runbooks/prediction-shadow-operator.md.
//
// What a cycle does
//   1. Pin the legacy inventory (loader identity, mapping digest, comparison pin) and dry-run it through the real P4 reconciler.
//   2. Refuse a baseline that does not balance. Bind one snapshot token and one operation. The typed receipt is minted only after
//      the import traversal confirms the same manifest and the same counts.
//   3. Check a stored acknowledgement before any write. Each Film is one guarded batch inside the reviewed statement allowance; Films are planned and committed in small groups that share their keyed reads.
//   4. On consume, apply journal evidence onto the snapshot artifact or throw before the acknowledgement moves.
//      only deletion stays unresolved (retry_or_hold and recovery_intent are applied). stage and the auxiliary families stay outside this write.
import * as SB from './prediction-shadow-backfill.js';
import * as L from './prediction-legacy-holder-loader.js';
import * as MC from './prediction-migration-control.js';
import {composeImportPlans, expectedFromOutcome} from './film-prediction-repository.js';
import {reconcileHolders} from './film-prediction-reconciler.js';
import {canonicalJson} from './catalog-enrichment-plan.js';
import {sha256Hex} from './sha256-sync.js';

export const OPERATOR_VERSION = 1;
export class ShadowOperatorError extends Error {
 constructor(code, detail){ super(code + (detail ? ': ' + detail : '')); this.name = 'ShadowOperatorError'; this.code = code; }
}
const failed = (code, detail) => new ShadowOperatorError(code, detail);
const HEX64 = /^[a-f0-9]{64}$/;
// Close identity pin carried beside a verified operation (not part of the binding digest). Prefer the operation field, then review extra.
export function closeInventoryDigestOf(operation, extra){
 if(operation && HEX64.test(String(operation.closeInventoryDigest || ''))) return operation.closeInventoryDigest;
 if(extra && HEX64.test(String(extra.closeInventoryDigest || ''))) return extra.closeInventoryDigest;
 return null;
}
// Comparison pin the close identity digest was hashed with. Commit snapshot_moved must not remint this the way composeCycle remints compatibility.
export function closeComparisonOf(operation, extra){
 if(operation && HEX64.test(String(operation.closeComparison || ''))) return operation.closeComparison;
 if(extra && HEX64.test(String(extra.closeComparison || ''))) return extra.closeComparison;
 return null;
}

// Every P18 family has one disposition. `applied` is reconciled into shadow rows from the journal evidence.
// `outside_scope` is owned by another gate (G4/P11 for the stage) and is not a shadow write.
// `unresolved` stops the pass before the acknowledgement moves: the journal row stays the durable record.
export const FAMILY_DISPOSITION = Object.freeze({
 fingerprint: 'applied', pointer: 'applied', lineage: 'applied', retry_or_hold: 'applied',
 stage: 'outside_scope', manifest: 'outside_scope', run_record: 'outside_scope', source_revision: 'outside_scope', outbox_event: 'outside_scope', profile: 'outside_scope',
 recovery_intent: 'applied', deletion: 'unresolved',
});
const APPLIED_FAMILIES = new Set(Object.entries(FAMILY_DISPOSITION).filter(([, d]) => d === 'applied').map(([k]) => k));
const OUTSIDE_FAMILIES = new Set(Object.entries(FAMILY_DISPOSITION).filter(([, d]) => d === 'outside_scope').map(([k]) => k));

// The keyed ledger over the installed prediction_shadow_ack carrier. One activation, one row. Apply statements and the ack travel in one batch.
export function ackLedger(db){
 if(!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') throw failed('ledger_required', 'an injected database handle');
 return {
  async read(passId){
   const res = await db.prepare('SELECT pass_id, applied_seq, last_commit_id, applied_main, applied_aux, applied_recovery, binding_digest, baseline_receipt, coverage_json FROM prediction_shadow_ack WHERE pass_id=?').bind(passId).all();
   const r = res.results?.[0];
   if(!r) return null;
   return {passId: r.pass_id, appliedSeq: r.applied_seq, lastCommitId: r.last_commit_id, applied: {main: r.applied_main, aux: r.applied_aux, recovery: r.applied_recovery}, bindingDigest: r.binding_digest, baselineReceipt: r.baseline_receipt, coverage: r.coverage_json ? JSON.parse(r.coverage_json) : undefined};
  },
  async commit(statements){
   await db.batch(statements.map(([sql, params]) => db.prepare(sql).bind(...(params || []))));
  },
 };
}

// What an owner GO for the later live operation (AIR-926) must name. This object authorizes nothing.
export function goTemplate(operation, receipt){
 SB.verifyOperation(operation);
 SB.verifyBaselineReceipt(receipt, operation);
 return {
  kind: 'prediction_p8_offline_go_template', version: OPERATOR_VERSION,
  names: {bindingDigest: operation.digest, tokenDigest: operation.token.digest, manifestDigest: operation.manifestDigest, receiptDigest: receipt.digest, passId: operation.token.passId, activatedSeq: operation.token.activatedSeq},
  counts: {...operation.counts}, limits: {...operation.limits},
  stop: ['pass_identity_changed', 'fence_epoch_changed', 'binding_mismatch', 'baseline_receipt_mismatch', 'plan_blocked', 'replan_refused', 'ack_unknown', 'ack_transition_invalid', 'applied_vector_invalid', 'applied_vector_mismatch', 'generation_out_of_order', 'owner stop'],
  recovery: 'Forward reconciliation from the stored prediction_shadow_ack row of this pass. No destructive rollback, no automatic retry, no enable, no marker change. P4 unavailable (import_unavailable) is a classified no-write: the artifact row is absent, nothing is imported, and the corpus continues. Every other plan refusal is reported and stops the corpus; it is not skipped. A supplement of an acknowledged pass instead lists a single refused Film as an exception (never restated) and stops on global or repeated refusals.',
  livePreflightStillRequired: ['live control row, both markers, three stream counters and the journal high-water', 'ENABLE (L2) read-back before any snapshot, under its own owner GO', 'a real corpus dry-run whose counts are reviewed before the shadow-write GO', 'exact live binding of this template to that reviewed dry-run; an offline manifest is not that binding'],
  notAuthorizedByThisTemplate: ['ENABLE', 'journal activation', 'live corpus read', 'shadow write', 'marker flip', 'flag change', 'Scheduled Task', 'Access change'],
 };
}

// Bind a COMPLETE, proven dry-run to one operation. This does not mint the baseline receipt: the receipt exists only after the import
// traversal has finished with the same manifest, the same counts and a proven closing coverage (`completedReceipt`).
export function reviewBaseline({control, sourcePin, baseline, limits}){
 if(!baseline || baseline.problem) return {ok: false, problem: baseline?.problem || 'inputs_required', baseline: baseline || null, receipt: null};
 if(!baseline.extra?.coverage?.proven) return {ok: false, problem: 'loader_coverage_unproven', baseline, receipt: null};
 if(!sourcePin || sourcePin.loaderVersion !== L.LOADER_VERSION) return {ok: false, problem: 'source_pin_required', receipt: null};
 let token, operation;
 try{
  token = SB.snapshotToken(control, {source: sourcePin});
  operation = SB.operationBinding({token, manifestDigest: baseline.extra.manifestDigest, counts: baseline.counts, limits});
 }catch(error){
  return {ok: false, problem: error.code || 'binding_failed', detail: String(error.message || error), receipt: null};
 }
 const closeInventoryDigest = closeInventoryDigestOf(null, baseline.extra);
 const closeComparison = closeComparisonOf(null, baseline.extra);
 const closePins = {};
 if(closeInventoryDigest) closePins.closeInventoryDigest = closeInventoryDigest;
 if(closeComparison) closePins.closeComparison = closeComparison;
 if(Object.keys(closePins).length) operation = {...operation, ...closePins};
 return {ok: true, token, operation, receipt: null, counts: baseline.counts, extra: {...(baseline.extra || {}), ...closePins}, envelopes: {enable: SB.enableEnvelope({control}), shadow: SB.shadowWriteEnvelope({token, manifestDigest: operation.manifestDigest, counts: operation.counts, limits: operation.limits})}};
}

export function completedReceipt(operation, measured){
 const receipt = SB.baselineReceiptOf({operation, counts: measured});
 return {receipt, go: goTemplate(operation, receipt)};
}

export function historicalInput({filmId, item, operation, sourcePin, resolve, assess, spellingsOf, expected, controlRecords = null}){
 // The writer requires sourceObservation === token.source. A reminted inventoryPin after
 // compose is not a different observation unless mapping moved (already fenced).
 const observation = operation?.token?.source || sourcePin;
 const reconciled = reconcileHolders({film: filmId, holders: item.holders}, {resolve, assess});
 return {
  filmId, expected, holders: item.holders, reconciled,
  identity: {spellings: spellingsOf(filmId)},
  provider: {recompute: async () => reconcileHolders({film: filmId, holders: item.holders}, {resolve, assess}), sourcePin: observation},
  sourceObservation: observation,
  fence: {control: {journalActive: true, operation}},
  ...(controlRecords ? {controlRecords} : {}),
 };
}

async function inventoryPin(ctx){
 if(typeof ctx.readMappingDigest !== 'function') throw failed('mapping_reader_required', 'readMappingDigest must re-read the live mapping, not echo a stored string');
 const observed = await ctx.readMappingDigest();
 if(observed !== ctx.mappingDigest) return {moved: true, observed};
 const identity = await L.readInventoryIdentity(ctx.legacyDb);
 const sourcePin = L.sourcePinOf(identity, ctx.mappingDigest, ctx.compatibility.pin);
 const pin = {identity, mappingDigest: ctx.mappingDigest, readMappingDigest: ctx.readMappingDigest, comparison: ctx.compatibility.pin, mappingStartObserved: true};
 return {identity, sourcePin, pin};
}

function loaderOptions(ctx, pin, limits){
 return {db: ctx.legacyDb, readObject: ctx.readObject, resolve: ctx.resolve, spellingsOf: ctx.spellingsOf, compatibility: ctx.compatibility, pin, ...(limits ? {limits} : {})};
}

export async function collectItems(options){
 const items = [];
 const inventory = L.createInventory(options);
 for await (const item of inventory.items) items.push(item);
 // a partial list is never handed on as the corpus: a holdpoint or a stop is a typed failure
 const report = inventory.report();
 if(report.status !== 'complete') throw failed('retained_items_incomplete', report.status + (report.reason ? ' ' + report.reason : ''));
 return items;
}

// One Film. The plan's own statements are the write batch; they are never gathered into one corpus-sized acknowledgement.
export async function planOneFilm({repo, item, operation, sourcePin, resolve, assess, spellingsOf, controlRecords = null, current = null}){
 if(!item?.film) return {ok: true, fenced: true, filmId: null, statements: []};
 current = current || await repo.readCurrent([item.film]);
 const expected = expectedFromOutcome(current[item.film]) || {state: 'absent'};
 const input = historicalInput({filmId: item.film, item, operation, sourcePin, resolve, assess, spellingsOf, expected, controlRecords});
 const plan = await repo.planHistoricalImport(input);
 if(!plan.ok) return {ok: false, filmId: item.film, code: plan.refusal || plan.code || 'refused', detail: plan.detail || null, blocked: plan.blocked === true, holds: plan.holds || [], decisionChanged: plan.decisionChanged || []};
 const allowance = operation.limits?.maxWriteStatements;
 const measured = plan.statements.length + SB.ACK_BATCH_STATEMENTS;
 if(allowance !== undefined && measured > allowance) return {ok: false, filmId: item.film, code: 'resource_limited', detail: 'maxWriteStatements', measured};
 return {ok: true, filmId: item.film, plan, statements: plan.statements, measured, accounting: plan.accounting};
}

// A journal group is applied only from its own evidence, onto the snapshot artifact of the completed baseline.
// A family this operator cannot prove stops the group before any statement is returned, so the acknowledgement does not move.
export function applyJournalEvidence(item, events){
 if(!item || !Array.isArray(item.holders)) return {stop: 'snapshot_artifact_required'};
 const copy = structuredClone(item);
 for(const ev of events){
  const disposition = FAMILY_DISPOSITION[ev.family];
  if(disposition !== 'applied') continue;
  if(ev.family === 'fingerprint'){
   const row = ev.evidence?.row;
   const hash = row?.fingerprint_hash;
   const invalidated = row?.invalidated_at ?? null;
   const key = row?.film_id;
   const generatedAt = row?.generated_at ?? null;
   if(typeof hash !== 'string' || invalidated == null || typeof key !== 'string' || generatedAt == null) return {stop: 'change_unproven', family: ev.family, detail: 'fingerprint evidence does not name one generation'};
   const hits = [];
   for(const holder of copy.holders){
    if(holder.key !== key && holder.filmId !== key) continue;
    for(const gen of holder.generations || []){
     if(gen.contentHash === hash && (gen.generatedAt === generatedAt || gen.generated_at === generatedAt)) hits.push(gen);
    }
   }
   if(hits.length !== 1) return {stop: 'change_unproven', family: ev.family, detail: hits.length ? 'more than one generation matches this evidence' : 'no snapshot generation matches this key, hash and generatedAt'};
   hits[0].invalidatedAt = invalidated;
  }else return {stop: 'change_unproven', family: ev.family, detail: 'this family is not composed from the journal evidence yet'};
 }
 return {item: copy};
}


// ---- item 1: the journal-proven catch-up of new occurrences, pointer, lineage and new Films ---------------------------------------------------------------------------------------------------------------
// The snapshot item of a Film (its holders) is EVOLVED by the journal evidence of a group, never re-read from the live legacy source: the evidence rows are the exact rows the producer committed (P18), their immutable
// objects are read by key and verified against their digests by the loader reader (`holderFromRows`), and only the NEW facts are derived. Facts already in the holder keep their exact binding, so a replay composes to guards.
// Anything the evidence cannot prove (a pointer replaced without its lineage rotation, a removal, two observed currents, an object that fails its digest) is a typed `change_unproven`, never a guess.
const rowOfRef = ref => ({...ref.row, r2_key: ref.objectKey, content_sha256: ref.contentHash});
const refIdentity = ref => canonicalJson([ref.kind, ref.objectKey, ref.contentHash, ref.stamp ?? null]);
const unproven = detail => ({stop: 'change_unproven', detail});
const spellingOfEvent = ev => ev.evidence?.row?.film_id ?? ev.evidence?.filmId;

function currentRowOf(holder){
 const current = (holder.generations || []).filter(g => g.evidenceKind === 'observed_current');
 if(current.length > 1) return unproven('more than one observed current occurrence');
 if(!current.length) return {row: null, gen: null};
 const g = current[0];
 if(!g.source?.objectKey || !g.legacyRecord) return unproven('the observed current occurrence has no row to rebuild');
 return {gen: g, row: {film_id: holder.key, fingerprint_hash: g.contentHash, schema_version: g.schema, prompt_version: g.prompt, generated_at: g.generatedAt ?? null, invalidated_at: g.invalidatedAt ?? null, r2_key: g.source.objectKey, content_sha256: g.source.contentHash, features_json: JSON.stringify(g.legacyRecord)}};
}
function refsOf(holder, kind){ return (holder.versions || []).flatMap(v => (v.refs || []).filter(ref => ref.kind === kind).map(ref => ({version: v, ref}))); }

async function evolveSpelling({holder, events, loaderCtx}){
 const key = holder.key;
 let current = currentRowOf(holder);
 if(current.stop) return current;
 let newCurrent = null;
 const lineageRows = [], rotated = new Set();
 let pointerRow = null, pointerSeen = false;
 for(const ev of events){
  const row = ev.evidence?.row;
  if(!['fingerprint', 'pointer', 'lineage'].includes(ev.family)) return unproven('the ' + ev.family + ' family is not composed from the journal evidence yet');
  if(ev.family === 'fingerprint'){
   if(!row || typeof row.fingerprint_hash !== 'string') return unproven('fingerprint evidence carries no row');
   const same = (holder.generations || []).filter(g => g.contentHash === row.fingerprint_hash && (row.schema_version === undefined || g.schema === row.schema_version) && (row.prompt_version === undefined || g.prompt === row.prompt_version) && (g.generatedAt ?? null) === (row.generated_at ?? null));
   if(same.length > 1) return unproven('more than one generation matches this evidence');
   if(same.length === 1){
    // the same occurrence: only the forward-only invalidation can differ, and a recorded invalidation is never undone
    const g = same[0];
    if(row.invalidated_at != null){ if(g.invalidatedAt != null && g.invalidatedAt !== row.invalidated_at) return unproven('invalidation already recorded with another time'); g.invalidatedAt = row.invalidated_at; }
    else if(g.invalidatedAt != null) return unproven('an invalidation is never undone');
    if(newCurrent && newCurrent.generated_at === row.generated_at && newCurrent.fingerprint_hash === row.fingerprint_hash) newCurrent.invalidated_at = row.invalidated_at ?? newCurrent.invalidated_at;
    continue;
   }
   if(!(typeof row.generated_at === 'string')) return unproven('a new occurrence needs its generation stamp');
   newCurrent = {...row, film_id: key};
  }else if(ev.family === 'pointer'){
   if(ev.kind === 'removed') return unproven('a pointer removal is not composed from the journal');
   if(!row || row.film_id !== key) return unproven('pointer evidence names another key');
   pointerRow = row; pointerSeen = true;
  }else if(ev.family === 'lineage'){
   if(ev.kind === 'removed'){ continue; }   // the shadow lineage is append-only history: a legacy retention removal is not a shadow change
   if(!row || row.film_id !== key) return unproven('lineage evidence names another key');
   lineageRows.push(row);
   if(typeof ev.evidence?.rotatedOut === 'string') rotated.add(ev.evidence.rotatedOut);
  }
 }
 if(newCurrent){
  if(current.gen) current.gen.evidenceKind = 'journal_proven';   // the stored occurrence columns are unchanged; only its place as the source current ends
  current = {gen: null, row: newCurrent};
 }
 if(pointerSeen){
  const heldPointers = refsOf(holder, 'pointer');
  if(heldPointers.length > 1) return unproven('more than one held pointer reference');
  const old = heldPointers[0];
  if(old && !(old.ref.objectKey === pointerRow.r2_key && old.ref.contentHash === pointerRow.content_sha256)){
   // a replaced pointer must rotate into the lineage in the same evidence: otherwise the displaced version has no proven reference
   if(!rotated.has(old.ref.contentHash) && !lineageRows.some(r => r.content_sha256 === old.ref.contentHash)) return unproven('pointer replaced without its lineage rotation');
   old.version.refs = old.version.refs.filter(ref => refIdentity(ref) !== refIdentity(old.ref));
  }
 }
 if(!newCurrent && !pointerSeen && !lineageRows.length) return {holder, changed: true};
 const built = await L.holderFromRows(loaderCtx, key, {fingerprint: current.row, pointer: pointerSeen ? pointerRow : null, lineage: lineageRows});
 const known = new Map((holder.versions || []).map(v => [v.versionId, v]));
 const needed = new Set();
 for(const v of built.holder.versions){
  const had = known.get(v.versionId);
  if(had){
   const have = new Set((had.refs || []).map(refIdentity));
   for(const ref of v.refs || []) if(!have.has(refIdentity(ref))) had.refs.push(ref);
  }else{ holder.versions.push(v); if(v.boundGeneration) needed.add(v.boundGeneration); }
 }
 const curGen = built.holder.generations.find(g => g.evidenceKind === 'observed_current');
 if(curGen && (newCurrent || !current.gen)) needed.add(curGen.eventId);
 const held = new Set((holder.generations || []).map(g => g.eventId));
 for(const g of built.holder.generations) if(needed.has(g.eventId) && !held.has(g.eventId)) holder.generations.push(g);
 if(built.holder.sourceProblems) holder.sourceProblems = [...(holder.sourceProblems || []), ...built.holder.sourceProblems];
 return {holder, changed: true};
}

export async function evolveItem({item, filmId, events, resolve, loaderCtx}){
 const copy = item ? structuredClone(item) : {film: filmId, holders: [], loader: {ownerKey: null, spellings: [], problems: []}};
 const bySpelling = new Map();
 for(const ev of events){
  const spelling = spellingOfEvent(ev);
  if(typeof spelling !== 'string') return unproven('evidence names no key');
  if(!bySpelling.has(spelling)) bySpelling.set(spelling, []);
  bySpelling.get(spelling).push(ev);
 }
 for(const [spelling, list] of [...bySpelling.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)){
  if(spelling !== filmId){
   const found = typeof resolve === 'function' ? resolve(spelling) : null;
   if(!found || found.filmId !== filmId) return unproven('key does not resolve to this Film: ' + spelling);
  }
  let holder = copy.holders.find(h => h.key === spelling);
  if(!holder){ holder = {key: spelling, versions: [], generations: []}; copy.holders.push(holder); copy.loader.spellings = [...new Set([...(copy.loader.spellings || []), spelling])].sort(); }
  const out = await evolveSpelling({holder, events: list, loaderCtx});
  if(out.stop) return out;
 }
 copy.holders.sort((a, b) => a.key < b.key ? -1 : 1);
 return {item: copy};
}

function reassemble(events){
 const plain = [], groups = new Map();
 for(const ev of events){
  const row = ev.evidence?.row;
  const field = row && Object.keys(row).find(key => key.endsWith('_pieces') && Number.isInteger(row[key]));
  if(!field){ plain.push(ev); continue; }
  const name = field.slice(0, -'_pieces'.length);
  const id = ev.family + '\n' + canonicalJson({kind: ev.kind, evidence: {...ev.evidence, row: {...row, [name]: '', [field]: 0, [name + '_piece']: 0}}});
  if(!groups.has(id)) groups.set(id, []);
  groups.get(id).push({ev, name, field});
 }
 for(const parts of groups.values()){
  parts.sort((a, b) => a.ev.evidence.row[a.name + '_piece'] - b.ev.evidence.row[b.name + '_piece']);
  const first = parts[0], count = first.ev.evidence.row[first.field];
  if(parts.length !== count || parts.some((part, i) => part.ev.evidence.row[part.name + '_piece'] !== i)) return {stop: 'chunk_incomplete'};
  const text = parts.map(part => part.ev.evidence.row[part.name]).join('');
  const { [first.field]: _pieces, [first.name + '_piece']: _piece, ...rest } = first.ev.evidence.row;
  plain.push({...first.ev, evidence: {...first.ev.evidence, row: {...rest, [first.name]: text}}});
 }
 return {events: plain};
}
function canonicalFilm(evidence, resolve, known){
 const spelling = evidence?.filmId;
 if(typeof spelling !== 'string') return null;
 if(typeof resolve === 'function'){
  const found = resolve(spelling);
  if(found && typeof found.filmId === 'string') return found.filmId;
 }
 return known.has(spelling) ? spelling : null;
}

// The retry or hold state of one Film after a run of journal events (commit order). The committed ADR 0152 record travels as the exact
// `record_json` (AIR-925 producer repair): the typed descriptor must be exactly the one that record derives, a removal is the null record,
// and two spellings of one Film that end in different records are a conflict, never a guess. The record becomes the plan's control record.
function retryRecordOf(events, filmId, resolve){
 const last = new Map();
 for(const ev of events) last.set(ev.evidence?.filmId, ev);
 const results = [];
 for(const [spelling, ev] of [...last.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)){
  if(typeof spelling !== 'string') return {stop: 'change_unproven', detail: 'retry evidence names no key'};
  if(spelling !== filmId){
   const found = typeof resolve === 'function' ? resolve(spelling) : null;
   if(!found || found.filmId !== filmId) return {stop: 'change_unproven', detail: 'retry key does not resolve to this Film: ' + spelling};
  }
  if(ev.kind === 'removed'){ results.push(null); continue; }
  const text = ev.evidence?.row?.record_json;
  if(typeof text !== 'string') return {stop: 'change_unproven', detail: 'retry evidence carries no exact record'};
  let record;
  try{ record = JSON.parse(text); }catch{ return {stop: 'change_unproven', detail: 'retry record is not valid JSON'}; }
  if(!record || typeof record !== 'object' || Array.isArray(record)) return {stop: 'change_unproven', detail: 'retry record is not an object'};
  const d = ev.evidence;
  results.push({filmId, record: {state: d.state, reason: d.reason, until: d.until ?? null, record}});
 }
 if(!results.length) return {record: undefined};
 if(results.some(r => canonicalJson(r) !== canonicalJson(results[0]))) return {stop: 'change_unproven', detail: 'ambiguous_retry_records'};
 return {record: results[0]};
}

// Recovery intent and cohort evidence (AIR-925, G4-A consumer). The recovery family keeps its OWN authority: the existing 0024 tables are authoritative for the canonical Film's reads, reservations and
// active uniqueness, and the producer journals exact rows of them (#1632). The consumer therefore writes NOTHING into that family: it proves the journaled rows are covered in place by the authoritative rows
// (immutable columns equal, lifecycle never behind, revision never behind) and hands each Film's record to the import plan, whose typed coverage proof must be `covered_in_place` or `moved_forward`.
const COHORT_IMMUTABLE = ['idempotency_key', 'scope_hash', 'request_digest', 'mode', 'film_count', 'created_at', 'expires_at'];
const cohortRecordOf = row => ({cohortId: row.cohort_id, idempotencyKey: row.idempotency_key, scopeHash: row.scope_hash, requestDigest: row.request_digest, mode: row.mode, filmCount: row.film_count, state: row.state, createdAt: row.created_at, expiresAt: row.expires_at, cancelledAt: row.cancelled_at ?? null});
const intentRecordOf = row => ({cohortId: row.cohort_id, filmId: row.film_id ?? null, canonicalFilmId: row.canonical_film_id, tmdb: row.tmdb ?? null, lid: row.lid ?? null, mode: row.mode, predictionToken: row.prediction_token, fingerprintToken: row.fingerprint_token ?? null, state: row.state, createdAt: row.created_at, expiresAt: row.expires_at, closedAt: row.closed_at ?? null});
function recoveryEventOf(ev, resolve){
 const d = ev.evidence || {}, row = d.row;
 if(!row || typeof row !== 'object' || typeof row.cohort_id !== 'string' || row.cohort_id !== d.cohortId) return {stop: 'change_unproven', detail: 'recovery evidence carries no exact row of its cohort'};
 if(typeof d.state === 'string' && d.state.startsWith('cohort:')){
  if(row.scope !== 'cohort' || d.filmId != null) return {stop: 'change_unproven', detail: 'recovery cohort evidence is malformed'};
  const {scope, ...cohort} = row;
  return {scope: 'cohort', row: cohort};
 }
 if(typeof row.canonical_film_id !== 'string' || !row.canonical_film_id.startsWith('film:')) return {stop: 'change_unproven', detail: 'recovery intent evidence names no canonical Film'};
 if(row.film_id != null){
  const found = typeof resolve === 'function' ? resolve(row.film_id) : null;
  if(!found || found.filmId !== row.canonical_film_id) return {stop: 'change_unproven', detail: 'recovery intent key does not resolve to its canonical Film: ' + row.film_id};
 }
 return {scope: 'intent', row, canonical: row.canonical_film_id};
}

export function journalApply({operation, snapshotItems, sourcePin, repo, resolve, assess, spellingsOf, readObject, compatibility, loaderLimits, classified, evolved, baselineFilms, witness}){
 const noted = classified || [];
 const byFilm = new Map((snapshotItems || []).filter(it => it?.film).map(it => [it.film, it]));
 const loaderCtx = {readObject, compatibility, limits: loaderLimits};
 return async (groups, meta = {}) => {
  const plans = [], batchItems = [];
  const touched = new Map(), retried = new Map(), recoveryEvents = [];
  let recoveryRevision = null;
  for(const group of groups){
   const revMatch = /^p18:recovery:(\d+)$/.exec(String(group.commitId));
   if(revMatch) recoveryRevision = Math.max(recoveryRevision ?? 0, Number(revMatch[1]));
   const assembled = reassemble(group.events || []);
   if(assembled.stop) throw failed(assembled.stop, group.commitId);
   for(const ev of assembled.events){
    const disposition = FAMILY_DISPOSITION[ev.family] || 'unresolved';
    const filmId = canonicalFilm(ev.evidence, resolve, byFilm);
    if(disposition === 'unresolved') throw failed('unresolved_family', ev.family + (filmId ? ' ' + filmId : ''));
    if(disposition === 'outside_scope'){
     noted.push({commitId: group.commitId, family: ev.family, filmId, disposition, applied: false, reason: ev.family === 'stage' ? 'aux_stage_not_inventoried' : 'outside_shadow_import'});
     throw failed('outside_scope', ev.family);
    }
    const row = ev.evidence?.row;
    if(row && typeof row.r2_key === 'string' && typeof row.content_sha256 === 'string'){
     if(typeof readObject !== 'function') throw failed('change_unproven', 'retained object reader required');
     const got = await readObject(row.r2_key, {maxBytes: 8 * 1024 * 1024});
     // the producer's digest is the SHA-256 of the canonical JSON of the parsed body (the loader reader and prediction-d1 `verified` agree), not of the stored text
     let digest = null;
     try{ digest = got && typeof got.text === 'string' ? sha256Hex(canonicalJson(JSON.parse(got.text))) : null; }catch{ digest = null; }
     if(digest !== row.content_sha256) throw failed('change_unproven', 'retained object digest ' + row.r2_key);
    }
    if(ev.family === 'recovery_intent'){
     const rec = recoveryEventOf(ev, resolve);
     if(rec.stop) throw failed(rec.stop, rec.detail);
     recoveryEvents.push(rec);
     continue;
    }
    if(typeof filmId !== 'string') throw failed('change_unproven', 'identity unproven for the evidence of ' + ev.family);
    const bucket = ev.family === 'retry_or_hold' ? retried : touched;
    if(!bucket.has(filmId)) bucket.set(filmId, []);
    bucket.get(filmId).push(ev);
   }
  }
  // recovery: cohort and intent rows (last journaled row per identity) must be covered in place by the authoritative family
  const lastCohort = new Map(), lastIntent = new Map(), recoveredBy = new Map();
  for(const rec of recoveryEvents){
   if(rec.scope === 'cohort') lastCohort.set(rec.row.cohort_id, rec.row);
   else lastIntent.set(rec.row.cohort_id + '|' + (rec.row.film_id ?? rec.canonical), rec.row);
  }
  let recoveryState = null;
  if(recoveryEvents.length || recoveryRevision !== null){
   recoveryState = await repo.readRecoveryState([...lastCohort.keys(), ...[...lastIntent.values()].map(row => row.cohort_id)], [...lastIntent.values()].map(row => row.canonical_film_id));
   if(recoveryState.unavailable) throw failed('change_unproven', recoveryState.unavailable);
   if(!Number.isInteger(recoveryState.revision) || (recoveryRevision !== null && recoveryState.revision < recoveryRevision)) throw failed('change_unproven', 'recovery_revision_unproven: stored ' + recoveryState.revision + ' behind journaled ' + recoveryRevision);
   for(const [cohortId, row] of lastCohort){
    const stored = recoveryState.cohorts.get(cohortId);
    if(!stored) throw failed('change_unproven', 'recovery_row_missing: cohort ' + cohortId);
    if(COHORT_IMMUTABLE.some(col => (row[col] ?? null) !== (stored[col] ?? null))) throw failed('change_unproven', 'recovery_row_conflict: cohort ' + cohortId);
    // the journal is the only proof of a lifecycle: the stored cohort must be exactly the last journaled state. A stored state AHEAD of the journaled one is not proven by a larger revision; the group carrying that history must be in the pass
    if(row.state !== stored.state || (row.cancelled_at ?? null) !== (stored.cancelled_at ?? null)) throw failed('change_unproven', 'recovery_lifecycle_unproven: cohort ' + cohortId);
   }
   for(const row of lastIntent.values()){
    const cohort = lastCohort.get(row.cohort_id) || recoveryState.cohorts.get(row.cohort_id);
    if(!cohort) throw failed('change_unproven', 'recovery_row_missing: cohort ' + row.cohort_id);
    if(!recoveredBy.has(row.canonical_film_id)) recoveredBy.set(row.canonical_film_id, []);
    recoveredBy.get(row.canonical_film_id).push({filmId: row.canonical_film_id, sourceKeys: [row.film_id ?? row.canonical_film_id], record: {cohort: cohortRecordOf(cohort), intent: intentRecordOf(row)}});
   }
  }
  for(const filmId of [...new Set([...touched.keys(), ...retried.keys(), ...recoveredBy.keys()])].sort()){
   const events = touched.get(filmId) || [];
   if(typeof compatibility !== 'function') throw failed('change_unproven', 'the compatibility provider is required to compose journal evidence');
   // a Film of the baseline must be in the artifact the caller passed back; only a Film the baseline never held is built from evidence alone
   if(!byFilm.has(filmId) && baselineFilms && baselineFilms.has(filmId)) throw failed('change_unproven', 'film not in the snapshot artifact: ' + filmId);
   // Canonical admission, not prediction existence, owns Film identity: the evidence key resolved to a canonical Film above, so a Film with retry or hold evidence and no prediction artifact
   // is composed from an empty holder set (no version, no generation) and receives only its control record. The prediction writer admits nothing; a Film the baseline held stays guarded above.
   const composed = await evolveItem({item: byFilm.get(filmId) || null, filmId, events, resolve, loaderCtx});
   if(composed.stop) throw failed(composed.stop, filmId + (composed.detail ? ' ' + composed.detail : ''));
   const retry = retried.has(filmId) ? retryRecordOf(retried.get(filmId), filmId, resolve) : undefined;
   if(retry && retry.stop) throw failed(retry.stop, filmId + ' ' + retry.detail);
   const recoveryRecords = recoveredBy.get(filmId);
   const controlRecords = retry || recoveryRecords ? {...(retry ? {retry: retry.record} : {}), ...(recoveryRecords ? {recovery: {mapped: recoveryRecords, revision: recoveryRevision ?? recoveryState.revision, sourceScope: sourcePin.inventoryDigest, complete: true}} : {})} : null;
   const planned = await planOneFilm({repo, item: composed.item, operation, sourcePin, resolve, assess, spellingsOf, controlRecords});
   if(!planned.ok) throw failed(planned.blocked ? 'plan_blocked' : (planned.code || 'replan_refused'), filmId + (planned.detail ? ' ' + planned.detail : ''));
   if(recoveryRecords){
    const status = planned.plan.recovery?.status;
    if(status !== 'covered_in_place') throw failed('change_unproven', 'recovery_not_covered: ' + filmId + ' ' + status + ' ' + (planned.plan.recovery?.blocker || ''));
   }
   plans.push(planned.plan);
   if(evolved) evolved.set(filmId, composed.item);
   batchItems.push([filmId, composed.item]);
   noted.push({filmId, disposition: 'applied', applied: true, statements: planned.statements.length});
  }
  // the recovery proof read above is bound to the very ack it supports: the same batch re-checks the stored revision and every journaled cohort/intent row
  const recoveryWitness = recoveryState ? repo.recoveryWitnessStatements({observed: {revision: recoveryState.revision, cohorts: recoveryState.cohorts, intents: recoveryState.intents, films: recoveryState.films, active: recoveryState.active}}) : [];
  if(!plans.length) return recoveryWitness;
  const batch = composeImportPlans(plans, {operation});
  // The witness rows of every Film this batch changed travel in the SAME batch as the acknowledgement they belong to (the keyed durable binding of the artifact to the ack).
  const stamp = groups[groups.length - 1]?.lastSeq;
  const rows = [];
  if(witness){
   if(typeof meta.passId !== 'string' || !Number.isInteger(stamp)) throw failed('change_unproven', 'the witness binding needs the pass and the group sequence');
   for(const [film, item] of batchItems){
    const text = JSON.stringify(item);
    if(text.length > WITNESS_MAX_JSON) throw failed('artifact_witness_too_large', film);
    const digest = holderDigest(item), held = witness.get(film);
    rows.push(...repo.artifactWitnessAdvance(meta.passId, film, digest, text, stamp, held ? held.holder_digest : null));
    witness.set(film, {holder_digest: digest, evolved_json: text, applied_seq: stamp});
   }
  }
  return [...batch.statements, ...rows, ...recoveryWitness];
 };
}

const CONTROL_ABSENT = new Set(['queue_absent', 'recovery_not_installed', 'recovery_revision_absent']);
// Baseline recovery composition (G4-A): the delivered loader's complete pinned cohort, intent and revision facts become, per canonical Film, the exact mapped records the import plan proves against the existing family.
// A canonical-only intent (no historical key) carries `filmId: null`. Nothing here writes the recovery family and no prediction or legacy key is invented for a recovery-only Film.
function recoveryByFilm(recovery, sourcePin){
 const out = new Map();
 if(!recovery || recovery.complete !== true || !Number.isInteger(recovery.revision)) return out;
 const cohorts = new Map((recovery.cohorts || []).map(c => [c.cohortId, c]));
 for(const m of recovery.intents?.mapped || []){
  const c = cohorts.get(m.cohortId), r = m.record;
  if(!c || !r) return null; // an intent whose cohort the pinned traversal did not read is unproven
  const sourceKey = (m.sourceKeys || [])[0];
  const intent = {cohortId: r.cohortId, filmId: sourceKey === r.canonicalFilmId ? null : sourceKey ?? null, canonicalFilmId: r.canonicalFilmId, tmdb: r.tmdb ?? null, lid: r.lid ?? null, mode: r.mode, predictionToken: r.tokens?.prediction, fingerprintToken: r.tokens?.fingerprint ?? null, state: r.state, createdAt: r.createdAt, expiresAt: r.expiresAt, closedAt: r.closedAt ?? null};
  const cohort = {cohortId: c.cohortId, idempotencyKey: c.idempotencyKey, scopeHash: c.scopeHash, requestDigest: c.requestDigest, mode: c.mode, filmCount: c.filmCount, state: c.state, createdAt: c.createdAt, expiresAt: c.expiresAt, cancelledAt: c.cancelledAt ?? null};
  if(!out.has(m.filmId)) out.set(m.filmId, {mapped: [], revision: recovery.revision, sourceScope: sourcePin.inventoryDigest, complete: true});
  out.get(m.filmId).mapped.push({filmId: m.filmId, sourceKeys: [...m.sourceKeys].sort(), record: {cohort, intent}});
 }
 return out;
}

function controlGate(control, films){
 if(!control) return {problem: 'control_unread'};
 const problems = control.accounting?.problems || [];
 // unread codes stay distinct: digest inequality is `mapping_moved`, a throw from the mapping re-read is `mapping_read_failed`. Both stop the commit as `control_unproven` with that code in `codes`; they are not folded into each other.
 const unread = problems.filter(code => !CONTROL_ABSENT.has(code));
 if(unread.length) return {problem: 'control_unproven', codes: unread};
 if(control.retry && control.retry.complete === false && !problems.includes('queue_absent')) return {problem: 'retry_incomplete'};
 if(control.retry && control.retry.mappingResolved === false) return {problem: 'retry_mapping_unresolved', deferred: control.retry.deferred || []};
 if(control.recovery){
  if(control.recovery.inventoryComplete === false) return {problem: 'recovery_incomplete'};
  if(control.recovery.mappingResolved === false || (control.recovery.conflicts || []).length) return {problem: 'recovery_mapping_unresolved', deferred: control.recovery.deferred || []};
  if(control.recovery.complete !== true || !Number.isInteger(control.recovery.revision) || recoveryByFilm(control.recovery, {inventoryDigest: null}) === null) return {problem: 'recovery_not_applied', reason: 'the pinned recovery inventory is incomplete or has an intent without its cohort'};
 }
 // control-only Films (retry or recovery records of an admitted Film with no prediction holders) are imported as empty-holder baseline members, never refused and never given a prediction
 const controlOnly = films ? controlOnlyFilms(control, films) : [];
 return {problem: null, controlOnly, retry: problems.includes('queue_absent') ? 'retry_absent' : 'checked', recovery: problems.includes('recovery_not_installed') || problems.includes('recovery_revision_absent') ? 'recovery_absent' : 'checked'};
}

async function* tap(source, sink, seen){
 for await(const item of source){ sink.current = item; seen.push(item); yield item; }
}

function seal(body){
 const cp = {v: 1, ...body};
 return {...cp, digest: sha256Hex(canonicalJson(cp))};
}
function holderDigest(item){ return sha256Hex(canonicalJson(item.holders)); }
// The artifact after a consumed batch: the items of the Films the journal changed replace their snapshot items, a Film the journal admitted is added, and every digest index row follows its item. Nothing else moves.
function evolveArtifact(items, witness, evolved){
 if(!evolved.size) return {};
 const byFilm = new Map(items.map(it => [it.film, it]));
 for(const [film, item] of evolved) byFilm.set(film, item);
 // the digest index is the keyed durable witness itself, as advanced by this very batch
 const rows = new Map([...(witness || new Map())].map(([film, row]) => [film, {filmId: film, digest: row.holder_digest}]));
 for(const [film, item] of evolved) rows.set(film, {filmId: film, digest: holderDigest(item)});
 const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
 return {snapshotItems: [...byFilm.values()].sort((a, b) => order(a.film, b.film)), artifactIndex: [...rows.values()].sort((a, b) => order(a.filmId, b.filmId))};
}
// The durable witness of the snapshot artifact (the staged shadow-artifact table of the repository): one keyed row per Film of the pass. The baseline rows carry the digest of the
// holders the import consumed; a journal advance rewrites the rows of the Films it changed, inside the SAME batch as the acknowledgement it belongs to.
const WITNESS_MAX_JSON = 90000;
// The baseline rows are written once, from the artifact the verified import produced. A pass that already holds rows must hold exactly these digests for its baseline rows.
async function witnessSeed(repo, passId, rows){
 const held = await repo.readArtifactWitness(passId);
 if(held === null) return {problem: 'artifact_witness_unavailable'};
 if(held.size){
  // exact membership: a partially committed seed is completed (idempotently, only the missing rows), a baseline row the witness lacks is never guessed, and a baseline-stamped (applied_seq 0) row that is not in the artifact is extra
  const wanted = new Map(rows.map(row => [row.filmId, row]));
  for(const [film, w] of held){
   const row = wanted.get(film);
   if(!row){
    if(w.applied_seq === 0) return {problem: 'snapshot_artifact_mismatch', filmId: film, reason: 'extra_witness_row'};
    continue; // a Film the journal admitted after the baseline
   }
   if(w.applied_seq === 0 && w.holder_digest !== row.digest) return {problem: 'snapshot_artifact_mismatch', filmId: film};
  }
  const missing = rows.filter(row => !held.has(row.filmId));
  if(!missing.length) return {problem: null, seeded: false};
  // a witness that already advanced past the baseline cannot be completed from the baseline artifact
  if([...held.values()].some(w => w.applied_seq > 0)) return {problem: 'snapshot_artifact_mismatch', filmId: missing[0].filmId, reason: 'missing_witness_row'};
  await repo.seedArtifactWitness(passId, missing);
  return {problem: null, seeded: true, completed: missing.length};
 }
 await repo.seedArtifactWitness(passId, rows);
 return {problem: null, seeded: true};
}
// The witness after a supplement pass: a baseline row whose holders the repaired import read differently is re-stated, a Film without a row is seeded. A row a journal advance already wrote is never rewritten:
// it stops the pass before any witness write.
async function witnessSupplement(repo, passId, rows){
 const held = await repo.readArtifactWitness(passId);
 if(held === null) return {problem: 'artifact_witness_unavailable'};
 const missing = [], changed = [];
 for(const row of rows){
  const w = held.get(row.filmId);
  if(!w) missing.push(row);
  else if(w.holder_digest !== row.digest){
   if(w.applied_seq !== 0 || w.evolved_json) return {problem: 'snapshot_artifact_mismatch', filmId: row.filmId, reason: 'advanced_witness_row'};
   changed.push({...row, held: w.holder_digest});
  }
 }
 if(changed.length) await repo.rewriteArtifactBaseline(passId, changed);
 if(missing.length) await repo.seedArtifactWitness(passId, missing);
 const after = await repo.readArtifactWitness(passId);
 const off = rows.find(row => after.get(row.filmId)?.holder_digest !== row.digest);
 if(off) return {problem: 'snapshot_artifact_mismatch', filmId: off.filmId, reason: 'witness_not_durable'};
 return {problem: null, rewritten: changed.length, seeded: missing.length};
}
// A supplement reads the LIVE legacy source, so it may only restate a baseline that the source has not left. A journal event past the acknowledgement in a family the consumer applies means a legacy writer changed
// something after the baseline: folding it in would make the later catch-up apply an older change onto a newer baseline. Commits with no such event (a queue document save) change nothing.
const BASELINE_FAMILIES = JSON.stringify([...APPLIED_FAMILIES, 'deletion']);
async function journalPending(db, appliedSeq, families = BASELINE_FAMILIES){
 const rows = (await db.prepare('SELECT seq, family FROM prediction_change_journal WHERE seq>? AND family IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT 1').bind(appliedSeq, families).all()).results || [];
 return rows.length ? {problem: 'supplement_journal_pending', seq: rows[0].seq, family: rows[0].family} : null;
}
// The journal position an absorbing supplement may claim, taken BEFORE the pass reads anything. Only what the live source can restate is accepted: an event of a family the consumer does not apply is never
// marked applied, and a removal leaves nothing to re-read. `facts` are the journaled occurrences and versions the shadow must hold after the pass.
async function absorbTarget(ctx, stored){
 const head = (await ctx.relationalDb.prepare('SELECT seq, commit_id, kind FROM prediction_change_journal ORDER BY seq DESC LIMIT 1').bind().all()).results?.[0];
 if(!head || head.seq <= stored.appliedSeq) return {head: null, films: [], facts: []};
 if(head.kind !== 'commit') return {problem: 'absorb_journal_head_incomplete', seq: head.seq};
 const rows = (await ctx.relationalDb.prepare("SELECT seq, family, kind, evidence_json FROM prediction_change_journal WHERE seq>? AND seq<=? AND family<>'commit' ORDER BY seq").bind(stored.appliedSeq, head.seq).all()).results || [];
 const films = new Set(), facts = [], last = new Map();
 let cohortOnly = false;
 for(const {seq, family, kind, evidence_json} of rows){
  if(!APPLIED_FAMILIES.has(family)) return {problem: family === 'deletion' ? 'supplement_journal_pending' : 'absorb_outside_scope', family, seq};
  const evidence = JSON.parse(evidence_json), row = evidence.row;
  const k = row?.canonical_film_id ?? evidence.filmId ?? null;
  if(k === null){ cohortOnly = true; continue; } // a recovery cohort row names no Film
  const film = ctx.resolve(k)?.filmId || (String(k).startsWith('film:') ? k : null);
  if(!film) return {problem: 'absorb_identity_unproven', family, key: k, seq};
  films.add(film);
  if(family === 'pointer' || family === 'fingerprint') last.set(canonicalJson([family, k, family === 'fingerprint' ? evidence.generatedAt ?? null : null]), {kind, family, film, seq});
  // a lineage removal is the legacy retention of an append-only history: the version itself was journaled when it entered
  if((family === 'pointer' || family === 'fingerprint' || family === 'lineage') && kind !== 'removed') facts.push({seq, family, film, row});
 }
 const removed = [...last.values()].find(e => e.kind === 'removed');
 if(removed) return {problem: 'absorb_removal_unrepresentable', family: removed.family, filmId: removed.film, seq: removed.seq};
 return {head, films: [...films].sort(), facts, cohortOnly};
}
// The import reads only the final source state. Every occurrence, invalidation and version the absorbed events named must be in the shadow afterwards, or the acknowledgement does not move (ADR 0245: history is preserved).
async function unrepresented(db, facts){
 for(const {seq, family, film, row} of facts){
  let found = null;
  if(family === 'fingerprint' && typeof row?.fingerprint_hash === 'string'){
   found = await db.prepare('SELECT 1 AS n FROM film_prediction_fingerprint_generation WHERE film_id=? AND fingerprint_hash=? AND generated_at IS ? AND (? IS NULL OR invalidated_at=?)').bind(film, row.fingerprint_hash, row.generated_at ?? null, row.invalidated_at ?? null, row.invalidated_at ?? null).first();
  }else if(family !== 'fingerprint' && typeof row?.content_sha256 === 'string'){
   found = await db.prepare('SELECT 1 AS n FROM film_prediction_version WHERE film_id=? AND version_id=?').bind(film, row.content_sha256).first();
  }
  if(!found) return {problem: 'absorb_history_unrepresented', family, filmId: film, seq};
 }
 return null;
}
// Moves the acknowledged position to the head captured before the pass. Binding and receipt stay the first baseline's; the batch refuses if an applied-family event exists past that head.
async function absorbAck(ctx, operation, stored, head, guard){
 const applied = await SB.appliedVectorAudit(ctx.relationalDb, operation.token, head.seq);
 const next = {passId: stored.passId, appliedSeq: head.seq, lastCommitId: head.commit_id, applied};
 const statements = [
  ...guard,
  ['UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*)=0 FROM prediction_change_journal WHERE seq>? AND family IN (SELECT value FROM json_each(?))) WHERE id=1', [head.seq, BASELINE_FAMILIES]],
  ...SB.ackStatements({previous: stored, next, operation: {token: operation.token, digest: stored.bindingDigest}, baselineReceipt: stored.baselineReceipt, coverage: stored.coverage, at: (ctx.now || (() => new Date().toISOString()))()}),
 ];
 await ackLedger(ctx.relationalDb).commit(statements);
 return next;
}
// Both facts that refuse a supplement before its first write: a pending journal event, and a witness row a journal advance already rewrote.
async function supplementBlocker(ctx, stored){
 // absorbing: the pass re-reads the live source and moves the acknowledgement past what it read, so no later catch-up can apply an older change onto it. A removal stays unproven.
 const pending = await journalPending(ctx.relationalDb, stored.appliedSeq, ctx.absorbJournal ? '["deletion"]' : BASELINE_FAMILIES);
 if(pending) return pending;
 const witness = await ctx.repo.readArtifactWitness(stored.passId);
 if(witness === null) return {problem: 'artifact_witness_unavailable'};
 const advanced = [...witness.values()].find(row => row.applied_seq !== 0 || row.evolved_json);
 return advanced ? {problem: 'snapshot_artifact_mismatch', reason: 'advanced_witness_row', filmId: advanced.film_id} : null;
}
// The caller's items are verified against the durable witness, never against a caller-supplied index alone: a Film the witness holds must be supplied with exactly its witnessed holders
// (an evolved Film is restored from the witness itself, which is what makes a lost response recoverable), and an item the witness does not know is refused.
async function verifyArtifact(repo, passId, items){
 const witness = await repo.readArtifactWitness(passId);
 if(witness === null) return {problem: 'artifact_witness_unavailable'};
 if(!witness.size) return {problem: 'artifact_witness_missing'};
 if(items !== undefined && items !== null && !Array.isArray(items)) return {problem: 'snapshot_artifact_required'};
 const supplied = new Map((items || []).filter(it => it?.film).map(it => [it.film, it]));
 for(const film of supplied.keys()) if(!witness.has(film)) return {problem: 'snapshot_artifact_mismatch', filmId: film};
 const verified = [];
 for(const [film, row] of witness){
  let item = supplied.get(film);
  if(row.evolved_json){
   let held;
   try{ held = JSON.parse(row.evolved_json); }catch{ return {problem: 'snapshot_artifact_mismatch', filmId: film}; }
   if(!held || held.film !== film || holderDigest(held) !== row.holder_digest) return {problem: 'snapshot_artifact_mismatch', filmId: film};
   item = held;
  }else if(item){
   if(holderDigest(item) !== row.holder_digest) return {problem: 'snapshot_artifact_mismatch', filmId: film};
  }else return {problem: 'snapshot_artifact_mismatch', filmId: film, reason: 'baseline_holders_required'};
  if(item) verified.push(item);
 }
 return {items: verified, witness, problem: null};
}
// The baseline holders: the caller's retained artifact, or, when it is omitted, the exact retained source (the pinned legacy snapshot) re-collected under the same pin. Either way every item is verified against the durable witness
// digest below before any evidence is applied, so an omitted or stale artifact can never skip a witness row.
async function retainedItems(ctx, pin, control){
 let items;
 if(ctx.snapshotItems !== undefined && ctx.snapshotItems !== null) items = ctx.snapshotItems;
 else items = await collectItems(loaderOptions(ctx, pin, ctx.loaderLimits));
 if(!Array.isArray(items) || !control) return items;
 // control-only Films (a recovery intent or a retry record and no prediction holders) are baseline members with an empty holder set: no prediction is invented
 const have = new Set(items.map(it => it?.film));
 const extra = controlOnlyFilms(control, have).filter(film => !have.has(film)).map(emptyItem);
 return extra.length ? [...items, ...extra] : items;
}
const emptyItem = film => ({film, holders: [], loader: {ownerKey: null, spellings: [], problems: []}});
// The canonical Films the pinned control state names that the holder inventory does not: recovery-only and retry-only Films.
function controlOnlyFilms(control, inventory){
 const out = new Set((control?.retry?.mapped || []).map(m => m.filmId));
 for(const film of (recoveryByFilm(control?.recovery, {inventoryDigest: null}) || new Map()).keys()) out.add(film);
 return [...out].filter(film => typeof film === 'string' && !inventory.has(film)).sort();
}
// One bounded loader pass. A write resume accepts only an import checkpoint of this operation, never a read-only review checkpoint.
async function traverse(ctx, pin, {resume = null, write = false, operation = null, sourcePin = null, maxPages = ctx.maxPages, control = null, required = null, tolerant = false, strict = null} = {}){
 let prefix = [], prefixIndex = [], prefixExceptions = [], loaderResume = null, p4Resume = null;
 if(write && resume){
  if(resume.kind !== 'import' || resume.operationDigest !== operation?.digest || resume.digest !== sha256Hex(canonicalJson({v: 1, kind: 'import', operationDigest: resume.operationDigest, films: resume.films, artifact: resume.artifact, ...(resume.exceptions ? {exceptions: resume.exceptions} : {}), boundary: resume.boundary}))) return {refused: 'checkpoint_kind'};
  const boundary = resume.boundary;
  const rebuilt = boundary ? L.dryRunCheckpointOf(boundary.loader, boundary.p4) : null;
  if(!rebuilt || rebuilt.digest !== boundary.digest) return {refused: 'checkpoint_invalid'};
  const durable = await ctx.repo.readDurableDigests((resume.artifact || []).map(row => row.filmId));
  const current = await ctx.repo.readCurrent((resume.artifact || []).map(row => row.filmId));
  for(const row of resume.artifact || []){
   const state = expectedFromOutcome(current[row.filmId]);
   if(!state || state.state !== row.state || (row.state === 'present' && (state.versionId !== row.versionId || (state.currentGenerationId || null) !== (row.generationId || null))) || durable.get(row.filmId) !== (row.durable ?? null)) return {refused: 'prefix_moved', filmId: row.filmId};
  }
  prefix = resume.films; prefixIndex = resume.artifact; prefixExceptions = resume.exceptions || []; loaderResume = boundary.loader; p4Resume = boundary.p4;
 }else if(resume){
  loaderResume = resume.loaderVersion ? resume : (resume.loader || null);
  p4Resume = resume.p4 || null;
 }
 const options = {...loaderOptions(ctx, pin, ctx.loaderLimits), ...(maxPages ? {maxPages} : {}), ...(loaderResume ? {resume: loaderResume} : {})};
 const sink = {};
 const pageFilms = [], pageIndex = [];
 const costs = {planned: 0, committed: 0, replay: 0, refused: 0, statements: 0, bytes: 0, reads: 0, readBytes: 0};
 const progress = {};
 const tally = failureTally([...prefixExceptions]);
 let boundary = null;
 // an import checkpoint is sealed only at a page boundary, so its Films are exactly the Films behind its loader cursor
 let sealed = write ? resume : null;
 let stopped = null;
 const flushRef = {current: null};
 const inventory = L.createInventory({...options, resolve: ctx.resolve, onPageAcked: async () => {
  if(flushRef.current) await flushRef.current();
  if(stopped) return;
  const p4 = progress.snapshot ? progress.snapshot() : null;
  const loaderCp = inventory.report().checkpoint;
  if(!p4 || !loaderCp) return;
  boundary = L.dryRunCheckpointOf(loaderCp, p4);
  if(write){
   sealed = seal({kind: 'import', operationDigest: operation.digest, films: [...prefix, ...pageFilms], artifact: [...prefixIndex, ...pageIndex], ...(tally.exceptions.length ? {exceptions: [...tally.exceptions]} : {}), boundary});
   if(typeof ctx.onCheckpoint === 'function') ctx.onCheckpoint(sealed);
  }
 }});
 // Films are imported in small groups: one keyed read of the group before and one after, at most IMPORT_PARALLEL Films in flight. A page boundary is taken only after the group is flushed.
 const pending = [], seen = [];
 const flush = async () => {
  if(!pending.length) return;
  const group = pending.splice(0);
  await importFilms(ctx, group, {operation, sourcePin, control, costs, required, tally, tolerant, strict, onStop: v => { stopped = stopped || v; }, onRow: row => { pageFilms.push(row.filmId); pageIndex.push(row); }});
  if(typeof ctx.progress === 'function') ctx.progress({films: prefix.length + pageFilms.length, costs: {...costs}});
 };
 flushRef.current = flush;
 const onFilm = write ? async ({film, error}) => {
  const item = sink.current;
  if(!item || item.film !== film){ stopped = {problem: 'traversal_mismatch', film}; throw failed('traversal_mismatch', String(film)); }
  if(!film || error) return;
  pending.push({film, item});
  if(pending.length >= (ctx.importGroup || IMPORT_GROUP)) await flush();
 } : async ({film}) => { if(sink.current && sink.current.film === film) pageFilms.push(film); };
 let reconcile = null, error = null;
 try{
  reconcile = await (await import('./film-prediction-reconciler.js')).reconcileCorpus(tap(inventory.items, sink, seen), {resolve: ctx.resolve, assess: ctx.assess, onFilm, resume: p4Resume, progress});
  await flush();
 }catch(e){ error = e; }
 const loader = inventory.report();
 const films = [...prefix, ...pageFilms];
 const artifact = [...prefixIndex, ...pageIndex];
 const checkpoint = write ? sealed : (boundary || (loader.checkpoint && progress.snapshot ? L.dryRunCheckpointOf(loader.checkpoint, progress.snapshot()) : null));
 // the items of an unbroken pass ARE the baseline artifact: they are not collected a second time
 return {reconcile, loader, error, stopped, films, artifact, tally, costs, checkpoint, work: loader.work || null, items: loaderResume ? null : seen};
}

// A supplement restates an already acknowledged baseline, so one Film's refusal is recorded and the pass goes on. The Film gets no artifact row, so its witness keeps the old digest and nothing claims it was restated.
// The pass stops when refusals look systemic. `GLOBAL_REFUSALS` always stop: a lost fence or source pin, and `unavailable` from a commit (the write outcome is unknown).
export const FILM_FAILURES_CONSECUTIVE = 10;
export const FILM_FAILURES_TOTAL = 50;
const SKIPPED_CODE = 'import_unavailable';
const GLOBAL_REFUSALS = {plan: new Set(['fence_required', 'fence_lost']), commit: new Set(['fence_required', 'fence_lost', 'unavailable'])};
// `exceptions` is the report list. The limits count refusals only: `import_unavailable` is a reviewed P4 outcome, listed and neither counted nor a break in a run.
export function failureTally(exceptions){
  const tally = {exceptions, streak: 0, total: exceptions.filter(e => e.code !== SKIPPED_CODE).length, over: null};
  tally.ok = () => { tally.streak = 0; };
  tally.add = entry => {
    exceptions.push(entry);
    if(entry.code === SKIPPED_CODE) return;
    tally.streak++; tally.total++;
    if(tally.streak >= FILM_FAILURES_CONSECUTIVE) tally.over = tally.over || tally.streak + ' consecutive Films failed, last ' + entry.code;
    else if(tally.total > FILM_FAILURES_TOTAL) tally.over = tally.over || tally.total + ' Films failed in total, last ' + entry.code;
  };
  return tally;
}
export const IMPORT_GROUP = 40;
export const IMPORT_PARALLEL = 4;
const RECOVERY_PROVEN = ['covered_in_place', 'moved_forward', 'none_proven'];
// One import path for every inventoried Film and for control-only Films: plan the group (keyed reads), then commit exactly each plan in its own guarded batch (the CAS guards refuse a stale plan). The reads of the
// current pointer before and after, and of the durable digest, are keyed reads of the whole group. A refused plan commits nothing at or after that Film in order. A refused commit lets the commits already in
// flight finish and starts no new one. The first failure in Film order is the one reported and thrown. With `tolerant` (a supplement) a refusal of one Film that is neither global nor of an absorbed Film is an exception instead.
async function importFilms(ctx, group, {operation, sourcePin, control, costs, onStop, onRow, tally, tolerant = false, strict = null, required = null}){
  const before = await ctx.repo.readCurrent(group.map(g => g.film));
  const recoveryMap = control?.recovery ? recoveryByFilm(control.recovery, sourcePin) : null;
  const failures = [];
  const excepted = new Array(group.length);
  const refusedAs = (at, filmId, stop, error, phase = 'plan') => {
    costs.refused++;
    if(tolerant && !required?.has(filmId) && !GLOBAL_REFUSALS[phase].has(stop.code) && !strict?.has(stop.code)) excepted[at] = {filmId, code: stop.code, detail: stop.detail ?? null};
    else failures.push({at, stop: {...stop, filmId}, error});
  };
  const parallel = async (count, work) => {
    let next = 0;
    const worker = async () => {
      while(next < count){
        const at = next++;
        try{ await work(at); }catch(error){ failures.push({at, error}); }
      }
    };
    await Promise.all(Array.from({length: Math.min(ctx.importParallel || IMPORT_PARALLEL, count)}, worker));
  };
  const firstFailed = () => failures.reduce((min, f) => Math.min(min, f.at), Infinity);
  const plans = new Array(group.length), results = new Array(group.length);
  await parallel(group.length, async at => {
    if(at > firstFailed()) return;
    const {film, item} = group[at];
    const mapped = control?.retry?.mapped?.find(row => row.filmId === film) || null;
    const recovery = recoveryMap ? (recoveryMap.get(film) || {mapped: [], revision: control.recovery.revision, absenceProven: true, complete: control.recovery.complete === true, sourceScope: sourcePin.inventoryDigest}) : undefined;
    const records = control ? {retry: mapped, ...(recovery ? {recovery} : {})} : null;
    const planned = await planOneFilm({repo: ctx.repo, item, operation, sourcePin, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, controlRecords: records, current: before});
    costs.planned++;
    // P4 unavailable is a classified no-write (artifact absent). The writer already refused the Film; aborting the corpus would treat a counted P4 outcome as an unexpected refusal.
    if(!planned.ok && planned.code === 'import_unavailable' && !required?.has(film)){ costs.refused++; results[at] = {absent: true, detail: planned.detail}; return; }
    if(!planned.ok) return refusedAs(at, film, planned, failed(planned.code || 'plan_refused', planned.detail || film));
    // `ok: true` does not mean the recovery proof holds: a missing, conflicting or unproven authoritative recovery row (or an unexpected active intent under an absence proof) is a typed stop BEFORE any write, receipt or acknowledgement
    const status = planned.plan.recovery?.status;
    if(recovery && !RECOVERY_PROVEN.includes(status)) return refusedAs(at, film, {code: 'recovery_not_covered', detail: status + ' ' + (planned.plan.recovery?.blocker || '')}, failed('recovery_not_covered', film + ' ' + status + ' ' + (planned.plan.recovery?.blocker || '')));
    plans[at] = planned;
  });
  const limit = firstFailed();
  await parallel(Math.min(group.length, limit), async at => {
    if(!plans[at] || at > firstFailed()) return;
    const {film} = group[at], planned = plans[at];
    const res = await ctx.repo.commitHistoricalImport(planned.plan);
    if(!res.ok) return refusedAs(at, film, {code: res.refusal || res.code, detail: res.detail}, failed(res.refusal || 'import_refused', film), 'commit');
    costs.committed += res.wrote ? 1 : 0;
    costs.replay += res.wrote ? 0 : 1;
    costs.statements += res.accounting?.statements || planned.statements.length;
    costs.bytes += res.accounting?.bytes || 0;
    costs.reads += res.accounting?.reads || 0;
    costs.readBytes += res.accounting?.readBytes || 0;
    results[at] = {absent: false};
  });
  const done = group.filter((_, at) => results[at]);
  if(done.length){
    const after = await ctx.repo.readCurrent(done.map(g => g.film));
    const durable = await ctx.repo.readDurableDigests(done.map(g => g.film));
    group.forEach(({film, item}, at) => {
      if(!results[at]) return;
      const state = results[at].absent ? {state: 'absent'} : expectedFromOutcome(after[film]) || {state: 'absent'};
      onRow({filmId: film, digest: holderDigest(item), state: state.state, versionId: state.versionId || null, generationId: state.currentGenerationId || null, durable: durable.get(film)});
    });
  }
  // in Film order, so a run of refusals is a run of following Films
  group.forEach(({film}, at) => {
    if(excepted[at]) tally.add(excepted[at]);
    else if(results[at]?.absent) tally.add({filmId: film, code: SKIPPED_CODE, detail: results[at].detail ?? null});
    else if(results[at]) tally.ok();
  });
  if(!failures.length && tally.over){
    onStop({code: 'too_many_film_failures', detail: tally.over});
    throw failed('too_many_film_failures', tally.over);
  }
  if(failures.length){
    const first = failures.sort((x, y) => x.at - y.at)[0];
    if(first.stop) onStop(first.stop);
    throw first.error;
  }
}

// The offline cycle. A review binds an operation and does not write. A commit writes one Film at a time and mints the baseline
// receipt only when a confirming traversal has the same manifest, the same counts and proven coverage. The stored acknowledgement
// is checked before any write. Journal catch-up applies evidence onto the snapshot artifact or stops without moving the ack.
export async function runOfflineCycle(ctx){
 if(!ctx || !ctx.legacyDb || !ctx.relationalDb || typeof ctx.mappingDigest !== 'string' || !ctx.compatibility?.pin || !ctx.repo) throw failed('cycle_input_required', 'legacyDb, relationalDb, repo, mappingDigest and compatibility.pin');
 const opened = await inventoryPin(ctx);
 if(opened.moved) return {phase: 'review', problem: 'mapping_moved', observed: opened.observed, receipt: null, wrote: false};
 const migration = ctx.control || await MC.readControl(ctx.relationalDb);
 const {sourcePin, pin} = opened;
 const bound = ctx.operation ? SB.verifyOperation(ctx.operation) : null;
 const storedEarly = bound ? await ackLedger(ctx.relationalDb).read(bound.token.passId) : null;
 // A supplement is a second import of a repaired loader into a pass that already has its baseline acknowledgement. It runs under its own reviewed operation, writes shadow rows and baseline witness rows only,
 // and never writes, moves or re-mints the acknowledgement or its receipt.
 const supplement = ctx.supplement === true;
 if(supplement && (!ctx.commit || !bound)) return {phase: 'review', problem: 'operation_required', receipt: null, wrote: false};
 if(supplement && !storedEarly) return {phase: 'review', problem: 'supplement_without_baseline', receipt: null, wrote: false};
 if(ctx.absorbJournal && !supplement) return {phase: 'review', problem: 'absorb_requires_supplement', receipt: null, wrote: false};
 let absorb = null;
 if(supplement){
  const blocker = await supplementBlocker(ctx, storedEarly);
  if(blocker) return {phase: 'review', ...blocker, receipt: null, wrote: false};
  if(ctx.absorbJournal){
   absorb = await absorbTarget(ctx, storedEarly);
   if(absorb.problem) return {phase: 'review', ...absorb, receipt: null, wrote: false};
  }
 }
 if(storedEarly && !supplement && storedEarly.bindingDigest !== bound.digest){
  return {phase: 'review', problem: 'binding_mismatch', storedBinding: storedEarly.bindingDigest, receipt: null, wrote: false};
 }
 // The stored operation token is the baseline identity. Live inventory counts may advance; the delta comes from the journal, not from a new snapshot.
 if(ctx.commit && !bound) return {phase: 'review', problem: 'operation_required', receipt: null, wrote: false};
 // Every commit uses the reviewed operation. There is no second import path.
 if(bound && ctx.commit){
  // snapshot_moved pins live identity to the review-close digest, not the opening token source.
  // extra.inventoryDigest is the loader chain and is a different construction; do not compare it here.
  // Do not remint identity or comparison on the composeCycle pin: use the pre-compose identity when
  // the caller captured it, and the stored close comparison. mapping_moved still remints mapping.
  // Import sourceObservation uses token.source (the identity this fence accepted when close is quiet),
  // not the post-compose inventoryPin remint.
  const closeDigest = closeInventoryDigestOf(bound, bound.extra);
  const closeComparison = closeComparisonOf(bound, bound.extra);
  const liveIdentity = ctx.inventoryIdentity || opened.identity;
  const liveComparison = closeComparison || ctx.compatibility.pin;
  const liveFence = L.sourcePinOf(liveIdentity, ctx.mappingDigest, liveComparison);
  if(!closeDigest || liveFence.inventoryDigest !== closeDigest) return {phase: 'review', problem: 'snapshot_moved', receipt: null, wrote: false};
  const recomputed = SB.operationBinding({token: bound.token, manifestDigest: bound.manifestDigest, counts: bound.counts, limits: ctx.journalLimits});
  if(recomputed.digest !== bound.digest) return {phase: 'review', problem: 'snapshot_moved', receipt: null, wrote: false};
  // Import pins the identity the inventory fence already accepted (token.source /
  // stored close pin). inventoryPin still remints identity after compose; that remint
  // is not a new observation when mapping did not move. mapping_moved already returned.
  const importSourcePin = bound.token.source;
  const control = await L.loadControlState({db: ctx.legacyDb, resolve: ctx.resolve, pin, limits: ctx.loaderLimits});
  const openedGate = controlGate(control, null);
  if(openedGate.problem && openedGate.problem !== 'control_film_uninventoried') return {phase: 'review', problem: openedGate.problem, receipt: null, wrote: false, control: openedGate};
  // the destination family must hold exactly the pinned recovery inventory BEFORE anything is imported or any receipt exists (cohort-only cohorts included); nothing is written into the family
  if(control.recovery && control.recovery.complete === true && (!storedEarly || absorb)){
   const proof = await ctx.repo.recoveryBaselineProof({revision: control.recovery.revision, cohorts: control.recovery.cohorts || [], intentCount: (control.recovery.facts || []).length});
   if(proof.problem) return {phase: 'review', problem: proof.problem, receipt: null, wrote: false, control: proof};
  }
  const required = absorb ? new Set(absorb.films) : null;
  const strict = absorb?.cohortOnly ? new Set(['recovery_not_covered']) : null;
  const writePass = await traverse(ctx, pin, {required, strict, resume: ctx.resume || null, write: true, operation: bound, sourcePin: importSourcePin, control, tolerant: supplement});
  if(writePass.refused) return {phase: 'review', problem: writePass.refused, filmId: writePass.filmId || null, receipt: null, wrote: false};
  const measured = L.baselineCountsOf({reconcile: writePass.reconcile, loader: writePass.loader});
  const stopped = writePass.stopped;
  const tally = writePass.tally, exceptions = tally.exceptions;
  // inventoried Films with no artifact row
  const unrestated = exceptions.filter(e => e.code !== SKIPPED_CODE).map(e => e.filmId);
  const partial = {exceptions, phase: writePass.loader?.status === 'holdpoint' ? 'holdpoint' : 'import', problem: stopped?.code || stopped?.problem || (writePass.error ? writePass.error.code || 'import_failed' : writePass.loader?.status) || null, ...(stopped?.filmId || stopped?.film ? {filmId: stopped.filmId || stopped.film} : {}), ...(stopped?.detail != null && stopped.detail !== '' ? {detail: stopped.detail} : writePass.error ? {detail: String(writePass.error.message || writePass.error)} : {}), receipt: null, wrote: writePass.costs.committed > 0, checkpoint: writePass.checkpoint, artifact: writePass.artifact, films: writePass.films, costs: {import: writePass.costs, review: writePass.work, statements: writePass.costs.statements, bytes: writePass.costs.bytes}, sourcePin: importSourcePin, baseline: measured};
  if(writePass.stopped || writePass.error || writePass.loader?.status !== 'complete' || writePass.loader?.coverage?.proven !== true) return partial;
  // a resumed checkpoint may carry an exception this run would not allow (another run without --absorb-journal wrote it): that Film is behind the cursor and was not retried
  const carried = exceptions.find(e => required?.has(e.filmId) || strict?.has(e.code));
  if(carried) return {...partial, problem: 'checkpoint_exception_strict', filmId: carried.filmId, detail: carried.code};
  const gate = controlGate(control, new Set([...writePass.films, ...unrestated]));
  if(gate.problem) return {...partial, problem: gate.problem, control: gate};
  if(measured.problem || measured.extra?.manifestDigest !== bound.manifestDigest || measured.counts.films !== bound.counts.films) return {...partial, problem: 'import_diverged'};
  // control-only Films join the baseline AFTER the holder inventory is complete and measured: the bound Film count is the holder inventory's, these are extra members with an empty holder set
  let controlOnlyCount = 0;
  // an absorbed event must be covered by a Film this pass imports: a Film the inventory no longer holds (a removed retry record) is imported with an empty holder set
  const visited = new Set([...writePass.films, ...unrestated]);
  for(const film of [...new Set([...(gate.controlOnly || []), ...(absorb?.films || []).filter(f => !visited.has(f))])]){
   try{
    await importFilms(ctx, [{film, item: emptyItem(film)}], {operation: bound, sourcePin: importSourcePin, control, costs: writePass.costs, required, tally, tolerant: supplement, strict, onStop: v => { writePass.stopped = v; }, onRow: row => { writePass.films.push(film); writePass.artifact.push(row); controlOnlyCount++; }});
   }catch(error){
    return {...partial, wrote: writePass.costs.committed > 0, problem: error.code || 'control_only_import_failed', filmId: film, detail: String(error.message || error)};
   }
  }
  const present = await ctx.repo.readCurrent(writePass.films);
  const durableNow = await ctx.repo.readDurableDigests(writePass.artifact.map(row => row.filmId));
  const moved = writePass.artifact.filter(row => {
   const state = expectedFromOutcome(present[row.filmId]);
   return !state || state.state !== row.state || (row.state === 'present' && (state.versionId !== row.versionId || (state.currentGenerationId || null) !== (row.generationId || null))) || durableNow.get(row.filmId) !== (row.durable ?? null);
  });
  // a supplement excepts a Film that reads back differently, under the same limits; its witness row is not restated
  const tolerated = supplement && !moved.some(row => required?.has(row.filmId));
  if((moved.length && !tolerated) || writePass.films.length - controlOnlyCount + unrestated.length !== bound.counts.films) return {...partial, problem: 'import_not_durable', films: moved.map(row => row.filmId)};
  if(moved.length){
   const off = new Set(moved.map(row => row.filmId)), readback = failureTally(exceptions);
   for(const row of writePass.artifact){
    if(off.has(row.filmId)) readback.add({filmId: row.filmId, code: 'import_not_durable', detail: 'readback differs from the write'});
    else if(row.state !== 'absent') readback.ok();
   }
   writePass.artifact = writePass.artifact.filter(row => !off.has(row.filmId));
   writePass.films = writePass.films.filter(film => !off.has(film));
   if(readback.over) return {...partial, phase: 'supplement', problem: 'too_many_film_failures', detail: readback.over};
  }
  // the final coherent baseline recovery inventory (resumed prefix and cohort-only rows included) at exactly the pinned revision; the same revision is fenced inside the initial acknowledgement transaction
  let initialGuard = [];
  if(control.recovery && control.recovery.complete === true && (!storedEarly || absorb)){
   const finalProof = await ctx.repo.recoveryBaselineProof({revision: control.recovery.revision, cohorts: control.recovery.cohorts || [], intentCount: (control.recovery.facts || []).length});
   if(finalProof.problem) return {...partial, problem: finalProof.problem, control: finalProof};
   initialGuard = ctx.repo.recoveryRevisionFence(control.recovery.revision);
  }
  if(supplement){
   // a writer may have committed while the pass ran: the witness is restated only over a source the journal still calls unchanged
   const pending = await journalPending(ctx.relationalDb, absorb?.head ? absorb.head.seq : storedEarly.appliedSeq);
   if(pending) return {...partial, phase: 'supplement', ...pending};
   const lost = absorb ? await unrepresented(ctx.relationalDb, absorb.facts) : null;
   if(lost) return {...partial, phase: 'supplement', ...lost};
   const witness = await witnessSupplement(ctx.repo, bound.token.passId, writePass.artifact);
   if(witness.problem) return {...partial, phase: 'supplement', problem: witness.problem, filmId: witness.filmId || null, reason: witness.reason || null};
   let absorbed = null;
   if(absorb?.head){
    try{ absorbed = await absorbAck(ctx, bound, storedEarly, absorb.head, initialGuard); }
    catch(error){ return {...partial, phase: 'supplement', problem: 'absorb_ack_refused', detail: String(error.message || error)}; }
   }
   return {phase: 'supplemented', problem: null, receipt: null, exceptions, ...(absorbed ? {absorbed: {appliedSeq: absorbed.appliedSeq, applied: absorbed.applied, films: absorb.films.length}} : {}), wrote: !!absorbed || writePass.costs.committed > 0 || witness.rewritten > 0 || witness.seeded > 0, counts: measured.counts, films: writePass.films.length, costs: writePass.costs, witness: {rewritten: witness.rewritten, seeded: witness.seeded}};
  }
  if(storedEarly && !ctx.consume) return {...partial, phase: 'replay', problem: null, receipt: storedEarly.baselineReceipt};
  const done = storedEarly ? null : completedReceipt(bound, measured.counts);
  const base = {exceptions, receipt: storedEarly ? storedEarly.baselineReceipt : done.receipt, review: {ok: true, operation: bound, receipt: storedEarly ? storedEarly.baselineReceipt : done.receipt, go: done ? done.go : null, counts: measured.counts}, wrote: writePass.costs.committed > 0, artifact: writePass.artifact, films: writePass.films, costs: partial.costs, sourcePin: importSourcePin};
  if(!ctx.consume) return {phase: 'committed', ...base};
  const classified = [];
  if(!storedEarly){
   const seeded = await witnessSeed(ctx.repo, bound.token.passId, writePass.artifact);
   if(seeded.problem) return {phase: 'consume', ...base, receipt: null, problem: seeded.problem, filmId: seeded.filmId || null};
  }
  let art;
  try{ art = await verifyArtifact(ctx.repo, bound.token.passId, await retainedItems({...ctx, snapshotItems: ctx.snapshotItems ?? writePass.items}, pin, control)); }
  catch(error){ return {phase: 'consume', ...base, receipt: null, problem: error.code || 'artifact_failed', detail: String(error.message || error)}; }
  if(art.problem) return {phase: 'consume', ...base, receipt: null, problem: art.problem, filmId: art.filmId || null};
  const evolved = new Map();
  const apply = journalApply({operation: bound, snapshotItems: art.items, sourcePin: importSourcePin, repo: ctx.repo, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, readObject: ctx.readObject, compatibility: ctx.compatibility, loaderLimits: ctx.loaderLimits, classified, evolved, baselineFilms: new Set(art.witness.keys()), witness: art.witness});
  try{
   const consumed = await SB.consumeJournal({db: ctx.relationalDb, ledger: ackLedger(ctx.relationalDb), apply, operation: bound, baselineReceipt: storedEarly ? null : done.receipt, initialGuard, now: ctx.now || (() => new Date().toISOString())});
   return {phase: 'consume', ...base, ...evolveArtifact(art.items, art.witness, evolved), consume: {status: consumed.status, acknowledgedToWatermark: consumed.acknowledgedToWatermark, cutoverReady: consumed.cutoverReady, ack: consumed.ack, report: consumed.report, classified}};
  }catch(error){
   return {phase: 'consume', ...base, receipt: null, problem: error.code || 'consume_failed', detail: String(error.message || error), consume: {status: error.code || 'stopped', classified}};
  }
 }
 const reviewPass = await traverse(ctx, pin, {resume: ctx.resume || null, write: false});
 const baseline = L.baselineCountsOf({reconcile: reviewPass.reconcile, loader: reviewPass.loader});
 const review = reviewBaseline({control: migration, sourcePin, baseline, limits: ctx.journalLimits});
 const report = {phase: 'review', sourcePin, baseline, review, receipt: null, wrote: false, dry: {status: reviewPass.loader?.status, reason: reviewPass.loader?.reason || null, error: reviewPass.error ? String(reviewPass.error.message || reviewPass.error) : null}, costs: {review: reviewPass.work, import: null}, checkpoint: reviewPass.checkpoint, snapshotItems: reviewPass.films};
 if(!storedEarly && (!review.ok || reviewPass.loader?.status !== 'complete')) return report;
 if(!storedEarly && bound && bound.digest !== review.operation.digest) return {...report, problem: 'snapshot_moved', wrote: false};
 const operation = storedEarly ? bound : review.operation;
 const ledgerPass = operation.token.passId;
 const stored = storedEarly || await ackLedger(ctx.relationalDb).read(ledgerPass);
 if(stored && stored.bindingDigest !== operation.digest) return {...report, problem: 'binding_mismatch', storedBinding: stored.bindingDigest, wrote: false};
 const control = await L.loadControlState({db: ctx.legacyDb, resolve: ctx.resolve, pin, limits: ctx.loaderLimits});
 report.control = controlGate(control, new Set(reviewPass.films.filter(Boolean)));
 if(report.control.problem) return {...report, problem: report.control.problem, wrote: false};
 if(!ctx.consume) return report;
 const art = await verifyArtifact(ctx.repo, operation.token.passId, await retainedItems(ctx, pin, control));
 if(art.problem) return {...report, problem: art.problem, filmId: art.filmId || null, receipt: stored ? stored.baselineReceipt : null, wrote: false};
 const classified = [];
  const evolved = new Map();
 const apply = journalApply({operation, snapshotItems: art.items, sourcePin, repo: ctx.repo, resolve: ctx.resolve, assess: ctx.assess, spellingsOf: ctx.spellingsOf, readObject: ctx.readObject, compatibility: ctx.compatibility, loaderLimits: ctx.loaderLimits, classified, evolved, baselineFilms: new Set(art.witness.keys()), witness: art.witness});
 try{
  if(!stored) return {...report, problem: 'receipt_required', receipt: null, wrote: false};
  const consumed = await SB.consumeJournal({db: ctx.relationalDb, ledger: ackLedger(ctx.relationalDb), apply, operation, baselineReceipt: null, now: ctx.now || (() => new Date().toISOString())});
  report.phase = 'consume';
  report.receipt = stored.baselineReceipt;
  report.review = {...review, operation, receipt: report.receipt, go: null};
  Object.assign(report, evolveArtifact(art.items, art.witness, evolved));
  report.consume = {status: consumed.status, acknowledgedToWatermark: consumed.acknowledgedToWatermark, cutoverReady: consumed.cutoverReady, ack: consumed.ack, report: consumed.report, classified};
  return report;
 }catch(error){
  report.phase = 'consume';
  report.problem = error.code || 'consume_failed';
  report.detail = String(error.message || error);
  report.receipt = null;
  report.consume = {status: error.code || 'stopped', classified};
  return report;
 }
}
