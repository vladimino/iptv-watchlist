// AIR-982 S6a (ADR 0270 decision 6, Accepted): the OWNER COMMAND CONTRACT of the canonical Person editor in Admin. Five owner actions on one canonical Person, each in two steps that the route exposes and that nothing else calls:
//   previewOwnerCommand   PURE PLAN-FROM-INPUT and READ ONLY: SELECT statements through the same readers and planners the writers use, no registration, no receipt, no write. It answers the exact consequences, the revision pins,
//                         the typed refusals the writer would raise, the search-unit bound and a PREVIEW DIGEST that binds the exact normalized input, the pins and the consequences.
//   confirmOwnerCommand   the second step. It re-plans from the input, refuses unless the fresh plan yields the digest the owner confirmed (`person_preview_digest_mismatch`) or the Person moved since the owner looked
//                         (`person_owner_decision_stale`, never refreshed), and only then writes through the EXISTING authorities: reject, reverse and detach are registered as an owner decision carrying the digest
//                         (`registerOwnerDecision`) and executed by the receipted fenced writers (`applyRegisteredDecision`, the receipt and its settlement are unchanged); `prefer` and `add_alias` are the fenced owner state write
//                         `recordPersonState` on the carrier record (the deterministic first native member record, ADR 0270 decision 6).
// Actions (`different` is not one: ADR 0242 has no stored verdict, it is the rejection of a key row or the detach of records, and the UI offers no standalone button):
//   prefer     the owner name of the Person (an `authority: owner`, `status: reviewed` localization of the carrier record; the newest owner decision wins across a merge).
//   add_alias  a name variant (a `name` alias of the carrier record whose provenance names the owner; the same batch mirrors it into the canonical alias rows and rewrites the search unit).
//   reject     one bridge key row is marked conflicting and untrusted (a native row is fixed), the claim of the key is re-derived native first.
//   reverse    the inverse of a mistaken rejection of one key row (the last legitimate trust it had).
//   detach     records leave the Person (the split regrouping of the writer: native keys closed, new Persons with fresh ids).
// IDENTITY AND IDEMPOTENCY. The command id is a digest of the normalized input alone (action, Person, the revision the owner saw and the row, value or records), never of the clock: the same command confirmed twice is ONE command.
// A replay (the effect is already stored under this id) answers `replayed` without a write and before the revision check; the same id with another digest is refused. A decision's time is the only clock value, stored in the decision.
// SEARCH UNITS (ADR 0270 decision 3; the S2 evidence, "Risk to confirm before activation"). `prefer`, `add_alias` and `detach` rewrite search units. The preview composes the real unit statements with the writer's own planner and
// REFUSES (`person_owner_unit_bound`) a rewrite whose composed batch would pass the repository reference of the S2 measurement (950 statements, 1 000 000 bytes, less the writer reserve of 60 statements and 100 000 bytes): a deterministic
// typed refusal before any write, instead of a provider failure after one. While the staged tables are absent the unit is inert and the bound reports `inert`. `reject` and `reverse` change no name input and rewrite no unit.
// Nothing here changes an authority marker, schema, flag or Task, and the route that calls it is dormant behind the Person Enrichment scope.
import {database, failed, many, one} from './film-person-authority.js';
import {readPersonSchema, nativeKeyOf, isNativeRow} from './canonical-person-key.js';
import {digestOf} from './canonical-digest.js';
import {fenced} from './canonical-mutations.js';
import {readOwnerPersonSnapshot} from './canonical-person-owner.js';
import {planOwnerCommand} from './canonical-person-owner-commands.js';
import {registerOwnerDecision, applyRegisteredDecision} from './canonical-person-owner-editor.js';
import {previewSplit, legitimateTrust} from './canonical-person-membership.js';
import {recordPersonState, OWNER_RETRACT_MAX} from './canonical-person-state.js';
import {readCanonicalPerson} from './canonical-person-reader.js';
import {foldName, ownerNameRemovable} from './domain/canonical-person-read-model.js';
import {planPersonSearchMaintenance} from './person-search-index-writer.js';
import {measureStatements} from './film-search-index-writer.js';
import {writerRoute} from './canonical-writer-route.js';
import {readOverlayDispositions} from './canonical-person-owner-overlay.js';
import {previewMergeCommand, previewUndoCommand, confirmMergeCommand, confirmUndoCommand, readMergeLedger} from './canonical-person-owner-merge.js';

