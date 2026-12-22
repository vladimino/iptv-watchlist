// AIR-827 cutover wiring (owner option A, 2026-12-08): the shared live Diary check admitted through the unified
// S2 coordinator for the ratings_diary route only. This runs the GENERATED Worker bundle slice (built here every
// time, as in canonical-rated-admission-bundle.mjs) on the real migration chain: resolve() with an in-process
// fetch fake, real scoped cooldown, real S2/S3 modules. Covered: verified admission end-to-end with Personal
// facts intact, reservation takeover rolling the S2 commit back whole, changed durable intent, legacy
// pendingEvidence read-first fallthrough, tagged-envelope recovery after a generation move and after a physical
// committed-but-lost reply, legacy root adoption through the wiring, the shared Watchlist caller unchanged, and
// the step budget gating the adapter before any request.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {classifyDiaryCheck} from '../src/letterboxd-diary-admission.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerBundle} from './worker-bundle.mjs';

const WB=workerBundle();
const bundle = fs.readFileSync(WB.index, 'utf8');
const tools = loadPageTools();
const sandbox = {URL, URLSearchParams, Date, Map, Set, JSON, Object, Number, Promise, Intl, Response, Request, Headers,
  console: {...console, log: () => {}}, crypto: webcrypto, atob, btoa, encodeURIComponent, decodeURIComponent,
  TextEncoder, TextDecoder, Uint8Array, AbortSignal, structuredClone, setTimeout, clearTimeout, ASSETS: {},
  fetch: async () => {throw new Error('no network in the wiring test');}};
const world = vm.createContext(sandbox);
// the whole generated bundle (worker entry included), exports stripped exactly as letterboxd-sync-bundle does;
// the entry helpers are never invoked — resolve() is called directly with the fake fetch
vm.runInContext(bundle.replace(/export \{[^}]+\};/g, '').replace('export default', 'globalThis.worker=').replace('export const DiscoveryContinuation', 'const DiscoveryContinuation')
  + '\nglobalThis.__Facts=LetterboxdFacts;globalThis.__Identity=LetterboxdDiaryIdentity;globalThis.__RatingsD1=RatingsD1;',
  world, {filename: 'worker-bundle.js'});
const Facts = world.__Facts, Identity = world.__Identity;
assert.equal(typeof Identity.resolve, 'function', 'the live Diary check is in the bundle');
assert.equal(vm.runInContext('typeof LetterboxdDiaryAdmission?.admitDiaryUnified', world), 'function', 'the diary adapter is bundled');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-diary-wiring-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr);};
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : [];};
const files = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const template = path.join(root, 'template.sqlite');
sqlite(template, files.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
 + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');"
 + "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');"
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
  const file = path.join(root, 'd-' + (copies++) + '.sqlite');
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
  movies.set(tmdb, JSON.stringify({id: Number(tmdb), title, original_title: title, release_date: year + '-05-01'}));
};
const NOW = Date.now();
const opts = (at = NOW, over = {}) => ({clock: () => at, remaining: () => 120000, fetchImpl, ...over});
const hits = sub => calls.filter(url => url.includes(sub)).length;
const pendingOf = async (env, lid) => (await Facts.readDiaryIdentity(env)).films[lid];
const viewRow = (db, id) => db.sql(`SELECT watched, actual_rating FROM ratings_view WHERE alias_id='${id}'`)[0] || null;
const resetNet = () => {site = new Map(); movies = new Map(); calls = []; hook = null; tmdbOverride = null; filmOverride = null;};

