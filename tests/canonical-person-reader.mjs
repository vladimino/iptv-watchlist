// AIR-758 (ADR 0236 card S7, ADR 0242): the dormant Canonical Person read model and the complete reverse filmography.
// Offline scratch sqlite only: nothing here calls Cloudflare, TMDB, a model or production, and the reader must not either (fetch is replaced by a throw).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import * as Reader from '../src/canonical-person-reader.js';
import * as Model from '../src/domain/canonical-person-read-model.js';

globalThis.fetch = () => { throw new Error('network is forbidden for the Person reader'); };
const AT = '2026-12-05T10:00:00.000Z';
const OBS = '2026-12-05T10:00:00.000Z';
const plain = value => JSON.parse(JSON.stringify(value));
const code = promise => promise.then(() => null, error => error.code || error.message);
const LA = 'person:actor/clint-eastwood', LD = 'person:director/clint-eastwood', TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190';

// ---- 1. the pure model ----
{
  const f = (recordId, status, source, authority, value, origin = 'dimension', observedAt = AT) => ({recordId, status, source, authority, value, origin, observedAt});
  const owner = f('r1', 'reviewed', 'owner', 'owner', 'Владелец');
  const wiki = f('r2', null, 'wikidata', null, 'Википедия', 'source');
  const tmdbTr = f('r3', null, 'tmdb_translation', null, 'ТМДБ', 'source');
  const ai = f('r4', 'provisional', 'ai', null, 'Модель');
  const dict = f('r5', 'reviewed', 'dictionary', 'dictionary', 'Словарь');
  const all = [dict, ai, tmdbTr, wiki, owner];
  assert.equal(Model.preferredName(all).value, 'Владелец', 'owner first');
  assert.equal(Model.preferredName(all.filter(item => item !== owner)).value, 'Википедия', 'then the credible external in the ADR source order');
  assert.equal(Model.preferredName([dict, ai, tmdbTr]).value, 'ТМДБ');
  assert.equal(Model.preferredName([dict, ai]).value, 'Модель', 'a validated provisional AI value outranks the historical bridge');
  assert.equal(Model.preferredName([dict, ai]).status, 'provisional');
  assert.equal(Model.preferredName([dict]).status, 'historical', 'a historical bridge value is a temporary display value');
  const missing = Model.preferredName([], 'Hong Gil-dong');
  assert.deepEqual(plain(missing), {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, original: 'Hong Gil-dong', conflicts: []});
  assert.equal(Model.preferredName([{...ai, value: '  '}, f('r', 'rejected', 'x', null, 'Нет')]).status, 'missing', 'an empty or unaccepted value is no name');
  // order independence
  for (let i = 0; i < 6; i++) { const shuffled = [...all].sort(() => Math.random() - 0.5); assert.deepEqual(plain(Model.preferredName(shuffled)), plain(Model.preferredName(all))); }
  // two values of the same tier are never dropped
  const two = Model.preferredName([f('a', 'reviewed', 'owner', 'owner', 'Один'), f('b', 'reviewed', 'owner', 'owner', 'Два')]);
  assert.deepEqual(plain(two.conflicts).map(item => item.value), [two.value === 'Один' ? 'Два' : 'Один']);
  // aliases: one entry per folded value, the preferred one flagged, an accepted value listed beside the original
  const aliases = Model.projectAliases({aliases: [{value: 'Clint Eastwood', kind: 'name', recordId: 'r1', type: 'credit'}, {value: 'clint  eastwood', kind: 'name', recordId: 'r2', type: 'credit'}], facts: [owner], preferred: Model.preferredName([owner])});
  assert.equal(aliases.length, 2);
  assert.equal(aliases.find(item => item.value === 'Владелец').preferred, true);
  assert.equal(Model.originalName([{kind: 'name', value: 'B', type: 'credit', recordId: 'r2'}, {kind: 'name', value: 'A', type: 'original', recordId: 'r9'}]), 'A');
  // cursor
  const token = Model.encodeCursor({personId: TA, role: null, after: 'film:x/ю'});
  assert.deepEqual(plain(Model.decodeCursor(token)), {personId: TA, role: null, after: 'film:x/ю'});
  for (const bad of [undefined, '', 'x!', 'e30', Model.encodeCursor({personId: TA, role: 'writer', after: 'f'}), token + '.', 'a'.repeat(1300)]) assert.equal(Model.decodeCursor(bad), null);
  assert.equal(Model.pageLimit(undefined), 50); assert.equal(Model.pageLimit(0), null); assert.equal(Model.pageLimit(101), null); assert.equal(Model.pageLimit(1.5), null); assert.equal(Model.pageLimit(100), 100);
  const merged = Model.mergeRoleLists({director: ['f2', 'f5'], actor: ['f1', 'f2', 'f3']}, 3);
  assert.deepEqual(plain(merged), {page: [{filmId: 'f1', roles: ['actor']}, {filmId: 'f2', roles: ['director', 'actor']}, {filmId: 'f3', roles: ['actor']}], hasMore: true});
}

