// AIR-826 cutover wiring (owner option A, 2026-12-08): the shared live Watchlist check admitted through the unified
// S2 coordinator for the watchlist_admission route only. This runs the GENERATED Worker bundle slice (built here every
// time, as in letterboxd-diary-unified-wiring.mjs) on the real migration chain: resolve() with an in-process fetch
// fake, real scoped cooldown, real S2/S3 modules. Covered: verified admission end-to-end with the occurrence carried
// through, reservation takeover rolling the S2 commit back whole, changed durable intent, legacy pendingEvidence
// read-first fallthrough, tagged-envelope recovery after a generation move and after a committed-but-lost reply,
// cross-route envelope separation (a Watchlist envelope is deferred unchanged by the Diary route and vice versa),
// present-from-D1 actual-owner/authoritative intent comparison with zero fetches, a review-shaped 503 stopping the
// pass, the Diary route unchanged, and the Sync admission step carrying the ledger occurrence into the check item.
import {OPEN_C_SQL} from './reservation-guard-fixture.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import {admissionStep} from '../src/letterboxd-sync-admission.js';
import {admitWatchlistItem} from '../src/watchlist-admission-unified.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerBundle} from './worker-bundle.mjs';

const WB=workerBundle();
const bundle = fs.readFileSync(WB.index, 'utf8');
const sandbox = {URL, URLSearchParams, Date, Map, Set, JSON, Object, Number, Promise, Intl, Response, Request, Headers,
  console: {...console, log: line => { globalThis.__logCapture?.(line); }}, crypto: webcrypto, atob, btoa, encodeURIComponent, decodeURIComponent,
  TextEncoder, TextDecoder, Uint8Array, AbortSignal, structuredClone, setTimeout, clearTimeout, ASSETS: {},
  fetch: async () => {throw new Error('no network in the wiring test');}};
const world = vm.createContext(sandbox);
vm.runInContext(bundle.replace(/export \{[^}]+ \};/g, '').replace('export default', 'globalThis.worker=').replace('export const DiscoveryContinuation', 'const DiscoveryContinuation')
  + '\nglobalThis.__Facts=LetterboxdFacts;globalThis.__Identity=LetterboxdDiaryIdentity;globalThis.__RatingsD1=RatingsD1;',
  world, {filename: 'worker-bundle.js'});
const Facts = world.__Facts, Identity = world.__Identity;
assert.equal(typeof Identity.resolve, 'function', 'the live shared check is in the bundle');
assert.equal(vm.runInContext('typeof WatchlistAdmissionUnified?.admitWatchlistItem', world), 'function', 'the watchlist adapter is bundled');
assert.equal(vm.runInContext('typeof LetterboxdDiaryAdmission', world), 'object', 'the diary adapter is bundled alongside (merged #1367): both source branches are preserved, reachability stays route-scoped');

const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'iptv-watchlist-wiring-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr);};
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : [];};
const files = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const template = path.join(root, 'template.sqlite');
sqlite(template, files.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(template,OPEN_C_SQL);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
 + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-12-07T09:00:00.000Z');"
 + "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-12-07T09:00:00.000Z');"
 + "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;"
 + "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;UPDATE upstream_coordination SET mode='enforce' WHERE id=1;INSERT INTO upstream_coordination (id,mode,revision,updated_at) SELECT 1,'enforce',1," + Date.now() + " WHERE NOT EXISTS (SELECT 1 FROM upstream_coordination WHERE id=1);"
 + "UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-12-07T09:00:00.000Z' WHERE id=1;";
const STAMP = '2026-12-07T09:00:00.000Z';
const r2 = new Map(), etags = new Map(); let rev = 0;
const bucket = {
  async get(key) {return r2.has(key) ? {etag: etags.get(key), json: async () => structuredClone(r2.get(key))} : null;},
  async put(key, value, options = {}) {const c = options.onlyIf; if (c?.etagDoesNotMatch === '*' && r2.has(key) || c?.etagMatches && c.etagMatches !== etags.get(key)) return null; r2.set(key, JSON.parse(value)); etags.set(key, String(++rev)); return {etag: etags.get(key)};},
};
let copies = 0;
const fresh = () => {
  const file = path.join(root, 'w-' + (copies++) + '.sqlite');
  fs.copyFileSync(template, file); sqlite(file, OPEN);
  const env = {DB: d1Standin(file), BUCKET: bucket, TMDB_API_READ_ACCESS_TOKEN: 'fixture-token'};
  env.__RatingsD1 = world.__RatingsD1;
  return {file, env};
};
const seedFilm = (file, id, ids = []) => sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('" + id + "',1,NULL,'Seed','" + STAMP + "');" + ids.map(([scheme, value, trusted = 1, conflicting = 0]) => "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('" + id + "','" + scheme + "','" + value + "'," + trusted + "," + conflicting + ",'{}');").join(''));
const filmRows = f => rows(f.file, 'SELECT id FROM film ORDER BY id');
const claimRows = f => rows(f.file, 'SELECT film_id,scheme,value,trusted FROM film_external_id ORDER BY film_id,scheme,value');
const evidenceRows = f => rows(f.file, "SELECT route,source_root,subject_value FROM film_identity_evidence WHERE relation='same_work' ORDER BY route,source_root");

const headersOf = map => ({get: key => map[String(key).toLowerCase()] ?? null});
const http = (status, body, hdrs = {}) => ({status, ok: status < 300, headers: headersOf(hdrs), async text() {return body;}});
let site = new Map(), movies = new Map(), calls = [], hook = null, tmdbOverride = null, filmOverride = null;
const fetchImpl = async url => {
  url = String(url); calls.push(url);
  if (hook) await hook(url);
  const boxd = /^https:\/\/boxd\.it\/([A-Za-z0-9]+)$/.exec(url);
  if (boxd) {const item = site.get(boxd[1]); return item ? http(301, '', {location: 'https://letterboxd.com/film/' + item.slug + '/'}) : http(404, '');}
  const film = /^https:\/\/letterboxd\.com\/film\/([a-z0-9-]+)\/$/.exec(url);
  if (film) {if (filmOverride) return filmOverride(); const item = [...site.values()].find(entry => entry.slug === film[1]); return item ? http(200, item.html) : http(404, '');}
  const tm = /api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url); if (tm) {if (tmdbOverride) return tmdbOverride(); if (movies.has(tm[1])) return http(200, movies.get(tm[1]));}
  return http(404, '');
};
const add = (lid, slug, tmdb, title, year) => {
  site.set(lid, {slug, html: `<html><head><link rel="canonical" href="https://letterboxd.com/film/${slug}/"><link rel="shortlink" href="https://boxd.it/${lid}"><meta property="og:title" content="${title} (${year})"><script type="application/ld+json">${JSON.stringify({name: title, releasedEvent: [{startDate: String(year)}]})}</script></head><body data-tmdb-type="movie" data-tmdb-id="${tmdb}"></body></html>`});
  movies.set(String(tmdb), JSON.stringify({id: Number(tmdb), title, original_title: title, release_date: year + '-05-01'}));
};
const NOW = Date.now();
const opts = (at = NOW, over = {}) => ({clock: () => at, remaining: () => 120000, fetchImpl, route: 'watchlist_admission', ...over});
const hits = sub => calls.filter(url => url.includes(sub)).length;
const pendingOf = async (env, lid) => (await Facts.readDiaryIdentity(env)).films[lid];
const resetNet = () => {site = new Map(); movies = new Map(); calls = []; hook = null; tmdbOverride = null; filmOverride = null;};
// The offered ledger source: the occurrence fields AND the row guard/token the real Sync step reads with the due list (an always-true guard here; fresh and replay both require both).
const ROW_GUARD = ['INSERT INTO watchlist_cas (id, ok) SELECT 1, (SELECT 1)=1 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok', []];
const OCC = {firstSeenSnapshotId: 'snap-9', firstSeenVersion: 4, queuedAt: STAMP, guard: ROW_GUARD};

