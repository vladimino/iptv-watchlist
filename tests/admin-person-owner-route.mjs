// AIR-982 S6a: the owner editor over the REAL Admin write route (src/admin/person-name-route.js, run in a vm as the Worker bundle runs it), the real owner command module, the real writers and the real migration chain.
// Proves: preview and confirm are POST only with the Origin and action headers, scope gated, canonical mode only, input strict, typed refusals with their statuses, preview writes nothing, confirm is digest bound and
// idempotent, the legacy snapshot name POST is retired with a typed 409 in every mode, and no provider or object storage is touched. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {ownerWorld, TA, TD, LA, IMDB, rows, rev, writeEnv, exec} from './support/person-owner-fixture.mjs';
import {d1Standin} from './d1-standin.mjs';
import {counting} from './support/person-search-fixture.mjs';
import * as Preview from '../src/canonical-person-owner-preview.js';
import * as Editor from '../src/canonical-person-owner-editor.js';

const file = await ownerWorld({index: true});
const bucket = new Proxy({}, {get() { throw new Error('object storage must not be touched'); }});
let scope = true, network = 0, now = '2026-12-22T09:00:00.000Z';
const probe = counting(file);
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, Date, Intl, Map, Set, JSON, Promise, Object, Array, Number, String, Error, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console,
  json: (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}}),
  fetch: () => { network += 1; throw new Error('network must not be touched'); },
  PersonEnrichmentLane: {scopeOn: async () => (scope === 'throws' ? (() => { throw Object.assign(new Error('x'), {code: 'film_person_unavailable'}); })() : scope)},
  CanonicalPersonOwnerPreview: Preview, CanonicalPersonOwnerEditor: Editor});
for (const f of ['src/admin/read.js', 'src/admin/owner-reviews.js', 'src/admin/person-name-route.js']) vm.runInContext(fs.readFileSync(f, 'utf8'), context);
const route = vm.runInContext('adminPersonNameRoute', context);
const post = async (personId, body, {headers = {}, method = 'POST', origin = 'https://admin.test', raw = null, env = probe.env} = {}) => {
  const url = new URL('/api/admin/people/' + encodeURIComponent(personId) + '/name-review', 'https://admin.test');
  const init = {method, headers: {Origin: origin, 'X-IPTV-Admin-Action': 'person_name_review', 'Content-Type': 'application/json', ...headers}, ...(method === 'POST' ? {body: raw ?? JSON.stringify(body)} : {})};
  const response = await route(new Request(url, init), {...env, BUCKET: bucket}, url);
  return {status: response.status, body: await response.json()};
};
const input = over => ({action: 'prefer', personId: TA, revision: rev(file, TA), value: 'Клинт Иствуд', ...over});
const preview = (over, o) => post(TA, {personId: TA, ownerPreview: input(over)}, o);
const confirm = (shown, digest, o) => post(TA, {personId: TA, ownerConfirm: {input: shown, digest}}, o);
const state = () => JSON.stringify(rows(file, 'SELECT kind,id,revision FROM canonical_revision ORDER BY 1,2')) + rows(file, 'SELECT COUNT(*) n FROM person_alias')[0].n + rows(file, 'SELECT COUNT(*) n FROM person_dimension')[0].n + rows(file, 'SELECT COUNT(*) n FROM owner_review_entry')[0].n;

// 1. the transport: POST only, same origin, the action header, JSON
assert.equal((await preview({}, {method: 'GET'})).status, 405);
assert.equal((await preview({}, {origin: 'https://evil.test'})).status, 403);
assert.equal((await preview({}, {headers: {'X-IPTV-Admin-Action': 'other'}})).status, 403);
assert.equal((await preview({}, {headers: {'Content-Type': 'text/plain'}})).status, 400);

// 2. the scope gate: nothing is read or written while the scope is off
{
  scope = false;
  const before = state();
  const answer = await preview({});
  assert.deepEqual([answer.status, answer.body.error], [409, 'scope_off']);
  assert.equal((await confirm(input(), '0'.repeat(64))).body.error, 'scope_off');
  scope = 'throws';
  assert.equal((await preview({})).status, 503);
  scope = true;
  assert.equal(state(), before);
}

// 3. input is strict
for (const bad of [{ownerPreview: input(), extra: 1}, {ownerPreview: {...input(), personId: TD}}, {ownerPreview: []}, {ownerPreview: {...input(), value: ''}}, {ownerPreview: {...input(), mystery: 1}},
  {ownerConfirm: {input: input()}}, {ownerConfirm: {input: input(), digest: 'x', extra: 1}}, {ownerPreview: input(), ownerConfirm: {input: input(), digest: 'x'}}]) {
  const answer = await post(TA, {personId: TA, ...bad});
  assert.equal(answer.status, 400, JSON.stringify(bad));
  assert.equal(answer.body.error, 'person_owner_input_invalid');
}
assert.equal((await post(TA, {personId: TA, ownerConfirm: {input: input(), digest: 'x'}})).body.error, 'person_preview_digest_invalid');
assert.equal((await post(TA, {personId: TD, ownerPreview: input()})).status, 400, 'the path Person and the body Person must be the same');