// ---- 2. the reader on the real schema ----
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-r' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const IDS = [LA, LD, TA, TD, 'person:tmdb_actor/191', 'person:tmdb_actor/192', 'person:role/hong'];
const world = () => {
  const file = copyOf(chain);
  exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,NULL,'${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${IDS.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  `);
  return file;
};
const trace = {statements: []};
const envOf = (file, options = {}) => ({DB: d1Standin(file, {onQuery: text => { trace.statements.push(text); }, ...options})});
const writeEnv = file => ({DB: d1Standin(file)});
const rev = (file, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const source = id => (id.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd');
const keyOf = id => (id.startsWith('person:tmdb') ? ['tmdb_person', id.split('/')[1]] : ['letterboxd_person', id.split('/')[1]]);
const seed = async (file, ids = [LA, LD, TA, TD], name = 'Clint Eastwood') => {
  for (const id of ids) {
    const [scheme, value] = keyOf(id);
    await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: id, expectedRevision: 0, records: [{recordId: id, source: source(id), externalIds: [{scheme, value, trusted: true, source: source(id), obtained: 'credit', observedAt: AT}], aliases: [{value: name, source: source(id), type: 'credit', observedAt: AT}], credits: []}]});
  }
};
const films = (file, count, prefix = 'film:r/') => exec(file, 'INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ' + Array.from({length: count}, (_, i) => `('${prefix}${String(i).padStart(4, '0')}',1,NULL,'${AT}')`).join(',') + ';');
const credit = (person, record, film, role, ordinal = 0, character = null) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${film}','${record}','${person}','${role}','tmdb',${ordinal},${character ? `'${character}'` : 'NULL'},NULL,'${AT}');`;
const walk = async (env, input) => {
  const seen = []; let cursor = null; let pages = 0;
  do { const page = await Reader.readPersonFilmography(env, {...input, cursor}); seen.push(...page.films); cursor = page.nextCursor; pages++; assert.ok(pages < 1000); } while (cursor);
  return {seen, pages};
};

// 2.1 refusals: no schema, a held marker, bad input
{
  const empty = path.join(path.dirname(chain), 'person-reader-empty.sqlite'); fs.writeFileSync(empty, '');
  assert.equal(await code(Reader.readCanonicalPerson(envOf(empty), TA)), 'canonical_person_schema', 'before O1 the reader refuses, it never guesses');
  const file = world();
  assert.equal(await code(Reader.readCanonicalPerson(envOf(file), 'Clint Eastwood')), 'person_read_invalid', 'a name is not a selector');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA, role: 'writer'})), 'person_read_invalid');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA, limit: 0})), 'person_read_invalid');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA, limit: 101})), 'person_read_invalid');
  assert.equal(await code(Reader.resolvePersonByKey(envOf(file), {scheme: 'name', value: 'x'})), 'person_read_invalid');
  assert.deepEqual(plain(await Reader.readCanonicalPerson(envOf(file), TA)), {found: false, requestedId: TA, id: TA, redirected: false, authority: {mode: 'legacy', generation: 0}}, 'an unknown Person is reported, not invented');
  exec(file, "UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;");
  assert.equal(await code(Reader.readCanonicalPerson(envOf(file), TA)), 'film_person_held', 'a held marker is the fail-closed gate');
  assert.equal(await code(Reader.readPersonFilmography(envOf(file), {personId: TA})), 'film_person_held');
}

