import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903. Admin accepted-chunk readback after Stage A is open reads personal_fact.
// The legacy fact document is not a fallback. Scratch schema only. No production read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as PersonalStageA from '../src/personal-stage-a-route.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-air903-readback-'));
const sqlite = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26});
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim() ? JSON.parse(r.stdout) : [];};
const template = path.join(root, 'template.sqlite');
{
  const chain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  assert.equal(sqlite(template, chain.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n')).status, 0);
  assert.equal(sqlite(template, "UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3 WHERE id=1;").status, 0);
}
const ctx = vm.createContext({URL, Date, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, AbortSignal, crypto: webcrypto, structuredClone, console: {...console, log() {}}, PersonalStageA});
vm.runInContext(fs.readFileSync('src/letterboxd-facts.js', 'utf8'), ctx);
vm.runInContext('globalThis.derivedViewIndex=async()=>({});globalThis.viewIndexD1Version=async()=>null;', ctx);
const Facts = vm.runInContext('LetterboxdFacts', ctx);

let n = 0, loseReceipt = false, holdBeforeReadback = false, raiseBeforeReadback = false;
function setup(stageSql) {
  const file = path.join(root, 'c' + (n++) + '.sqlite');
  fs.copyFileSync(template, file);
  assert.equal(sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:101',2,'tmdb:101','Synthetic','2026-10-01T00:00:00.000Z');"
    + "INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:101','tmdb','101',1,0),('film:tmdb:101','letterboxd','a1',1,0);"
    + stageSql).status, 0);
  const r2 = new Map(), etags = new Map(); let rev = 0;
  const BUCKET = {
    async get(key) {return r2.has(key) ? {etag: etags.get(key), json: async () => structuredClone(r2.get(key))} : null;},
    async put(key, value, options = {}) {
      if (loseReceipt && String(key).endsWith('.receipt.json')) {loseReceipt = false; throw new Error('injected receipt loss');}
      const c = options.onlyIf;
      if (c?.etagDoesNotMatch === '*' && r2.has(key) || c?.etagMatches && c.etagMatches !== etags.get(key)) return null;
      r2.set(key, JSON.parse(value)); etags.set(key, String(++rev)); return {etag: String(rev)};
    },
  };
  const DB = d1Standin(file, {onBatch: async statements => {
    const text = statements.map(item => item.text).join('\n');
    if (text.includes('flip_generation AS flip') && text.includes('FROM personal_fact') && !text.includes('personal_floor')) {
      if (holdBeforeReadback) {
        holdBeforeReadback = false;
        assert.equal(sqlite(file, "UPDATE personal_stage SET state='held' WHERE stage='A'").status, 0);
      }
      if (raiseBeforeReadback) {
        raiseBeforeReadback = false;
        assert.equal(sqlite(file, "UPDATE personal_fact SET observed_at='2026-12-15T00:00:00.000Z', observation_id='" + 'g'.repeat(64) + "' WHERE film_id='film:tmdb:101'").status, 0);
      }
    }
  }});
  return {env: {DB, BUCKET}, file};
}
const OPEN = "INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'2026-12-01T00:00:00.000Z');";
const origin = (sha, at) => ({archiveSha256: sha, generatedAt: at, generatedAtSource: 'archive_name'});
const item = (facts) => ({lid: 'a1', tmdb: '101', facts, effectiveOn: {}});
const factRows = file => rows(file, "SELECT kind,observation_id,observed_at FROM personal_fact WHERE film_id='film:tmdb:101' ORDER BY kind");
const factDoc = file => rows(file, "SELECT COUNT(*) AS n FROM ratings_document WHERE key='letterboxd/facts/films/tmdb-101.json'")[0].n;

const open = setup(OPEN);
const sha = 'a'.repeat(64);
loseReceipt = true;
await assert.rejects(() => Facts.commitBaselineChunk(open.env, {origin: origin(sha, '2026-11-01T00:00:00.000Z'), chunk: 0, items: [item({watched: true, rating: 4})]}), error => error.message === 'injected receipt loss');
assert.equal(factRows(open.file).length, 2, 'the relational rows landed before the lost receipt');
assert.equal(factDoc(open.file), 0, 'the legacy fact document was not written');
const committed = await Facts.commitBaselineChunk(open.env, {origin: origin(sha, '2026-11-01T00:00:00.000Z'), chunk: 0, items: [item({watched: true, rating: 4})]});
assert.equal(committed.replay, false);
assert.equal(committed.entries[0].relational, true);
assert.equal(factDoc(open.file), 0);
const replay = await Facts.commitBaselineChunk(open.env, {origin: origin(sha, '2026-11-01T00:00:00.000Z'), chunk: 0, items: [item({watched: true, rating: 4})]});
assert.equal(replay.replay, true);
assert.equal(factRows(open.file).length, 2);

const newer = setup(OPEN);
await Facts.commitBaselineChunk(newer.env, {origin: origin('b'.repeat(64), '2026-11-02T00:00:00.000Z'), chunk: 0, items: [item({watched: true, rating: 5})]});
const kept = factRows(newer.file);
const older = await Facts.commitBaselineChunk(newer.env, {origin: origin('c'.repeat(64), '2026-10-02T00:00:00.000Z'), chunk: 1, items: [item({watched: true, rating: 3})]});
assert.equal(older.outcomes.older, 2);
assert.deepEqual(factRows(newer.file), kept);

const held = setup("INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','held',1,1,'2026-12-01T00:00:00.000Z');");
await assert.rejects(() => Facts.commitBaselineChunk(held.env, {origin: origin('d'.repeat(64), '2026-11-01T00:00:00.000Z'), chunk: 0, items: [item({watched: true})]}), error => error.code === 'stage_a_unavailable');
assert.equal(factRows(held.file).length, 0);

const mismatch = setup("INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',2,1,'2026-12-01T00:00:00.000Z');");
await assert.rejects(() => Facts.commitBaselineChunk(mismatch.env, {origin: origin('e'.repeat(64), '2026-11-01T00:00:00.000Z'), chunk: 0, items: [item({watched: true})]}), error => error.code === 'stage_a_unavailable');

const moved = setup(OPEN);
holdBeforeReadback = true;
await assert.rejects(() => Facts.commitBaselineChunk(moved.env, {origin: origin('f'.repeat(64), '2026-11-01T00:00:00.000Z'), chunk: 0, items: [item({watched: true, rating: 4})]}), error => error.code === 'readback_failed');
assert.equal(rows(moved.file, "SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%receipt.json'")[0].n, 0);
assert.equal(rows(moved.file, "SELECT state FROM personal_stage WHERE stage='A'")[0].state, 'held');

const raised = setup(OPEN);
raiseBeforeReadback = true;
const keptGreater = await Facts.commitBaselineChunk(raised.env, {origin: origin('1'.repeat(64), '2026-11-01T00:00:00.000Z'), chunk: 0, items: [item({watched: true, rating: 4})]});
assert.equal(keptGreater.replay, false);
assert.equal(keptGreater.films, 1);
assert.ok(factRows(raised.file).every(row => row.observation_id === 'g'.repeat(64) && row.observed_at === '2026-12-15T00:00:00.000Z'));

console.log('letterboxd baseline stage A readback: ok');