// 4. the preview writes nothing; the confirmation is digest bound
{
  const before = state();
  probe.stats.written = 0;
  const shown = input();
  const answer = await preview({});
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.preview.contract, 'person-owner-preview/1');
  assert.equal(probe.stats.written, 0);
  assert.equal(state(), before);
  assert.equal((await confirm(shown, '0'.repeat(64))).status, 409);
  assert.equal((await confirm(shown, '0'.repeat(64))).body.error, 'person_preview_digest_mismatch');
  assert.equal(state(), before, 'a refused confirmation writes nothing');
  const done = await confirm(shown, answer.body.preview.digest);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.result.state, 'applied');
  const replay = await confirm(shown, answer.body.preview.digest);
  assert.deepEqual([replay.status, replay.body.result.state], [200, 'replayed'], 'the same command again is a replay');
  const stale = await preview({revision: shown.revision});
  assert.deepEqual([stale.status, stale.body.error], [409, 'person_owner_decision_stale'], 'a revision the owner no longer sees is stale (409)');
  assert.deepEqual([(await preview({})).status, (await preview({})).body.error], [409, 'person_owner_already_effective']);
}

// 5. key row and detach through the same two steps
{
  const shown = input({action: 'reject', value: undefined, recordId: TD, scheme: 'imdb_nm', ...{value: IMDB}});
  const answer = await post(TA, {personId: TA, ownerPreview: shown});
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal((await post(TA, {personId: TA, ownerConfirm: {input: shown, digest: answer.body.preview.digest}})).body.result.state, 'applied');
  assert.equal(rows(file, `SELECT conflicting FROM person_record_external_id WHERE record_id='${TD}' AND scheme='imdb_nm'`)[0].conflicting, 1);
  const native = await post(TA, {personId: TA, ownerPreview: input({action: 'reject', recordId: LA, scheme: 'letterboxd_person', value: 'clint-eastwood'})});
  assert.deepEqual([native.status, native.body.error], [409, 'person_native_key_fixed']);
  const detach = await post(TA, {personId: TA, ownerPreview: {action: 'detach', personId: TA, revision: rev(file, TA), recordIds: [LA]}});
  assert.equal(detach.status, 200, JSON.stringify(detach.body));
  assert.equal(detach.body.preview.bound.state, 'checked');
}

// 6. canonical mode only; the legacy snapshot name POST is retired in every authority mode
{
  const retired = await post(TA, {personId: TA, nameReview: {}});
  assert.deepEqual([retired.status, retired.body.error], [409, 'name_review_snapshot_retired']);
  const legacy = await ownerWorld({index: false, canonical: false});
  const answer = await post(TA, {personId: TA, ownerPreview: {action: 'prefer', personId: TA, revision: 0, value: 'Клинт'}}, {env: writeEnv(legacy)});
  assert.deepEqual([answer.status, answer.body.error], [409, 'person_authority_legacy']);
  const old = await post(TA, {personId: TA, mode: 'preferred'}, {env: writeEnv(legacy)});
  assert.deepEqual([old.status, old.body.error], [409, 'name_review_snapshot_retired'], 'the programme-record command is retired in every authority mode (AIR-1032)');
}
assert.equal(network, 0, 'no network');
// 13. an authority fence inside the write window is its own typed 409 (film_person_fence), never the stale-revision answer and never a 500; nothing is written
{
  const world = await ownerWorld({index: true});
  const plain = writeEnv(world);
  const shown = {action: 'prefer', personId: TA, revision: rev(world, TA), value: 'Клинт Иствуд'};
  const shownPreview = await post(TA, {personId: TA, ownerPreview: shown}, {env: plain});
  assert.equal(shownPreview.status, 200, JSON.stringify(shownPreview.body));
  let moved = false;
  const env = {DB: d1Standin(world, {onBatch: async () => { if (moved) return; moved = true; exec(world, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;"); }})};
  const before = rows(world, "SELECT COUNT(*) n FROM person_dimension WHERE authority='owner'")[0].n;
  const answer = await confirm(shown, shownPreview.body.preview.digest, {env});
  assert.equal(moved, true);
  assert.deepEqual([answer.status, answer.body.error], [409, 'film_person_fence']);
  assert.equal(rows(world, "SELECT COUNT(*) n FROM person_dimension WHERE authority='owner'")[0].n, before, 'nothing was written');
}

console.log('admin-person-owner-route: ok');
