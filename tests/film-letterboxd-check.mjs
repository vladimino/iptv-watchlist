// AIR-1121 (ADR 0300): «Это не тот фильм» run as the BUILT Worker bundle holds it, on the real migration chain (SQLite D1 stand-in). No real title, code or rating; Letterboxd and TMDB are stubbed.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
import {migratedCopy} from './schema-template.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-film-check-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const bundle = workerBundle();
fs.copyFileSync(bundle.workflow, path.join(root, 'workflow-entry.js'));
fs.writeFileSync(path.join(root, 'index.js'), fs.readFileSync(bundle.index, 'utf8') + '\nexport {FilmLetterboxdCheck, letterboxdPageTools};\n');
const {default: worker, FilmLetterboxdCheck: check, letterboxdPageTools} = await import(pathToFileURL(path.join(root, 'index.js')).href);

const STAMP = '2026-12-06T09:00:00.000Z', AT = '2026-12-25T10:00:00.000Z';
const hex = name => crypto.createHash('sha256').update(name).digest('hex');
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','2026-11-11T09:00:00.000Z');"
  + "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;"
  + "UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + STAMP + "';";

// ---- Letterboxd and TMDB, stubbed ----
const site = new Map(), documents = new Map(), calls = [];
const http = (status, body = '', headers = {}) => ({status, ok: status >= 200 && status < 300, headers: {get: key => headers[String(key).toLowerCase()] ?? null}, async text() {return body;}, async json() {return JSON.parse(body);}});
function page(lid, tmdb, {title = 'Film ' + tmdb} = {}) {
  const slug = 'film-' + lid;
  site.set(lid, {slug, html: '<html><head><meta property="og:title" content="' + title + ' (2010)"><meta property="og:url" content="https://letterboxd.com/film/' + slug + '/"><link rel="shortlink" href="https://boxd.it/' + lid + '"><script type="application/ld+json">' + JSON.stringify({name: title, releasedEvent: [{startDate: '2010'}]}) + '</script></head><body class="film" data-tmdb-type="movie" data-tmdb-id="' + tmdb + '"></body></html>'});
  documents.set(String(tmdb), JSON.stringify({id: Number(tmdb), title, original_title: title, release_date: '2010-05-01'}));
}
const TEAM = 'https://probe-team.cloudflareaccess.com', AUD = 'b2'.repeat(32);
const signing = await crypto.webcrypto.subtle.generateKey({name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'}, true, ['sign', 'verify']);
const jwk = {...await crypto.webcrypto.subtle.exportKey('jwk', signing.publicKey), kid: 'kid-1', alg: 'RS256', use: 'sig'};
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
async function jwt() {
  const now = Math.floor(Date.now() / 1000), input = encode({alg: 'RS256', kid: 'kid-1', typ: 'JWT'}) + '.' + encode({aud: [AUD], email: 'owner@example.test', exp: now + 300, iat: now, iss: TEAM, sub: 'owner'});
  return input + '.' + Buffer.from(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', signing.privateKey, new TextEncoder().encode(input))).toString('base64url');
}
const fetchImpl = async url => {
  url = String(url);
  if (url === TEAM + '/cdn-cgi/access/certs') return Response.json({keys: [jwk]});
  calls.push(url);
  const boxd = /^https:\/\/boxd\.it\/(\w+)$/.exec(url);
  if (boxd) {const item = site.get(boxd[1]); return item ? http(301, '', {location: 'https://letterboxd.com/film/' + item.slug + '/'}) : http(404);}
  const film = /^https:\/\/letterboxd\.com\/film\/([\w-]+)\/$/.exec(url);
  if (film) {const item = [...site.values()].find(entry => entry.slug === film[1]); return item ? http(200, item.html) : http(404);}
  const movie = /api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
  return movie && documents.has(movie[1]) ? http(200, documents.get(movie[1])) : http(404);
};
globalThis.fetch = fetchImpl;

// ---- the world: film A holds the code and the marks that came by it; film B is the movie the page names ----
const filmSql = (id, tmdb) => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,'tmdb:${tmdb}','Original ${tmdb}','${STAMP}');INSERT INTO film_external_id VALUES ('${id}','tmdb','${tmdb}',1,0,NULL);`;
const factSql = (table, id, kind, value, key, source = 'letterboxd_films_list', at = STAMP) => table === 'fact'
  ? `INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('${id}','${kind}',${value},'${at}','${source}','${key}','${hex([id, kind, key, at].join())}',1,'${at}');`
  : `INSERT INTO personal_floor (film_id,kind,value,observed_at,source,source_key,observation_id,updated_at) VALUES ('${id}','${kind}',${value},'${at}','${source}','${key}','${hex(['floor', id, kind, key, at].join())}','${at}');`;
const viewingSql = (id, key, lid) => `INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,ratings_at_entry_json,rewatch,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('${id}','${key}','viewing_id','${key}','2026-01-02',1,1,'[null]','false','${lid}','[]','[]','${STAMP}','${STAMP}',1,1,'${STAMP}');`;
const history = (id, film, value, source, observation, at) => `INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,observation_id,prev_present) VALUES ('${id}','${film}','${film}','first_observed',0,'${at}',${value},'${at}','${source}','${observation}',0);`;
function world(extra = '') {
  const file = path.join(root, 'w' + Math.random().toString(36).slice(2) + '.sqlite');
  migratedCopy(file);
  const sql = text => {const out = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8'}); if (out.status !== 0) throw new Error(out.stderr);};
  const rows = text => {const out = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8'}); if (out.status !== 0) throw new Error(out.stderr); return out.stdout.trim() ? JSON.parse(out.stdout) : [];};
  sql(filmSql('film:a', 100)
    + `INSERT INTO film_external_id VALUES ('film:a','letterboxd','abcd',1,0,'{"source":"historical_inferred"}');`
    + factSql('fact', 'film:a', 'rating', 4, 'letterboxd:abcd') + factSql('floor', 'film:a', 'rating', 4, 'letterboxd:abcd') + factSql('fact', 'film:a', 'watched', 1, 'letterboxd_export:' + hex('zip'), 'letterboxd_export')
    + viewingSql('film:a', '111', 'abcd')
    + `INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,observation_id,prev_present) VALUES ('h1','film:a','film:a','first_observed',0,'${STAMP}',4,'${STAMP}','letterboxd_films_list','${hex('h1')}',0);`
    + `INSERT INTO personal_lineage (legacy_key,film_id,created_at) VALUES ('lb-abcd','film:a','${STAMP}');`
    + ['A', 'B'].map(stage => `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','open',1,1,'${STAMP}');`).join('') + extra);
  sql(OPEN);
  const env = {BUCKET: {get: async () => null, head: async () => null, put: async () => null, list: async () => ({objects: []})}, DB: d1Standin(file, {maxBinds: 100, exprDepth: 100, compoundSelect: 5}), TMDB_API_READ_ACCESS_TOKEN: 'fixture-token'};
  const state = () => ({
    claims: rows("SELECT film_id,value,provenance_json FROM film_external_id WHERE scheme='letterboxd' ORDER BY film_id"),
    facts: rows('SELECT film_id,kind,value,source_key,observation_id FROM personal_fact ORDER BY film_id,kind'),
    floors: rows('SELECT film_id,kind,value,observation_id FROM personal_floor ORDER BY film_id,kind'),
    history: rows('SELECT event_id,film_id FROM personal_rating_history ORDER BY event_id'),
    viewings: rows('SELECT film_id,viewing_key FROM personal_viewing ORDER BY film_id,viewing_key'),
    lineage: rows('SELECT legacy_key,film_id FROM personal_lineage'),
  });
  return {env, sql, rows, state};
}
const options = {fetchImpl, tools: letterboxdPageTools(), now: () => AT};
const later = () => ({...options, now: () => '2026-12-25T11:00:00.000Z'});

