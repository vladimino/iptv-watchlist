// AIR-697 second slice. The BUNDLED Worker (dist/server/index.js, built here) runs whole Letterboxd Sync slots on the full migration chain with the authorities OPEN as in production: Film/Person d1/open,
// Letterboxd admission d1, Watchlist d1, Ratings d1. The identity resolver, the canonical writer, the receipts and the membership reconciliation are the real ones; only the network is a deterministic
// fixture (Letterboxd pages and the TMDB movie API). Offline: no network, no Cloudflare, nothing applied to production.
import {SIGNAL_PENDING_INDEX} from './support/enrichment-signal-index.mjs';
import {holdNames, holdRead} from './on-hold-chain.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {makeBucket} from './ratings-harness.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import {workerBundle} from './worker-bundle.mjs';
import {OPEN_C_SQL, EMPTY_MANIFEST_SQL} from './reservation-guard-fixture.mjs';

// Fixture slot times are RELATIVE: shifted by a whole number of days so the first slot is never in the past
// (the unified admission's receipt attempt windows are judged against the DB clock; a frozen past date reads
// expired, and a non-day shift would move slots across their 6-hour buckets).
const ANCHOR = Date.parse('2026-11-28T14:30:00Z');
// The Worker also reads the Europe/Madrid clock, so in summer time a slot moves one hour earlier in UTC: it keeps its Madrid hour and its 6-hour bucket.
const HOUR = 3600000;
const SHIFT = Date.now() <= ANCHOR ? 0 : Math.ceil((Date.now() + HOUR - ANCHOR) / 86400000) * 86400000;
const summerTime = at => new Date(at).toLocaleString('en-GB', {timeZone: 'Europe/Madrid', timeZoneName: 'longOffset'}).endsWith('+02:00');
const T = s => { const at = Date.parse(s) + SHIFT; return summerTime(at) ? at - HOUR : at; };
const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'iptv-lbopen-'));
process.on('exit', () => { try { fs.rmSync(root, {recursive: true, force: true}); } catch { /* best effort */ } });
const WB=workerBundle();
const source = fs.readFileSync(WB.index, 'utf8');

// The historical chain plus the Personal schema the Stage C check rows live in.
const personal = ['0073_personal_facts_g1_candidate.sql', '0089_personal_sync_run_working.sql', '0090_personal_import_chunk_candidates.sql', '0093_personal_stage_c_fields.sql'];
const chain = holdNames().map(name => holdRead(name)).join('\n');
const VERIFY = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const OPEN = [
  "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;",
  "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;",
  "UPDATE metadata_cache_authority SET mode='d1' WHERE id=1;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;",
  VERIFY + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;",
  "UPDATE watchlist_membership_authority SET mode='sync',generation=1 WHERE id=1;",
  "UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-28T13:30:00Z' WHERE id=1;"
].join('\n');
const file = path.join(root, 'db.sqlite');
{ const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + chain + '\n' + OPEN}); assert.equal(r.status, 0, r.stderr); }
const db = d1Standin(file);

// ---- deterministic Letterboxd and TMDB fixtures -------------------------------------------------------------------------------
let list = [];
const films = new Map();      // lid -> {slug, title, year, tmdb}
const tmdbMovies = new Map(); // tmdb id -> movie body
const addFilm = (lid, slug, tmdb, title, year) => { films.set(lid, {slug, title, year, tmdb}); tmdbMovies.set(String(tmdb), {id: Number(tmdb), title, original_title: title, release_date: year + '-05-01'}); };
const poster = lid => { const f = films.get(lid); return `<div data-component-class="LazyPoster" data-item-name="${f.title} (${f.year})" data-item-link="/film/${f.slug}/" data-postered-identifier='{"lid":"${lid}"}'></div>`; };
const watchlistPage = n => { const per = 3, items = list.slice((n - 1) * per, n * per), last = n * per >= list.length; return `<span class="js-watchlist-count">${list.length}</span>${items.map(poster).join('')}${last ? '' : `<a class="next" href="/demo-user/watchlist/page/${n + 1}/">Next</a>`}`; };
const filmPage = (lid, f) => `<html><head><link rel="canonical" href="https://letterboxd.com/film/${f.slug}/"><link rel="shortlink" href="https://boxd.it/${lid}"><meta property="og:title" content="${f.title} (${f.year})"><script type="application/ld+json">${JSON.stringify({name: f.title, releasedEvent: [{startDate: String(f.year)}]})}</script></head><body data-tmdb-type="movie" data-tmdb-id="${f.tmdb}"></body></html>`;
const fetched = [];
let tmdbDown = false;
const fakeFetch = async (url) => {
  url = String(url); fetched.push(url);
  let m;
  if ((m = /\/demo-user\/watchlist\/(?:page\/(\d+)\/)?$/.exec(url))) return new Response(watchlistPage(Number(m[1] || 1)), {status: 200});
  if ((m = /^https:\/\/boxd\.it\/([A-Za-z0-9]+)$/.exec(url))) { const f = films.get(m[1]); return f ? new Response('', {status: 301, headers: {location: 'https://letterboxd.com/film/' + f.slug + '/'}}) : new Response('', {status: 404}); }
  if ((m = /^https:\/\/letterboxd\.com\/film\/([a-z0-9-]+)\/$/.exec(url))) { const hit = [...films].find(([, f]) => f.slug === m[1]); return hit ? new Response(filmPage(hit[0], hit[1]), {status: 200}) : new Response('', {status: 404}); }
  if ((m = /api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url)) && tmdbDown) return new Response('unavailable', {status: 503});
  if ((m = /api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url))) return tmdbMovies.has(m[1]) ? new Response(JSON.stringify(tmdbMovies.get(m[1])), {status: 200}) : new Response('{}', {status: 404});
  if (/\/demo-user\/diary\//.test(url)) return new Response('<html></html>', {status: 200});
  return new Response('not found', {status: 404});
};

