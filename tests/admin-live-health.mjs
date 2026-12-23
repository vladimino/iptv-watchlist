// AIR-1028 / ADR 0273 slice S6: programme Health as a live read. `adminHealthRoute` of the BUILT Worker bundle over the real migration chain: the Film facts, the unevaluated metadata age, claims,
// members without a Film, the publication time of the run and typed refusals. The snapshot loader is a counting stand-in: Health may not call it. Offline only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {world, canonize, exec, counting, q, AT} from './support/person-search-fixture.mjs';

let built = fs.readFileSync(workerBundle().index, 'utf8');
// The mutation check (tests/admin-live-health-mutation.mjs) replaces one rule of the built text.
if (process.env.ADMIN_LIVE_HEALTH_MUTATION) {
  const [from, to] = JSON.parse(process.env.ADMIN_LIVE_HEALTH_MUTATION);
  assert.equal(built.split(from).length, 2, 'the mutation text must occur exactly once in the bundle: ' + from);
  built = built.replace(from, () => to);
}
const script = built.replace(/^export default /m, 'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__route=adminHealthRoute;';
let snapshotLoads = 0;
const context = vm.createContext({console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, ReadableStream, fetch: async () => { throw new Error('no network'); }, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone,
  __loads: () => { snapshotLoads++; }});
vm.runInContext(script, context, {filename: 'admin-live-health.js'});
// The view index and the profile are the predictions domain's own reads (ADR 0245), covered by tests/admin-health-api.mjs: here the index is empty.
vm.runInContext('adminLoadSnapshot=async()=>{__loads();throw new Error("snapshot stub")};derivedViewIndex=async()=>({});viewIndexD1Version=async()=>"d1:test";PredictionD1.routeRead=async()=>({handled:true,value:null});PredictionD1.predictionMutableKey=()=>true;PredictionComputedDiagnostics.readerFor=()=>({operation:({legacy})=>legacy()});', context);

const file = world();
const film = (id, original) => `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(original)},${q(AT)});`;
const claim = (id, scheme, value, trusted = 1, conflicting = 0) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`;
const metadata = (id, synopsis, peopleVersion) => `INSERT INTO film_metadata (film_id,schema_version,year,synopsis,genres_json,people_version,payload_json,updated_at) VALUES (${q(id)},1,2000,${synopsis === null ? 'NULL' : q(synopsis)},'["Drama"]',${peopleVersion ?? 'NULL'},'{}','2020-01-01T00:00:00.000Z');`;
const state = (id, status) => `INSERT INTO catalog_enrichment_state (film_id,part,source,status,due_since,updated_at) VALUES (${q(id)},'core','tmdb',${q(status)},${q(AT)},${q(AT)});`;
const credit = id => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:director/x','director/x',1,${q(AT)});INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:director/x','person:director/x','letterboxd',${q(AT)},${q(AT)});INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES (${q(id)},'person:director/x','person:director/x','director','legacy',0,${q(AT)});`;
const member = (key, extra = '') => film('film:' + key, key + ' original') + claim('film:' + key, 'letterboxd', key) + extra;
exec(file, [
  member('a-full', metadata('film:a-full', 'S', 1) + claim('film:a-full', 'tmdb', '1')),
  member('b-credits', metadata('film:b-credits', 'S', null) + credit('film:b-credits')), // no format stamp, canonical credits: complete
  member('c-partial', metadata('film:c-partial', 'S', null)),
  member('d-nosynopsis', metadata('film:d-nosynopsis', null, 1)),
  member('e-missing'),
  member('f-failed', metadata('film:f-failed', 'S', 1) + state('film:f-failed', 'needs_attention')),
  member('g-conflict', metadata('film:g-conflict', 'S', 1) + claim('film:g-conflict', 'tmdb', '2', 0, 1)),
  film('film:tmdb-only', 'Only TMDB') + claim('film:tmdb-only', 'tmdb', '9') + metadata('film:tmdb-only', 'S', 1),
].join('\n'));
const MEMBERS = ['a-full', 'b-credits', 'c-partial', 'd-nosynopsis', 'e-missing', 'f-failed', 'g-conflict', 'ghost', 'tmdb_9'];
const PUBLISHED = new Date(Date.now() - 3600000).toISOString();
exec(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run1','published',${q(PUBLISHED)},'x',${q(AT)});`
  + MEMBERS.map((key, i) => `INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run1','programme',${i},${q(key)});`).join('')
  + `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run1',generation=1 WHERE id=1;`);
exec(file, "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;");
canonize(file);

const access = counting(file);
const env = {...access.env, BUCKET: {get: async () => null}};
const call = async (path = '/api/admin/health') => {
  const url = new URL('https://admin.test' + path);
  const response = await context.__route(new context.Request(url), env, url);
  return {status: response.status, body: await response.json()};
};

const {status, body} = await call();
assert.equal(status, 200, JSON.stringify(body));
assert.equal(snapshotLoads, 0, 'Health reads no snapshot');
assert.ok(!access.seen.statements.some(text => /published_epg_document/.test(text)), 'no programme document');
assert.deepEqual([body.pin, body.snapshot, body.filmRead.runId, body.health.published.publishedAt], [undefined, undefined, 'run1', PUBLISHED]);
assert.equal(body.health.scope.subjects.films, MEMBERS.length, 'every member is a subject, mapped or not');
const groups = (subsystem, reason) => body.health.groups.filter(group => group.subsystem === subsystem && (!reason || group.reason === reason));
const sample = (subsystem, reason) => { const found = groups(subsystem, reason); assert.equal(found.length, 1, subsystem + ' ' + reason + ' ' + JSON.stringify(body.health.groups.map(group => group.key))); return [...found[0].sample].sort(); };
assert.deepEqual(sample('metadata', 'metadata_partial'), ['film:c-partial', 'film:d-nosynopsis']);
assert.deepEqual(sample('metadata', 'metadata_missing'), ['film:e-missing']);
assert.deepEqual(sample('metadata', 'terminal_without_resolution'), ['film:f-failed']);
assert.equal(groups('metadata', 'metadata_stale').length, 0, 'an old row is not judged stale');
assert.deepEqual(sample('metadata', 'metadata_age_unknown'), ['metadata']);
assert.equal(body.health.subsystems.metadata.status, 'attention');
assert.deepEqual(sample('identity', 'identity_conflict'), ['film:g-conflict']);
assert.deepEqual(body.health.groups.filter(group => group.subsystem === 'identity' && group.reason !== 'identity_conflict').flatMap(group => group.sample).sort(), ['film:tmdb-only', 'member:ghost'],
  'a member without a Film and a Film without a Letterboxd claim are unresolved; a Letterboxd Film kept without TMDB is not an issue');
const ghost = body.health.groups.find(group => group.sample.includes('member:ghost'));
assert.equal(ghost.sampleKeys[ghost.sample.indexOf('member:ghost')], 'ghost', 'the card link keeps the stored member key');

// The metadata subsystem is never clear, even when every row is complete.
exec(file, "DELETE FROM published_epg_member WHERE film_id NOT IN ('a-full','b-credits');");
const whole = (await call('/api/admin/health?pin=of-an-older-page')).body;
assert.deepEqual(whole.health.groups.filter(group => group.subsystem === 'metadata').map(group => group.reason), ['metadata_age_unknown']);
assert.equal(whole.health.subsystems.metadata.status, 'attention');
assert.equal(whole.health.subsystems.localization.status, 'clear');

// What could not be read is unknown, never clear.
exec(file, "UPDATE owner_review_authority SET mode='r2' WHERE id=1;");
const unreadable = (await call()).body;
assert.deepEqual([unreadable.health.subsystems.localization.status, unreadable.health.subsystems.localization.evidence], ['unknown', 'unreadable']);
exec(file, "UPDATE owner_review_authority SET mode='d1' WHERE id=1;");
exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;");
const held = await call();
assert.deepEqual([held.status, held.body.reason], [503, 'film_person_held']);
assert.equal(access.stats.written, 0, 'every read above wrote nothing');
assert.ok(access.seen.statements.every(text => /^\s*(SELECT|WITH)/i.test(text)), 'only SELECT statements reach the database');
console.log('admin-live-health: ok');
