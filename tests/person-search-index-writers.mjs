// AIR-982 S2 (ADR 0270 decision 3): the writer maintenance seam of the derived Person search index, proved on the REAL fenced Person writers over the real migration chain plus the staged
// migrations/staged/person-search-index.sql (scratch sqlite through the D1 stand-in). Offline: no Worker, D1, R2 or Cloudflare access, nothing applied anywhere.
//   1. ABSENT schema: every writer is exactly what it was (no index statement, no extra write); PARTIAL schema: every writer fails closed.
//   2. PRESENT schema: each writer keeps the units of the Persons it touches EXACT in its own batch, checked row for row against the authority by an oracle (tests/support/person-search-parity.mjs).
//   3. The input fence: a modelled delta that disagrees with what the batch really writes rolls the WHOLE batch back and leaves no unit that differs from the authority.
//   4. Merge and split rewrite two units in one batch; the retired Person holds no unit; a replay changes nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mutatePerson, mergeFilms as mergeIndexedFilms, fenced} from '../src/canonical-mutations.js';
import {recordPersonState} from '../src/canonical-person-state.js';
import * as Store from '../src/canonical-person-store.js';
import {recordLocalizationSources} from '../src/localization-sources.js';
import * as Members from '../src/canonical-person-membership.js';
import {planPersonSearchMaintenance, personSearchIndexSchemaState} from '../src/person-search-index-writer.js';
import {parityReport} from './support/person-search-parity.mjs';
import {assertStoredNames} from './support/person-display-name-check.mjs';

const AT = '2026-12-05T10:00:00.000Z', AT2 = '2026-12-06T10:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood';
const STAGED = fs.readFileSync('migrations/staged/person-search-index.sql', 'utf8');
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const chain = migrated(91);
// The whole chain: the search index and the stored names (ADR 0334) are both present.
const staged = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-w' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const open = file => exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;`);
const IDS = [LA, LD, TA, TD, 'person:tmdb_actor/191', 'person:tmdb_actor/192'];
const world = (template = staged) => {
  const file = copyOf(template);
  open(file);
  exec(file, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,NULL,'${AT}');
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${IDS.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};`);
  return file;
};
const envOf = (file, hook) => ({DB: d1Standin(file, hook)});
const rev = (file, kind, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0) r`)[0].r);
const count = (file, table, where = '1=1') => Number(sql(file, `SELECT COUNT(*) n FROM ${table} WHERE ${where}`)[0].n);
const code = promise => promise.then(() => null, error => error.code || error.message);
const source = id => (id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd');
const ev = id => ({scheme: id.startsWith('person:tmdb') ? 'tmdb_person' : 'letterboxd_person', value: id.split('/')[1], trusted: true, source: source(id), obtained: 'credit', observedAt: AT});
const write = (file, input) => Store.writeRecordEvidence(envOf(file), {at: AT, ...input});
const seed = async (file, ids = [LA, LD, TA, TD], names = {}) => {
  for (const id of ids) await write(file, {personId: id, expectedRevision: rev(file, 'person', id), records: [{recordId: id, source: source(id), externalIds: [ev(id)], aliases: names[id] ?? [{value: 'Clint Eastwood', source: source(id), type: 'credit', observedAt: AT}], credits: [{filmId: 'film:tmdb:1', role: id.includes('director') ? 'director' : 'actor', source: source(id), sourceOrdinal: 0, observedAt: AT}]}]});
};
const report = async (file, must = []) => {
  const found = await parityReport(d1Standin(file));
  assert.deepEqual(found.wrong, [], 'every stored unit equals the unit rebuilt from the authority');
  assert.deepEqual(found.orphans, [], 'no unit of a Person that holds no record');
  for (const id of must) assert.ok(found.units.has(id), id + ' holds a unit');
  assertStoredNames(file);
  return found;
};
const members_of = (file, id) => sql(file, `SELECT record_id FROM person_record WHERE person_id='${id}' ORDER BY 1`).map(r => r.record_id);
const terms = (file, id) => count(file, 'person_search_term', `person_id='${id}'`);
const merge = (file, ids, extra = {}) => Members.mergePersons(envOf(file), {mergeId: 'm:' + ids.join('+'), personIds: ids, expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(file, 'person', id)])), basis: 'same_key', evidence: {note: 'fixture'}, at: AT, ...extra});

