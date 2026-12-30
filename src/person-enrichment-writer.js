// AIR-756 (ADR 0236 sections 5-7, ADR 0242) / AIR-757 (section 8): the PRODUCTION WRITER PORT of Person Enrichment, `deps.commit` of src/person-enrichment-producer.js. Reached only through the Person executor's lane (src/person-enrichment-lane.js), which does nothing
// while the `person` scope row is off (the default), so `stepWork`/`stepAi` never reach it today.
//
// It adds no authority and no second write path to the Person domain. The name effect and (AIR-757) the portrait effect are written into the
// tables that already hold them, in the SAME fenced batch (ADR 0119 atomic mode) as
//   - the guarded outcome statement of the unit (`person_enrichment_state`, built by src/person-enrichment-store.js), and
//   - the Person revision bump and the applied receipt tail of the request,
// so the effect and its outcome commit together or not at all. Where the names go:
//   - the DISPLAY becomes the `person_localization_source` row of the member record that carries the proven key, one row per (record, source), with the value-bound provenance the shared policy
//     (`src/domain/person-name-policy.js`) maps back to a candidate; an older observation never replaces a newer row of the same source;
//   - every VARIANT and the accepted original become `person_record_alias` rows (kind `name`) of that record, with their own source, type and provenance, in ONE statement over `json_each` (no cap, no statement per name).
// The portrait effect (AIR-757) is the `person_portrait_source` row of the same carrier record for the unit's source (one row per record and
// source, the staged schema of the portrait table): present with its reference and captured license/attribution, absent as the remembered
// explicit "no image", unusable as the rejected candidate with its license evidence and NO reference. An older observation never replaces a
// newer row of the same source, exactly like the name rows. A Person's owner decision, reviewed dictionary value or key is never written here.
//
// Port contract (what `stepWork`/`stepAi` rely on): the answer is exactly `applied`, `noop` or `guarded_out`.
//   applied      the effect, the outcome, the revision bump and the receipt committed in one batch.
//   noop         the SAME request (unit, Person revision and content) was applied before: nothing is repeated (a lost acknowledgment).
//   guarded_out  a guard did not hold when the batch ran (lease, control generation, plan or refresh epoch, parent epoch, a pending causal signal, scope, the AI row revision, the Person revision, the record that
//                carried the key): the whole batch rolled back, neither the effect nor the outcome was written, and the unit is planned again from fresh facts. A state-only outcome (`effect: null`) writes no canonical fact,
//                so a replay after the revision moved is `guarded_out` as well: there is nothing to repeat.
// Anything else (the marker not open, a moved authority, an unreachable database, a refused shape) THROWS and never reads as a success. The request id contains the Person revision the unit read, so a
// receipt abandoned for a moved Person never blocks the plan that follows it.
import {database, failed, many, one, assertWritable, readAuthority} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {writerRoute} from './canonical-writer-route.js';
import {RETRY_POLICY, defineOperation, digestOf, receiptedWrite} from './canonical-receipts.js';
import {producerRequestId} from './canonical-producer-adapters.js';
import {runStatement} from './person-enrichment-store.js';
import {planPersonSearchMaintenance} from './person-search-index-writer.js';
import {readSchemaFact} from './schema-fact.js';

export const PERSON_NAME_OPERATION = 'person_enrichment_name';
export const PERSON_PORTRAIT_OPERATION = 'person_enrichment_portrait';
export const PERSON_ENRICHMENT_ORIGIN = 'person_enrichment';
const SOURCE = /^[a-z][a-z0-9_]{0,39}$/;
const RESERVED = new Set(['owner', 'dictionary', 'reviewed']);
const LANGUAGE = /^[a-z]{2}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const GUARDED = new Set(['film_person_precondition', 'film_person_revision_conflict']);
const KEY_SCHEME = {tmdb: 'tmdb_person', wikidata: 'wikidata'};
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 300) => { if (typeof value !== 'string' || !value.trim() || value.length > max) throw failed('film_person_invalid'); return value; };
const revisionOf = async (db, id) => Number((await one(db, "SELECT revision FROM canonical_revision WHERE kind='person' AND id=?", [id]))?.revision ?? 0);