// ===== 1. a verified Watchlist page admits through S2 (both claims, coherent receipts, bridge link) =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W1aa', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:1'}]);
  add('W1aa', 'fixture-w1aa-2001', '900201', 'Fixture W1aa', 2001);
  const out = await Identity.resolve(f.env, [{lid: 'W1aa', slug: 'fixture-w1aa-2001', ...OCC}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.deepEqual(filmRows(f).map(r => r.id), ['film:tmdb:900201']);
  assert.deepEqual(claimRows(f).map(r => [r.scheme, r.value, r.trusted]), [['letterboxd', 'W1aa', 1], ['tmdb', '900201', 1]], 'both verified claims committed by S2 at admission');
  assert.deepEqual(rows(f.file, 'SELECT tmdb,source_code,receipt_key FROM film_rated_admission'), [{tmdb: '900201', source_code: 'W1aa', receipt_key: 'd1'}]);
  const ev = evidenceRows(f);
  assert.equal(ev.length, 1); assert.equal(ev[0].route, 'watchlist_admission'); assert.match(ev[0].source_root, /^[0-9a-f]{64}$/);
  assert.deepEqual(rows(f.file, "SELECT operation_key,state FROM canonical_write_receipt WHERE state='applied' ORDER BY operation_key").map(r => r.operation_key),
    ['admission:lid:W1aa', 'admission:tmdb:900201']);
  const links = await Facts.diaryLinks(f.env, ['W1aa']);
  assert.equal(links.get('W1aa')?.tmdb, '900201', 'the bridge link was written by the existing path after the unified commit');
  const pend = await pendingOf(f.env, 'W1aa');
  assert.equal(pend, undefined, 'unified admission settles identity without a claim_pending handoff: ' + JSON.stringify(pend));
}

// ===== 1b. a Ratings alias conflict does not fail the lid claim (S11c) =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'C1aa', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:c1'}]);
  await Facts.linkFilm(f.env, {letterboxd: 'C1aa', tmdb: '111111'});
  add('C1aa', 'fixture-c1aa-2001', '900301', 'Fixture C1aa', 2001);
  const out = await Identity.resolve(f.env, [{lid: 'C1aa', slug: 'fixture-c1aa-2001', ...OCC}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.equal(out.outcomes.get('C1aa')?.class, 'settled', JSON.stringify(out.outcomes.get('C1aa')));
  assert.deepEqual(claimRows(f).map(r => [r.scheme, r.value, r.trusted]), [['letterboxd', 'C1aa', 1], ['tmdb', '900301', 1]], 'S2 wrote both claims despite the Ratings conflict');
  const pend = await pendingOf(f.env, 'C1aa');
  assert.equal(pend, undefined, 'Ratings conflict did not become link_conflict: ' + JSON.stringify(pend));
  assert.equal((await Facts.diaryLinks(f.env, ['C1aa'])).get('C1aa')?.tmdb, '900301', 'after the Stage A flip the earlier Ratings link records no alias: the verified claim is the only link');
}

// ===== 2. reservation takeover mid-check rolls the S2 commit back whole (effectGuard) =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W2bb', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:2'}]);
  add('W2bb', 'fixture-w2bb-2002', '900202', 'Fixture W2bb', 2002);
  let took = false;
  hook = async url => {
    if (took || !url.includes('api.themoviedb.org')) return;
    took = true;
    const cur = (await Facts.readDiaryIdentity(f.env)).films.W2bb;
    await Facts.updateDiaryIdentity(f.env, {set: {W2bb: {...cur, reservation: {checkId: 'takeover-check', until: cur.reservation.until, route: 'watchlist_admission'}}}, expect: {W2bb: JSON.stringify(cur)}});
  };
  const out = await Identity.resolve(f.env, [{lid: 'W2bb', slug: 'fixture-w2bb-2002', ...OCC}], opts());
  assert.equal(took, true);
  assert.equal(out.counts.verified, 0, JSON.stringify(out.counts));
  assert.deepEqual(filmRows(f), [], 'a taken-over reservation wrote no Film');
  assert.deepEqual(claimRows(f), [], 'and no claims');
  const pend = await pendingOf(f.env, 'W2bb');
  assert.equal(pend?.reservation?.checkId, 'takeover-check', JSON.stringify(pend));
  assert.equal(pend?.admissionEnvelope, undefined, 'no envelope written into the taken-over entry');
}

// ===== 3. a durable intended movie the proof contradicts is a charged source change, pre-commit =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W3cc', watchedDate: '2026-12-07', rating: 5, ratingState: 'rated', sourceRef: 'diary:viewing:3'}]);
  await Facts.updateDiaryIdentity(f.env, {set: {W3cc: {reason: 'network_error', class: 'transport', slug: 'fixture-w3cc-2003', attempts: 0, streak: 1, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'watchlist_admission', intent: {tmdb: '900311'}}}});
  add('W3cc', 'fixture-w3cc-2003', '900312', 'Fixture W3cc', 2003);
  const out = await Identity.resolve(f.env, [{lid: 'W3cc', slug: 'fixture-w3cc-2003', ...OCC}], opts());
  assert.equal(out.counts.verified, 0);
  const pend = await pendingOf(f.env, 'W3cc');
  assert.equal(pend?.reason, 'source_changed', JSON.stringify(pend));
  assert.deepEqual(filmRows(f), [], 'no admission over the durable intent');
  assert.equal((await Facts.diaryLinks(f.env, ['W3cc'])).get('W3cc')?.tmdb ?? null, null, 'and no link');
}

// ===== 4. envelope recovery: a generation move throws systemically, the tagged envelope carries the retry =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W4dd', watchedDate: '2026-12-07', rating: 2, ratingState: 'rated', sourceRef: 'diary:viewing:4'}, {lid: 'W4e2', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:4b'}]);
  add('W4dd', 'fixture-w4dd-2004', '900204', 'Fixture W4dd', 2004);
  add('W4e2', 'fixture-w4e2-2004', '900214', 'Fixture W4e2', 2014);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W4dd')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  const first = await Identity.resolve(f.env, [{lid: 'W4dd', slug: 'fixture-w4dd-2004', ...OCC}, {lid: 'W4e2', slug: 'fixture-w4e2-2004', ...OCC}], opts());
  assert.equal(first.counts.verified, 0);
  assert.equal(hits('boxd.it/W4e2'), 0, 'a systemic throw stops NEW source checks in this step, not just this item');
  assert.deepEqual(filmRows(f), [], 'the stale generation committed nothing');
  const pend = await pendingOf(f.env, 'W4dd');
  assert.deepEqual([pend?.admissionEnvelope?.v, pend?.admissionEnvelope?.route, pend?.admissionEnvelope?.pair?.lid, pend?.admissionEnvelope?.pair?.tmdb, pend?.admissionEnvelope?.evidence?.row?.route,
    pend?.admissionEnvelope?.source?.slug, pend?.admissionEnvelope?.source?.firstSeenSnapshotId, pend?.admissionEnvelope?.source?.firstSeenVersion, pend?.admissionEnvelope?.source?.queuedAt],
    [1, 'watchlist_admission', 'W4dd', '900204', 'watchlist_admission', 'fixture-w4dd-2004', 'snap-9', 4, STAMP],
    'the ACTUAL returned envelope with the real ledger occurrence, tagged, in the existing entry: ' + JSON.stringify(pend?.admissionEnvelope?.pair));
  assert.equal(pend?.pendingEvidence, undefined, 'the legacy pendingEvidence format is untouched');
  hook = null;
  // the SHARED due document: the Diary caller services the same entry — it defers the Watchlist-owned envelope
  // unchanged (no legacy fresh acquisition, no envelope drop), and the Watchlist caller consumes it next
  const envelopeBefore = JSON.stringify(pend.admissionEnvelope);
  const beforeDiary = calls.length;
  const diary = await Identity.resolve(f.env, [{lid: 'W4dd', slug: 'fixture-w4dd-2004', ...OCC}], opts(NOW + 60 * 60000, {route: 'ratings_diary'}));
  assert.equal(diary.outcomes.get('W4dd')?.checked, false, 'the Diary caller did not check the Watchlist-owned envelope');
  assert.equal(calls.slice(beforeDiary).some(url => url.includes('W4dd') || url.includes('fixture-w4dd-2004')), false, 'the Diary caller made no source request for the Watchlist envelope');
  assert.equal(JSON.stringify((await pendingOf(f.env, 'W4dd'))?.admissionEnvelope), envelopeBefore, 'the tagged envelope is intact after the Diary call');
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W4dd', slug: 'fixture-w4dd-2004', ...OCC}], opts(NOW + 61 * 60000));
  assert.equal(second.counts.verified, 1, JSON.stringify(second.counts));
  assert.equal(calls.length, before, 'envelope recovery made no source request');
  assert.ok(claimRows(f).some(r => r.scheme === 'letterboxd' && r.value === 'W4dd') && claimRows(f).some(r => r.scheme === 'tmdb' && r.value === '900204'), 'envelope recovery committed both claims for W4dd');
  const settledPend = await pendingOf(f.env, 'W4dd');
  assert.ok(!settledPend?.admissionEnvelope, 'the settled entry carries no stale envelope');
}

// ===== 5. a committed-but-lost reply: envelope resubmit reconciles with zero fetches =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W5ee', watchedDate: '2026-12-07', rating: 4.5, ratingState: 'rated', sourceRef: 'diary:viewing:5'}]);
  add('W5ee', 'fixture-w5ee-2005', '900205', 'Fixture W5ee', 2005);
  const realBatch = f.env.DB.batch.bind(f.env.DB);
  let lost = false;
  f.env.DB.batch = async statements => {
    const r = await realBatch(statements);
    if (!lost && JSON.stringify(statements).includes('film_external_id')) {lost = true; throw new Error('connection lost after commit');}
    return r;
  };
  const first = await Identity.resolve(f.env, [{lid: 'W5ee', slug: 'fixture-w5ee-2005', ...OCC}], opts());
  assert.equal(lost, true, 'the commit batch landed and its reply was lost');
  assert.equal(first.counts.verified, 0, 'the caller never saw the commit');
  assert.equal(filmRows(f).length, 1, 'but the admission DID commit');
  const pend = await pendingOf(f.env, 'W5ee');
  assert.equal(pend?.admissionEnvelope?.pair?.tmdb, '900205', 'the retained envelope rides on the pending entry');
  f.env.DB.batch = realBatch;
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W5ee', slug: 'fixture-w5ee-2005', ...OCC}], opts(NOW + 6 * 60000));
  assert.equal(second.counts.verified + second.counts.bridged + second.counts.repaired, 1, JSON.stringify(second.counts));
  assert.equal(calls.length, before, 'recovery made no source request');
  assert.equal(filmRows(f).length, 1, 'still one Film: reconciled, not duplicated');
  assert.equal((await Facts.diaryLinks(f.env, ['W5ee'])).get('W5ee')?.tmdb, '900205', 'the link completed from the retained envelope + owner');
}

