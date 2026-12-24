// AIR-1077: 0101, the storage of the one-press Letterboxd archive import (ADR 0292). Offline scratch sqlite and a synthetic archive
// read by the engine as the built Worker holds it. Assignment is not an apply GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {zipArchive} from './fixtures/letterboxd-archive.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const M101 = fs.readFileSync('migrations/0101_letterboxd_archive_import.sql', 'utf8');
const TABLES = ['letterboxd_film_code', 'letterboxd_import_film', 'letterboxd_import_job', 'letterboxd_import_unrecognised', 'letterboxd_import_watermark'];
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const at100 = () => migrated(100);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");

assert.equal(migrationStatements(M101).length, 10, 'guard, five tables, two indexes, the seed row, version step');

const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M101).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
refuse(migrated(99), 'version 99');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 101 already', 'UPDATE schema_contract SET version=101 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['0100 index missing', 'DROP INDEX catalog_enrichment_state_occupancy;'],
  ['table already', 'CREATE TABLE letterboxd_film_code (code TEXT);'],
  ['index name taken', 'CREATE TABLE other (a); CREATE INDEX letterboxd_import_job_active ON other (a);'],
]) { const file = at100(); exec(file, statement); refuse(file, label); }

const full = at100();
const before = objects(full);
exec(full, M101);
assert.equal(version(full), 101);
const after = objects(full);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
const added = after.filter(o => !before.some(b => b.name === o.name));
assert.deepEqual(added.filter(o => o.type === 'table').map(o => o.name), TABLES);
assert.deepEqual(added.filter(o => o.type === 'index').map(o => o.name), ['letterboxd_import_film_pending', 'letterboxd_import_job_active']);
assert.equal(added.length, 7);
assert.ok(added.filter(o => o.type === 'table').every(o => /\) STRICT(, WITHOUT ROWID)?$/.test(o.sql)));
assert.deepEqual(sql(full, 'SELECT * FROM letterboxd_import_watermark'), [{id: 1, generated_at: '2026-11-08T13:55:00.000Z'}], 'the seed');
for (const table of TABLES.filter(name => name !== 'letterboxd_import_watermark')) assert.equal(Number(sql(full, 'SELECT COUNT(*) n FROM ' + table)[0].n), 0, table + ' starts empty');
for (const table of TABLES) assert.ok(sql(full, "SELECT \"table\" AS t FROM pragma_foreign_key_list('" + table + "')").every(r => r.t === 'letterboxd_import_job'), table + ': no foreign key outside the import');

const ok = text => assert.equal(run(full, text).status, 0, text);
const no = text => assert.notEqual(run(full, text).status, 0, text);
const q = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replaceAll("'", "''") + "'";
const T = '2026-12-24T10:00:00.000Z';

// ---- what the engine reads out of a synthetic archive fits the schema as it is ----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-0101-'));
process.on('exit', () => fs.rmSync(root, {recursive: true, force: true}));
const bundle = workerBundle();
fs.copyFileSync(bundle.workflow, path.join(root, 'workflow-entry.js'));
fs.writeFileSync(path.join(root, 'index.js'), fs.readFileSync(bundle.index, 'utf8') + '\nexport {LetterboxdArchiveImport};\n');
const {LetterboxdArchiveImport: engine} = await import(pathToFileURL(path.join(root, 'index.js')).href);
const head = 'Date,Name,Year,Letterboxd URI';
const csv = (header, rows) => [header, ...rows].join('\n') + '\n';
const bytes = new Uint8Array(zipArchive([
  {name: 'watched.csv', data: csv(head, ['2026-01-05,"Quote, \'and\' comma",2000,https://boxd.it/aaa', '2026-01-05,No Year,,https://boxd.it/bbb', ',No Date,1999,https://boxd.it/ccc', '2026-13-01,Bad,2000,https://boxd.it/bad'])},
  {name: 'ratings.csv', data: csv(head + ',Rating', ['2026-01-05,"Quote, \'and\' comma",2000,https://boxd.it/aaa,0.5', '2026-01-05,Only Rated,2001,https://boxd.it/ddd,5'])},
  {name: 'diary.csv', data: csv(head + ',Rating,Rewatch,Tags,Watched Date', ['2026-01-06,No Year,,https://boxd.it/e1,,Yes,,2026-01-04', '2026-01-06,No Year,,https://boxd.it/e2,3.5,,,2026-01-04', '2026-01-06,Unknown,2000,https://boxd.it/e3,,,,2026-01-04'])},
]));
const archive = await engine.readImportArchive({fileName: 'letterboxd-demo-user-2026-12-20-10-30-utc.zip', bytes});
assert.equal(archive.status, 'accepted');
assert.equal(archive.films.length, 4);
assert.equal(archive.skipped.length, 2);

