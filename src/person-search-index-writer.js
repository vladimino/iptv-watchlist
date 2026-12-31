// AIR-982 (ADR 0270 decision 3, slice S2): the ONE maintenance seam of the derived Person search index.
//
// Every canonical Person writer of the inventory (tests/person-search-writer-inventory.mjs) calls it in its OWN fenced batch. While the staged tables
// (migrations/staged/person-search-index.sql: `person_search_term`, `person_search_sort`, `person_search_state`) are ABSENT a writer adds nothing and reads nothing but one bound column
// probe (`personSearchIndexPresent`); a PARTIAL schema fails closed (`person_search_index_schema_inconsistent`), because a writer must not change the authority silently without the index it
// believes it maintains. The readiness marker (`person_search_state`) is NOT consulted by writers: it gates the READER (S4) and is opened only by the reconciler (S3). Writers keep the
// units of every Person they touch exact while the marker is still closed, so a backfill never races a writer that skips the index.
//
// It decides no name and no identity. The unit of a Person is a pure function of the name inputs of its member records (ADR 0270 decision 3): the localization row of each member
// (`person_dimension`), the localization sources (`person_localization_source`) and the stored `name` aliases (`person_record_alias`), read through the CURRENT membership exactly as the S7 reader
// reads them (`src/canonical-person-reader.js`) and judged by the same pure functions (`preferredName`, `originalName`, `groupOfFact`, the declared language of the value-bound evidence).
//
// How a writer uses it (the Film seam's contract, ADR 0243, applied to the Person):
//  1. before the batch, the writer asks `planPersonSearchMaintenance` for the units of the Persons its batch can change. The seam READS the stored name image of those Persons, applies the
//     writer's own delta to it (`PersonSearchWorld`, fed with the very parameters the writer binds, never a second description of the write), and plans only the Persons whose image changed;
//  2. every changed Person gets an INPUT FENCE (an assertion that the stored name image of the Person equals the modelled one, evaluated after the writer's own statements, inside the same
//     batch) followed by the unit replacement (`planPersonSearchReplace`), or, for a Person that no longer holds any record (the retired side of a merge), the removal of its unit.
//     A modelled delta that disagrees with what the batch really wrote therefore rolls the WHOLE batch back (the writer's typed precondition refusal); it can never leave a unit that
//     differs from the authority. A merge or split changes the membership of up to two or more Persons: all their units are rewritten in the one batch;
//  3. the returned statements ride in the writer's fenced batch AFTER its last name-input write and BEFORE its revision bump, never in a separate batch.
// An unchanged Person is not rewritten (its unit is exact by construction, or missing and repaired by the S3 reconciler); a missing unit is never a reason to refuse a write.
//
// Provider limits (official D1 limits page, ADR 0270 decision 3 and docs/evidence/d1-migration/person-search-index-s2-writer-seam-2026-12-21.md): 100 bound parameters per statement, 100 000 bytes per
// SQL statement, 2 000 000 bytes per string or row; one `db.batch()` is ONE query against the per-invocation limit. The 60-statement canonical writer cap and the 950-statement / 1 000 000-byte
// whole-set reference of the repository are PROJECT references, not provider limits: this module takes no position on them, plans and MEASURES the index statements, and refuses nothing for them.
import {failed, many, PERSON_NAME_RULES_VERSION, personNameTablePresent} from './film-person-authority.js';
import {PERSON_SEARCH_MAX_NAMES, buildPersonSearchRows, planPersonSearchReplace} from './domain/person-search-index.js';
import {groupOfFact, nameFactOf, originalName, preferredName} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';

const TERM_COLUMNS = ['kind', 'term', 'person_id', 'name_id', 'src_mask'];
const SORT_COLUMNS = ['person_id', 'sort_key', 'unnamed', 'indexed_partial'];
const STATE_COLUMNS = ['id', 'state'];
const sameColumns = (rows, want) => rows.length === want.length && want.every(name => rows.some(row => row.name === name));