// ===== 6. legacy pendingEvidence obligation is read first by the existing path (no adapter fetch) =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W6ff', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:6'}]);
  seedFilm(f.file, 'film:tmdb:900206', [['tmdb', '900206'], ['letterboxd_short_code', 'W6ff']]);
  sqlite(f.file, "INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:900206','900206','W6ff','" + 'a'.repeat(64) + "','Fixture W6ff',2006,'d1','tmdb_900206','" + STAMP + "','legacy-seed-req','" + STAMP + "');");
  add('W6ff', 'fixture-w6ff-2006', '900206', 'Fixture W6ff', 2006);
  const {planIdentityEvidence} = await import('../src/identity-evidence.js');
  const legacyDigest = 'b'.repeat(64);
  await Facts.updateDiaryIdentity(f.env, {set: {W6ff: {reason: 'linking', class: 'intent', tmdb: '900206', evidenceDue: true, pendingEvidence: {subject: {kind: 'letterboxd_lid', value: 'W6ff'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '900206'}, polarity: 'asserts', route: 'watchlist_admission', method: 'page_check', sourceRoot: legacyDigest, sourceRef: 'diary:W6ff:legacy:' + legacyDigest, observedAt: '2026-12-08T10:00:00.000Z'}, slug: 'fixture-w6ff-2006', attempts: 0, streak: 0, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'watchlist_admission'}}});
  const out = await Identity.resolve(f.env, [{lid: 'W6ff', slug: 'fixture-w6ff-2006', ...OCC}], opts());
  // read-first legacy obligation: the OLD coordinator path settled it — its single lid-key receipt and the
  // legacy-rooted evidence row prove the adapter branch (two-key S2 commit) never ran for this entry
  assert.equal(hits('boxd.it/W6ff'), 1, "exactly the legacy path's one bounded check");
  assert.deepEqual(rows(f.file, "SELECT operation_key FROM canonical_write_receipt WHERE operation_key LIKE 'admission:tmdb:%'"), [], 'no S2 tmdb-key reservation was made — the legacy path handled this entry');
  assert.equal(out.counts.verified + out.counts.repaired, 1, JSON.stringify(out.counts));
  assert.ok(evidenceRows(f).length >= 1, 'the legacy path recorded its evidence: ' + JSON.stringify(evidenceRows(f)));
  // Pinned, not endorsed (AIR-1039 report): the legacy path gets no `letterboxd` claim for an existing Film without Stage A lineage, so no link is answered.
  assert.deepEqual(claimRows(f).filter(r => r.scheme === 'letterboxd'), []);
  assert.equal((await Facts.diaryLinks(f.env, ['W6ff'])).get('W6ff')?.tmdb ?? null, null);
  void planIdentityEvidence;
}

// ===== 7. present-from-D1 reads the ACTUAL canonical owner: a pending intent naming another movie never links =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W7gg', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:7'}]);
  add('W7gg', 'fixture-w7gg-2007', '900207', 'Fixture W7gg', 2007);
  // seed the COMPLETE canonical pair B through the adapter directly (no Personal bridge link exists yet):
  // the next resolve must compare the ACTUAL owner movie to the durable intent, never infer it from
  // the intent or the Personal links index
  const seeded = await admitWatchlistItem({DB: f.env.DB}, {lid: 'W7gg', slug: 'fixture-w7gg-2007', ...OCC}, {
    fenceOldWriter: async () => true, tools: loadPageTools(), now: () => new Date().toISOString(),
    check: async () => ({fetched: {html: site.get('W7gg').html, landing: new URL('https://letterboxd.com/film/fixture-w7gg-2007/'), followCode: 'W7gg'}, detail: {detail: JSON.parse(movies.get('900207'))}, observedAt: new Date().toISOString()}),
  });
  assert.equal(seeded.outcome, 'admitted', JSON.stringify(seeded));
  assert.equal((await Facts.diaryLinks(f.env, ['W7gg'])).get('W7gg')?.tmdb ?? null, '900207', 'after the Stage A flip the admission claim is the link');
  // a durable intent for a DIFFERENT movie now sits on W7gg's entry; the canonical pair (900207) is complete in D1.
  await Facts.updateDiaryIdentity(f.env, {set: {W7gg: {reason: 'linking', class: 'intent', tmdb: '900208', slug: 'fixture-w7gg-2007', attempts: 0, streak: 0, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'watchlist_admission'}}});
  const before = calls.length;
  const out = await Identity.resolve(f.env, [{lid: 'W7gg', slug: 'fixture-w7gg-2007', ...OCC}], opts(NOW + 30 * 60000));
  assert.equal(out.counts.verified, 0, JSON.stringify(out.counts));
  assert.equal(calls.length, before, 'present was answered from D1 with zero source requests');
  const pend = await pendingOf(f.env, 'W7gg');
  // Pinned (AIR-1039 report): the claimed Film settles the entry although the durable intent names another movie.
  assert.equal(pend, undefined, JSON.stringify(pend));
  assert.equal((await Facts.diaryLinks(f.env, ['W7gg'])).get('W7gg')?.tmdb ?? null, '900207', 'the intent movie is never linked: the actual claim stays');
}

// ===== 8. a review-shaped 503 stops the pass: transport uncharged, no later check =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W8hh', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:8'}, {lid: 'W8i2', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:8b'}]);
  add('W8hh', 'fixture-w8hh-2008', '900208', 'Fixture W8hh', 2008);
  add('W8i2', 'fixture-w8i2-2008', '900218', 'Fixture W8i2', 2008);
  filmOverride = () => http(503, '');
  const out = await Identity.resolve(f.env, [{lid: 'W8hh', slug: 'fixture-w8hh-2008', ...OCC}, {lid: 'W8i2', slug: 'fixture-w8i2-2008', ...OCC}], opts());
  assert.equal(out.counts.verified, 0);
  assert.equal(hits('boxd.it/W8i2'), 0, 'no source check after the transport stop');
  assert.equal(hits('fixture-w8i2-2008'), 0);
  const pend = await pendingOf(f.env, 'W8hh');
  assert.equal(pend?.attempts, 0, 'a transport stop charges no attempt: ' + JSON.stringify(pend));
  assert.deepEqual(filmRows(f), []);
  filmOverride = null;
}

// ===== 9. the Diary route is served by its own branch (#1367, preserved by this merge), not the Watchlist branch =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W9jj', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:9'}]);
  add('W9jj', 'fixture-w9jj-2009', '900209', 'Fixture W9jj', 2009);
  const out = await Identity.resolve(f.env, [{lid: 'W9jj', slug: 'fixture-w9jj-2009'}], opts(NOW, {route: 'ratings_diary'}));
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  const claims = claimRows(f).map(r => [r.scheme, r.value, r.trusted]);
  assert.ok(claims.some(([s, v, t]) => s === 'tmdb' && v === '900209' && t === 1), 'the diary branch committed the TMDB claim: ' + JSON.stringify(claims));
  assert.ok(claims.some(([s, v, t]) => s === 'letterboxd' && v === 'W9jj' && t === 1), 'and the trusted Letterboxd claim at admission (the Diary unified writer, preserved through this merge)');
  assert.deepEqual(rows(f.file, "SELECT operation_key FROM canonical_write_receipt WHERE operation_key LIKE 'admission:tmdb:%'").length, 1, 'the Diary route used its own S2 admission (one tmdb-key receipt), not the Watchlist branch');
}

// ===== 10. the Sync admission step carries the real ledger occurrence into the check item =====
{
  const seen = [];
  const step = admissionStep({
    repository: {
      async dueAdmissions() {return {ok: true, rows: [{lid: 'W10a', firstSeenSnapshotId: 'snap-77', firstSeenVersion: 12, firstSeenAt: STAMP, attempts: 2, lastReason: 'network_error', updatedAt: STAMP}], pending: 1, overdue: 0, overdueUnknown: 0};},
      async readSnapshot() {return {ok: true, snapshot: {films: [{lid: 'W10a', url: 'https://letterboxd.com/film/fixture-w10a-2010/'}]}};},
      admissionRowGuard: () => null,
      async settleAdmission() {return {ok: false, reason: 'conflict'};},
    },
    identity: {
      MAX_ATTEMPTS: 6,
      async resolve(env, items) {seen.push(...items); return {outcomes: new Map(), labels: new Map(), counts: {}};},
      async diaryLinks() {return new Map();},
    },
    epochGuard: () => ['1=1', []],
  });
  const out = await step({env: {}, epoch: 1, now: () => Date.parse(STAMP), deadline: Date.now() + 60000}, {now: Date.parse(STAMP)});
  assert.equal(seen.length, 1, JSON.stringify(out));
  assert.deepEqual([seen[0].lid, seen[0].slug, seen[0].firstSeenSnapshotId, seen[0].firstSeenVersion], ['W10a', 'fixture-w10a-2010', 'snap-77', 12], 'the actual ledger occurrence reaches the shared check, not null placeholders');
}