// ===== 1. a verified Diary page admits through S2 and links, Personal facts untouched =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W1aa', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:1'}]);
  assert.deepEqual(viewRow(f.env.DB, 'W1aa'), {watched: 1, actual_rating: 4});
  add('W1aa', 'fixture-w1aa-2001', '900201', 'Fixture W1aa', 2001);
  const out = await Identity.resolve(f.env, [{lid: 'W1aa', slug: 'fixture-w1aa-2001'}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.deepEqual(filmRows(f).map(r => r.id), ['film:tmdb:900201']);
  assert.deepEqual(claimRows(f).map(r => [r.scheme, r.value, r.trusted]), [['letterboxd', 'W1aa', 1], ['tmdb', '900201', 1]], 'both verified claims committed by S2');
  assert.deepEqual(rows(f.file, 'SELECT tmdb,source_code,receipt_key FROM film_rated_admission'), [{tmdb: '900201', source_code: 'W1aa', receipt_key: 'd1'}]);
  const ev = evidenceRows(f);
  assert.equal(ev.length, 1); assert.equal(ev[0].route, 'ratings_diary'); assert.match(ev[0].source_root, /^[0-9a-f]{64}$/);
  assert.deepEqual(rows(f.file, 'SELECT operation_key,state FROM canonical_write_receipt WHERE state=\'applied\' ORDER BY operation_key').map(r => r.operation_key),
    ['admission:lid:W1aa', 'admission:tmdb:900201']);
  assert.deepEqual(viewRow(f.env.DB, 'W1aa'), {watched: 1, actual_rating: 4}, 'the Personal fact row is unchanged by admission');
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900201'), {watched: 1, actual_rating: 4}, 'the link projection knows the TMDB id');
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
  const out = await Identity.resolve(f.env, [{lid: 'C1aa', slug: 'fixture-c1aa-2001'}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.equal(out.outcomes.get('C1aa')?.class, 'settled', JSON.stringify(out.outcomes.get('C1aa')));
  assert.deepEqual(claimRows(f).map(r => [r.scheme, r.value, r.trusted]), [['letterboxd', 'C1aa', 1], ['tmdb', '900301', 1]], 'S2 wrote both claims despite the Ratings conflict');
  const pend = await pendingOf(f.env, 'C1aa');
  assert.equal(pend, undefined, 'Ratings conflict did not become link_conflict: ' + JSON.stringify(pend));
  assert.notEqual((await Facts.diaryLinks(f.env, ['C1aa'])).get('C1aa')?.tmdb, '900301', 'Personal ownership is unchanged');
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
    await Facts.updateDiaryIdentity(f.env, {set: {W2bb: {...cur, reservation: {checkId: 'takeover-check', until: cur.reservation.until, route: 'ratings_diary'}}}, expect: {W2bb: JSON.stringify(cur)}});
  };
  const out = await Identity.resolve(f.env, [{lid: 'W2bb', slug: 'fixture-w2bb-2002'}], opts());
  assert.equal(took, true);
  assert.equal(out.counts.verified, 0, JSON.stringify(out.counts));
  assert.deepEqual(filmRows(f), [], 'a taken-over reservation wrote no Film');
  assert.deepEqual(claimRows(f), [], 'and no claims');
  const pend = await pendingOf(f.env, 'W2bb');
  // the entry MOVED under this step (the takeover checkId stands): the step-end CAS correctly refuses to
  // overwrite it, so no envelope is persisted into the other holder's entry — a later step re-checks bounded
  assert.equal(pend?.reason, 'checking', JSON.stringify(pend));
  assert.equal(pend?.reservation?.checkId, 'takeover-check');
  assert.equal(pend?.admissionEnvelope, undefined, 'no envelope written into the taken-over entry');
}

// ===== 3. a durable intended movie the proof contradicts is a charged source change, pre-commit =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W3cc', watchedDate: '2026-12-07', rating: 5, ratingState: 'rated', sourceRef: 'diary:viewing:3'}]);
  await Facts.updateDiaryIdentity(f.env, {set: {W3cc: {reason: 'network_error', class: 'transport', slug: 'fixture-w3cc-2003', attempts: 0, streak: 1, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'ratings_diary', intent: {tmdb: '900311'}}}});
  add('W3cc', 'fixture-w3cc-2003', '900312', 'Fixture W3cc', 2003);
  const out = await Identity.resolve(f.env, [{lid: 'W3cc', slug: 'fixture-w3cc-2003'}], opts());
  assert.equal(out.counts.verified, 0);
  const pend = await pendingOf(f.env, 'W3cc');
  assert.equal(pend?.reason, 'source_changed', JSON.stringify(pend));
  assert.deepEqual(filmRows(f), [], 'no admission over the durable intent');
  assert.equal(viewRow(f.env.DB, 'tmdb_900312'), null, 'and no link');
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
  const first = await Identity.resolve(f.env, [{lid: 'W4dd', slug: 'fixture-w4dd-2004'}, {lid: 'W4e2', slug: 'fixture-w4e2-2004'}], opts());
  assert.equal(first.counts.verified, 0);
  assert.equal(hits('boxd.it/W4e2'), 0, 'a systemic throw stops NEW source checks in this step, not just this item');
  assert.deepEqual(filmRows(f), [], 'the stale generation committed nothing');
  const pend = await pendingOf(f.env, 'W4dd');
  assert.deepEqual([pend?.admissionEnvelope?.v, pend?.admissionEnvelope?.pair?.lid, pend?.admissionEnvelope?.pair?.tmdb, pend?.admissionEnvelope?.evidence?.row?.route, pend?.admissionEnvelope?.source?.slug],
    [1, 'W4dd', '900204', 'ratings_diary', 'fixture-w4dd-2004'], 'the ACTUAL returned envelope, tagged, in the existing entry: ' + JSON.stringify(pend?.admissionEnvelope?.pair));
  assert.equal(pend?.pendingEvidence, undefined, 'the legacy pendingEvidence format is untouched');
  hook = null;
  // the SHARED due document: the Watchlist caller services the same entry — it defers the Diary-owned envelope
  // unchanged (no legacy fresh acquisition, no envelope drop), and the Diary caller consumes it next
  const envelopeBefore = JSON.stringify(pend.admissionEnvelope);
  const beforeWatch = calls.length;
  const watch = await Identity.resolve(f.env, [{lid: 'W4dd', slug: 'fixture-w4dd-2004'}], opts(NOW + 60 * 60000, {route: 'watchlist_admission'}));
  assert.equal(watch.outcomes.get('W4dd')?.checked, false, 'the Watchlist caller did not check the Diary-owned envelope');
  assert.equal(calls.slice(beforeWatch).some(url => url.includes('W4dd') || url.includes('fixture-w4dd-2004')), false, 'the Watchlist caller made no source request for the Diary envelope');
  assert.equal(JSON.stringify((await pendingOf(f.env, 'W4dd'))?.admissionEnvelope), envelopeBefore, 'the tagged envelope is intact after the Watchlist call');
  const before = calls.length;
  const w4ddHitsBefore = hits('boxd.it/W4dd') + hits('900204');
  const second = await Identity.resolve(f.env, [{lid: 'W4dd', slug: 'fixture-w4dd-2004'}], opts(NOW + 61 * 60000));
  assert.equal(second.counts.verified, 2, 'W4dd envelope recovery plus the internal due item the Watchlist caller deferred unoffered (AIR-826 intake authority), admitted on the Diary route in this step: ' + JSON.stringify(second.counts));
  assert.equal(hits('boxd.it/W4dd') + hits('900204'), w4ddHitsBefore, 'envelope recovery made no source request for W4dd');
  void before;
  assert.ok(claimRows(f).some(r => r.scheme === 'letterboxd' && r.value === 'W4dd') && claimRows(f).some(r => r.scheme === 'tmdb' && r.value === '900204'), 'envelope recovery committed both claims for W4dd');
  const settledPend = await pendingOf(f.env, 'W4dd');
  assert.ok(!settledPend?.admissionEnvelope, 'the settled entry carries no stale envelope');
}

// ===== 5. a committed-but-lost reply: envelope resubmit reconciles to present with zero fetches =====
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
  const first = await Identity.resolve(f.env, [{lid: 'W5ee', slug: 'fixture-w5ee-2005'}], opts());
  assert.equal(lost, true, 'the commit batch landed and its reply was lost');
  assert.equal(first.counts.verified, 0, 'the caller never saw the commit');
  assert.equal(filmRows(f).length, 1, 'but the admission DID commit');
  const pend = await pendingOf(f.env, 'W5ee');
  assert.equal(pend?.admissionEnvelope?.pair?.tmdb, '900205', 'the retained envelope rides on the pending entry');
  f.env.DB.batch = realBatch;
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W5ee', slug: 'fixture-w5ee-2005'}], opts(NOW + 6 * 60000));
  // the trusted bridge the commit created is consumed first by the existing step-1 shortcut (zero fetches either
  // way); the envelope path itself is proven in scenario 4, where nothing had committed yet
  assert.equal(second.counts.verified + second.counts.bridged + second.counts.repaired, 1, JSON.stringify(second.counts));
  assert.equal(calls.length, before, 'recovery made no source request');
  assert.equal(filmRows(f).length, 1, 'still one Film: reconciled, not duplicated');
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900205'), {watched: 1, actual_rating: 4.5}, 'the link completed from the retained envelope + owner');
}