function schemaStateFromRows(rows) {
  const of = kind => rows.filter(row => row.k === kind);
  const [term, sort, state] = [of('term'), of('sort'), of('state')];
  if (!term.length && !sort.length && !state.length) return 'absent';
  return sameColumns(term, TERM_COLUMNS) && sameColumns(sort, SORT_COLUMNS) && sameColumns(state, STATE_COLUMNS) ? 'present' : 'inconsistent';
}

// The structural state of the derived table family: 'absent' (a genuine schema without the staged file), 'present' (all three tables with their columns) or 'inconsistent' (a missing table or a
// table with other columns). Read only; ONE bound column probe, never a scan of sqlite_master (AIR-903).
export async function personSearchIndexSchemaState(db) {
  return schemaStateFromRows(await many(db, "SELECT 'term' AS k,name FROM pragma_table_info('person_search_term') UNION ALL SELECT 'sort',name FROM pragma_table_info('person_search_sort') UNION ALL SELECT 'state',name FROM pragma_table_info('person_search_state')"));
}

// True when the index exists, false only for a genuinely absent schema. A partial or damaged schema FAILS CLOSED.
// The typed refusal of a writer that must model the search index but has no ready identity shadow plan to model it from (nothing is written).
export const personSearchIndexUnplanned = () => failed('person_search_index_schema_inconsistent');

export async function personSearchIndexPresent(db) {
  const state = await personSearchIndexSchemaState(db);
  if (state === 'inconsistent') throw failed('person_search_index_schema_inconsistent');
  return state === 'present';
}

// ---- the stored name image of Persons (read only) ----
// The rows are the ones the S7 reader selects (nameFacts, readOriginal and the stored aliases), through the CURRENT membership, for several Persons at once. `observed_at` is carried for the
// writers' conditional upserts; it is not part of the proof.
const MEMBERS_SQL = 'SELECT person_id AS holder,record_id FROM person_record WHERE person_id IN (SELECT value FROM json_each(?)) ORDER BY person_id,record_id';
const DIMENSIONS_SQL = "SELECT r.person_id AS holder,d.person_id AS record_id,d.status,d.source,d.authority,d.value,d.provenance_json,d.updated_at AS observed_at FROM person_record r JOIN person_dimension d ON d.person_id=r.record_id AND d.dimension='localization' WHERE r.person_id IN (SELECT value FROM json_each(?)) ORDER BY r.person_id,r.record_id";
const SOURCES_SQL = 'SELECT r.person_id AS holder,s.person_id AS record_id,s.source,s.value,s.source_version,s.provenance_json,s.observed_at FROM person_record r JOIN person_localization_source s ON s.person_id=r.record_id WHERE r.person_id IN (SELECT value FROM json_each(?)) ORDER BY r.person_id,r.record_id,s.source';
const ALIASES_SQL = "SELECT r.person_id AS holder,a.record_id,a.kind,a.value,a.source,a.type,a.observed_at FROM person_record r JOIN person_record_alias a ON a.record_id=r.record_id WHERE r.person_id IN (SELECT value FROM json_each(?)) AND a.kind='name' ORDER BY r.person_id,a.record_id,a.kind,a.value,a.source";

const UNADMITTED = column => column + ' IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=' + column + ')';
const HELD_DIMENSIONS_SQL = "SELECT d.person_id AS record_id,d.status,d.source,d.authority,d.value,d.provenance_json,d.updated_at AS observed_at FROM person_dimension d WHERE d.dimension='localization' AND " + UNADMITTED('d.person_id');
const HELD_SOURCES_SQL = 'SELECT s.person_id AS record_id,s.source,s.value,s.source_version,s.provenance_json,s.observed_at FROM person_localization_source s WHERE ' + UNADMITTED('s.person_id');

const text = value => (value === undefined ? null : value);
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = values => [...new Set(values)].sort(byCode);

