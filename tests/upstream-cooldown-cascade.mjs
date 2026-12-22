import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-951 stage 1 (cascade regression): ONE challenged Letterboxd Diary page writes the shared `letterboxd` cooldown (ADR 0211 decision 5, ADR 0207 decision 7) and the independent
// Watchlist scan is then SKIPPED without any request of its own. This test records the causal chain and the observable difference between a skip, a real 429 and a stale snapshot;
// the end-to-end chain through the real Diary entry point and the real Watchlist phase/slot is tests/letterboxd-sync-cooldown-cascade.mjs; this file is the low-level characterization of the coordinator + `getHTML`/`fetch` boundaries (a `getHTML` 200 is not a validated Watchlist snapshot) and it is a CHARACTERIZATION of today's contract (one scope for letterboxd.com and boxd.it), not a claim that the cascade is right. A corrective design must change these assertions explicitly.
// Offline only: sqlite D1 stand-in, scripted fetch, no network, no production, no cooldown bypass.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

const NOW = Date.now();
let sent = [], answer = () => new Response('', {status: 200});
const context = vm.createContext({Response, Request, URL, URLSearchParams, Date, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, AbortSignal, crypto: webcrypto, console: {...console, log() {}},
  setTimeout: fn => (fn(), 0), clearTimeout() {}, fetch: async (url, init) => {sent.push(String(url)); return answer(String(url), init);}});
const load = (text, name) => vm.runInContext(text, context, {filename: name});
load(fs.readFileSync('src/domain/film-person.js', 'utf8'), 'film-person');
load(scoped('src/upstream-cooldown.js', 'UpstreamCooldown'), 'upstream-cooldown');
load(fs.readFileSync('src/sources.js', 'utf8'), 'sources');
const run = code => vm.runInContext(code, context);
const rows = file => sql(file, 'SELECT scope, until_at, reason, set_by FROM upstream_cooldown ORDER BY scope');
const challenge = () => new Response('<html><title>Just a moment...</title></html>', {status: 403, headers: {'cf-mitigated': 'challenge'}});
const DIARY = 'https://letterboxd.com/demo/films/diary/page/1/', WATCHLIST = 'https://letterboxd.com/demo/watchlist/page/1/', SHORT = 'https://boxd.it/abc';
const watchlist = await import('../src/letterboxd-sync-watchlist.js');
const setup = mode => {
  const file = migrated();
  sql(file, `INSERT INTO upstream_coordination (id, mode, revision, updated_at) VALUES (1, '${mode}', 1, ${NOW})`);
  context.env = {DB: d1Standin(file)};
  sent = [];
  return file;
};

for (const mode of ['enforce', 'observe', 'off']) {
  const file = setup(mode);
  // 1. the Diary page is challenged: the Diary caller (its own coordinator) records the challenge into the shared scope
  answer = () => challenge();
  const diary = run("upstreamCoordinator(env,'letterboxd-diary')");
  const response = await diary.guard(fetch)(DIARY, {});
  assert.equal(response.status, 403);
  const signal = await diary.after('letterboxd', {status: 403, headers: response.headers, html: ''});
  if (mode === 'off') {
    assert.equal(signal, null, 'off records nothing');
    assert.deepEqual(rows(file), []);
  } else {
    assert.equal(signal.reason, 'challenge');
    assert.deepEqual(rows(file).map(r => [r.scope, r.reason, r.set_by]), [['letterboxd', 'challenge', 'letterboxd-diary']], 'one row for the whole letterboxd scope, written by the Diary');
  }
  // 2. the Watchlist scan (an independent resource) asks for ITS page with its own coordinator
  sent = []; answer = () => new Response('<html>watchlist</html>', {status: 200});
  context.coordination = run("upstreamCoordinator(env,'letterboxd-watchlist-scan')");
  const out = await run(`getHTML('${WATCHLIST}',coordination).then(()=>({page:true}),e=>({code:e.code,until:e.until,message:e.message}))`);
  if (mode === 'enforce') {
    assert.equal(out.code, 'upstream_cooldown', 'TODAY the Watchlist is skipped because of the Diary challenge');
    assert.equal(out.until, rows(file)[0].until_at, 'the skip ends when the Diary challenge cooldown ends'); assert.equal(rows(file)[0].reason, 'challenge', 'the cause stays only in the cooldown row, the Watchlist error carries none');
    assert.deepEqual(sent, [], 'the skip sends no Watchlist request, so nothing was observed about the Watchlist itself');
    // the Sync phase reports the skip as the same non-charging outcome as a real 429, distinguishable only by `reason`
    assert.deepEqual(watchlist.classifyScanFailure(Object.assign(new Error(out.message), {code: out.code})), {outcome: 'rate_limited', reason: 'upstream_cooldown'});
    // a boxd.it short link is in the same scope: the Catalog Enrichment boundary (`coordinator.fetch`, src/catalog-enrichment-sources.js) is skipped with zero invocations, while TMDB and Wikidata through
    // the same kind of coordinator are NOT (a Letterboxd cooldown never blocks another scope)
    const coordinator = run("upstreamCoordinator(env,'catalog-enrichment')");
    let invoked = [];
    const impl = async url => {invoked.push(String(url)); return new Response('{}', {status: 200});};
    const skip = await coordinator.fetch(impl, SHORT, {}).then(() => 'sent', e => e.code);
    assert.equal(skip, 'upstream_cooldown'); assert.deepEqual(invoked, []);
    for (const other of ['https://api.themoviedb.org/3/movie/1', 'https://query.wikidata.org/sparql']) {
      assert.equal(await run("upstreamCoordinator(env,'x')").fetch(impl, other, {}).then(() => 'sent', e => e.code), 'sent', other);
    }
    assert.equal(invoked.length, 2);
  } else {
    assert.equal(out.page, true, mode + ' never skips'); assert.equal(out.code, undefined);
    assert.equal(sent.length, 1);
  }
}

// 3. the Watchlist request that WAS sent and got a real 429 is a different fact from a skip: it sends one request, reports `http_429` and writes its own cooldown
{
  const file = setup('enforce');
  answer = () => new Response('', {status: 429, headers: {'Retry-After': '90'}});
  context.coordination = run("upstreamCoordinator(env,'letterboxd-watchlist-scan')");
  const failure = await run(`getHTML('${WATCHLIST}',coordination).then(()=>null,e=>({code:e.code,message:e.message}))`);
  assert.match(failure.message, /^Source HTTP 429/); assert.equal(sent.length, 1);
  assert.deepEqual(watchlist.classifyScanFailure(Object.assign(new Error(failure.message), {code: failure.code})), {outcome: 'rate_limited', reason: 'http_429'});
  assert.deepEqual(rows(file).map(r => [r.scope, r.reason, r.set_by]), [['letterboxd', 'rate_limited', 'letterboxd-watchlist-scan']]);
}

console.log('upstream-cooldown-cascade: ok');
