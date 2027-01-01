// AIR-1259: the Collections writer, read model and merge handling (ADR 0321). The real migration chain on a sqlite D1 stand-in; no Worker, network or production.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {STAGE_A_OPEN_SQL, watchedFactSql} from './stage-a-consumed.mjs';
import * as C from '../src/collections-store.js';

const one = async (env, {importKey, at, ...entry}) => (await C.settleImportItems(env, {importKey, at, entries: [entry]}))[0];
import {listCollections, readCollection} from '../src/collections-read.js';
import {progressOf} from '../src/domain/collections.js';
import {mergeFilms} from '../src/canonical-mutations.js';

const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => String(sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}).stdout);
const T = n => `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const AUTHORITY = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');"
  + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
const FILMS = ['a', 'b', 'c', 'd', 'e'];

function world({personal = true} = {}) {
  const file = migrated();
  exec(file, AUTHORITY + (personal ? STAGE_A_OPEN_SQL : '')
    + FILMS.map((f, i) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:${f}',1,'${f.toUpperCase()}','${T(1)}');`
      + `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:${f}',1,${2000 + i},'[]','{}','${T(1)}');`).join(''));
  return {file, env: {DB: d1Standin(file)}};
}
const code = expected => error => { assert.equal(error.code, expected, String(error.stack)); return true; };
const deps = {readTitles: async (env, ids) => ({titles: new Map(ids.map(id => [id, {value: id.slice(5).toUpperCase()}]))}), readProgramme: async () => ({state: 'complete', marks: new Map([['film:b', 'archive'], ['film:c', 'soon']])})};
const ids = result => result.items.map(item => item.filmId);
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);

async function seeded(options) {
  const w = world(options), {env} = w;
  await C.createCollection(env, {id: 'collection:1', name: 'Noir', at: T(2)});
  await C.createCollection(env, {id: 'collection:2', name: 'Alpha', at: T(2)});
  await C.registerSource(env, {sourceKey: 's1', name: 'One', url: 'https://example.org/1', at: T(2)});
  await C.registerSource(env, {sourceKey: 's2', name: 'Two', url: 'https://example.org/2', at: T(2)});
  return w;
}
const add = (env, film, sourceKey = 's1', collectionId = 'collection:1', at = T(3)) => C.addRecommendation(env, {collectionId, filmId: 'film:' + film, sourceKey, at});

// ---- CRUD, sources, idempotency ----
{
  const {env, file} = await seeded();
  assert.equal((await C.createCollection(env, {id: 'collection:1', name: 'Noir', at: T(4)})).changed, false);
  await assert.rejects(C.createCollection(env, {id: 'collection:1', name: 'Other'}), code('collection_conflict'));
  assert.equal((await C.renameCollection(env, {id: 'collection:1', name: 'Noir'})).changed, false);
  assert.equal((await C.renameCollection(env, {id: 'collection:1', name: 'Film noir'})).collection.name, 'Film noir');
  await assert.rejects(C.renameCollection(env, {id: 'collection:x', name: 'n'}), code('collection_unknown'));
  const later = await C.registerSource(env, {sourceKey: 's1', name: 'Renamed edition', url: 'https://example.org/other'});
  assert.deepEqual([later.changed, later.source.name], [false, 'One']);
  assert.equal((await add(env, 'a')).changed, true);
  assert.equal((await add(env, 'a', 's1', 'collection:1', T(9))).changed, false, 'a repeated edition adds no weight');
  await add(env, 'a', 's2');
  await C.addManual(env, {collectionId: 'collection:1', filmId: 'film:a', origin: 'site', at: T(4)});
  const read = await readCollection(env, {id: 'collection:1'}, deps);
  assert.deepEqual([read.total, read.items[0].sources, read.items[0].manual, read.items[0].addedAt], [1, ['s1', 's2'], true, T(3)]);
  await assert.rejects(add(env, 'zzz'), code('collection_film_unknown'));
  await assert.rejects(add(env, 'a', 'nope'), code('collection_source_unknown'));
  assert.equal(count(file, 'collection_recommendation'), 2);
}

