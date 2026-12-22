import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-946 O2b: migration 0077 on the real chain. Scratch sqlite only. No production apply.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';

const FILE = 'migrations/0077_catalog_enrichment_repair_index.sql';
const text = fs.readFileSync(FILE, 'utf8');
assert.equal(createHash('sha256').update(text).digest('hex'), 'f6d8219db127b93358d407c550dae0d5383fffbab13d8422dc92f388537c406a');
assert.match(text, /version = 76/);
assert.match(text, /SET version = 77/);
assert.match(text, /CREATE INDEX catalog_enrichment_state_repair/);
assert.doesNotMatch(text, /UPDATE catalog_enrichment_state|INSERT INTO catalog_enrichment_state|DELETE FROM catalog_enrichment_state/);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-0077-'));
const run = (file, sql) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + sql, encoding: 'utf8', maxBuffer: 1 << 26});
const rows = (file, sql) => { const r = sqliteSync(['-json', '-bail', file], {input: sql + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : []; };
const names = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const load = list => list.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n');
const predecessor = path.join(root, 'v76.sqlite');
{ const applied = run(predecessor, load(names.filter(name => name < '0077_'))); if (applied.status !== 0) throw new Error(applied.stderr || applied.stdout); }
assert.equal(rows(predecessor, 'SELECT version FROM schema_contract WHERE id=1')[0].version, 76);
const full = path.join(root, 'full.sqlite');
fs.copyFileSync(predecessor, full);
{ const applied = run(full, text); if (applied.status !== 0) throw new Error(applied.stderr || applied.stdout); }
assert.equal(rows(full, 'SELECT version FROM schema_contract WHERE id=1')[0].version, 77);
assert.match(rows(full, "SELECT sql FROM sqlite_master WHERE name='catalog_enrichment_state_repair'")[0].sql, /part, source, updated_at/);
const before = rows(predecessor, 'SELECT COUNT(*) AS n FROM catalog_enrichment_state')[0].n;
assert.equal(run(predecessor, text).status, 0);
assert.equal(rows(predecessor, 'SELECT version FROM schema_contract WHERE id=1')[0].version, 77);
assert.equal(rows(predecessor, 'SELECT COUNT(*) AS n FROM catalog_enrichment_state')[0].n, before);
assert.notEqual(run(predecessor, text).status, 0, 'a second apply is refused');
const older = path.join(root, 'v75.sqlite');
{ const applied = run(older, load(names.filter(name => name < '0076_'))); if (applied.status !== 0) throw new Error(applied.stderr || applied.stdout); }
assert.notEqual(run(older, text).status, 0, 'a version other than 76 is refused');

const T = '2026-11-26T10:00:00.000Z', FAR = '2099-01-01T00:00:00.000Z', NOW = '2026-11-26T10:00:11.000Z', CUT = '2026-11-26T09:45:11.000Z';
assert.equal(run(predecessor, `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:1',2,NULL,'A','${T}'),('film:tmdb:2',2,NULL,'B','${T}');
 INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,failure_class,held,retry_at,due_since,updated_at,code_version) VALUES
 ('film:tmdb:1','core','tmdb',0,'deferred_repair','repairable',1,'${FAR}','${T}','2026-11-26T08:00:00.000Z','old'),
 ('film:tmdb:2','core','tmdb',0,'deferred_repair','repairable',0,'${FAR}','${T}','2026-11-26T09:00:00.000Z','c1-2'),
 ('film:tmdb:2','localization','tmdb',0,'complete',NULL,0,NULL,'${T}','${T}',NULL);`).status, 0);
const probe = "SELECT 1 FROM catalog_enrichment_state WHERE status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL AND COALESCE(code_version,'')<>'c1-2' LIMIT 1";
const wake = `UPDATE catalog_enrichment_state SET retry_at=NULL WHERE rowid IN (SELECT id FROM (SELECT rowid AS id, ROW_NUMBER() OVER (PARTITION BY part, source ORDER BY updated_at, rowid) AS position FROM catalog_enrichment_state WHERE status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL AND retry_at>'${NOW}' AND film_id<>'film:tmdb:9' AND updated_at<='${CUT}') WHERE position<=20)`;
for (const sql of [probe, wake]) assert.match(run(predecessor, 'EXPLAIN QUERY PLAN ' + sql).stdout, /catalog_enrichment_state_repair/, sql);
assert.doesNotMatch(run(predecessor, 'EXPLAIN QUERY PLAN ' + probe).stdout, /SCAN catalog_enrichment_state\n/);
const digest = () => createHash('sha256').update(JSON.stringify(rows(predecessor, 'SELECT film_id,part,source,held,status,retry_at,code_version FROM catalog_enrichment_state ORDER BY rowid'))).digest('hex');
const copy = path.join(root, 'copy.sqlite');
fs.copyFileSync(predecessor, copy);
assert.equal(run(predecessor, wake).status, 0);
const pairs = `UPDATE catalog_enrichment_state SET retry_at=NULL WHERE rowid IN (SELECT rowid FROM catalog_enrichment_state WHERE part='core' AND source='tmdb' AND status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL AND retry_at>'${NOW}' AND film_id<>'film:tmdb:9' AND updated_at<='${CUT}' ORDER BY updated_at, rowid LIMIT 20)`;
assert.match(run(copy, 'EXPLAIN QUERY PLAN ' + pairs).stdout, /SEARCH catalog_enrichment_state USING INDEX catalog_enrichment_state_repair/);
assert.equal(run(copy, pairs).status, 0);
assert.equal(digest(), createHash('sha256').update(JSON.stringify(rows(copy, 'SELECT film_id,part,source,held,status,retry_at,code_version FROM catalog_enrichment_state ORDER BY rowid'))).digest('hex'));
assert.equal(rows(copy, "SELECT held,retry_at FROM catalog_enrichment_state WHERE film_id='film:tmdb:1'")[0].held, 1, 'a wake clears retry_at and keeps the hold');
console.log('catalog enrichment repair index 0077: ok');