export const OWNER_PREVIEW_CONTRACT = 'person-owner-preview/1';
export const OWNER_RESULT_CONTRACT = 'person-owner-result/1';
export const OWNER_ACTIONS = Object.freeze(['prefer', 'add_alias', 'remove_name', 'reject', 'reverse', 'detach']);
// The S2 reference (docs/evidence/d1-migration/person-search-index-s2-writer-seam-2026-12-21.md) less the writer's own reserve of 60 statements and 100 000 bytes.
export const OWNER_UNIT_BOUND = Object.freeze({statements: 890, bytes: 900000});
export const OWNER_VALUE_MAX = 200;
export const OWNER_DETACH_MAX = 200;
const KEY_SCHEMES = new Set(['tmdb_person', 'imdb_nm', 'wikidata', 'letterboxd_person']);
const PERSON_ID = /^person:.+/;
const DIGEST = /^[0-9a-f]{64}$/;
const PLACEHOLDER_AT = '2026-01-01T00:00:00.000Z';
const isName = action => action === 'prefer' || action === 'add_alias' || action === 'remove_name';
// A stored name is addressed by its exact text, never re-normalized.
const storedText = value => { if (typeof value !== 'string' || !value || value.length > 300) throw invalid(); return value; };
const invalid = () => failed('person_owner_input_invalid');
// The provenance an owner name write carries: it names the command (the replay marker) and the preview digest the owner confirmed.
const ownerProvenance = (id, digest) => ({authority: 'owner', source: 'owner', ownerCommand: id, previewDigest: digest});
const sortedUnique = list => [...new Set(list)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const isPersonId = value => typeof value === 'string' && PERSON_ID.test(value) && value.length <= 300;

// ---- input ------------------------------------------------------------------------------------------------------------------------------------------

// The name text the owner types: NFC, inner whitespace collapsed, trimmed; 1 to 200 characters, no control character.
function nameText(value) {
  if (typeof value !== 'string') throw invalid();
  const text = value.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!text || Array.from(text).length > OWNER_VALUE_MAX || /[\u0000-\u001f\u007f]/.test(text)) throw invalid();
  return text;
}
const only = (raw, keys) => { for (const key of Object.keys(raw)) if (!keys.includes(key)) throw invalid(); };

// PURE. The normalized command: only the documented fields, every one validated, lists sorted. Anything else is `person_owner_input_invalid`.
export function normalizeOwnerInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  if (!OWNER_ACTIONS.includes(raw.action) || !isPersonId(raw.personId) || !Number.isSafeInteger(raw.revision) || raw.revision < 0) throw invalid();
  const base = {action: raw.action, personId: raw.personId, revision: raw.revision};
  if (raw.action === 'prefer' || raw.action === 'add_alias') {
    only(raw, ['action', 'personId', 'revision', 'value', 'replaces']);
    // AIR-1320: `replaces` edits a name the owner wrote: the old text leaves and `value` takes its place (main stays main, a variant stays a variant).
    return {...base, value: nameText(raw.value), ...(raw.replaces === undefined ? {} : {replaces: storedText(raw.replaces)})};
  }
  if (raw.action === 'remove_name') {
    only(raw, ['action', 'personId', 'revision', 'value']);
    return {...base, value: storedText(raw.value)};
  }
  if (raw.action === 'detach') {
    only(raw, ['action', 'personId', 'revision', 'recordIds']);
    if (!Array.isArray(raw.recordIds) || !raw.recordIds.length || raw.recordIds.length > OWNER_DETACH_MAX || !raw.recordIds.every(isPersonId)) throw invalid();
    const recordIds = sortedUnique(raw.recordIds);
    if (recordIds.length !== raw.recordIds.length) throw invalid();
    return {...base, recordIds};
  }
  only(raw, ['action', 'personId', 'revision', 'recordId', 'scheme', 'value']);
  if (!isPersonId(raw.recordId) || !KEY_SCHEMES.has(raw.scheme) || typeof raw.value !== 'string' || !raw.value || raw.value.length > OWNER_VALUE_MAX) throw invalid();
  return {...base, recordId: raw.recordId, scheme: raw.scheme, value: raw.value};
}

// The command id: a digest of the normalized input alone. `oc-` plus 40 hex characters satisfies the decision-id grammar (`^[A-Za-z0-9:_.-]{1,64}$`).
export async function ownerCommandId(input) {
  return 'oc-' + (await digestOf({contract: 'person-owner-command/1', input})).slice(0, 40);
}

// ---- reads ------------------------------------------------------------------------------------------------------------------------------------------

