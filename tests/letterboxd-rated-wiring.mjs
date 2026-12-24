// AIR-828 / ADR 0241 slice S5c wiring: the rated-archive identity step admits FRESH checks through the
// unified coordinator (sole-caller replacement), with exact-check lost-reply recovery, kept-legacy-evidence
// precedence, decision-bound terminal guards and mixed old/new convergence. Offline: a sqlite D1 stand-in
// on the real migration chain, the real bundled scope chain in one vm, invented letterboxd/tmdb answers.
// Covered: fresh pending admission (both claims, evidence, both receipts, rating, verified row, actual
// owner id); lost commit reply recovered read-first with NO fetch (envelope + exact evidence row + coherent
// receipt digests); other-archive evidence does not settle; kept legacy evidence is honored before the
// predicate; a history change between refusal and finalization refuses the terminal CAS (no false review);
// old-then-new attach and new-then-old present convergence on one Film.
import {OPEN_C_SQL, EMPTY_MANIFEST_SQL, installStageC, seedAdmissionDoc, readAdmissionDoc, RATED_WRITE} from './reservation-guard-fixture.mjs';
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {scoped, scopedImports, scopedReplacing} from '../scripts/bundle-scope.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {admitRatedArchiveUnified} from '../src/letterboxd-rated-archive-unified.js';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';