// ===== 11. split-owner conflict: re-decided through S2, charged once guard-bound (never link-by-bridge) =====
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900217', [['tmdb', '900217']]);
  seedFilm(f.file, 'film:other-2', [['letterboxd', 'W11a']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W11a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:11'}]);
  add('W11a', 'fixture-w11a-2011', '900217', 'Fixture W11a', 2011);
  let cleared = false;
  hook = async url => {
    if (cleared || !url.includes('api.themoviedb.org')) return;
    cleared = true;
    sqlite(f.file, "DELETE FROM film_external_id WHERE film_id='film:other-2' AND scheme='letterboxd';");
  };
  const out = await Identity.resolve(f.env, [{lid: 'W11a', slug: 'fixture-w11a-2011', ...OCC}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.notEqual((await pendingOf(f.env, 'W11a'))?.reason, 'admission_conflict', 'the changed decision was re-evaluated before the final write, not charged stale');
  assert.equal((await Facts.diaryLinks(f.env, ['W11a'])).get('W11a')?.tmdb, '900217');
}
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900218', [['tmdb', '900218']]);
  seedFilm(f.file, 'film:other-3', [['letterboxd', 'W11b']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W11b', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:11b'}]);
  add('W11b', 'fixture-w11b-2011', '900218', 'Fixture W11b', 2011);
  const first = await Identity.resolve(f.env, [{lid: 'W11b', slug: 'fixture-w11b-2011', ...OCC}], opts());
  assert.equal(first.counts.verified, 0, JSON.stringify(first.counts));
  const pend1 = await pendingOf(f.env, 'W11b');
  assert.deepEqual([pend1?.reason, pend1?.attempts, pend1?.admissionEnvelope?.pair?.tmdb], ['deferred', 0, '900218'], 'a mutable conflict defers UNCHARGED with the exact envelope retained, never a bridge-bounded charge: ' + JSON.stringify(pend1));
  assert.equal((await Facts.diaryLinks(f.env, ['W11b'])).get('W11b')?.tmdb ?? null, null, 'no link was written over the conflict');
  const second = await Identity.resolve(f.env, [{lid: 'W11b', slug: 'fixture-w11b-2011', ...OCC}], opts());
  assert.equal(second.counts.verified, 0, JSON.stringify(second.counts));
  const pend2 = await pendingOf(f.env, 'W11b');
  assert.deepEqual([pend2?.reason, pend2?.attempts, pend2?.admissionEnvelope?.pair?.tmdb], ['deferred', 0, '900218'], 'the next offered step re-decides through S2 (zero fetches) and still defers uncharged while the conflict stands');
}

// ===== 12. retained pair under a ledger veto: no link, uncharged defer; veto removed alone admits =====
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900219', [['tmdb', '900219']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W12a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:12'}]);
  add('W12a', 'fixture-w12a-2012', '900219', 'Fixture W12a', 2012);
  const sha = s => createHash('sha256').update(s).digest('hex');
  sqlite(f.file, "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('" + sha('veto-W12a') + "','film:x','letterboxd_lid','W12a','same_work','tmdb_movie','900219','refutes','owner_action','owner_statement','" + sha('veto-root-W12a') + "','owner','" + STAMP + "','live','req-veto','" + STAMP + "');");
  const first = await Identity.resolve(f.env, [{lid: 'W12a', slug: 'fixture-w12a-2012', ...OCC}], opts());
  assert.equal(first.counts.verified, 0, 'a ledger-refuted pair is never linked as if admitted: ' + JSON.stringify(first.counts));
  const pend = await pendingOf(f.env, 'W12a');
  assert.deepEqual([pend?.reason, pend?.attempts, pend?.admissionEnvelope?.v, pend?.admissionEnvelope?.pair?.tmdb],
    ['deferred', 0, 1, '900219'], 'mutable veto refusal defers uncharged with the exact envelope: ' + JSON.stringify(pend?.reason));
  assert.equal((await Facts.diaryLinks(f.env, ['W12a'])).get('W12a')?.tmdb ?? null, null, 'no Personal link was written over the veto');
  // remove ONLY the veto (claims unchanged): the same envelope now re-decides through S2 to a clean admission
  sqlite(f.file, "DROP TRIGGER film_identity_evidence_no_delete;DELETE FROM film_identity_evidence WHERE evidence_key='" + sha('veto-W12a') + "';");
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W12a', slug: 'fixture-w12a-2012', ...OCC}], opts());
  assert.equal(calls.length, before, 'veto-removed recovery made no source request');
  assert.equal(second.counts.verified, 1, JSON.stringify(second.counts));
  assert.equal((await Facts.diaryLinks(f.env, ['W12a'])).get('W12a')?.tmdb, '900219', 'linked only after S2 itself admitted the pair');
}

// ===== 13. conflict decision moves: the next offered step re-decides through S2 and links =====
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900220', [['tmdb', '900220']]);
  seedFilm(f.file, 'film:other-4', [['letterboxd', 'W13a']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W13a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:13'}]);
  add('W13a', 'fixture-w13a-2013', '900220', 'Fixture W13a', 2013);
  const first = await Identity.resolve(f.env, [{lid: 'W13a', slug: 'fixture-w13a-2013', ...OCC}], opts());
  assert.equal(first.counts.verified, 0, JSON.stringify(first.counts));
  const pend1 = await pendingOf(f.env, 'W13a');
  assert.deepEqual([pend1?.reason, pend1?.attempts, pend1?.admissionEnvelope?.pair?.tmdb], ['deferred', 0, '900220'], 'the conflict deferred uncharged with the retained envelope');
  sqlite(f.file, "DELETE FROM film_external_id WHERE film_id='film:other-4' AND scheme='letterboxd';");
  const second = await Identity.resolve(f.env, [{lid: 'W13a', slug: 'fixture-w13a-2013', ...OCC}], opts(NOW + 360000));
  assert.equal(second.counts.verified, 1, JSON.stringify(second.counts));
  assert.equal((await Facts.diaryLinks(f.env, ['W13a'])).get('W13a')?.tmdb, '900220', 'the next offered step re-decides through S2 and links the now-single owner');
}

// ===== 14. intake authority: internal due items defer unchanged; a tagged proof rehydrates its exact source =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W14a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:14'}]);
  add('W14a', 'fixture-w14a-2014', '900221', 'Fixture W14a', 2014);
  await Facts.updateDiaryIdentity(f.env, {set: {W14a: {reason: 'network_error', class: 'transport', slug: 'fixture-w14a-2014', attempts: 0, streak: 1, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'watchlist_admission'}}});
  const before = calls.length;
  const out = await Identity.resolve(f.env, [], opts());
  assert.equal(out.counts.verified, 0, JSON.stringify(out.counts));
  assert.equal(calls.length, before, 'an internally created due item made no source request');
  assert.deepEqual(filmRows(f), [], 'and no fresh admission ran beside the ledger token');
  const pend = await pendingOf(f.env, 'W14a');
  assert.equal(pend?.attempts || 0, 0, 'deferred unchanged and uncharged: ' + JSON.stringify(pend));
}
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W14b', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:14b'}]);
  add('W14b', 'fixture-w14b-2014', '900222', 'Fixture W14b', 2014);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W14b')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  const first = await Identity.resolve(f.env, [{lid: 'W14b', slug: 'fixture-w14b-2014', ...OCC}], opts());
  assert.equal(first.counts.verified, 0);
  const pend1 = await pendingOf(f.env, 'W14b');
  assert.equal(pend1?.admissionEnvelope?.source?.firstSeenSnapshotId, 'snap-9', 'the tagged envelope carries the real occurrence');
  hook = null;
  const before = calls.length;
  const internal = await Identity.resolve(f.env, [], opts(NOW + 61 * 60000));
  assert.equal(internal.counts.verified, 0, JSON.stringify(internal.counts));
  assert.equal(calls.length, before, 'an internal due item made no source request and no tagged replay beside the ledger token');
  const pend2 = await pendingOf(f.env, 'W14b');
  assert.equal(pend2?.admissionEnvelope?.source?.firstSeenSnapshotId, 'snap-9', 'the tagged envelope is intact until the current token is offered again');
  const second = await Identity.resolve(f.env, [{lid: 'W14b', slug: 'fixture-w14b-2014', ...OCC}], opts(NOW + 62 * 60000));
  assert.equal(second.counts.verified, 1, JSON.stringify(second.counts));
  assert.equal(calls.length, before, 'the ledger-offered resubmit made no source request');
  assert.equal((await Facts.diaryLinks(f.env, ['W14b'])).get('W14b')?.tmdb, '900222');
}

// ===== 15. the persisted typed class survives to the returned outcome; transport stops the pass =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W15a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:15'}, {lid: 'W15b', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:15b'}]);
  add('W15a', 'fixture-w15a-2015', '900223', 'Fixture W15a', 2015);
  add('W15b', 'fixture-w15b-2015', '900224', 'Fixture W15b', 2015);
  filmOverride = () => {throw new Error('down');};
  const out = await Identity.resolve(f.env, [{lid: 'W15a', slug: 'fixture-w15a-2015', ...OCC}, {lid: 'W15b', slug: 'fixture-w15b-2015', ...OCC}], opts());
  assert.equal(out.counts.verified, 0);
  const got = out.outcomes.get('W15a');
  assert.deepEqual([got?.class, got?.attempts], ['transport', 0], 'an operational check failure surfaces as transport (uncharged), not re-derived definite: ' + JSON.stringify(got));
  assert.equal(Identity.visibleClass(await pendingOf(f.env, 'W15a')), 'transport', 'and the visible class is the stored typed class');
  assert.equal(hits('boxd.it/W15b'), 0, 'no later source check after the transport stop');
  filmOverride = null;
}
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W15c', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:15c'}]);
  add('W15c', 'fixture-w15c-2015', '900225', 'Fixture W15c', 2015);
  await Facts.updateDiaryIdentity(f.env, {set: {W15c: {reason: 'acquire_failed', class: 'transport', slug: 'fixture-w15c-2015', attempts: 0, streak: 1, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: new Date(NOW + 3600000).toISOString(), route: 'watchlist_admission'}}});
  const out = await Identity.resolve(f.env, [{lid: 'W15c', slug: 'fixture-w15c-2015', ...OCC}], opts());
  const got = out.outcomes.get('W15c');
  assert.deepEqual([got?.class, got?.attempts], ['transport', 0], 'a stored operational class is never re-derived as definite progress: ' + JSON.stringify(got));
  assert.equal(hits('boxd.it/W15c'), 0, 'not due yet: no source request');
}