// ---- exclusions, global restore, removed films, delete ----
{
  const {env, file} = await seeded();
  for (const f of ['a', 'b', 'c']) { await add(env, f); await add(env, f, 's1', 'collection:2'); }
  assert.equal((await C.excludeLocal(env, {collectionId: 'collection:1', filmId: 'film:b', origin: 'mcp'})).visibility, 'excluded_local');
  await C.excludeGlobal(env, {filmId: 'film:a', origin: 'site'});
  await C.excludeLocal(env, {collectionId: 'collection:2', filmId: 'film:a', origin: 'site'});
  const members = async id => ids(await readCollection(env, {id}, deps));
  assert.deepEqual([await members('collection:1'), await members('collection:2')], [['film:c'], ['film:b', 'film:c']]);
  assert.equal((await add(env, 'a', 's2')).visibility, 'excluded_global', 'the recommendation is recorded, nothing is lifted');
  assert.equal((await C.restoreGlobal(env, {filmId: 'film:a'})).changed, true);
  assert.deepEqual([await members('collection:1'), await members('collection:2')], [['film:a', 'film:c'], ['film:b', 'film:c']], 'the local exclusion of collection 2 stays');
  assert.equal((await C.restoreLocal(env, {collectionId: 'collection:2', filmId: 'film:a'})).visibility, 'active');
  exec(file, `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('r1','film:c','remove',NULL,'site','${T(5)}');`);
  assert.deepEqual(await members('collection:1'), ['film:a']);
  assert.equal((await C.addManual(env, {collectionId: 'collection:1', filmId: 'film:c', origin: 'site'})).visibility, 'hidden_removed');
  exec(file, `INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) SELECT 'r2','film:c','restore',seq,'site','${T(6)}' FROM film_catalog_removal_decision WHERE request_id='r1';`);
  assert.deepEqual(await members('collection:1'), ['film:a', 'film:c']);
  assert.equal((await C.readExclusions(env, {collectionId: 'collection:1'})).local.length, 1);
  await C.excludeGlobal(env, {filmId: 'film:e', origin: 'site'});
  const others = () => JSON.stringify(['film', 'collection_source', 'collection_global_exclusion', 'personal_fact', 'watchlist_film'].map(t => sql(file, `SELECT * FROM ${t}`)).concat([sql(file, "SELECT * FROM collection_recommendation WHERE collection_id='collection:2'")]));
  const before = others();
  assert.equal((await C.deleteCollection(env, {id: 'collection:1'})).changed, true);
  assert.equal(others(), before);
  assert.equal(count(file, 'collection_exclusion'), 0);
  assert.equal((await C.deleteCollection(env, {id: 'collection:1'})).changed, false);
}