// One name of the effect as a stored row. The shape is checked here so that a malformed value is a refusal (`film_person_invalid`) and never a database CHECK, which the batch would report as a guard.
function nameRow(entry) {
  if (!plain(entry)) throw failed('film_person_invalid');
  const source = text(entry.source, 40);
  if (!SOURCE.test(source) || RESERVED.has(source)) throw failed('film_person_invalid');
  const language = entry.language == null ? null : entry.language;
  if (language !== null && !(typeof language === 'string' && LANGUAGE.test(language))) throw failed('film_person_invalid');
  if (entry.provenance != null && !plain(entry.provenance)) throw failed('film_person_invalid');
  return {value: text(entry.value), source, language, type: text(entry.kind || 'alias', 64), provenance: entry.provenance ?? null};
}

// The member record that carries the proven key (a native record id, or a trusted and unrejected evidence row); the lowest record id when several do. A unit without a key (the AI fallback) takes the lowest member
// record. `null` = no record carries the key any more: the Person's facts moved and the unit must be planned again.
async function carrierRecord(db, personId, source, key) {
  const scheme = KEY_SCHEME[source];
  if (!scheme || !key) {
    const row = await one(db, 'SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id LIMIT 1', [personId]);
    return row?.record_id ?? null;
  }
  const native = scheme === 'tmdb_person' ? ['person:tmdb_actor/' + key, 'person:tmdb_director/' + key] : ['', ''];
  const row = await one(db, 'SELECT r.record_id FROM person_record r WHERE r.person_id=? AND (r.record_id IN (?,?) OR EXISTS (SELECT 1 FROM person_record_external_id e WHERE e.record_id=r.record_id AND e.scheme=? AND e.value=? AND e.trusted=1 AND e.conflicting=0)) ORDER BY r.record_id LIMIT 1', [personId, ...native, scheme, String(key)]);
  return row?.record_id ?? null;
}

const SOURCE_UPSERT = 'INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(person_id,source) DO UPDATE SET value=excluded.value,source_version=excluded.source_version,provenance_json=excluded.provenance_json,request_id=excluded.request_id,observed_at=excluded.observed_at,updated_at=excluded.updated_at WHERE excluded.observed_at>person_localization_source.observed_at';
const ALIAS_UPSERT = "INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) SELECT ?,?,'name',json_extract(j.value,'$.value'),json_extract(j.value,'$.source'),json_extract(j.value,'$.language'),json_extract(j.value,'$.type'),?,json_extract(j.value,'$.provenance') FROM json_each(?) j WHERE 1 ON CONFLICT(record_id,kind,value,source) DO UPDATE SET language=excluded.language,type=excluded.type,observed_at=excluded.observed_at,provenance_json=excluded.provenance_json WHERE excluded.observed_at>person_record_alias.observed_at";
const PORTRAIT_UPSERT = 'INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,source_file,license,license_url,attribution,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,source) DO UPDATE SET status=excluded.status,reference=excluded.reference,source_file=excluded.source_file,license=excluded.license,license_url=excluded.license_url,attribution=excluded.attribution,source_version=excluded.source_version,provenance_json=excluded.provenance_json,request_id=excluded.request_id,observed_at=excluded.observed_at,updated_at=excluded.updated_at WHERE excluded.observed_at>person_portrait_source.observed_at';

// AIR-1291. The gender the looked-up source states, one row per (record, source), in the same fenced batch as the effect of the lookup that read it. The table is
// migration 0123: before its apply the effect is written without it. A later recheck of the Person writes it, so there is no separate backfill.
const GENDER_UPSERT = 'INSERT INTO person_gender_source (record_id,source,gender,observed_at) VALUES (?,?,?,?) ON CONFLICT(record_id,source) DO UPDATE SET gender=excluded.gender,observed_at=excluded.observed_at WHERE excluded.observed_at>person_gender_source.observed_at';
const GENDERS = new Set(['female', 'male', 'other', 'unknown']);
const hasGenderTable = (env, db) => readSchemaFact(env.DB, 'person_gender_source', async () => !!(await one(db, "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='person_gender_source'", [])));
async function genderStatements(env, db, {recordId, source, effect, at}) {
  if (effect.gender === undefined) return [];
  if (!GENDERS.has(effect.gender)) throw failed('film_person_invalid');
  return (await hasGenderTable(env, db)) ? [[GENDER_UPSERT, [recordId, source, effect.gender, at]]] : [];
}