// ===== 6. legacy pendingEvidence obligation is read first by the existing path (no adapter fetch) =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W6ff', watchedDate: '2026-12-07', rating: 3, ratingState: 'rated', sourceRef: 'diary:viewing:6'}]);
  seedFilm(f.file, 'film:tmdb:900206', [['tmdb', '900206'], ['letterboxd_short_code', 'W6ff']]);
  sqlite(f.file, "INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:900206','900206','W6ff','" + 'a'.repeat(64) + "','Fixture W6ff',2006,'d1','tmdb_900206','" + STAMP + "','legacy-seed-req','" + STAMP + "');");
  add('W6ff', 'fixture-w6ff-2006', '900206', 'Fixture W6ff', 2006);
  const proof = await classifyDiaryCheck({lid: 'W6ff', slug: 'fixture-w6ff-2006', page: {kind: 'response', status: 200, headers: {get: () => null}, html: site.get('W6ff').html, finalUrl: 'https://letterboxd.com/film/fixture-w6ff-2006/'}, detail: {kind: 'response', status: 200, headers: {get: () => null}, detail: {id: 900206, title: 'Fixture W6ff', release_date: '2006-05-01'}}}, {tools, now: '2026-12-08T10:00:00.000Z'});
  assert.equal(proof.state, 'verified', JSON.stringify(proof));
  await Facts.updateDiaryIdentity(f.env, {set: {W6ff: {reason: 'linking', class: 'intent', tmdb: '900206', evidenceDue: true, pendingEvidence: {subject: {kind: 'letterboxd_lid', value: 'W6ff'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '900206'}, polarity: 'asserts', route: 'ratings_diary', method: 'page_check', sourceRoot: proof.legacyDigest, sourceRef: 'diary:W6ff:legacy:' + proof.legacyDigest, observedAt: '2026-12-08T10:00:00.000Z'}, slug: 'fixture-w6ff-2006', attempts: 0, streak: 0, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'ratings_diary'}}});
  const out = await Identity.resolve(f.env, [{lid: 'W6ff', slug: 'fixture-w6ff-2006'}], opts());
  // read-first legacy obligation: the OLD coordinator path settled it — its single lid-key receipt and the
  // legacy-rooted evidence row prove the adapter branch (two-key S2 commit, common root) never ran
  assert.equal(hits('boxd.it/W6ff'), 1, 'exactly the legacy path\'s one bounded check');
  assert.deepEqual(rows(f.file, "SELECT operation_key FROM canonical_write_receipt WHERE operation_key LIKE 'admission:tmdb:%'"), [], 'no S2 tmdb-key reservation was made — the legacy path handled this entry');
  assert.equal(out.counts.verified + out.counts.repaired, 1, JSON.stringify(out.counts));
  assert.ok(evidenceRows(f).length >= 1, 'the legacy path recorded its evidence: ' + JSON.stringify(evidenceRows(f)));
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900206'), {watched: 1, actual_rating: 3});
}