// ---- imports ----
{
  const {env, file} = await seeded();
  await add(env, 'b', 's2');
  await C.excludeLocal(env, {collectionId: 'collection:1', filmId: 'film:c', origin: 'site'});
  await C.excludeGlobal(env, {filmId: 'film:d', origin: 'site'});
  const items = [{itemKey: '1', filmId: 'film:a'}, {itemKey: '2', filmId: 'film:b'}, {itemKey: '3', filmId: 'film:c'}, {itemKey: '4', filmId: 'film:d'}, {itemKey: '5', filmId: 'film:e', year: 1990}, {itemKey: '6', title: 'Unknown'}, {itemKey: '7', filmId: 'film:a'}];
  const input = {importKey: 'i1', collectionId: 'collection:1', sourceKey: 's1', items, at: T(4)};
  assert.equal((await C.openImport(env, input)).changed, true);
  assert.equal((await C.openImport(env, {...input, items: [...items].reverse()})).changed, false);
  await assert.rejects(C.openImport(env, {...input, items: items.slice(1)}), code('collection_import_conflict'));
  await assert.rejects(C.openImport(env, {...input, importKey: 'bad', items: [{itemKey: '1', tmdbId: 'x'}]}), code('collection_invalid'));
  assert.equal(count(file, 'collection_import'), 1, 'a refused open leaves nothing');
  await assert.rejects(C.finishImport(env, {importKey: 'i1', state: 'processed'}), code('collection_import_pending'));
  const settle = (itemKey, film) => one(env, {importKey: 'i1', itemKey, filmId: 'film:' + film, at: T(5)});
  assert.deepEqual([(await settle('1', 'a')).outcome, (await settle('3', 'c')).outcome, (await settle('4', 'd')).outcome], ['added', 'excluded_local', 'excluded_global']);
  assert.deepEqual(await settle('2', 'b').then(r => [r.outcome, r.sourceIsNew]), ['already_member', true]);
  assert.deepEqual(await settle('7', 'a').then(r => [r.outcome, r.sourceIsNew]), ['already_member', false]);
  assert.deepEqual(await settle('5', 'e').then(r => [r.outcome, r.reason]), ['unresolved', 'year_mismatch']);
  assert.equal((await settle('1', 'a')).outcome, 'added', 'a retry repeats nothing');
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM collection_recommendation WHERE source_key='s1'")[0].n, 4);
  await one(env, {importKey: 'i1', itemKey: '6', outcome: 'refused', reason: 'no_identity'});
  assert.equal((await C.finishImport(env, {importKey: 'i1', state: 'processed'})).import.state, 'processed');
  await assert.rejects(C.finishImport(env, {importKey: 'i1', state: 'closed'}), code('collection_import_closed'));
  const report = await C.readImport(env, {importKey: 'i1', limit: 3});
  assert.deepEqual(report.counts, {added: 1, already_member: 2, excluded_global: 1, excluded_local: 1, refused: 1, unresolved: 1});
  assert.equal(report.next, '3');
  await C.openImport(env, {...input, importKey: 'i2', items: [{itemKey: '1', filmId: 'film:e'}]});
  await C.finishImport(env, {importKey: 'i2', state: 'closed'});
  await assert.rejects(one(env, {importKey: 'i2', itemKey: '1', filmId: 'film:e'}), code('collection_import_closed'));
}