// The Diary check reservation is a Stage C row (AIR-1039), so the real identity check needs Stage C open.
// Their schema_contract bookkeeping rows expect the full chain and are left out, as is the Watchlist listing capability section at the end of 0073 (not part of this test).
for (const name of personal) db.sql(fs.readFileSync('migrations/' + name, 'utf8').replace(/INSERT INTO schema_contract[\s\S]*?;\n/g, '').split('CREATE TABLE watchlist_listing_evidence')[0]);
db.sql(OPEN_C_SQL + EMPTY_MANIFEST_SQL);
db.sql(SIGNAL_PENDING_INDEX);

const bucket = makeBucket();
const env = {DB: db, BUCKET: bucket, LETTERBOXD_USERNAME: 'demo-user', EPG_XML_URL: 'https://epg.test/x.xml', METADATA_CACHE_DB_OPTIONAL: 'standin', TMDB_API_READ_ACCESS_TOKEN: 'fixture-token'};
const wf = {instances: new Map(), created: [], async create({id, params}) { if (this.instances.has(id)) throw new Error('already exists'); this.instances.set(id, {status: 'running', params}); this.created.push(id); }, async get(id) { if (!this.instances.has(id)) throw new Error('not found'); return {status: async () => ({status: this.instances.get(id).status})}; }};
env.LETTERBOXD_WORKFLOW = wf;
let clock = T('2026-11-28T10:00:00Z');
const ClockDate = class extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock; } };
const context = vm.createContext({Response, Request, Headers, URL, URLSearchParams, AbortSignal, Date: ClockDate, Intl, Map, Set, JSON, Math, TextEncoder, TextDecoder, Uint8Array, atob, btoa, encodeURIComponent, decodeURIComponent, structuredClone, crypto: webcrypto, setTimeout, clearTimeout, console: {log() {}, error: (...a) => process.stderr.write(a.join(' ') + '\n'), warn() {}}, ASSETS: {}, fetch: fakeFetch});
vm.runInContext(source.replace(/export \{[^}]+\};/g, '').replace('export default', 'globalThis.worker=').replace('export const DiscoveryContinuation', 'const DiscoveryContinuation'), context);
const run = code => vm.runInContext(code, context);
context.__env = env;

const ports = run('letterboxdPorts')(env);
const LetterboxdSync = run('LetterboxdSync');
await run("LetterboxdRatings.writeDocument(__env,'enrichment/removal-rating-lookups.json',null,{schemaVersion:2,films:{},droppedRefs:0,migratedAt:'2026-10-31T00:00:00.000Z'})");
await run("LetterboxdRatings.writeDocument(__env,'letterboxd/diary/state.json',null,{schemaVersion:2,coverage:{newestWatchedDate:null,oldestWatchedDate:null,reachedEnd:false},resumePage:null,writer:{runId:'ratings-storage-migrate',step:'migrate'}})");
const step = {async do(name, fn) { return fn(); }, async sleepUntil() {}};

// The executor is switched to `cloudflare`: close admission, then the mode row takes the form `complete` writes. This chain holds no Personal stage, so no handover can be proven here (AIR-1039);
// the live proof and its pins are covered in letterboxd-sync-bundle.mjs.
await LetterboxdSync.switchMode(env, {action: 'close_admission', target: 'cloudflare'}, ports, clock);
db.sql("UPDATE letterboxd_sync_mode SET mode='cloudflare', target=NULL, from_mode=NULL, epoch=1, revision=revision+1 WHERE id=1");

// The receipt activation baseline is recorded by the same code the owner operation runs (no receipt may exist before it).
await run("CanonicalReceipts.recordBaseline(__env)");

async function slot(now) {
  clock = now;
  const started = await LetterboxdSync.ensure(env, {now});
  const result = await LetterboxdSync.run(env, {slotKey: started.slot, series: 0, epoch: 1}, step, {now: () => clock, ports});
  return {started, result};
}
const rows = sql => db.sql(sql);