import {workerBundle} from './worker-bundle.mjs';
await installStageC();
const tools = loadPageTools();
const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'iptv-rated-wiring-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {}});
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr);};
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : [];};
const files = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const template = path.join(root, 'template.sqlite');
sqlite(template, files.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(template,OPEN_C_SQL+EMPTY_MANIFEST_SQL);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');"
 + "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;";
const STAMP = '2026-12-08T10:00:00.000Z';
// After the decision read of `film_rated_admission` the candidate is read twice: by the claim compare-and-swap (`already`), then by the post-decision readback.
const READBACK = 2;
const NOW = Date.parse('2026-12-08T10:00:00.000Z');
const MANIFEST = 'letterboxd/imports/documents-manifest.json';
const EMPTY_MANIFEST = {schemaVersion: 1, complete: true, count: 0, keys: [], inventorySha256: createHash('sha256').update('[]').digest('hex')};
const sqlText = text => "'" + String(text).replace(/'/g, "''") + "'";
const setDocD1=(file,key,value)=>seedAdmissionDoc(file,key,value);
const getDocD1=(file,key)=>readAdmissionDoc(file,key);
let copies = 0;
const fresh = () => {
  const file = path.join(root, 'w-' + (copies++) + '.sqlite'); fs.copyFileSync(template, file); sqlite(file, OPEN);
  sqlite(file, "UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + STAMP + "'");
  
  return file;
};
const bucket = {async get() {return null;}, async put() {throw new Error('no R2 at d1');}, async delete() {throw new Error('no R2 delete');}, async list() {throw new Error('no R2 list');}};
const headersOf = map => ({get: key => map[String(key).toLowerCase()] ?? null});
const http = (status, body, headers = {}) => ({status, ok: status >= 200 && status < 300, headers: headersOf(headers), async text() {return body;}, async json() {return JSON.parse(body);}});
const site = new Map(), movies = new Map(), calls = [];
const pageHtml = (code, slug, tmdb, title, year, extraHead = '') => '<html><head><link rel="canonical" href="https://letterboxd.com/film/' + slug + '/"><link rel="shortlink" href="https://boxd.it/' + code + '">' + extraHead + '<meta property="og:title" content="' + title + ' (' + year + ')"><meta property="og:url" content="https://letterboxd.com/film/' + slug + '/"><input id="url-field-film-0" type="text" value="https://boxd.it/' + code + '" readonly><script type="application/ld+json">' + JSON.stringify({name: title, releasedEvent: [{'@type': 'PublicationEvent', startDate: String(year)}]}) + '</script></head><body class="film" data-tmdb-type="movie" data-tmdb-id="' + tmdb + '"></body></html>';
const add = (lid, slug, tmdb, title, year, html) => {
  site.set(lid, {slug, html: html || pageHtml(lid, slug, tmdb, title, year)});
  movies.set(tmdb, JSON.stringify({id: Number(tmdb), title, original_title: title, release_date: year + '-05-01'}));
};
let fetchHook = null;
const fetchImpl = async url => {
  url = String(url); calls.push(url);
  if (fetchHook) {const hooked = await fetchHook(url); if (hooked) return hooked;}
  const boxd = /^https:\/\/boxd\.it\/([A-Za-z0-9]+)$/.exec(url);
  if (boxd) {const item = site.get(boxd[1]); return item ? http(301, '', {location: 'https://letterboxd.com/film/' + item.slug + '/'}) : http(404, '');}
  const film = /^https:\/\/letterboxd\.com\/film\/([a-z0-9-]+)\/$/.exec(url);
  if (film) {const item = [...site.values()].find(entry => entry.slug === film[1]); return item ? http(200, item.html) : http(404, '');}
  const tm = /api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
  if (tm && movies.has(tm[1])) return http(200, movies.get(tm[1]));
  return http(404, '');
};
const fetchCalls = () => calls.filter(url => url.includes('boxd.it') || url.includes('themoviedb')).length;
const atNow = () => new Date().toISOString();

// the real bundle scope chain (build.mjs text) up to the d1 coordinator, then the Letterboxd modules + wiring
const bundle = fs.readFileSync('build.mjs', 'utf8');
const built = fs.readFileSync(workerBundle().index, 'utf8');
assert.ok(built, 'the built Worker bundle exists');
const start = built.indexOf('const OrchestrationPolicy=(()=>{');
const begin = built.indexOf('const LetterboxdAdmissionD1=(()=>{');
const end = built.indexOf('\n})();', begin) + '\n})();'.length;
assert.ok(start > 0 && begin > start, 'bundle slice anchors');
const ctx = vm.createContext({URL, Response, Request, Headers, Date, Map, Set, JSON, Object, Number, Promise, TextEncoder, TextDecoder, Uint8Array, AbortSignal, crypto: webcrypto, structuredClone, setTimeout, clearTimeout, console: {...console, log: () => {}}, RatingsD1, fetch: fetchImpl});
Object.assign(ctx,{PersonalStageC:globalThis.PersonalStageC,PersonalStageB:globalThis.PersonalStageB,PersonalStageA:globalThis.PersonalStageA,PersonalFacts:globalThis.PersonalFacts,PersonalGuards:globalThis.PersonalGuards,PersonalControl:globalThis.PersonalControl});
vm.runInContext(built.slice(start, end), ctx);
for (const file of ['src/domain/tmdb-tv-identity.js', 'src/sources.js']) vm.runInContext(fs.readFileSync(file, 'utf8').replace(/^export default/m, 'globalThis.x='), ctx);
vm.runInContext(scoped('src/letterboxd-match.js', 'LetterboxdMatch') + '\n' + scopedReplacing('src/letterboxd-identity.js', 'LetterboxdIdentity', 'const normTitle=LetterboxdMatch.normTitle;\n') + '\n' + scoped('src/domain/letterboxd-rated-admission.js', 'LetterboxdRatedAdmission') + '\n' + scoped('src/domain/letterboxd-import-registry.js', 'LetterboxdImportRegistry'), ctx);
vm.runInContext(scopedImports('src/domain/letterboxd-lid-only-proof.js', 'LetterboxdLidOnlyProof', 'const {TMDB_STATES,pageTmdbObservation}=LetterboxdRatedAdmission;\nconst {LID_ONLY_PROOF_VERSION,lidOnlyProofDigest,normalizeFilmUrl}=LetterboxdLidOnlyDigest;'), ctx);
if(vm.runInContext('typeof PersonalGuards',ctx)==='undefined')vm.runInContext((await import('../scripts/bundle-scope.mjs')).scopedImports('src/personal-guards.js','PersonalGuards','',{extra:['PersonalGuardError']}),ctx);
for (const file of ['src/letterboxd-facts.js', 'src/letterboxd-rated-candidates.js', 'src/letterboxd-diary-identity.js']) vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
vm.runInContext(scopedImports('src/domain/letterboxd-attach-root.js', 'LetterboxdAttachRoot', 'const {agreementNorm}=LetterboxdRatedAdmission;\nconst {normalizeFilmUrl}=LetterboxdLidOnlyDigest;'), ctx);
vm.runInContext(scopedImports('src/claim-ledger-veto.js', 'ClaimLedgerVeto', 'const {failed,one}=FilmPersonAuthority;\nconst {HISTORICAL_INFERRED_RULE}=IdentityEvidenceVocabulary;'), ctx);
vm.runInContext(scopedImports('src/film-admission-unified.js', 'FilmAdmissionUnified', 'const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {RETRY_POLICY,digestOf}=CanonicalReceipts;\nconst {filmWitnessSpecs,ownedAttemptCondition,runOperationKey}=ReceiptOperationKey;\nconst {FILM_ADMISSION_OPERATION,RATED_ADMISSION_ORIGIN}=CanonicalRatedAdmission;\nconst {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\nconst {admissionOperationKey}=LetterboxdAdmissionD1;\nconst {hasLidAdmissionTable,placeIndex}=CanonicalFilmAdmission;\nconst {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\nconst {PAGE_CHECK_ROUTES,evidenceInsertStatement,evidenceKeyOf,evidencePropositionCondition,evidencePropositionRecorded,identityEvidenceStatus,initialSliceShape}=IdentityEvidence;\nconst {claimLedgerEligibleProofGuard,claimLedgerGuard,claimLedgerGuardStatement,readClaimLedgerDecision}=ClaimLedgerVeto;\nconst presentedFilmPolicy=()=>false;'), ctx);
vm.runInContext(scopedImports('src/letterboxd-rated-archive-unified.js', 'LetterboxdRatedArchiveUnified', 'const {pageEvidence}=LetterboxdIdentity;\nconst {identityEvidenceStatus,planIdentityEvidence,readEvidence}=IdentityEvidence;\nconst {tmdbCheckState}=LetterboxdRatedAdmission;\nconst {attachRoot}=LetterboxdAttachRoot;\nconst {admitUnified}=FilmAdmissionUnified;\n'), ctx);
vm.runInContext(scoped('src/letterboxd-admission-documents.js', 'LetterboxdAdmissionDocuments'), ctx);
vm.runInContext("globalThis.derivedViewIndex=async env=>RatingsD1.overlayView(env,{});globalThis.viewIndexD1Version=async env=>'d1:r'+(await RatingsD1.readRatingsAuthority(env?.DB??null,env)).generation;", ctx);
const Facts = vm.runInContext('LetterboxdFacts', ctx), D1 = vm.runInContext('LetterboxdAdmissionD1', ctx), Candidates = vm.runInContext('LetterboxdRatedCandidates', ctx);
// AIR-1039: after the Stage A flip the known movie ids are every trusted TMDB claim, so a row for a movie admitted already would be reviewed as imported (covered in letterboxd-admission-callers). The wiring of the
// recheck and recovery protocol is exercised with that one reader answering nothing.
Facts.knownMovieIds = async () => [];
const world = file => ({DB: d1Standin(file), BUCKET: bucket, TMDB_API_READ_ACCESS_TOKEN: 'fixture-token'});
const SHA = 'd'.repeat(64);
const KEY = 'letterboxd/imports/' + SHA + '/rated-candidates.json';
const candidateDoc = (code, name, year, extra = {}) => ({schemaVersion: 1, archiveSha256: SHA, generatedAt: '2026-12-08T09:00:00.000Z', candidates: {[code]: {code, state: 'pending', reason: null, rating: 4, observedAt: '2026-12-08T09:00:00.000Z', name, year, historicalTmdb: null, tmdb: null, chunk: 0, registeredAt: '2026-12-08T09:00:00.000Z', enrichment: null, ...extra}}, checkpoint: {cursor: null, stopped: null}});
const claimsOf = (file, filmId) => rows(file, "SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id='" + filmId + "' ORDER BY scheme").map(r => [r.scheme, r.value, r.trusted, r.conflicting]);

// ===== 1. fresh pending row: unified admission through the step, rating tail intact =====
{
  const file = fresh(), env = world(file);
  await setDocD1(file, KEY, candidateDoc('wr1', 'Wired One', 2001));
  add('wr1', 'wired-one-2001', '910001', 'Wired One', 2001);
  calls.length = 0;
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.verified, true, JSON.stringify(out));
  assert.equal(out.filmId, 'film:tmdb:910001', 'actual coordinator owner id');
  assert.deepEqual(claimsOf(file, 'film:tmdb:910001'), [['letterboxd', 'wr1', 1, 0], ['tmdb', '910001', 1, 0]]);
  const ev = rows(file, "SELECT subject_kind,route,method,source_root,source_scope FROM film_identity_evidence WHERE subject_value='wr1'");
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].subject_kind, ev[0].route, ev[0].method, ev[0].source_scope], ['letterboxd_lid', 'letterboxd_rated_archive', 'page_check', SHA]);
  const rec = rows(file, "SELECT operation_key,state,target_id FROM canonical_write_receipt WHERE operation_key IN ('admission:lid:wr1','admission:tmdb:910001') ORDER BY operation_key");
  assert.deepEqual(rec.map(r => [r.operation_key, r.state, r.target_id]), [['admission:lid:wr1', 'applied', 'film:tmdb:910001'], ['admission:tmdb:910001', 'applied', 'film:tmdb:910001']]);
  assert.deepEqual([(await getDocD1(file, KEY)).candidates.wr1.state], ['verified']);
  assert.ok(out.rating && (out.rating.watched !== undefined || Object.keys(out.rating).length > 0), 'rating tail ran: ' + JSON.stringify(out.rating));
}

