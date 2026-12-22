import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-943: the numbered 0076 file is the staged carrier byte for byte between one v75 guard and one bump to 76.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {buildCandidate, CARRIER, NEW_OBJECTS} from '../scripts/watchlist-discovery-receipts-candidate.mjs';
import {STATEMENT_BYTES, migrationStatements} from '../scripts/published-epg-production.mjs';

const FILE = 'migrations/0076_watchlist_discovery_receipts.sql';
const built = buildCandidate();
assert.equal(fs.readFileSync(FILE, 'utf8'), built.text);
assert.equal(built.sha256.length, 64);
assert.equal(built.blob.length, 40);
const text = fs.readFileSync(FILE, 'utf8');
const carrier = fs.readFileSync(CARRIER.file, 'utf8').replace(/\s*$/, '\n');
const marker = '-- ==== carrier ' + CARRIER.file + ' ' + CARRIER.blob;
const at = text.indexOf(marker);
assert.ok(at > 0);
assert.ok(text.includes(carrier), 'the staged DDL is verbatim');
assert.match(text, /version = 75/);
assert.match(text, /SET version = 76/);
for (const statement of migrationStatements(text)) assert.ok(Buffer.byteLength(statement, 'utf8') <= STATEMENT_BYTES, 'a statement exceeds the D1 transport limit');

const run = (file, input) => spawnSync('sqlite3', ['-bail', file], {input, encoding: 'utf8', maxBuffer: 1 << 28});
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const T = '2026-12-14T08:00:00.000Z';
const SHA = 'b'.repeat(64);
const base = migrated(75);
const snapshot = (id, v) => `INSERT INTO watchlist_staging (snapshot_id, attempt_id, expected_count, expected_sha256, started_at) VALUES ('${id}','a-${id}',0,'${SHA}','${T}');`
 + `INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version) VALUES ('${id}',${v},'scan','${T}','${T}',0,'${SHA}',${v - 1});`;
assert.equal(run(base, 'PRAGMA foreign_keys=ON;' + snapshot('s1', 1) + `INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('s1','membership','done','r',1,'${T}');`).status, 0);
const before = JSON.stringify(sql(base, 'SELECT * FROM watchlist_effect'));
const fence = sql(base, "SELECT sql FROM sqlite_master WHERE name='watchlist_listing_seal_fence'")[0].sql;
const shadow = sql(base, "SELECT sql FROM sqlite_master WHERE name='prediction_shadow_ack'")[0].sql;
assert.equal(run(base, 'PRAGMA foreign_keys=ON;\n' + text).status, 0);
assert.equal(version(base), 76);
assert.equal(JSON.stringify(sql(base, 'SELECT * FROM watchlist_effect')), before, 'every effect row is copied');
assert.match(sql(base, "SELECT sql FROM sqlite_master WHERE name='watchlist_effect'")[0].sql, /discovery_handoff/);
assert.equal(sql(base, "SELECT sql FROM sqlite_master WHERE name='watchlist_listing_seal_fence'")[0].sql, fence, 'the 0073 listing fence is unchanged');
assert.equal(sql(base, "SELECT sql FROM sqlite_master WHERE name='prediction_shadow_ack'")[0].sql, shadow, 'the 0075 carrier is unchanged');
assert.deepEqual(sql(base, 'SELECT mode, generation FROM watchlist_discovery_wake'), [{mode: 'off', generation: 0}]);
assert.equal(sql(base, 'SELECT COUNT(*) AS n FROM watchlist_discovery_ack')[0].n, 0);
assert.equal(sql(base, 'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark')[0].n, 0);
assert.equal(sql(base, 'PRAGMA foreign_key_check').length, 0);
assert.equal(sql(base, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_effect_staged'")[0].n, 0);
assert.notEqual(run(base, text).status, 0, 'a second apply is refused');
const wrong = migrated(74);
assert.notEqual(run(wrong, text).status, 0, 'a version 74 database is refused');
assert.equal(version(wrong), 74);
assert.ok(NEW_OBJECTS.includes('watchlist_discovery_ack_lid') && NEW_OBJECTS.includes('watchlist_change_lid'));
console.log('watchlist-discovery-receipts-0076: ok');