// ---- B. a really new film: no Film, no fact record before the scan --------------------------------------------------------------
addFilm('WnpI', 'bad-day-2026', '1515392', 'Bad Day', 2026);
list = ['WnpI'];
assert.equal(rows("SELECT COUNT(*) AS n FROM film")[0].n, 0, 'precondition: the catalog holds no Film');
const filmCount = () => rows('SELECT COUNT(*) AS n FROM film')[0].n;
const sourceFetches = () => fetched.filter(u => !/watchlist|diary|\/rss\//.test(u)).length;
const receipts = () => rows("SELECT operation,state,COUNT(*) AS n FROM canonical_write_receipt GROUP BY operation,state ORDER BY operation");
const ledger = () => rows("SELECT lid,state,attempts FROM watchlist_admission_pending ORDER BY lid");

// B. Bad Day-type: the first slot that lists the id resolves it in the SAME slot (before AIR-697 the row stayed pending with attempts 0, no source request and no Film until the next slot).
const first = await slot(T('2026-11-28T14:30:00Z'));
assert.equal(first.result.reason, 'complete');
assert.deepEqual(ledger(), [{lid: 'WnpI', state: 'resolved', attempts: 0}], 'resolved in the same slot, by the real identity check');
assert.equal(filmCount(), 1, 'exactly one Film is created');
assert.deepEqual(rows("SELECT id,canonical_identity FROM film"), [{id: 'film:tmdb:1515392', canonical_identity: 'tmdb:1515392'}]);
assert.deepEqual(rows("SELECT scheme,value,trusted,conflicting FROM film_external_id ORDER BY scheme"), [{scheme: 'letterboxd', value: 'WnpI', trusted: 1, conflicting: 0}, {scheme: 'tmdb', value: '1515392', trusted: 1, conflicting: 0}], 'a proof-gated trusted pair, never a title or year match');
assert.deepEqual(JSON.parse(JSON.stringify(receipts())), [{operation: 'film_admission', state: 'abandoned', n: 1}, {operation: 'film_admission', state: 'applied', n: 2}, {operation: 'film_retention', state: 'applied', n: 1}], 'the unified admission applies its two key receipts (lid + tmdb) under film_admission; the first attempt is abandoned by the coordinator retry');
const evidence = rows("SELECT subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method FROM film_identity_evidence");
assert.deepEqual(evidence, [{subject_kind: 'letterboxd_lid', subject_value: 'WnpI', relation: 'same_work', object_kind: 'tmdb_movie', object_value: '1515392', polarity: 'asserts', route: 'watchlist_admission', method: 'page_check'}], 'the page-check evidence of the proof is recorded');
assert.deepEqual(rows("SELECT film_id FROM watchlist_film"), [{film_id: 'film:tmdb:1515392'}], 'the Film is a Watchlist member (membership sync)');
assert.deepEqual(rows("SELECT kind,subject,state FROM enrichment_signal"), [{kind: 'anchor_changed', subject: 'film:tmdb:1515392', state: 'pending'}], 'the causal enrichment signal of the new Film is armed in the same slot');
assert.equal(sourceFetches(), 3, 'one short-link, one Letterboxd film page and one TMDB movie request');

// B2. Replay: the same list in a later slot is a no change. No second Film, no second receipt, no new source request.
const receiptsBefore = JSON.stringify(receipts()), fetchesBefore = sourceFetches();
const replay = await slot(T('2026-11-28T20:30:00Z'));
assert.equal(replay.result.reason, 'complete');
assert.equal(filmCount(), 1);assert.equal(JSON.stringify(receipts()), receiptsBefore);assert.equal(sourceFetches(), fetchesBefore);

// C. More than one admission step in one slot: five new ids. One step resolves three ids; before AIR-697 the other two waited for the next six-hour slot with no attempt. The continuation resolves all of them in the SAME slot.
for (const [lid, slug, tmdb] of [['A1', 'm-one', '9001'], ['A2', 'm-two', '9002'], ['A3', 'm-three', '9003'], ['A4', 'm-four', '9004'], ['A5', 'm-five', '9005']]) addFilm(lid, slug, tmdb, 'M ' + slug, 2025);
list = ['WnpI', 'A1', 'A2', 'A3', 'A4', 'A5'];
const fetchesBeforeFive = sourceFetches();
const multi = await slot(T('2026-11-29T02:30:00Z'));
assert.equal(multi.result.reason, 'complete');
assert.deepEqual(ledger().map(r => r.state), ['resolved', 'resolved', 'resolved', 'resolved', 'resolved', 'resolved'], 'every new id is resolved in the slot that listed it');
assert.equal(filmCount(), 6, 'each new id has exactly one Film');
assert.equal(sourceFetches() - fetchesBeforeFive, 15, 'three source requests per new id, nothing re-fetched');
assert.equal(rows("SELECT COUNT(*) AS n FROM watchlist_film")[0].n, 6, 'all six Films are Watchlist members');
assert.equal(rows("SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE operation='film_admission' AND state='applied'")[0].n, 12, 'two applied admission receipts per unified admission (lid + tmdb keys)');

// A. Outbreak/Hope-type: the Film ALREADY exists (an existing trusted TMDB identity, created by another route), and the Watchlist gets a NEW Letterboxd id that the TMDB page proves to be the same movie. The new id is linked
// to that very Film (proof-gated), no second Film is created and the Film keeps its identity and revision history.
await run("CanonicalMutations.mutateFilm(__env,{id:'film:tmdb:6950',expectedRevision:0,at:'2026-11-01T00:00:00.000Z',film:{contractVersion:1,canonicalIdentity:'tmdb:6950',originalTitle:'Outbreak',externalIds:[{scheme:'tmdb',value:'6950',trusted:true}],aliases:[]}})");
const existing = () => JSON.parse(JSON.stringify(rows("SELECT id,canonical_identity FROM film WHERE id='film:tmdb:6950'")));
assert.deepEqual(existing(), [{id: 'film:tmdb:6950', canonical_identity: 'tmdb:6950'}], 'precondition: the Film exists before the Watchlist lists the new id');
assert.equal(rows("SELECT COUNT(*) AS n FROM film_external_id WHERE film_id='film:tmdb:6950' AND scheme='letterboxd'")[0].n, 0, 'precondition: the new Letterboxd id is not linked to it');
const revisionBefore = rows("SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:6950'")[0].revision;
const filmsBeforeA = filmCount();
addFilm('21io', 'outbreak-1995', '6950', 'Outbreak', 1995);
list = ['WnpI', 'A1', 'A2', 'A3', 'A4', 'A5', '21io'];
const outbreak = await slot(T('2026-11-29T08:30:00Z'));
assert.equal(outbreak.result.reason, 'complete');
assert.equal(filmCount(), filmsBeforeA, 'no second Film: the new id joined the existing one');
assert.deepEqual(rows("SELECT lid,state FROM watchlist_admission_pending WHERE lid='21io'"), [{lid: '21io', state: 'resolved'}]);
assert.deepEqual(rows("SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE value='21io'"), [{film_id: 'film:tmdb:6950', scheme: 'letterboxd', value: '21io', trusted: 1, conflicting: 0}], 'the new id is a trusted claim of the SAME Film');
assert.equal(rows("SELECT COUNT(*) AS n FROM film WHERE id LIKE 'film:%1995%' OR id='film:lb:21io' OR id='film:lid:21io'")[0].n, 0, 'no bare lid-only card was created');
assert.ok(rows("SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:6950'")[0].revision > revisionBefore, 'the Film moved forward (revision history kept)');
assert.deepEqual(rows("SELECT film_id FROM watchlist_film WHERE film_id='film:tmdb:6950'"), [{film_id: 'film:tmdb:6950'}], 'the existing Film is now a Watchlist member');
assert.deepEqual(rows("SELECT subject_value,object_value,route FROM film_identity_evidence WHERE subject_value='21io'"), [{subject_value: '21io', object_value: '6950', route: 'watchlist_admission'}], 'the proof evidence names the existing movie');


// The persisted slot summary (ADR 0207 decision 4b) is the AGGREGATE of every admission step of the run; AIR-905 retired the early facts diagnostic. The Event payload keeps its contract.
const summaryOf = key => JSON.parse(rows("SELECT watchlist_summary AS s FROM letterboxd_slot WHERE slot_key='" + key + "'")[0].s);
{
  const sum = summaryOf(multi.started.slot);
  assert.deepEqual([sum.admission.resolved, sum.admission.pending, sum.admission.terminal, sum.admission.steps, sum.admission.stop], [5, 0, 0, 1, 'drained'], 'five resolved in total (three in the first step, two in the continuation), nothing left, and why it stopped');
  assert.deepEqual([sum.admission.counts.checked, sum.admission.counts.moved, sum.admission.counts.resolved, sum.admission.counts.transport], [5, 5, 5, 0], 'the counters are summed over both steps, not the first step\'s');
  assert.deepEqual([sum.admission.readback, sum.admission.observation], ['ledger', 'complete'], 'pending and the gauges are the final authoritative read of the ledger');
  assert.deepEqual(JSON.parse(JSON.stringify(sum.admission)), {resolved: 5, pending: 0, terminal: 0, error: null, counts: {moved: 5, checked: 5, transport: 0, notNow: 0, gone: 0, definite: 0, atCap: 0, capRefused: 0, backlogFull: 0, resolved: 5, overdue: 0, overdueUnknown: 0, rowChanged: 0}, steps: 1, stop: 'drained', readback: 'ledger', observation: 'complete'}, 'the exact persisted aggregate of the real five-id slot');
  assert.equal(sum.facts, null, 'AIR-905: scan_facts retired; the slot summary carries no facts diagnostic');
  const event = JSON.parse(rows("SELECT payload_json AS p FROM letterboxd_slot_event WHERE slot_key='" + multi.started.slot + "' AND type='watchlist'")[0].p);
  assert.ok(!('admission' in event) && !('facts' in event), 'the Event payload is unchanged');
}

// D. A real upstream outage. The TMDB API answers 503 for the first check: a transport stop. The continuation must NOT start from it (the shared cooldown may be off or observing, so the next due batch would meet the same
// upstream at once); the slot says so, keeps what it did not observe as pending and the rows wait with their typed reason. The slot still finishes and the snapshot stays committed.
tmdbDown = true;
for (const [lid, slug, tmdb] of [['T1', 't-one', '7001'], ['T2', 't-two', '7002'], ['T3', 't-three', '7003'], ['T4', 't-four', '7004']]) addFilm(lid, slug, tmdb, 'T ' + slug, 2023);
list = [...list, 'T1', 'T2', 'T3', 'T4'];
const filmsBeforeD = filmCount(), fetchesBeforeD = sourceFetches();
const outage = await slot(T('2026-11-29T14:30:00Z'));
assert.equal(outage.result.reason, 'complete');
assert.equal(rows("SELECT watchlist_outcome AS w FROM letterboxd_slot WHERE slot_key='" + outage.started.slot + "'")[0].w, 'committed', 'the scan outcome is preserved');
{
  const sum = summaryOf(outage.started.slot);
  assert.deepEqual([sum.admission.stop, sum.admission.steps, sum.admission.resolved, sum.admission.pending, sum.admission.counts.transport], ['transport', 0, 0, 4, 1], 'a transport stop of the first step: no continuation, nothing resolved, four rows still pending');
}
assert.equal(sourceFetches() - fetchesBeforeD, 3, 'the upstream was asked once (short link, film page, TMDB), not again by a continuation');
assert.equal(filmCount(), filmsBeforeD, 'no Film was created from an unverifiable id');
assert.deepEqual(rows("SELECT lid,state,attempts,last_reason FROM watchlist_admission_pending WHERE lid LIKE 'T%' ORDER BY lid"), [{lid: 'T1', state: 'pending', attempts: 0, last_reason: 'upstream_5xx'}, {lid: 'T2', state: 'pending', attempts: 0, last_reason: 'deferred'}, {lid: 'T3', state: 'pending', attempts: 0, last_reason: 'deferred'}, {lid: 'T4', state: 'pending', attempts: 0, last_reason: null}], 'a transport stop does not use up an attempt; nothing is lost');
// The safe recovery is the next natural slot once the upstream answers again: all four rows resolve, once each.
tmdbDown = false;
const recovery = await slot(T('2026-11-29T20:30:00Z'));
assert.equal(recovery.result.reason, 'complete');
assert.deepEqual(rows("SELECT state,COUNT(*) AS n FROM watchlist_admission_pending WHERE lid LIKE 'T%' GROUP BY state"), [{state: 'resolved', n: 4}]);
assert.equal(filmCount(), filmsBeforeD + 4, 'one Film per recovered id, no duplicate');
{
  const sum = summaryOf(recovery.started.slot);
  assert.deepEqual([sum.admission.resolved, sum.admission.pending, sum.admission.stop], [4, 0, 'drained']);
}

// E. Enrichment eligibility and wake of a fresh Watchlist admission (AIR-697 third slice). Production has the Catalog Enrichment control active with the `rated` scope. A Watchlist admission writes the same
// `film_rated_admission` receipt as a rated one, so the Film is covered by the active scope: an `admitted` signal (source `rated`) is armed in the admission commit, it is RUNNABLE, and the post-commit causal wake
// (`wakeEnrichment` -> `hasRunnable` -> `kick`) requests the drainer instance in the SAME slot. The claim is bounded to eligibility and the wake REQUEST: the enrichment itself is not run. Only the Workflow binding is a recorder.
{
  const at = '2026-11-29T20:50:00.000Z';
  const sql = `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${at}','air-697-test');INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at) VALUES ('rated',1,1,'2026-11-28T00:00:00.000Z','done',1,'${at}');`;
  const r = sqliteSync(['-bail', file], {input: sql}); assert.equal(r.status, 0, r.stderr);
}
const enrichmentWf = {created: [], instances: new Map(), async create({id, params}) { this.created.push({id, params}); this.instances.set(id, true); }, async get(id) { if (!this.instances.has(id)) throw new Error('not found'); return {sendEvent: async () => {}}; }};
env.CATALOG_ENRICHMENT_WORKFLOW = enrichmentWf;
const enrichmentStore = await import('../src/catalog-enrichment-store.js');
const runnable = async () => enrichmentStore.runnableSignals(env, {now: new Date(clock).toISOString(), limit: 50});
// Quiescent precondition: the scope was set up after every earlier admission, so nothing is runnable and no instance or run record exists. The fixture is production-like, not live state.
assert.deepEqual(await runnable(), [], 'precondition: no runnable enrichment work before the addition');
assert.equal(enrichmentWf.created.length, 0, 'precondition: no drainer instance was requested');
assert.deepEqual(rows("SELECT 1 FROM projection_run WHERE projection='catalog_enrichment_run'"), [], 'precondition: no run record');
addFilm('N1', 'n-one', '8001', 'N One', 2026);
list = [...list, 'N1'];
const enrichmentSlot = await slot(T('2026-11-30T02:30:00Z'));
assert.equal(enrichmentSlot.result.reason, 'complete');
assert.deepEqual(rows("SELECT lid,state FROM watchlist_admission_pending WHERE lid='N1'"), [{lid: 'N1', state: 'resolved'}], 'the new id is identified in its slot');
// The verified admission record and the shared receipt of the common operation key `admission:lid:<lid>`.
assert.deepEqual(rows("SELECT film_id,tmdb,source_code FROM film_rated_admission WHERE source_code='N1'"), [{film_id: 'film:tmdb:8001', tmdb: '8001', source_code: 'N1'}], 'the verified admission record names the new Film');
assert.deepEqual(rows("SELECT operation_key,origin,state FROM canonical_write_receipt WHERE operation_key='admission:lid:N1'"), [{operation_key: 'admission:lid:N1', origin: 'rated_admission_retention', state: 'abandoned'}, {operation_key: 'admission:lid:N1', origin: 'rated_admission_retention', state: 'applied'}], 'the common lid operation key ends applied (the first unified attempt is abandoned by the coordinator retry)');
// The real runnable selector returns exactly the new subject and Film, and nothing else.
assert.deepEqual((await runnable()).map(({kind, subject, source, cause, filmId}) => ({kind, subject, source, cause, filmId})), [{kind: 'admitted', subject: 'tmdb:8001', source: 'rated', cause: 'film_rated_admission', filmId: 'film:tmdb:8001'}], 'the selector returns the new Film only');
// The causal wake: exactly one instance was requested, and the run record names that very instance.
assert.equal(enrichmentWf.created.length, 1, 'one drainer instance requested in the slot');
const runRecord = JSON.parse(rows("SELECT summary_json AS s FROM projection_run WHERE projection='catalog_enrichment_run'")[0].s);
assert.deepEqual([runRecord.phase, runRecord.instance], ['running', enrichmentWf.created[0].id], 'the run record names the requested instance');
// No-change replay: the same list in a later slot adds no admission, no receipt, no second instance.
const receiptsE = JSON.stringify(rows("SELECT operation_key,state FROM canonical_write_receipt ORDER BY operation_key"));
await slot(T('2026-11-30T08:30:00Z'));
assert.equal(JSON.stringify(rows("SELECT operation_key,state FROM canonical_write_receipt ORDER BY operation_key")), receiptsE, 'replay writes no receipt');
assert.equal(enrichmentWf.created.length, 1, 'replay requests no second instance');

// F. Causal order for a fresh addition. The verified target, the terminal same-generation owner and the idle lease exist BEFORE the new member.
// Admission is the real Sync slot (section E's path), not publishSnapshot. The replay contrast goes through resolveDiscoveryChunk, which owns replayResting.
const DiscoveryAuthority = run('DiscoveryAuthority');
db.sql("UPDATE discovery_authority SET mode='d1', cutover='open'");
db.sql('DROP TABLE IF EXISTS discovery_epg_priority');
const AIR = '44444444-4444-4444-8444-444444444444';
const airAt = T('2026-11-30T10:00:00Z');
clock = airAt;
const airShow = {channelId: 'c', channel: 'Channel c', start: airAt + 3600000, end: airAt + 3600000 + 100 * 60000};
const previousRun = rows("SELECT programme_run_id FROM published_epg_authority")[0].programme_run_id;
db.sql("UPDATE published_epg_authority SET mode='d1', cutover='open'");
const published = await PublishedEpg.publishGeneration({DB: db, BUCKET: bucket}, {programmeRunId: AIR, phase: 'published', expectedProgrammeRunId: previousRun, madridRunKey: '2026-11-30', programme: {runId: AIR, updatedAt: '2026-11-30T09:00:00.000Z', films: [], catalogFilms: [], stats: {}}, watchlist: {films: []}}, {now: airAt});
assert.equal(published.pointed, true, JSON.stringify(published));
db.sql("UPDATE discovery_authority SET published_programme_run_id='" + AIR + "'");
db.sql("UPDATE published_epg_authority SET madrid_run_key='2026-11-30', finalized_run_id='" + AIR + "'");
const airEnv = {...env, discoveryLease: null, TMDB_API_READ_ACCESS_TOKEN: 'fixture-token', EPG_CHECKPOINT_DB_OPTIONAL: 'standin'};
let airLease = await DiscoveryAuthority.acquireLease(airEnv, {programmeRunId: AIR});
assert.ok(airLease.lease, 'pre-addition lease ' + JSON.stringify(airLease));
airEnv.discoveryLease = airLease.lease;
const airItem = {key: 'air fresh|2026', title: 'Air Fresh', normalizedTitle: 'air fresh', year: 2026, durations: [100], duration: 100, shows: [airShow], seenInLatestSnapshot: true, lastAiring: airShow.start};
await DiscoveryAuthority.ingestLedger(airEnv, {programmeRunId: AIR, handoff: true, lease: airLease.lease, items: (async function*() { yield airItem; })()});
const airEvidence = rows("SELECT evidence_key FROM discovery_observation WHERE observation_key='air fresh|2026'")[0].evidence_key;
await DiscoveryAuthority.writeDecisionDelta(airEnv, { [airItem.key]: { previous: null, next: { status: 'verified', filmId: 'tmdb_8102', tmdbId: '8102', identitySource: 'owner', evidenceKey: airEvidence } } }, { lease: airLease.lease });
await DiscoveryAuthority.releaseLease(airEnv, airLease.lease);
airEnv.discoveryLease = null;
context.__env = airEnv;
await run("DiscoveryAuthority.writeContinuation(__env," + JSON.stringify({ stage: 'complete', reason: 'complete', at: '2026-11-30T09:00:00.000Z', hopId: null, remainingChunks: 0, nextCatchUpAt: null, retryAt: null, programmeRunId: AIR }) + ",null)");
await run("DiscoveryAuthority.writeWorkflow(__env," + JSON.stringify({ schemaVersion: 1, programmeRunId: AIR, series: 0, instanceId: 'discovery_' + AIR + '_0', phase: 'stopped', reason: 'complete', updatedAt: '2026-11-30T09:00:00.000Z', waitingUntil: null, chunksThisInstance: 1, lastProgress: null, recovery: null }) + ",null)");
assert.deepEqual(rows("SELECT film_id FROM watchlist_film WHERE film_id='film:tmdb:8102'"), [], 'pre-addition: the new film is not a member');
assert.equal(rows("SELECT status FROM discovery_decision WHERE observation_key='air fresh|2026'")[0].status, 'verified', 'pre-addition: the target is verified');
assert.equal(rows("SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='" + AIR + "'")[0].n, 0, 'pre-addition: no slot');
assert.equal(JSON.parse(rows("SELECT payload_json AS p FROM discovery_workflow")[0].p).phase, 'stopped', 'pre-addition: the owner is terminal');
assert.equal(rows("SELECT expires_at FROM discovery_lease")[0].expires_at, 0, 'pre-addition: the setup lease is released');
addFilm('N2', 'air-fresh', '8102', 'Air Fresh', 2026);
list = [...list, 'N2'];
const freshSlot = await slot(airAt);
assert.equal(freshSlot.result.reason, 'complete');
assert.deepEqual(rows("SELECT lid,state FROM watchlist_admission_pending WHERE lid='N2'"), [{ lid: 'N2', state: 'resolved' }], 'the new id is admitted by the Sync slot after the terminal owner');
assert.deepEqual(rows("SELECT film_id FROM watchlist_film WHERE film_id='film:tmdb:8102'"), [{ film_id: 'film:tmdb:8102' }]);
airEnv.DISCOVERY_WORKFLOW = { async create() { throw new Error('a terminal owner does not create'); }, async get() { return { status: async () => ({ status: 'complete' }) }; } };
context.__env = airEnv;
const afterAdmission = JSON.parse(JSON.stringify(await run('reconcileDiscoveryRecovery(__env,{now:' + airAt + '})')));
assert.equal(afterAdmission.started, false);
assert.equal(afterAdmission.reason, 'stopped', JSON.stringify(afterAdmission));
db.sql("UPDATE owner_review_authority SET mode='d1' WHERE id=1");
const routed = await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/watchlist'), airEnv, { waitUntil() {} });
const routeBody = await routed.json();
const admittedCard = (routeBody.films || []).find(film => String(film.tmdbId) === '8102' || film.id === 'N2');
assert.equal(routed.status, 200, JSON.stringify(routeBody).slice(0, 300));
assert.ok(admittedCard, 'members ' + JSON.stringify((routeBody.films || []).map(film => film.id)));
assert.equal(admittedCard.scheduleKnown, false, 'the route after the Sync slot is still unknown');
const lapAt = new Date(airAt).toISOString();
db.sql("UPDATE discovery_status SET programme_run_id='" + AIR + "', payload_json='" + JSON.stringify({ schemaVersion: 2, programmeRunId: AIR, replayAfter: '', replayLapAt: lapAt }).replace(/'/g, "''") + "' WHERE id=1");
async function airChunk() {
  const held = await DiscoveryAuthority.acquireLease(airEnv, { programmeRunId: AIR });
  assert.ok(held.lease, JSON.stringify(held));
  airEnv.discoveryLease = held.lease;
  context.__env = airEnv;
  try { return JSON.parse(JSON.stringify(await run('resolveDiscoveryChunk(__env,{films:[]},24,__env.discoveryLease)'))); }
  finally { await DiscoveryAuthority.releaseLease(airEnv, held.lease); airEnv.discoveryLease = null; }
}
const restingLap = await airChunk();
assert.equal(restingLap.assignment.bulkResting, true, 'the chunk rests a just-completed lap: ' + JSON.stringify(restingLap.assignment));
assert.equal(rows("SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='" + AIR + "'")[0].n, 0, 'the resting lap assigns nothing');
db.sql("UPDATE discovery_status SET payload_json=json_set(payload_json,'$.replayLapAt','" + new Date(airAt - 31 * 60 * 1000).toISOString() + "')");
const dueLap = await airChunk();
assert.equal(dueLap.assignment.bulkResting, false, 'the next lap is due');
const assigned = rows("SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='" + AIR + "' AND basis='discovery'")[0].n;
// The Sync slot creates film:tmdb:<n>. The replay accepts a non-member only when discovery_admission holds tmdb_<n>. This addition has no such row, so the due lap records film_absent and the slot stays unassigned.
assert.equal(assigned, 0, 'the due lap does not assign a film the discovery admission does not hold');
assert.ok(dueLap.assignment.film_absent >= 1, 'the due lap reports the missing discovery admission: ' + JSON.stringify(dueLap.assignment));

// G. The real Sync.run reaches the wake before close. A proven-empty item queue stays idle; remaining items still admit a successor while the slot is open; a busy refusal still closes the slot.
const wakeLogs = [];
context.console = {log(line) { wakeLogs.push(String(line)); }, error() {}, warn() {}};
const syncEpoch = rows("SELECT epoch FROM letterboxd_sync_mode WHERE id=1")[0].epoch;
const installed = await run('WatchlistDiscoveryAck.installWatermark(__env,{now:' + airAt + ',epoch:' + syncEpoch + '})');
assert.equal(installed.outcome, 'installed', JSON.stringify(installed));
const createdDuring = [];
airEnv.DISCOVERY_WORKFLOW = {
  async create(request) {
    const open = rows("SELECT closed_at FROM letterboxd_slot WHERE closed_at IS NULL");
    createdDuring.push({id: request.id, openSlots: open.length});
    return {id: request.id};
  },
  async get() { return {status: async () => ({status: 'running'})}; }
};
context.__env = airEnv;
async function persistDrainedOwner() {
  await run("DiscoveryAuthority.writeContinuation(__env," + JSON.stringify({stage: 'complete', reason: null, at: '2026-11-30T09:00:00.000Z', hopId: 'hop-drain', remainingChunks: 0, nextCatchUpAt: null, retryAt: null, programmeRunId: AIR}) + ",null)");
  await run("DiscoveryAuthority.writeWorkflow(__env," + JSON.stringify({schemaVersion: 1, programmeRunId: AIR, series: 0, instanceId: 'discovery_' + AIR + '_0', phase: 'stopped', reason: 'complete', updatedAt: '2026-11-30T09:00:00.000Z', waitingUntil: null, chunksThisInstance: 1, lastProgress: null, recovery: null}) + ",null)");
}
db.sql("UPDATE discovery_status SET programme_run_id='" + AIR + "', payload_json='" + JSON.stringify({programmeRunId: AIR, hopId: 'hop-drain', remaining: 0, cheapRemaining: 0, deferred: 0, waitingRetry: 0}).replace(/'/g, "''") + "' WHERE id=1");
await persistDrainedOwner();
env.DISCOVERY_WORKFLOW = airEnv.DISCOVERY_WORKFLOW;
addFilm('N3', 'wake-film', '8103', 'Wake Film', 2026);
list = [...list, 'N3'];
const emptyQueueSlot = await slot(T('2026-11-30T16:00:00Z'));
assert.equal(emptyQueueSlot.result.reason, 'complete', JSON.stringify(emptyQueueSlot.result));
assert.equal(createdDuring.length, 0, 'a proven-empty item queue does not invent a successor: ' + JSON.stringify(createdDuring));
assert.equal(rows("SELECT closed_at IS NOT NULL AS closed FROM letterboxd_slot WHERE slot_key='" + emptyQueueSlot.started.slot + "'")[0].closed, 1);
db.sql("UPDATE discovery_status SET programme_run_id='" + AIR + "', payload_json='" + JSON.stringify({programmeRunId: AIR, hopId: 'hop-drain', remaining: 4, cheapRemaining: 0, deferred: 0, waitingRetry: 0}).replace(/'/g, "''") + "' WHERE id=1");
await persistDrainedOwner();
addFilm('N4', 'wake-film-remaining', '8104', 'Wake Remaining', 2026);
list = [...list, 'N4'];
const wakeSlot = await slot(T('2026-11-30T22:00:00Z'));
assert.equal(wakeSlot.result.reason, 'complete', JSON.stringify(wakeSlot.result));
assert.equal(createdDuring.length, 1, 'one admitted successor: ' + JSON.stringify(createdDuring));
assert.equal(createdDuring[0].openSlots, 1, 'the successor is created while the Sync slot is still open');
assert.equal(rows("SELECT closed_at IS NOT NULL AS closed FROM letterboxd_slot WHERE slot_key='" + wakeSlot.started.slot + "'")[0].closed, 1);
const heldWake = createdDuring.length;
db.sql("UPDATE discovery_lease SET lease_id='foreign', expires_at=" + (T('2026-12-01T04:00:00Z') + 600000) + " WHERE id=1");
const refusedSlot = await slot(T('2026-12-01T04:00:00Z'));
assert.equal(refusedSlot.result.reason, 'complete', JSON.stringify(refusedSlot.result));
assert.equal(createdDuring.length, heldWake, 'a busy wake creates nothing');
assert.ok(wakeLogs.some(line => line.includes('"outcome":"refused"') && line.includes('"reason":"busy"')), wakeLogs.join('\n'));

// A fresh schema stopped at 58 has no ack tables. The same Sync.run stays dormant and still closes the slot.
const partialRoot = path.join(root, 'schema58.sqlite');
const through58 = holdNames().filter(name => name < '0059').map(name => holdRead(name)).join('\n');
{ const r = sqliteSync(['-bail', partialRoot], {input: 'PRAGMA foreign_keys=ON;\n' + through58 + '\n' + OPEN}); assert.equal(r.status, 0, r.stderr); }
const partial = d1Standin(partialRoot);
const partialEnv = {...env, DB: partial, DISCOVERY_WORKFLOW: {async create() { throw new Error('schema 58 does not create'); }, async get() { return {status: async () => ({status: 'absent'})}; }}};
context.__env = partialEnv;
await run("LetterboxdRatings.writeDocument(__env,'enrichment/removal-rating-lookups.json',null,{schemaVersion:2,films:{},droppedRefs:0,migratedAt:'2026-10-31T00:00:00.000Z'})");
await run("LetterboxdRatings.writeDocument(__env,'letterboxd/diary/state.json',null,{schemaVersion:2,coverage:{newestWatchedDate:null,oldestWatchedDate:null,reachedEnd:false},resumePage:null,writer:{runId:'ratings-storage-migrate',step:'migrate'}})");
const partialPorts = run('letterboxdPorts')(partialEnv);
await LetterboxdSync.switchMode(partialEnv, {action: 'close_admission', target: 'cloudflare'}, partialPorts, T('2026-11-30T08:00:00Z'));
partial.sql("UPDATE letterboxd_sync_mode SET mode='cloudflare', target=NULL, from_mode=NULL, epoch=1, revision=revision+1 WHERE id=1");
clock = T('2026-11-30T14:30:00Z');
const partialStarted = await LetterboxdSync.ensure(partialEnv, {now: clock});
const partialRun = await LetterboxdSync.run(partialEnv, {slotKey: partialStarted.slot, series: 0, epoch: 1}, step, {now: () => clock, ports: partialPorts});
assert.equal(partialRun.reason, 'complete', JSON.stringify(partialRun));
assert.equal(partial.sql("SELECT version FROM schema_contract WHERE id=1")[0].version, 58);
assert.equal(partial.sql("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_discovery_ack'")[0].n, 0);

console.log('letterboxd-sync-bundle-open-authority ok');
