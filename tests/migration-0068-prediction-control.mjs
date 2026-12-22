import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-862 (ADR 0245 decision 16, node P18, slice S1): migration 0068, the inert Predictions migration-control schema. Offline scratch sqlite only; nothing is applied anywhere.
// Proves: clean apply from a complete v67; every guard refusal leaves the database unchanged; the two rebuilt markers keep their rows and every other object (tables, indexes, triggers, FKs) is untouched;
// no writer behaviour change before activation; the atomic epoch-checked fence/reopen moves the domain and aux markers to `fenced` and back; stale epochs, bypasses and old-version markers are refused;
// the full chain ends at the terminal version. The consumer contract itself is proven on this REAL schema in tests/prediction-migration-control.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as MC from '../src/prediction-migration-control.js';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const MIGRATION = fs.readFileSync('migrations/0068_prediction_migration_control.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, text); if (r.status !== 0) throw new Error(r.stderr); };
const dump = file => { const r = sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => Object.fromEntries(sql(file, "SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => [r.name, r]));
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const refuse = (file, label) => { const before = dump(file); assert.notEqual(run(file, MIGRATION).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
const fails = (file, text, pattern, label) => { const r = run(file, text); assert.notEqual(r.status, 0, label + ' is refused'); assert.match(String(r.stderr), pattern, label); };
// One D1 batch is one transaction: BEGIN ... COMMIT, and -bail leaves the transaction open on the first error, so the process exit rolls everything back.
const lit = v => typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
const batchText = statements => 'BEGIN;\n' + statements.map(([s, p]) => { let i = 0; return s.replace(/\?/g, () => lit(p[i++])) + ';'; }).join('\n') + '\nCOMMIT;';
const batch = (file, statements) => exec(file, batchText(statements));
const batchFails = (file, statements, label, pattern = /CHECK constraint failed|prediction_/) => { const before = dump(file); const r = run(file, batchText(statements)); assert.notEqual(r.status, 0, label + ' is refused'); assert.match(String(r.stderr), pattern, label); assert.equal(dump(file), before, label + ' leaves the database unchanged'); };
const MARKERS = 'SELECT (SELECT mode FROM prediction_domain_authority) d, (SELECT generation FROM prediction_domain_authority) dg, (SELECT mode FROM prediction_aux_authority) a, (SELECT generation FROM prediction_aux_authority) ag';
const control = file => sql(file, 'SELECT * FROM prediction_migration_control')[0];

// A world at a complete v67 with the domain marker at d1 and the aux marker at d1 (the production target shape), and some rows in the neighbouring tables.
const v67 = migrated(67);
assert.equal(version(v67), 67);
const base = copyOf(v67);
exec(base, "UPDATE prediction_domain_authority SET mode='d1',generation=3,queue_generation=2,profile_generation=1;"
  + "UPDATE prediction_aux_authority SET mode='closed',generation=1;UPDATE prediction_aux_authority SET mode='d1',generation=2,activated_at='2026-12-01T00:00:00.000Z';");
const before = objects(base), beforeRows = sql(base, MARKERS)[0];

// ---- guard refusals leave the database unchanged ----------------------------------------------------------------------------------
refuse(copyOf(migrated(66)), 'version 66');
for (const [label, statement] of [
  ['missing contract', 'DELETE FROM schema_contract;'],
  ['missing aux marker table', 'DROP TABLE prediction_aux_authority;'],
  ['missing recovery revision table', 'DROP TABLE prediction_recovery_revision;'],
  ['aux chain trigger missing', 'DROP TRIGGER prediction_aux_authority_chain;'],
  ['a 0024 recovery trigger missing', 'DROP TRIGGER prediction_recovery_intent_update_open;'],
  ['a 0035 sealed trigger missing', 'DROP TRIGGER prediction_aux_sealed_stage_delete;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['partial schema: control table present', 'CREATE TABLE prediction_migration_control (id INTEGER);'],
  ['partial schema: journal table present', 'CREATE TABLE prediction_change_journal (id INTEGER);'],
  ['partial schema: a leftover save table', 'CREATE TABLE prediction_domain_authority_save_v68 (id INTEGER);'],
  ['partial schema: a leftover fence trigger name', 'CREATE TRIGGER prediction_aux_authority_fence BEFORE DELETE ON prediction_aux_cas BEGIN SELECT 1; END;'],
  ['a domain marker that already knows fenced', "DROP TABLE prediction_domain_authority; CREATE TABLE prediction_domain_authority (id INTEGER PRIMARY KEY CHECK (id=1), mode TEXT NOT NULL CHECK (mode IN ('r2','d1','fenced')), generation INTEGER NOT NULL, queue_generation INTEGER NOT NULL, profile_generation INTEGER NOT NULL, writes TEXT NOT NULL) STRICT; INSERT INTO prediction_domain_authority VALUES (1,'d1',3,2,1,'open');"],
]) { const copy = copyOf(base); exec(copy, statement); refuse(copy, label); }

// ---- clean apply ------------------------------------------------------------------------------------------------------------------
const applied = copyOf(base);
exec(applied, MIGRATION);
assert.equal(version(applied), 68);
assert.deepEqual(sql(applied, MARKERS)[0], beforeRows, 'both markers keep mode and generation');
assert.deepEqual(sql(applied, 'SELECT * FROM prediction_domain_authority')[0], {id: 1, mode: 'd1', generation: 3, queue_generation: 2, profile_generation: 1, writes: 'open'});
assert.deepEqual(sql(applied, 'SELECT * FROM prediction_aux_authority')[0], {id: 1, mode: 'd1', generation: 2, activated_at: '2026-12-01T00:00:00.000Z'});
assert.deepEqual(control(applied), {id: 1, state: 'open', journal_active: 0, activated_seq: 0, main_gen0: 0, aux_gen0: 0, recovery_rev0: 0, fence_epoch: 0, new_commits: 0, fenced_domain_mode: null, fenced_aux_mode: null}, 'inert: open, journal_active=0, epoch 0');
for (const t of ['prediction_change_commit', 'prediction_change_journal']) assert.equal(sql(applied, 'SELECT COUNT(*) n FROM ' + t)[0].n, 0, t + ' starts empty');
assert.deepEqual(sql(applied, 'PRAGMA foreign_key_check'), [], 'no foreign key violation');
// every object that existed is byte-identical except the two rebuilt markers and the two aux triggers that name the widened modes; the additions are exactly the new objects
const after = objects(applied);
const changed = Object.keys(before).filter(n => after[n]?.sql !== before[n].sql).sort();
assert.deepEqual(changed, ['prediction_aux_authority', 'prediction_aux_authority_chain', 'prediction_aux_authority_one_way', 'prediction_domain_authority'], 'only the widened markers and two aux triggers change');
assert.deepEqual(Object.keys(before).filter(n => !after[n]), [], 'nothing is dropped');
const added = Object.keys(after).filter(n => !before[n]).sort();
assert.ok(added.includes('prediction_migration_control') && added.includes('prediction_change_commit') && added.includes('prediction_change_journal') && added.includes('prediction_domain_authority_fence') && added.includes('prediction_aux_authority_fence'));
assert.ok(!added.some(n => /_save_v68$/.test(n)), 'the temporary copies are gone');
assert.equal(added.filter(n => after[n].type === 'table').length, 3, 'three tables, no more');
refuse(copyOf(applied), 'a second apply');
fails(applied, "UPDATE schema_contract SET version=67 WHERE id=1;", /schema_contract_downgrade/, 'the version never goes down');

// ---- no writer behaviour change before activation (control open, journal_active=0) -------------------------------------------------
{
  const w = copyOf(applied);
  // old statements as the real code writes them: generation steps asserted on mode d1, recovery rows under the d1 marker, the aux chain
  exec(w, "UPDATE prediction_domain_authority SET generation=4 WHERE id=1 AND mode='d1' AND generation=3;UPDATE prediction_domain_authority SET generation=5,queue_generation=3 WHERE id=1 AND mode='d1' AND generation=4 AND queue_generation=2;");
  exec(w, "UPDATE prediction_aux_authority SET generation=3 WHERE id=1 AND mode='d1'");
  fails(w, "UPDATE prediction_aux_authority SET mode='r2',generation=9 WHERE id=1", /prediction_aux_authority_(one_way|chain)/, 'd1 -> r2 stays refused');
  fails(w, "DELETE FROM prediction_aux_authority", /prediction_aux_authority_keep/, 'the aux marker is still kept');
  const chain = copyOf(v67); exec(chain, MIGRATION);
  exec(chain, "UPDATE prediction_aux_authority SET mode='closed',generation=1;");
  fails(chain, "UPDATE prediction_aux_authority SET mode='d1',generation=1,activated_at='2026-12-01T00:00:00.000Z'", /prediction_aux_authority_chain/, 'an activation that does not raise the generation stays refused');
  exec(chain, "UPDATE prediction_aux_authority SET mode='r2',generation=2;UPDATE prediction_aux_authority SET mode='closed',generation=3;UPDATE prediction_aux_authority SET mode='d1',generation=4,activated_at='2026-12-01T00:00:00.000Z';");
  fails(chain, "UPDATE prediction_aux_authority SET mode='closed',generation=9", /prediction_aux_authority_(one_way|chain)/, 'the r2 -> closed -> d1 chain and the one-way rule keep their meaning');
  fails(w, "UPDATE prediction_domain_authority SET mode='bogus' WHERE id=1", /CHECK/, 'an unknown domain mode stays refused');
  // the journal is inert: nothing is written, and a guard statement passes while the control row is open
  const g = MC.writerGuardStatement(); exec(w, g[0] + ';');
  assert.equal(control(w).journal_active, 0);
}

// ---- singleton, activation and journal bypasses -------------------------------------------------------------------------------------
{
  const w = copyOf(applied);
  fails(w, "DELETE FROM prediction_migration_control", /control_row_is_permanent/, 'delete');
  fails(w, "INSERT INTO prediction_migration_control (id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES (1,'open',1,0,0,0,0)", /control_row_is_permanent/, 'second insert');
  fails(w, "INSERT OR REPLACE INTO prediction_migration_control (id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES (1,'open',1,0,0,0,0)", /control_row_is_permanent/, 'INSERT OR REPLACE');
  fails(w, "REPLACE INTO prediction_migration_control (id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES (1,'open',1,0,0,0,0)", /control_row_is_permanent/, 'REPLACE');
  fails(w, "INSERT INTO prediction_migration_control (id,state,journal_active,activated_seq,main_gen0,aux_gen0,recovery_rev0) VALUES (2,'open',0,0,0,0,0)", /CHECK|control_row_is_permanent/, 'a second id');
  fails(w, "UPDATE prediction_migration_control SET state='fenced'", /CHECK/, 'a fenced row without recorded modes');
  fails(w, "UPDATE prediction_migration_control SET journal_active=2", /CHECK/, 'journal_active domain');
  // activation: baselines with journal_active=1 while open, then frozen
  exec(w, "UPDATE prediction_migration_control SET journal_active=1,activated_seq=0,main_gen0=5,aux_gen0=3,recovery_rev0=0 WHERE id=1");
  fails(w, "UPDATE prediction_migration_control SET journal_active=0", /activation_is_fixed/, 'activation is one-way');
  fails(w, "UPDATE prediction_migration_control SET main_gen0=main_gen0+1", /activation_is_fixed/, 'baselines are frozen');
}

// ---- the atomic epoch-checked fence and reopen move the domain and aux markers -----------------------------------------------------
{
  const w = copyOf(applied);
  exec(w, "UPDATE prediction_migration_control SET journal_active=1,main_gen0=3,aux_gen0=2,recovery_rev0=0 WHERE id=1");
  const m0 = sql(w, MARKERS)[0];
  // an uninstrumented writer: the exact statements the old code asserts in its own batch
  const oldWrite = [["UPDATE prediction_domain_authority SET generation=? WHERE id=1 AND mode='d1' AND generation=?", [m0.dg + 1, m0.dg]]];
  const oldRead = "SELECT COUNT(*) n FROM prediction_domain_authority WHERE id=1 AND mode='d1'";
  assert.equal(sql(w, oldRead)[0].n, 1);
  // a marker cannot be fenced without the control row, nor with a mismatching recorded mode
  fails(w, "UPDATE prediction_domain_authority SET mode='fenced' WHERE id=1", /prediction_domain_fence_refused/, 'domain marker fenced directly');
  fails(w, "UPDATE prediction_aux_authority SET mode='fenced' WHERE id=1", /prediction_aux_fence_refused/, 'aux marker fenced directly');
  batch(w, MC.fenceStatements(0));
  assert.deepEqual(sql(w, MARKERS)[0], {...m0, d: 'fenced', a: 'fenced'}, 'both markers are fenced and NEITHER generation moved (the generation is the journaled stream counter)');
  assert.deepEqual([control(w).state, control(w).fence_epoch, control(w).fenced_domain_mode, control(w).fenced_aux_mode], ['fenced', 1, 'd1', 'd1']);
  // old-version code is refused: it asserts mode d1 and finds none
  assert.equal(sql(w, oldRead)[0].n, 0, 'old readers see no d1 domain');
  assert.equal(sql(w, "SELECT COUNT(*) n FROM prediction_aux_authority WHERE id=1 AND mode='d1'")[0].n, 0, 'old aux readers see no d1 aux');
  exec(w, oldWrite.map(([s, p]) => s.replace(/\?/g, () => String(p.shift())) + ';').join('\n'));   // the UPDATE matches no row ...
  assert.equal(sql(w, MARKERS)[0].dg, m0.dg, '... an old generation write changes nothing');
  batchFails(w, [["UPDATE prediction_domain_cas SET ok=(SELECT COUNT(*) FROM prediction_domain_authority WHERE id=1 AND mode='d1' AND generation=?) WHERE id=1", [m0.dg]]], 'the old writer batch guard');
  fails(w, "INSERT INTO prediction_recovery_cohort(cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES('pr_" + 'a'.repeat(24) + "','" + 'k'.repeat(20) + "','" + 'a'.repeat(64) + "','" + 'b'.repeat(64) + "','prediction_only',1,'active','2026-12-06T00:00:00.000Z','2026-12-07T00:00:00.000Z')", /prediction_recovery_not_open/, 'recovery writes are already gated by the domain marker: no third authority');
  // the instrumented writers are refused by the control row
  batchFails(w, [MC.writerGuardStatement()], 'an instrumented writer under the fence');
  // stale epochs and wrong transitions
  batchFails(w, MC.fenceStatements(1), 'fencing a fenced closure');
  batchFails(w, MC.reopenStatements(0), 'a reopen naming an earlier epoch');
  batchFails(w, MC.newAuthorityCommitStatements(0), 'a new-authority commit prepared under another epoch');
  // direct leaves of fenced are refused: wrong mode, no generation change allowed, with the control row still fenced
  fails(w, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1", /prediction_domain_fence_refused/, 'leaving fenced while the closure is fenced');
  fails(w, "UPDATE prediction_aux_authority SET mode='d1' WHERE id=1", /prediction_aux_fence_refused/, 'aux leaving fenced while the closure is fenced');
  fails(w, "UPDATE prediction_migration_control SET state='open',fence_epoch=2,journal_active=0 WHERE id=1", /activation_is_fixed/, 'activation cannot be cleared by a reopen');
  // reopen restores the recorded prior modes atomically with a new epoch
  batch(w, MC.reopenStatements(1));
  assert.deepEqual(sql(w, MARKERS)[0], m0, 'reopen restores both markers exactly');
  assert.deepEqual([control(w).state, control(w).fence_epoch, control(w).new_commits], ['open', 2, 0]);
  // an identical replay of the transition that just happened is idempotent (state and epoch already equal its result); only a LATER state refuses a delayed one (below)
  // activation cannot happen while fenced, and a fence from the other prior modes is restored too
  batch(w, MC.fenceStatements(2));
  assert.equal(control(w).fence_epoch, 3);
  batchFails(w, MC.fenceStatements(0), 'a stale fence of the first epoch');
  batchFails(w, MC.fenceStatements(1), 'a stale fence of the second epoch');
  batchFails(w, MC.reopenStatements(1), 'a delayed reopen of the first fence cannot reopen the later fence');
  // the first new-authority commit closes it irreversibly: no reopen, the markers cannot leave fenced
  batch(w, MC.newAuthorityCommitStatements(3));
  assert.equal(control(w).new_commits, 1);
  batchFails(w, MC.reopenStatements(3), 'a reopen after the first new-authority commit');
  fails(w, "UPDATE prediction_migration_control SET state='open',fence_epoch=4 WHERE id=1", /closed_after_new_authority_commit/, 'direct reopen after the first new commit');
  fails(w, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1", /prediction_domain_fence_refused/, 'the domain marker cannot leave fenced after the first new commit');
  fails(w, "UPDATE prediction_aux_authority SET mode='d1' WHERE id=1", /prediction_aux_fence_refused/, 'the aux marker cannot leave fenced after the first new commit');
  assert.deepEqual(sql(w, MARKERS)[0], {...m0, d: 'fenced', a: 'fenced'});
}
{
  // a fence over the other prior modes (domain r2, aux closed) is recorded and restored; an activation while fenced is refused
  const w = copyOf(applied);
  exec(w, "UPDATE prediction_domain_authority SET mode='r2',generation=0 WHERE id=1;");
  exec(w, "UPDATE prediction_migration_control SET fence_epoch=0 WHERE id=1");
  const x = copyOf(v67); exec(x, MIGRATION); exec(x, "UPDATE prediction_aux_authority SET mode='closed',generation=1");
  const before2 = sql(x, MARKERS)[0];
  batch(x, MC.fenceStatements(0));
  assert.deepEqual([control(x).fenced_domain_mode, control(x).fenced_aux_mode], ['r2', 'closed']);
  fails(x, "UPDATE prediction_migration_control SET journal_active=1 WHERE id=1", /activation_requires_open_closure/, 'activation while fenced');
  batch(x, MC.reopenStatements(1));
  assert.deepEqual(sql(x, MARKERS)[0], before2);
  // the journal is append-only
  exec(x, "UPDATE prediction_migration_control SET journal_active=1 WHERE id=1");
  exec(x, "INSERT INTO prediction_change_commit VALUES ('c1','main',1,'digest00','1','w','2026-12-06T00:00:00.000Z');".replace("'1','w'", "1,'w'"));
  exec(x, "INSERT INTO prediction_change_journal (commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES ('c1','commit','c1#commit','commit','d','{}')");
  fails(x, "UPDATE prediction_change_journal SET kind='commit' WHERE commit_id='c1'", /prediction_change_append_only/, 'journal update');
  fails(x, "DELETE FROM prediction_change_journal", /prediction_change_append_only/, 'journal delete');
  fails(x, "DELETE FROM prediction_change_commit", /prediction_change_append_only/, 'commit delete');
  fails(x, "INSERT INTO prediction_change_journal (commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES ('c1','pointer','k','commit','d','{}')", /CHECK/, 'family and kind must agree');
  fails(x, "INSERT INTO prediction_change_journal (commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES ('nope','commit','n#commit','commit','d','{}')", /FOREIGN KEY/, 'a journal row names a commit');
}

// ---- review P1.1: the journal survives REPLACE on every unique key (recursive_triggers is OFF, the SQLite default) ------------------------------------------------------------------
{
  const w = copyOf(applied);
  exec(w, "UPDATE prediction_migration_control SET journal_active=1 WHERE id=1");
  exec(w, "INSERT INTO prediction_change_commit VALUES ('c1','main',1,'digest00',1,'w','2026-12-06T00:00:00.000Z');INSERT INTO prediction_change_journal (commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES ('c1','commit','c1#commit','commit','d','{}')");
  const snap = () => JSON.stringify([sql(w, 'SELECT * FROM prediction_change_commit'), sql(w, 'SELECT * FROM prediction_change_journal'), sql(w, "SELECT seq FROM sqlite_sequence WHERE name='prediction_change_journal'")]);
  const before1 = snap();
  const J = "INSERT INTO prediction_change_journal (commit_id,family,event_key,kind,evidence_digest,evidence_json";
  for (const [label, text] of [
    ['INSERT OR REPLACE on the commit primary key', "INSERT OR REPLACE INTO prediction_change_commit VALUES ('c1','main',1,'tampered',1,'w','2026-12-06T00:00:00.000Z')"],
    ['REPLACE on the commit primary key with another generation', "REPLACE INTO prediction_change_commit VALUES ('c1','main',2,'tampered',1,'w','2026-12-06T00:00:00.000Z')"],
    ['INSERT OR REPLACE on (stream, generation) with another commit id', "INSERT OR REPLACE INTO prediction_change_commit VALUES ('c2','main',1,'tampered',1,'w','2026-12-06T00:00:00.000Z')"],
    ['plain insert on the commit primary key', "INSERT INTO prediction_change_commit VALUES ('c1','aux',9,'x',1,'w','2026-12-06T00:00:00.000Z')"],
    ['plain insert on (stream, generation)', "INSERT INTO prediction_change_commit VALUES ('c3','main',1,'x',1,'w','2026-12-06T00:00:00.000Z')"],
    ['INSERT OR REPLACE on the journal seq', J + ",seq) VALUES ('c1','commit','x#commit','commit','d','{}',1)".replace(',seq', '')],
    ['REPLACE on (commit_id, event_key)', J + ") VALUES ('c1','commit','c1#commit','commit','tampered','{}')"],
  ]) {
    const sqlText = label.includes('journal seq') ? "INSERT OR REPLACE INTO prediction_change_journal (seq,commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES (1,'c1','commit','x#commit','commit','tampered','{}')"
      : label.includes('commit_id, event_key') ? "INSERT OR REPLACE INTO prediction_change_journal (commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES ('c1','commit','c1#commit','commit','tampered','{}')" : text;
    fails(w, sqlText, /prediction_change_append_only/, label);
    assert.equal(snap(), before1, label + ': evidence, commits and the sequence high-water are unchanged');
  }
  fails(w, "INSERT INTO prediction_change_journal (seq,commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES (1,'c1','commit','y#commit','commit','d','{}')", /prediction_change_append_only/, 'a plain insert on an existing seq');
  assert.equal(snap(), before1);
  // review round 2: a non-positive seq is refused on INSERT and on REPLACE (it would be invisible to the readers' seq > 0 and could silently lose evidence)
  for (const seq of [0, -1]) for (const verb of ['INSERT', 'INSERT OR REPLACE', 'REPLACE']) {
    fails(w, verb + " INTO prediction_change_journal (seq,commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES (" + seq + ",'c1','pointer','nonpositive" + seq + "','added','d','{}')", /CHECK constraint failed/, verb + ' at seq ' + seq);
    assert.equal(snap(), before1, verb + ' at seq ' + seq + ': commits, evidence and the sequence high-water are unchanged');
  }
  // the normal path still works: the next seq and a new commit
  exec(w, "INSERT INTO prediction_change_commit VALUES ('c2','main',2,'digest00',0,'w','2026-12-06T00:00:01.000Z');INSERT INTO prediction_change_journal (commit_id,family,event_key,kind,evidence_digest,evidence_json) VALUES ('c2','commit','c2#commit','commit','d','{}')");
  assert.deepEqual(sql(w, 'SELECT seq FROM prediction_change_journal ORDER BY seq').map(r => r.seq), [1, 2]);
}

// ---- review P1.2: neither marker can be replaced, deleted or re-inserted (including as fenced), before or after the first new-authority commit -----------------------------------
{
  const w = copyOf(applied);
  exec(w, "UPDATE prediction_migration_control SET journal_active=1,main_gen0=3,aux_gen0=2 WHERE id=1");
  const rows = () => JSON.stringify([control(w), sql(w, 'SELECT * FROM prediction_domain_authority'), sql(w, 'SELECT * FROM prediction_aux_authority')]);
  const attempts = [
    ['INSERT OR REPLACE of the domain marker', "INSERT OR REPLACE INTO prediction_domain_authority (id,mode,generation,queue_generation,profile_generation,writes) VALUES (1,'d1',3,2,1,'open')", /prediction_domain_authority_keep/],
    ['REPLACE of the domain marker as fenced', "REPLACE INTO prediction_domain_authority (id,mode,generation,queue_generation,profile_generation,writes) VALUES (1,'fenced',3,2,1,'open')", /prediction_domain_authority_keep/],
    ['delete of the domain marker', 'DELETE FROM prediction_domain_authority', /prediction_domain_authority_keep/],
    ['plain insert of a second domain marker', "INSERT INTO prediction_domain_authority (id,mode,generation,queue_generation,profile_generation,writes) VALUES (1,'d1',3,2,1,'open')", /prediction_domain_authority_keep|UNIQUE/],
    ['INSERT OR REPLACE of the aux marker', "INSERT OR REPLACE INTO prediction_aux_authority (id,mode,generation,activated_at) VALUES (1,'d1',2,'2026-12-01T00:00:00.000Z')", /prediction_aux_authority_keep/],
    ['REPLACE of the aux marker as fenced', "REPLACE INTO prediction_aux_authority (id,mode,generation,activated_at) VALUES (1,'fenced',2,'2026-12-01T00:00:00.000Z')", /prediction_aux_authority_keep/],
    ['delete of the aux marker', 'DELETE FROM prediction_aux_authority', /prediction_aux_authority_keep/],
  ];
  const refuseAll = when => { for (const [label, text, pattern] of attempts) { const b = rows(); fails(w, text, pattern, label + ' ' + when); assert.equal(rows(), b, label + ' ' + when + ': all three rows unchanged'); } };
  refuseAll('while open');
  batch(w, MC.fenceStatements(0));
  refuseAll('while fenced');
  batch(w, MC.newAuthorityCommitStatements(1));
  refuseAll('after the first new-authority commit, before any reopen');
  fails(w, "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1", /prediction_domain_fence_refused/, 'and the marker still cannot leave fenced');
}

// ---- the chain: this migration is the 0068 prefix; the full chain stays dynamic (the next numbered migration must not break this test) --------------------------------------
assert.ok(fs.readdirSync('migrations').includes('0068_prediction_migration_control.sql'));
assert.equal(version(migrated(68)), 68);
assert.ok(version(migrated()) >= 68, 'the full dynamically enumerated chain includes 0068 and never ends below it');
console.log('migration-0068-prediction-control: guard refusals leave the database unchanged, the apply is additive over the two rebuilt markers, the fence moves both markers atomically and epoch-checked, the closure is irreversible after the first new commit and cannot be bypassed by replace or delete, the journal is append-only (REPLACE included) and the 0068 prefix ends at v68');