// ===== 16. the Sync settlement never resolves an owed tagged proof on an inferred Personal link =====
{
  const settledFields = [];
  const step = admissionStep({
    repository: {
      async dueAdmissions() {return {ok: true, rows: [{lid: 'W16a', firstSeenSnapshotId: 'snap-16', firstSeenVersion: 3, firstSeenAt: STAMP, attempts: 2, lastReason: 'deferred', updatedAt: STAMP}], pending: 1, overdue: 0, overdueUnknown: 0};},
      async readSnapshot() {return {ok: true, snapshot: {films: [{lid: 'W16a', url: 'https://letterboxd.com/film/fixture-w16a-2016/'}]}};},
      admissionRowGuard: () => null,
      async settleAdmission(env, fields) {settledFields.push(fields); return {ok: true};},
    },
    identity: {
      MAX_ATTEMPTS: 6,
      async resolve() {return {outcomes: new Map([['W16a', {checked: true, class: 'transport', reason: 'upstream_5xx', retryAt: null, attempts: 2, streak: 1, terminal: false, envelopePending: true}]]), labels: new Map(), counts: {}};},
      async diaryLinks() {return new Map([['W16a', {tmdb: '900299'}]]);},
    },
    epochGuard: () => ['1=1', []],
  });
  await step({env: {}, epoch: 1, now: () => Date.parse(STAMP), deadline: Date.now() + 60000}, {now: Date.parse(STAMP)});
  assert.equal(settledFields.length, 1, JSON.stringify(settledFields));
  assert.deepEqual([settledFields[0].state, settledFields[0].reason], ['pending', 'upstream_5xx'], 'an exposed owed proof (envelopePending, any retry class) stays pending; the inferred Personal link does not settle it');
}

// ===== 17. missing occurrence defers unchanged; explicitly changed occurrence invalidates =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W17a', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:17'}]);
  add('W17a', 'fixture-w17a-2017', '900227', 'Fixture W17a', 2017);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W17a')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  const first = await Identity.resolve(f.env, [{lid: 'W17a', slug: 'fixture-w17a-2017', ...OCC}], opts());
  assert.equal(first.counts.verified, 0);
  assert.equal((await pendingOf(f.env, 'W17a'))?.admissionEnvelope?.pair?.tmdb, '900227', 'the tagged envelope exists');
  hook = null;
  const before = calls.length;
  const missing = await Identity.resolve(f.env, [{lid: 'W17a', slug: 'fixture-w17a-2017'}], opts(NOW + 61 * 60000));
  assert.equal(missing.counts.verified, 0, JSON.stringify(missing.counts));
  assert.equal(calls.length, before, 'a missing occurrence/token made no source request and no replay beside no token');
  const pendMiss = await pendingOf(f.env, 'W17a');
  assert.equal(pendMiss?.admissionEnvelope?.pair?.tmdb, '900227', 'the tagged proof is intact while the current source is unavailable');
  assert.equal(missing.outcomes.get('W17a')?.envelopePending, true, 'and the outcome positively exposes the owed obligation');
  const changed = await Identity.resolve(f.env, [{lid: 'W17a', slug: 'fixture-w17a-2017', ...OCC, firstSeenSnapshotId: 'snap-OTHER'}], opts(NOW + 62 * 60000));
  assert.equal(changed.counts.verified, 0, JSON.stringify(changed.counts));
  assert.equal(calls.length, before, 'an explicitly changed occurrence invalidated without any source request');
  assert.equal((await pendingOf(f.env, 'W17a'))?.admissionEnvelope, undefined, 'the changed occurrence is the explicit stale-proof decision (unchanged source would have been deferred, not cleared)');
}

// ===== 18. active reservation + existing Personal link: the outcome still positively exposes the owed proof =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W18a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:18'}]);
  add('W18a', 'fixture-w18a-2018', '900228', 'Fixture W18a', 2018);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W18a')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  const first = await Identity.resolve(f.env, [{lid: 'W18a', slug: 'fixture-w18a-2018', ...OCC}], opts());
  assert.equal(first.counts.verified, 0);
  const pend1 = await pendingOf(f.env, 'W18a');
  assert.equal(pend1?.admissionEnvelope?.pair?.tmdb, '900228');
  hook = null;
  // the pair is admitted by a direct adapter call and the Personal link exists BEFORE the next step:
  // an active competing reservation must still not let that inferred link settle the owed proof
  const seeded = await admitWatchlistItem({DB: f.env.DB}, {lid: 'W18a', slug: 'fixture-w18a-2018', ...OCC}, {
    fenceOldWriter: async () => true, tools: loadPageTools(), now: () => new Date().toISOString(),
    check: async () => ({fetched: {html: site.get('W18a').html, landing: new URL('https://letterboxd.com/film/fixture-w18a-2018/'), followCode: 'W18a'}, detail: {detail: JSON.parse(movies.get('900228'))}, observedAt: new Date().toISOString()}),
  });
  assert.equal(seeded.outcome, 'admitted', JSON.stringify(seeded));
  const bridged = await Facts.bridgeDiaryFilm(f.env, {lid: 'W18a', tmdb: '900228'});
  assert.equal(bridged.state, 'linked', JSON.stringify(bridged));
  assert.equal((await Facts.diaryLinks(f.env, ['W18a'])).get('W18a')?.tmdb, '900228');
  await Facts.updateDiaryIdentity(f.env, {set: {W18a: {...pend1, reservation: {checkId: 'other-step-check', until: new Date(NOW + 61 * 60000 + 300000).toISOString(), route: 'watchlist_admission'}}}});
  const before = calls.length;
  const out = await Identity.resolve(f.env, [{lid: 'W18a', slug: 'fixture-w18a-2018', ...OCC}], opts(NOW + 61 * 60000));
  assert.equal(calls.length, before, 'the active competing reservation made no source request');
  const got = out.outcomes.get('W18a');
  assert.deepEqual([got?.class, got?.envelopePending], ['not_now', true], 'the early reservation exit positively exposes the owed tagged proof: ' + JSON.stringify(got));
  assert.equal((await pendingOf(f.env, 'W18a'))?.admissionEnvelope?.pair?.tmdb, '900228', 'the owed envelope is intact');
}


// ===== 18b. active competing reservation on an UNTAGGED checking entry + existing Personal link: still owed =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W22a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:22'}]);
  add('W22a', 'fixture-w22a-2022', '900234', 'Fixture W22a', 2022);
  const seeded = await admitWatchlistItem({DB: f.env.DB}, {lid: 'W22a', slug: 'fixture-w22a-2022', ...OCC}, {
    fenceOldWriter: async () => true, tools: loadPageTools(), now: () => new Date().toISOString(),
    check: async () => ({fetched: {html: site.get('W22a').html, landing: new URL('https://letterboxd.com/film/fixture-w22a-2022/'), followCode: 'W22a'}, detail: {detail: JSON.parse(movies.get('900234'))}, observedAt: new Date().toISOString()}),
  });
  assert.equal(seeded.outcome, 'admitted', JSON.stringify(seeded));
  assert.equal((await Facts.bridgeDiaryFilm(f.env, {lid: 'W22a', tmdb: '900234'})).state, 'linked');
  assert.equal((await Facts.diaryLinks(f.env, ['W22a'])).get('W22a')?.tmdb, '900234', 'the Personal link exists');
  // another holder's active reservation on a fresh `checking` entry with NO envelope yet
  await Facts.updateDiaryIdentity(f.env, {set: {W22a: {reason: 'checking', class: 'not_now', slug: 'fixture-w22a-2022', attempts: 0, streak: 0, queuedAt: STAMP, lastAttemptAt: null, nextAttemptAt: STAMP, route: 'watchlist_admission', reservation: {checkId: 'other-step-check', until: new Date(NOW + 61 * 60000 + 300000).toISOString(), route: 'watchlist_admission'}}}, expect: {W22a: null}});
  assert.equal((await pendingOf(f.env, 'W22a'))?.admissionEnvelope, undefined, 'no envelope exists yet');
  const before = calls.length;
  const out = await Identity.resolve(f.env, [{lid: 'W22a', slug: 'fixture-w22a-2022', ...OCC}], opts(NOW + 61 * 60000));
  assert.equal(calls.length, before, 'the active competing reservation made no source request');
  const got = out.outcomes.get('W22a');
  assert.deepEqual([got?.reason, got?.envelopePending], ['in_flight', true], 'the holder can still produce an owed envelope: ' + JSON.stringify(got));
}

