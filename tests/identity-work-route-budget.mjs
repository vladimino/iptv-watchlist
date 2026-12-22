import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-623: the D1 queries the candidate lane of GET /api/admin/identity-work already makes at marker `d1`, counted over the REAL
// functions of src/admin/identity-work.js (taken from the source as text), the real Ratings store and admission authority, and a sqlite D1
// stand-in. This is the measured part of the route reserve for the archive evidence read. The Limbo lanes are separate reads with their own bound.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createHash, webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';
import * as LetterboxdAdmissionAuthority from '../src/letterboxd-admission-authority.js';
import * as FilmPersonAuthority from '../src/film-person-authority.js';
import {REQUEST_BUDGET, ROUTE_QUERY_RESERVE} from '../src/identity-work-archive-evidence-read.js';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';

const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'iptv-route-budget-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 27}); if (r.status !== 0) throw new Error(r.stderr);};
const files = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const file = path.join(root, 'route.sqlite');
sqlite(file, files.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
const STAMP = '2026-12-02T10:00:00.000Z';
const q = text => "'" + String(text).replace(/'/g, "''") + "'";
const sha256 = text => createHash('sha256').update(text).digest('hex');
const setDoc = (key, value) => {const body = typeof value === 'string' ? value : JSON.stringify(value); sqlite(file, 'DELETE FROM ratings_document WHERE key=' + q(key) + ';INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (' + q(key) + ',0,' + q(body) + ',' + q(sha256(body)) + ',' + q(STAMP) + ')');};
sqlite(file, "UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3; UPDATE letterboxd_admission_authority SET mode='closed',generation=1; UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + STAMP + "'");
const SHA = 'a'.repeat(64);
const KEY = 'letterboxd/imports/' + SHA + '/rated-candidates.json';
const MANIFEST = 'letterboxd/imports/documents-manifest.json';
const entry = key => ({key, etag: 'e', bytes: 2, sha256: sha256('{}')});
const keys = [entry(KEY)];
setDoc(KEY, {schemaVersion: 1, archiveSha256: SHA, candidates: {c1: {state: 'verified'}}});
setDoc(MANIFEST, {schemaVersion: 1, complete: true, count: keys.length, keys, inventorySha256: sha256(JSON.stringify(keys))});

const take = (source, name) => {const head = '^(?:async )?function ' + name + '\\('; const match = new RegExp(head + '[^\\n]*\\}$', 'm').exec(source) || new RegExp(head + '.*?^}', 'ms').exec(source); assert.ok(match, name + ' exists'); return match[0];};
const workSource = fs.readFileSync('src/admin/identity-work.js', 'utf8');
const bucket = new Proxy({}, {get: () => () => {throw new Error('R2 must not be touched at marker d1');}});
const ctx = vm.createContext({RatingsD1, LetterboxdAdmissionAuthority, FilmPersonAuthority, JSON, Object, Number, Promise, Error, Date, Map, Set, WeakMap, structuredClone, TextEncoder, Uint8Array, crypto: webcrypto, console});
vm.runInContext(scoped('src/letterboxd-admission-documents.js', 'LetterboxdAdmissionDocuments'), ctx);
vm.runInContext(scoped('src/domain/letterboxd-import-registry.js', 'LetterboxdImportRegistry') + '\n' + scoped('src/domain/identity-work-inventory.js', 'IdentityWorkInventory'), ctx);
vm.runInContext(['const IDENTITY_WORK_ADMISSION_CAP=5000;', take(workSource, 'identityWorkAtD1'), take(workSource, 'identityWorkReadRegistry'), take(workSource, 'identityWorkListArchives'), take(workSource, 'identityWorkReadDocument'), take(workSource, 'identityWorkReadAdmissions'),
 'globalThis.api={identityWorkReadRegistry,identityWorkListArchives,identityWorkReadDocument,identityWorkReadAdmissions};'].join('\n'), ctx);
const {api} = ctx;

const db = d1Standin(file);
const env = {DB: db, BUCKET: bucket};
const count = async work => {const before = db.calls.queries; const result = await work(); return {queries: db.calls.queries - before, result};};
const registry = await count(() => api.identityWorkReadRegistry(env));
const archives = await count(() => api.identityWorkListArchives(env));
const document = await count(() => api.identityWorkReadDocument(env, SHA));
const admissions = await count(() => api.identityWorkReadAdmissions(env, SHA));
assert.equal(registry.result.token, 'd1');
assert.equal(document.result.state, 'read_whole');
assert.equal(Array.isArray(admissions.result), true);
const lane = registry.queries + archives.queries + document.queries + admissions.queries;
console.log('identity-work route at marker d1, candidate lane: registry ' + registry.queries + ', archive list ' + archives.queries + ', document ' + document.queries + ', admissions ' + admissions.queries + ', total ' + lane);
// The measured candidate lane is far below the reserve. The Limbo lanes are read separately and are bounded by their own contract.
assert.equal(lane < ROUTE_QUERY_RESERVE / 4, true);
assert.equal(REQUEST_BUDGET.queries + ROUTE_QUERY_RESERVE, 1000);
console.log('identity-work-route-budget: ok');
