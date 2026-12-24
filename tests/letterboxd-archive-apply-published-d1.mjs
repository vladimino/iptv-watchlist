// AIR-1062. The Letterboxd archive preview and confirmed apply (ADR 0066 / 0068) against a published EPG in D1, Film/Person in D1 and the Personal stages open: the
// production shape. Real migration chain, sqlite D1 stand-in, the Worker routes, synthetic archives only. No production read or write.
// The Personal modules are the source imports, not the bundled scopes: in dist the commit at Stage C still fails on the missing PersonalFacts names listed in
// tests/worker-bundle-scope-names.mjs (KNOWN), so the writes asserted here do not happen in the deployed Worker until those names are handed over.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {scoped, scopedImports} from '../scripts/bundle-scope.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {loadArchiveWorker} from './fixtures/letterboxd-archive-worker.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import * as PersonalStageA from '../src/personal-stage-a-route.js';
import * as PersonalControl from '../src/personal-control.js';
import * as PersonalConsumerExits from '../src/personal-consumer-exits.js';
import {OPEN_C_SQL, EMPTY_MANIFEST_SQL, installStageC} from './reservation-guard-fixture.mjs';
await installStageC();
import {exportArchive} from './fixtures/letterboxd-archive.mjs';

const NOW = Date.parse('2026-10-31T09:00:00.000Z'), H = 3600000;
const ORIGIN = 'https://iptv.test';
const RUN = '11111111-1111-4111-8111-111111111111', NEXT = '22222222-2222-4222-8222-222222222222';
const NAME = 'letterboxd-demo-user-2026-10-20-08-15-utc.zip';
const T = '2026-10-30T09:00:00.000Z';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-air1062-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr);};
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim() ? JSON.parse(r.stdout) : [];};
const template = path.join(root, 'template.sqlite');
sqlite(template, fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort().map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));

const records = new Map();
let version = 0;
const bucket = {
  async get(key) {
    const entry = records.get(key);
    if (!entry) return null;
    return {etag: entry.etag, json: async () => JSON.parse(entry.text), text: async () => entry.text, body: {cancel: async () => {}}};
  },
  async put(key, value, options = {}) {
    const current = records.get(key);
    if (options.onlyIf?.etagMatches && current?.etag !== options.onlyIf.etagMatches) return null;
    if (options.onlyIf?.etagDoesNotMatch === '*' && current) return null;
    const etag = 'e' + (++version);
    records.set(key, {text: typeof value === 'string' ? value : new TextDecoder().decode(value), etag});
    return {etag};
  },
};
const {context, worker, resetCache} = loadArchiveWorker({now: NOW, console: {log() {}, warn() {}, error() {}, info() {}, debug() {}}, fetch: async () => {throw new Error('no outbound request');}});
vm.runInContext(scoped('src/film-person-authority.js', 'FilmPersonAuthority'), context);
vm.runInContext(catalogReaderScope(context), context);
vm.runInContext(scopedImports('src/letterboxd-admission-authority.js', 'LetterboxdAdmissionAuthority', 'const {database,failed,one}=FilmPersonAuthority;\n'), context);
vm.runInContext(scoped('src/letterboxd-admission-documents.js', 'LetterboxdAdmissionDocuments'), context);
Object.assign(context, {PublishedEpg, PersonalStageA, PersonalControl, PersonalConsumerExits, PersonalStageC: globalThis.PersonalStageC, PersonalGuards: globalThis.PersonalGuards});

let dbFile, copies = 0, onQuery = null, fault = null;
const db = () => d1Standin(dbFile, {onQuery: async text => {if (onQuery) await onQuery(text);}, onBatch: async statements => {
  if (fault && fault(statements.map(item => item.text + JSON.stringify(item.params || [])).join('\n'))) throw new Error('injected batch loss');
}});
const env = () => ({BUCKET: bucket, DB: db()});

const credits = {directors: [], actors: []};
// The programme copy of `a1` holds a TMDB id the Film does not claim: the claim is the identity (AIR-1031).
const member = (id, title, year, tmdbId) => ({id, tmdbId, title, original: title, titleRu: title, titleStatus: 'verified', year, ...credits, shows: []});
const MEMBERS = [member('a1', 'Alpha', 2001, '999'), member('b2', 'Beta', 2002, '102')];
const programme = run => ({updatedAt: T, runId: run, films: MEMBERS, people: {directors: [], actors: []}});
async function publish(run, expected, at) {
  await PublishedEpg.publishGeneration({DB: d1Standin(dbFile)}, {programmeRunId: run, phase: 'published', expectedProgrammeRunId: expected, programme: programme(run), watchlist: {updatedAt: T, films: []}}, {now: at});
}
const film = (tmdb, lid) => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${tmdb}',2,'tmdb:${tmdb}','Synthetic','${T}');`
  + `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:${tmdb}','tmdb','${tmdb}',1,0),('film:tmdb:${tmdb}','letterboxd','${lid}',1,0);`;
