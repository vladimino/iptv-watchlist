// AIR-1066: a bell click that changes the subscription publishes one Event in the same D1 batch; anything else publishes nothing. The built Worker over scratch sqlite with the real migration chain.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {uiHarness} from './event-film-titles-ui-lib.mjs';
import {setAnticipationVisible, setAnticipationsVisible} from '../src/anticipation-events.js';

const T = '2026-12-01T00:00:00.000Z';
const ORIGIN = 'https://iptv.vladimino.workers.dev';
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); };
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
  + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-12-01T00:00:00.000Z');"
  + "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-12-01T00:00:00.000Z');"
  + "UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=0 WHERE id=1;"
  + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
  + "UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-12-08T11:00:00.000Z' WHERE id=1;";
const marker = (stage, state = 'open', generation = 1) => `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','${state}',${generation},1,'${T}');`;
const film = (id, tmdb) => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'Film ${id}','${T}');`
  + (tmdb ? claim(id, 'tmdb', tmdb) : '');
const claim = (id, scheme, value, trusted = 1) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','${scheme}','${value}',${trusted},0);`;
function world({upTo = Infinity, stages = true, films = film('a', 10) + claim('a', 'letterboxd', 'lidA') + film('b', 20), extra = ''} = {}) {
  const file = migrated(upTo);
  exec(file, films + OPEN + (stages ? marker('A') + marker('B') : '') + extra);
  return {file, env: {DB: d1Standin(file)}};
}
// ---- the routes of the built Worker ----
const worker = (await import(pathToFileURL(workerBundle().index).href)).default;
const bucket = {async get() { return null; }, async head() { return null; }, async put() { throw new Error('unexpected R2 write'); }, async delete() { throw new Error('unexpected R2 delete'); }, async list() { return {objects: [], truncated: false}; }};
const call = async (env, path, {method = 'GET', body, origin = ORIGIN, type = 'application/json'} = {}) => {
  const response = await worker.fetch(new Request(ORIGIN + path, {method, headers: method === 'POST' ? {Origin: origin, 'Content-Type': type} : {}, body: body === undefined ? undefined : JSON.stringify(body)}), {BUCKET: bucket, ...env}, {waitUntil() {}});
  const text = await response.text();
  return {status: response.status, cache: response.headers.get('Cache-Control'), body: text ? JSON.parse(text) : null};
};
let viewings = 0;
const viewing = (file, id, watched, observed) => {
  viewings++;
  exec(file, `INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:${id}','viewing:${viewings}','viewing_id','${viewings}',${watched ? "'" + watched + "'" : 'NULL'},1,1,'[null]','unknown','[]','[]','${observed}','${observed}',1,1,'${observed}');`);
};
const post = (env, id, anticipated) => call(env, '/api/anticipated', {method: 'POST', body: {id, anticipated}});
const events = file => sql(file, "SELECT type,details FROM event_record ORDER BY seq");
const types = file => events(file).map(row => row.type);
const subscriptions = file => sql(file, 'SELECT * FROM film_anticipation ORDER BY film_id');