// ===== 7. the shared Watchlist caller runs its own unified branch (AIR-826, preserved through this merge) =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W7gg', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:7'}]);
  add('W7gg', 'fixture-w7gg-2007', '900207', 'Fixture W7gg', 2007);
  const out = await Identity.resolve(f.env, [{lid: 'W7gg', slug: 'fixture-w7gg-2007', firstSeenSnapshotId: 'snap-9', firstSeenVersion: 4, queuedAt: '2026-12-07T09:00:00.000Z', guard: ['INSERT INTO watchlist_cas (id, ok) SELECT 1, (SELECT 1)=1 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok', []]}], opts(NOW, {route: 'watchlist_admission'}));
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  const claims = claimRows(f).map(r => [r.scheme, r.value, r.trusted]);
  assert.ok(claims.some(([s, v, t]) => s === 'tmdb' && v === '900207' && t === 1), 'the Watchlist branch committed the TMDB claim: ' + JSON.stringify(claims));
  assert.ok(claims.some(([s, v, t]) => s === 'letterboxd' && v === 'W7gg' && t === 1), 'and the trusted Letterboxd claim at admission (the Watchlist unified writer, preserved through this merge)');
  assert.equal(rows(f.file, "SELECT operation_key FROM canonical_write_receipt WHERE operation_key LIKE 'admission:tmdb:%'").length, 1, 'the Watchlist route used its own S2 admission (one tmdb-key receipt), not the Diary branch');
}

// ===== 8. the step budget gates the adapter before any request =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W8hh', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:8'}]);
  add('W8hh', 'fixture-w8hh-2008', '900208', 'Fixture W8hh', 2008);
  const out = await Identity.resolve(f.env, [{lid: 'W8hh', slug: 'fixture-w8hh-2008'}], opts(NOW, {remaining: () => 5000}));
  assert.equal(calls.length, 0, 'no request under an exhausted budget');
  assert.equal(out.counts.verified, 0);
  assert.deepEqual(filmRows(f), []);
}

// ===== 9. legacy root adoption through the wiring (watchlist-route legacy row keeps the one root) =====
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900209', [['tmdb', '900209']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W9ii', watchedDate: '2026-12-07', rating: 5, ratingState: 'rated', sourceRef: 'diary:viewing:9'}]);
  add('W9ii', 'fixture-w9ii-2009', '900209', 'Fixture W9ii', 2009);
  const proof = await classifyDiaryCheck({lid: 'W9ii', slug: 'fixture-w9ii-2009', page: {kind: 'response', status: 200, headers: {get: () => null}, html: `<html><head><link rel="shortlink" href="https://boxd.it/W9ii"><meta property="og:title" content="Fixture W9ii (2009)"><script type="application/ld+json">${JSON.stringify({name: 'Fixture W9ii', releasedEvent: [{startDate: '2009'}]})}</script></head><body data-tmdb-type="movie" data-tmdb-id="900209"></body></html>`, finalUrl: 'https://letterboxd.com/film/fixture-w9ii-2009/'}, detail: {kind: 'response', status: 200, headers: {get: () => null}, detail: {id: 900209, title: 'Fixture W9ii', release_date: '2009-05-01'}}}, {tools, now: '2026-12-08T10:00:00.000Z'});
  assert.equal(proof.state, 'verified', JSON.stringify(proof));
  const legacyPlan = await planIdentityEvidence({subject: {kind: 'letterboxd_lid', value: 'W9ii'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '900209'}, polarity: 'asserts', route: 'watchlist_admission', method: 'page_check', sourceRoot: proof.legacyDigest, sourceRef: 'diary:W9ii:legacy:' + proof.legacyDigest, observedAt: '2026-12-08T10:00:00.000Z'});
  const r = legacyPlan.row, lit = v => v === null || v === undefined ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'";
  sqlite(f.file, 'INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at) VALUES (' + [
    legacyPlan.evidenceKey, 'film:tmdb:900209', r.subjectKind, r.subjectValue, r.relation, r.objectKind, r.objectValue, r.polarity, r.route, r.method, r.sourceRoot, r.sourceRef, r.sourceScope, r.scopeEvidenceKey, r.supersedesKey, r.observedAt, r.origin, r.reconstructionRun, r.reconstructedFrom, 'legacy-seed-w9ii', STAMP].map(lit).join(',') + ');');
  const out = await Identity.resolve(f.env, [{lid: 'W9ii', slug: 'fixture-w9ii-2009'}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  const roots = evidenceRows(f);
  assert.ok(roots.length >= 1 && roots.every(row => row.source_root === proof.legacyDigest), 'adopted the legacy root, no common-root row: ' + JSON.stringify(roots));
  assert.deepEqual(claimRows(f).map(r2 => [r2.scheme, r2.value]), [['letterboxd', 'W9ii'], ['tmdb', '900209']]);
}

// ===== 10. present-from-D1 reads the ACTUAL canonical owner, never the durable intent as proof =====
{
  resetNet();
  const f = fresh();
  add('W10a', 'fixture-w10a-2010', '900210', 'Fixture W10a', 2010);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W10a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:10'}]);
  const Adapter = vm.runInContext('LetterboxdDiaryAdmission', world);
  const mkTransport = () => ({authorized: true, scope: 'letterboxd',
    follow: async ({lid}) => {const it = site.get(lid); return {kind: 'response', status: 200, headers: {get: () => null}, html: it.html, finalUrl: 'https://letterboxd.com/film/' + it.slug + '/', followCode: lid};},
    movieDetail: async ({tmdb}) => ({kind: 'response', status: 200, headers: {get: () => null}, detail: JSON.parse(movies.get(tmdb))})});
  const cd = {peek: async () => ({mode: 'enforce', skip: false}), after: async () => null};
  const admitted = await Adapter.admitDiaryUnified({DB: f.env.DB}, {lid: 'W10a', slug: 'fixture-w10a-2010', transport: mkTransport(), tools: loadPageTools(), cooldown: cd, now: () => new Date(NOW).toISOString(), fenceOldWriter: async () => true});
  assert.equal(admitted.outcome, 'admitted', JSON.stringify(admitted));
  // a durable intent naming ANOTHER movie: present-from-D1 must surface source_changed, never link the intent
  await Facts.updateDiaryIdentity(f.env, {set: {W10a: {reason: 'network_error', class: 'transport', slug: 'fixture-w10a-2010', attempts: 0, streak: 1, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'ratings_diary', intent: {tmdb: '900211'}}}});
  const before = calls.length;
  const changed = await Identity.resolve(f.env, [{lid: 'W10a', slug: 'fixture-w10a-2010'}], opts(NOW + 120 * 60000));
  assert.equal(calls.length, before, 'present-from-D1 made no source request');
  assert.equal(changed.counts.checked, 0, 'present-from-D1 consumed no source check');
  assert.equal((await pendingOf(f.env, 'W10a'))?.reason, 'source_changed');
  assert.equal(viewRow(f.env.DB, 'tmdb_900211'), null, 'Personal facts were NOT linked to the intended (wrong) movie');
  assert.equal(viewRow(f.env.DB, 'tmdb_900210'), null, 'and not linked to the actual owner either on a source change');
}
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:legacy-9', [['tmdb', '900212']]);
  add('W10b', 'fixture-w10b-2012', '900212', 'Fixture W10b', 2012);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W10b', watchedDate: '2026-12-07', rating: 5, ratingState: 'rated', sourceRef: 'diary:viewing:10b'}]);
  const Adapter = vm.runInContext('LetterboxdDiaryAdmission', world);
  const mkTransport = () => ({authorized: true, scope: 'letterboxd',
    follow: async ({lid}) => {const it = site.get(lid); return {kind: 'response', status: 200, headers: {get: () => null}, html: it.html, finalUrl: 'https://letterboxd.com/film/' + it.slug + '/', followCode: lid};},
    movieDetail: async ({tmdb}) => ({kind: 'response', status: 200, headers: {get: () => null}, detail: JSON.parse(movies.get(tmdb))})});
  const cd = {peek: async () => ({mode: 'enforce', skip: false}), after: async () => null};
  const attached = await Adapter.admitDiaryUnified({DB: f.env.DB}, {lid: 'W10b', slug: 'fixture-w10b-2012', transport: mkTransport(), tools: loadPageTools(), cooldown: cd, now: () => new Date(NOW).toISOString(), fenceOldWriter: async () => true});
  assert.deepEqual([attached.outcome, attached.id], ['attached', 'film:legacy-9'], JSON.stringify(attached));
  await Facts.updateDiaryIdentity(f.env, {set: {W10b: {reason: 'network_error', class: 'transport', slug: 'fixture-w10b-2012', attempts: 0, streak: 1, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: '2026-12-08T09:00:00.000Z', route: 'ratings_diary', intent: {tmdb: '900212'}}}});
  const before = calls.length;
  const out = await Identity.resolve(f.env, [{lid: 'W10b', slug: 'fixture-w10b-2012'}], opts(NOW + 120 * 60000));
  assert.equal(calls.length, before, 'actual-owner present made no source request');
  assert.equal(out.counts.checked, 0, 'and consumed no source check');
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900212'), {watched: 1, actual_rating: 5}, 'linked to the ACTUAL nonliteral owner\'s movie');
}

