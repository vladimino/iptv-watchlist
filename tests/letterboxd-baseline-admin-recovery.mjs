// AIR-910 / ADR 0258 decisions 4 and 6. Admin accepted-film apply on the real schema at admission marker d1,
// through the Worker routes. Synthetic archive only. No production read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {scoped, scopedImports} from '../scripts/bundle-scope.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {loadArchiveWorker} from './fixtures/letterboxd-archive-worker.mjs';
import * as PersonalStageA from '../src/personal-stage-a-route.js';
import {exportArchive} from './fixtures/letterboxd-archive.mjs';

const NOW = Date.parse('2026-10-31T09:00:00.000Z');
const ORIGIN = 'https://iptv.test';
const G1 = '11111111-1111-4111-8111-111111111111';
const NAME = 'letterboxd-demo-user-2026-10-20-08-15-utc.zip';
const ACCESS = 'owner-session-assertion';
const STAMP = '2026-11-26T10:00:00.000Z';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-air910-admin-'));
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr);};
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text + ';', encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : [];};
const files = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const template = path.join(root, 'template.sqlite');
sqlite(template, files.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
const q = text => "'" + String(text).replace(/'/g, "''") + "'";
const manifestBody = JSON.stringify({schemaVersion: 1, complete: true, count: 0, keys: [], inventorySha256: createHash('sha256').update('[]').digest('hex')});
let copies = 0;
function freshFile() {
  const file = path.join(root, 'c-' + (copies++) + '.sqlite');
  fs.copyFileSync(template, file);
  sqlite(file, "UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;");
  sqlite(file, "UPDATE letterboxd_admission_authority SET mode='closed', generation=1");
  sqlite(file, "UPDATE letterboxd_admission_authority SET mode='d1', generation=2, activated_at=" + q(STAMP));
  sqlite(file, 'INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (' + q('letterboxd/imports/documents-manifest.json') + ',0,' + q(manifestBody) + ',' + q(createHash('sha256').update(manifestBody).digest('hex')) + ',' + q(STAMP) + ')');
  return file;
}
const doc = (file, key) => {const found = rows(file, 'SELECT body FROM ratings_document WHERE key=' + q(key) + ' ORDER BY part'); return found.length ? JSON.parse(found.map(row => row.body).join('')) : null;};
const importCount = file => rows(file, "SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%' AND key NOT LIKE '%documents-manifest.json'")[0].n;

const records = new Map();
let version = 0, fault = null;
const bucket = {
  async get(key) {
    const entry = records.get(key);
    if (!entry) return null;
    return {etag: entry.etag, json: async () => JSON.parse(entry.text), text: async () => entry.text, body: new ReadableStream({start(c) {c.enqueue(new TextEncoder().encode(entry.text)); c.close();}})};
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
const put = (key, value) => records.set(key, {text: JSON.stringify(value), etag: 'e' + (++version)});
const {context, worker, resetCache} = loadArchiveWorker({now: NOW, console: {log() {}, warn() {}, error() {}, info() {}, debug() {}}, fetch: async () => {throw new Error('no outbound request');}});
vm.runInContext(scoped('src/film-person-authority.js', 'FilmPersonAuthority'), context);
vm.runInContext(scopedImports('src/letterboxd-admission-authority.js', 'LetterboxdAdmissionAuthority', 'const {database,failed,one}=FilmPersonAuthority;\n'), context);
vm.runInContext(scoped('src/letterboxd-admission-documents.js', 'LetterboxdAdmissionDocuments'), context);
context.PersonalStageA = PersonalStageA;
const execution = {waitUntil() {}};
let dbFile = freshFile();
let queryLog = null, moveMarkerOnFactRead = false;
const env = () => ({BUCKET: bucket, DB: d1Standin(dbFile, {onBatch: async statements => {
  const text = statements.map(item => item.text).join('\n');
  if (queryLog) queryLog.push(text);
  if (moveMarkerOnFactRead && text.includes('FROM personal_fact') && text.includes('personal_floor') && text.includes('flip_generation AS flip')) {
    moveMarkerOnFactRead = false;
    sqlite(dbFile, "UPDATE personal_stage SET state='held' WHERE stage='A'");
  }
  if (!fault) return;
  const rendered = statements.map(item => item.text + JSON.stringify(item.params || [])).join('\n');
  if (fault(rendered)) {fault = null; throw new Error('injected batch loss');}
}})});

async function encode(init) {
  const request = new Request('https://encode.test/', init);
  return {type: request.headers.get('content-type'), body: new Uint8Array(await request.arrayBuffer())};
}
async function send(pathName, {form, json, access = ACCESS} = {}) {
  const init = form ? {method: 'POST', body: form} : {method: 'POST', body: JSON.stringify(json), headers: {'Content-Type': 'application/json'}};
  const encoded = await encode(init);
  const headers = {'Content-Type': encoded.type, 'Content-Length': String(encoded.body.length), Origin: ORIGIN, ...(access ? {'Cf-Access-Jwt-Assertion': access, 'X-IPTV-Admin-Action': 'letterboxd_archive_apply'} : {})};
  const response = await worker.fetch(new Request(ORIGIN + pathName, {method: 'POST', headers, body: encoded.body}), env(), execution);
  return {status: response.status, body: await response.json()};
}
function seed() {
  records.clear(); version = 0; fault = null; resetCache(); dbFile = freshFile();
  put('epg/published-generation.json', {phase: 'published', programmeRunId: G1, publishedAt: '2026-10-30T09:00:00.000Z'});
  put('titles.json', {}); put('people.json', {}); put('metadata.json', {});
  put('epg/generations/' + G1 + '/programme.json', {runId: G1, updatedAt: '2026-10-30T09:00:00.000Z', films: [{id: 'a1', tmdbId: 101, title: 'Alpha', original: 'Alpha', titleRu: 'Alpha', titleStatus: 'verified', year: 2001, directors: [], actors: [], shows: []}], people: {directors: [], actors: []}, stats: {}});
}
const bytesOf = () => exportArchive([{code: 'a1', name: 'Alpha', year: 2001, watched: true, watchedDate: '2026-09-01', rating: 4}]);
async function preview(bytes) {
  const form = new FormData();
  form.append('archive', new File([bytes], NAME, {type: 'application/zip'}));
  return send('/api/admin/letterboxd-archive/preview', {form, access: null});
}
async function confirm(bytes, answer, key) {
  const batch = answer.batches.chunks.find(item => item.chunk === 0 && item.kind !== 'candidates');
  const form = new FormData();
  form.append('archive', new File([bytes], NAME, {type: 'application/zip'}));
  form.append('chunk', '0');
  form.append('planHash', batch.planHash);
  form.append('programmeRunId', answer.batches.programmeRunId);
  form.append('scopeFingerprint', batch.scopeFingerprint);
  form.append('idempotencyKey', key);
  form.append('accepted', 'true');
  return send('/api/admin/letterboxd-archive/apply-confirm', {form});
}
async function apply(bytes, confirmation) {
  const form = new FormData();
  form.append('archive', new File([bytes], NAME, {type: 'application/zip'}));
  form.append('confirmation', JSON.stringify(confirmation));
  return send('/api/admin/letterboxd-archive/apply', {form});
}
const shaOf = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');

// The retired prefix is the Worker route. It does not parse a body into storage.
{
  seed();
  const before = importCount(dbFile), puts = records.size;
  for (const action of ['validate', 'commit']) {
    const gone = await send('/api/letterboxd/baseline/' + action, {json: {origin: {archiveSha256: 'a'.repeat(64)}, chunk: 0, items: [{lid: 'a1', identity: 'inferred', admit: {title: 'Alpha', year: 2001}}]}, access: null});
    assert.equal(gone.status, 404, action);
  }
  assert.equal(importCount(dbFile), before);
  assert.equal(records.size, puts);
  assert.equal([...records.keys()].some(key => key.startsWith('letterboxd/imports/')), false);
}

// Fresh accepted preview, confirm and apply. The chunk intent and receipt are D1 documents. A newer stored rating stays.
{
  seed();
  const bytes = bytesOf();
  const seen = await preview(bytes);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.writes, false);
  assert.equal(seen.body.batches.chunks.some(item => item.chunk === 0 && item.confirmable), true, JSON.stringify(seen.body.batches));
  const issued = await confirm(bytes, seen.body, 'apply-key-air910-01');
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(issued.body.writes, false);
  const written = await apply(bytes, issued.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.equal(written.body.writes, true);
  const sha = await shaOf(bytes);
  const receipt = doc(dbFile, 'letterboxd/imports/' + sha + '/chunks/0.receipt.json');
  assert.equal(receipt?.itemsHash, seen.body.batches.chunks.find(item => item.chunk === 0 && item.kind !== 'candidates').planHash);
  assert.equal(records.has('letterboxd/imports/' + sha + '/chunks/0.receipt.json'), false, 'no R2 fallback for the receipt');
  assert.equal(records.has('letterboxd/imports/' + sha + '/chunks/0.intent.json'), false);
  const replay = await apply(bytes, issued.body.confirmation);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.writes, false);
  assert.equal(doc(dbFile, 'letterboxd/imports/' + sha + '/chunks/0.receipt.json').itemsHash, receipt.itemsHash);
}

// An open matching intent is finished by the same Admin apply. A foreign intent and a foreign receipt are refused and left unchanged.
{
  seed();
  const bytes = bytesOf();
  const seen = await preview(bytes);
  const issued = await confirm(bytes, seen.body, 'apply-key-air910-02');
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  fault = text => text.includes('.receipt.json');
  const interrupted = await apply(bytes, issued.body.confirmation);
  assert.notEqual(interrupted.status, 200, JSON.stringify(interrupted.body));
  const sha = await shaOf(bytes);
  const intent = doc(dbFile, 'letterboxd/imports/' + sha + '/chunks/0.intent.json');
  assert.ok(intent && intent.itemsHash, 'the interrupted apply opened the D1 intent');
  assert.equal(doc(dbFile, 'letterboxd/imports/' + sha + '/chunks/0.receipt.json'), null);
  const partial = JSON.stringify(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json'));
  assert.ok(partial.includes('letterboxd_export'), 'the interrupted apply already wrote the export observation');
  const resumed = await apply(bytes, issued.body.confirmation);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(doc(dbFile, 'letterboxd/imports/' + sha + '/chunks/0.receipt.json')?.itemsHash, intent.itemsHash);
  assert.equal(JSON.stringify(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json')), partial, 'resume does not add a second observation');
  const again = await apply(bytes, issued.body.confirmation);
  assert.equal(again.body.replayed, true);
  assert.equal(JSON.stringify(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json')), partial);
}

// A foreign intent and a foreign receipt are an Admin conflict. The stored document is unchanged. A newer rating is kept.
{
  seed();
  const Facts = vm.runInContext('LetterboxdFacts', context);
  await Facts.linkFilm(env(), {letterboxd: 'a1', tmdb: '101'});
  const rating = await Facts.observation({factKey: 'tmdb-101', fact: 'rating', value: 5, observedAt: '2026-10-25T00:00:00.000Z', source: 'letterboxd_films_list', sourceRef: 'scan'});
  const watched = await Facts.observation({factKey: 'tmdb-101', fact: 'watched', value: true, observedAt: '2026-10-25T00:00:00.000Z', source: 'letterboxd_films_list', sourceRef: 'scan'});
  await Facts.recordObservations(env(), 'tmdb-101', {letterboxd: 'a1', tmdb: '101'}, [{fact: 'rating', observation: rating}, {fact: 'watched', observation: watched}], {});
  const bytes = bytesOf();
  const seen = await preview(bytes);
  const issued = await confirm(bytes, seen.body, 'apply-key-air910-03');
  const written = await apply(bytes, issued.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const ratingOutcome = written.body.receipt.outcomes.find(item => item.id === 'a1');
  assert.equal(ratingOutcome.outcome, 'skipped_changed');
  assert.equal(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json').rating.value, 5);

  seed();
  const foreignBytes = bytesOf();
  const foreignSeen = await preview(foreignBytes);
  const foreignIssued = await confirm(foreignBytes, foreignSeen.body, 'apply-key-air910-04');
  const sha = await shaOf(foreignBytes);
  const intentKey = 'letterboxd/imports/' + sha + '/chunks/0.intent.json';
  const Docs = vm.runInContext('LetterboxdAdmissionDocuments', context);
  await Docs.casDocument(env(), intentKey, null, () => ({schemaVersion: 1, itemsHash: 'f'.repeat(64), archiveSha256: sha, chunk: 0}));
  const refused = await apply(foreignBytes, foreignIssued.body.confirmation);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code || refused.body.error, 'idempotency_conflict');
  assert.equal(doc(dbFile, intentKey).itemsHash, 'f'.repeat(64));
  assert.equal(records.has(intentKey), false);

  seed();
  const receiptBytes = bytesOf();
  const receiptSeen = await preview(receiptBytes);
  const receiptIssued = await confirm(receiptBytes, receiptSeen.body, 'apply-key-air910-05');
  const receiptSha = await shaOf(receiptBytes);
  const receiptKey = 'letterboxd/imports/' + receiptSha + '/chunks/0.receipt.json';
  await Docs.casDocument(env(), receiptKey, null, () => ({schemaVersion: 1, itemsHash: 'e'.repeat(64), archiveSha256: receiptSha, chunk: 0, entries: []}));
  const receiptRefused = await apply(receiptBytes, receiptIssued.body.confirmation);
  assert.equal(receiptRefused.status, 409);
  assert.equal(doc(dbFile, receiptKey).itemsHash, 'e'.repeat(64));
  assert.equal(records.has(receiptKey), false);
}

// Historical accepted chunk, written by commitBaselineChunk before any Admin confirmation.
// Stage A is in the runtime and not flipped, so the shared writer stays on the document path.
{
  seed();
  const Stage = vm.runInContext('PersonalStageA', context);
  const marker = await Stage.stageAMarker(env());
  assert.equal(marker.authority, 'legacy');
  const Facts = vm.runInContext('LetterboxdFacts', context);
  const bytes = bytesOf();
  const sha = await shaOf(bytes);
  const origin = {archiveSha256: sha, generatedAt: '2026-10-20T08:15:00.000Z', generatedAtSource: 'archive_name'};
  const items = [{lid: 'a1', tmdb: '101', facts: {watched: true, rating: 4}, effectiveOn: {watched: '2026-09-01'}}];
  const committed = await Facts.commitBaselineChunk(env(), {origin, chunk: 0, items});
  assert.equal(committed.replay, false);
  const receiptKey = 'letterboxd/imports/' + sha + '/chunks/0.receipt.json';
  const sealed = doc(dbFile, receiptKey);
  assert.equal(sealed.itemsHash, committed.itemsHash);
  assert.equal(records.has(receiptKey), false);
  const onceDoc = doc(dbFile, 'letterboxd/facts/films/tmdb-101.json');
  assert.equal(onceDoc.rating.source, 'letterboxd_export');
  assert.equal(onceDoc.watched.source, 'letterboxd_export');
  const once = JSON.stringify(onceDoc);
  const seen = await preview(bytes);
  const batch = seen.body.batches.chunks.find(item => item.chunk === 0 && item.kind !== 'candidates');
  assert.equal(batch.planHash, sealed.itemsHash);
  const issued = await confirm(bytes, seen.body, 'apply-key-air910-06');
  const written = await apply(bytes, issued.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.equal(written.body.replayed, true);
  assert.equal(written.body.writes, false);
  assert.equal(written.body.baseline.replay, true, 'the matching receipt is returned by the shared writer');
  assert.equal(JSON.stringify(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json')), once);
  assert.equal(doc(dbFile, receiptKey).itemsHash, sealed.itemsHash);

  seed();
  const openBytes = bytesOf();
  const openSha = await shaOf(openBytes);
  fault = text => text.includes('.receipt.json');
  await assert.rejects(() => Facts.commitBaselineChunk(env(), {origin: {...origin, archiveSha256: openSha}, chunk: 0, items}));
  const intent = doc(dbFile, 'letterboxd/imports/' + openSha + '/chunks/0.intent.json');
  assert.equal(doc(dbFile, 'letterboxd/imports/' + openSha + '/chunks/0.receipt.json'), null);
  const partial = JSON.stringify(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json'));
  assert.ok(partial.includes('letterboxd_export'));
  const openSeen = await preview(openBytes);
  const openBatch = openSeen.body.batches.chunks.find(item => item.chunk === 0 && item.kind !== 'candidates');
  assert.equal(openBatch.planHash, intent.itemsHash);
  const openIssued = await confirm(openBytes, openSeen.body, 'apply-key-air910-07');
  const finished = await apply(openBytes, openIssued.body.confirmation);
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal(finished.body.baseline.replay, false);
  assert.equal(doc(dbFile, 'letterboxd/imports/' + openSha + '/chunks/0.receipt.json').itemsHash, intent.itemsHash);
  assert.equal(JSON.stringify(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json')), partial);
  assert.equal(records.has('letterboxd/imports/' + openSha + '/chunks/0.intent.json'), false);
}

// Stage A open: the retained Admin preview compares rating and watched with the relational row, and apply does not write the legacy fact document.
{
  seed();
  sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0);");
  // The stage A slice fence refuses a legacy link-index write once the flip is recorded. The film is already linked, so apply does not rewrite that document.
  const linked = await vm.runInContext('RatingsD1', context).putOwned(env(), 'letterboxd/facts/links.json', null, {'letterboxd:a1': 'tmdb-101', 'tmdb:101': 'tmdb-101'});
  assert.ok(linked.saved, 'the link index is stored before the flip');
  sqlite(dbFile, "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');");
  const bytes = bytesOf();
  const seen = await preview(bytes);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  const compared = seen.body.details.adds.rows.find(item => item.code === 'a1');
  assert.equal(compared.outcomes.rating, 'new');
  const issued = await confirm(bytes, seen.body, 'apply-key-air903-stage-a');
  const written = await apply(bytes, issued.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.equal(doc(dbFile, 'letterboxd/facts/films/tmdb-101.json'), null);
  const facts = rows(dbFile, "SELECT kind,source FROM personal_fact WHERE film_id='film:tmdb:101' ORDER BY kind");
  assert.deepEqual(facts.map(row => row.kind), ['rating', 'watched']);
  assert.ok(facts.every(row => row.source === 'letterboxd_export'));
  sqlite(dbFile, "UPDATE personal_stage SET state='held' WHERE stage='A'");
  const held = await preview(bytesOf());
  const heldItem = held.body.details.unverified.rows.find(item => item.code === 'a1');
  assert.equal(heldItem.held, 'stage_not_open');
}

// A stale legacy fact document and a newer scan floor do not decide rating or watched once Stage A is open.
{
  seed();
  sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0);");
  const ratings = vm.runInContext('RatingsD1', context);
  const staleObservation = (id, value) => ({value, observedAt: '2026-12-01T00:00:00.000Z', source: 'letterboxd_export', sourceRef: 'stale', observationId: id});
  assert.ok((await ratings.putOwned(env(), 'letterboxd/facts/links.json', null, {'letterboxd:a1': 'tmdb-101', 'tmdb:101': 'tmdb-101'})).saved);
  assert.ok((await ratings.putOwned(env(), 'letterboxd/facts/films/tmdb-101.json', null, {schemaVersion: 1, factKey: 'tmdb-101', links: {letterboxd: 'a1', tmdb: '101'}, rating: staleObservation('c'.repeat(64), 5), watched: staleObservation('d'.repeat(64), true)})).saved);
  assert.ok((await ratings.putOwned(env(), 'letterboxd/facts/scans/films-list.json', null, {schemaVersion: 1, scanId: 'stale-scan', observedAt: '2026-12-01T00:00:00.000Z', total: 1, films: {a1: 5}})).saved);
  const old = '2026-01-01T00:00:00.000Z';
  sqlite(dbFile, "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');"
    + "INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES "
    + "('film:tmdb:101','rating',2,'" + old + "','letterboxd_export','letterboxd:a1','" + 'a'.repeat(64) + "',1,'" + old + "'),"
    + "('film:tmdb:101','watched',1,'" + old + "','letterboxd_export','letterboxd:a1','" + 'b'.repeat(64) + "',1,'" + old + "');"
    + "INSERT INTO personal_floor (film_id,kind,value,observed_at,source,source_key,observation_id,updated_at) VALUES "
    + "('film:tmdb:101','rating',2,'" + old + "','letterboxd_export','letterboxd:a1','" + 'a'.repeat(64) + "','" + old + "'),"
    + "('film:tmdb:101','watched',1,'" + old + "','letterboxd_export','letterboxd:a1','" + 'b'.repeat(64) + "','" + old + "');");
  queryLog = [];
  const seen = await preview(bytesOf());
  const factBatches = queryLog.filter(text => text.includes('FROM personal_fact'));
  queryLog = null;
  assert.equal(factBatches.length, 1, 'rating and watched are read in one batch');
  assert.match(factBatches[0], /flip_generation AS flip/);
  assert.match(factBatches[0], /personal_floor/);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  const compared = seen.body.details.updates.rows.find(item => item.code === 'a1');
  assert.equal(compared.outcomes.rating, 'replaces');
  assert.equal(compared.outcomes.watched, 'replaces');
  const issued = await confirm(bytesOf(), seen.body, 'apply-key-air903-floor');
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const written = await apply(bytesOf(), issued.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const storedFacts = rows(dbFile, "SELECT kind,value,observed_at FROM personal_fact WHERE film_id='film:tmdb:101' ORDER BY kind");
  assert.equal(storedFacts.find(row => row.kind === 'rating').value, 4);
  assert.equal(storedFacts.find(row => row.kind === 'rating').observed_at, '2026-10-20T08:15:00.000Z');
  assert.equal(rows(dbFile, "SELECT observation_id FROM personal_floor WHERE film_id='film:tmdb:101' AND kind='rating'")[0].observation_id, 'a'.repeat(64));
  const replay = await apply(bytesOf(), issued.body.confirmation);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  sqlite(dbFile, "DELETE FROM film_external_id");
  const unresolved = await preview(bytesOf());
  const unresolvedItem = unresolved.body.details.unverified.rows.find(item => item.code === 'a1');
  assert.equal(unresolvedItem.held, 'stage_a_film_unresolved');
}

// The marker is rechecked in the fact batch. A move there fails the preview closed.
{
  seed();
  sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0);"
    + "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');");
  moveMarkerOnFactRead = true;
  const moved = await preview(bytesOf());
  assert.equal(moveMarkerOnFactRead, false);
  assert.equal(moved.status, 200, JSON.stringify(moved.body).slice(0, 500));
  const movedItem = moved.body.details.unverified.rows.find(item => item.code === 'a1');
  assert.equal(movedItem.held, 'stage_not_open');
}

// Accepted claims and no legacy link: preview and apply share the canonical key and do not write the link index.
// A retained lb-* key stays the observation identity for preview, commit and replay.
{
  seed();
  sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0);"
    + "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');");
  const bytes = bytesOf();
  const seen = await preview(bytes);
  assert.equal(seen.status, 200, JSON.stringify(seen.body));
  assert.equal(seen.body.details.adds.rows.find(item => item.code === 'a1').outcomes.rating, 'new');
  const issued = await confirm(bytes, seen.body, 'apply-key-air903-nolinks');
  const written = await apply(bytes, issued.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.equal(doc(dbFile, 'letterboxd/facts/links.json'), null);
  assert.deepEqual(rows(dbFile, "SELECT kind FROM personal_fact WHERE film_id='film:tmdb:101' ORDER BY kind").map(row => row.kind), ['rating', 'watched']);
  const replay = await apply(bytes, issued.body.confirmation);
  assert.equal(replay.body.replayed, true);

  seed();
  sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0);");
  const ratings = vm.runInContext('RatingsD1', context);
  assert.ok((await ratings.putOwned(env(), 'letterboxd/facts/links.json', null, {'letterboxd:a1': 'lb-a1'})).saved);
  sqlite(dbFile, "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');");
  const keptBytes = bytesOf();
  const keptSha = await shaOf(keptBytes);
  const keptSeen = await preview(keptBytes);
  // AIR-996: after the flip the preview neither lists nor fences the frozen link index and scan summaries.
  assert.ok(keptSeen.body.matching.sources.programme, JSON.stringify(Object.keys(keptSeen.body)));
  assert.deepEqual(['links', 'filmsListSummary', 'watchlistSummary'].filter(name => name in keptSeen.body.matching.sources), []);
  const keptIssued = await confirm(keptBytes, keptSeen.body, 'apply-key-air903-retained-key');
  const keptWritten = await apply(keptBytes, keptIssued.body.confirmation);
  assert.equal(keptWritten.status, 200, JSON.stringify(keptWritten.body));
  const Facts = vm.runInContext('LetterboxdFacts', context);
  const at = '2026-10-20T08:15:00.000Z';
  // AIR-996: the observation is keyed by the Film; the key of the frozen index takes no part.
  const byFilm = await Facts.observation({factKey: 'film:tmdb:101', fact: 'rating', value: 4, observedAt: at, source: 'letterboxd_export', sourceRef: keptSha});
  const byFrozenKey = await Facts.observation({factKey: 'lb-a1', fact: 'rating', value: 4, observedAt: at, source: 'letterboxd_export', sourceRef: keptSha});
  assert.equal(rows(dbFile, "SELECT observation_id FROM personal_fact WHERE film_id='film:tmdb:101' AND kind='rating'")[0].observation_id, byFilm.observationId);
  assert.notEqual(byFilm.observationId, byFrozenKey.observationId);
  assert.deepEqual(doc(dbFile, 'letterboxd/facts/links.json'), {'letterboxd:a1': 'lb-a1'});
  const keptReplay = await apply(keptBytes, keptIssued.body.confirmation);
  assert.equal(keptReplay.body.replayed, true);

  // AIR-996: a Film whose Letterboxd id is not claimed yet takes the archive rating through its TMDB claim; one that already holds another id is an item conflict. Neither stops the chunk.
  for (const [held, status] of [[null, 'written'], ['other1', 'conflict']]) {
    seed();
    sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
      + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0)" + (held ? ",('film:tmdb:101','letterboxd','" + held + "',1,0)" : '') + ';'
      + "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');");
    const freshBytes = bytesOf(), freshSeen = await preview(freshBytes);
    if (status === 'conflict') {
      assert.equal(freshSeen.body.proposal.films.aliasConflict, 1, JSON.stringify(freshSeen.body.proposal.films));
      const target = vm.runInContext('LetterboxdFacts', context);
      const committed = await target.commitBaselineChunk(env(), {origin: {archiveSha256: await shaOf(freshBytes), generatedAt: '2026-10-20T08:15:00.000Z', generatedAtSource: 'archive_name'}, chunk: 0, items: [{lid: 'a1', tmdb: '101', facts: {watched: true, rating: 4}}]});
      assert.deepEqual([committed.conflicts, committed.films], [1, 1]);
    } else {
      const freshIssued = await confirm(freshBytes, freshSeen.body, 'apply-key-air996-unclaimed-lid');
      const freshWritten = await apply(freshBytes, freshIssued.body.confirmation);
      assert.equal(freshWritten.status, 200, JSON.stringify(freshWritten.body));
    }
    assert.deepEqual(rows(dbFile, "SELECT kind,source_key FROM personal_fact ORDER BY kind").map(row => row.kind + ' ' + row.source_key), status === 'conflict' ? [] : ['rating tmdb:101', 'watched tmdb:101']);
  }
}

// Open Stage A writes rating and watched only. Watchlist stays a comparison and is not a legacy fact or an applied receipt.
{
  seed();
  put('epg/generations/' + G1 + '/programme.json', {runId: G1, updatedAt: '2026-10-30T09:00:00.000Z', films: [
    {id: 'a1', tmdbId: 101, title: 'Alpha', original: 'Alpha', titleRu: 'Alpha', titleStatus: 'verified', year: 2001, directors: [], actors: [], shows: []},
    {id: 'b1', tmdbId: 102, title: 'Beta', original: 'Beta', titleRu: 'Beta', titleStatus: 'verified', year: 2002, directors: [], actors: [], shows: []},
  ], people: {directors: [], actors: []}, stats: {}});
  sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z'),('film:tmdb:102',2,'tmdb:102','Beta','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0),('film:tmdb:102','tmdb','102',1,0),('film:tmdb:102','letterboxd','b1',1,0);"
    + "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');");
  const bytes = exportArchive([
    {code: 'a1', name: 'Alpha', year: 2001, watched: true, watchedDate: '2026-09-01', rating: 4, watchlist: true},
    {code: 'b1', name: 'Beta', year: 2002, watchlist: true},
  ]);
  const seen = await preview(bytes);
  assert.equal(seen.status, 200, JSON.stringify(seen.body).slice(0, 400));
  const mixed = seen.body.details.adds.rows.find(item => item.code === 'a1');
  assert.equal(mixed.outcomes.rating, 'new');
  assert.equal(mixed.outcomes.watchlist, 'not_applied');
  const only = seen.body.details.notApplied.rows.find(item => item.code === 'b1');
  assert.equal(only.outcomes.watchlist, 'not_applied');
  assert.equal(seen.body.batches.chunks.some(chunk => chunk.kind !== 'candidates' && chunk.films === 1), true);
  const issued = await confirm(bytes, seen.body, 'apply-key-air903-watchlist');
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const written = await apply(bytes, issued.body.confirmation);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.deepEqual(rows(dbFile, "SELECT film_id,kind FROM personal_fact ORDER BY film_id,kind"), [
    {film_id: 'film:tmdb:101', kind: 'rating'}, {film_id: 'film:tmdb:101', kind: 'watched'},
  ]);
  assert.equal(rows(dbFile, "SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/facts/films/%'")[0].n, 0);
  const replay = await apply(bytes, issued.body.confirmation);
  assert.equal(replay.body.replayed, true);
}

// A scope issued before the flip, interrupted after its own intent, resumes after Stage A opens. The stored hash stays. Watchlist is not written.
{
  seed();
  const bytes = exportArchive([{code: 'a1', name: 'Alpha', year: 2001, watched: true, watchedDate: '2026-09-01', rating: 4, watchlist: true}]);
  const sha = await shaOf(bytes);
  const seen = await preview(bytes);
  assert.equal(seen.status, 200, JSON.stringify(seen.body).slice(0, 300));
  const issued = await confirm(bytes, seen.body, 'apply-key-air903-interrupt');
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const issuedHash = seen.body.batches.chunks.find(item => item.chunk === 0 && item.kind !== 'candidates').planHash;
  fault = text => text.includes('.receipt.json');
  const lost = await apply(bytes, issued.body.confirmation);
  assert.equal(lost.status, 500);
  const intentKey = 'letterboxd/imports/' + sha + '/chunks/0.intent.json';
  const intent = doc(dbFile, intentKey);
  assert.equal(intent?.itemsHash, issuedHash);
  assert.equal(doc(dbFile, 'letterboxd/imports/' + sha + '/chunks/0.receipt.json'), null);
  sqlite(dbFile, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0);"
    + "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');");
  const resumed = await apply(bytes, issued.body.confirmation);
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.replayed, false);
  assert.equal(doc(dbFile, 'letterboxd/imports/' + sha + '/chunks/0.receipt.json').itemsHash, issuedHash);
  assert.deepEqual(rows(dbFile, "SELECT kind FROM personal_fact ORDER BY kind").map(row => row.kind), ['rating', 'watched']);
}

console.log('AIR-910 Admin recovery at admission d1: retired Worker prefix, accepted apply, intent resume, receipt replay passed');