export async function canonicalMode(env) {
  try { const schema = await readPersonSchema(env); return schema.verdict === 'ready' && schema.mode === 'canonical'; } catch { return false; }
}
async function gateCanonical(env) {
  const schema = await readPersonSchema(env);
  if (schema.verdict !== 'ready') throw failed('canonical_person_schema');
  if (schema.mode !== 'canonical') throw failed('person_authority_legacy');
  return schema;
}
const revisionOf = async (db, id) => Number((await one(db, "SELECT revision FROM canonical_revision WHERE kind='person' AND id=?", [id]))?.revision ?? 0);
const nativeRecordIds = (scheme, value) => (scheme === 'tmdb_person' ? ['person:tmdb_actor/' + value, 'person:tmdb_director/' + value] : scheme === 'letterboxd_person' ? ['person:actor/' + value, 'person:director/' + value] : []);

// The decided Person must be a live holder (not a retired id) at exactly the revision the owner saw, and hold at least one record.
async function readHolder(env, input) {
  const db = database(env);
  if (!(await one(db, 'SELECT 1 AS x FROM person WHERE id=?', [input.personId])) || await one(db, 'SELECT 1 AS x FROM person_redirect WHERE from_id=?', [input.personId])) throw failed('person_owner_decision_state');
  const revision = await revisionOf(db, input.personId);
  if (revision !== input.revision) throw failed('person_owner_decision_stale');
  const records = await many(db, 'SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id LIMIT 201', [input.personId]);
  if (!records.length) throw failed('person_owner_no_record');
  if (records.length > 200) throw failed('film_person_bounded');
  return {db, revision, recordIds: records.map(row => row.record_id)};
}

// The state of a key from the holders of its native records and the trusted rows, exactly the holder function of the writers (ADR 0242): native first, then the ONE Person holding trusted, non-conflicting rows.
export function modelKeyClaim(nativeHolders, rows) {
  if (nativeHolders.length) {
    const holders = new Set(nativeHolders);
    return holders.size === 1 ? {holder: [...holders][0], state: 'held'} : {holder: null, state: 'ambiguous'};
  }
  const holders = new Set(rows.filter(row => Number(row.trusted) === 1 && Number(row.conflicting) === 0).map(row => row.person_id));
  return holders.size === 1 ? {holder: [...holders][0], state: 'held'} : holders.size > 1 ? {holder: null, state: 'ambiguous'} : {holder: null, state: 'none'};
}

// The composed search-unit statements measured against the bound. `statements` are [sql, params] pairs; null while the staged tables are absent (inert).
export function checkUnitBound(statements, units, limit = OWNER_UNIT_BOUND) {
  if (!statements) return {state: 'inert', units: 0};
  const measured = measureStatements(statements.map(([sql, params]) => ({sql, params})));
  const bound = {state: 'checked', units, statements: measured.statements, bytes: measured.bytes, limit};
  if (measured.statements > limit.statements || measured.bytes > limit.bytes) {
    const error = failed('person_owner_unit_bound');
    error.details = bound;
    throw error;
  }
  return bound;
}