// ===== 11. actual upstream cooldown semantics: Retry-After, challenge, inter-hop stop, guarded skip =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W11a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:11'}]);
  add('W11a', 'fixture-w11a-2011', '900213', 'Fixture W11a', 2011);
  tmdbOverride = () => http(429, '', {'retry-after': '3600'});
  const out = await Identity.resolve(f.env, [{lid: 'W11a', slug: 'fixture-w11a-2011'}], opts());
  assert.equal(out.counts.verified, 0);
  assert.equal(out.counts.transport, 1, JSON.stringify(out.counts));
  assert.equal(out.outcomes.get('W11a')?.class, 'transport', 'the returned outcome carries the typed transport class, not a re-derived definite');
  assert.equal((await pendingOf(f.env, 'W11a'))?.reason, 'rate_limited');
  const peeked = await vm.runInContext('UpstreamCooldown', world).createCoordinator(f.env, {caller: 'test'}).peek('tmdb');
  assert.equal(peeked.skip, true, 'the TMDB cooldown was recorded from the REAL 429 response');
  const until = Number(peeked.until);
  assert.ok(until > Date.now() + 3000 * 1000 && until <= Date.now() + 3700 * 1000, 'Retry-After honoured: until=' + peeked.until);
  assert.equal(hits('api.themoviedb.org'), 1, 'exactly one detail request was made');
}
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W11b', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:11b'}]);
  site.set('W11b', {slug: 'fixture-w11b-2011', html: '<html><head><title>Just a moment...</title></head><body>cf-chl</body></html>'});
  movies.set('900214', JSON.stringify({id: 900214, title: 'Fixture W11b', original_title: 'Fixture W11b', release_date: '2011-05-01'}));
  const out = await Identity.resolve(f.env, [{lid: 'W11b', slug: 'fixture-w11b-2011'}], opts());
  assert.equal(out.counts.transport, 1, JSON.stringify(out.counts));
  assert.equal((await pendingOf(f.env, 'W11b'))?.reason, 'challenge', 'the challenge class is preserved end-to-end');
  assert.equal(hits('api.themoviedb.org'), 0, 'TMDB was never asked behind a challenge');
  assert.deepEqual(filmRows(f), []);
}
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W11c', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:11c'}]);
  add('W11c', 'fixture-w11c-2011', '900215', 'Fixture W11c', 2011);
  filmOverride = () => http(429, '', {'retry-after': '600'});
  const out = await Identity.resolve(f.env, [{lid: 'W11c', slug: 'fixture-w11c-2011'}], opts());
  assert.equal(out.counts.transport, 1, JSON.stringify(out.counts));
  assert.equal((await pendingOf(f.env, 'W11c'))?.reason, 'rate_limited', 'a cooldown appearing between follow hops stops the check');
  assert.equal(hits('api.themoviedb.org'), 0, 'no detail request after the inter-hop stop');
  const peeked = await vm.runInContext('UpstreamCooldown', world).createCoordinator(f.env, {caller: 'test'}).peek('letterboxd');
  assert.equal(peeked.skip, true, 'the inter-hop 429 was recorded under letterboxd');
}
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W11d', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:11d'}]);
  add('W11d', 'fixture-w11d-2011', '900216', 'Fixture W11d', 2011);
  const until = Date.now() + 3600000;
  sqlite(f.file, "INSERT INTO upstream_cooldown (scope,until_at,reason,retry_after_s,set_by,updated_at) VALUES ('letterboxd'," + until + ",'rate_limited',3600,'test-seed'," + Date.now() + ");");
  const out = await Identity.resolve(f.env, [{lid: 'W11d', slug: 'fixture-w11d-2011'}], opts());
  assert.equal(calls.length, 0, 'an already-guarded cooldown skip made no source request at all');
  const pend = await pendingOf(f.env, 'W11d');
  assert.equal(pend?.reason, 'upstream_cooldown', JSON.stringify(pend));
  assert.ok(Date.parse(pend.nextAttemptAt) >= until - 5000, 'the entry backs off to the cooldown horizon');
  assert.equal(rows(f.file, "SELECT until_at FROM upstream_cooldown WHERE scope='letterboxd'")[0].until_at, until, 'the existing cooldown was not spuriously extended');
}

