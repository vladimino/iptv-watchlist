import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-951 numbered package: migration 0083, the Letterboxd resource-class cooldown carrier (ADR 0260, Accepted; number assigned by the Product Owner on 16 Dec 2026, recorded at
// https://github.com/vladimino/iptv-watchlist/pull/1662#issuecomment-7776531359; assignment authorizes no apply and no activation). OFFLINE on scratch sqlite over the REAL chain: the numbered file is the staged
// carrier byte for byte behind a fail-closed guard; a populated version 82 keeps every cooldown row and the control row; every wrong predecessor, drifted or extra dependent object, partial earlier apply and
// injected failure after the rebuild leaves the schema unchanged. No production write, no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {buildNumbered, pins, stripComments, STAGED_PATH, NUMBER, LEGACY} from '../scripts/upstream-cooldown-resource-class-package.mjs';

const FILE = 'migrations/0083_upstream_cooldown_resource_class.sql';
const chain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
const numbers = chain.map(name => Number(name.slice(0, 4)));
assert.equal(NUMBER, 83);
assert.deepEqual(numbers, numbers.map((_, i) => i + 1).filter(n => n <= numbers.length), 'the chain is contiguous');
assert.equal(chain.filter(name => Number(name.slice(0, 4)) === 83).length, 1, 'exactly one 0083');
assert.equal(chain.find(name => name.startsWith('0083_')), '0083_upstream_cooldown_resource_class.sql');
const numbered = fs.readFileSync(FILE, 'utf8');
const PREDECESSOR = 82;
const exec = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const objects = file => sql(file, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name LIKE 'upstream_%' OR tbl_name LIKE 'upstream_%' ORDER BY type, name");
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const rowsOf = file => sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope');
const populated = () => {
  const file = migrated(PREDECESSOR);
  assert.equal(version(file), PREDECESSOR);
  sql(file, "INSERT INTO upstream_cooldown VALUES ('letterboxd', 1800000000000, 'challenge', NULL, 'diary-x', 1799999000000), ('tmdb', 1800000100000, 'rate_limited', 30, 'tmdb-y', 1799999100000), ('wikidata', 1800000200000, 'forbidden', NULL, 'wd-z', 1799999200000)");
  sql(file, "INSERT INTO upstream_coordination (id, mode, revision, updated_at) VALUES (1, 'enforce', 7, 1799999300000)");
  return file;
};

// 0. the numbered file is the builder's output, the staged carrier byte for byte (comments removed), with reproducible pins; the guard names the complete predecessor
assert.equal(numbered, buildNumbered(83), 'the numbered file is exactly the builder output');
assert.ok(numbered.includes(stripComments(fs.readFileSync(STAGED_PATH, 'utf8')).trim()), 'the carrier statements are the staged file, comments removed');
assert.match(numbered, /pull\/1662#issuecomment-7776531359/, 'the owner number assignment is recorded in the file');
assert.match(numbered, /version = 82\)/); assert.match(numbered, /WHERE id = 1 AND version = 82;\s*$/);
assert.equal(pins(83).draft.sha256, pins(83).draft.sha256);
assert.throws(() => buildNumbered(82), /number_must_follow_the_applied_chain/);
assert.deepEqual(numbers.filter(n => n <= 83), Array.from({length: 83}, (_, i) => i + 1), 'the chain is contiguous through 0083 (later migrations are legitimate; the last-file admission check is Controller preflight)');

// 1. populated apply on the real predecessor: all three legacy rows with provenance, the control row, triggers, switch off, version raised once
{
  const file = populated(), before = rowsOf(file), coordBefore = sql(file, 'SELECT id, mode, revision, updated_at FROM upstream_coordination');
  const r = exec(file, numbered); assert.equal(r.status, 0, r.stderr);
  assert.equal(version(file), 83);
  assert.deepEqual(rowsOf(file), before, 'all three legacy scope rows survive byte for byte, provenance included');
  assert.deepEqual(sql(file, 'SELECT id, mode, revision, updated_at FROM upstream_coordination'), coordBefore, 'the mode and revision are untouched');
  assert.equal(sql(file, 'SELECT resource_isolation FROM upstream_coordination')[0].resource_isolation, 'off');
  assert.deepEqual(objects(file).filter(o => o.type === 'trigger').map(o => o.name), ['upstream_cooldown_monotonic', 'upstream_cooldown_no_delete']);
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM upstream_cooldown WHERE scope LIKE 'letterboxd:%'")[0].n, 0, 'no class row is created');
  assert.notEqual(exec(file, "UPDATE upstream_cooldown SET until_at = 1 WHERE scope = 'tmdb'").status, 0, 'the monotonic trigger still refuses a shortening');
  assert.notEqual(exec(file, "DELETE FROM upstream_cooldown WHERE scope = 'tmdb'").status, 0, 'the no-delete trigger still refuses a delete');
  assert.equal(exec(file, "INSERT INTO upstream_cooldown VALUES ('letterboxd:diary', 1800000300000, 'challenge', NULL, 'd', 1)").status, 0, 'a class key is now admitted');
  assert.notEqual(exec(file, "INSERT INTO upstream_cooldown VALUES ('letterboxd:other', 1, 'challenge', NULL, 'd', 1)").status, 0, 'an unlisted key stays refused');
  // 1b. the real full chain equals predecessor plus the numbered file
  const full = migrated(83); assert.equal(version(full), 83);
  assert.deepEqual(objects(full), objects(file), 'the full chain carries exactly the objects of the applied carrier');
  // 1c. a second apply is refused before any change
  const snapshot = objects(file), rows = rowsOf(file);
  assert.notEqual(exec(file, numbered).status, 0, 'a second apply fails closed'); assert.deepEqual(objects(file), snapshot); assert.deepEqual(rowsOf(file), rows); assert.equal(version(file), 83);
}

// 2. an empty predecessor (no rows, no control row) applies too, and a production-shaped whitespace variant of the legacy DDL is accepted
for (const label of ['empty', 'whitespace variant']) {
  const file = migrated(PREDECESSOR);
  if (label === 'whitespace variant') {
    // the same definition stored with other whitespace (another formatter, CRLF, tabs): rebuilt on scratch as it would have been stored
    const variant = LEGACY.upstream_coordination.replace(/\n /g, '\r\n\t  ');
    sql(file, 'DROP TABLE upstream_coordination'); sql(file, variant);
    assert.notEqual(sql(file, "SELECT sql FROM sqlite_master WHERE name = 'upstream_coordination'")[0].sql, LEGACY.upstream_coordination, 'the stored text really differs');
  }
  const r = exec(file, numbered); assert.equal(r.status, 0, label + ': ' + r.stderr); assert.equal(version(file), 83);
}

// 3. every wrong predecessor and every drifted, extra or partial object fails closed with objects, rows and version unchanged
const cases = [
  ['older version', file => { sql(file, 'DROP TRIGGER schema_contract_no_downgrade'); sql(file, `UPDATE schema_contract SET version = ${PREDECESSOR - 1} WHERE id = 1`); }],
  ['a later version', file => sql(file, 'UPDATE schema_contract SET version = 83 WHERE id = 1')],
  ['a leftover rebuild table (partial earlier apply)', file => sql(file, 'CREATE TABLE upstream_cooldown_next (scope TEXT)')],
  ['an already widened cooldown table', file => { sql(file, 'DROP TRIGGER upstream_cooldown_monotonic'); sql(file, 'DROP TRIGGER upstream_cooldown_no_delete'); sql(file, 'DROP TABLE upstream_cooldown'); sql(file, "CREATE TABLE upstream_cooldown (scope TEXT PRIMARY KEY CHECK (scope IN ('tmdb','letterboxd','letterboxd:diary','wikidata')), until_at INTEGER NOT NULL, reason TEXT NOT NULL, retry_after_s INTEGER, set_by TEXT NOT NULL, updated_at INTEGER NOT NULL)"); }],
  ['the switch column already present', file => sql(file, "ALTER TABLE upstream_coordination ADD COLUMN resource_isolation TEXT NOT NULL DEFAULT 'off'")],
  ['a missing trigger', file => sql(file, 'DROP TRIGGER upstream_cooldown_no_delete')],
  ['a same-named trigger with a changed body', file => { sql(file, 'DROP TRIGGER upstream_cooldown_monotonic'); sql(file, "CREATE TRIGGER upstream_cooldown_monotonic BEFORE UPDATE ON upstream_cooldown WHEN NEW.until_at < OLD.until_at - 1 BEGIN SELECT RAISE(ABORT, 'upstream_cooldown_shortened'); END"); }],
  ['a same-named table with a changed CHECK', file => { sql(file, 'DROP TRIGGER upstream_cooldown_monotonic'); sql(file, 'DROP TRIGGER upstream_cooldown_no_delete'); sql(file, 'DROP TABLE upstream_cooldown'); sql(file, LEGACY.upstream_cooldown.replace("'forbidden'", "'forbidden', 'other'")); sql(file, LEGACY.upstream_cooldown_monotonic); sql(file, LEGACY.upstream_cooldown_no_delete); }],
  ['an extra index on the cooldown table', file => sql(file, 'CREATE INDEX upstream_cooldown_extra ON upstream_cooldown (until_at)')],
  ['an extra trigger on the cooldown table', file => sql(file, "CREATE TRIGGER upstream_cooldown_audit AFTER INSERT ON upstream_cooldown BEGIN SELECT 1; END")],
  ['an extra trigger on the control table', file => sql(file, "CREATE TRIGGER upstream_coordination_audit AFTER UPDATE ON upstream_coordination BEGIN SELECT 1; END")],
  ['a view over the cooldown table', file => sql(file, 'CREATE VIEW upstream_cooldown_view AS SELECT scope FROM upstream_cooldown')],
  ['a foreign key to the cooldown table', file => sql(file, 'CREATE TABLE upstream_ref (scope TEXT REFERENCES upstream_cooldown (scope))')],
  ['a changed control table', file => { sql(file, 'DROP TABLE upstream_coordination'); sql(file, LEGACY.upstream_coordination.replace("'enforce'", "'enforce', 'other'")); }]];

for (const [label, setup] of cases) {
  const file = populated(); setup(file);
  const snapshot = objects(file), rows = sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope'), v = version(file), coord = sql(file, 'SELECT * FROM upstream_coordination');
  const r = exec(file, numbered); assert.notEqual(r.status, 0, label + ' must fail closed');
  assert.deepEqual(objects(file), snapshot, label + ': no object changed'); assert.deepEqual(sql(file, 'SELECT * FROM upstream_cooldown ORDER BY scope'), rows, label); assert.equal(version(file), v, label);
  assert.deepEqual(sql(file, 'SELECT * FROM upstream_coordination'), coord, label);
}

// 3b. a dependent foreign key in ANY spelling (quoted identifier, line breaks, backticks, brackets, table-level, either carrier table) is refused by the raw numbered file, with the child rows, all objects and the version unchanged (ON DELETE CASCADE would otherwise delete the child on the rebuild)
for (const [label, ddl, child] of [
  ['a quoted parent identifier with cascade', 'CREATE TABLE child (scope TEXT REFERENCES "upstream_cooldown"(scope) ON DELETE CASCADE)', "INSERT INTO child VALUES ('tmdb')"],
  ['a multiline reference', 'CREATE TABLE child (scope TEXT\n  REFERENCES\n    upstream_cooldown\n  (scope) ON DELETE CASCADE)', "INSERT INTO child VALUES ('tmdb')"],
  ['a backtick identifier', 'CREATE TABLE child (scope TEXT REFERENCES `upstream_cooldown`(scope) ON DELETE CASCADE)', "INSERT INTO child VALUES ('tmdb')"],
  ['a bracket identifier', 'CREATE TABLE child (scope TEXT REFERENCES [upstream_cooldown](scope) ON DELETE CASCADE)', "INSERT INTO child VALUES ('tmdb')"],
  ['a table-level constraint in upper case', 'CREATE TABLE child (scope TEXT, FOREIGN KEY (scope) REFERENCES UPSTREAM_COOLDOWN (scope) ON DELETE CASCADE)', "INSERT INTO child VALUES ('tmdb')"],
  ['a reference to the control table', 'CREATE TABLE child (id INTEGER REFERENCES "upstream_coordination"(id) ON DELETE CASCADE)', 'INSERT INTO child VALUES (1)'],
]) {
  const file = populated(); sql(file, ddl); sql(file, child);
  const snapshot = objects(file), rows = rowsOf(file), kids = sql(file, 'SELECT * FROM child'), coord = sql(file, 'SELECT * FROM upstream_coordination');
  assert.equal(kids.length, 1, label + ': the child row exists');
  assert.notEqual(exec(file, numbered).status, 0, label + ' must fail closed');
  assert.deepEqual(sql(file, 'SELECT * FROM child'), kids, label + ': the child row is not cascaded away');
  assert.deepEqual(objects(file), snapshot, label); assert.deepEqual(rowsOf(file), rows, label); assert.deepEqual(sql(file, 'SELECT * FROM upstream_coordination'), coord, label); assert.equal(version(file), PREDECESSOR, label);
}

// 4. an injected failure AFTER the rebuild inside one transaction leaves the predecessor exactly as it was (the D1 batch is one transaction; a session without COMMIT rolls back)
{
  const file = populated(), snapshot = objects(file), rows = rowsOf(file);
  const body = numbered.replace(/UPDATE schema_contract[\s\S]*$/, '');
  const r = exec(file, 'BEGIN;\n' + body + "\nINSERT INTO schema_contract (id, version, note) VALUES (1, 99, 'injected duplicate');\nCOMMIT;");
  assert.notEqual(r.status, 0, 'the injected statement fails');
  assert.deepEqual(objects(file), snapshot, 'the rebuild is rolled back with it'); assert.deepEqual(rowsOf(file), rows); assert.equal(version(file), PREDECESSOR);
  assert.equal(sql(file, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'upstream_cooldown_next'")[0].n, 0, 'no rebuild residue');
}
console.log('upstream-cooldown-resource-class-package: ok');