// ---- AIR-1320: what deleting or editing one owner name takes out ------------------------------------------------------------------------------------------
const MEMBER_ROWS = 2000;
const ownerSourceOf = text => { try { const value = JSON.parse(text ?? 'null'); return value?.authority === 'owner' ? value.source : null; } catch { return null; } };
// Read only, over the member records of the holder. -> {records: the retract list of `recordPersonState`, revisions}. `main`: the value is the Person's owner name, so EVERY owner localization goes (an older owner value
// must not take its place) and the other values stay as replaced names. A value that is not the owner's to delete is `person_owner_name_not_own`.
async function retractPlan(env, holder, value, main) {
  const {db, recordIds} = holder;
  const ids = JSON.stringify(recordIds);
  const [dimensions, sources, aliases, legacy] = await Promise.all([
    many(db, "SELECT person_id AS record_id,authority,status,value FROM person_dimension WHERE dimension='localization' AND person_id IN (SELECT value FROM json_each(?))", [ids]),
    many(db, 'SELECT person_id AS record_id,value FROM person_localization_source WHERE person_id IN (SELECT value FROM json_each(?)) LIMIT ' + MEMBER_ROWS, [ids]),
    many(db, "SELECT record_id,value,source FROM person_record_alias WHERE record_id IN (SELECT value FROM json_each(?)) AND kind='name' LIMIT " + MEMBER_ROWS, [ids]),
    many(db, "SELECT person_id AS record_id,value,provenance_json FROM person_alias WHERE person_id IN (SELECT value FROM json_each(?)) AND kind='name' LIMIT " + MEMBER_ROWS, [ids]),
  ]);
  if (sources.length === MEMBER_ROWS || aliases.length === MEMBER_ROWS || legacy.length === MEMBER_ROWS) throw failed('film_person_bounded');
  const folded = foldName(value);
  const same = row => foldName(row.value) === folded;
  const owned = row => row.authority === 'owner' && row.status === 'reviewed';
  const contributors = [
    ...aliases.filter(same).map(row => ({source: row.source})),
    ...sources.filter(same).map(row => ({source: 'source', fact: 'other'})),
    ...dimensions.filter(same).map(row => ({source: row.authority, fact: owned(row) ? 'owner' : 'other'})),
  ];
  if (!main && !ownerNameRemovable(contributors)) throw failed('person_owner_name_not_own');
  // A replaced-name row goes only when no source holds the value: otherwise it may be the last trace that the value is theirs.
  const held = contributors.some(item => (item.fact ? item.fact === 'other' : item.source !== 'owner' && item.source !== 'previous'));
  const goes = source => source === 'owner' || (source === 'previous' && !held);
  const records = [];
  const revisions = {};
  for (const recordId of recordIds) {
    const mine = row => row.record_id === recordId;
    const dimension = dimensions.find(row => mine(row) && owned(row) && (main || same(row)));
    const item = {
      id: recordId,
      dimension: Boolean(dimension),
      aliases: aliases.filter(row => mine(row) && same(row) && goes(row.source)).map(row => [row.value, row.source]),
      legacy: legacy.filter(row => mine(row) && same(row) && goes(ownerSourceOf(row.provenance_json))).map(row => [row.value, ownerSourceOf(row.provenance_json)]),
      keep: dimension && !same(dimension) ? dimension.value : null,
    };
    if (!item.dimension && !item.aliases.length && !item.legacy.length) continue;
    revisions[recordId] = await revisionOf(db, recordId);
    records.push({...item, expectedRevision: revisions[recordId]});
    if (records.length > OWNER_RETRACT_MAX) throw failed('film_person_bounded');
  }
  if (!records.length) throw failed('person_owner_name_not_own');
  return {records, revisions};
}
// The same delta on the modelled search unit (the preview's bound; the writer plans its own).
function retractProbe(world, records) {
  for (const item of records) {
    if (item.dimension) world.setLocalization(item.id, null);
    for (const [value, source] of item.aliases) world.removeAlias(item.id, value, source);
    if (item.keep) world.upsertAlias(item.id, {kind: 'name', value: item.keep, source: 'previous', type: 'name', observed_at: PLACEHOLDER_AT}, {mode: 'ignore'});
  }
}

// ---- the five previews --------------------------------------------------------------------------------------------------------------------------------