// 2.2 the Person: names by the one hierarchy, aliases, ids, roles, no portrait, merge and redirect
{
  const file = world();
  await seed(file);
  films(file, 3);
  exec(file, [credit(TA, TA, 'film:r/0000', 'actor'), credit(TD, TD, 'film:r/0000', 'director'), credit(LA, LA, 'film:r/0001', 'actor')].join('\n'));
  const env = envOf(file);
  // no name at all: the original is identity and search evidence, the status is missing, the portrait is absent
  const bare = await Reader.readCanonicalPerson(env, TA);
  assert.equal(bare.found, true);
  assert.deepEqual(plain(bare.name), {value: null, status: 'missing', tier: 'missing', source: null, authority: null, recordId: null, original: 'Clint Eastwood', conflicts: []});
  assert.equal(bare.portrait, null, 'a portrait is absent before card S6, never fabricated');
  assert.deepEqual(plain(bare.roles), ['actor']);
  assert.deepEqual(plain(bare.aliases).map(item => [item.value, item.preferred]), [['Clint Eastwood', false]]);
  assert.deepEqual(plain(bare.externalIds), [{scheme: 'tmdb_person', value: '190', trusted: true, conflicting: false, native: true, records: [{recordId: TA, source: 'tmdb', obtained: 'credit', observedAt: AT}]}]);
  assert.deepEqual(plain(bare.partial), {records: false, externalIds: false, aliases: false, formerIds: false, names: false});
  // the hierarchy over stored facts of the member records
  exec(file, `
  INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES ('${TA}','localization','provisional','ai','Клинт Иствуд (ИИ)',NULL,'${AT}'),('${LA}','localization','reviewed','dictionary','Клинт Иствуд (словарь)','dictionary','${AT}');`);
  assert.equal((await Reader.readCanonicalPerson(env, TA)).name.status, 'provisional');
  assert.equal((await Reader.readCanonicalPerson(env, LA)).name.status, 'historical');
  exec(file, `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${TA}','wikidata','Клинт Иствуд','v1','{}','req-1','${OBS}','${AT}');`);
  const external = await Reader.readCanonicalPerson(env, TA);
  assert.deepEqual([external.name.value, external.name.status, external.name.source], ['Клинт Иствуд', 'external', 'wikidata']);
  assert.ok(external.aliases.some(item => item.value === 'Клинт Иствуд (ИИ)' && !item.preferred), 'a lower-tier value stays an alias');
  exec(file, `UPDATE person_dimension SET status='reviewed',authority='owner',source='owner',value='Клинт Иствуд!' WHERE person_id='${TA}';`);
  assert.deepEqual([(await Reader.readCanonicalPerson(env, TA)).name.value, (await Reader.readCanonicalPerson(env, TA)).name.status], ['Клинт Иствуд!', 'owner'], 'the owner name is never outranked');
  // a merge: the retired id still resolves, the survivor carries both roles and every record
  const merge = Members.mergePersons(writeEnv(file), {mergeId: 'm1', personIds: [TA, TD], expectedRevisions: {[TA]: rev(file, TA), [TD]: rev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  const merged = await merge;
  const survivor = merged.survivor;
  const viaRetired = await Reader.readCanonicalPerson(env, survivor === TA ? TD : TA);
  assert.equal(viaRetired.found, true);
  assert.equal(viaRetired.redirected, true);
  assert.equal(viaRetired.id, survivor);
  assert.deepEqual(plain(viaRetired.roles), ['director', 'actor']);
  assert.deepEqual(plain(viaRetired.records).map(item => item.recordId), [TA, TD].sort());
  assert.deepEqual(plain(viaRetired.formerIds), [survivor === TA ? TD : TA]);
  assert.equal(viaRetired.externalIds.length, 1, 'actor and director records of one TMDB id are one key');
  assert.equal(viaRetired.externalIds[0].records.length, 2);
}

// 2.3 the complete reverse filmography: ensemble beyond ten, retained and unseen Films, distinct Films with all roles, stable cursor
{
  const file = world();
  await seed(file, [TA, TD]);
  await Members.mergePersons(writeEnv(file), {mergeId: 'm', personIds: [TA, TD], expectedRevisions: {[TA]: rev(file, TA), [TD]: rev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  const person = TA;
  films(file, 260);
  const lines = [];
  for (let i = 0; i < 260; i++) {
    const film = 'film:r/' + String(i).padStart(4, '0');
    lines.push(credit(person, TA, film, 'actor', 15, 'Role A'));              // an ensemble position beyond ten
    if (i % 4 === 0) lines.push(credit(person, TA, film, 'actor', 16, 'Role B')); // two characters in one Film: one Film, not two
    if (i % 10 === 0) lines.push(credit(person, TD, film, 'director', 0));        // both roles in one Film
  }
  exec(file, lines.join('\n'));
  // none of these Films is on the Watchlist, in the EPG, a favourite or in any top ten: the catalog is the boundary, nothing else
  assert.equal(sql(file, 'SELECT COUNT(*) n FROM watchlist_film')[0].n, 0);
  const env = envOf(file);
  const all = await walk(env, {personId: person, limit: 100});
  assert.equal(all.pages, 3, '260 Films at 100 a page');
  assert.equal(all.seen.length, 260, 'a very large filmography is served in pages, never refused');
  assert.deepEqual(plain(all.seen).map(item => item.filmId), [...plain(all.seen).map(item => item.filmId)].sort(), 'film-id order');
  assert.equal(new Set(all.seen.map(item => item.filmId)).size, 260, 'distinct Films');
  assert.deepEqual(plain(all.seen[0].roles), ['director', 'actor']);
  assert.deepEqual(plain(all.seen[1].roles), ['actor']);
  assert.equal(all.seen.filter(item => item.roles.length === 2).length, 26, 'every role is carried by its Film');
  // the role filter
  assert.equal((await walk(env, {personId: person, role: 'director', limit: 7})).seen.length, 26);
  assert.deepEqual(plain((await walk(env, {personId: person, role: 'director', limit: 7})).seen[0].roles), ['director']);
  // the retired id gives the same Person, a first page reports partial completeness and a cursor
  const first = await Reader.readPersonFilmography(env, {personId: TD, limit: 25});
  assert.equal(first.id, TA); assert.equal(first.redirected, true); assert.equal(first.complete, false); assert.equal(first.films.length, 25); assert.ok(first.nextCursor);
  const last = await Reader.readPersonFilmography(env, {personId: person, limit: 100, cursor: (await Reader.readPersonFilmography(env, {personId: person, limit: 100})).nextCursor});
  assert.equal(last.films.length, 100);
  const end = await walk(env, {personId: person, limit: 100});
  assert.equal(end.seen.at(-1).filmId, 'film:r/0259');
  // the cursor is stable while the data moves: a Film before it never appears late, one after it is found, nothing repeats
  const page1 = await Reader.readPersonFilmography(env, {personId: person, limit: 100});
  exec(file, "INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:a/before',1,NULL,'" + AT + "'),('film:z/after',1,NULL,'" + AT + "');\n" + credit(person, TA, 'film:a/before', 'actor', 0) + credit(person, TA, 'film:z/after', 'actor', 0));
  const page2 = await Reader.readPersonFilmography(env, {personId: person, limit: 100, cursor: page1.nextCursor});
  const rest = [...page2.films];
  let cursor = page2.nextCursor;
  while (cursor) { const next = await Reader.readPersonFilmography(env, {personId: person, limit: 100, cursor}); rest.push(...next.films); cursor = next.nextCursor; }
  const ids = rest.map(item => item.filmId);
  assert.ok(!ids.includes('film:a/before'), 'a Film sorted before the cursor is not served on a later page');
  assert.ok(ids.includes('film:z/after'));
  assert.equal(new Set([...page1.films.map(item => item.filmId), ...ids]).size, page1.films.length + ids.length, 'no Film repeats across pages');
  // a cursor belongs to its Person and its role filter
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: LA, cursor: page1.nextCursor})), 'person_cursor_invalid');
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: person, role: 'actor', cursor: page1.nextCursor})), 'person_cursor_invalid');
  assert.equal(await code(Reader.readPersonFilmography(env, {personId: person, cursor: 'not-a-cursor!'})), 'person_cursor_invalid');
  // a retired Film id carries its redirect, the credit is never rewritten
  exec(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:r/0003','film:r/0004','" + AT + "');");
  const marked = (await Reader.readPersonFilmography(env, {personId: person, limit: 10})).films;
  assert.equal(marked.find(item => item.filmId === 'film:r/0003').redirectedTo, 'film:r/0004'); assert.equal(marked.find(item => item.filmId === 'film:r/0004').redirectedTo, undefined);
  // a Person with no credits is found with an empty, complete page
  const none = await Reader.readPersonFilmography(env, {personId: 'person:tmdb_actor/191'});
  assert.equal(none.found, false);
}