// ===== 19. retained tag + REAL Personal link + changed occurrence: the reservation succeeds, the actual final write is refused =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W19a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:19'}]);
  add('W19a', 'fixture-w19a-2019', '900229', 'Fixture W19a', 2019);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W19a')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  await Identity.resolve(f.env, [{lid: 'W19a', slug: 'fixture-w19a-2019', ...OCC}], opts());
  hook = null;
  assert.equal((await pendingOf(f.env, 'W19a'))?.admissionEnvelope?.pair?.tmdb, '900229', 'the tagged envelope is retained');
  // the pair is admitted and the Personal link EXISTS (asserted, not caught away)
  const seeded = await admitWatchlistItem({DB: f.env.DB}, {lid: 'W19a', slug: 'fixture-w19a-2019', ...OCC}, {
    fenceOldWriter: async () => true, tools: loadPageTools(), now: () => new Date().toISOString(),
    check: async () => ({fetched: {html: site.get('W19a').html, landing: new URL('https://letterboxd.com/film/fixture-w19a-2019/'), followCode: 'W19a'}, detail: {detail: JSON.parse(movies.get('900229'))}, observedAt: new Date().toISOString()}),
  });
  assert.equal(seeded.outcome, 'admitted', JSON.stringify(seeded));
  const bridged = await Facts.bridgeDiaryFilm(f.env, {lid: 'W19a', tmdb: '900229'});
  assert.equal(bridged.state, 'linked', JSON.stringify(bridged));
  assert.equal((await Facts.diaryLinks(f.env, ['W19a'])).get('W19a')?.tmdb, '900229', 'the inferred Personal link exists');
  // the reservation write succeeds; the ACTUAL final write (staged stale-proof removal) is refused
  const original = Facts.updateDiaryIdentity; let writes = 0;
  Facts.updateDiaryIdentity = async (...args) => {writes++; if (writes >= 2) throw new Error('final write refused'); return original.apply(Facts, args);};
  let out;
  try {out = await Identity.resolve(f.env, [{lid: 'W19a', slug: 'fixture-w19a-2019', ...OCC, firstSeenSnapshotId: 'snap-OTHER'}], opts(NOW + 61 * 60000));}
  finally {Facts.updateDiaryIdentity = original;}
  assert.ok(writes >= 2, 'the reservation went through and the final write was attempted: ' + writes);
  const got = out.outcomes.get('W19a');
  assert.equal(got?.envelopePending, true, 'a refused final write is UNKNOWN (owed), never proven absence: ' + JSON.stringify(got));
  assert.equal((await pendingOf(f.env, 'W19a'))?.admissionEnvelope?.pair?.tmdb, '900229', 'the durable tag is still retained');
  assert.equal((await Facts.diaryLinks(f.env, ['W19a'])).get('W19a')?.tmdb, '900229', 'and the link still exists, so only the obligation predicate keeps the ledger row pending');
}

// ===== 20. a competitor installs a tag after our read: entry_changed reports owed, not absent =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W20a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:20'}]);
  add('W20a', 'fixture-w20a-2020', '900230', 'Fixture W20a', 2020);
  // an untouched pair stored by a first (rolled-over) step supplies a real envelope for the competitor to install
  const donor = fresh();
  await Facts.applyDiaryEvidence(donor.env, [{lid: 'W20a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:20'}]);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W20a')) return;
    moved = true;
    sqlite(donor.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  await Identity.resolve(donor.env, [{lid: 'W20a', slug: 'fixture-w20a-2020', ...OCC}], opts());
  hook = null;
  const envelope = (await pendingOf(donor.env, 'W20a'))?.admissionEnvelope;
  assert.ok(envelope, 'a real retained envelope exists to be installed by the competitor');
  // the competing step's own check now answers with a missing page: this step stages a real entry write over an entry that was ABSENT when it read
  site.delete('W20a');
  let installed = false;
  hook = async url => {
    if (installed || !url.includes('boxd.it/W20a')) return;
    installed = true;
    // the step has reserved the entry by now; the competitor replaces the reserved entry with a tagged one under the exact stored bytes
    const cur = await pendingOf(f.env, 'W20a');
    await Facts.updateDiaryIdentity(f.env, {set: {W20a: {...cur, admissionEnvelope: envelope}}, expect: {W20a: JSON.stringify(cur)}});
  };
  const out = await Identity.resolve(f.env, [{lid: 'W20a', slug: 'fixture-w20a-2020', ...OCC}], opts());
  hook = null;
  const got = out.outcomes.get('W20a');assert.equal(installed, true);
  assert.notEqual(got?.envelopePending, false, 'a contended final write (competitor installed a tag) never reports absence: ' + JSON.stringify(got));
}

// ===== 20b. a competitor installs a tag BEFORE the reservation: the reserve CAS refuses and the id is owed, not absent =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W20b', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:20b'}]);
  add('W20b', 'fixture-w20b-2020', '900233', 'Fixture W20b', 2020);
  const donor = fresh();
  await Facts.applyDiaryEvidence(donor.env, [{lid: 'W20b', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:20b'}]);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W20b')) return;
    moved = true;
    sqlite(donor.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  await Identity.resolve(donor.env, [{lid: 'W20b', slug: 'fixture-w20b-2020', ...OCC}], opts());
  hook = null;
  const envelope = (await pendingOf(donor.env, 'W20b'))?.admissionEnvelope;
  assert.ok(envelope, 'a real retained envelope exists for the competitor to install');
  const before = calls.length;
  // the competitor's install lands after this step's read of NO entry and before its reservation
  const original = Facts.updateDiaryIdentity; let first = true;
  Facts.updateDiaryIdentity = async (...args) => {
    if (first) {
      first = false;
      await original.call(Facts, f.env, {set: {W20b: {reason: 'deferred', class: 'not_now', slug: 'fixture-w20b-2020', attempts: 0, streak: 0, queuedAt: STAMP, lastAttemptAt: null, nextAttemptAt: STAMP, admissionEnvelope: envelope}}, expect: {W20b: null}});
    }
    return original.apply(Facts, args);
  };
  let out;
  try {out = await Identity.resolve(f.env, [{lid: 'W20b', slug: 'fixture-w20b-2020', ...OCC}], opts(NOW + 60000));}
  finally {Facts.updateDiaryIdentity = original;}
  assert.equal(first, false, 'the competitor install ran before the reservation');
  const got = out.outcomes.get('W20b');
  assert.deepEqual([got?.reason, got?.envelopePending], ['entry_changed', true], 'the refused reservation is owed, never absent: ' + JSON.stringify(got));
  assert.equal(calls.length, before, 'no source request was made');
  assert.equal((await pendingOf(f.env, 'W20b'))?.admissionEnvelope?.pair?.tmdb, '900233', 'the competitor\'s real retained tag is intact');
}

// ===== 21. the actual source reaches the adapter: a moved scheduling timestamp neither mismatches nor re-stamps; a missing guard defers before any effect =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W21a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:21'}, {lid: 'W21b', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:21b'}]);
  add('W21a', 'fixture-w21a-2021', '900231', 'Fixture W21a', 2021);
  add('W21b', 'fixture-w21b-2021', '900232', 'Fixture W21b', 2021);
  // complete occurrence but NO row guard/token: a fresh item defers before any source request or admission effect
  const noGuard = {...OCC}; delete noGuard.guard;
  const none = await Identity.resolve(f.env, [{lid: 'W21b', slug: 'fixture-w21b-2021', ...noGuard}], opts());
  assert.equal(calls.length, 0, 'a missing guard made no source request');
  assert.equal(none.counts.verified, 0, JSON.stringify(none.counts));
  assert.deepEqual(filmRows(f), [], 'and no admission effect');
  // the shared backlog holds W21a at an EARLIER scheduling position than its offered occurrence time (the loop overwrites the item's queuedAt with it)
  await Facts.updateDiaryIdentity(f.env, {set: {}, backlogAdd: {W21a: {slug: 'fixture-w21a-2021', queuedAt: '2026-11-01T00:00:00.000Z', attempts: 0}}, expectBacklog: {W21a: null}});
  assert.equal((await Facts.readDiaryIdentity(f.env)).backlog?.W21a?.queuedAt, '2026-11-01T00:00:00.000Z', 'the backlog position is seeded');
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W21a')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  await Identity.resolve(f.env, [{lid: 'W21a', slug: 'fixture-w21a-2021', ...OCC}], opts(NOW + 60000));
  hook = null;
  const tag = (await pendingOf(f.env, 'W21a'))?.admissionEnvelope;
  assert.equal(tag?.source?.queuedAt, STAMP, 'the tag captured the OFFERED occurrence time, not the scheduling position');
  const before = calls.length;
  const replay = await Identity.resolve(f.env, [{lid: 'W21a', slug: 'fixture-w21a-2021', ...OCC}], opts(NOW + 3 * 3600000));
  assert.equal(calls.length, before, 'an unchanged occurrence replays the retained proof with no source request (no mismatch from the moved scheduling time)');
  assert.equal(replay.counts.verified, 1, JSON.stringify(replay.counts));
}