async function previewName(env, input, id, holder) {
  const {db} = holder;
  const detail = await readCanonicalPerson(env, input.personId);
  if (!detail.found || detail.redirected) throw failed('person_owner_decision_state');
  const carrierId = holder.recordIds.find(recordId => nativeKeyOf(recordId)) ?? holder.recordIds[0];
  if (!(await one(db, 'SELECT 1 AS x FROM person WHERE id=?', [carrierId]))) throw failed('person_owner_carrier_missing');
  const carrierRevision = await revisionOf(db, carrierId);
  const name = detail.name;
  const folded = foldName(input.value);
  const before = {value: name.value ?? null, tier: name.tier ?? 'missing', source: name.source ?? null, conflicts: (name.conflicts || []).map(item => item.value)};
  const old = input.action === 'remove_name' ? input.value : input.replaces;
  const oldIsMain = old !== undefined && before.tier === 'owner' && before.value !== null && foldName(before.value) === foldName(old);
  // An edit keeps the place of the old text: the main name is edited by `prefer`, a variant by `add_alias`.
  if (input.replaces !== undefined && oldIsMain !== (input.action === 'prefer')) throw failed('person_owner_decision_state');
  if (input.replaces === input.value) throw failed('person_owner_already_effective');
  const plan = old === undefined ? null : await retractPlan(env, holder, old, oldIsMain);
  // The name this command replaces stays a variant the owner can switch back to: the same batch stores it as an alias. An edited text is not kept.
  const replaced = input.action === 'prefer' && input.replaces === undefined && before.value !== null && foldName(before.value) !== folded ? before.value : null;
  let unitProbe, effects;
  if (input.action === 'remove_name') {
    effects = {
      carrier: {recordId: carrierId, revision: carrierRevision},
      retract: plan.records,
      removed: {value: input.value, main: oldIsMain},
      note: 'Удаляется только написанное владельцем; имена источников остаются.',
    };
    unitProbe = world => retractProbe(world, plan.records);
  } else if (input.action === 'prefer') {
    if (input.replaces === undefined && name.value !== null && name.tier === 'owner' && foldName(name.value) === folded) throw failed('person_owner_already_effective');
    const others = before.tier === 'owner' ? sortedUnique([before.value, ...before.conflicts].filter(value => value !== null && foldName(value) !== folded)) : sortedUnique(before.conflicts.filter(value => foldName(value) !== folded));
    effects = {
      carrier: {recordId: carrierId, revision: carrierRevision},
      name: {before, after: {value: input.value, tier: 'owner', otherOwnerValues: before.tier === 'owner' ? others : []}},
      note: 'Одно владельческое имя записывается на запись-носитель; самое новое решение владельца выигрывает, прежние значения остаются в списке имён.',
    };
    if (plan) effects.retract = plan.records;
    unitProbe = world => {
      if (plan) retractProbe(world, plan.records);
      world.setLocalization(carrierId, {status: 'reviewed', source: 'owner', authority: 'owner', value: input.value, provenance_json: JSON.stringify(ownerProvenance(id, '0'.repeat(64))), observed_at: PLACEHOLDER_AT});
      if (replaced !== null) world.upsertAlias(carrierId, {kind: 'name', value: replaced, source: 'previous', type: 'name', observed_at: PLACEHOLDER_AT}, {mode: 'ignore'});
    };
  } else {
    // An edit of the letter case only meets the very text it replaces; a source holding it still counts.
    const caseOnly = input.replaces !== undefined && foldName(input.replaces) === folded;
    const same = caseOnly ? detail.aliases.some(item => foldName(item.value) === folded && !item.removable) : detail.aliases.some(item => foldName(item.value) === folded) || !!(await one(db, "SELECT 1 AS x FROM person_record_alias a JOIN person_record r ON r.record_id=a.record_id WHERE r.person_id=? AND a.kind='name' AND a.value=?", [input.personId, input.value]));
    if (same) throw failed('person_owner_already_effective');
    effects = {
      carrier: {recordId: carrierId, revision: carrierRevision},
      alias: {value: input.value, kind: 'name', source: 'owner'},
      name: {before, after: {value: before.value, tier: before.tier, otherOwnerValues: []}},
      note: 'Вариант имени добавляется как алиас записи-носителя; предпочтительное имя не меняется.',
    };
    if (plan) effects.retract = plan.records;
    unitProbe = world => {
      if (plan) retractProbe(world, plan.records);
      world.upsertAlias(carrierId, {kind: 'name', value: input.value, source: 'owner', type: 'name', observed_at: PLACEHOLDER_AT}, {mode: 'ignore'});
    };
  }
  const index = await planPersonSearchMaintenance(db, {assertSql: fenced.assertSql, personIds: [input.personId], apply: unitProbe});
  const bound = checkUnitBound(index ? index.statements : null, index ? index.units : 0);
  const overlay = await readOverlayDispositions(env, input.personId).catch(() => ({state: 'unavailable', entries: []}));
  return {pins: {[input.personId]: holder.revision, [carrierId]: carrierRevision, ...(plan ? plan.revisions : {})}, effects, bound, overlay};
}