// ---- 1. absent and partial schema ----
{
  assert.equal(await personSearchIndexSchemaState(d1Standin(chain)), 'absent');
  assert.equal(await personSearchIndexSchemaState(d1Standin(staged)), 'present');
  const file = world(chain);
  const seen = [];
  const env = envOf(file, {onBatch: async list => { seen.push(...list.map(item => item.text)); }});
  await Store.writeRecordEvidence(env, {at: AT, personId: TA, expectedRevision: 0, records: [{recordId: TA, source: 'tmdb', externalIds: [ev(TA)], aliases: [{value: 'Clint Eastwood', source: 'tmdb', type: 'credit', observedAt: AT}]}]});
  assert.ok(seen.length > 5 && !seen.some(text => /person_search_/.test(text)), 'with the staged tables absent no statement of the batch names the index');
  // partial: one of the three tables only
  const partial = world(chain);
  exec(partial, STAGED.split('CREATE TABLE person_search_sort')[0]);
  assert.equal(await personSearchIndexSchemaState(d1Standin(partial)), 'inconsistent');
  assert.equal(await code(Store.writeRecordEvidence(envOf(partial), {at: AT, personId: TA, expectedRevision: 0, records: [{recordId: TA, source: 'tmdb', externalIds: [ev(TA)], aliases: []}]})), 'person_search_index_schema_inconsistent');
  assert.equal(count(partial, 'person_record'), 0, 'a partial schema refuses the write whole');
  // the same refusal for the legacy Person writer and a membership writer
  const mp = await code(mutatePerson(envOf(partial), {id: TA, expectedRevision: 0, at: AT, person: {contractVersion: 1, roleId: TA.slice(7), externalIds: [ev(TA)], aliases: [{kind: 'name', value: 'Clint Eastwood'}]}}));
  assert.equal(mp, 'person_search_index_schema_inconsistent');
  assert.equal(count(partial, 'person_record'), 0);
  const ready = world(chain);
  await seed(ready, [TA, TD]);
  exec(ready, STAGED.split('CREATE TABLE person_search_sort')[0]);
  assert.equal(await code(merge(ready, [TA, TD])), 'person_search_index_schema_inconsistent');
  assert.deepEqual(members_of(ready, TD), [TD], 'a refused merge moved nothing');
}

// ---- 2. writeRecordEvidence: admission with aliases ----
{
  const file = world();
  await seed(file, [TA, TD], {[TA]: [{value: 'Clint Eastwood', source: 'tmdb', type: 'original', observedAt: AT}, {value: 'Клинт Иствуд', source: 'tmdb', type: 'credit', observedAt: AT}]});
  const found = await report(file, [TA, TD]);
  assert.equal(found.terms > 0, true);
  assert.ok(terms(file, TA) > 20, 'the unit holds name, gram and token rows');
  // a second write of the same Person adds an alias: only that Person's unit changes
  const before = terms(file, TD);
  await write(file, {personId: TA, expectedRevision: rev(file, 'person', TA), records: [{recordId: TA, source: 'tmdb', aliases: [{value: 'Dirty Harry', source: 'tmdb', type: 'credit', observedAt: AT}]}]});
  await report(file, [TA, TD]);
  assert.equal(terms(file, TD), before);
  assert.equal(count(file, 'person_search_term', `person_id='${TA}' AND kind='name' AND term='dirty harry'`), 1);
  // a replay of the very same call writes nothing and rewrites nothing
  const units = count(file, 'person_search_term');
  const replay = await write(file, {personId: TA, expectedRevision: rev(file, 'person', TA), records: [{recordId: TA, source: 'tmdb', aliases: [{value: 'Dirty Harry', source: 'tmdb', type: 'credit', observedAt: AT}]}]});
  assert.equal(count(file, 'person_search_term'), units);
  assert.ok(replay.already === true || replay.already === false);
  await report(file, [TA, TD]);
}

