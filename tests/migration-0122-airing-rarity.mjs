// AIR-1269 / ADR 0322: numbered 0122, the Airing Rarity tables. Offline: scratch sqlite over the real chain and the local D1
// engine of workerd; nothing is applied anywhere. The column constraints and plans of the same text are held by
// tests/staged-film-airing-rarity.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import {maintainAiringRarity} from '../src/airing-rarity-maintenance.js';
import {beginRarityRepair, finishRarityRepair} from '../src/airing-rarity-repair.js';
import {readRarityReliability} from '../src/airing-rarity.js';

const M122 = fs.readFileSync('migrations/0122_airing_rarity.sql', 'utf8');
const CARRIER = fs.readFileSync('migrations/staged/film-airing-rarity.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, M122).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
const NAMES = ['film_airing_rarity', 'film_airing_rarity_by_latest_day', 'film_airing_rarity_state'];

// The body is the staged carrier without its header comment, byte for byte.
const body = CARRIER.slice(CARRIER.indexOf('CREATE TABLE film_airing_rarity ('));
assert.ok(M122.includes(');\n\n' + body + '\nUPDATE schema_contract\n'), 'guard, carrier body, version step');
assert.equal(migrationStatements(M122).length, 5, 'guard, two tables, one index, version step');

// Predecessor, partial and repeated applies refuse and change nothing.
refuse(migrated(120), 'version 120');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['version 122 already', 'UPDATE schema_contract SET version=122 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['the view of 0121 is back', 'CREATE VIEW published_film_show AS SELECT 1 AS x;'],
  ['projection table taken', 'CREATE TABLE film_airing_rarity (x);'],
  ['state table taken', 'CREATE TABLE Film_Airing_Rarity_State (x);'],
  ['index name taken', 'CREATE TABLE film_airing_rarity_by_latest_day (x);'],
]) { const file = migrated(121); exec(file, statement); refuse(file, label); }

// The apply adds exactly the three objects, keeps every other object and row, and cannot be repeated.
const T = '2026-12-30T00:00:00.000Z';
const populated = () => { const file = migrated(121); exec(file, `INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:zz',1,'Invented','${T}');`); return file; };
{
  const file = populated();
  const before = objects(file);
  const tables = before.filter(o => o.type === 'table' && o.name !== 'schema_contract').map(o => o.name);
  const data = () => tables.map(name => [name, sql(file, 'SELECT * FROM "' + name + '"')]);
  const kept = data();
  exec(file, M122);
  assert.equal(version(file), 122);
  assert.deepEqual(objects(file).filter(o => !NAMES.includes(o.name)), before, 'no existing object changed');
  assert.deepEqual(objects(file).filter(o => NAMES.includes(o.name)).map(o => o.name), NAMES);
  assert.deepEqual(data(), kept, 'every existing row is unchanged');
  for (const table of ['film_airing_rarity', 'film_airing_rarity_state']) assert.equal(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n, 0, table + ' starts empty');
  refuse(file, 'a second apply');
  assert.notEqual(run(file, 'UPDATE schema_contract SET version=121 WHERE id=1;').status, 0, 'no downgrade');

  // The delivered writers on the applied schema: the hourly step stays inert and writes nothing until the fill, and the
  // history repair protocol holds and releases the state. The fill and the step with rows run in tests/airing-rarity-*.mjs.
  const env = {DB: d1Standin(file)};
  const empty = dump(file);
  assert.deepEqual(await maintainAiringRarity(env, {log: () => {}}), {outcome: 'inert', reason: 'not_filled'});
  assert.equal(dump(file), empty, 'an unfilled projection is not written');
  assert.equal((await readRarityReliability(env.DB, {nowMs: Date.parse(T)})).reason, 'not_filled');
  const statement = (text, params) => env.DB.prepare(text).bind(...params);
  const adapter = {all: async (text, params) => (await statement(text, params).all()).results, run: async (text, params) => statement(text, params).run()};
  assert.deepEqual(await beginRarityRepair(adapter, 'run-1'), {present: true});
  assert.deepEqual(await finishRarityRepair(adapter, 'run-1', ['film:zz']), {present: true, markedStale: 1});
  assert.deepEqual(sql(file, 'SELECT film_id, stale FROM film_airing_rarity'), [{film_id: 'film:zz', stale: 1}]);
  assert.deepEqual(sql(file, 'SELECT repair_run, repair_epoch, fill_started_at FROM film_airing_rarity_state'), [{repair_run: null, repair_epoch: 1, fill_started_at: null}]);
}

// A statement that fails after the first table was created rolls the whole batch back.
{
  const file = populated(), was = dump(file);
  const broken = M122.replace('ON film_airing_rarity (latest_day)', 'ON film_airing_rarity (no_such_column)');
  assert.notEqual(broken, M122);
  assert.notEqual(run(file, broken).status, 0, 'a late failure aborts');
  assert.equal(dump(file), was, 'the partial apply is rolled back');
}

// The same batch on the local D1 engine.
{
  const file = populated();
  const d1 = await workerdD1(file);
  try {
    await d1.DB.batch(migrationStatements(M122).map(text => d1.DB.prepare(text).bind()));
    assert.equal((await d1.DB.prepare('SELECT version FROM schema_contract WHERE id=1').first()).version, 122);
    assert.equal((await d1.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('film_airing_rarity','film_airing_rarity_state','film_airing_rarity_by_latest_day')").first()).n, 3);
  } finally { await d1.close(); }
}

console.log('migration 0122 airing rarity schema: carrier bytes, refusals, atomic rollback, existing objects and rows unchanged, writer and reader on the applied schema, D1 engine');