async function seed() {
  records.clear(); version = 0; onQuery = null; fault = null; resetCache();
  dbFile = path.join(root, 'c-' + (copies++) + '.sqlite');
  fs.copyFileSync(template, dbFile);
  sqlite(dbFile, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
    + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
    + "UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=3;UPDATE published_epg_authority SET mode='d1',cutover='open' WHERE id=1;"
    + "UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + T + "';"
    + OPEN_C_SQL + EMPTY_MANIFEST_SQL + "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'" + T + "'),('B','open',1,1,'" + T + "');"
    + film(101, 'a1') + film(102, 'b2'));
  await publish(RUN, null, NOW - 2 * H);
}

async function send(pathName, form) {
  const request = new Request('https://encode.test/', {method: 'POST', body: form});
  const body = new Uint8Array(await request.arrayBuffer());
  const headers = {'Content-Type': request.headers.get('content-type'), 'Content-Length': String(body.length), Origin: ORIGIN, 'Cf-Access-Jwt-Assertion': 'owner-session-assertion', 'X-IPTV-Admin-Action': 'letterboxd_archive_apply'};
  const response = await worker.fetch(new Request(ORIGIN + pathName, {method: 'POST', headers, body}), env(), {waitUntil() {}});
  return {status: response.status, body: await response.json()};
}
const bytes = exportArchive([
  {code: 'a1', name: 'Alpha', year: 2001, watched: true, watchedDate: '2026-09-01', rating: 4},
  {code: 'b2', name: 'Beta', year: 2002, watched: true, rating: 3},
]);
const zip = () => {const form = new FormData(); form.append('archive', new File([bytes], NAME, {type: 'application/zip'})); return form;};
const preview = () => send('/api/admin/letterboxd-archive/preview', zip());
function confirm(answer, key) {
  const batch = answer.batches.chunks.find(item => item.chunk === 0), form = zip();
  for (const [name, value] of Object.entries({chunk: '0', planHash: batch.planHash, programmeRunId: answer.batches.programmeRunId, scopeFingerprint: batch.scopeFingerprint, idempotencyKey: key, accepted: 'true'})) form.append(name, value);
  return send('/api/admin/letterboxd-archive/apply-confirm', form);
}
function apply(confirmation) {
  const form = zip(); form.append('confirmation', JSON.stringify(confirmation));
  return send('/api/admin/letterboxd-archive/apply', form);
}
const facts = () => rows(dbFile, 'SELECT film_id AS film,kind,value,source FROM personal_fact ORDER BY film_id,kind');
const counts = () => rows(dbFile, 'SELECT (SELECT COUNT(*) FROM personal_fact) AS facts,(SELECT COUNT(*) FROM personal_import_intent) AS intents,(SELECT COUNT(*) FROM personal_import_receipt) AS receipts')[0];
const issued = async key => {
  const seen = await preview();
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  const confirmed = await confirm(seen.body, key);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return {seen: seen.body, confirmation: confirmed.body.confirmation};
};

// 1. A still publication is stable, and confirm then apply writes the facts of the claimed Films once.
{
  await seed();
  const seen = await preview();
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.batches.confirmable, true, JSON.stringify(seen.body.batches));
  assert.equal(seen.body.batches.programmeRunId, RUN);
  assert.deepEqual(counts(), {facts: 0, intents: 0, receipts: 0}, 'the preview writes nothing');
  const confirmed = await confirm(seen.body, 'apply-key-00000001');
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual(counts(), {facts: 0, intents: 0, receipts: 0}, 'confirm writes no fact');
  const written = await apply(confirmed.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.equal(written.body.writes, true);
  assert.deepEqual(facts().map(row => [row.film, row.kind, row.source]), [
    ['film:tmdb:101', 'rating', 'letterboxd_export'], ['film:tmdb:101', 'watched', 'letterboxd_export'],
    ['film:tmdb:102', 'rating', 'letterboxd_export'], ['film:tmdb:102', 'watched', 'letterboxd_export'],
  ], 'the member link is the Film claim, not the TMDB id of the programme copy');
  assert.deepEqual(counts(), {facts: 4, intents: 1, receipts: 1});
  const replay = await apply(confirmed.body.confirmation);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.writes, false);
  assert.deepEqual(counts(), {facts: 4, intents: 1, receipts: 1});
  // A second key over the same archive meets the sealed receipt and writes nothing.
  const again = await issued('apply-key-00000002');
  const repeated = await apply(again.confirmation);
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  assert.equal(repeated.body.writes, false);
  assert.deepEqual(counts(), {facts: 4, intents: 1, receipts: 1});
}