{
  const {file, env} = world();
  const on = await post(env, 'lidA', true);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual(types(file), ['anticipated']);
  assert.equal(sql(file, 'SELECT occurred_at FROM event_record')[0].occurred_at, on.body.subscribedAt);
  assert.deepEqual(sql(file, 'SELECT source_kind,source_ref,tmdb,film_id FROM event_ref'), [{source_kind: 'letterboxd', source_ref: 'lidA', tmdb: '10', film_id: null}]);
  assert.deepEqual(JSON.parse(events(file)[0].details), {filmId: 'film:a'});
  // Repeats, under any id of the Film, publish nothing.
  await post(env, 'lidA', true);
  await post(env, 'tmdb_10', true);
  await post(env, 'tmdb_20', false);
  assert.deepEqual(types(file), ['anticipated']);
  await post(env, 'tmdb_10', false);
  await post(env, 'tmdb_10', false);
  assert.deepEqual(types(file), ['anticipated', 'unanticipated']);
  // The list serves the Film in the card shape under its current title.
  const list = await call(env, '/api/events');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const served = list.body.events.filter(event => event.type.endsWith('anticipated'));
  assert.deepEqual(served.map(event => [event.type, event.film.id, event.film.title, event.film.tmdb]).sort(), [['anticipated', 'lidA', 'Film a', '10'], ['unanticipated', 'lidA', 'Film a', '10']]);

  // The manual watched mark removes the subscription without an Event; so does Diary consumption, and «off» on a consumed row.
  await post(env, 'tmdb_10', true);
  await call(env, '/api/catalog/watched', {method: 'POST', body: {tmdbId: '10', watched: true}});
  assert.deepEqual(subscriptions(file), []);
  assert.deepEqual(types(file), ['anticipated', 'unanticipated', 'anticipated']);
  exec(file, "INSERT INTO film_anticipation VALUES ('film:b','2026-12-23T09:00:00.000Z','2026-12-23');");
  viewing(file, 'b', '2026-12-24', '2026-12-24T00:00:00.000Z');
  assert.equal((await post(env, 'tmdb_20', false)).status, 200);
  assert.deepEqual(subscriptions(file), []);
  assert.equal(types(file).length, 3);
}
{
  // An Event that cannot be written changes nothing, in both directions; no loss, no half state.
  const {file, env} = world();
  exec(file, "CREATE TRIGGER fail_event BEFORE INSERT ON event_ref BEGIN SELECT RAISE(ABORT,'injected'); END;");
  assert.equal((await post(env, 'tmdb_10', true)).body.code, 'anticipated_unavailable');
  assert.deepEqual([subscriptions(file), types(file)], [[], []]);
  exec(file, 'DROP TRIGGER fail_event;');
  assert.equal((await post(env, 'tmdb_10', true)).status, 200);
  exec(file, "CREATE TRIGGER fail_event BEFORE INSERT ON event_ref BEGIN SELECT RAISE(ABORT,'injected'); END;");
  assert.equal((await post(env, 'tmdb_10', false)).status, 503);
  assert.equal(subscriptions(file).length, 1);
  assert.deepEqual(types(file), ['anticipated']);
  assert.equal((await post(env, 'tmdb_10', true)).status, 200, 'a no-op does not depend on Events');
}
{
  // A competing click that committed first, and a committed batch whose reply is lost: one Event each.
  const {file, env} = world();
  const describe = () => ({filmId: 'film:a', lid: 'lidA', tmdb: '10', title: 'Film a', year: null});
  const {publishEvent} = await import('../src/event-record-store.js');
  const race = async (e, input, options) => { await setAnticipationVisible(env, 'film:a', true, describe); return publishEvent(e, input, options); };
  assert.equal((await setAnticipationVisible(env, 'film:a', true, describe, {publish: race})).anticipated, true);
  assert.deepEqual(types(file), ['anticipated']);
  const lost = async (e, input, options) => { await publishEvent(e, input, options); throw new Error('reply lost'); };
  assert.equal((await setAnticipationVisible(env, 'film:a', false, describe, {publish: lost})).anticipated, false);
  assert.deepEqual(types(file), ['anticipated', 'unanticipated']);
}

{
  // A TV-only Film has no linkable id and no title refresh on read: the Event keeps its original title.
  const {file, env} = world({films: film('t') + claim('t', 'tmdb_tv', '7')});
  assert.equal((await post(env, 'tmdb_tv:7', true)).status, 200);
  assert.deepEqual(sql(file, 'SELECT source_kind,source_ref,title FROM event_ref'), [{source_kind: 'film_id', source_ref: 'film:t', title: 'Film t'}]);
  const served = (await call(env, '/api/events')).body.events.find(event => event.type === 'anticipated');
  assert.equal(served.film.title, 'Film t');
}

{
  // A 503 leaves its cause in the log: the publisher's typed code and the database message, and nothing is half-written.
  const {file, env} = world();
  const real = env.DB;
  const DB = {prepare: sqlText => real.prepare(sqlText), async batch(statements) {
    if (statements.some(item => /INSERT INTO film_anticipation/.test(item.text))) throw new Error('D1_ERROR: scripted batch failure');
    return real.batch(statements);
  }};
  const lines = [], original = console.error;
  console.error = line => lines.push(String(line));
  try { assert.equal((await post({DB}, 'lidA', true)).status, 503); } finally { console.error = original; }
  assert.deepEqual(lines.map(line => JSON.parse(line)), [{event: 'anticipated_unavailable', stage: 'write', code: 'event_record_unavailable', message: 'event_record_unavailable', cause: 'D1_ERROR: scripted batch failure'}]);
  assert.deepEqual([types(file), subscriptions(file)], [[], []]);
}

