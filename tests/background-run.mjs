// ADR 0307: the owner's run-now. Offline scratch sqlite and the built Worker; nothing real is started.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {execFileSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {backgroundHeld, setBackgroundPause} from '../src/background-pause.js';
import {RUN_NOW_PROCESSES, RUN_NOW_TEXT, postersFiringWindow, runNow, scheduledRun} from '../src/background-run.js';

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

// A pause holds the schedule, not the owner: the press runs the path once, hands it the time of the press, and leaves the pause set.
await setBackgroundPause(env, {process: 'epg', paused: true, by: 'owner', at: new Date().toISOString()});
const under = [];
const pressed = await runNow(env, 'epg', {ports: {held: backgroundHeld, run: {epg: async (_env, _now, ownerAt) => { under.push(ownerAt); return {started: false, reason: 'in_progress'}; }}}, now});
assert.deepEqual([pressed.outcome, pressed.paused, under[0]], ['already_running', true, new Date(now).toISOString()]);
assert.match(pressed.text, /Начатый до паузы запуск продолжит работу в течение 15 минут\. Пауза остаётся\.$/);
assert.equal(await backgroundHeld(env, 'epg'), 'process');
assert.equal((await runNow(env, 'predictions', {ports})).outcome, 'external_runner');
assert.equal(await runNow(env, 'monitor', {ports}), null);
assert.equal((await runNow(env, 'posters', {ports: {held: async () => 'unreadable'}})).outcome, 'unavailable');
// a port that throws is a failure, never a success
assert.equal((await runNow(env, 'letterboxd', {ports: {held: async () => null, run: {letterboxd: async () => { throw new Error('x'); }}}, now})).outcome, 'failed');

// A processing instance asleep on the pause: the answer says it continues, not that there is nothing to run.
const woken = await runNow(env, 'producer', {ports: {held: async () => 'process', run: {producer: async () => ({ran: true, reason: 'reconciled', woken: 1})}}, now: Date.now() + 7200000});
assert.equal(woken.outcome, 'already_running');
assert.match(woken.text, /в течение 15 минут/);

// A People or enrichment run still live from before the pause: the press permits the live holder, so it goes on.
{
  const {backgroundPaused, ownerRunEnv} = await import('../src/background-pause.js');
  const {reconcilePerson} = await import('../src/person-enrichment-executor.js');
  const {kick} = await import('../src/catalog-enrichment-workflow.js');
  const liveFile = migrated(110), live = {DB: d1Standin(liveFile)};
  const press = new Date().toISOString(), soon = new Date(Date.now() + 600000).toISOString();
  await setBackgroundPause(live, {process: 'all', paused: true, by: 'owner', at: new Date(Date.now() - 1000).toISOString()});
  const workflow = {create: async () => assert.fail('nothing second is started'), get: async id => ({id})};
  sql(liveFile, `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${press}','owner'); UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2`);
  sql(liveFile, `INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','ce-7','${soon}','${press}') ON CONFLICT(projection) DO UPDATE SET lease_id='ce-7',lease_until='${soon}'`);
  sql(liveFile, `INSERT INTO projection_run (projection,summary_json) VALUES ('catalog_enrichment_run','{"phase":"running","instance":"ce-7","seq":7,"at":"${press}"}') ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json`);
  const enrichmentEnv = ownerRunEnv({...live, CATALOG_ENRICHMENT_WORKFLOW: workflow}, 'CATALOG_ENRICHMENT_WORKFLOW', 'enrichment', {at: press});
  const kicked = await kick(enrichmentEnv, {ownerAt: press});
  assert.equal(kicked.mode, 'running', JSON.stringify(kicked));
  assert.equal(await backgroundPaused(live, 'enrichment', {instanceId: 'ce-7'}), null);
  console.log('background-run live enrichment: ok');
}
// Discovery: a finished day is not a fault; only a real hold is `blocked`.
const answered = async (process, result) => (await runNow({DB: d1Standin(migrated(110))}, process, {ports: {held: async () => null, run: {[process]: async () => result}}, now})).outcome;
const stopped = continuation => answered('discovery', {started: false, reason: 'stopped', continuation});
assert.equal(await stopped({stage: 'complete', reason: null, remainingChunks: 0}), 'already_done');
assert.equal(await stopped({stage: 'idle', reason: 'idle', remainingChunks: 0}), 'nothing_to_do');
assert.equal(await stopped({stage: 'paused', reason: 'interrupted', remainingChunks: 0}), 'blocked');
assert.equal(await stopped({stage: 'paused', reason: 'missing_secret', remainingChunks: 3}), 'blocked');
assert.equal(await stopped(null), 'unavailable');
assert.equal(await answered('discovery', {started: false, reason: 'authority_held'}), 'blocked');

// Posters: «part» only when something was checked.
assert.equal(await answered('posters', {state: 'pending', stop: 'budget', checkedNow: 10}), 'partial');
assert.equal(await answered('posters', {state: 'skipped', stop: 'busy', checkedNow: 0}), 'busy');
assert.equal(await answered('posters', {state: 'skipped', stop: 'cooldown', checkedNow: 0}), 'waiting');
assert.equal(await answered('posters', {state: 'pending', stop: 'error', checkedNow: 0}), 'failed');