async function previewKeyRow(env, input, id, holder) {
  const {db} = holder;
  if (isNativeRow(input.recordId, input.scheme, input.value)) throw failed('person_native_key_fixed');
  const row = await one(db, 'SELECT person_id,trusted,conflicting,provenance_json FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=?', [input.recordId, input.scheme, input.value]);
  if (!row || row.person_id !== input.personId) throw failed('person_owner_decision_state');
  const rejecting = input.action === 'reject';
  if (rejecting !== (Number(row.conflicting) === 0)) throw failed('person_owner_decision_state');
  let restored = null;
  if (!rejecting) {
    let history;
    try { history = JSON.parse(row.provenance_json || ''); } catch { throw failed('film_person_precondition'); }
    restored = legitimateTrust(history, true);
    if (restored === null) throw failed('film_person_precondition');
  }
  const rows = await many(db, 'SELECT record_id,person_id,trusted,conflicting FROM person_record_external_id WHERE scheme=? AND value=? ORDER BY record_id LIMIT 201', [input.scheme, input.value]);
  if (rows.length > 200) throw failed('film_person_bounded');
  const natives = nativeRecordIds(input.scheme, input.value);
  const nativeHolders = natives.length ? (await many(db, 'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))', [JSON.stringify(natives)])).map(item => item.person_id) : [];
  const stored = (await one(db, 'SELECT person_id FROM person_key_claim WHERE scheme=? AND value=?', [input.scheme, input.value]))?.person_id ?? null;
  const after = rows.map(item => (item.record_id === input.recordId ? {...item, trusted: rejecting ? 0 : restored, conflicting: rejecting ? 1 : 0} : item));
  const effects = {
    row: {recordId: input.recordId, scheme: input.scheme, value: input.value, before: {trusted: Number(row.trusted), conflicting: Number(row.conflicting)}, after: {trusted: rejecting ? 0 : restored, conflicting: rejecting ? 1 : 0}},
    claim: {scheme: input.scheme, value: input.value, stored, before: modelKeyClaim(nativeHolders, rows), after: modelKeyClaim(nativeHolders, after)},
    otherRowsOfKey: rows.filter(item => item.record_id !== input.recordId).map(item => ({recordId: item.record_id, personId: item.person_id, trusted: Number(item.trusted), conflicting: Number(item.conflicting)})),
    note: rejecting ? 'Строка ключа помечается как конфликтная и недоверенная; родные строки и другие строки ключа не меняются, претензия на ключ пересчитывается: сначала родная.' : 'Строка ключа получает последнее законное доверие до отклонения; претензия на ключ пересчитывается: сначала родная.',
  };
  return {pins: {[input.personId]: holder.revision}, effects, bound: {state: 'not_applicable', units: 0}, overlay: null};
}

async function previewDetach(env, input, id, holder) {
  const have = new Set(holder.recordIds);
  if (!input.recordIds.every(recordId => have.has(recordId)) || have.size <= input.recordIds.length) throw failed('person_owner_decision_state');
  const read = await previewSplit(env, {personId: input.personId, separate: input.recordIds, splitId: 'owner:' + id});
  const person = input.personId;
  const moved = new Map(read.groups.flatMap(group => group.recordIds.map(recordId => [recordId, group.personId])));
  const holderAfter = recordId => moved.get(recordId) ?? person;
  const keyList = JSON.parse(read.nb.keyList);
  const outsideTuples = JSON.parse(read.nb.keyTuples);
  const trustOf = new Map(read.nb.externalIds.map(item => [item.recordId + '\n' + item.scheme + '\n' + item.value, item]));
  const outsideNative = JSON.parse(read.nb.nativeTuples);
  const insideNative = new Map(read.identity.records.map(item => [item.record_id, item.person_id]));
  const storedClaims = keyList.length ? await many(holder.db, "SELECT scheme,value,person_id FROM person_key_claim WHERE EXISTS (SELECT 1 FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=person_key_claim.scheme AND json_extract(j.value,'$[1]')=person_key_claim.value)", [JSON.stringify(keyList)]) : [];
  const claims = keyList.map(([scheme, value]) => {
    const inside = read.identity.keyRows.filter(item => item.scheme === scheme && item.value === value).map(item => ({record_id: item.record_id, person_id: item.person_id, trusted: item.trusted, conflicting: item.conflicting}));
    const outside = outsideTuples.filter(item => item[0] === scheme && item[1] === value).map(item => { const trust = trustOf.get(item[2] + '\n' + scheme + '\n' + value); return {record_id: item[2], person_id: item[3], trusted: trust && trust.trusted ? 1 : 0, conflicting: trust && trust.conflicting ? 1 : 0}; });
    const natives = nativeRecordIds(scheme, value);
    const nativeBefore = [...natives.filter(recordId => insideNative.has(recordId)).map(recordId => insideNative.get(recordId)), ...outsideNative.filter(item => natives.includes(item[0])).map(item => item[1])];
    const nativeAfter = [...natives.filter(recordId => insideNative.has(recordId)).map(holderAfter), ...outsideNative.filter(item => natives.includes(item[0])).map(item => item[1])];
    const rowsAfter = [...inside.map(item => ({...item, person_id: holderAfter(item.record_id)})), ...outside];
    return {scheme, value, stored: storedClaims.find(item => item.scheme === scheme && item.value === value)?.person_id ?? null, before: modelKeyClaim(nativeBefore, [...inside, ...outside]), after: modelKeyClaim(nativeAfter, rowsAfter)};
  });
  const bound = checkUnitBound(read.index ? read.index.statements : null, read.index ? read.index.units : 0);
  const keyRows = read.identity.keyRows.filter(item => moved.has(item.record_id)).map(item => ({recordId: item.record_id, scheme: item.scheme, value: item.value, trusted: Number(item.trusted), conflicting: Number(item.conflicting), toPerson: moved.get(item.record_id)}));
  const effects = {
    person: person,
    staying: {personId: person, recordIds: read.plan.staying, revisionAfter: holder.revision + 1},
    created: read.groups.map(group => ({personId: group.personId, recordIds: group.recordIds, revisionAfter: 1})),
    movedRecords: input.recordIds,
    movedKeyRows: keyRows,
    claims,
    redirects: {written: [], retired: []},
    note: 'Записи отделяются в новых людей с новыми id; записи и ключи не копируются и не удаляются. Перенаправления не создаются; родной ключ закрыт относительно действия и роли.',
  };
  return {pins: {[person]: holder.revision}, effects, bound, overlay: null};
}

