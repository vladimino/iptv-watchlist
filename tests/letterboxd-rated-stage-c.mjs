// AIR-1007: after the Personal Stage C flip the rated-archive step runs on D1 rows. It must still find the candidate it registered and record its rating.
// Offline: a sqlite D1 stand-in on the real migration chain, the real Worker bundle in one vm, invented letterboxd and tmdb answers.
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';

import {workerBundle} from './worker-bundle.mjs';
const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'iptv-rated-wiring-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {}});
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr);};
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : [];};
const files = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const template = path.join(root, 'template.sqlite');
sqlite(template, files.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');"
 + "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;";
const STAMP = '2026-12-08T10:00:00.000Z';
const NOW = Date.parse('2026-12-08T10:00:00.000Z');
const MANIFEST = 'letterboxd/imports/documents-manifest.json';
const EMPTY_MANIFEST = {schemaVersion: 1, complete: true, count: 0, keys: [], inventorySha256: createHash('sha256').update('[]').digest('hex')};
const sqlText = text => "'" + String(text).replace(/'/g, "''") + "'";
const setDocD1 = (file, key, value) => {const body = JSON.stringify(value); sqlite(file, 'DELETE FROM ratings_document WHERE key=' + sqlText(key) + ';INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (' + sqlText(key) + ',0,' + sqlText(body) + ',' + sqlText(createHash('sha256').update(body).digest('hex')) + ',' + sqlText(STAMP) + ')');};
const getDocD1 = (file, key) => {const found = rows(file, 'SELECT body FROM ratings_document WHERE key=' + sqlText(key) + ' ORDER BY part'); return found.length ? JSON.parse(found.map(row => row.body).join('')) : null;};
let copies = 0;
const fresh = () => {
  const file = path.join(root, 'w-' + (copies++) + '.sqlite'); fs.copyFileSync(template, file); sqlite(file, OPEN);
  sqlite(file, "UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + STAMP + "'");
  setDocD1(file, MANIFEST, EMPTY_MANIFEST);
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
  if (fetchHook) {const hooked = fetchHook(url); if (hooked) return hooked;}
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

const source=fs.readFileSync(workerBundle().index,'utf8').replace(/^export default /m,'globalThis.__default=').replace(/^export \{[^}]*\};?/gm,'').replace(/^export (const|async function|function|class) /gm,'$1 ').replace(/^import .*$/gm,'');
const ctx=vm.createContext({URL,URLSearchParams,TextEncoder,TextDecoder,Uint8Array,AbortSignal,AbortController,crypto:webcrypto,structuredClone,console:{log(){},warn(){},error(){}},Response,Request,Headers,setTimeout,clearTimeout,atob,btoa,fetch:()=>{throw new Error('no network');}});
vm.runInContext(source,ctx);
const Facts=vm.runInContext('LetterboxdFacts',ctx),D1=vm.runInContext('LetterboxdAdmissionD1',ctx),Candidates=vm.runInContext('LetterboxdRatedCandidates',ctx);
const world = file => ({DB: d1Standin(file), BUCKET: bucket, TMDB_API_READ_ACCESS_TOKEN: 'fixture-token'});
const SHA = 'd'.repeat(64);
const KEY = 'letterboxd/imports/' + SHA + '/rated-candidates.json';
const candidateDoc = (code, name, year, extra = {}) => ({schemaVersion: 1, archiveSha256: SHA, generatedAt: '2026-12-08T09:00:00.000Z', candidates: {[code]: {code, state: 'pending', reason: null, rating: 4, observedAt: '2026-12-08T09:00:00.000Z', name, year, historicalTmdb: null, tmdb: null, chunk: 0, registeredAt: '2026-12-08T09:00:00.000Z', enrichment: null, ...extra}}, checkpoint: {cursor: null, stopped: null}});
const claimsOf = (file, filmId) => rows(file, "SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id='" + filmId + "' ORDER BY scheme").map(r => [r.scheme, r.value, r.trusted, r.conflicting]);


import {markerSql} from './personal-facts-support.mjs';
import * as PersonalStageC from '../src/personal-stage-c-route.js';
const file=fresh();
sqlite(file,markerSql('A')+markerSql('C')+"INSERT INTO personal_documents_manifest (manifest_id,schema_version,complete,document_count,inventory_sha256,rev,created_at) VALUES ('m',1,1,0,'"+EMPTY_MANIFEST.inventorySha256+"',1,'"+STAMP+"');");
const env=world(file);
const registration={sha:SHA,generatedAt:'2026-12-08T09:00:00.000Z',chunk:0,rows:[{code:'wr1',state:'pending',reason:'unmatched',rating:4,name:'Wired One',year:2001,historicalTmdb:null,disposition:'pending'}]};
assert.deepEqual([...(await Candidates.registerCandidates(env,registration)).added],['wr1']);
assert.deepEqual([...(await Candidates.registerCandidates(env,registration)).added],[],'a repeated registration changes nothing');
add('wr1','wired-one-2001','910001','Wired One',2001);
const row=()=>rows(file,"SELECT state,reason,tmdb FROM personal_rated_candidate WHERE code='wr1'")[0];
// The first step admits the Film; the rating follows on the next one, because the row does not yet hold the unified proof (AIR-1007, second part).
await Candidates.identityStep(env,{sha:SHA,fetchImpl});
await Candidates.identityStep(env,{sha:SHA,fetchImpl});
assert.deepEqual(row(),{state:'verified',reason:null,tmdb:'910001'});
assert.equal(rows(file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,2);

console.log('letterboxd-rated-stage-c: ok');