// 2. A publication between the two requests, or during one comparison, still refuses before any write.
{
  await seed();
  const first = await issued('apply-key-moved0001');
  await publish(NEXT, RUN, NOW - H);
  const moved = await apply(first.confirmation);
  assert.equal(moved.status, 409);
  assert.equal(moved.body.refusal, 'stale_pin');
  assert.equal((await confirm(first.seen, 'apply-key-moved0002')).body.refusal, 'stale_pin');
  assert.deepEqual(counts(), {facts: 0, intents: 0, receipts: 0});

  for (const step of ['preview', 'confirm', 'apply']) {
    await seed();
    const held = await issued('apply-key-during001');
    let once = true;
    // The publication moves while the comparison reads the programme document: the D1 generation changes under it.
    onQuery = async text => {if (once && /FROM published_epg_document/.test(text)) {once = false; await publish(NEXT, RUN, NOW - H);}};
    if (step === 'preview') {
      const seen = await preview();
      assert.equal(seen.status, 200, JSON.stringify(seen.body));
      assert.equal(seen.body.batches.confirmable, false);
      assert.equal(seen.body.batches.reason, 'facts_changed_during_read');
    } else {
      const refused = step === 'confirm' ? await confirm(held.seen, 'apply-key-during002') : await apply(held.confirmation);
      assert.equal(refused.status, 409, step + JSON.stringify(refused.body));
      assert.equal(refused.body.refusal, 'record_changed', step);
    }
    assert.equal(once, false, 'the publication moved during the ' + step);
    assert.deepEqual(counts(), {facts: 0, intents: 0, receipts: 0}, step);
  }
}

// 3. A claim that moved after the confirmation refuses the apply.
{
  await seed();
  const held = await issued('apply-key-claim0001');
  sqlite(dbFile, "UPDATE film_external_id SET conflicting=1 WHERE film_id='film:tmdb:101' AND scheme='letterboxd';");
  const refused = await apply(held.confirmation);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.deepEqual(counts(), {facts: 0, intents: 0, receipts: 0});
}

// 4. An apply interrupted before its receipt is finished by the same confirmation, without a second observation.
{
  await seed();
  const held = await issued('apply-key-resume001');
  fault = text => text.includes('INSERT INTO personal_import_receipt');
  const lost = await apply(held.confirmation);
  assert.equal(lost.status, 500, JSON.stringify(lost.body));
  assert.deepEqual(counts(), {facts: 4, intents: 1, receipts: 0});
  fault = null;
  const resumed = await apply(held.confirmation);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.deepEqual(counts(), {facts: 4, intents: 1, receipts: 1});
}

// 5. A candidates chunk (a rated film no stored Film matches) is confirmable too: it registers the candidate and writes no fact.
{
  await seed();
  const other = exportArchive([{code: 'qq1', name: 'Unknown Film', year: 1990, watched: true, rating: 4}]);
  const form = () => {const f = new FormData(); f.append('archive', new File([other], NAME, {type: 'application/zip'})); return f;};
  const seen = (await send('/api/admin/letterboxd-archive/preview', form())).body, batch = seen.batches.chunks[0];
  assert.deepEqual([batch.kind, batch.confirmable], ['candidates', true]);
  const first = form();
  for (const [name, value] of Object.entries({chunk: '0', planHash: batch.planHash, programmeRunId: batch.pin, scopeFingerprint: batch.scopeFingerprint, idempotencyKey: 'apply-key-cand00001', accepted: 'true'})) first.append(name, value);
  const confirmed = await send('/api/admin/letterboxd-archive/apply-confirm', first);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const second = form(); second.append('confirmation', JSON.stringify(confirmed.body.confirmation));
  const written = await send('/api/admin/letterboxd-archive/apply', second);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.deepEqual(rows(dbFile, 'SELECT (SELECT COUNT(*) FROM personal_rated_candidate) AS candidates,(SELECT COUNT(*) FROM personal_fact) AS facts')[0], {candidates: 1, facts: 0});
}

console.log('Letterboxd archive preview and apply over a published EPG in D1 (AIR-1062): ok');
