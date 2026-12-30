// AIR-1269 / ADR 0322: the staged Airing Rarity carrier over the real migration chain. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrationStatements} from '../scripts/published-epg-production.mjs';

const CARRIER = fs.readFileSync('migrations/staged/film-airing-rarity.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const contract = file => sql(file, 'SELECT * FROM schema_contract');
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);

const statements = migrationStatements(CARRIER);
assert.equal(statements.length, 3, 'two tables and one index');
assert.ok(statements.every(s => /^\s*(--[^\n]*\n\s*)*CREATE (TABLE|INDEX) /.test(s)), 'DDL only');

// The numbered chain up to the predecessor of 0122, then the carrier.
const file = migrated(121);
const before = objects(file), version = contract(file);
exec(file, CARRIER);
const after = objects(file);
assert.deepEqual(after.filter(o => before.some(b => b.name === o.name)), before, 'no existing object changed');
assert.deepEqual(after.filter(o => !before.some(b => b.name === o.name)).map(o => [o.type, o.name]),
  [['table', 'film_airing_rarity'], ['index', 'film_airing_rarity_by_latest_day'], ['table', 'film_airing_rarity_state']]);
assert.deepEqual(contract(file), version, 'no schema_contract write');
for (const table of ['film_airing_rarity', 'film_airing_rarity_state']) {
  assert.equal(count(file, table), 0, table + ' starts empty');
  assert.match(after.find(o => o.name === table).sql, /\) STRICT(, WITHOUT ROWID)?$/);
  assert.equal(sql(file, `SELECT * FROM pragma_foreign_key_list('${table}')`).length, 0, table + ' has no foreign key');
}
const snapshot = dump(file);
assert.notEqual(run(file, CARRIER).status, 0, 'a second apply aborts');
assert.equal(dump(file), snapshot, 'and changes nothing');

const AT = '2026-12-30T00:00:00.000Z';
const insert = (table, row) => `INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.values(row).map(v => v === null ? 'NULL' : typeof v === 'number' ? v : `'${v}'`)});`;
const accepts = (table, row, label) => { const r = run(file, insert(table, row) + `\nDELETE FROM ${table};`); assert.equal(r.status, 0, label + ': ' + r.stderr); };
const refuses = (table, row, label) => assert.notEqual(run(file, insert(table, row)).status, 0, label);

const days = JSON.stringify(['2026-12-20', '2026-12-18', '2026-12-10', '2026-12-05', '2026-11-20', '2026-11-05']);
const film = (extra = {}) => ({film_id: 'film:a', recent_days: days, latest_day: '2026-12-20', rare_from: '2027-01-04', ...extra});
const held = {held_episode_at: AT, held_state: 'rare', held_from_day: '2026-12-28', held_until: '2027-02-26', held_previous_day: '2026-12-01'};
accepts('film_airing_rarity', {film_id: 'film:a'}, 'a row with no days');
accepts('film_airing_rarity', film(held), 'days and a rare snapshot');
accepts('film_airing_rarity', film({held_episode_at: AT, held_state: 'not_rare', held_from_day: '2026-12-28'}), 'not_rare');
accepts('film_airing_rarity', film({held_episode_at: AT, held_state: 'unknown'}), 'silent episode');
accepts('film_airing_rarity', film({held_episode_at: AT, held_state: 'unknown', held_from_day: '2026-12-28'}), 'thin coverage');
for (const [label, row] of [
  ['empty id', film({film_id: ''})],
  ['days not an array', film({recent_days: '{}', latest_day: null, rare_from: null})],
  ['days not JSON', film({recent_days: 'x'})],
  ['latest_day is not the first day', film({latest_day: '2026-12-18'})],
  ['latest_day missing', film({latest_day: null, rare_from: null})],
  ['rare_from without days', {film_id: 'film:a', rare_from: '2027-01-04'}],
  ['impossible date', film({rare_from: '2027-02-30'})],
  ['stale not boolean', film({stale: 2})],
  ['revision zero', film({revision: 0})],
  ['state without episode', film({held_state: 'unknown'})],
  ['episode without state', film({held_episode_at: AT})],
  ['rare without held_until', film({...held, held_until: null})],
  ['rare without held_from_day', film({...held, held_from_day: null, held_previous_day: null})],
  ['not_rare with held_until', film({...held, held_state: 'not_rare'})],
  ['previous day not before', film({...held, held_previous_day: '2026-12-28'})],
  ['snapshot column without snapshot', film({held_from_day: '2026-12-28'})],
]) refuses('film_airing_rarity', row, label);

const filled = {id: 1, fill_started_at: AT, fill_paged_at: AT, fill_completed_at: AT, history_since: '2026-10-30', maintained_published_at: AT, strict_from_day: '2026-12-18', early_covered_days: '["2026-10-30"]'};
accepts('film_airing_rarity_state', {id: 1}, 'an unfilled state');
accepts('film_airing_rarity_state', filled, 'a completed fill');
accepts('film_airing_rarity_state', {id: 1, target_published_at: AT, detect_phase: 'history', detect_cursor: '{"startMs":1}', repair_run: 'run-1', repair_epoch: 1}, 'a pass and a repair');
for (const [label, row] of [
  ['second row', {id: 2}],
  ['completion without the earlier days', {...filled, strict_from_day: null, early_covered_days: null}],
  ['completion without a covered publication', {...filled, maintained_published_at: null}],
  ['boundary without days', {id: 1, strict_from_day: '2026-12-18'}],
  ['days not an array', {...filled, early_covered_days: '1'}],
  ['unknown phase', {id: 1, target_published_at: AT, detect_phase: 'other'}],
  ['cursor without phase', {id: 1, detect_cursor: '{}'}],
  ['phase without target', {id: 1, detect_phase: 'stale'}],
  ['empty repair run', {id: 1, repair_run: ''}],
  ['negative epoch', {id: 1, repair_epoch: -1}],
]) refuses('film_airing_rarity_state', row, label);

// Query plans.
const plan = query => String(sqliteSync([file, 'EXPLAIN QUERY PLAN ' + query], {encoding: 'utf8'}).stdout);
// The rare filter is a predicate of the page statement, before its LIMIT, keyed by the canonical Film of the show's TMDB claim.
const page = plan(`SELECT e.film_id FROM film_external_id e
  LEFT JOIN film_airing_rarity r ON r.film_id = e.film_id
  WHERE e.scheme = 'tmdb_movie' AND COALESCE(r.stale, 0) = 0 AND (r.rare_from IS NULL OR r.rare_from <= '2026-12-30')
  ORDER BY e.value LIMIT 20`);
assert.match(page, /SEARCH r USING PRIMARY KEY \(film_id=\?\)/, page);
assert.doesNotMatch(page, /SCAN r\b|AUTOMATIC|MATERIALIZE/, page);
assert.match(plan("SELECT * FROM film_airing_rarity WHERE film_id = 'film:a'"), /SEARCH film_airing_rarity USING PRIMARY KEY/);
const range = plan("SELECT film_id, latest_day FROM film_airing_rarity WHERE (latest_day, film_id) > ('2026-12-01', 'film:a') ORDER BY latest_day, film_id LIMIT 100");
assert.match(range, /SEARCH film_airing_rarity USING (COVERING )?INDEX film_airing_rarity_by_latest_day/, range);
assert.doesNotMatch(range, /TEMP B-TREE/, range);
assert.match(plan("SELECT 1 FROM film_redirect d JOIN film_airing_rarity r ON r.film_id = d.from_id WHERE d.to_film_id = 'film:a'"), /film_redirect_by_target[\s\S]*SEARCH r USING PRIMARY KEY/);