// The world: the member records of a set of Persons with their name-input rows, as read, plus the delta a writer applies. Pure after construction.
export class PersonSearchWorld {
  constructor({members = [], dimensions = [], sources = [], aliases = []} = {}) {
    this.records = new Map();
    this.pending = new Map();
    this.persons = new Set();
    for (const row of members) this.#record(row.record_id, row.holder);
    for (const row of dimensions) this.#need(row.record_id).dimension = {status: text(row.status), source: text(row.source), authority: text(row.authority), value: text(row.value), provenance_json: text(row.provenance_json), observed_at: text(row.observed_at)};
    for (const row of sources) this.#need(row.record_id).sources.set(row.source, {source: row.source, value: text(row.value), source_version: text(row.source_version), provenance_json: text(row.provenance_json), observed_at: text(row.observed_at)});
    for (const row of aliases) this.#need(row.record_id).aliases.set(aliasKey(row), {kind: row.kind, value: row.value, source: row.source, type: text(row.type), observed_at: text(row.observed_at)});
    this.loaded = new Set(this.persons);
    this.before = new Map([...this.persons].map(id => [id, this.imageOf(id)]));
  }
  #record(recordId, holder) {
    const record = {holder, dimension: null, sources: new Map(), aliases: new Map()};
    this.records.set(recordId, record);
    this.persons.add(holder);
    return record;
  }
  #need(recordId) {
    const record = this.records.get(recordId);
    if (!record) throw new TypeError('person_search_world_unknown_record');
    return record;
  }
  has(recordId) { return this.records.has(recordId); }
  holderOf(recordId) { return this.records.get(recordId)?.holder ?? null; }
  // A record that is not stored yet joins `holder` (a new Person when no stored Person has that id). A stored record is left as it is (`INSERT ... ON CONFLICT DO NOTHING`).
  admit(recordId, holder) {
    if (!this.records.has(recordId)) {
      if (!this.persons.has(holder)) this.before.set(holder, this.imageOf(holder));
      this.#record(recordId, holder);
      const held = this.pending.get(recordId);
      if (held?.dimension) this.setLocalization(recordId, held.dimension);
      for (const row of held?.sources ?? []) this.upsertSource(recordId, row, {newerOnly: false});
    }
  }
  // The localization row and sources a not yet admitted record already has (a legacy Person without a record): they become name inputs of its holder the moment the record is admitted.
  hold(recordId, {dimension = null, sources = []}) { this.pending.set(recordId, {dimension, sources}); }
  // person_dimension localization row: replaces the stored one (`row` null removes it).
  setLocalization(recordId, row) {
    this.#need(recordId).dimension = row ? {status: text(row.status), source: text(row.source), authority: text(row.authority), value: text(row.value), provenance_json: text(row.provenance_json), observed_at: text(row.observed_at)} : null;
  }
  // person_localization_source: replaces the row of (record, source) when absent or, with `newerOnly`, when the incoming `observed_at` is greater (the writer's guarded upsert).
  upsertSource(recordId, row, {newerOnly = true} = {}) {
    const record = this.#need(recordId), stored = record.sources.get(row.source);
    if (stored && newerOnly && !(row.observed_at > stored.observed_at)) return;
    record.sources.set(row.source, {source: row.source, value: text(row.value), source_version: text(row.source_version), provenance_json: text(row.provenance_json), observed_at: text(row.observed_at)});
  }
  // person_record_alias: only `name` rows are name inputs. `mode` 'ignore' keeps a stored row (ON CONFLICT DO NOTHING); 'newer' updates type and observation of a stored row that is older.
  upsertAlias(recordId, row, {mode = 'ignore'} = {}) {
    if (row.kind !== 'name') { this.#need(recordId); return; }
    const record = this.#need(recordId), key = aliasKey(row), stored = record.aliases.get(key);
    if (stored) {
      if (mode === 'newer' && row.observed_at > stored.observed_at) record.aliases.set(key, {...stored, type: text(row.type), observed_at: text(row.observed_at)});
      return;
    }
    record.aliases.set(key, {kind: row.kind, value: row.value, source: row.source, type: text(row.type), observed_at: text(row.observed_at)});
  }
  // AIR-1320: the owner deletes one stored `name` alias row.
  removeAlias(recordId, value, source) {
    const recordAliases = this.#need(recordId).aliases;
    recordAliases.delete(aliasKey({kind: 'name', value, source}));
  }
  // Membership: the records move to `holder` with every record-level row (the rows are keyed by record_id and travel with the record).
  move(recordIds, holder) {
    if (!this.persons.has(holder)) this.before.set(holder, this.imageOf(holder));
    this.persons.add(holder);
    for (const recordId of recordIds) this.#need(recordId).holder = holder;
  }
  membersOf(personId) { return [...this.records].filter(([, record]) => record.holder === personId).map(([recordId]) => recordId).sort(byCode); }
  imageOf(personId) {
    const members = this.membersOf(personId);
    const image = {personId, members, dimensions: [], sources: [], aliases: []};
    for (const recordId of members) {
      const record = this.records.get(recordId);
      if (record.dimension) image.dimensions.push({record_id: recordId, ...record.dimension});
      for (const row of [...record.sources.values()].sort((a, b) => byCode(a.source, b.source))) image.sources.push({record_id: recordId, ...row});
      for (const row of [...record.aliases.values()].sort(compareAlias)) image.aliases.push({record_id: recordId, ...row});
    }
    return image;
  }
  // The Persons whose name image differs from the image read: the Persons to rewrite (a Person with no member left has its unit removed).
  changed() {
    const out = [];
    for (const id of sortedUnique([...this.before.keys(), ...this.persons])) {
      const was = this.before.get(id) ?? this.imageOf(id);
      if (!this.before.has(id) && !this.membersOf(id).length) continue;
      if (JSON.stringify(proofOf(was)) !== JSON.stringify(proofOf(this.imageOf(id)))) out.push(id);
    }
    return out;
  }
}
const aliasKey = row => row.kind + '\u0000' + row.value + '\u0000' + row.source;
const compareAlias = (a, b) => byCode(a.kind, b.kind) || byCode(a.value, b.value) || byCode(a.source, b.source);
const proofOf = image => ({members: image.members, dimensions: image.dimensions.map(row => [row.record_id, row.status, row.source, row.authority, row.value, row.provenance_json, row.observed_at]), sources: image.sources.map(row => [row.record_id, row.source, row.value, row.source_version, row.provenance_json, row.observed_at]), aliases: image.aliases.map(row => [row.record_id, row.kind, row.value, row.source, row.type])});