// ---- progress, filters, sorts, paging; reads write nothing ----
{
  assert.equal(progressOf([...Array(199).fill({watched: true}), {watched: false}]).percent, 99);
  const {env, file} = await seeded();
  for (const f of ['a', 'b', 'c']) await add(env, f);
  await add(env, 'a', 's2');
  await add(env, 'd', 's1', 'collection:2');
  await C.createCollection(env, {id: 'collection:3', name: 'Empty'});
  exec(file, watchedFactSql('film:a') + watchedFactSql('film:d') + "INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:b','" + T(1) + "');");
  const release = {readRelease: async () => new Map([['film:b', 'released'], ['film:c', 'unreleased']])};
  const overview = await listCollections(env, {}, deps);
  assert.deepEqual(overview.items.map(i => [i.name, i.progress.watched, i.progress.total, i.progress.percent, i.progress.complete]), [['Alpha', 1, 1, 100, true], ['Empty', 0, 0, 0, false], ['Noir', 1, 3, 33, false]]);
  assert.deepEqual(overview.items.map(i => i.sourceCount), [1, 0, 2], 'independent sources among the active members');
  const names = async (input, d = deps) => (await listCollections(env, input, d)).items.map(i => i.name);
  assert.deepEqual(await names({sort: 'progress', direction: 'desc'}), ['Alpha', 'Noir', 'Empty']);
  assert.deepEqual(await names({sort: 'remaining'}), ['Alpha', 'Empty', 'Noir']);
  assert.deepEqual(await names({filters: {completed: true}}), ['Alpha']);
  assert.deepEqual(await names({filters: {overHalf: true}}), ['Alpha']);
  assert.deepEqual(await names({filters: {remainingPercentBelow: 5}}), ['Alpha'], 'the empty collection has no remainder');
  assert.deepEqual(await names({filters: {remainingCountBelow: 5}}), ['Alpha', 'Noir']);
  assert.deepEqual(await names({filters: {programme: 'any'}}), ['Noir']);
  // film:b is in the archive and in the Watchlist; no single unwatched Film is both `soon` and in the Watchlist.
  assert.deepEqual(await names({filters: {programme: 'archive', watchlist: true}}), ['Noir']);
  assert.deepEqual(await names({filters: {programme: 'soon', watchlist: true}}), []);
  assert.deepEqual(await names({filters: {release: 'unreleased'}}, {...deps, ...release}), ['Noir']);
  // The counters of a card are the unwatched Films of each kind; `matching` holds every condition for the same Film and is absent without one.
  const noir = async (input, d = deps) => (await listCollections(env, input, d)).items.find(i => i.name === 'Noir');
  assert.deepEqual([(await noir({})).unwatched, (await noir({})).matching], [{archive: 1, soon: 1, watchlist: 1}, undefined]);
  const narrowed = await noir({filters: {programme: 'archive', watchlist: true}});
  assert.deepEqual([narrowed.matching, narrowed.progress, narrowed.segments], [1, (await noir({})).progress, (await noir({})).segments]);
  assert.deepEqual(overview.items[0].unwatched, {archive: 0, soon: 0, watchlist: 0}, 'watched Films are not counted');
  assert.deepEqual(overview.items[1].unwatched, {archive: 0, soon: 0, watchlist: 0}, 'an empty collection');
  assert.deepEqual((await noir({}, {...deps, readProgramme: async () => ({state: 'unavailable', marks: new Map()})})).unwatched, {archive: null, soon: null, watchlist: 1});
  // The same statements answer two lists and twenty-two: nothing is read per card.
  {
    const statements = async () => { let n = 0; const counted = {...env, DB: {...env.DB, prepare: text => { n += 1; return env.DB.prepare(text); }}}; await listCollections(counted, {filters: {watchlist: true}}); return n; };
    const few = await statements();
    for (let at = 0; at < 20; at++) { await C.createCollection(env, {id: 'collection:n' + at, name: 'N' + at}); await add(env, 'b', 's1', 'collection:n' + at); }
    assert.equal(await statements(), few);
    console.log('overview statements:', few);
    for (let at = 0; at < 20; at++) await C.deleteCollection(env, {id: 'collection:n' + at});
  }
  // The connected reader: no stored fact is `unknown`, never released or unreleased; a stored date of the Film's own trusted TMDB id decides.
  assert.deepEqual([await names({filters: {release: 'unreleased'}}), await names({filters: {release: 'unknown'}})], [[], ['Noir']]);
  assert.deepEqual((await readCollection(env, {id: 'collection:1'}, deps)).segments, {watched: 1, released: 0, unreleased: 0, unknown: 2, unreadRelease: 0});
  exec(file, "INSERT INTO film_external_id VALUES ('film:c','tmdb','3',1,0,NULL);INSERT INTO film_release (film_id,source,source_id,release_date,release_status,observed_at) VALUES ('film:c','tmdb_movie','3','2027-05-01','In Production','" + T(1) + "');");
  const dated = await readCollection(env, {id: 'collection:1', filters: {release: 'unreleased'}}, {...deps, nowMs: Date.parse(T(3))});
  assert.deepEqual([ids(dated), dated.sources.release, dated.segments], [['film:c'], 'read', {watched: 1, released: 0, unreleased: 1, unknown: 1, unreadRelease: 0}]);
  const stored = dump(file);
  await assert.rejects(listCollections(env, {filters: {programme: 'any'}}, {...deps, readProgramme: async () => ({state: 'unavailable', marks: new Map()})}), code('collections_filter_unavailable'));
  // A Watchlist that cannot be read although its authority says it can is reported and refuses the filter.
  const broken = {...env, DB: {...env.DB, prepare: text => { if (text.includes('FROM watchlist_film')) throw new Error('boom'); return env.DB.prepare(text); }}};
  assert.equal((await listCollections(broken, {}, deps)).sources.watchlist, false);
  assert.equal((await listCollections(broken, {}, deps)).items.find(i => i.name === 'Noir').unwatched.watchlist, null, 'unread is not zero');
  await assert.rejects(listCollections(broken, {filters: {watchlist: true}}, deps), code('collections_filter_unavailable'));
  const one = input => readCollection(env, {id: 'collection:1', ...input}, deps);
  const page = await one({filters: {watched: false}, sort: 'year', direction: 'desc', limit: 1});
  assert.deepEqual([ids(page), page.total, page.next, page.progress.percent], [['film:c'], 2, 1, 33], 'filtered before paging; progress ignores filters');
  assert.deepEqual(ids(await one({filters: {watched: false}, sort: 'year', direction: 'desc', limit: 1, offset: 1})), ['film:b']);
  assert.deepEqual(ids(await one({sort: 'sources', direction: 'desc'}))[0], 'film:a');
  assert.deepEqual(ids(await one({filters: {sourceKey: 's2'}})), ['film:a']);
  assert.deepEqual((await readCollection(env, {id: 'collection:1'}, {...deps, ...release})).segments, {watched: 1, released: 1, unreleased: 1, unknown: 0, unreadRelease: 0});
  await C.readImport(env, {importKey: 'none'}).catch(code('collection_import_unknown'));
  await C.readExclusions(env, {collectionId: 'collection:1'});
  assert.equal(dump(file), stored, 'no read writes');
  // The real title, watchlist and programme readers answer the same composition.
  assert.deepEqual(ids(await readCollection(env, {id: 'collection:1'})), ['film:a', 'film:b', 'film:c']);
}
{
  const {env} = await seeded({personal: false});
  await add(env, 'a');
  const read = await readCollection(env, {id: 'collection:1'}, deps);
  assert.deepEqual([read.progress.state, read.progress.percent, read.segments, read.total], ['unavailable', null, null, 1]);
  await assert.rejects(readCollection(env, {id: 'collection:1', filters: {watched: false}}, deps), code('collections_filter_unavailable'));
  await assert.rejects(listCollections(env, {sort: 'progress'}, deps), code('collections_filter_unavailable'));
  assert.equal((await listCollections(env, {}, deps)).items.find(i => i.id === 'collection:2').progress.percent, 0);
  assert.deepEqual((await listCollections(env, {}, deps)).items.find(i => i.id === 'collection:1').unwatched, {archive: null, soon: null, watchlist: null});
}

