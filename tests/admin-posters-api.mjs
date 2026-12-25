// The `posters` view of the MCP tool admin_inventory (AIR-816): the canonical poster coverage over the real migration chain, through the real derivation and the real route source. It reads D1 only, writes
// nothing, calls nobody, and answers `null` with a problem code when a fact is unreadable. The classes themselves are proven in tests/canonical-poster-read.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as CanonicalPosterRead from '../src/canonical-poster-read.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-admin-posters-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const file = path.join(root, 'db.sqlite');
const exec = text => assert.equal(sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}).status, 0, text.slice(0, 160));
exec(fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort().map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
const T = '2026-12-22T00:00:00.000Z';
const film = id => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'T','${T}');`;
const meta = (id, poster) => `INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('${id}',1,1999,100,'S',${poster === null ? 'NULL' : `'${poster}'`},'https://e.test','[]','{}','${T}');`;
exec(film('film:shown') + meta('film:shown', 'https://image.test/a.jpg') + film('film:http') + meta('film:http', 'http://image.test/a.jpg')
  + Array.from({length: 12}, (_, index) => film('film:bare' + String(index).padStart(2, '0'))).join('')
  + "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;");

const source = fs.readFileSync('src/admin/posters.js', 'utf8');
assert.doesNotMatch(source, /BUCKET|\.prepare\(|\bfetch\(|waitUntil|discovery_admission'|Lease\(/, 'the route has no store, network or lease of its own');
assert.doesNotMatch(fs.readFileSync('src/worker.js', 'utf8'), /\/api\/admin\/posters/, 'no HTTP route: the handler answers the MCP view only');
let titleReader = async (env, ids) => ({titles: new Map(ids.map(id => [id, id === 'film:http' ? {value: ' Название ', tier: 'owner'} : id === 'film:bare00' ? {value: 'Спор', tier: 'owner_conflict'} : {value: null, tier: 'none'}]))});
const context = vm.createContext({Response, Date, Map, Object, CanonicalPosterRead, canonicalDisplayTitles: (env, ids) => titleReader(env, ids),
  json: (body, status = 200) => new Response(JSON.stringify(body), {status}), adminError: (error, status) => new Response(JSON.stringify({error}), {status})});
vm.runInContext(source + ';globalThis.route=adminPostersRoute;', context);
const bucket = new Proxy({}, {get() {throw new Error('no R2 on this route');}});
const get = async (env, method = 'GET') => {const response = await context.route(new Request('https://iptv.example/api/admin/posters', {method}), {BUCKET: bucket, ...env}); return {status: response.status, body: await response.json()};};

const before = fs.readFileSync(file), seen = [];
let r = await get({DB: d1Standin(file, {onQuery: sql => seen.push(sql)})});
assert.equal(r.status, 200);
assert.deepEqual([r.body.schemaVersion, r.body.contract, r.body.complete, r.body.problems], [2, 'canonical-poster-coverage/v1', true, []]);
assert.deepEqual([r.body.films, r.body.withPoster, r.body.withoutPoster, r.body.awaitingCore, r.body.noPosterAtSource, r.body.unproved], [14, 1, 13, 12, 0, 1]);
assert.deepEqual(r.body.reasons, {awaitingCore: {not_registered: 12}, noPosterAtSource: {}, unproved: {value_not_displayable: 1}});
assert.equal(r.body.sample.awaitingCore.length, 10, 'a bounded sample, the count is whole');
assert.deepEqual(r.body.sample.unproved, [{filmId: 'film:http', reason: 'value_not_displayable', title: 'Название'}]);
assert.equal(r.body.sample.awaitingCore[0].title, null, 'a title conflict shows no chosen title');
assert.ok(Number.isFinite(Date.parse(r.body.observedAt)));
for (const sql of seen) assert.match(sql, /^\s*SELECT\b/i);
assert.deepEqual(fs.readFileSync(file), before, 'the read writes nothing');

titleReader = async () => {throw new Error('titles');};
r = await get({DB: d1Standin(file)});
assert.deepEqual([r.status, r.body.films, r.body.sample.unproved[0].title], [200, 14, null], 'unread titles do not hide the numbers');

// Unknown is never zero.
const numbers = body => [body.films, body.withPoster, body.withoutPoster, body.awaitingCore, body.noPosterAtSource, body.unproved];
for (const [label, env, problem] of [
  ['no database', {}, 'storage_unavailable'],
  ['a failed fact', {DB: d1Standin(file, {rewrite: sql => sql.includes("part='core'") ? 'SELECT x FROM missing_table' : sql})}, 'facts_unreadable'],
  ['a failed total', {DB: d1Standin(file, {rewrite: sql => sql.includes('with_poster') ? 'SELECT x FROM missing_table' : sql})}, 'facts_unreadable'],
]) {
  r = await get(env);
  assert.deepEqual([r.status, r.body.complete, r.body.problems], [200, false, [problem]], label);
  assert.deepEqual(numbers(r.body), Array(6).fill(null), label);
  assert.deepEqual(r.body.sample, {awaitingCore: [], noPosterAtSource: [], unproved: []}, label);
}
for (const method of ['POST', 'PUT', 'DELETE']) {r = await get({}, method); assert.deepEqual([r.status, r.body.error], [405, 'method_not_allowed'], method);}
delete context.CanonicalPosterRead;
r = await get({DB: d1Standin(file)});
assert.deepEqual([r.status, r.body.error], [503, 'storage_unavailable'], 'an unbundled reader is an error, not an empty catalogue');

console.log('Admin posters API: canonical coverage from D1, bounded titled samples, unknown-not-zero for an absent database and a failed fact, no R2, no write, GET only');