// ===== 1b. ADR 0277 (AIR-815): a movie page with no year, export with no year, TMDB release_date "" -> admitted by the step =====
{
  const file = fresh(), env = world(file);
  await setDocD1(file, KEY, candidateDoc('wr0y', 'Wired Unreleased', null));
  add('wr0y', 'wired-unreleased', '910100', 'Wired Unreleased', 2001, pageHtml('wr0y', 'wired-unreleased', '910100', 'Wired Unreleased', 2001).replace('Wired Unreleased (2001)', 'Wired Unreleased').replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '<script type="application/ld+json">{"@type":"Movie","name":"Wired Unreleased"}</script>'));
  movies.set('910100', JSON.stringify({id: 910100, title: 'Wired Unreleased', original_title: 'Wired Unreleased', release_date: '', status: 'Planned'}));
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.verified, true, JSON.stringify(out));
  assert.deepEqual(rows(file, "SELECT film_id,year FROM film_rated_admission WHERE source_code='wr0y'"), [{film_id: 'film:tmdb:910100', year: null}]);
  assert.deepEqual([(await getDocD1(file, KEY)).candidates.wr0y.state], ['verified']);
}

// ===== 2. lost reply: unified commit landed, process dies before the rating tail -> read-first predicate finishes, no fetch =====
{
  const file = fresh(), env = world(file);
  await setDocD1(file, KEY, candidateDoc('wr2', 'Wired Two', 2002));
  add('wr2', 'wired-two-2002', '910002', 'Wired Two', 2002);
  const realDb = env.DB;
  let armed = false, thrown = false;
  const dying = {...env, DB: {prepare: sql => realDb.prepare(sql), batch: async statements => {
    if (armed && !thrown && statements.some(item => /ratings_document/.test(item.text || '') || RATED_WRITE.test(item.text || ''))) {thrown = true; throw new Error('D1_ERROR: interrupted before rating');}
    const result = await realDb.batch(statements);
    if (statements.some(item => /INSERT INTO film_rated_admission/.test(item.text || ''))) armed = true;
    return result;
  }}};
  await assert.rejects(() => Candidates.identityStep(dying, {sha: SHA, fetchImpl}), () => thrown === true, 'the first invocation dies after the admission commit, before the rating tail');
  const crashed = (await getDocD1(file, KEY)).candidates.wr2;
  assert.deepEqual([crashed.state, crashed.evidenceDue], ['admitting', true], 'obligation is durable on the row');
  assert.ok(crashed.unifiedProof?.evidenceKey, 'the step itself stamped the exact envelope at claim time');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_external_id WHERE film_id='film:tmdb:910002' AND scheme='letterboxd'")[0].n, 1, 'the unified admission committed before the crash');
  calls.length = 0; fetchHook = () => {throw new Error('must not fetch');};
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  fetchHook = null;
  assert.equal(out.verified, true, JSON.stringify(out));
  assert.equal(out.filmId, 'film:tmdb:910002');
  assert.deepEqual(calls, [], 'predicate finished the committed check without any source request');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_identity_evidence WHERE subject_value='wr2'")[0].n, 1, 'no second evidence row manufactured');
  assert.equal((await getDocD1(file, KEY)).candidates.wr2.state, 'verified');
}

// ===== 3. other-archive evidence does not settle this archive's owed check =====
{
  const file = fresh(), env = world(file);
  add('wr3', 'wired-three-2003', '910003', 'Wired Three', 2003);
  const OTHER = 'e'.repeat(64);
  const html = site.get('wr3').html;
  const direct = await admitRatedArchiveUnified(env, {
    item: {code: 'wr3', archiveSha256: OTHER},
    check: {fetched: {html, landing: new URL('https://letterboxd.com/film/wired-three-2003/'), followCode: 'wr3'}, detail: {detail: JSON.parse(movies.get('910003'))}, observedAt: atNow()},
    tools, now: () => new Date().toISOString(),
  }, {fenceOldWriter: async () => true});
  assert.equal(direct.outcome, 'admitted', JSON.stringify(direct));
  const evRow = rows(file, "SELECT source_root,evidence_key FROM film_identity_evidence WHERE subject_value='wr3'")[0];
  // envelope names the OTHER archive's existing row: its key binds scope OTHER, so this archive's recomputed expected key must miss
  const foreignPlan = {evidenceKey: evRow.evidence_key};
  const doc = candidateDoc('wr3', 'Wired Three', 2003);
  doc.candidates.wr3 = {...doc.candidates.wr3, state: 'admitting', intendedTmdb: '910003', filmPath: '/film/wired-three-2003/', enrichment: 'pending', evidenceDue: true, unifiedProof: {root: evRow.source_root, title: 'Wired Three', year: 2003, evidenceKey: foreignPlan.evidenceKey}};
  await setDocD1(file, KEY, doc);
  calls.length = 0;
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.state, 'admitting', 'a foreign/moved envelope defers instead of being overwritten: ' + JSON.stringify(out));
  assert.ok(fetchCalls() > 0, 'the predicate did not settle from other-archive evidence: the owed check was really reacquired');
  assert.deepEqual(rows(file, "SELECT source_scope FROM film_identity_evidence WHERE subject_value='wr3' ORDER BY seq").map(r => r.source_scope), [OTHER], 'the refused stamp stopped before any admission effect for this archive');
  assert.equal((await getDocD1(file, KEY)).candidates.wr3.unifiedProof.evidenceKey, foreignPlan.evidenceKey, 'the foreign envelope was not overwritten');
}