// The portrait row of the effect, checked here so a malformed value is a refusal (`film_person_invalid`) and never a database CHECK, which the
// batch would report as a guard. The shape mirrors the staged table's CHECKs exactly: present carries a reference and no other status does;
// absent carries no license fields (its source_file may still name the missing Commons candidate); unusable carries the license evidence of the
// rejection and never a reference a reader could display.
const PORTRAIT_STATUS = new Set(['present', 'absent', 'unusable']);
function portraitRow(entry) {
  if (!plain(entry) || !PORTRAIT_STATUS.has(entry.status)) throw failed('film_person_invalid');
  const field = (value, max) => { if (value == null) return null; if (typeof value !== 'string' || !value.trim() || value.length > max) throw failed('film_person_invalid'); return value; };
  const row = {status: entry.status, reference: field(entry.reference, 500), sourceFile: field(entry.sourceFile, 300), license: field(entry.license, 120), licenseUrl: field(entry.licenseUrl, 300), attribution: field(entry.attribution, 500)};
  if (row.status === 'present' && (!row.reference || !/^https:\/\//.test(row.reference))) throw failed('film_person_invalid');
  if (row.status !== 'present' && row.reference !== null) throw failed('film_person_invalid');
  if (row.status === 'absent' && (row.license !== null || row.licenseUrl !== null || row.attribution !== null)) throw failed('film_person_invalid');
  return row;
}

// The statements of ONE portrait effect. `request` is stamped in the stored provenance, which is how a readback finds what this request wrote.
function portraitStatements({personId, recordId, source, effect, at, request}) {
  const row = portraitRow(effect.portrait);
  const provenance = {...(plain(effect.proof) ? effect.proof : {}), request};
  return [[PORTRAIT_UPSERT, [recordId, personId, source, row.status, row.reference, row.sourceFile, row.license, row.licenseUrl, row.attribution, text(effect.sourceVersion, 200), JSON.stringify(provenance), request, at, at]]];
}

// The statements of ONE effect, in batch order. `request` is stamped in every stored provenance, which is how a readback finds what this request wrote.
function effectStatements({personId, recordId, effect, at, request, scope}) {
  const out = [];
  const display = effect.display ? nameRow(effect.display) : null;
  if (display) out.push([SOURCE_UPSERT, [recordId, display.source, display.value, text(effect.sourceVersion, 200), JSON.stringify(scope && display.source === 'ai' ? {...(display.provenance ?? {}), scope} : (display.provenance ?? {})), request, at, at]]);
  const seen = new Set();
  const aliases = [];
  const add = row => { const id = row.source + '\u0000' + row.value; if (seen.has(id) || (display && row.source === display.source && row.value === display.value)) return; seen.add(id); aliases.push(row); };
  for (const variant of Array.isArray(effect.variants) ? effect.variants : []) { const row = nameRow(variant); add({...row, provenance: {...(row.provenance || {}), request}}); }
  if (typeof effect.original === 'string' && effect.original.trim()) add({value: text(effect.original), source: effect.display?.source || 'tmdb', language: null, type: 'original', provenance: {kind: 'original', request}});
  if (aliases.length) out.push([ALIAS_UPSERT, [recordId, personId, at, JSON.stringify(aliases)]]);
  return out;
}

// AIR-982 S2: the name delta of an effect over the stored name image, taken from the very parameters of the statements the batch binds (never a second description of the write). The conditional upserts keep their
// own guard (`observed_at` newer than the stored row); the input fence of the seam proves the model against the database inside the batch.
export function applyNameEffect(world, recordId, statements) {
  for (const [sql, params] of statements) {
    if (sql === SOURCE_UPSERT) world.upsertSource(recordId, {source: params[1], value: params[2], source_version: params[3], provenance_json: params[4], observed_at: params[6]}, {newerOnly: true});
    else if (sql === ALIAS_UPSERT) for (const item of JSON.parse(params[3])) world.upsertAlias(recordId, {kind: 'name', value: item.value, source: item.source, type: item.type ?? null, observed_at: params[2]}, {mode: 'newer'});
  }
}

// The outcome statement is the statement right before this one: `changes()` is the number of rows IT changed. If its own guards (lease, control generation, plan and refresh epoch, parent epoch, pending causal signal,
// scope, the state row revision) did not match, it changed nothing, this assertion fails the whole batch (CHECK on film_person_cas) and the effect before it is rolled back. The guards are the outcome statement's,
// stated once, in the store; nothing here repeats them.
const outcomeApplied=[fenced.assertSql('changes()=1'),[]];

async function writeEffect(env, input, ctx, at) {
  const {personId, effect, outcomeStatement} = input;
  const gate = fenced.bindProducerFence(env, assertWritable(await readAuthority(env)));
  const db = database(env);
  const recordId = await carrierRecord(db, personId, input.source, effect.proof?.key);
  if (!recordId) throw failed('film_person_precondition');
  // An AI name is a Person-level fact over the member records its input described (ADR 0236 decision 1), not a fact of the one record that carries the row: the scope is stored in its provenance, read under the same Person
  // revision fence, and a later split that separates those records leaves it the name of NONE of the resulting Persons (planFactScopes; the reader never presents a spanning scope as a name).
  const scope = input.source === 'ai' ? (await many(db, 'SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id', [personId])).map(row => row.record_id) : null;
  const entities = [{kind: 'person', id: personId, expected: input.guards.personRevision}];
  const statements = fenced.head(gate, entities);
  statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)'), [recordId, personId]]);
  const effects = input.part === 'portrait' ? portraitStatements({personId, recordId, source: input.source, effect, at, request: ctx.requestId}) : effectStatements({personId, recordId, effect, at, request: ctx.requestId, scope});
  for (const statement of effects) statements.push(statement);
  for (const statement of await genderStatements(env, db, {recordId, source: input.source, effect, at})) statements.push(statement);
  statements.push(outcomeStatement, outcomeApplied, [fenced.BUMP, ['person', personId, at]]);
  const tail = fenced.receiptTail({requestId: ctx.requestId, attempt: ctx.attempt, now: at, target: ctx.target}, {kind: 'person', id: personId});
  // AIR-982 S2 (ADR 0270 decision 3): a NAME effect rewrites the Person's search unit in this same fenced batch (the portrait effect changes no name input and touches nothing).
  const index = input.part === 'portrait' ? null : await planPersonSearchMaintenance(db, {assertSql: fenced.assertSql, personIds: [personId], apply: world => applyNameEffect(world, recordId, effects)});
  await fenced.commit(env, gate, statements, entities, tail, index ? index.statements : []);
  return {revision: input.guards.personRevision + 1};
}

// Is anything of this request stored? Content alone is never proof (the receipts module turns an equal digest into `needs_review`).
async function stored(db, requestId) {
  return !!(await one(db, "SELECT 1 AS x FROM person_localization_source WHERE request_id=? UNION ALL SELECT 1 FROM person_record_alias WHERE json_extract(provenance_json,'$.request')=? LIMIT 1", [requestId, requestId]));
}
export function personNameOperation({now = () => new Date().toISOString()} = {}) {
  return defineOperation({
    operation: PERSON_NAME_OPERATION,
    atomic: true,
    readback: async (env, target, receipt) => {
      const db = database(env);
      return {digest: (await stored(db, receipt.requestId)) ? receipt.contentDigest : null, revision: await revisionOf(db, target.id)};
    },
    // The effect is not kept in the receipt (no payload): the unit is planned again from fresh facts by its own due state, under a request id that names the revision it read.
    replay: async () => { throw failed('producer_replan_unavailable'); },
    revalidate: async () => 'stale',
  });
}

// Is a portrait row of this request stored? The request id is stamped in the row itself (and its provenance), so content alone is never proof.
async function storedPortrait(db, requestId) {
  return !!(await one(db, 'SELECT 1 AS x FROM person_portrait_source WHERE request_id=? LIMIT 1', [requestId]));
}
export function personPortraitOperation({now = () => new Date().toISOString()} = {}) {
  return defineOperation({
    operation: PERSON_PORTRAIT_OPERATION,
    atomic: true,
    readback: async (env, target, receipt) => {
      const db = database(env);
      return {digest: (await storedPortrait(db, receipt.requestId)) ? receipt.contentDigest : null, revision: await revisionOf(db, target.id)};
    },
    // As for the name operation: the effect is not kept in the receipt; the unit is re-planned from fresh facts by its own due state.
    replay: async () => { throw failed('producer_replan_unavailable'); },
    revalidate: async () => 'stale',
  });
}

function check(input) {
  if (!plain(input) || !plain(input.guards)) throw failed('film_person_invalid');
  text(input.personId); text(input.unitKey, 300); text(input.source, 40);
  if (input.part !== undefined && input.part !== 'portrait') throw failed('film_person_invalid');
  if (typeof input.requestId !== 'string' || !DIGEST.test(input.requestId)) throw failed('film_person_invalid');
  if (!Array.isArray(input.outcomeStatement) || typeof input.outcomeStatement[0] !== 'string') throw failed('film_person_invalid');
  if (typeof input.at !== 'string' || !ISO.test(input.at)) throw failed('film_person_invalid');
  if (!Number.isInteger(input.guards.personRevision) || input.guards.personRevision < 0) throw failed('film_person_invalid');
  if (input.effect !== null && !plain(input.effect)) throw failed('film_person_invalid');
  if (input.part === 'portrait' && input.effect !== null) { portraitRow(input.effect.portrait); text(input.effect.sourceVersion, 200); if (!plain(input.effect.proof) || typeof input.effect.proof.key !== 'string' || !input.effect.proof.key.trim()) throw failed('film_person_invalid'); }
}

// The `deps.commit` of stepWork/stepAi. input: {personId, unitKey, requestId, at, source, guards:{..., personRevision}, effect|null, outcomeStatement}.
export async function commitPersonEnrichment(env, input, {now, policy = RETRY_POLICY} = {}) {
  check(input);
  const route = await writerRoute(env);
  if (route.writer !== 'canonical') throw failed('film_person_not_open');
  if (input.effect === null) {
    // Nothing canonical to write: the guarded outcome alone, exactly as the store builds it. The store's statement carries the captured Person revision (`personRevision`), so a change of only the canonical
    // revision after the plan refuses it as well; no receipt and no extra round trip.
    return {status: (await runStatement(env, input.outcomeStatement)) ? 'applied' : 'guarded_out'};
  }
  const clock = typeof now === 'function' ? now : () => input.at;
  const target = {kind: 'person', id: input.personId};
  const operation = input.part === 'portrait' ? PERSON_PORTRAIT_OPERATION : PERSON_NAME_OPERATION;
  const digest = await digestOf({operation, unitKey: input.unitKey, requestId: input.requestId, personRevision: input.guards.personRevision, effect: input.effect});
  const requestId = await producerRequestId({origin: PERSON_ENRICHMENT_ORIGIN, operation, event: input.unitKey, target, digest});
  const hooks = input.part === 'portrait' ? personPortraitOperation({now: clock}) : personNameOperation({now: clock});
  let outcome;
  try {
    outcome = await receiptedWrite(env, {requestId, operation, origin: PERSON_ENRICHMENT_ORIGIN, target, expectedRevision: input.guards.personRevision, digest, now: clock, policy}, {
      atomic: true,
      readback: hooks.readback,
      revalidate: hooks.revalidate,
      run: ctx => writeEffect(env, input, ctx, input.at),
    });
  } catch (error) {
    if (GUARDED.has(error?.code)) return {status: 'guarded_out', reason: error.code};
    throw error;
  }
  if (outcome.state === 'applied') return {status: outcome.already ? 'noop' : 'applied', requestId};
  if (outcome.state === 'abandoned' || outcome.ran === false) return {status: 'guarded_out', reason: outcome.reason || outcome.state, requestId};
  throw failed('film_person_unavailable');
}