// ===== 12. late-plan conflict changed before the final write; retained conflict charged once =====
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900217', [['tmdb', '900217']]);
  seedFilm(f.file, 'film:other-2', [['letterboxd', 'W12a']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W12a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:12'}]);
  add('W12a', 'fixture-w12a-2012', '900217', 'Fixture W12a', 2012);
  let cleared = false;
  hook = async url => {
    if (cleared || !url.includes('api.themoviedb.org')) return;
    cleared = true;
    sqlite(f.file, "DELETE FROM film_external_id WHERE film_id='film:other-2' AND scheme='letterboxd';");
  };
  const out = await Identity.resolve(f.env, [{lid: 'W12a', slug: 'fixture-w12a-2012'}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.notEqual((await pendingOf(f.env, 'W12a'))?.reason, 'admission_conflict', 'the changed decision was re-evaluated before the final write, not charged stale');
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900217'), {watched: 1, actual_rating: 4});
}
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900218', [['tmdb', '900218']]);
  seedFilm(f.file, 'film:other-3', [['letterboxd', 'W12b']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W12b', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:12b'}]);
  add('W12b', 'fixture-w12b-2012', '900218', 'Fixture W12b', 2012);
  const first = await Identity.resolve(f.env, [{lid: 'W12b', slug: 'fixture-w12b-2012'}], opts());
  assert.equal(first.counts.verified, 0);
  const pend1 = await pendingOf(f.env, 'W12b');
  assert.deepEqual([pend1?.reason, pend1?.attempts, pend1?.admissionEnvelope?.v, pend1?.admissionEnvelope?.pair?.tmdb],
    ['deferred', 0, 1, '900218'], 'a mutable conflict defers UNCHARGED with the exact retained envelope: ' + JSON.stringify(pend1?.reason));
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W12b', slug: 'fixture-w12b-2012'}], opts());
  assert.equal(calls.length, before, 'the conflict resubmit made no source request');
  const pend2 = await pendingOf(f.env, 'W12b');
  assert.deepEqual([pend2?.reason, pend2?.attempts], ['deferred', 0], 'still uncharged after the fresh S2 decision: no loop of charges');
  assert.equal(JSON.stringify(pend2?.admissionEnvelope), JSON.stringify(pend1.admissionEnvelope), 'the exact envelope is retained across the re-decision');
}

// ===== 13. retained pair under a ledger veto: no link, uncharged defer; veto removed alone admits =====
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900219', [['tmdb', '900219']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W13a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:13'}]);
  add('W13a', 'fixture-w13a-2013', '900219', 'Fixture W13a', 2013);
  const sha = s2 => createHash('sha256').update(s2).digest('hex');
  sqlite(f.file, "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('" + sha('veto-W13a') + "','film:x','letterboxd_lid','W13a','same_work','tmdb_movie','900219','refutes','owner_action','owner_statement','" + sha('veto-root-W13a') + "','owner','" + STAMP + "','live','req-veto','" + STAMP + "');");
  const first = await Identity.resolve(f.env, [{lid: 'W13a', slug: 'fixture-w13a-2013'}], opts());
  assert.equal(first.counts.verified, 0, 'a ledger-refuted pair is never linked as if admitted: ' + JSON.stringify(first.counts));
  const pend = await pendingOf(f.env, 'W13a');
  assert.deepEqual([pend?.reason, pend?.attempts], ['deferred', 0], 'the mutable veto refusal defers uncharged (nothing acquired at plan time, so no envelope): ' + JSON.stringify(pend?.reason));
  assert.equal(viewRow(f.env.DB, 'tmdb_900219'), null, 'no Personal link was written over the veto');
  // remove ONLY the veto (claims unchanged): the next step re-decides through S2 to a clean admission
  sqlite(f.file, "DROP TRIGGER film_identity_evidence_no_delete;DELETE FROM film_identity_evidence WHERE evidence_key='" + sha('veto-W13a') + "';");
  const second = await Identity.resolve(f.env, [{lid: 'W13a', slug: 'fixture-w13a-2013'}], opts());
  assert.equal(second.counts.verified, 1, JSON.stringify(second.counts));
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900219'), {watched: 1, actual_rating: 4}, 'linked only after S2 itself admitted the pair');
}