// Read only. The stored world of the Persons (and the holders of the records a writer is about to admit are the caller's `personIds`). One query per table for all Persons.
export async function readPersonSearchWorld(db, personIds, admits = []) {
  const ids = JSON.stringify(sortedUnique(personIds));
  const [members, dimensions, sources, aliases] = await Promise.all([many(db, MEMBERS_SQL, [ids]), many(db, DIMENSIONS_SQL, [ids]), many(db, SOURCES_SQL, [ids]), many(db, ALIASES_SQL, [ids])]);
  const world = new PersonSearchWorld({members, dimensions, sources, aliases});
  for (const id of sortedUnique(personIds)) if (!world.before.has(id)) world.before.set(id, world.imageOf(id));
  if (admits.length) {
    const records = JSON.stringify(sortedUnique(admits));
    const [held, heldSources] = await Promise.all([many(db, HELD_DIMENSIONS_SQL, [records]), many(db, HELD_SOURCES_SQL, [records])]);
    for (const id of sortedUnique(admits)) world.hold(id, {dimension: held.find(row => row.record_id === id) ?? null, sources: heldSources.filter(row => row.record_id === id)});
  }
  return world;
}

// PURE. The builder input of one Person image: the output of the S7 `preferredName` over ALL member facts, the original-alphabet name, every fact (accepted ones by tier, the rest `unverified`) and every
// stored `name` alias. `scope_spans` is the S7 rule evaluated on the modelled membership: a Person-level fact (an AI name) whose stored scope names a record outside the Person is not a name of it.
export function personSearchInputsOf(image) {
  const {facts, original, preferred} = derivedName(image);
  return {
    personId: image.personId,
    preferredName: preferred.value,
    originalName: original,
    nameFacts: facts.filter(fact => typeof fact.value === 'string').map(fact => ({value: fact.value, tier: groupOfFact(fact) ?? 'unverified'})),
    aliases: image.aliases.map(row => ({recordId: row.record_id, kind: row.kind, value: row.value, source: row.source})),
  };
}