// ---- the events screen: filter, words, link ----
{
  const app = fs.readFileSync('public/app.js', 'utf8');
  const line = pattern => app.match(pattern)[0];
  const context = vm.createContext({});
  vm.runInContext(app.slice(app.indexOf('const EVENT_TYPE_FILTERS='), app.indexOf('function eventTypeFrom(')) + line(/function eventMatchesType[\s\S]*?\n}\n/), context);
  for (const type of ['anticipated', 'unanticipated']) {
    assert.equal(vm.runInContext(`eventMatchesType({type:'${type}'},'anticipated')`, context), true);
    assert.equal(vm.runInContext(`eventMatchesType({type:'${type}'},'watchlist')`, context), false);
  }
  for (const words of ['Подписался на уведомления про', 'Отменил подписку на уведомления про']) assert.ok(app.includes(`'${words}'`), words);
}
// AIR-1075: the card links the Film by its canonical id, for the events already stored too (the served `filmId` comes from the stored details); no record changes.
{
  const {file, env} = world({films: film('a', 10) + claim('a', 'letterboxd', 'lidA') + film('b', 20) + film('t') + claim('t', 'tmdb_tv', '7')});
  for (const id of ['lidA', 'tmdb_20', 'tmdb_tv:7']) assert.equal((await post(env, id, true)).status, 200);
  assert.equal((await post(env, 'lidA', false)).status, 200);
  const stored = sql(file, 'SELECT * FROM event_ref ORDER BY event_id');
  const {card, hrefs, region, ctx} = uiHarness();
  const served = (await call(env, '/api/events')).body.events.filter(event => event.type.endsWith('anticipated'));
  assert.deepEqual(served.map(event => hrefs(card(event))).sort(), [['/film/film%3Aa'], ['/film/film%3Aa'], ['/film/film%3Ab'], ['/film/film%3At']]);
  assert.deepEqual(sql(file, 'SELECT * FROM event_ref ORDER BY event_id'), stored);
  // The toast opens the same page on click; Escape only closes it.
  const opened = [];
  ctx.openFilm = id => opened.push(id);
  ctx.canonicalFilmId = id => id?.startsWith('film:') ? id : null;
  vm.runInContext('toastQueue.push(...queued); pumpToasts();', Object.assign(ctx, {queued: served}));
  const toasts = [...region.children];
  assert.equal(toasts.length, 4);
  for (const node of toasts) assert.match(node.attrs['aria-label'], /Открыть фильм$/);
  toasts[0].keydown({key: 'Escape'});
  assert.deepEqual(opened, []);
  toasts[1].click();
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^film:[abt]$/);
  assert.equal(region.children.length, 2, 'the other toasts stay');
  // Without a usable `filmId` the stored reference is linked as before; other types never take it.
  const ref = {id: 'lidA', title: 'Film a', year: null, tmdb: '10'};
  for (const filmId of [undefined, 'tmdb_10']) assert.deepEqual(hrefs(card({id: 'x', type: 'anticipated', at: T, film: ref, filmId})), ['/film/tmdb_10']);
  assert.deepEqual(hrefs(card({id: 'y', type: 'started', at: T, film: ref, filmId: 'film:a'})), ['/film/tmdb_10']);
}
// ---- the list writer ----
const describeOf = filmId => () => ({filmId, lid: null, tmdb: '10', title: 'Film', year: null});
{
  // A Film asked "off" and already off, turned on while the list is being prepared: the bell and its Event stay.
  const {file, env} = world();
  const late = async () => { await setAnticipationVisible(env, 'film:a', true, describeOf('film:a')); return describeOf('film:b')(); };
  const answer = await setAnticipationsVisible(env, [{filmId: 'film:a', anticipated: false, describe: describeOf('film:a')}, {filmId: 'film:b', anticipated: true, describe: late}]);
  assert.deepEqual(answer.map(item => item.anticipated), [true, true]);
  assert.deepEqual(subscriptions(file).map(row => row.film_id), ['film:a', 'film:b']);
  assert.deepEqual(types(file), ['anticipated', 'anticipated']);
}
{
  // The reply of the committed list batch is lost: the asked state holds, so it is a success with one Event per Film.
  const {file, env} = world();
  let lost = 0;
  const DB = {...env.DB, prepare: sql => env.DB.prepare(sql), async batch(statements) {
    const result = await env.DB.batch(statements);
    if (statements.some(statement => /INSERT INTO event_record/.test(statement.text))) { lost++; throw new Error('reply lost'); }
    return result;
  }};
  const answer = await setAnticipationsVisible({...env, DB}, ['film:a', 'film:b'].map(filmId => ({filmId, anticipated: true, describe: describeOf(filmId)})));
  assert.deepEqual([lost, answer.map(item => item.anticipated), types(file)], [1, [true, true], ['anticipated', 'anticipated']]);
}
console.log('PASS anticipation events (AIR-1066, AIR-1075)');