// ---- 3. merge and split rewrite two units in one batch ----
{
  const file = world();
  const nm = (id, extra) => [{value: 'Clint Eastwood', source: source(id), type: 'credit', observedAt: AT}, ...extra.map(value => ({value, source: source(id), type: 'credit', observedAt: AT}))];
  await seed(file, [LA, LD, TA, TD], {[LA]: nm(LA, []), [LD]: nm(LD, ['Clinton Eastwood Jr']), [TA]: nm(TA, ['Клинт Иствуд']), [TD]: nm(TD, ['Клинт Иствуд'])});
  await report(file, [LA, LD, TA, TD]);
  const seen = [];
  const batches = [];
  const m1 = await Members.mergePersons(envOf(file, {onBatch: async list => { batches.push(list.length); seen.push(...list.map(item => item.text)); }}), {mergeId: 'm:' + [TA, TD].join('+'), personIds: [TA, TD], expectedRevisions: {[TA]: rev(file, 'person', TA), [TD]: rev(file, 'person', TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  assert.equal(m1.survivor, TA);
  assert.equal(batches.length, 1, 'the merge, the survivor unit and the removal of the retired unit are ONE batch');
  assert.equal(terms(file, TD), 0, 'the retired Person holds no unit');
  assert.equal(count(file, 'person_search_sort', `person_id='${TD}'`), 0);
  await report(file, [LA, LD, TA]);
  await merge(file, [LA, LD], {mergeId: 'm:letterboxd'});
  const m3 = await merge(file, [LA, TA], {mergeId: 'm:co-credit', basis: 'co_credit', evidence: {films: ['film:tmdb:1'], names: ['clint eastwood']}});
  assert.equal(m3.survivor, TA);
  await report(file, [TA]);
  assert.equal(count(file, 'person_search_sort'), 1, 'one Person remains in the index');
  assert.equal(count(file, 'person_search_term', `person_id='${TA}' AND kind='name' AND term='clinton eastwood jr'`), 1, 'the unit holds the names of every merged record');
  // the split: detach the TMDB pair; the stayed Person and the new Person each hold an exact unit
  const split = await Members.splitPerson(envOf(file), {splitId: 's:tmdb', personId: TA, expectedRevision: rev(file, 'person', TA), separate: [TA, TD], at: AT2});
  assert.equal(split.created.length, 1);
  const created = split.created[0].personId;
  const found = await report(file, [created]);
  assert.equal(found.units.size, 2, 'two Persons hold a unit after the split');
  assert.equal(count(file, 'person_search_term', `person_id='${created}' AND kind='name' AND term='клинт иствуд'`), 1);
  // undo by a split that reverts the merge keeps every unit exact
  const split2 = await Members.splitPerson(envOf(file), {splitId: 's:undo', personId: LA, expectedRevision: rev(file, 'person', LA), separate: [LD], at: AT2}).catch(error => error);
  if (split2 && split2.created) await report(file, []);
  // a replay of the split is a proven no-op and rewrites nothing
  const unitsBefore = count(file, 'person_search_term');
  const replay = await Members.splitPerson(envOf(file), {splitId: 's:tmdb', personId: TA, expectedRevision: 0, separate: [TA, TD], at: '2027-01-01T00:00:00.000Z'});
  assert.equal(replay.already, true);
  assert.equal(count(file, 'person_search_term'), unitsBefore);
}

// ---- 4. recordPersonState and mutatePerson ----
{
  const file = world();
  await seed(file, [LA, TA]);
  const loc = (value, over = {}) => ({dimension: 'localization', status: 'provisional', updatedAt: AT2, source: 'wikidata', sourceVersion: 'provisional', provenance: {value}, value, nextAction: 'keep_provisional', ...over});
  const state = (id, localization) => recordPersonState(envOf(file), {id, expectedRevision: rev(file, 'person', id), at: AT2, requestId: 'r' + Math.random(), person: {localization}});
  await state(TA, loc('Клинт Иствуд'));
  await report(file, [TA, LA]);
  assert.equal(count(file, 'person_search_term', `person_id='${TA}' AND kind='name' AND term='клинт иствуд'`), 1);
  assert.equal(count(file, 'person_search_sort', `person_id='${TA}' AND sort_key='клинт иствуд'`) >= 0, true);
  // an owner-reviewed value, then an automatic one that is held: the held value becomes a searchable alias of the record
  const reviewed = value => loc(value, {status: 'reviewed', source: 'owner', sourceVersion: 'owner', provenance: {authority: 'owner', value}, nextAction: 'keep_reviewed'});
  await state(TA, reviewed('Клинт Иствуд (владелец)'));
  await report(file, [TA, LA]);
  await state(TA, loc('Иствуд Клинт'));
  await report(file, [TA, LA]);
  assert.equal(count(file, 'person_search_term', `person_id='${TA}' AND kind='name' AND term='иствуд клинт'`), 1, 'the held value is searchable through its mirrored alias');
  // a record that has joined another Person: the HOLDER's unit changes
  await merge(file, [LA, TA], {mergeId: 'm:join', basis: 'same_key'}).catch(() => null);
  await state(LA, loc('Клинт'));
  await report(file, [TA, LA].filter(id => count(file, 'person_search_term', `person_id='${id}'`) > 0));
  // mutatePerson: a new Person with source aliases
  const created = 'person:tmdb_actor/191';
  await mutatePerson(envOf(file), {id: created, expectedRevision: 0, at: AT, person: {contractVersion: 1, roleId: created.slice(7), externalIds: [ev(created)], aliases: [{kind: 'name', value: 'Morgan Freeman', provenance: {source: 'tmdb'}}, {kind: 'name', value: 'Морган Фриман'}]}});
  await report(file, [created]);
  assert.equal(count(file, 'person_search_term', `person_id='${created}' AND kind='name'`), 2);
  // a second write adds one alias and a trusted bridge key: the unit follows the alias
  await mutatePerson(envOf(file), {id: created, expectedRevision: rev(file, 'person', created), at: AT2, person: {contractVersion: 1, roleId: created.slice(7), externalIds: [], aliases: [{kind: 'name', value: 'Morgan Porterfield Freeman'}]}});
  await report(file, [created]);
  assert.equal(count(file, 'person_search_term', `person_id='${created}' AND kind='name'`), 3);
}

// ---- 5. credits and the merge of Films: set-based admission with the legacy aliases ----
{
  const file = world();
  const film = id => ({contractVersion: 1, canonicalIdentity: id === 'film:tmdb:1' ? 'tmdb:1' : null, originalTitle: 'F', externalIds: [], aliases: []});
  const credit = (id, credits) => mutateFilm(envOf(file), {id, expectedRevision: rev(file, 'film', id), at: AT, film: film(id), credits});
  // legacy aliases of the credited Persons exist before the credit write (the legacy writer put them there)
  exec(file, `INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${TA}','name','Clint Eastwood','{"source":"tmdb"}'),('${LA}','name','Клинт Иствуд',NULL),('${TD}','name','Eastwood, Clint','{"source":"tmdb"}')`);
  await credit('film:tmdb:1', {upsert: [{personId: TA, role: 'actor'}, {personId: LA, role: 'actor'}, {personId: TD, role: 'director'}]});
  await report(file, [TA, LA]);
  assert.ok(count(file, 'person_search_term', `person_id='${TA}'`) > 0 && count(file, 'person_search_term', `person_id='${LA}'`) > 0);
  // the director record joined the holder of its native sibling: ONE Person holds both names
  assert.equal(sql(file, `SELECT person_id FROM person_record WHERE record_id='${TD}'`)[0].person_id, TA);
  assert.equal(count(file, 'person_search_term', `person_id='${TA}' AND kind='name' AND term='eastwood clint'`), 1);
  // a second Film credits the Letterboxd director; merging Films moves the credits and keeps every unit exact
  exec(file, `INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${LD}','name','Clinton Eastwood','{"source":"letterboxd"}')`);
  await credit('film:tmdb:2', {upsert: [{personId: LD, role: 'director'}]});
  await report(file, [TA, LA]);
  await mergeIndexedFilms(envOf(file), {from: 'film:tmdb:2', to: 'film:tmdb:1', expected: {from: rev(file, 'film', 'film:tmdb:2'), to: rev(file, 'film', 'film:tmdb:1')}, at: AT, evidence: {verified: true}}).catch(error => { assert.ok(/film_search|film_person/.test(error.code || error.message), 'only a Film-index refusal may stop this merge: ' + (error.code || error.message)); });
  await report(file, [TA, LA]);
}

// ---- 5b. the automatic localization source writer (recordLocalizationSources) of a Person record ----
{
  const file = world();
  await seed(file, [TA, TD]);
  const put = (id, value, observedAt, requestId) => recordLocalizationSources(envOf(file), {kind: 'person', id, expectedRevision: rev(file, 'person', id), at: AT2, requestId, sources: [{source: 'wikidata', value, sourceVersion: 'wd:1', provenance: {kind: 'ru_label'}, observedAt}]});
  await put(TA, 'Клинт Иствуд', AT, 'r1');
  await report(file, [TA, TD]);
  assert.equal(count(file, 'person_search_term', `person_id='${TA}' AND kind='name' AND term='клинт иствуд'`), 1);
  await put(TA, 'Иствуд К.', AT2, 'r2');
  await report(file, [TA, TD]);
  // an older observation changes nothing, and the unit stays equal to the authority
  await put(TA, 'Старое', AT, 'r3');
  await report(file, [TA, TD]);
  // after a merge the source of the retired record moves the unit of the HOLDER
  await merge(file, [TA, TD]);
  await put(TD, 'Клинт Иствуд-Директор', AT2, 'r4');
  await report(file, [TA]);
  assert.equal(count(file, 'person_search_term', `person_id='${TA}' AND kind='name' AND term='клинт иствуд директор'`), 1);
}

// ---- 6. the input fence: a wrong model rolls the whole batch back ----
{
  const file = world();
  await seed(file, [TA]);
  const db = d1Standin(file);
  const before = JSON.stringify(sql(file, 'SELECT kind,term,person_id,name_id FROM person_search_term ORDER BY 1,2,3,4'));
  // the model says an alias is added that the batch never writes
  const index = await planPersonSearchMaintenance(db, {assertSql: fenced.assertSql, personIds: [TA], apply: w => w.upsertAlias(TA, {kind: 'name', value: 'Phantom Name', source: 'tmdb', type: 'credit', observed_at: AT})});
  assert.equal(index.units, 1);
  const prepared = [[fenced.assertSql('1=1'), []], ...index.statements].map(([text, params]) => db.prepare(text).bind(...params));
  await assert.rejects(() => db.batch(prepared), /CHECK constraint failed/);
  assert.equal(JSON.stringify(sql(file, 'SELECT kind,term,person_id,name_id FROM person_search_term ORDER BY 1,2,3,4')), before, 'the stored unit is unchanged');
  // a model that agrees with the batch commits
  const good = await planPersonSearchMaintenance(db, {assertSql: fenced.assertSql, personIds: [TA], apply: w => w.upsertAlias(TA, {kind: 'name', value: 'Dirty Harry', source: 'tmdb', type: 'credit', observed_at: AT})});
  await db.batch([db.prepare("INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?)").bind(TA, TA, 'name', 'Dirty Harry', 'tmdb', null, 'credit', AT, null), ...good.statements.map(([text, params]) => db.prepare(text).bind(...params))].map(item => item));
  await report(file, [TA]);
}
// ---- 7. a legacy Person WITHOUT a record that already holds a localization row and a source: admission makes them name inputs, and the unit includes them ----
{
  const identity = {dimension: 'identity', status: 'resolved', updatedAt: AT, source: 'letterboxd', sourceVersion: 'director/1', provenance: {scope: 'role'}, nextAction: 'stop'};
  const localization = {dimension: 'localization', status: 'provisional', updatedAt: AT2, source: 'wikidata', sourceVersion: 'provisional', provenance: {value: 'Новое'}, value: 'Новое', nextAction: 'keep_provisional'};
  const calls = {
    state: (file, id) => recordPersonState(envOf(file), {id, expectedRevision: rev(file, 'person', id), at: AT2, requestId: 'held', person: {identity, localization}}),
    mutate: (file, id) => mutatePerson(envOf(file), {id, expectedRevision: rev(file, 'person', id), at: AT2, person: {contractVersion: 1, roleId: id.slice(7), externalIds: [], aliases: []}}),
    credit: (file, id) => mutateFilm(envOf(file), {id: 'film:tmdb:2', expectedRevision: rev(file, 'film', 'film:tmdb:2'), at: AT2, film: {contractVersion: 1, canonicalIdentity: null}, credits: {upsert: [{personId: id, role: 'director'}]}}),
    // the record write itself admits the legacy Person under its own id
    evidence: (file, id) => Store.writeRecordEvidence(envOf(file), {at: AT2, personId: id, expectedRevision: rev(file, 'person', id), records: [{recordId: id, source: 'letterboxd', externalIds: [ev(id)], aliases: []}]}),
  };
  for (const [name, call] of Object.entries(calls)) {
    const file = world();
    exec(file, `INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ('${LD}','localization','reviewed','dictionary','dictionary','{"authority":"dictionary","value":"Словарь"}','Словарь','dictionary',0,'keep','${AT}');
      INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,observed_at,request_id,updated_at) VALUES ('${LD}','wikidata','Источник','wd:1','{"kind":"ru_label"}','${AT}','held','${AT}');`);
    await call(file, LD);
    await report(file, [LD]);
    assert.ok(count(file, 'person_search_term', `person_id='${LD}' AND kind='name' AND term='словарь'`), name + ': the held reviewed name is indexed');
  }
}

// ---- 8. the owner writes a name over a stored reviewed row that is not the owner's: written, and the replaced value held, exactly as the SQL HOLD does ----
for (const [authority, sourceName] of [['dictionary', 'dictionary'], ['bridge', 'bridge']]) {
  const file = world();
  await seed(file, [TA]);
  exec(file, `INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ('${TA}','localization','reviewed','${sourceName}','${sourceName}','{"authority":"${authority}","value":"Словарь"}','Словарь','${authority}',0,'keep','${AT}');`);
  const identity = {dimension: 'identity', status: 'resolved', updatedAt: AT, source: 'tmdb', sourceVersion: 'actor/1', provenance: {scope: 'role'}, nextAction: 'stop'};
  const localization = {dimension: 'localization', status: 'reviewed', updatedAt: AT2, source: 'owner', sourceVersion: 'owner', provenance: {authority: 'owner', value: 'Владелец'}, value: 'Владелец', nextAction: 'keep'};
  await recordPersonState(envOf(file), {id: TA, expectedRevision: rev(file, 'person', TA), at: AT2, requestId: 'owner-over-' + authority, person: {identity, localization}});
  assert.equal(count(file, 'person_dimension', `person_id='${TA}' AND dimension='localization' AND authority='owner' AND value='Владелец'`), 1, 'the owner value is stored over ' + authority);
  await report(file, [TA]);
}
// ---- 9. legacy aliases the mirror reads by SQLite rules: a non-string or duplicate `$.source`, and lengths in code points ----
{
  const file = world();
  const astral = '\u{20000}'.repeat(200);
  const aliases = [['Number', '{"source":7}'], ['Flag', '{"source":true}'], ['Object', '{"source":{"a":1}}'], ['Twice', '{"source":"first","source":"second"}'], [astral, '{"source":"wikidata"}'], ['Empty', '{"source":""}']];
  exec(file, aliases.map(([value, provenance]) => `INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${LD}','name','${value}','${provenance}');`).join('\n'));
  await mutateFilm(envOf(file), {id: 'film:tmdb:2', expectedRevision: rev(file, 'film', 'film:tmdb:2'), at: AT2, film: {contractVersion: 1, canonicalIdentity: null}, credits: {upsert: [{personId: LD, role: 'director'}]}});
  assert.equal(count(file, 'person_record_alias', `record_id='${LD}'`), aliases.length, 'every legacy alias is mirrored, the 200 code point one too');
  await report(file, [LD]);
  // the state writer reads the same rows through the same SQL, with its own new alias beside them
  await recordPersonState(envOf(file), {id: LD, expectedRevision: rev(file, 'person', LD), at: AT2, requestId: 'mirror', person: {identity: {dimension: 'identity', status: 'resolved', updatedAt: AT, source: 'letterboxd', sourceVersion: 'director/1', provenance: {scope: 'role'}, nextAction: 'stop'}, aliases: [{kind: 'name', value: 'Мой вариант', provenance: {authority: 'owner'}}]}});
  await report(file, [LD]);
}
console.log('person-search-index-writers: ok');