// ---- without the release store a release filter is refused, never answered empty ----
{
  const {env, file} = await seeded();
  await add(env, 'a');
  exec(file, 'DROP TABLE film_release;');
  const read = await readCollection(env, {id: 'collection:1'}, deps);
  assert.deepEqual([read.sources.release, read.items[0].release, read.segments.unreadRelease], ['unavailable', null, 1]);
  await assert.rejects(listCollections(env, {filters: {release: 'unreleased'}}, deps), code('collections_filter_unavailable'));
}

// ---- film merge ----
{
  const {env, file} = await seeded();
  const rec = (c, f, s, at) => `INSERT INTO collection_recommendation VALUES ('collection:${c}','film:${f}','${s}','${at}');`;
  await C.openImport(env, {importKey: 'i1', collectionId: 'collection:1', sourceKey: 's1', items: [{itemKey: '1'}]});
  await one(env, {importKey: 'i1', itemKey: '1', filmId: 'film:a', at: T(3)});
  exec(file, rec(1, 'b', 's1', T(9)) + rec(1, 'a', 's2', T(8)) + rec(1, 'b', 's2', T(2)) + rec(2, 'a', 's1', T(4))
    + `INSERT INTO collection_manual_addition VALUES ('collection:1','film:a','site','${T(2)}'),('collection:1','film:b','mcp','${T(5)}');`
    + `INSERT INTO collection_exclusion VALUES ('collection:2','film:a','site','${T(5)}');`
    + `INSERT INTO collection_global_exclusion VALUES ('film:a','site','${T(5)}'),('film:b','mcp','${T(3)}');`
    + `INSERT INTO collection_baseline (collection_id,revision,evaluated_at) VALUES ('collection:1',1,'${T(5)}'),('collection:2',1,'${T(5)}');`
    + "INSERT INTO collection_baseline_member VALUES ('collection:1','film:a',1),('collection:1','film:b',0),('collection:2','film:a',0);"
    + 'DELETE FROM film_search_term;DELETE FROM film_search_sort;');
  await mergeFilms(env, {from: 'film:a', to: 'film:b', expected: {from: 0, to: 0}, at: T(10), resolve: {metadata: 'survivor'}});
  assert.deepEqual(sql(file, 'SELECT collection_id,film_id,source_key,added_at FROM collection_recommendation ORDER BY 1,3').map(r => [r.collection_id, r.film_id, r.source_key, r.added_at]),
    [['collection:1', 'film:b', 's1', T(3)], ['collection:1', 'film:b', 's2', T(2)], ['collection:2', 'film:b', 's1', T(4)]]);
  const rows = table => sql(file, `SELECT * FROM ${table}`);
  assert.deepEqual(rows('collection_manual_addition').map(r => [r.film_id, r.origin, r.added_at]), [['film:b', 'site', T(2)]]);
  assert.deepEqual(rows('collection_exclusion').map(r => r.film_id), ['film:b']);
  assert.deepEqual(rows('collection_global_exclusion').map(r => [r.film_id, r.origin]), [['film:b', 'mcp']]);
  assert.equal(rows('collection_import_item')[0].film_id, 'film:b');
  assert.deepEqual(rows('collection_baseline_member').map(r => [r.collection_id, r.film_id, r.watched]).sort(), [['collection:1', 'film:b', 1], ['collection:2', 'film:b', 0]]);
  assert.equal((await C.addManual(env, {collectionId: 'collection:1', filmId: 'film:a', origin: 'site'})).filmId, 'film:b', 'a merged id resolves to the survivor');
}

