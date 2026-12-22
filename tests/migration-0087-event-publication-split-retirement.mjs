import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-800: migration 0087 drops the retired 0057 event_publication split (empty table, empty pub_mode).
// Offline scratch sqlite only. Number 0087 assigned by the Product Owner on 20 Dec 2026. Assignment is not an apply GO.
// This file does not apply production D1, mutate a flag, or delete R2.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationHead} from './migration-head.mjs';
import * as Publication from '../src/event-publication.js';
import * as Op from '../scripts/d1-migration-window-production.mjs';

const M87 = fs.readFileSync('migrations/0087_event_publication_split_retirement.sql');
const SHA = '16b8759f41bf345ce1aec06e6a31bfe10fee893cc8107c5fb64ec0b8b416fdbd';
const BLOB = '04fb128e8b05d31a05af10949ae873e9ae081b2c';
assert.equal(crypto.createHash('sha256').update(M87).digest('hex'), SHA, '0087 SHA-256 is the operator pin');
assert.equal(Op.V86_MANIFEST[0].sha256, SHA);
assert.equal(Op.V86_MANIFEST[0].blob, BLOB);
assert.equal(Op.V86_MANIFEST[0].file, 'migrations/0087_event_publication_split_retirement.sql');

const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(row => row.name);
const has = (file, name) => names(file).includes(name);
const pubMode = (file, table) => sql(file, "SELECT COUNT(*) AS n FROM pragma_table_info('" + table + "') WHERE name='pub_mode'")[0].n;
const ACK = ['state', 'attempts', 'next_attempt_at', 'delivered_at'];
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };

const GONE = [
 'event_publication', 'event_publication_by_type',
 'event_publication_insert_conflict', 'event_publication_no_update', 'event_publication_no_delete',
 'letterboxd_slot_pub_mode_frozen', 'pub_mode_frozen_producer_outcome', 'catalog_enrichment_tick_pub_mode_frozen',
];
const CARRIERS = ['letterboxd_slot', 'canonical_producer_outcome', 'catalog_enrichment_tick'];

const v86 = migrated(86);
assert.equal(version(v86), 86);
for (const name of GONE) assert.ok(has(v86, name), name + ' present at 86');
for (const table of CARRIERS) assert.equal(pubMode(v86, table), 1, table + ' has pub_mode at 86');
assert.equal(await Publication.readPublicationSchema({DB: d1Standin(v86)}), 'active');

const refuse = (file, label) => {
 const before = dump(file);
 assert.notEqual(run(file, M87.toString('utf8')).status, 0, label + ' aborts');
 assert.equal(dump(file), before, label + ' leaves the database unchanged');
};
refuse(copyOf(migrated(85)), 'version 85');
refuse(copyOf(migrated(87)), 'version 87 already');
{
 const file = copyOf(v86);
 exec(file, "INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('keep','epg','2026-12-20T10:00:00.000Z','2026-12-20T10:00:00.000Z','events/pub/keep.json')");
 refuse(file, 'a leftover publication row');
}
{
 const file = copyOf(v86);
 exec(file, "INSERT INTO sqlite_sequence (name, seq) VALUES ('event_publication', 1)");
 refuse(file, 'a sqlite_sequence row');
}
{
 const file = copyOf(v86);
 exec(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts,pub_mode)
VALUES ('ce-mode-2','2026-12-20T10:00:00.000Z','2026-12-20T10:01:00.000Z','finished','{}',0,2)`);
 refuse(file, 'a non-NULL pub_mode');
}
{
 const file = copyOf(v86);
 exec(file, 'DROP TRIGGER event_publication_no_delete;');
 refuse(file, 'a missing 0057 trigger');
}
{
 const file = copyOf(v86);
 exec(file, 'CREATE VIEW event_publication_extra AS SELECT 1 AS x;');
 refuse(file, 'an extra sqlite_master object that names event_publication');
}

{
 const file = copyOf(v86);
 exec(file, `INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts)
VALUES ('ce-keep-1','2026-12-20T10:00:00.000Z','2026-12-20T10:01:00.000Z','finished','{}',0),
       ('ce-keep-2','2026-12-20T11:00:00.000Z','2026-12-20T11:01:00.000Z','finished','{}',0)`);
 const ticksBefore = sql(file, 'SELECT tick_id,state,counts_json,delivery_attempts FROM catalog_enrichment_tick ORDER BY tick_id');
 const recordsBefore = Number(sql(file, 'SELECT COUNT(*) AS n FROM event_record')[0].n);
 const markerBefore = sql(file, 'SELECT mode, generation, switched_at FROM event_authority WHERE id=1');
 const ackBefore = ACK.map(name => sql(file, "SELECT COUNT(*) AS n FROM pragma_table_info('canonical_producer_outcome') WHERE name='" + name + "'")[0].n);
 exec(file, M87.toString('utf8'));
 assert.equal(version(file), 87);
 for (const name of GONE) assert.equal(has(file, name), false, name + ' is gone');
 for (const table of CARRIERS) assert.equal(pubMode(file, table), 0, table + ' lost pub_mode');
 assert.deepEqual(sql(file, 'SELECT tick_id,state,counts_json,delivery_attempts FROM catalog_enrichment_tick ORDER BY tick_id'), ticksBefore, 'tick rows preserved');
 assert.equal(Number(sql(file, 'SELECT COUNT(*) AS n FROM event_record')[0].n), recordsBefore);
 assert.deepEqual(sql(file, 'SELECT mode, generation, switched_at FROM event_authority WHERE id=1'), markerBefore, 'Events marker untouched');
 assert.deepEqual(ACK.map(name => sql(file, "SELECT COUNT(*) AS n FROM pragma_table_info('canonical_producer_outcome') WHERE name='" + name + "'")[0].n), ackBefore, 'AIR-801 transport ack columns stay');
 assert.equal(await Publication.readPublicationSchema({DB: d1Standin(file)}), 'absent', 'a complete DROP is proven absence, not invalid');
 refuse(copyOf(file), 'second apply');
 assert.notEqual(run(file, 'UPDATE schema_contract SET version=86 WHERE id=1;').status, 0, 'no downgrade');
}

{
 const chain = migrated();
 assert.ok(version(chain) >= 87, 'the full discovered chain includes 0087');
 assert.equal(version(chain), migrationHead(), 'the full discovered chain ends at the head of the migration manifest');
 assert.equal(await Publication.readPublicationSchema({DB: d1Standin(chain)}), 'absent');
 for (const name of GONE) assert.equal(has(chain, name), false, name + ' absent on the full chain');
}

assert.equal(Publication.publicationSchemaVerdict({
 contract_rows: 1, version_type: 'integer', version: 87, reserved: 0,
 table_sql: null, index_sql: null,
 letterboxd_slot_kind: 'table', letterboxd_slot_cols: 12,
 canonical_producer_outcome_kind: 'table', canonical_producer_outcome_cols: 12,
 catalog_enrichment_tick_kind: 'table', catalog_enrichment_tick_cols: 8,
}), 'absent', 'post-57 with zero reserved objects is absence');

console.log('AIR-800 migration 0087: drop, emptiness refusals, probe absent, ack columns kept');