// The helpers the S6b-1 merge and undo previews share with this module (handed in: an import the other way would be a cycle).
const MERGE_KIT = {OWNER_PREVIEW_CONTRACT, OWNER_RESULT_CONTRACT, ownerCommandId, checkUnitBound, modelKeyClaim, planOwnerCommand, registerOwnerDecision, applyRegisteredDecision};
// READ ONLY. The merges a Person survived and can be offered to undo (the S6b-2 card).
export const readOwnerMergeLedger = (env, personId) => readMergeLedger(env, personId);
// READ ONLY. -> {contract, digest, action, commandId, input, pins, effects, bound, overlay, confirmable: true}; throws the typed refusal the writer would raise (stale revision, fixed native row, unproven split, unit bound, ...).
export async function previewOwnerCommand(env, raw) {
  // AIR-982 S6b: merge and undo are previewed by src/canonical-person-owner-merge.js (same contract, same digest discipline, same bound).
  if (raw?.action === 'merge') return previewMergeCommand(env, raw, MERGE_KIT);
  if (raw?.action === 'undo') return previewUndoCommand(env, raw, MERGE_KIT);
  const input = normalizeOwnerInput(raw);
  await gateCanonical(env);
  const id = await ownerCommandId(input);
  const holder = await readHolder(env, input);
  const part = isName(input.action) ? await previewName(env, input, id, holder) : input.action === 'detach' ? await previewDetach(env, input, id, holder) : await previewKeyRow(env, input, id, holder);
  const body = {contract: OWNER_PREVIEW_CONTRACT, action: input.action, commandId: id, input, ...part, confirmable: true};
  return {...body, digest: await digestOf(body)};
}

// ---- confirmation -------------------------------------------------------------------------------------------------------------------------------------

// The effect of a name command under this id, if it is already stored: the owner localization row of a member record (`prefer`) or the alias row (`add_alias`) whose provenance names the command. -> {previewDigest} | null.
async function storedNameCommand(env, input, id) {
  const db = database(env);
  // A delete leaves no mark: a repeat of it answers stale, and nothing is written.
  if (input.action === 'remove_name') return null;
  if (input.action === 'prefer') {
    const row = await one(db, "SELECT d.provenance_json FROM person_record r JOIN person_dimension d ON d.person_id=r.record_id AND d.dimension='localization' WHERE r.person_id=? AND json_valid(COALESCE(d.provenance_json,'null'))=1 AND json_extract(d.provenance_json,'$.ownerCommand')=? LIMIT 1", [input.personId, id]);
    return row ? {previewDigest: JSON.parse(row.provenance_json).previewDigest ?? null} : null;
  }
  const row = await one(db, "SELECT a.provenance_json FROM person_record r JOIN person_alias a ON a.person_id=r.record_id WHERE r.person_id=? AND a.kind='name' AND json_valid(COALESCE(a.provenance_json,'null'))=1 AND json_extract(a.provenance_json,'$.ownerCommand')=? LIMIT 1", [input.personId, id]);
  return row ? {previewDigest: JSON.parse(row.provenance_json).previewDigest ?? null} : null;
}

// No `ownerCommand` mark: the replay check of a command reads that mark.
function replacedAlias(input, value) {
  return value !== null && foldName(value) !== foldName(input.value) ? {aliases: [{kind: 'name', value, provenance: {authority: 'owner', source: 'previous'}}]} : {};
}