// ---- query plans: the collection tables are searched by key, never scanned ----
{
  const {env, file} = await seeded();
  await add(env, 'a');
  const seen = [];
  const spy = {DB: d1Standin(file, {onQuery: text => { seen.push(text); }})};
  await C.readActiveMembers(spy, ['collection:1', 'collection:2']);
  await C.openImport(env, {importKey: 'i1', collectionId: 'collection:1', sourceKey: 's1', items: [{itemKey: '1'}]});
  await C.readImport(spy, {importKey: 'i1', outcome: 'pending'});
  assert.ok(seen.length >= 3);
  for (const query of seen) for (const row of env.DB.sql('EXPLAIN QUERY PLAN ' + query).map(r => r.detail)) assert.doesNotMatch(row, /^SCAN (collection|e|g|i)\b|^SCAN collection_/, query);
  for (const table of ['collection_recommendation', 'collection_manual_addition', 'collection_exclusion', 'collection_global_exclusion', 'collection_import_item', 'collection_baseline_member']) {
    const plan = env.DB.sql(`EXPLAIN QUERY PLAN UPDATE ${table} SET film_id='film:b' WHERE film_id='film:a'`).map(r => r.detail).join('\n');
    assert.doesNotMatch(plan, new RegExp('SCAN ' + table), plan);
  }
}
console.log('collections: ok');