// PURE. The name facts of one Person image and what the shared policy makes of them.
function derivedName(image) {
  const members = new Set(image.members);
  const spans = provenance => {
    if (typeof provenance !== 'string') return 0;
    try {
      const scope = JSON.parse(provenance)?.scope;
      return Array.isArray(scope) && scope.some(item => !members.has(item)) ? 1 : 0;
    } catch { return 0; }
  };
  const facts = [
    ...image.dimensions.map(row => nameFactOf({...row, origin: 'dimension'}, declaredLanguage)),
    ...image.sources.map(row => nameFactOf({...row, origin: 'source', scope_spans: spans(row.provenance_json)}, declaredLanguage)),
  ];
  const original = originalName(image.aliases.map(row => ({kind: row.kind, value: row.value, type: row.type, recordId: row.record_id})));
  return {facts, original, preferred: preferredName(facts, original)};
}

// PURE. The row of person_display_name of one Person image (ADR 0334 decision 1), in the column order of the write.
export function personNameRowOf(image) {
  const {original, preferred} = derivedName(image);
  return [image.personId, preferred.value, original, preferred.status, JSON.stringify(preferred.conflicts)];
}

// One statement for any number of rows. An equal row is not rewritten.
const NAME_COLUMNS = ['preferred_name', 'original_name', 'name_status', 'conflicts_json', 'rules_version'];
export const PERSON_NAME_UPSERT_SQL = 'INSERT INTO person_display_name (person_id,' + NAME_COLUMNS.join(',') + ") SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]')," + PERSON_NAME_RULES_VERSION
  + ' FROM json_each(?) WHERE true ON CONFLICT(person_id) DO UPDATE SET ' + NAME_COLUMNS.map(column => column + '=excluded.' + column).join(',')
  + ' WHERE ' + NAME_COLUMNS.map(column => column + ' IS NOT excluded.' + column).join(' OR ');
export const planPersonNameWrite = images => [PERSON_NAME_UPSERT_SQL, [JSON.stringify(images.map(personNameRowOf))]];

// PURE. The in-batch proof that the stored name image of a Person equals the modelled one: membership, localization rows, sources and name aliases, set-equal (counts and per-row existence, with `IS`
// for NULLs). `assertSql` is the calling writer's fence builder; the seam imports no writer.
export function planPersonSearchInputFence(image, assertSql) {
  if (typeof assertSql !== 'function') throw new TypeError('person_search_index_fence_assert_sql');
  const id = image.personId;
  const MEMBER = '(SELECT record_id FROM person_record WHERE person_id=?)';
  const list = rows => JSON.stringify(rows);
  const statements = [];
  const members = image.members;
  statements.push([assertSql('(SELECT COUNT(*) FROM person_record WHERE person_id=?)=? AND (SELECT COUNT(*) FROM json_each(?) v WHERE EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=v.value AND r.person_id=?))=?'), [id, members.length, list(members), id, members.length]]);
  if (!members.length) return statements;
  statements.push([assertSql("(SELECT COUNT(*) FROM person_dimension WHERE dimension='localization' AND person_id IN " + MEMBER + ')=? AND (SELECT COUNT(*) FROM json_each(?) v WHERE EXISTS (SELECT 1 FROM person_dimension d WHERE d.dimension=\'localization\' AND d.person_id=json_extract(v.value,\'$[0]\') AND d.status IS json_extract(v.value,\'$[1]\') AND d.source IS json_extract(v.value,\'$[2]\') AND d.authority IS json_extract(v.value,\'$[3]\') AND d.value IS json_extract(v.value,\'$[4]\') AND d.provenance_json IS json_extract(v.value,\'$[5]\') AND d.updated_at IS json_extract(v.value,\'$[6]\')))=?'), [id, image.dimensions.length, list(image.dimensions.map(row => [row.record_id, row.status, row.source, row.authority, row.value, row.provenance_json, row.observed_at])), image.dimensions.length]]);
  statements.push([assertSql('(SELECT COUNT(*) FROM person_localization_source WHERE person_id IN ' + MEMBER + ')=? AND (SELECT COUNT(*) FROM json_each(?) v WHERE EXISTS (SELECT 1 FROM person_localization_source s WHERE s.person_id=json_extract(v.value,\'$[0]\') AND s.source=json_extract(v.value,\'$[1]\') AND s.value IS json_extract(v.value,\'$[2]\') AND s.source_version IS json_extract(v.value,\'$[3]\') AND s.provenance_json IS json_extract(v.value,\'$[4]\') AND s.observed_at IS json_extract(v.value,\'$[5]\')))=?'), [id, image.sources.length, list(image.sources.map(row => [row.record_id, row.source, row.value, row.source_version, row.provenance_json, row.observed_at])), image.sources.length]]);
  statements.push([assertSql("(SELECT COUNT(*) FROM person_record_alias WHERE kind='name' AND record_id IN " + MEMBER + ")=? AND (SELECT COUNT(*) FROM json_each(?) v WHERE EXISTS (SELECT 1 FROM person_record_alias a WHERE a.record_id=json_extract(v.value,'$[0]') AND a.kind='name' AND a.value=json_extract(v.value,'$[1]') AND a.source=json_extract(v.value,'$[2]') AND a.type IS json_extract(v.value,'$[3]')))=?"), [id, image.aliases.length, list(image.aliases.map(row => [row.record_id, row.value, row.source, row.type])), image.aliases.length]]);
  return statements;
}