// ===== 14. conflict removed after S2 decides: nothing was ever charged; the envelope then admits =====
{
  resetNet();
  const f = fresh();
  seedFilm(f.file, 'film:tmdb:900220', [['tmdb', '900220']]);
  seedFilm(f.file, 'film:other-4', [['letterboxd', 'W14a']]);
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W14a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:14'}]);
  add('W14a', 'fixture-w14a-2014', '900220', 'Fixture W14a', 2014);
  const first = await Identity.resolve(f.env, [{lid: 'W14a', slug: 'fixture-w14a-2014'}], opts());
  assert.equal(first.counts.verified, 0);
  const pend1 = await pendingOf(f.env, 'W14a');
  assert.deepEqual([pend1?.reason, pend1?.attempts, pend1?.admissionEnvelope?.v], ['deferred', 0, 1],
    'the split-owner conflict deferred uncharged with its envelope (no terminal charge whose bound could go stale): ' + JSON.stringify(pend1?.reason));
  sqlite(f.file, "DELETE FROM film_external_id WHERE film_id='film:other-4' AND scheme='letterboxd';");
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W14a', slug: 'fixture-w14a-2014'}], opts());
  assert.equal(calls.length, before, 'recovery resubmitted the retained envelope with no source request');
  assert.equal(second.counts.verified, 1, JSON.stringify(second.counts));
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900220'), {watched: 1, actual_rating: 4}, 'the next step admits and links the now-single owner');
}

// ===== 15. the persisted typed class survives to the returned outcome (operational reasons stay uncharged) =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W15a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:15'}]);
  add('W15a', 'fixture-w15a-2015', '900221', 'Fixture W15a', 2015);
  await Facts.updateDiaryIdentity(f.env, {set: {W15a: {reason: 'acquire_failed', class: 'transport', slug: 'fixture-w15a-2015', attempts: 0, streak: 1, queuedAt: '2026-12-08T09:00:00.000Z', lastAttemptAt: '2026-12-08T09:00:00.000Z', nextAttemptAt: new Date(NOW + 3600000).toISOString(), route: 'ratings_diary'}}});
  const out = await Identity.resolve(f.env, [{lid: 'W15a', slug: 'fixture-w15a-2015'}], opts());
  const got = out.outcomes.get('W15a');
  assert.deepEqual([got?.class, got?.attempts], ['transport', 0], 'acquire_failed surfaces as transport (uncharged), not re-derived definite: ' + JSON.stringify(got));
  assert.equal(hits('boxd.it/W15a'), 0, 'not due yet: no source request');
}

// ===== 16. an existing Personal link does not settle a tagged envelope: owner replays, other caller defers =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W16a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:16'}]);
  add('W16a', 'fixture-w16a-2016', '900216', 'Fixture W16a', 2016);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W16a')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  const first = await Identity.resolve(f.env, [{lid: 'W16a', slug: 'fixture-w16a-2016'}], opts());
  assert.equal(first.counts.verified, 0);
  const pend1 = await pendingOf(f.env, 'W16a');
  assert.equal(pend1?.admissionEnvelope?.v, 1, 'the generation move retained the tagged envelope');
  hook = null;
  // a Personal link lands meanwhile (inferred or by another route): it does NOT prove the owed Diary evidence
  const bridged = await Facts.bridgeDiaryFilm(f.env, {lid: 'W16a', tmdb: '900216'});
  assert.equal(bridged.state, 'linked', JSON.stringify(bridged));
  const envelopeBefore = JSON.stringify(pend1.admissionEnvelope);
  const beforeWatch = calls.length;
  const watch = await Identity.resolve(f.env, [{lid: 'W16a', slug: 'fixture-w16a-2016'}], opts(NOW + 60000, {route: 'watchlist_admission'}));
  assert.equal(watch.outcomes.get('W16a')?.checked, false, 'the Watchlist caller did not check/settle the Diary envelope entry');
  assert.equal(calls.slice(beforeWatch).some(url => url.includes('W16a') || url.includes('fixture-w16a-2016')), false, 'no source request for the envelope on the other caller');
  assert.equal(JSON.stringify((await pendingOf(f.env, 'W16a'))?.admissionEnvelope), envelopeBefore, 'envelope intact after the Watchlist call despite the existing link');
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W16a', slug: 'fixture-w16a-2016'}], opts(NOW + 120000));
  assert.equal(calls.length, before, 'the owning Diary caller replayed the envelope with no source request');
  assert.equal(second.counts.verified, 1, JSON.stringify(second.counts));
  const settledPend = await pendingOf(f.env, 'W16a');
  assert.ok(!settledPend?.admissionEnvelope, 'S2 proved completion: the envelope is consumed, not shortcut-cleared');
  assert.deepEqual(viewRow(f.env.DB, 'tmdb_900216'), {watched: 1, actual_rating: 4});
}