// 2.4 bounded work, no write, no network
{
  const file = world();
  await seed(file, [TA]);
  films(file, 1500);
  exec(file, Array.from({length: 1500}, (_, i) => credit(TA, TA, 'film:r/' + String(i).padStart(4, '0'), 'actor', i % 40)).join('\n'));
  const rowStats = {read: 0, written: 0};
  const before = trace.statements.length;
  const env = envOf(file, {rowStats});
  // The fixed cost of a call is the schema and marker gate; what a page adds is measured as the difference between a page of 1 and a page of 10 Films.
  await Reader.readPersonFilmography(env, {personId: TA, limit: 1});
  const small = rowStats.read; rowStats.read = 0;
  await Reader.readPersonFilmography(env, {personId: TA, limit: 10});
  const large = rowStats.read;
  assert.ok(large - small <= 12, 'nine more Films cost a bounded number of extra rows, not a scan of 1500 credits (' + (large - small) + ')');
  assert.ok(large <= small + 12);
  assert.equal(rowStats.written, 0);
  await Reader.readCanonicalPerson(env, TA);
  await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'});
  const issued = trace.statements.slice(before);
  assert.ok(issued.length > 0 && issued.every(text => /^\s*(SELECT|WITH)\b/i.test(text)), 'a read issues SELECT statements only');
  assert.ok(!issued.some(text => /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(text.replace(/'[^']*'/g, ''))), 'no statement writes');
  // the page query is an index seek, never a scan or a sort of the filmography
  const plan = String(sqliteSync([file], {input: "EXPLAIN QUERY PLAN SELECT DISTINCT film_id FROM film_person_credit_record WHERE person_id='" + TA + "' AND role='actor' AND film_id>'' ORDER BY film_id LIMIT 11;", encoding: 'utf8'}).stdout);
  assert.match(plan, /film_person_credit_record_by_person/);
  assert.doesNotMatch(plan, /SCAN film_person_credit_record(?! USING)|TEMP B-TREE/);
}

// 2.5 key resolution: native mapping independent of a disputed bridge, bridge-only mapping, computed ambiguity
{
  const file = world();
  await seed(file, [TA, 'person:tmdb_actor/191', 'person:tmdb_actor/192']);
  const env = envOf(file);
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'})), {state: 'resolved', personId: TA, native: true, key: {scheme: 'tmdb_person', value: '190'}});
  // record 191 asserts the key of 190 through a bridge row: the native mapping of 190 does not move
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: 'person:tmdb_actor/191', expectedRevision: rev(file, 'person:tmdb_actor/191'), records: [{recordId: 'person:tmdb_actor/191', source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '190', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  assert.equal(sql(file, "SELECT COUNT(*) n FROM person_record_external_id WHERE record_id='person:tmdb_actor/191' AND value='190'")[0].n, 1, 'the bridge row is stored');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '190'})).personId, TA, 'a disputed bridge never moves a native key');
  // a bridge-only key held by one Person resolves; held by two it is ambiguous (computed, never stored); held by none it is unknown
  const imdb = (id, value) => Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: id, expectedRevision: rev(file, id), records: [{recordId: id, source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value, trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]});
  await imdb(TA, 'nm0000142');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'imdb_nm', value: 'nm0000142'})).personId, TA);
  await imdb('person:tmdb_actor/192', 'nm0000142');
  assert.deepEqual(plain(await Reader.resolvePersonByKey(env, {scheme: 'imdb_nm', value: 'nm0000142'})), {state: 'ambiguous', personId: null, native: false, key: {scheme: 'imdb_nm', value: 'nm0000142'}}, 'two holders: no answer, a computed ambiguity');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'wikidata', value: 'Q1'})).state, 'unknown');
  assert.equal((await Reader.resolvePersonByKey(env, {scheme: 'tmdb_person', value: '999'})).state, 'unknown');
}

// ---- 3. dormant: nothing in the Worker imports the reader and it is not bundled ----
{
  const importers = [];
  const walkDir = dir => { for (const entry of fs.readdirSync(dir, {withFileTypes: true})) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walkDir(full); else if (/\.(js|mjs)$/.test(entry.name) && !/canonical-person-reader\.js$|canonical-person-read-model\.js$/.test(entry.name) && /canonical-person-read(er|-model)/.test(fs.readFileSync(full, 'utf8'))) importers.push(full); } };
  walkDir('src');
  assert.deepEqual(importers, [], 'no Worker module imports the Canonical Person reader');
  const build = fs.readFileSync('build.mjs', 'utf8');
  assert.ok(!/canonical-person-read(er|-model)/.test(build), 'the build does not bundle it');
}
console.log('canonical-person-reader: ok');
