// AIR-1057: numbered 0097, the Discovery archive head columns.
// Offline scratch sqlite only. Number 0097 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
// The DDL of the design (docs/reference/data/discovery-archive-head.md).
const DESIGN_DDL=`
ALTER TABLE discovery_authority ADD COLUMN archive_head_state TEXT NOT NULL DEFAULT 'r2' CHECK (archive_head_state IN ('r2','held','d1'));
ALTER TABLE discovery_authority ADD COLUMN archive_manifest_id TEXT CHECK (archive_manifest_id IS NULL OR length(archive_manifest_id) BETWEEN 1 AND 80);
ALTER TABLE discovery_authority ADD COLUMN archive_manifest_sha256 TEXT CHECK ((archive_manifest_sha256 IS NULL) = (archive_manifest_id IS NULL) AND (archive_manifest_sha256 IS NULL OR (length(archive_manifest_sha256) = 64 AND archive_manifest_sha256 NOT GLOB '*[^0-9a-f]*')));
ALTER TABLE discovery_authority ADD COLUMN archive_revision INTEGER NOT NULL DEFAULT 0 CHECK (archive_revision >= 0);
`;

const M97 = fs.readFileSync('migrations/0097_discovery_archive_head.sql', 'utf8');
const COLUMNS = ['archive_head_state', 'archive_manifest_id', 'archive_manifest_sha256', 'archive_revision'];
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const others = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'discovery_authority' ORDER BY name");
const marker = file => sql(file, 'SELECT id, mode, cutover, programme_run_id, generation, published_programme_run_id FROM discovery_authority');
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

assert.equal(Op.filePinned(Op.V96_MANIFEST[0], Buffer.from(M97)), true);

// The statements the operator would send: the guard, the four columns of the reviewed design, the version step.
const statements = migrationStatements(M97);
assert.equal(statements.length, 6);
assert.deepEqual(statements.slice(1, 5), DESIGN_DDL.trim().split('\n').map(line => line.replace(/;$/, '')), 'the columns are the design DDL, byte for byte');
assert.match(statements[0], /^INSERT INTO schema_contract \(id, version, note\)\nSELECT 0, 0, 'refused'/);
assert.match(statements[5], /SET version = 97[\s\S]*WHERE id = 1 AND version = 96$/);

const populated = migrated(96);
exec(populated, `UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='run-5', generation=41, published_programme_run_id='run-5' WHERE id=1;
INSERT INTO discovery_segment (source_key, programme_run_id, residence, r2_key, content_sha256, item_count) VALUES ('archive:imported','run-0','archive',NULL,'${'0'.repeat(64)}',0);`);

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M97).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(copyOf(migrated(95)), 'version 95');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 97 already', 'UPDATE schema_contract SET version=97 WHERE id=1;'],
  ['column already', 'ALTER TABLE discovery_authority ADD COLUMN archive_revision INTEGER;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['incomplete 0095', 'DROP TABLE film_anticipation;'],
  ['0096 index missing', 'DROP INDEX film_personal_updated;'],
  ['0096 column missing', 'DROP INDEX film_personal_updated; ALTER TABLE film DROP COLUMN personal_updated_at; CREATE INDEX film_personal_updated ON film (id);'],
  ['marker row missing', 'PRAGMA foreign_keys=OFF; DROP TABLE discovery_authority; CREATE TABLE discovery_authority (id INTEGER);'],
]) { const file = copyOf(populated); exec(file, statement); refuse(file, label); }

const full = copyOf(populated);
const before = {objects: others(full), marker: marker(full), segments: sql(full, 'SELECT * FROM discovery_segment')};
exec(full, M97);
assert.equal(version(full), 97);
assert.deepEqual(others(full), before.objects, 'no other object changed');
assert.deepEqual(marker(full), before.marker, 'the marker row is preserved');
assert.deepEqual(sql(full, 'SELECT * FROM discovery_segment'), before.segments);
assert.deepEqual(sql(full, "SELECT name FROM pragma_table_info('discovery_authority')").map(row => row.name).slice(-4), COLUMNS);
assert.deepEqual(sql(full, 'SELECT ' + COLUMNS.join(', ') + ' FROM discovery_authority'), [{archive_head_state: 'r2', archive_manifest_id: null, archive_manifest_sha256: null, archive_revision: 0}], 'authority stays R2, no backfill');

const update = set => run(full, 'UPDATE discovery_authority SET ' + set + ' WHERE id=1;').status;
for (const [label, set] of [
  ['unknown state', "archive_head_state='d2'"],
  ['null state', 'archive_head_state=NULL'],
  ['id without digest', "archive_manifest_id='m'"],
  ['digest without id', "archive_manifest_sha256='" + 'a'.repeat(64) + "'"],
  ['empty id', "archive_manifest_id='', archive_manifest_sha256='" + 'a'.repeat(64) + "'"],
  ['long id', "archive_manifest_id='" + 'x'.repeat(81) + "', archive_manifest_sha256='" + 'a'.repeat(64) + "'"],
  ['short digest', "archive_manifest_id='m', archive_manifest_sha256='ab'"],
  ['uppercase digest', "archive_manifest_id='m', archive_manifest_sha256='" + 'A'.repeat(64) + "'"],
  ['negative revision', 'archive_revision=-1'],
]) assert.notEqual(update(set), 0, label);
assert.equal(update("archive_head_state='d1', archive_revision=1"), 0, 'd1 with a null id is a proven empty archive');
assert.equal(update("archive_manifest_id='m', archive_manifest_sha256='" + 'a'.repeat(64) + "', archive_revision=2"), 0);
refuse(copyOf(full), 'second apply');
assert.notEqual(run(full, 'UPDATE schema_contract SET version=96 WHERE id=1;').status, 0, 'no downgrade');

assert.equal(version(migrated(97)), 97);

console.log('migration 0097 discovery archive head: refusals, populated marker preserved, constraints, defaults r2, no downgrade');