const job = (id, state = 'running', finished = null) => `INSERT INTO letterboxd_import_job (id, archive_sha256, generated_at, state, phase, created_at, updated_at, finished_at) VALUES (${q(id)}, ${q(archive.sha256)}, ${q(archive.generatedAt)}, ${q(state)}, 'facts', ${q(T)}, ${q(T)}, ${q(finished)});`;
ok(job('j1'));
for (const film of archive.films) {
  const viewings = archive.viewings.filter(row => row.code === film.code).map(({code, ...row}) => row);
  ok(`INSERT INTO letterboxd_import_film (job_id, code, uri, name, year, watched, watched_date, rating, viewings_json) VALUES ('j1', ${[film.code, film.uri, film.name, film.year, Number(film.watched), film.watchedDate, film.rating, JSON.stringify(viewings)].map(q).join(', ')});`);
}
archive.skipped.forEach(row => ok(`INSERT INTO letterboxd_import_unrecognised (job_id, item_key, reason, file, record, name, year) VALUES ('j1', ${[row.file + ':' + row.record, row.reason, row.file, row.record, row.name, row.year].map(q).join(', ')});`));
assert.deepEqual(sql(full, "SELECT code, watched, rating, json_array_length(viewings_json) AS n, state, film_id, attempts FROM letterboxd_import_film ORDER BY code"), [
  {code: 'aaa', watched: 1, rating: 0.5, n: 0, state: 'pending', film_id: null, attempts: 0},
  {code: 'bbb', watched: 1, rating: null, n: 2, state: 'pending', film_id: null, attempts: 0},
  {code: 'ccc', watched: 1, rating: null, n: 0, state: 'pending', film_id: null, attempts: 0},
  {code: 'ddd', watched: 0, rating: 5, n: 0, state: 'pending', film_id: null, attempts: 0},
]);

// ---- one active import ----
no(job('j2'));
no(job('j2', 'paused'));
ok(job('old1', 'completed', T));
ok(job('old2', 'failed', T));
ok("UPDATE letterboxd_import_job SET state='paused', paused_reason='letterboxd_cooldown', resume_after='" + T + "' WHERE id='j1';");
no(job('j2'));
no("UPDATE letterboxd_import_job SET state='completed' WHERE id='j1';");
ok(`UPDATE letterboxd_import_job SET state='completed', finished_at='${T}', write_started_at='${T}' WHERE id='j1';`);
ok(job('j2'));
no("UPDATE letterboxd_import_job SET state='running', finished_at=NULL WHERE id='j1';");
no(job('j3', 'queued'));

// ---- row constraints and references ----
const row = (job_id, code, extra = '', values = '') => `INSERT INTO letterboxd_import_film (job_id, code, uri, name, watched${extra}) VALUES ('${job_id}', '${code}', 'u', 'n', 1${values});`;
ok(row('j2', 'aaa'));
no(row('j2', 'aaa'));
no(row('missing', 'aaa'));
no(row('j2', 'x', ', rating', ', 4.3'));
no(row('j2', 'x', ', viewings_json', ", '{}'"));
no(row('j2', 'x', ', state', ", 'lost'"));
no(row('j2', 'x', ', identity_json', ", '[]'"));
ok(row('j2', 'y', ', identity_json, attempts', ", '{\"tmdb\":\"1\"}', 2"));
no("INSERT INTO letterboxd_import_unrecognised (job_id, item_key, reason) VALUES ('missing', 'k', 'r');");
no("INSERT INTO letterboxd_import_unrecognised (job_id, item_key, reason) VALUES ('j1', 'watched.csv:5', 'r');");

// Cleanup of a finished job: the rows go, the summary and the unrecognised list stay.
ok("DELETE FROM letterboxd_import_film WHERE job_id='j1';");
assert.equal(Number(sql(full, "SELECT COUNT(*) n FROM letterboxd_import_unrecognised WHERE job_id='j1'")[0].n), 2);

// ---- the code to film relation and the last imported time ----
const code = (value, film) => `INSERT INTO letterboxd_film_code (code, film_id, proved_at) VALUES ('${value}', '${film}', '${T}');`;
ok(code('aaa', 'f1'));
ok(code('bbb', 'f1'));
no(code('aaa', 'f2'));
no(code('ccc', ''));
no(`INSERT INTO letterboxd_import_watermark VALUES (2, '${T}');`);
ok("UPDATE letterboxd_import_watermark SET generated_at = max(generated_at, '2026-12-20T10:30:00.000Z') WHERE id = 1;");
ok("UPDATE letterboxd_import_watermark SET generated_at = max(generated_at, '2026-11-08T13:55:00.000Z') WHERE id = 1;");
assert.equal(sql(full, 'SELECT generated_at FROM letterboxd_import_watermark')[0].generated_at, '2026-12-20T10:30:00.000Z');

// ---- the pending lookup uses its index ----
assert.match(String(run(full, "EXPLAIN QUERY PLAN SELECT code FROM letterboxd_import_film WHERE job_id='j2' AND state='pending' AND film_id IS NULL ORDER BY code;").stdout), /letterboxd_import_film_pending/);

refuse(full, 'second apply');
no('UPDATE schema_contract SET version=100 WHERE id=1;');
assert.equal(version(migrated(101)), 101);

console.log('migration 0101 letterboxd archive import: refusals, five tables, two indexes and one seed row, engine output fits, one active job, constraints, no downgrade');