// The posters firing holds the claim while it runs, and runs even when the claim is taken; the button stands aside around 03:24 UTC.
const scheduledEnv = {DB: d1Standin(migrated(110))};
const press = () => runNow(scheduledEnv, 'posters', {ports: {held: async () => null, run: {posters: async () => assert.fail('the button ran beside the firing')}}, now: Date.now()});
assert.equal(await scheduledRun(scheduledEnv, 'posters', async () => { assert.equal((await press()).outcome, 'already_running'); return scheduledRun(scheduledEnv, 'posters', async () => 'second'); }), 'second');
const at = time => Date.parse('2026-12-28T' + time + ':00.000Z');
assert.equal(postersFiringWindow(at('02:53')), null);
assert.equal(postersFiringWindow(at('02:54')), at('03:34'));
assert.equal(postersFiringWindow(at('03:33')), at('03:34'));
assert.equal(postersFiringWindow(at('03:35')), null);
assert.match(fs.readFileSync('src/worker.js', 'utf8'), /BackgroundRun\.scheduledRun\(env,'posters',firing\)/);

// A press that finds another writer saves nothing and charges nothing; the firing keeps recording it.
const Weekly = await import('../src/catalog-poster-weekly.js');
let saved = 0;
const store = {BUCKET: {get: async () => null, put: async () => { saved++; return {etag: 'e'}; }}};
globalThis.catalogPosterRun = async () => ({status: 409, payload: {error: 'Resolver is writing the catalog'}});
const manual = await Weekly.run(store, {manual: {budgetMs: 15000}});
assert.deepEqual([manual.state, manual.stop, saved], ['skipped', 'busy', 0]);
assert.equal((await Weekly.run(store)).state, 'pending');
assert.ok(saved > 0);
// the time box: no second batch once it is spent, and no warning Event for it
let batches = 0;
globalThis.catalogPosterRun = async () => { batches++; return {status: 200, payload: {processed: 10, nextCursor: 'c' + batches}}; };
const boxed = await Weekly.run(store, {manual: {budgetMs: 0}});
assert.deepEqual([boxed.state, boxed.stop, boxed.checkedNow, batches], ['pending', 'budget', 10, 1]);
delete globalThis.catalogPosterRun;

// Letterboxd: the press is one attempt; the firing keeps its backoff.
assert.match(fs.readFileSync('src/letterboxd-sync.js', 'utf8'), /if \(!retry \|\| result\.started/);
assert.match(fs.readFileSync('src/admin/background.js', 'utf8'), /retry:false/);

// The built Worker: every port resolves to the real scheduled function, on a migrated database with no Workflow bindings. A wrong module name would answer `exception`.
execFileSync('node', ['build.mjs'], {stdio: 'ignore'});
const bundle = fs.readFileSync('dist/server/index.js', 'utf8').replace(/^export default/m, 'globalThis.worker=').replace(/^export \{[^}]*\};$/m, '').replace(/^export (?=const|function|async|class)/gm, '');
const bucket = {get: async () => null, head: async () => null, put: async () => ({etag: 'e'}), list: async () => ({objects: [], truncated: false}), delete: async () => {}};
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, AbortController, ReadableStream, TransformStream, WritableStream, Blob, TextEncoder, TextDecoder, atob, btoa, crypto: webcrypto, console: {log() {}, warn() {}, error() {}}, setTimeout, clearTimeout, structuredClone,
  fetch: async () => { throw new Error('no outbound request'); }});
vm.runInContext(bundle + '\nidentityOwnerAccess=async()=>({ok:true,by:"owner"});', context);
const scratch = {DB: d1Standin(migrated(110)), BUCKET: bucket, LETTERBOXD_USERNAME: 'example', EPG_XML_URL: 'https://epg.example/x.xml'};
const kept = [];
const post = (body, headers = {}) => context.worker.fetch(new Request('https://x.test/api/admin/background/run', {method: 'POST', body: JSON.stringify(body), headers: {Origin: 'https://x.test', 'X-IPTV-Admin-Action': 'background_run', 'Content-Type': 'application/json', ...headers}}), scratch, {waitUntil: work => kept.push(work)});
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
// The same eight under «Остановить всё»: none is refused for the pause, and the pause stays.
const stoppedAll = {...scratch, DB: d1Standin(migrated(110))};
await setBackgroundPause(stoppedAll, {process: 'all', paused: true, by: 'owner', at: new Date(Date.now() - 1000).toISOString()});
for (const process of RUN_NOW_PROCESSES) {
  const body = JSON.parse(await (await context.worker.fetch(new Request('https://x.test/api/admin/background/run', {method: 'POST', body: JSON.stringify({process}), headers: {Origin: 'https://x.test', 'X-IPTV-Admin-Action': 'background_run', 'Content-Type': 'application/json'}}), stoppedAll, {waitUntil() {}})).text());
  assert.equal(body.paused, true, process);
  assert.notEqual(body.outcome, 'paused', process);
  assert.notEqual(body.reason, 'exception', process);
}
assert.equal(await backgroundHeld(stoppedAll, 'epg'), 'all');
assert.ok(kept.length >= RUN_NOW_PROCESSES.length, 'every started pass is handed to waitUntil');
const view = JSON.parse(await (await context.worker.fetch(new Request('https://x.test/api/admin/background'), scratch, {waitUntil() {}})).text());
assert.equal(view.runNow.predictions.available, false);
assert.equal(view.runNow.epg.available, true);
console.log('background-run: ok');