async function writeName(env, input, id, preview, at) {
  const route = await writerRoute(env);
  if (route.writer !== 'canonical') return {state: 'skipped', reason: 'film_person_route_not_open'};
  const provenance = ownerProvenance(id, preview.digest);
  const person = input.action === 'remove_name' ? {} : input.action === 'prefer'
    ? {localization: {status: 'reviewed', source: 'owner', sourceVersion: 'owner_editor', provenance, value: input.value, updatedAt: at, attempts: 0, nextAction: 'none'}, ...(input.replaces === undefined ? replacedAlias(input, preview.effects.name.before.value) : {})}
    : {aliases: [{kind: 'name', value: input.value, provenance}]};
  const retract = preview.effects.retract;
  let written;
  try {
    written = await recordPersonState(env, {id: preview.effects.carrier.recordId, expectedRevision: preview.effects.carrier.revision, at, requestId: id, person, ...(retract ? {retract} : {}), holder: {personId: input.personId, expectedRevision: input.revision}});
  } catch (error) {
    // The fence of the batch refused on a PRECONDITION or a revision (the holder moved or the carrier changed after the check); an authority fence (`film_person_fence`, `letterboxd_epoch_fence`) is not a stale decision and surfaces as itself. A concurrent confirm of this very command is a replay; anything else is stale, and nothing was written.
    if (/^film_person_(revision_conflict|precondition)$/.test(String(error?.code || ''))) {
      const stored = await storedNameCommand(env, input, id);
      if (stored && stored.previewDigest === preview.digest) return {state: 'replayed', already: true};
      throw failed('person_owner_decision_stale');
    }
    throw error;
  }
  return {state: written.already ? 'noop' : 'applied', revisions: {[preview.effects.carrier.recordId]: written.revision}};
}

function decisionOf(input, id, previewDigest, at) {
  const base = {id, action: input.action, personId: input.personId, revision: input.revision, at, previewDigest};
  return input.action === 'detach' ? {...base, recordIds: input.recordIds} : {...base, recordId: input.recordId, scheme: input.scheme, value: input.value};
}

// input: the raw command the preview answered; digest: the preview digest the owner confirmed; now: () => ISO time (injected). -> {contract, state, action, commandId, previewDigest, ...}
//   state `applied`    the command was written now;       `replayed` the effect of this very command was already stored (nothing written, no revision check: the revision moved BY it);
//   state `skipped`    the writer route is not open (nothing written, the decision may be registered and is applied once the route opens);   `noop` the writer found nothing to change.
export async function confirmOwnerCommand(env, {input: raw, digest, now = () => new Date().toISOString()} = {}) {
  if (raw?.action === 'merge') return confirmMergeCommand(env, {input: raw, digest, now}, MERGE_KIT);
  if (raw?.action === 'undo') return confirmUndoCommand(env, {input: raw, digest, now}, MERGE_KIT);
  const input = normalizeOwnerInput(raw);
  if (typeof digest !== 'string' || !DIGEST.test(digest)) throw failed('person_preview_digest_invalid');
  await gateCanonical(env);
  const id = await ownerCommandId(input);
  const result = fields => ({contract: OWNER_RESULT_CONTRACT, action: input.action, commandId: id, previewDigest: digest, ...fields});
  // 1. REPLAY: the effect of this very command is already stored. The digest must be the one the stored command carries.
  const byName = isName(input.action);
  let replay = null;
  if (byName) replay = await storedNameCommand(env, input, id);
  else {
    const snapshot = await readOwnerPersonSnapshot(env);
    const stored = snapshot.decisions.get(id);
    if (stored && (await planOwnerCommand(env, id)).noop) replay = {previewDigest: stored.previewDigest ?? null};
  }
  if (replay) {
    if (replay.previewDigest !== digest) throw failed('person_preview_digest_mismatch');
    return result({state: 'replayed', already: true});
  }
  // 2. A fresh plan from the stored state must yield exactly the digest the owner confirmed; a Person that moved is stale and is never refreshed.
  const preview = await previewOwnerCommand(env, input);
  if (preview.digest !== digest) throw failed('person_preview_digest_mismatch');
  const at = now();
  if (byName) return result({...(await writeName(env, input, id, preview, at)), pins: preview.pins});
  // 3. The decision: registered once under its stable id (a retry reuses the stored one, so its time never changes), then executed by the receipted fenced writer.
  const snapshot = await readOwnerPersonSnapshot(env);
  const stored = snapshot.decisions.get(id);
  if (stored && stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');
  if (!stored) await registerOwnerDecision(env, {sourceKey: input.personId, decision: decisionOf(input, id, digest, at), createEntry: true});
  const applied = await applyRegisteredDecision(env, {decisionId: id, now: () => at});
  return result({state: applied.state, ...(applied.reason ? {reason: applied.reason} : {}), ...(applied.requestId ? {requestId: applied.requestId} : {}), pins: preview.pins});
}