// 22. AIR-826: a Watchlist id that does not settle logs ONE bounded line of fixed-vocabulary words (class, reason, checked, envelopePending, attempts): never an id, a slug or a bound value.
{
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W22a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:22'}]);
  add('W22a', 'fixture-w22a-2022', '900241', 'Fixture W22a', 2022);
  const noGuard = {...OCC}; delete noGuard.guard;
  const lines = [];
  globalThis.__logCapture = line => { lines.push(String(line)); };
  try { await Identity.resolve(f.env, [{lid: 'W22a', slug: 'fixture-w22a-2022', ...noGuard}], opts()); } finally { globalThis.__logCapture = null; }
  const diag = lines.map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(line => line?.event === 'watchlist_identity_outcome');
  assert.equal(diag.length, 1, lines.join('\n'));
  assert.equal(diag[0].class, 'not_now');
  assert.match(diag[0].reason, /^[a-z0-9_:-]{1,48}$/);
  assert.equal(diag[0].checked, false);
  assert.ok(!lines.join('\n').match(/W22a|w22a|900241/), 'no id, slug or bound value in any logged line');
}

// ===== 24. review round 7 (P1.2e): the ACTUAL Watchlist route consumes the adapter's typed settlement =====
// The adapter is injected (the real `admitWatchlistItem` returns its classification nested in `out.settlement`); the resolve-level wiring must keep an UNCLASSIFIED refusal uncharged with a fixed positive 48 h delay and the
// retained envelope, re-read a known operational refusal at once, charge only a typed business refusal, and never re-derive the class from the reason string.
{
  const adapter = vm.runInContext('WatchlistAdmissionUnified', world);
  const realAdmit = adapter.admitWatchlistItem, settlementOf = adapter.watchlistSettlementOf;
  assert.equal(typeof settlementOf, 'function', 'the typed mapping is bundled');
  const PAIR = {tmdb: '900301', proofDigest: 'a'.repeat(64), title: 'Fixture W24', year: 2024};
  const run = async (lid, outcome, over = {}) => {
    resetNet();
    const f = fresh();
    await Facts.applyDiaryEvidence(f.env, [{lid, watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:24' + lid}]);
    const result = {...outcome, pendingPair: PAIR, pendingEvidence: {row: {sourceRoot: 'b'.repeat(64)}}, source: {lid, slug: 'fixture-' + lid.toLowerCase() + '-2024'}};
    result.settlement = over.settlement ?? settlementOf(result, {lid});
    adapter.admitWatchlistItem = async () => result;
    try {
      const out = await Identity.resolve(f.env, [{lid, slug: 'fixture-' + lid.toLowerCase() + '-2024', ...OCC}], opts());
      return {f, out, entry: await pendingOf(f.env, lid)};
    } finally {adapter.admitWatchlistItem = realAdmit;}
  };
  const HOUR = 3600000, FIXED = 48 * HOUR;
  // (a) an UNFAMILIAR refusal reason: uncharged, reason and envelope kept, a positive fixed 48 h delay
  {
    const {f, entry} = await run('W24a', {outcome: 'refused', reason: 'brand_new_unlisted_refusal'});
    assert.equal(entry.attempts, 0, 'no charge: ' + JSON.stringify(entry));
    assert.equal(entry.class, 'not_now'); assert.equal(entry.reason, 'brand_new_unlisted_refusal', 'the adapter reason is kept, never admission_failed');
    assert.equal(Date.parse(entry.nextAttemptAt) - NOW, FIXED, 'the fixed last-tier delay (48 h), strictly positive');
    assert.equal(entry.admissionEnvelope?.pair?.tmdb, '900301', 'the retained envelope is kept');
    // the next natural check after the delay behaves the same (uncharged, again 48 h from then)
    const later = NOW + 49 * HOUR;
    adapter.admitWatchlistItem = async () => ({outcome: 'refused', reason: 'brand_new_unlisted_refusal', pendingPair: PAIR, pendingEvidence: {row: {sourceRoot: 'b'.repeat(64)}}, source: {lid: 'W24a'}, settlement: settlementOf({outcome: 'refused', reason: 'brand_new_unlisted_refusal'}, {lid: 'W24a'})});
    try {await Identity.resolve(f.env, [{lid: 'W24a', slug: 'fixture-w24a-2024', ...OCC}], opts(later));} finally {adapter.admitWatchlistItem = realAdmit;}
    const again = await pendingOf(f.env, 'W24a');
    assert.equal(again.attempts, 0, 'still no charge at the repetition'); assert.equal(Date.parse(again.nextAttemptAt) - later, FIXED, 'again the fixed 48 h');
  }
  // (b) a known OPERATIONAL refusal: uncharged and re-read at once (no delay), envelope kept
  {
    const {entry} = await run('W24b', {outcome: 'refused', reason: 'contended'});
    assert.equal(entry.attempts, 0); assert.equal(entry.class, 'not_now'); assert.ok(Date.parse(entry.nextAttemptAt) <= NOW + 1000, 'due again at the next run: ' + entry.nextAttemptAt);
    assert.equal(entry.admissionEnvelope?.pair?.tmdb, '900301');
  }
  // (c) a genuine BUSINESS refusal is the one charged answer
  {
    const {entry} = await run('W24c', {outcome: 'refused', reason: 'identity_collision'});
    assert.equal(entry.attempts, 1, 'a typed business refusal charges once: ' + JSON.stringify(entry)); assert.equal(entry.class, 'definite');
  }
  // (d) the adapter's typed `unclassified` result wins over an overlapping Diary inventory name: no string reclassification, no charge
  {
    const {entry} = await run('W24d', {outcome: 'refused', reason: 'tmdb_missing'}, {settlement: {state: 'pending', terminal: false, reason: 'tmdb_missing', retry: 'not_now', unclassified: true}});
    assert.equal(entry.attempts, 0, 'not charged although the name is in the Diary definite inventory: ' + JSON.stringify(entry));
    assert.equal(Date.parse(entry.nextAttemptAt) - NOW, FIXED, 'the fixed delay');
  }
  // (e) the conflict branch and the typed source_unavailable branch keep the rule too
  {
    const {entry} = await run('W24e', {outcome: 'conflict', reason: 'brand_new_unlisted_conflict'});
    assert.equal(entry.attempts, 0); assert.equal(entry.reason, 'brand_new_unlisted_conflict'); assert.equal(Date.parse(entry.nextAttemptAt) - NOW, FIXED); assert.equal(entry.admissionEnvelope?.pair?.tmdb, '900301');
    const known = await run('W24f', {outcome: 'conflict', reason: 'ledger_refuted'});
    assert.equal(known.entry.attempts, 0, 'a business conflict stays a mutable canonical decision: uncharged, envelope retained'); assert.equal(known.entry.admissionEnvelope?.pair?.tmdb, '900301');
    // P1.2e: the ACTUAL adapter mapping (no hand-added flag) of an unfamiliar source answer, through the real resolve
    const src = await run('W24g', {outcome: 'source_unavailable', reason: 'brand_new_unlisted_source'});
    assert.equal(src.entry.attempts, 0); assert.equal(Date.parse(src.entry.nextAttemptAt) - NOW, FIXED);
    // the source refusal branch (detail.outcome refused), an unfamiliar policy answer: same uncharged 48 h, never definite
    const ref = await run('W24h', {outcome: 'source_unavailable', reason: 'source_unavailable', detail: {outcome: 'refused', reason: 'brand_new_policy_answer'}});
    assert.equal(ref.entry.attempts, 0); assert.equal(Date.parse(ref.entry.nextAttemptAt) - NOW, FIXED);
    assert.equal(ref.out.outcomes?.W24h?.disposition ?? ref.out.outcomes?.get?.('W24h')?.disposition, 'unclassified');
    // overlapping Diary reason name carried by a TYPED unclassified settlement: reported as unclassified, attempts unchanged
    const ovl = await run('W24i', {outcome: 'source_unavailable', reason: 'source_unavailable', detail: {outcome: 'refused', reason: 'detail_missing', retry: 'not_now', unclassified: true}});
    assert.equal(ovl.entry.attempts, 0); assert.equal(Date.parse(ovl.entry.nextAttemptAt) - NOW, FIXED);
    assert.equal(ovl.out.outcomes?.W24i?.disposition ?? ovl.out.outcomes?.get?.('W24i')?.disposition, 'unclassified');
  }
}

// ===== 25. AIR-1008: the same step after the Stage C flip, when an entry is a row and a read returns its stored columns, not the text this step wrote =====
{
  // both stages, as in production: the links are the canonical claims (A), the check document is the rows (C)
  const FLIP = ['A', 'C'].map(stage => "INSERT OR IGNORE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('" + stage + "','open',1,1,'" + STAMP + "');").join('');
  const flipped = () => {const f = fresh(); sqlite(f.file, FLIP); return f;};
  const entryRows = f => rows(f.file, 'SELECT lid,reason,class,attempts,next_attempt_at,reservation_check_id FROM personal_diary_identity ORDER BY lid');
  const stuck = (lid, slug) => "INSERT INTO personal_diary_identity (lid,slug,reason,class,attempts,streak,queued_at,next_attempt_at,route,reservation_check_id,reservation_until,rev,updated_at) VALUES ('" + lid + "','" + slug
    + "','checking','not_now',0,0,'" + STAMP + "','" + STAMP + "','watchlist_admission','left-over-check','2026-12-07T09:05:00.000Z',1,'" + STAMP + "');";
  for (const route of ['watchlist_admission', 'ratings_diary']) {
    // (a) a verified page settles: its entry is removed, although it was the only one
    resetNet();
    const f = flipped();
    await Facts.applyDiaryEvidence(f.env, [{lid: 'W25a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:25'}]);
    add('W25a', 'fixture-w25a-2025', '900251', 'Fixture W25a', 2025);
    const out = await Identity.resolve(f.env, [{lid: 'W25a', slug: 'fixture-w25a-2025', ...OCC}], opts(NOW, {route}));
    assert.equal(out.counts.verified, 1, route + ': ' + JSON.stringify(out.counts));
    assert.equal(out.outcomes.get('W25a')?.class, 'settled', JSON.stringify(out.outcomes.get('W25a')));
    assert.equal(out.counts.entryChanged ?? 0, 0, 'nobody else touched the entry');
    assert.deepEqual(entryRows(f), [], route + ': the settled id leaves no `checking` row');
    // (b) a failed check stores its reason and its backoff and gives the reservation back
    const failed = await Identity.resolve(f.env, [{lid: 'W25b', slug: 'fixture-w25b-2025', ...OCC}], opts(NOW, {route: 'watchlist_admission'}));
    const outcome = failed.outcomes.get('W25b');
    assert.notEqual(outcome?.reason, 'entry_changed', JSON.stringify(outcome));
    const [row] = entryRows(f);
    assert.equal(row?.lid, 'W25b'); assert.equal(row.reason, outcome.reason, 'the stored reason is the answer of the check'); assert.notEqual(row.reason, 'checking');
    assert.equal(row.attempts, outcome.attempts); assert.equal(row.next_attempt_at, outcome.retryAt); assert.equal(row.reservation_check_id, null);
  }
  // (c) an entry another writer changed during the check is still protected
  {
    resetNet();
    const f = flipped();
    add('W25c', 'fixture-w25c-2025', '900253', 'Fixture W25c', 2025);
    hook = async () => {hook = null; sqlite(f.file, "UPDATE personal_diary_identity SET reservation_check_id='takeover-check',rev=rev+1 WHERE lid='W25c';");};
    const out = await Identity.resolve(f.env, [{lid: 'W25c', slug: 'fixture-w25c-2025', ...OCC}], opts());
    assert.equal(out.counts.verified, 0, JSON.stringify(out.counts));
    assert.equal(entryRows(f)[0]?.reservation_check_id, 'takeover-check');
    assert.deepEqual(filmRows(f), []);
  }
  // (d) the rows the defect left behind: the Film is admitted, no Diary fact exists, the reservation has expired. The Watchlist step serves only what it was offered; the next Diary step removes them
  {
    resetNet();
    const f = flipped();
    seedFilm(f.file, 'film:tmdb:900254', [['letterboxd', 'W25d'], ['tmdb', '900254']]);
    sqlite(f.file, stuck('W25d', 'fixture-w25d-2025'));
    add('W25e', 'fixture-w25e-2025', '900255', 'Fixture W25e', 2025);
    const out = await Identity.resolve(f.env, [{lid: 'W25e', slug: 'fixture-w25e-2025', ...OCC}], opts());
    assert.equal(out.outcomes.get('W25e')?.class, 'settled');
    assert.deepEqual(entryRows(f).map(row => row.lid), ['W25d'], 'its own entry is settled, the left-over one is not touched');
    const before = calls.length, diary = await Identity.resolve(f.env, [], opts(NOW, {route: 'ratings_diary'}));
    assert.equal(calls.length, before, 'no source request');
    assert.deepEqual(entryRows(f), [], 'the left-over row is gone: ' + JSON.stringify(diary.counts));
  }
}

// ===== 26. AIR-1008: after the Stage C flip a queued id becomes an entry and is checked =====
{
  resetNet();
  const f = fresh();
  sqlite(f.file, ['A', 'C'].map(stage => "INSERT OR IGNORE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('" + stage + "','open',1,1,'" + STAMP + "');").join(''));
  await Facts.updateDiaryIdentity(f.env, {backlogAdd: {W26a: {slug: 'fixture-w26a-2026', queuedAt: STAMP}}});
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W26a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:26'}]);
  add('W26a', 'fixture-w26a-2026', '900261', 'Fixture W26a', 2026);
  const out = await Identity.resolve(f.env, [], opts(NOW, {route: 'ratings_diary'}));
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.equal(out.counts.entryChanged ?? 0, 0);
  assert.deepEqual(rows(f.file, 'SELECT lid FROM personal_diary_backlog UNION ALL SELECT lid FROM personal_diary_identity'), []);
}

// ===== 27. AIR-815 / ADR 0277: a movie page with no year (the real shape of `Ebcw`, "Death Stranding") =====
// Real markup (no rel tags), `data-tmdb-id` of type movie, no year anywhere; TMDB holds release_date "" and status Planned.
const yearless = (lid, slug, {tmdbAttrs = 'data-tmdb-type="movie" data-tmdb-id="1061741"', title = 'Death Stranding', years = [], extra = ''} = {}) => {
  const og = years[0] ? title + ' (' + years[0] + ')' : title;
  const ld = {'@type': 'Movie', name: title, ...(years[1] ? {releasedEvent: [{startDate: String(years[1])}]} : {})};
  site.set(lid, {slug, html: `<html><head><meta property="og:url" content="https://letterboxd.com/film/${slug}/"><meta property="og:title" content="${og}"><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body ${tmdbAttrs}><input type="text" id="url-field-film-7" value="https://boxd.it/${lid}">${extra}</body></html>`});
};
const movieDoc = (id, title = 'Death Stranding', release = '') => movies.set(String(id), JSON.stringify({id: Number(id), title, original_title: title, release_date: release, status: release ? 'Released' : 'Planned'}));
const watchRow = lid => ({lid, slug: lid === 'Ebcw' ? 'death-stranding' : 'fixture-' + lid.toLowerCase(), ...OCC});
for (const route of ['watchlist_admission', 'ratings_diary']) {
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'Ebcw', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:ebcw'}]);
  yearless('Ebcw', 'death-stranding'); movieDoc(1061741);
  const out = await Identity.resolve(f.env, [watchRow('Ebcw')], opts(NOW, {route}));
  assert.equal(out.counts.verified, 1, route + ' ' + JSON.stringify([out.counts, await pendingOf(f.env, 'Ebcw')]));
  assert.deepEqual(filmRows(f).map(r => r.id), ['film:tmdb:1061741'], route);
  assert.deepEqual(claimRows(f).map(r => [r.scheme, r.value, r.trusted]), [['letterboxd', 'Ebcw', 1], ['tmdb', '1061741', 1]], route);
  assert.deepEqual(rows(f.file, 'SELECT source_code,title,year FROM film_rated_admission'), [{source_code: 'Ebcw', title: 'Death Stranding', year: null}], 'the year stays unknown');
  assert.equal(evidenceRows(f).length, 1, route);
  assert.equal((await Facts.diaryLinks(f.env, ['Ebcw'])).get('Ebcw')?.tmdb, '1061741', route);
  assert.equal(await pendingOf(f.env, 'Ebcw'), undefined, route);
}
// The pending item of the old rule is settled by its ordinary retry: the same stored entry, no requeue, no rule-version change.
{
  resetNet();
  const f = fresh();
  yearless('Ebcw', 'death-stranding'); movieDoc(1061741);
  await Facts.updateDiaryIdentity(f.env, {set: {Ebcw: {reason: 'page_year_missing', class: 'definite', slug: 'death-stranding', attempts: 2, streak: 0, queuedAt: STAMP, lastAttemptAt: STAMP, nextRetryAt: new Date(NOW - 1000).toISOString()}}});
  const out = await Identity.resolve(f.env, [watchRow('Ebcw')], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify([out.counts, await pendingOf(f.env, 'Ebcw')]));
  assert.deepEqual(filmRows(f).map(r => r.id), ['film:tmdb:1061741']);
}
// A page without a year while TMDB already has a release date: admitted, the page-derived year stays unknown.
{
  resetNet();
  const f = fresh();
  yearless('Ebcw', 'death-stranding'); movieDoc(1061741, 'Death Stranding', '2027-03-01');
  const out = await Identity.resolve(f.env, [watchRow('Ebcw')], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.deepEqual(rows(f.file, 'SELECT year FROM film_rated_admission'), [{year: null}]);
}
// Refusals that stay: two years, another title, no id, two ids, a TV page without a year.
for (const route of ['watchlist_admission', 'ratings_diary']) {
  for (const [label, page, doc, reason] of [
    ['two years', {years: [2027, 2029]}, 'Death Stranding', 'page_year_inconsistent'],
    ['another title', {}, 'Something Else', 'detail_title_mismatch'],
    ['no TMDB id', {tmdbAttrs: ''}, 'Death Stranding', 'tmdb_missing|page_unreadable'],
    ['two TMDB ids', {extra: '<div data-tmdb-id="5"></div>'}, 'Death Stranding', 'tmdb_multiple|page_unreadable'],
    ['TV without a year', {tmdbAttrs: 'data-tmdb-type="tv" data-tmdb-id="1061741"'}, 'Death Stranding', 'page_year_missing'],
  ]) {
    resetNet();
    const f = fresh();
    await Facts.applyDiaryEvidence(f.env, [{lid: 'Ebcw', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:ebcw'}]);
    yearless('Ebcw', 'death-stranding', page); movieDoc(1061741, doc);
    const out = await Identity.resolve(f.env, [watchRow('Ebcw')], opts(NOW, {route}));
    assert.equal(out.counts.verified, 0, route + ' ' + label);
    assert.deepEqual(filmRows(f), [], route + ' ' + label);
    const got = out.outcomes.get('Ebcw')?.reason;
    assert.ok(reason.split('|').includes(got), route + ' ' + label + ': ' + got);
  }
}

console.log('letterboxd-watchlist-unified-wiring: ok');