// PURE. The unit statements of one Person image, with the input fence in front. A Person without a member holds no unit (a retired id resolves through `person_redirect`): its rows are removed.
export function planPersonSearchUnit(image, assertSql) {
  const fence = planPersonSearchInputFence(image, assertSql);
  if (!image.members.length) return {rows: null, statements: [...fence, ['DELETE FROM person_search_term WHERE person_id = ?', [image.personId]], ['DELETE FROM person_search_sort WHERE person_id = ?', [image.personId]]]};
  const rows = buildPersonSearchRows(personSearchInputsOf(image));
  return {rows, statements: [...fence, ...planPersonSearchReplace(rows).map(item => [item.sql, item.params])]};
}

// Read only. The maintenance of one writer batch: `apply(world)` is the writer's delta over the stored image of `personIds` (members, dimension, source and alias rows) and returns nothing. Returns
// null when the index is absent (the writer is byte for byte what it was), else {statements, units, persons}: the statements for the writer's fenced batch, and the number of rewritten units.
// `fenceUnchanged` (default true): a loaded Person whose modelled image did not change is still PROVEN unchanged inside the batch (the input fence alone, no unit rewrite), so a delta the model missed rolls the batch
// back instead of leaving a stale unit.
export async function planPersonSearchMaintenance(db, {assertSql, personIds, apply, admits = [], present = null, fenceUnchanged = true}) {
  if (typeof assertSql !== 'function') throw new TypeError('person_search_index_assert_sql');
  if (typeof apply !== 'function') throw new TypeError('person_search_index_apply');
  if (!(present ?? await personSearchIndexPresent(db))) return null;
  const world = await readPersonSearchWorld(db, personIds, admits);
  apply(world);
  const persons = world.changed();
  const statements = [];
  for (const id of persons) statements.push(...planPersonSearchUnit(world.imageOf(id), assertSql).statements);
  if (fenceUnchanged) for (const id of sortedUnique([...world.loaded])) if (!persons.includes(id)) statements.push(...planPersonSearchInputFence(world.imageOf(id), assertSql));
  // ADR 0334: the name row of EVERY loaded Person, changed for search or not, after the last input write and under the same input fence. Nothing while the table is absent.
  if (await personNameTablePresent(db)) {
    const named = sortedUnique([...world.before.keys(), ...world.persons]).filter(id => world.membersOf(id).length);
    if (!fenceUnchanged) for (const id of named) if (!persons.includes(id)) statements.push(...planPersonSearchInputFence(world.imageOf(id), assertSql));
    if (named.length) statements.push(planPersonNameWrite(named.map(id => world.imageOf(id))));
  }
  return {statements, units: persons.length, persons};
}

export {PERSON_SEARCH_MAX_NAMES};