// ===== 17. ledger unavailable on resubmit: operational refusal preserves the exact envelope, uncharged =====
{
  resetNet();
  const f = fresh();
  await Facts.applyDiaryEvidence(f.env, [{lid: 'W17a', watchedDate: '2026-12-07', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:17'}]);
  add('W17a', 'fixture-w17a-2017', '900217', 'Fixture W17a', 2017);
  let moved = false;
  hook = async url => {
    if (moved || !url.includes('boxd.it/W17a')) return;
    moved = true;
    sqlite(f.file, "DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1;");
  };
  const first = await Identity.resolve(f.env, [{lid: 'W17a', slug: 'fixture-w17a-2017'}], opts());
  assert.equal(first.counts.verified, 0);
  const pend1 = await pendingOf(f.env, 'W17a');
  assert.equal(pend1?.admissionEnvelope?.v, 1);
  hook = null;
  sqlite(f.file, "DROP TABLE film_identity_evidence;");
  const before = calls.length;
  const second = await Identity.resolve(f.env, [{lid: 'W17a', slug: 'fixture-w17a-2017'}], opts());
  assert.equal(calls.length, before, 'ledger-absent resubmit made no source request');
  const pend2 = await pendingOf(f.env, 'W17a');
  assert.deepEqual([pend2?.reason, pend2?.attempts], ['deferred', 0], 'evidence_ledger_absent defers uncharged: ' + JSON.stringify(pend2?.reason));
  assert.equal(JSON.stringify(pend2?.admissionEnvelope), JSON.stringify(pend1.admissionEnvelope), 'the exact retained envelope survives the operational refusal');
  assert.equal(viewRow(f.env.DB, 'tmdb_900217'), null, 'and nothing was linked over the absent ledger');
}

// ===== 18. AIR-996: with the Personal stages open, a new Diary film is held as evidence, admitted, and its facts land on the new Film; no frozen document is written =====
{
  resetNet();
  const f = fresh();
  sqlite(f.file, ['A', 'B', 'C'].map(stage => `INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${stage}','open',1,1,'${STAMP}');`).join(''));
  seedFilm(f.file, 'film:tmdb:900301', [['letterboxd', 'S1old'], ['tmdb', '900301']]);
  const documents = () => rows(f.file, "SELECT key,part,etag FROM ratings_document WHERE key LIKE 'letterboxd/facts/%' ORDER BY key,part");
  const facts = () => rows(f.file, 'SELECT film_id,kind,value FROM personal_fact ORDER BY film_id,kind').map(r => [r.film_id, r.kind, r.value]);
  const row = (lid, rating) => ({lid, watchedDate: '2026-12-07', rating, ratingState: 'rated', sourceRef: 'diary:viewing:' + lid});
  const held = await Facts.applyDiaryEvidence(f.env, [row('S1new', 4.5), row('S1old', 3)]);
  assert.deepEqual([held.written, held.unresolved, held.conflicts], [1, 1, 0], 'the row without a Film does not stop the next one');
  assert.deepEqual(facts(), [['film:tmdb:900301', 'rating', 3], ['film:tmdb:900301', 'watched', 1]]);
  assert.deepEqual(JSON.parse(JSON.stringify(await Facts.attributeHeldFacts(f.env))), {written: 0, changes: []}, 'nothing is attributed before a Film owns the id');
  add('S1new', 'fixture-s1new-2001', '900302', 'Fixture S1new', 2001);
  const out = await Identity.resolve(f.env, [{lid: 'S1new', slug: 'fixture-s1new-2001'}, {lid: 'S1old', slug: 'fixture-s1old-2001'}], opts());
  assert.equal(out.counts.verified, 1, JSON.stringify(out.counts));
  assert.deepEqual(JSON.parse(JSON.stringify(await Facts.attributeHeldFacts(f.env))), {written: 1, changes: [{lid: 'S1new', kind: 'added', rating: 4.5}]}, 'the identity step leaves the attribution, and its report, to the Diary phase');
  assert.deepEqual(facts().slice(2), [['film:tmdb:900302', 'rating', 4.5], ['film:tmdb:900302', 'watched', 1]]);
  assert.deepEqual(rows(f.file, 'SELECT kind,status,film_id FROM personal_source_observation ORDER BY kind'), [{kind: 'rating', status: 'attributed', film_id: 'film:tmdb:900302'}, {kind: 'watched', status: 'attributed', film_id: 'film:tmdb:900302'}]);
  assert.deepEqual(documents(), [], 'no links, fact or identity document was written');
  assert.deepEqual(rows(f.file, 'SELECT COUNT(*) AS n FROM ratings_view'), [{n: 0}]);
}

console.log('letterboxd-diary-unified-wiring: OK');