// The film is right: one page request, nothing written.
{
  const w = world(); page('abcd', 100); calls.length = 0;
  const before = w.state();
  assert.deepEqual(await check.checkLetterboxdFilm(w.env, 'film:a', options), {result: 'correct'});
  assert.deepEqual(w.state(), before);
  assert.equal(calls.filter(url => url.includes('boxd.it') || url.includes('letterboxd.com')).length, 2, 'one page: the code and its redirect');
}
// Letterboxd does not answer: nothing written.
{
  const w = world(); site.clear();
  const before = w.state();
  assert.equal((await check.checkLetterboxdFilm(w.env, 'film:a', options)).result, 'unavailable');
  assert.deepEqual(w.state(), before);
}
// Another film: the claim and the marks of the code move; the owner's own mark stays; «Вернуть как было» restores every row.
{
  const w = world(filmSql('film:b', 200) + factSql('fact', 'film:b', 'watched', 1, 'tmdb:200', 'owner', '2027-01-01T00:00:00.000Z')); page('abcd', 200);
  const before = w.state();
  const out = await check.checkLetterboxdFilm(w.env, 'film:a', options);
  assert.equal(out.result, 'fixed'); assert.equal(out.to.filmId, 'film:b'); assert.deepEqual(out.moved, {rating: 4, watched: true, viewings: 1, kept: null, replaced: null});
  const after = w.state();
  assert.deepEqual(after.claims.map(c => c.film_id), ['film:b']);
  assert.deepEqual(after.facts.map(f => [f.film_id, f.kind, f.source_key]), [['film:b', 'rating', 'letterboxd:abcd'], ['film:b', 'watched', 'tmdb:200']]);
  assert.deepEqual(after.floors.map(f => f.film_id), ['film:b']);
  assert.deepEqual(after.viewings, [{film_id: 'film:b', viewing_key: '111'}]);
  assert.equal(after.history[0].film_id, 'film:b'); assert.equal(after.lineage[0].film_id, 'film:b');
  assert.equal((await check.readLetterboxdCheck(w.env, 'film:a')).state, 'moved');
  assert.equal((await check.readLetterboxdCheck(w.env, 'film:b')).state, 'available');
  assert.equal((await check.checkLetterboxdFilm(w.env, 'film:b', later())).result, 'correct');
  // a later Letterboxd read of the code writes on B: it goes back too
  w.sql(`UPDATE personal_floor SET observation_id='${hex('newer scan')}',observed_at='2026-12-26T00:00:00.000Z' WHERE film_id='film:b' AND kind='rating';`);
  const undone = await check.undoLetterboxdCheck(w.env, 'film:a', later());
  assert.equal(undone.result, 'restored'); assert.equal(undone.state, 'available');
  const back = w.state();
  assert.deepEqual(back.claims, before.claims);
  assert.deepEqual(back.facts, before.facts);
  assert.deepEqual(back.floors.map(f => [f.film_id, f.value]), [['film:a', 4]]);
  for (const key of ['history', 'viewings', 'lineage']) assert.deepEqual(back[key], before[key], key);
}
// The right film already holds its own newer rating: that one stays, the moved one is kept aside, and both return on undo.
{
  const w = world(filmSql('film:b', 200) + factSql('fact', 'film:b', 'rating', 2, 'letterboxd_export:' + hex('other'), 'letterboxd_export', '2026-12-20T00:00:00.000Z')); page('abcd', 200);
  // the right film's own history of that export rating: it was there before the move and never leaves it
  w.sql(history('hB', 'film:b', 2, 'letterboxd_export', w.state().facts.find(f => f.film_id === 'film:b').observation_id, '2026-12-20T00:00:00.000Z'));
  const before = w.state();
  const out = await check.checkLetterboxdFilm(w.env, 'film:a', options);
  assert.equal(out.result, 'fixed');
  assert.deepEqual([out.moved.rating, out.moved.kept, out.moved.replaced], [4, 2, null]);
  assert.deepEqual(w.state().facts.filter(f => f.kind === 'rating').map(f => [f.film_id, f.value]), [['film:b', 2]]);
  // a later read of the code writes on B, then is superseded: its event goes back with the undo
  w.sql(history('hLater', 'film:b', 3, 'letterboxd_films_list', hex('later read'), '2026-12-25T10:30:00.000Z'));
  assert.equal((await check.undoLetterboxdCheck(w.env, 'film:a', later())).result, 'restored');
  assert.deepEqual(w.state().facts, before.facts);
  assert.deepEqual(w.state().history, [{event_id: 'h1', film_id: 'film:a'}, {event_id: 'hB', film_id: 'film:b'}, {event_id: 'hLater', film_id: 'film:a'}]);
}
// The right film's own newer rating stays, a later read under the code writes over it, then the move is taken back: the right film gets its own rating again.
{
  const w = world(filmSql('film:b', 200) + factSql('fact', 'film:b', 'rating', 2, 'letterboxd_export:' + hex('other'), 'letterboxd_export', '2026-12-20T00:00:00.000Z')); page('abcd', 200);
  const own = w.state().facts.find(f => f.film_id === 'film:b');
  assert.equal((await check.checkLetterboxdFilm(w.env, 'film:a', options)).result, 'fixed');
  w.sql(`UPDATE personal_fact SET value=3,source='letterboxd_films_list',source_key='letterboxd:abcd',observation_id='${hex('read after')}',observed_at='2026-12-25T10:30:00.000Z',updated_at='2026-12-25T10:30:00.000Z',rev=rev+1 WHERE film_id='film:b' AND kind='rating';`);
  assert.equal((await check.undoLetterboxdCheck(w.env, 'film:a', later())).result, 'restored');
  assert.deepEqual(w.state().facts.filter(f => f.kind === 'rating').map(f => [f.film_id, f.value]), [['film:a', 3], ['film:b', 2]]);
  assert.equal(w.state().facts.find(f => f.film_id === 'film:b').observation_id, own.observation_id);
}
// The card text of a moved removal names no empty rating.
{
  const source = fs.readFileSync('src/admin/film-letterboxd-check-client.js', 'utf8');
  const conflict = new Function(source + ';return adminFilmCheckConflict;')();
  for (const moved of [{rating: null, kept: 2}, {rating: null, replaced: 2}]) {
    const text = conflict(moved);
    assert.match(text, /★★/);
    assert.doesNotMatch(text, /оценку {2}|undefined|null/);
  }
}
// The right film's older rating is set aside, and the answer says so.
{
  const w = world(filmSql('film:b', 200) + factSql('fact', 'film:b', 'rating', 2, 'tmdb:200', 'owner', '2026-11-01T00:00:00.000Z')); page('abcd', 200);
  const out = await check.checkLetterboxdFilm(w.env, 'film:a', options);
  assert.deepEqual([out.moved.rating, out.moved.kept, out.moved.replaced], [4, null, 2]);
}
// The right film is not in the catalog yet: it is admitted, then the marks move. The receiving film already holding another code is refused.
{
  const w = world(); page('abcd', 300);
  const out = await check.checkLetterboxdFilm(w.env, 'film:a', options);
  assert.equal(out.result, 'fixed', JSON.stringify(out));
  assert.equal(w.rows(`SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value='300'`)[0].film_id, out.to.filmId);
  assert.equal(w.state().claims[0].film_id, out.to.filmId);
  assert.equal(out.to.year, 2010, 'a Film without metadata yet is named with the year of the page');
}
{
  const w = world(filmSql('film:b', 200) + `INSERT INTO film_external_id VALUES ('film:b','letterboxd','zzzz',1,0,NULL);`); page('abcd', 200);
  const before = w.state();
  assert.deepEqual(await check.checkLetterboxdFilm(w.env, 'film:a', options), {result: 'unavailable', reason: 'target_has_code'});
  assert.deepEqual(w.state(), before);
}
// The route: the read is open to the page, the write is the owner's only.
{
  const w = world(); calls.length = 0;
  const url = 'https://iptv.test/api/admin/films/film%3Aa/letterboxd-check';
  const read = await worker.fetch(new Request(url), w.env, {waitUntil() {}});
  assert.deepEqual(await read.json(), {state: 'available', lid: 'abcd'});
  const post = headers => worker.fetch(new Request(url, {method: 'POST', headers, body: '{"action":"check"}'}), w.env, {waitUntil() {}});
  assert.equal((await post({})).status, 403);
  assert.equal((await post({Origin: 'https://iptv.test', 'X-IPTV-Admin-Action': 'film_letterboxd_check'})).status, 503, 'unconfigured owner authorization is closed');
  assert.equal(calls.length, 0);
  page('abcd', 100);
  const env = {...w.env, MCP_ACCESS_TEAM_DOMAIN: TEAM, MCP_ACCESS_AUD: 'a1'.repeat(32), ADMIN_ACCESS_AUD: AUD, ADMIN_OWNER_EMAIL: 'owner@example.test'};
  const owner = await worker.fetch(new Request(url, {method: 'POST', headers: {Origin: 'https://iptv.test', 'X-IPTV-Admin-Action': 'film_letterboxd_check', 'Cf-Access-Jwt-Assertion': await jwt()}, body: '{"action":"check"}'}), env, {waitUntil() {}});
  assert.deepEqual(await owner.json(), {result: 'correct'});
}
console.log('film-letterboxd-check: ok');
