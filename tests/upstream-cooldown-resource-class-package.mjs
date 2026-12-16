// AIR-951 nomination package (OFFLINE; reserves and assigns NO number). The numbered DRAFT form of the staged carrier is rendered for the next free number over the REAL applied chain (migrations through 0082)
// and proven on scratch sqlite: the guard accepts only the complete predecessor, a populated cooldown table keeps every row byte for byte, both triggers survive, the switch is `off`, the version rises once,
// and a wrong predecessor, a second apply, a partial prior apply and a changed schema all fail closed before any object changes. No production write, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {buildDraft, pins, stripComments, STAGED_PATH} from '../scripts/upstream-cooldown-resource-class-package.mjs';

const chain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const last = Number(chain.at(-1).slice(0, 4));
const NEXT = last + 1;
assert.ok(!chain.some(name => Number(name.slice(0, 4)) === NEXT), 'the draft number is free in the active chain');
const exec = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const objects = file => sql(file, "SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'upstream_%' ORDER BY name");
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const populated = () => {
  const file = migrated();
  sql(file, "INSERT INTO upstream_cooldown VALUES ('letterboxd', 1800000000000, 'challenge', NULL, 'diary-x', 1799999000000), ('tmdb', 1800000100000, 'rate_limited', 30, 'tmdb-y', 1799999100000)");
  sql(file, "INSERT INTO upstream_coordination (id, mode, revision, updated_at) VALUES (1, 'enforce', 7, 1799999200000)");
  return file;
};

// 0. the draft is the staged carrier byte for byte once comments are removed, bracketed by the guard and the version raise; the pins are reproducible
const draft = buildDraft(NEXT);
assert.ok(draft.includes(stripComments(fs.readFileSync(STAGED_PATH, 'utf8')).trim()), 'the carrier statements are the staged file, comments removed');
assert.equal(pins(NEXT).draft.sha256, pins(NEXT).draft.sha256);
assert.throws(() => buildDraft(last), /number_must_follow_the_applied_chain/, 'a number inside the applied chain is refused');
assert.match(draft, new RegExp(`version = ${NEXT - 1}`), 'the guard names the complete predecessor');

// 1. populated apply on the real chain: rows preserved, triggers recreated, switch off, version raised once
{
  const file = populated(), before = sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope'), coordBefore = sql(file, 'SELECT id, mode, revision, updated_at FROM upstream_coordination');
  assert.equal(version(file), last);
  const r = exec(file, draft); assert.equal(r.status, 0, r.stderr);
  assert.equal(version(file), NEXT);
  assert.deepEqual(sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope'), before, 'every existing cooldown row is preserved byte for byte');
  assert.deepEqual(sql(file, 'SELECT id, mode, revision, updated_at FROM upstream_coordination'), coordBefore, 'the control row is untouched');
  assert.equal(sql(file, 'SELECT resource_isolation FROM upstream_coordination')[0].resource_isolation, 'off', 'the switch defaults off');
  assert.deepEqual(objects(file).filter(o => o.type === 'trigger').map(o => o.name), ['upstream_cooldown_monotonic', 'upstream_cooldown_no_delete']);
  assert.equal(sql(file, 'SELECT COUNT(*) AS n FROM upstream_cooldown WHERE scope LIKE \'letterboxd:%\'')[0].n, 0, 'no class row is created');
  assert.equal(exec(file, "UPDATE upstream_cooldown SET until_at = 1 WHERE scope = 'tmdb'").status !== 0, true, 'the monotonic trigger still refuses a shortening');
  assert.equal(exec(file, "DELETE FROM upstream_cooldown WHERE scope = 'tmdb'").status !== 0, true, 'the no-delete trigger still refuses a delete');
  assert.equal(exec(file, "INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', 1800000300000, 'challenge', NULL, 'd', 1)").status, 0, 'a class key is now admitted');
  assert.equal(exec(file, "INSERT INTO upstream_cooldown VALUES ('letterboxd:other', 1, 'challenge', NULL, 'd', 1)").status !== 0, true, 'an unlisted key stays refused');
  // 2. a second apply is refused before any change
  const snapshot = objects(file);
  const again = exec(file, draft); assert.notEqual(again.status, 0, 'a second apply fails closed');
  assert.deepEqual(objects(file), snapshot); assert.equal(version(file), NEXT);
}

// 3. wrong predecessors fail closed with the objects unchanged
for (const [label, setup] of [
  ['older version', file => { sql(file, 'DROP TRIGGER schema_contract_no_downgrade'); sql(file, `UPDATE schema_contract SET version = ${last - 1} WHERE id = 1`); }],
  ['a later version', file => sql(file, `UPDATE schema_contract SET version = ${NEXT} WHERE id = 1`)],
  ['a partial earlier apply (leftover rebuild table)', file => sql(file, 'CREATE TABLE upstream_cooldown_next (scope TEXT)')],
  ['an already widened cooldown table', file => { sql(file, 'DROP TRIGGER upstream_cooldown_monotonic'); sql(file, 'DROP TRIGGER upstream_cooldown_no_delete'); sql(file, 'DROP TABLE upstream_cooldown'); sql(file, "CREATE TABLE upstream_cooldown (scope TEXT PRIMARY KEY CHECK (scope IN ('tmdb','letterboxd','letterboxd:diary','wikidata')), until_at INTEGER NOT NULL, reason TEXT NOT NULL, retry_after_s INTEGER, set_by TEXT NOT NULL, updated_at INTEGER NOT NULL)"); }],
  ['the switch column already present', file => sql(file, "ALTER TABLE upstream_coordination ADD COLUMN resource_isolation TEXT NOT NULL DEFAULT 'off'")],
  ['a missing trigger', file => sql(file, 'DROP TRIGGER upstream_cooldown_no_delete')]]) {
  const file = populated(); setup(file);
  const snapshot = objects(file), rows = sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope'), v = version(file);
  const r = exec(file, draft); assert.notEqual(r.status, 0, label + ' must fail closed');
  assert.deepEqual(objects(file), snapshot, label + ': no object changed'); assert.deepEqual(sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope'), rows, label); assert.equal(version(file), v, label);
}

// 4. the staged carrier itself is not an active chain member and no numbered file for this carrier exists
assert.ok(!chain.some(name => /cooldown.*resource|resource.*class/i.test(name)), 'no numbered file exists for the carrier');
console.log('upstream-cooldown-resource-class-package: ok');
