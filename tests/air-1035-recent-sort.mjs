// AIR-1035: film.personal_updated_at. The «Недавно изменялись» order of the Film search reader, the writers that set the value, the code-before-migration behaviour and the one-off backfill.
// Scratch sqlite behind the D1 stand-in with the real migration chain. No production, no provider, no network.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Index from '../src/domain/film-search-index.js';
import * as Reader from '../src/film-search-reader.js';
import {setAnticipationVisible} from '../src/anticipation-events.js';
import {writeObservation, publishFloor, observe} from '../src/personal-facts.js';
import {personalTouchStatements} from '../src/personal-updated.js';
import {backfill, parseArgs} from '../scripts/air-1035-recent-backfill.mjs';
import CatalogSource from 'node:fs';

const T = '2026-11-01T00:00:00.000Z';
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); };
const lit = v => v == null ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
const inline = ({sql: text, params}) => { let i = 0; return text.replace(/\?/g, () => lit(params[i++])); };
const TITLES = {a: 'Alpha', b: 'Bravo', c: 'Charlie', d: 'Delta', e: 'Echo'};
function world(upTo = Infinity) {
  const file = migrated(upTo);
  let script = '';
  for (const [id, title] of Object.entries(TITLES)) {
    script += `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:${id}',1,'${title}','${T}');`;
    for (const statement of Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId: 'film:' + id, displayTitle: title, originalTitle: title, aliases: []}))) script += inline(statement) + ';';
  }
  exec(file, script);
  return {file, env: {DB: d1Standin(file)}};
}
const Anticipation = {setAnticipation: (env, filmId, anticipated, options) => setAnticipationVisible(env, filmId, anticipated, () => ({filmId, lid: null, tmdb: '10', title: 'Film', year: null}), options)};
const deps = {authority: async () => ({state: 'open', generation: 2}), displayTitles: async ids => ({titles: new Map(ids.map(id => [id, {value: TITLES[id.slice(5)], tier: 'owner'}]))})};
const search = (env, params) => Reader.filmSearchResponse(env, params, deps);
async function all(env, params) {
  const ids = [];
  let cursor = null, plan = null;
  for (let i = 0; i < 20; i++) {
    const {http, body} = await search(env, {...params, ...(cursor ? {cursor} : {})});
    assert.equal(http, 200, JSON.stringify(body));
    ids.push(...body.items.map(item => item.filmId.slice(5)));
    plan = body.work.plan;
    if (!body.next) return {ids: ids.join(''), plan};
    cursor = body.next;
  }
  throw new Error('no end');
}
const touch = (file, id, at) => exec(file, `UPDATE film SET personal_updated_at='${at}' WHERE id='film:${id}';`);
const value = (file, id) => sql(file, `SELECT personal_updated_at AS at FROM film WHERE id='film:${id}'`)[0].at;

// ---- the order ----
{
  const {file, env} = world();
  touch(file, 'd', '2026-12-02T00:00:00.000Z');
  touch(file, 'b', '2026-12-20T00:00:00.000Z');
  for (const limit of [1, 2, 25]) assert.equal((await all(env, {sort: 'recent', limit})).ids, 'bdace', 'limit ' + limit);
  exec(file, `INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:e','${T}'),('film:d','${T}'),('film:a','${T}');`);
  const filtered = await all(env, {sort: 'recent', watchlist: 'true', limit: 1});
  assert.deepEqual(filtered, {ids: 'dae', plan: 'set:watchlist'});
  assert.equal((await search(env, {sort: 'recent', q: 'alpha'})).body.error.reason, 'sort_requires_browse');
}
{
  // «Есть в архиве» keeps the order, with the set plan and with an archive wider than it.
  const {file, env} = world();
  touch(file, 'e', '2026-12-20T00:00:00.000Z');
  const archived = {...deps, programme: async () => ({state: 'complete', marks: new Map(['film:a', 'film:c', 'film:e'].map(filmId => [filmId, 'archive']))})};
  for (const [options, plan] of [[{}, 'set:archive'], [{options: {setMax: 1}}, 'walk:recent']]) {
    const {http, body} = await Reader.filmSearchResponse(env, {sort: 'recent', archive: 'true'}, {...archived, ...options});
    assert.equal(http, 200, JSON.stringify(body));
    assert.deepEqual([body.items.map(item => item.filmId.slice(5)).join(''), body.work.plan], ['eac', plan], JSON.stringify(body));
  }
}
{
  // A rating filter keeps the order: changed Films first, then the others, read from their Personal facts.
  const {file, env} = world();
  exec(file, `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${T}');` +
    ['a', 'c', 'e'].map(id => `INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES ('film:${id}','rating',5,'${T}','owner',NULL,'k',NULL,'${id.repeat(64)}',NULL,1,'${T}');`).join(''));
  touch(file, 'e', '2026-12-20T00:00:00.000Z');
  touch(file, 'b', '2026-12-21T00:00:00.000Z');
  for (const limit of [1, 25]) assert.deepEqual(await all(env, {sort: 'recent', rated: 'true', limit}), {ids: 'eac', plan: 'walk:recent'});
}
{
  // An injected availability domain that the request does not use keeps the recent cursor.
  const {file, env} = world();
  touch(file, 'd', '2026-12-02T00:00:00.000Z');
  const injected = {...deps, availability: async () => assert.fail('not used')};
  const ids = [];
  for (let cursor = null, i = 0; i < 10; i++) {
    const {http, body} = await Reader.filmSearchResponse(env, {sort: 'recent', limit: 2, ...(cursor ? {cursor} : {})}, injected);
    assert.equal(http, 200, JSON.stringify(body));
    ids.push(...body.items.map(item => item.filmId.slice(5)));
    if (!(cursor = body.next)) break;
  }
  assert.equal(ids.join(''), 'dabce');
}
{
  // Before 0096 the recent order is the alphabetical one.
  const {env} = world(95);
  assert.equal((await all(env, {sort: 'recent', limit: 2})).ids, 'abcde');
  assert.deepEqual(await personalTouchStatements(env.DB, 'film:a', T), []);
}

