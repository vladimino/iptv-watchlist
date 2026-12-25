// ADR 0307: the owner's run-now. Offline scratch sqlite and the built Worker; nothing real is started.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {execFileSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {backgroundHeld, setBackgroundPause} from '../src/background-pause.js';
import {RUN_NOW_PROCESSES, RUN_NOW_TEXT, runNow} from '../src/background-run.js';

const file = migrated(110), env = {DB: d1Standin(file)};
let calls = 0, release;
const ports = {held: backgroundHeld, run: {producer: async () => { calls++; await new Promise(resolve => { release = resolve; }); return {ran: true, reason: 'launch', launched: 1}; }}};
const now = Date.now();

// One press runs the path once; a second press while it runs, and one right after it, run nothing.
const first = runNow(env, 'producer', {ports, now});
while (!release) await new Promise(resolve => setImmediate(resolve));
assert.equal((await runNow(env, 'producer', {ports, now})).outcome, 'already_running');
release();
assert.equal((await first).outcome, 'started');
const again = await runNow(env, 'producer', {ports, now: Date.now()});
assert.equal(again.outcome, 'just_ran');
assert.ok(Date.parse(again.until) > Date.now());
assert.equal(calls, 1);
assert.equal(sql(file, "SELECT outcome FROM projection_run WHERE projection='owner_run:producer'")[0].outcome, 'started');
release = null;
const later = runNow(env, 'producer', {ports, now: Date.now() + 3600000});
while (!release) await new Promise(resolve => setImmediate(resolve));
release();
assert.equal((await later).outcome, 'started', 'the interval ends');

// The pause holds the button too, before anything is claimed.
await setBackgroundPause(env, {process: 'epg', paused: true, by: 'owner', at: new Date().toISOString()});
assert.deepEqual([(await runNow(env, 'epg', {ports, now})).outcome, sql(file, "SELECT COUNT(*) AS n FROM projection_run WHERE projection='owner_run:epg'")[0].n], ['paused', 0]);
assert.equal((await runNow(env, 'predictions', {ports})).outcome, 'external_runner');
assert.equal(await runNow(env, 'monitor', {ports}), null);
assert.equal((await runNow(env, 'posters', {ports: {held: async () => 'unreadable'}})).outcome, 'unavailable');
// a port that throws is a failure, never a success
assert.equal((await runNow(env, 'letterboxd', {ports: {held: async () => null, run: {letterboxd: async () => { throw new Error('x'); }}}, now})).outcome, 'failed');

// The built Worker: every port resolves to the real scheduled function, on a migrated database with no Workflow bindings. A wrong module name would answer `exception`.
execFileSync('node', ['build.mjs'], {stdio: 'ignore'});
const bundle = fs.readFileSync('dist/server/index.js', 'utf8').replace(/^export default/m, 'globalThis.worker=').replace(/^export \{[^}]*\};$/m, '').replace(/^export (?=const|function|async|class)/gm, '');
const bucket = {get: async () => null, head: async () => null, put: async () => ({etag: 'e'}), list: async () => ({objects: [], truncated: false}), delete: async () => {}};
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, AbortController, ReadableStream, TransformStream, WritableStream, Blob, TextEncoder, TextDecoder, atob, btoa, crypto: webcrypto, console: {log() {}, warn() {}, error() {}}, setTimeout, clearTimeout, structuredClone,
  fetch: async () => { throw new Error('no outbound request'); }});
vm.runInContext(bundle + '\nidentityOwnerAccess=async()=>({ok:true,by:"owner"});', context);
const scratch = {DB: d1Standin(migrated(110)), BUCKET: bucket, LETTERBOXD_USERNAME: 'example', EPG_XML_URL: 'https://epg.example/x.xml'};
const post = (body, headers = {}) => context.worker.fetch(new Request('https://x.test/api/admin/background/run', {method: 'POST', body: JSON.stringify(body), headers: {Origin: 'https://x.test', 'X-IPTV-Admin-Action': 'background_run', 'Content-Type': 'application/json', ...headers}}), scratch, {waitUntil() {}});
assert.equal((await post({process: 'epg'}, {Origin: 'https://other.test'})).status, 403);
assert.equal((await post({process: 'epg'}, {'X-IPTV-Admin-Action': 'x'})).status, 403);
assert.equal((await post({process: 'monitor'})).status, 400);
assert.equal((await post({process: 'epg', force: true})).status, 400);
const seen = {};
for (const process of RUN_NOW_PROCESSES) {
  const response = await post({process});
  assert.equal(response.status, 200, process);
  const body = JSON.parse(await response.text());
  assert.notEqual(body.reason, 'exception', process);
  assert.equal(body.text, RUN_NOW_TEXT[body.outcome], process);
  seen[process] = body.outcome + (body.reason ? ':' + body.reason : '');
}
globalThis.console.log(JSON.stringify(seen));
const view = JSON.parse(await (await context.worker.fetch(new Request('https://x.test/api/admin/background'), scratch, {waitUntil() {}})).text());
assert.equal(view.runNow.predictions.available, false);
assert.equal(view.runNow.epg.available, true);
console.log('background-run: ok');