// ===== 4. kept legacy evidence is honored before the predicate =====
{
  const file = fresh(), env = world(file);
  add('wr4', 'wired-four-2004', '910004', 'Wired Four', 2004);
  const html = site.get('wr4').html;
  const direct = await admitRatedArchiveUnified(env, {
    item: {code: 'wr4', archiveSha256: SHA},
    check: {fetched: {html, landing: new URL('https://letterboxd.com/film/wired-four-2004/'), followCode: 'wr4'}, detail: {detail: JSON.parse(movies.get('910004'))}, observedAt: atNow()},
    tools, now: () => new Date().toISOString(),
  }, {fenceOldWriter: async () => true});
  assert.equal(direct.outcome, 'admitted', JSON.stringify(direct));
  const evRow = rows(file, "SELECT source_root,source_ref,observed_at FROM film_identity_evidence WHERE subject_value='wr4'")[0];
  const plan = await planIdentityEvidence({subject: {kind: 'letterboxd_lid', value: 'wr4'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910004'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: evRow.source_root, sourceRef: evRow.source_ref, sourceScope: SHA, observedAt: evRow.observed_at});
  const legacyKept = {subject: {kind: 'letterboxd_short_code', value: 'wr4'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910004'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: 'b'.repeat(64), sourceRef: 'archive-step:' + SHA.slice(0, 12), sourceScope: SHA, observedAt: atNow()};
  const doc = candidateDoc('wr4', 'Wired Four', 2004);
  doc.candidates.wr4 = {...doc.candidates.wr4, state: 'admitting', intendedTmdb: '910004', filmPath: '/film/wired-four-2004/', enrichment: 'pending', evidenceDue: true, pendingEvidence: legacyKept, unifiedProof: {root: evRow.source_root, title: 'Wired Four', year: 2004, evidenceKey: plan.evidenceKey}};
  await setDocD1(file, KEY, doc);
  calls.length = 0;
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.verified, true, JSON.stringify(out));
  assert.deepEqual(calls, [], 'settled from intent + kept evidence recording, no fetch');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_identity_evidence WHERE subject_kind='letterboxd_short_code' AND subject_value='wr4'")[0].n, 1, 'the kept legacy evidence was recorded, not skipped by the predicate');
}

// ===== 5. history moves between refusal and finalization: no false terminal review =====
{
  const file = fresh(), env = world(file);
  const doc = candidateDoc('wr5', 'Wired Five', 2005);
  await setDocD1(file, KEY, doc);
  add('wr5', 'wired-five-2005', '910005', 'Wired Five', 2005, pageHtml('wr5', 'wired-five-2005', '910005', 'Wired Five', 2005, '<link rel="canonical" href="https://letterboxd.com/film/another-film/">'));
  let moved = false;
  fetchHook = async url => {
    if (!moved && String(url).includes('api.themoviedb.org')) {
      moved = true;
      sqlite(file, "INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('late-r5','film_admission','rated_admission_retention','film','film:tmdb:910005','" + '7'.repeat(64) + "',0,2,'pending',1,'" + new Date(Date.now() + 3600000).toISOString() + "','" + STAMP + "','" + STAMP + "','admission:lid:wr5')");
    }
    return null;
  };
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  fetchHook = null;
  assert.equal(moved, true, 'competitor receipt landed during the check');
  assert.notEqual((await getDocD1(file, KEY)).candidates.wr5.state, 'needs_review', 'no terminal review on a moved history: ' + JSON.stringify(out));
  assert.ok(['admitting', 'pending'].includes((await getDocD1(file, KEY)).candidates.wr5.state), JSON.stringify((await getDocD1(file, KEY)).candidates.wr5));
}

// ===== 6. mixed writers: old admission then step attach (actual owner id), then old fresh attempt is present =====
{
  const file = fresh(), env = world(file);
  const SLUGID = 'film:slug-wired06';
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('" + SLUGID + "',1,'tmdb:910006','Wired Six','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('" + SLUGID + "','tmdb','910006',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('" + SLUGID + "','910006','wr6','" + 'a'.repeat(64) + "','Wired Six',2006,'d1','tmdb_910006','" + STAMP + "','seed-6','" + STAMP + "')");
  await setDocD1(file, KEY, candidateDoc('wr6', 'Wired Six', 2006));
  add('wr6', 'wired-six-2006', '910006', 'Wired Six', 2006);
  const attached = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(attached.verified, true, JSON.stringify(attached));
  assert.equal(attached.filmId, SLUGID, 'actual coordinator owner id, not the minting spelling');
  assert.deepEqual(claimsOf(file, SLUGID), [['letterboxd', 'wr6', 1, 0], ['tmdb', '910006', 1, 0]]);
  const before = rows(file, 'SELECT COUNT(*) AS n FROM film')[0].n;
  const oldAgain = await D1.admitVerifiedFilm(env, {kind: 'lid', lid: 'wr6', receipt: {tmdb: '910006', archiveSha256: SHA, title: 'Wired Six', year: 2006}, now: () => new Date().toISOString()});
  assert.equal(oldAgain.outcome, 'present', JSON.stringify(oldAgain));
  assert.equal(rows(file, 'SELECT COUNT(*) AS n FROM film')[0].n, before, 'old writer after unified: no duplicate Film');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_rated_admission WHERE source_code='wr6'")[0].n, 1);
}


// ===== 7. late-plan refusal after reservations: first invocation stays admitting, second re-evaluation terminalizes =====
{
  const file = fresh(), env = world(file);
  await setDocD1(file, KEY, candidateDoc('wr7', 'Wired Seven', 2007));
  add('wr7', 'wired-seven-2007', '910007', 'Wired Seven', 2007);
  let rival = 0;
  const racing = {...env, DB: d1Standin(file, {onBatch: async list => {
    if (!rival && list.some(item => /INSERT INTO film_rated_admission/.test(item.text) && item.text.includes('wr7'))) {
      rival++;
      sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:910099',1,'tmdb:910099','" + STAMP + "');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:910099','910099','wr7','" + 'a'.repeat(64) + "','Rival',1970,'d1','tmdb_910099','" + STAMP + "','rival-7','" + STAMP + "')");
    }
  }})};
  const first = await Candidates.identityStep(racing, {sha: SHA, fetchImpl});
  assert.equal(rival, 1, 'the rival landed between plan and admission batch');
  assert.notEqual(first.state, 'needs_review', 'late-plan conflict is not terminal in the same invocation: ' + JSON.stringify(first));
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_rated_admission WHERE source_code='wr7'")[0].n, 1, 'only the rival admission exists');
  const settled = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(settled.state, 'admitting', 'admission-row conflict defers (advisory re-read is not a CAS assertion): ' + JSON.stringify(settled));
  assert.equal((await getDocD1(file, KEY)).candidates.wr7.intendedTmdb, '910007', 'intent retained for re-evaluation');
}

// ===== 8. split owners (nonzero holders) terminalize under reason-specific assertions =====
{
  const file = fresh(), env = world(file);
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:910008',1,'tmdb:910008','Wired Eight','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:910008','tmdb','910008',1,0,'{}');INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:slug-wired8',1,NULL,'Wired Eight','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:slug-wired8','letterboxd','wr8',1,0,'{}');");
  await setDocD1(file, KEY, candidateDoc('wr8', 'Wired Eight', 2008));
  add('wr8', 'wired-eight-2008', '910008', 'Wired Eight', 2008);
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.deepEqual([out.state, out.reason], ['needs_review', 'split_owners'], JSON.stringify(out));
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_identity_evidence WHERE subject_value='wr8'")[0].n, 0, 'split owners write no evidence');
}

// ===== 9. a live ledger restriction terminalizes as not_proved under the ledger predicate =====
{
  const file = fresh(), env = world(file);
  sqlite(file, "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('" + 'c'.repeat(64) + "','film:x','letterboxd_lid','wr9','same_work','tmdb_movie','910009','restricts','letterboxd_export_import','title_year_search','" + 'd'.repeat(64) + "','x','" + STAMP + "','live','req9','" + STAMP + "')");
  await setDocD1(file, KEY, candidateDoc('wr9', 'Wired Nine', 2009));
  add('wr9', 'wired-nine-2009', '910009', 'Wired Nine', 2009);
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.deepEqual([out.state, out.reason], ['needs_review', 'not_proved'], JSON.stringify(out));
}

// ===== 10. kept legacy obligation on needs_check: legacy writer admits, kept evidence discharged by its recorder, then verified =====
{
  const file = fresh(), env = world(file);
  const doc = candidateDoc('wr10', 'Wired Ten', 2010);
  const keptRoot = 'b'.repeat(64);
  doc.candidates.wr10 = {...doc.candidates.wr10, state: 'admitting', intendedTmdb: '910010', filmPath: '/film/wired-ten-2010/', enrichment: 'pending', evidenceDue: true, pendingEvidence: {subject: {kind: 'letterboxd_short_code', value: 'wr10'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910010'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: keptRoot, sourceRef: 'archive-step:' + SHA.slice(0, 12), sourceScope: SHA, observedAt: STAMP}};
  await setDocD1(file, KEY, doc);
  add('wr10', 'wired-ten-2010', '910010', 'Wired Ten', 2010);
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.verified, true, JSON.stringify(out));
  assert.equal(out.filmId, 'film:tmdb:910010');
  const shortRows = rows(file, "SELECT source_root FROM film_identity_evidence WHERE subject_kind='letterboxd_short_code' AND subject_value='wr10' ORDER BY seq");
  assert.equal(shortRows.length, 2, 'fresh legacy evidence plus the discharged kept evidence: ' + JSON.stringify(shortRows));
  assert.ok(shortRows.some(r => r.source_root === keptRoot), 'the exact original kept root was recorded, not skipped');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_identity_evidence WHERE subject_kind='letterboxd_lid' AND subject_value='wr10'")[0].n, 0, 'the unified writer never ran for this row');
}

// ===== 11. legacy settled recovery carries the actual (non-literal) owner id, without any fetch =====
{
  const file = fresh(), env = world(file);
  const SLUGID = 'film:slug-wired11';
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('" + SLUGID + "',1,'tmdb:910011','Wired Eleven','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('" + SLUGID + "','tmdb','910011',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('" + SLUGID + "','910011','wr11','" + 'a'.repeat(64) + "','Wired Eleven',2011,'d1','tmdb_910011','" + STAMP + "','seed-11','" + STAMP + "');INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('legacy-seed-11','film_admission','rated_admission_retention','film','" + SLUGID + "','" + 'a'.repeat(64) + "',0,2,'pending',1,'" + STAMP + "','" + STAMP + "','" + STAMP + "','admission:lid:wr11');UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='" + STAMP + "' WHERE request_id='legacy-seed-11'");
  const doc = candidateDoc('wr11', 'Wired Eleven', 2011);
  doc.candidates.wr11 = {...doc.candidates.wr11, state: 'admitting', intendedTmdb: '910011', filmPath: '/film/wired-eleven-2011/', enrichment: 'pending', evidenceDue: false};
  await setDocD1(file, KEY, doc);
  add('wr11', 'wired-eleven-2011', '910011', 'Wired Eleven', 2011);
  calls.length = 0;
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.verified, true, JSON.stringify(out));
  assert.equal(out.filmId, SLUGID, 'settled.id carried through, never the minting spelling');
  assert.deepEqual(calls, [], 'settled from the applied legacy attempt without a fetch');
}

// ===== 12. already branch: a failed concurrent evidence recording is nonterminal and never invents the owner =====
{
  const file = fresh(), env = world(file);
  add('wr12', 'wired-twelve-2012', '910012', 'Wired Twelve', 2012);
  const html = site.get('wr12').html;
  const direct = await admitRatedArchiveUnified(env, {
    item: {code: 'wr12', archiveSha256: SHA},
    check: {fetched: {html, landing: new URL('https://letterboxd.com/film/wired-twelve-2012/'), followCode: 'wr12'}, detail: {detail: JSON.parse(movies.get('910012'))}, observedAt: atNow()},
    tools, now: () => new Date().toISOString(),
  }, {fenceOldWriter: async () => true});
  assert.equal(direct.outcome, 'admitted', JSON.stringify(direct));
  const evRow = rows(file, "SELECT evidence_key FROM film_identity_evidence WHERE subject_value='wr12' ORDER BY seq")[0];
  sqlite(file, "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,scope_evidence_key,observed_at,origin,request_id,recorded_at) VALUES ('" + '9'.repeat(64) + "','film:tmdb:910012','letterboxd_lid','wr12','same_work','tmdb_movie','910012','refutes','owner_action','owner_statement','" + '8'.repeat(64) + "','owner-withdraw','" + evRow.evidence_key + "','" + STAMP + "','live','owner-w12','" + STAMP + "')");
  const doc = candidateDoc('wr12', 'Wired Twelve', 2012);
  await setDocD1(file, KEY, doc);
  fetchHook = async url => {
    if (String(url).includes('api.themoviedb.org')) {
      const d = await getDocD1(file, KEY);
      d.candidates.wr12 = {...d.candidates.wr12, state: 'verified', tmdb: '910012', filmPath: '/film/wired-twelve-2012/', enrichment: 'pending'};
      await setDocD1(file, KEY, d);
    }
    return null;
  };
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl, code: 'wr12'});
  fetchHook = null;
  assert.notEqual(out.verified, true, 'failed concurrent evidence recording must not report verified: ' + JSON.stringify(out));
  assert.equal(out.filmId, undefined, 'no fabricated owner id at d1');
  assert.equal((await getDocD1(file, KEY)).candidates.wr12.state, 'verified', 'the concurrent completion itself is not terminalized by the failed recording');
}

// ===== 13. legacy Diary root adoption through the step: one root for the source =====
{
  const file = fresh(), env = world(file);
  const SLUG13 = 'wired-thirteen-2013';
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:910013',1,'tmdb:910013','Wired Thirteen','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:910013','tmdb','910013',1,0,'{}')");
  const legacyDiary = createHash('sha256').update(JSON.stringify({lid: 'wr13', slug: SLUG13, path: '/film/' + SLUG13 + '/', tmdb: '910013', title: 'Wired Thirteen', year: 2013, source: 'letterboxd_diary_page'})).digest('hex');
  const diaryPlan = await planIdentityEvidence({subject: {kind: 'letterboxd_lid', value: 'wr13'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910013'}, polarity: 'asserts', route: 'ratings_diary', method: 'page_check', sourceRoot: legacyDiary, sourceRef: 'diary:wr13', observedAt: STAMP});
  sqlite(file, "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('" + diaryPlan.evidenceKey + "','film:tmdb:910013','letterboxd_lid','wr13','same_work','tmdb_movie','910013','asserts','ratings_diary','page_check','" + legacyDiary + "','diary:wr13','" + STAMP + "','live','diary-seed-13','" + STAMP + "')");
  await setDocD1(file, KEY, candidateDoc('wr13', 'Wired Thirteen', 2013));
  add('wr13', SLUG13, '910013', 'Wired Thirteen', 2013);
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.verified, true, JSON.stringify(out));
  const roots = rows(file, "SELECT route,source_root FROM film_identity_evidence WHERE subject_value='wr13' ORDER BY seq");
  assert.deepEqual(roots.map(r => [r.route, r.source_root === legacyDiary]), [['ratings_diary', true], ['letterboxd_rated_archive', true]], 'archive check adopted the Diary legacy root: ' + JSON.stringify(roots));
}

console.log('letterboxd-rated-wiring: ok');

// ===== 14. refused stamp: a different envelope already stamps the row (same pair/path) -> defer, never overwrite, no admission =====
{
  const file = fresh(), env = world(file);
  const doc = candidateDoc('wr14', 'Wired Fourteen', 2014);
  doc.candidates.wr14 = {...doc.candidates.wr14, state: 'admitting', intendedTmdb: '910014', filmPath: '/film/wired-fourteen-2014/', enrichment: 'pending', evidenceDue: true, unifiedProof: {root: 'c'.repeat(64), evidenceKey: 'f'.repeat(64), title: 'Wired Fourteen', year: 2014, observedAt: STAMP}};
  await setDocD1(file, KEY, doc);
  add('wr14', 'wired-fourteen-2014', '910014', 'Wired Fourteen', 2014);
  const out = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(out.state, 'admitting', JSON.stringify(out));
  const row = (await getDocD1(file, KEY)).candidates.wr14;
  assert.equal(row.unifiedProof.root, 'c'.repeat(64), 'the moved stamp is not overwritten');
  assert.equal(row.state, 'admitting');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_external_id WHERE value='910014'")[0].n, 0, 'no admission effect happened');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_rated_admission WHERE source_code='wr14'")[0].n, 0);
}

// ===== 15. stamp replaced between admission and the rating tail (same pair/path) -> refused before rating, replaced stamp intact =====
{
  const file = fresh(), env = world(file);
  await setDocD1(file, KEY, candidateDoc('wr15', 'Wired Fifteen', 2015));
  add('wr15', 'wired-fifteen-2015', '910015', 'Wired Fifteen', 2015);
  const realDb = env.DB;
  let mutated = false;
  const racing = {...env, DB: {prepare: sql => realDb.prepare(sql), batch: async statements => {
    const result = await realDb.batch(statements);
    if (!mutated && statements.some(item => /INSERT INTO film_rated_admission/.test(item.text || ''))) {
      mutated = true;
      const doc = await getDocD1(file, KEY);
      doc.candidates.wr15 = {...doc.candidates.wr15, unifiedProof: {...doc.candidates.wr15.unifiedProof, root: 'd'.repeat(64), evidenceKey: 'e'.repeat(64)}};
      await setDocD1(file, KEY, doc);
    }
    return result;
  }}};
  const out = await Candidates.identityStep(racing, {sha: SHA, fetchImpl});
  assert.equal(mutated, true, 'the stamp moved between admission and the rating tail');
  assert.notEqual(out.verified, true, JSON.stringify(out));
  assert.equal(out.rating, undefined, 'no rating effect happened');
  const row = (await getDocD1(file, KEY)).candidates.wr15;
  assert.equal(row.state, 'admitting');
  assert.equal(row.unifiedProof.root, 'd'.repeat(64), 'the replaced stamp was not overwritten by this invocation');
}

// ===== 16. fresh evidence recording fails on a kept row: the original kept obligation persists verbatim; retry discharges it =====
{
  const file = fresh(), env = world(file);
  const keptRoot = '3'.repeat(64);
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:910016',1,'tmdb:910016','Wired Sixteen','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:910016','tmdb','910016',1,0,'{}')");
  const doc = candidateDoc('wr16', 'Wired Sixteen', 2016);
  doc.candidates.wr16 = {...doc.candidates.wr16, state: 'admitting', intendedTmdb: '910016', filmPath: '/film/wired-sixteen-2016/', enrichment: 'pending', evidenceDue: true, pendingEvidence: {subject: {kind: 'letterboxd_short_code', value: 'wr16'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910016'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: keptRoot, sourceRef: 'archive-step:' + SHA.slice(0, 12), sourceScope: SHA, observedAt: STAMP}};
  await setDocD1(file, KEY, doc);
  add('wr16', 'wired-sixteen-2016', '910016', 'Wired Sixteen', 2016);
  const realDb = env.DB;
  let thrown = false;
  const failing = {...env, DB: {prepare: sql => realDb.prepare(sql), batch: async statements => {
    if (!thrown && statements.some(item => /INSERT INTO film_identity_evidence/.test(item.text || ''))) {thrown = true; throw new Error('D1_ERROR: evidence write failed');}
    return realDb.batch(statements);
  }}};
  const first = await Candidates.identityStep(failing, {sha: SHA, fetchImpl});
  assert.equal(thrown, true, 'the fresh evidence write failed');
  assert.equal(first.state, 'admitting', JSON.stringify(first));
  const afterFirst = (await getDocD1(file, KEY)).candidates.wr16;
  assert.equal(afterFirst.pendingEvidence?.sourceRoot, keptRoot, 'the original kept obligation was NOT overwritten by the failed fresh recording');
  assert.equal(afterFirst.state, 'admitting');
  assert.equal(rows(file, "SELECT COUNT(*) AS n FROM film_identity_evidence WHERE subject_value='wr16'")[0].n, 0, 'nothing was recorded yet');
  const second = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(second.verified, true, JSON.stringify(second));
  const shortRows = rows(file, "SELECT source_root FROM film_identity_evidence WHERE subject_kind='letterboxd_short_code' AND subject_value='wr16'");
  assert.equal(shortRows.length, 2, 'fresh evidence plus the discharged original kept evidence');
  assert.ok(shortRows.some(r => r.source_root === keptRoot), 'the exact original kept root is recorded on the successful retry');
}

// ===== 17. kept A recorded, another caller replaces only pendingEvidence with B before the final CAS: no verify, B stays pending, then B discharges =====
{
  const file = fresh(), env = world(file);
  const rootA = 'c'.repeat(64), rootB = '5'.repeat(64);
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:910017',1,'tmdb:910017','Wired Seventeen','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:910017','tmdb','910017',1,0,'{}')");
  const keptA = {subject: {kind: 'letterboxd_short_code', value: 'wr17'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910017'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: rootA, sourceRef: 'archive-step:' + SHA.slice(0, 12), sourceScope: SHA, observedAt: STAMP};
  const keptB = {...keptA, sourceRoot: rootB, sourceRef: 'archive-step-replaced:' + SHA.slice(0, 12)};
  const doc = candidateDoc('wr17', 'Wired Seventeen', 2017);
  doc.candidates.wr17 = {...doc.candidates.wr17, state: 'admitting', intendedTmdb: '910017', filmPath: '/film/wired-seventeen-2017/', enrichment: 'pending', evidenceDue: true, pendingEvidence: keptA};
  await setDocD1(file, KEY, doc);
  add('wr17', 'wired-seventeen-2017', '910017', 'Wired Seventeen', 2017);
  const realDb = env.DB;
  let sawEvidence = false, replaced = false;
  const racing = {...env, DB: {prepare: sql => realDb.prepare(sql), batch: async statements => {
    const result = await realDb.batch(statements);
    if (!replaced) {
      if (statements.some(item => /INSERT INTO film_identity_evidence/.test(item.text || ''))) sawEvidence = true;
      else if (sawEvidence) {
        replaced = true;
        const nowDoc = await getDocD1(file, KEY);
        nowDoc.candidates.wr17 = {...nowDoc.candidates.wr17, pendingEvidence: keptB};
        await setDocD1(file, KEY, nowDoc);
      }
    }
    return result;
  }}};
  const first = await Candidates.identityStep(racing, {sha: SHA, fetchImpl});
  assert.equal(replaced, true, 'the row was replaced between the evidence record and the final CAS');
  assert.equal(first.verified, false, 'the row must not verify with a replaced pendingEvidence: ' + JSON.stringify(first));
  const row1 = (await getDocD1(file, KEY)).candidates.wr17;
  assert.equal(row1.state, 'admitting', 'row stays admitting');
  assert.equal(row1.pendingEvidence?.sourceRoot, rootB, 'the replacement obligation B is what the row carries');
  assert.equal(row1.evidenceDue, true);
  const afterFirst = rows(file, "SELECT source_root FROM film_identity_evidence WHERE subject_value='wr17' ORDER BY seq");
  assert.ok(afterFirst.some(r => r.source_root === rootA), 'the discharged A is recorded: ' + JSON.stringify(afterFirst));
  assert.ok(!afterFirst.some(r => r.source_root === rootB), 'B was never recorded: ' + JSON.stringify(afterFirst));
  const second = await Candidates.identityStep(env, {sha: SHA, fetchImpl});
  assert.equal(second.verified, true, 'B discharges on its own: ' + JSON.stringify(second));
  assert.equal((await getDocD1(file, KEY)).candidates.wr17.state, 'verified');
  const afterSecond = rows(file, "SELECT source_root FROM film_identity_evidence WHERE subject_value='wr17' ORDER BY seq");
  const secondRoots = afterSecond.map(r => r.source_root);
  assert.ok(secondRoots.includes(rootA) && secondRoots.includes(rootB), 'the row verified only after B itself was recorded: ' + JSON.stringify(secondRoots));
}


// ===== 18. fetchless legacy settled recovery: obligation A on the original row, B replaces it before the rating -> no rating, no verify =====
{
  const file = fresh(), env = world(file);
  const SLUGID = 'film:slug-wired18', rootA = 'a1'.repeat(32), rootB = 'b2'.repeat(32);
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('" + SLUGID + "',1,'tmdb:910018','Wired Eighteen','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('" + SLUGID + "','tmdb','910018',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('" + SLUGID + "','910018','wr18','" + 'a'.repeat(64) + "','Wired Eighteen',2018,'d1','tmdb_910018','" + STAMP + "','seed-18','" + STAMP + "');INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('legacy-seed-18','film_admission','rated_admission_retention','film','" + SLUGID + "','" + 'a'.repeat(64) + "',0,2,'pending',1,'" + STAMP + "','" + STAMP + "','" + STAMP + "','admission:lid:wr18');UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='" + STAMP + "' WHERE request_id='legacy-seed-18'");
  const keptA = {subject: {kind: 'letterboxd_short_code', value: 'wr18'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910018'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: rootA, sourceRef: 'archive-step:' + SHA.slice(0, 12), sourceScope: SHA, observedAt: STAMP};
  const keptB = {...keptA, sourceRoot: rootB, sourceRef: 'archive-step-replaced:' + SHA.slice(0, 12)};
  const doc = candidateDoc('wr18', 'Wired Eighteen', 2018);
  doc.candidates.wr18 = {...doc.candidates.wr18, state: 'admitting', intendedTmdb: '910018', filmPath: '/film/wired-eighteen-2018/', enrichment: 'pending', evidenceDue: false, pendingEvidence: keptA};
  await setDocD1(file, KEY, doc);
  add('wr18', 'wired-eighteen-2018', '910018', 'Wired Eighteen', 2018);
  const realDb = env.DB;
  let moved = false;
  const racing = {...env, DB: d1Standin(file, {onQuery: async sql => {
    if (!moved && /film_rated_admission/.test(sql)) {moved = true; const nowDoc = await getDocD1(file, KEY); nowDoc.candidates.wr18 = {...nowDoc.candidates.wr18, pendingEvidence: keptB}; await setDocD1(file, KEY, nowDoc);}
  }})};
  calls.length = 0;
  const out = await Candidates.identityStep(racing, {sha: SHA, fetchImpl});
  assert.equal(moved, true, 'the obligation moved after the original row was read');
  assert.deepEqual(calls, [], 'fetchless recovery');
  assert.notEqual(out.verified, true, JSON.stringify(out));
  assert.equal(out.rating, undefined, 'no rating when the move is observed before the rating');
  const row = (await getDocD1(file, KEY)).candidates.wr18;
  assert.equal(row.state, 'admitting');
  assert.equal(row.pendingEvidence?.sourceRoot, rootB, 'the replacement obligation is intact');
}

// ===== 19. expected absence: the original row had no pendingEvidence, B appears before the rating -> no rating, no verify, B intact =====
{
  const file = fresh(), env = world(file);
  const rootB = '6'.repeat(64);
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:910019',1,'tmdb:910019','Wired Nineteen','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:910019','tmdb','910019',1,0,'{}')");
  await setDocD1(file, KEY, candidateDoc('wr19', 'Wired Nineteen', 2019));
  add('wr19', 'wired-nineteen-2019', '910019', 'Wired Nineteen', 2019);
  const keptB = {subject: {kind: 'letterboxd_short_code', value: 'wr19'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910019'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: rootB, sourceRef: 'other-caller:' + SHA.slice(0, 12), sourceScope: SHA, observedAt: STAMP};
  const realDb = env.DB;
  let moved = false;
  const racing = {...env, DB: {prepare: sql => realDb.prepare(sql), batch: async statements => {
    const result = await realDb.batch(statements);
    if (!moved && statements.some(item => /INSERT INTO film_rated_admission/.test(item.text || ''))) {
      moved = true;
      const nowDoc = await getDocD1(file, KEY);
      nowDoc.candidates.wr19 = {...nowDoc.candidates.wr19, pendingEvidence: keptB};
      await setDocD1(file, KEY, nowDoc);
    }
    return result;
  }}};
  const out = await Candidates.identityStep(racing, {sha: SHA, fetchImpl});
  assert.equal(moved, true, 'a new obligation appeared between admission and the rating tail');
  assert.notEqual(out.verified, true, JSON.stringify(out));
  assert.equal(out.rating, undefined, 'no rating effect happened');
  const row = (await getDocD1(file, KEY)).candidates.wr19;
  assert.equal(row.state, 'admitting');
  assert.equal(row.pendingEvidence?.sourceRoot, rootB, 'B was neither dropped nor discharged by this attempt');
}

// ===== 20. retry branch: a TYPED evidence_unrecorded outcome carrying fresh evidence B never overwrites the kept original A =====
{
  const file = fresh(), env = world(file);
  const rootA = '7'.repeat(64), rootB = '8'.repeat(64);
  const keptA = {subject: {kind: 'letterboxd_short_code', value: 'wr20'}, relation: 'same_work', object: {kind: 'tmdb_movie', value: '910020'}, polarity: 'asserts', route: 'letterboxd_rated_archive', method: 'page_check', sourceRoot: rootA, sourceRef: 'archive-step:' + SHA.slice(0, 12), sourceScope: SHA, observedAt: STAMP};
  const freshB = {...keptA, sourceRoot: rootB, sourceRef: 'archive-step-fresh:' + SHA.slice(0, 12)};
  const doc = candidateDoc('wr20', 'Wired Twenty', 2020);
  doc.candidates.wr20 = {...doc.candidates.wr20, state: 'admitting', intendedTmdb: '910020', filmPath: '/film/wired-twenty-2020/', enrichment: 'pending', evidenceDue: true, pendingEvidence: keptA};
  await setDocD1(file, KEY, doc);
  add('wr20', 'wired-twenty-2020', '910020', 'Wired Twenty', 2020);
  const realAdmit = D1.admitVerifiedFilm;
  let typed = false;
  D1.admitVerifiedFilm = async (envArg, input) => {
    const out = await realAdmit(envArg, input);
    if (!typed && input && input.evidence && input.lid === 'wr20' && !input.settleOnly) {typed = true; return {outcome: 'deferred', reason: 'evidence_unrecorded', admitted: true, id: out.id, pendingEvidence: freshB};}
    return out;
  };
  let first;
  try {first = await Candidates.identityStep(env, {sha: SHA, fetchImpl});} finally {D1.admitVerifiedFilm = realAdmit;}
  assert.equal(typed, true, 'the typed evidence_unrecorded outcome was returned by the fresh legacy admission');
  assert.notEqual(first.verified, true, JSON.stringify(first));
  const row = (await getDocD1(file, KEY)).candidates.wr20;
  assert.equal(row.state, 'admitting');
  assert.equal(row.pendingEvidence?.sourceRoot, rootA, 'the original kept obligation A survives unchanged: ' + JSON.stringify(row.pendingEvidence));
}

// ===== 21. already decision, then a NON-matching readback (same pending evidence, row no longer verified on this pair/path): honest deferral, no verified claim =====
{
  const file = fresh(), env = world(file);
  const SLUGID = 'film:slug-wired21';
  sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('" + SLUGID + "',1,'tmdb:910021','Wired TwentyOne','" + STAMP + "');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('" + SLUGID + "','tmdb','910021',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('" + SLUGID + "','910021','wr21','" + 'a'.repeat(64) + "','Wired TwentyOne',2021,'d1','tmdb_910021','" + STAMP + "','seed-21','" + STAMP + "');INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('legacy-seed-21','film_admission','rated_admission_retention','film','" + SLUGID + "','" + 'a'.repeat(64) + "',0,2,'pending',1,'" + STAMP + "','" + STAMP + "','" + STAMP + "','admission:lid:wr21');UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='" + STAMP + "' WHERE request_id='legacy-seed-21'");
  const doc = candidateDoc('wr21', 'Wired TwentyOne', 2021);
  doc.candidates.wr21 = {...doc.candidates.wr21, state: 'admitting', intendedTmdb: '910021', filmPath: '/film/wired-twentyone-2021/', enrichment: 'pending', evidenceDue: false};
  await setDocD1(file, KEY, doc);
  add('wr21', 'wired-twentyone-2021', '910021', 'Wired TwentyOne', 2021);
  const realDb = env.DB;
  let stage = 0, selects = 0;
  const setRow = async patch => {const nowDoc = await getDocD1(file, KEY); nowDoc.candidates.wr21 = {...nowDoc.candidates.wr21, ...patch}; await setDocD1(file, KEY, nowDoc);};
  const racing = {...env, DB: d1Standin(file, {onQuery: async sql => {
    if (stage === 0 && /film_rated_admission/.test(sql)) {stage = 1; await setRow({state: 'verified', tmdb: '910021', intendedTmdb: null});}
    else if (stage === 1 && /FROM personal_rated_candidate WHERE/.test(sql)) {
      selects++;
      if (selects === READBACK) // the candidate read that is the post-decision readback of the already branch
       {stage = 2; await setRow({state: 'admitting', tmdb: null, intendedTmdb: '910021'});}
    }
  }})};
  calls.length = 0;
  const out = await Candidates.identityStep(racing, {sha: SHA, fetchImpl});
  assert.equal(stage, 2, 'the readback saw a row that is no longer verified on this pair/path');
  assert.notEqual(out.verified, true, JSON.stringify(out));
  assert.equal(out.rating, undefined);
}