// ---- writers: only a real change ----
{
  const {file, env} = world();
  exec(file, `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${T}'),('B','open',1,1,'${T}');` + "UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-08T11:00:00.000Z' WHERE id=1;");
  await Anticipation.setAnticipation(env, 'film:a', true, {now: () => Date.parse('2026-12-10T09:00:00.000Z')});
  assert.equal(value(file, 'a'), '2026-12-10T09:00:00.000Z');
  await Anticipation.setAnticipation(env, 'film:a', true, {now: () => Date.parse('2026-12-11T09:00:00.000Z')});
  assert.equal(value(file, 'a'), '2026-12-10T09:00:00.000Z', 'a repeated on is no change');
  await Anticipation.setAnticipation(env, 'film:a', false, {now: () => Date.parse('2026-12-12T09:00:00.000Z')});
  assert.equal(value(file, 'a'), '2026-12-12T09:00:00.000Z');

  const rate = async (film, rating, observedAt, source, now) => writeObservation(env, {filmId: 'film:' + film, kind: 'rating', sourceKey: 'tmdb:1', now: () => now,
    observation: await observe({factKey: 'tmdb:1', fact: 'rating', value: rating, observedAt, source})});
  await rate('b', 4, '2026-12-01T00:00:00.000Z', 'letterboxd_film_page', '2026-12-13T00:00:00.000Z');
  assert.equal(value(file, 'b'), '2026-12-13T00:00:00.000Z', 'rating set');
  await rate('b', 4, '2026-12-02T00:00:00.000Z', 'letterboxd_film_page', '2026-12-14T00:00:00.000Z');
  assert.equal(value(file, 'b'), '2026-12-13T00:00:00.000Z', 'the same value again is no change');
  await rate('b', 5, '2026-12-03T00:00:00.000Z', 'letterboxd_film_page', '2026-12-15T00:00:00.000Z');
  assert.equal(value(file, 'b'), '2026-12-15T00:00:00.000Z', 'rating change');
  await rate('c', 3, '2026-12-01T00:00:00.000Z', 'letterboxd_export', '2026-12-13T00:00:00.000Z');
  assert.equal(value(file, 'c'), null, 'a bulk export import does not set it');
  const scanned = async (publisher, film, rating, observedAt) => publisher(env, {filmId: 'film:' + film, kind: 'rating', sourceKey: 'tmdb:1', now: () => '2026-12-16T00:00:00.000Z',
    observation: await observe({factKey: 'tmdb:1', fact: 'rating', value: rating, observedAt, source: 'letterboxd_films_list', sourceRef: 'scan'})});
  await scanned(writeObservation, 'd', 3, '2026-12-05T00:00:00.000Z');
  await scanned(publishFloor, 'e', 3, '2026-12-05T00:00:00.000Z');
  assert.deepEqual([value(file, 'd'), value(file, 'e')], [null, null], 'a first observation from a films-list scan does not set it');
  await scanned(writeObservation, 'd', 4, '2026-12-06T00:00:00.000Z');
  assert.equal(value(file, 'd'), '2026-12-16T00:00:00.000Z', 'a films-list change of a stored value does');
}

// ---- the one-off backfill ----
{
  const {file} = world();
  const fact = (id, at, source) => `INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES ('film:${id}','watched',1,'${at}','${source}',NULL,'tmdb:1',NULL,'${'a'.repeat(64)}',NULL,1,'${at}');`;
  exec(file, `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:c','tmdb','30',1,0);
    ${fact('a', '2026-12-10T00:00:00Z', 'owner')}${fact('c', '2026-12-21T00:00:00.000Z', 'letterboxd_films_list')}${fact('b', '2026-12-11T00:00:00.000Z', 'letterboxd_export')}${fact('d', '2026-10-01T00:00:00.000Z', 'owner')}
    INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('tmdb_30',0,NULL,'{"id":"x","at":"2026-12-12T00:00:00.000Z","film":{"id":"tmdb_30","tmdb":30}}',1);
    INSERT INTO film_anticipation VALUES ('film:e','2026-12-05T00:00:00.000Z','2026-12-05');`);
  touch(file, 'e', '2026-12-20T00:00:00.000Z');
  const db = d1Standin(file);
  const adapter = {all: async (text, params) => (await db.prepare(text).bind(...params).all()).results, run: async (text, params) => db.prepare(text).bind(...params).run()};
  const since = '2026-11-23T00:00:00.000Z';
  const dry = await backfill(adapter, {since});
  assert.deepEqual([dry.films, dry.wouldChange], [3, 2], JSON.stringify(dry));
  assert.equal(value(file, 'a'), null, 'a dry run writes nothing');
  const done = await backfill(adapter, {since, apply: true});
  assert.equal(done.remaining, 0);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].map(id => value(file, id)), ['2026-12-10T00:00:00.000Z', null, '2026-12-12T00:00:00.000Z', null, '2026-12-20T00:00:00.000Z']);
  assert.equal((await backfill(adapter, {since, apply: true})).wouldChange, 0, 'idempotent');
  assert.throws(() => parseArgs(['--apply'], Date.parse(T)), /confirm/);
  assert.throws(() => parseArgs(['--since', '2026-01-01T00:00:00.000Z'], Date.parse(T)), /since_older_than_window/);
}

assert.match(CatalogSource.readFileSync('public/catalog-search.js', 'utf8'), /Недавно изменялись/);
console.log('air-1035 recent sort ok');
