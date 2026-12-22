import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-763 (ADR 0253): PASS-only retention of the terminal V1 replica, its sealed manifest/evidence binding, the offline verifier and the working-copy delta. Offline only; no production, no real data in fixtures.
// Offline only: a reconciled scratch sqlite built with the real O2 operator (seed + run, saving the baseline/facts state), then
// the V1 runner over the real S7 reader and the pure S8 harness. Nothing here calls Cloudflare or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as O2 from '../scripts/canonical-person-o2-production.mjs';
import * as V1 from '../scripts/canonical-person-v1-parity.mjs';
import * as Reader from '../src/canonical-person-reader.js';
import * as Members from '../src/canonical-person-membership.js';
import {mutateFilm} from '../src/canonical-mutations.js';
import {recordPersonState} from '../src/canonical-person-state.js';

const AT = '2026-12-08T10:00:00.000Z';
const now = () => AT;
const sha = V1.operatorSha256();
assert.match(sha, /^[0-9a-f]{64}$/);
assert.notEqual(sha, O2.operatorSha256(), 'V1 has its own exact-file pin');
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + String(error.stack).slice(0, 400)); return error; } assert.fail('expected ' + reason); };
const A = (...args) => ['node', 'v1', ...args];

// ---- a reconciled world: the real O2 operator seeds and merges a legacy-shaped scratch database ----
const exec = (file, statements) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + statements, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const LA = s => 'person:actor/' + s, LD = s => 'person:director/' + s, TA = n => 'person:tmdb_actor/' + n, TD = n => 'person:tmdb_director/' + n;
const ALL = [LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190), LA('b-actor'), TA(700), TA(600), TA(601), 'person:role/alone'];
const NAMES = {[LA('clint-eastwood')]: 'Clint Eastwood', [LD('clint-eastwood')]: 'Clint Eastwood', [TA(190)]: 'Clint Eastwood', [TD(190)]: 'Clint Eastwood', [TA(600)]: 'Same Name', [TA(601)]: 'Same Name'};
function reconciledWorld(prefill = true) {
  const file = migrated();
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,'tmdb:2','${AT}');
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ALL.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
    ${prefill ? `INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'${AT}' FROM person;` : ''}
    INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
      ('${LA('clint-eastwood')}','wikidata','Q43203',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(190)}','wikidata','Q43203',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
      ('${LA('b-actor')}','imdb','nm0000999',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(700)}','imdb','nm0000999',1,0,'{"source":"tmdb","obtained":"external_ids"}');
    INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ${ALL.map(id => `('${id}','name','${NAMES[id] ?? id.split('/')[1]}','{"source":"legacy"}')`).join(',')};
    INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
      ('film:tmdb:1','${LA('clint-eastwood')}','actor',0),('film:tmdb:1','${TA(190)}','actor',1),('film:tmdb:1','${LD('clint-eastwood')}','director',0),('film:tmdb:1','${TD(190)}','director',1),
      ('film:tmdb:1','${TA(600)}','actor',2),('film:tmdb:1','${TA(601)}','actor',3),('film:tmdb:2','${TA(700)}','actor',0),('film:tmdb:2','${LA('b-actor')}','actor',1);
  `);
  return file;
}
const file = reconciledWorld();
const db = d1Standin(file);
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-o2-'));
const o2sha = O2.operatorSha256();
await O2.execute('seed', {binding: db, params: {operatorSha256: o2sha, at: AT, batchSize: 4}, now});
await O2.execute('preflight', {binding: db, now, params: {stateDir}});
const ran = await O2.execute('run', {binding: db, params: {operatorSha256: o2sha, at: AT, stateDir}, now});
assert.equal(ran.done, true);
assert.equal(ran.validation.ok, true);
const membership = Object.fromEntries(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row => [row.record_id, row.person_id]));
assert.equal(new Set([LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190)].map(id => membership[id])).size, 1, 'O2 merged the clint group');

// ---- helpers for the replica design ----
const dump = () => sqliteSync(['-bail', file], {input: '.dump', encoding: 'utf8', maxBuffer: 1 << 28}).stdout;
const digestOfFile = target => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
const stateBytes = () => [path.join(stateDir, 'baseline.json'), path.join(stateDir, 'facts.json')].map(digestOfFile);
const o2State = V1.loadO2State(stateDir);
const TREE = 'a'.repeat(40);
const gitProbe = () => ({tree: TREE, commit: 'b'.repeat(40), clean: true});
const work = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'air763-w-')), 'replica');
const verifyArgs = (extra = {}) => ({operatorSha256: sha, tree: TREE, stateDir, workDir: work(), keyProbes: 'claims', witnessesPerClass: 3, keepReplica: false, reconcileBudget: 100000, ...extra});
const run = (binding, extra = {}, more = {}) => V1.execute('verify', {binding, params: verifyArgs(extra), now, gitProbe, ...more});
const copyWorld = tag => { const copy = file.replace(/\.sqlite$/, '-' + tag + '.sqlite'); fs.copyFileSync(file, copy); return copy; };
// d1Standin AWAITS what onQuery returns, so an injected effect must be RETURNED (a Promise from an async real writer is awaited and its rejection propagates before the read it interrupts)
const firstRecursive = (copy, effect) => { let done = false; return d1Standin(copy, {onQuery: text => { if (!done && /^\s*WITH RECURSIVE/i.test(text)) { done = true; return effect(); } }}); };
const filmWorld = (tag, setup = '') => { const copy = copyWorld(tag); if (setup) exec(copy, setup); return copy; };
const duringCapture = (copy, effect, late = false) => { let fired = false; const at = late ? /^SELECT \* FROM owner_review_entry/ : /^SELECT \* FROM film_person_credit_record ORDER BY/; return {live: d1Standin(copy, {onQuery: text => { if (!fired && at.test(text)) { fired = true; return effect(copy); } }}), fired: () => fired}; };

const bypass = (copy, tables, body) => { const triggers = sql(copy, `SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN (${tables.map(name => `'${name}'`).join(',')})`); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + '\n' + body + '\n' + triggers.map(row => row.sql + ';').join('\n')); };
const lateHook = (copy, effect) => { let fired = false; return {live: d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; effect(); } }}), fired: () => fired}; };
const replicaEqualsLive = async (copy, workDir) => {
  const replicaDb = d1Standin(path.join(workDir, 'replica.sqlite')), liveDb = d1Standin(copy);
  for (const spec of V1.EXTRACT_TABLES) {
    const a = await V1.extractTable(replicaDb, spec, () => {}), b = await V1.extractTable(liveDb, spec, () => {});
    assert.deepEqual(a, b, 'the terminal replica equals the independent live projection of ' + spec.name);
  }
};
const keepRun = async (live, extra = {}) => { const workDir = work(); const result = await run(live, {keepReplica: true, workDir, ...extra}); return {result, workDir}; };
import {stableJson} from '../src/canonical-person-key.js';
import * as Retained from '../scripts/canonical-person-v1-retained.mjs';

// ---- the CLI path with deps: a fresh private dir, a report file, the artifact published only after the report is persisted ----
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), 'air763-ret-' + tag + '-'));
const argvFor = ({report, retain, work: workDir = path.join(tmp('w'), 'replica'), witnesses = '3', extra = []}) => ['node', 'v1', '--target', 'iptv', '--verify', '--operator-sha256', sha, '--tree', TREE, '--state-dir', stateDir, '--work-dir', workDir, '--witnesses-per-class', witnesses, '--report-file', report, ...(retain ? ['--retain-pass-replica', retain] : []), ...extra];
const cli = (live, argv) => V1.runCanonicalPersonV1Parity({argv, deps: {binding: live, now, gitProbe, sleep: async () => {}}});
const modeOf = target => fs.statSync(target).mode & 0o777;
const publish = async tag => {
  const copy = copyWorld('ret-' + tag), base = tmp(tag), report = path.join(base, 'report.json'), retain = path.join(base, 'artifact');
  const out = await cli(d1Standin(copy), argvFor({report, retain}));
  assert.equal(out.exit, 0, JSON.stringify(out.result).slice(0, 300));
  assert.equal(out.result.passed, true);
  return {copy, base, report, retain, out, accepted: out.result.evidenceSha256};
};

// argument validation: explicit, fresh, private, outside the repository, never with --keep-replica, always with a report file
{
  const base = tmp('args'), report = path.join(base, 'r.json');
  const bad = [
    argvFor({report, retain: path.join(base, 'a'), extra: ['--keep-replica']}),
    argvFor({report, retain: path.join(path.resolve('scratch-retained'))}),
    argvFor({report, retain: base}),
    argvFor({report, retain: report + '/inner'}),
  ];
  for (const argv of bad) assert.throws(() => V1.parseArgs(argv), error => error.name === 'OperatorStop', JSON.stringify(argv.slice(-3)));
  const noReport = argvFor({report, retain: path.join(base, 'a')}); noReport.splice(noReport.indexOf('--report-file'), 2);
  assert.throws(() => V1.parseArgs(noReport), error => error.name === 'OperatorStop');
  fs.symlinkSync(base, path.join(os.tmpdir(), 'air763-link-' + process.pid));
  assert.throws(() => V1.parseArgs(argvFor({report, retain: path.join(os.tmpdir(), 'air763-link-' + process.pid, 'x')})), error => error.reason === 'retention_dir_symlink');
  fs.rmSync(path.join(os.tmpdir(), 'air763-link-' + process.pid));
  assert.equal(V1.parseArgs(argvFor({report, retain: path.join(base, 'a')})).params.retentionDir, path.join(base, 'a'));
  assert.equal(V1.parseArgs(argvFor({report})).params.retentionDir, undefined, 'default: no retention, default cleanup unchanged');
}

// the producer enforces the boundary at its real entry point (execute), not only in parseArgs: aliases and overlaps with other inputs are refused before anything is read
{
  const base = tmp('entry'), report = path.join(base, 'r.json'), alias = base + '-alias';
  fs.symlinkSync(base, alias);
  const attempt = retentionDir => V1.execute('verify', {binding: d1Standin(copyWorld('ret-entry')), params: verifyArgs({retentionDir, reportFile: report}), now, gitProbe});
  for (const dir of [path.join(alias, 'a'), path.join(base, 'a', 'b'), path.join(path.resolve('scratch-entry'))]) await assert.rejects(attempt(dir), error => /^retention_/.test(error.reason ?? ''), dir);
  const w = tmp('entry-work'); const workDir = path.join(w, 'replica');
  await assert.rejects(V1.execute('verify', {binding: d1Standin(copyWorld('ret-entry2')), params: verifyArgs({retentionDir: path.join(w, 'replica', 'inside'), workDir, reportFile: report}), now, gitProbe}), error => /^retention_/.test(error.reason ?? ''));
  assert.equal(fs.existsSync(path.join(base, 'a')), false);
}

// PASS: the artifact is exactly {replica, manifest}, immutable, sealed, anchored to the persisted report; the report never carries the path or rows
const EXPECTED = {approved: {operatorSha256: sha, tree: TREE}, consumer: await Retained.currentCompatibility()};
const withExpected = (over = {}) => ({expected: {approved: {...EXPECTED.approved, ...(over.approved ?? {})}, consumer: {...EXPECTED.consumer, ...(over.consumer ?? {})}}});
const good = await publish('pass');
{
  assert.deepEqual(fs.readdirSync(good.retain).sort(), ['manifest.json', 'replica.sqlite'], 'no sidecar, no staging, no partial member');
  assert.equal(modeOf(path.join(good.retain, 'replica.sqlite')), 0o400);
  assert.equal(modeOf(path.join(good.retain, 'manifest.json')), 0o400);
  assert.equal(modeOf(good.retain), 0o700);
  assert.deepEqual(good.out.result.retention.published, true);
  const report = JSON.parse(fs.readFileSync(good.report, 'utf8'));
  assert.equal(report.evidence.retention.status, 'staged');
  assert.equal(report.evidenceSha256, good.accepted);
  assert.equal(V1.evidenceSha256(report.evidence), good.accepted);
  assert.ok(!fs.readFileSync(good.report, 'utf8').includes(good.retain), 'no path in the shared report');
  assert.ok(!('retentionStage' in report), 'the staging handle is never part of the report bytes');
  const verified = Retained.verifyRetained({dir: good.retain, acceptedEvidenceSha256: good.accepted, reportFile: good.report, ...withExpected()});
  assert.equal(verified.manifestBodySha256, report.evidence.retention.manifestBodySha256);
  // acyclic: the body holds no evidence digest, the envelope holds both
  const envelope = JSON.parse(fs.readFileSync(path.join(good.retain, 'manifest.json'), 'utf8'));
  assert.ok(!JSON.stringify(envelope.body).includes(good.accepted));
  assert.equal(envelope.evidenceSha256, good.accepted);
  assert.deepEqual(Object.keys(envelope.body.fence.revisions), ['person', 'film']);
  assert.equal(envelope.body.fence.personRows, report.evidence.revisions.personRows);
  assert.ok(envelope.body.schema.migrationsApplied > 0 && envelope.body.schema.version === report.evidence.pins.schemaVersion);
  assert.equal(envelope.body.o2.baselineFileSha256, report.evidence.o2.baselineFileSha256);
  // the retained file is the terminal replica: it equals the independent live projection
  const check = d1Standin(path.join(good.retain, 'replica.sqlite')), live = d1Standin(good.copy);
  for (const spec of V1.EXTRACT_TABLES) assert.deepEqual(await V1.extractTable(check, spec, () => {}), await V1.extractTable(live, spec, () => {}), spec.name);
}

// NON-PASS, STOP and report failure leave no reusable artifact, and nothing else changes
{
  const base = tmp('nonpass'), retain = path.join(base, 'artifact'), report = path.join(base, 'r.json');
  const out = await cli(d1Standin(copyWorld('ret-nonpass')), argvFor({report, retain, witnesses: '0'}));
  assert.equal(out.result.passed, false);
  assert.equal(fs.existsSync(retain), false, 'a run that did not pass retains nothing');
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).evidence.retention.status, 'not_published');
}
{
  const base = tmp('stop'), retain = path.join(base, 'artifact'), report = path.join(base, 'r.json');
  const copy = copyWorld('ret-stop'); let fired = false;
  const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; exec(copy, "DELETE FROM person_key_claim WHERE rowid=(SELECT MIN(rowid) FROM person_key_claim);"); } }});
  const out = await cli(live, argvFor({report, retain}));
  assert.equal(out.exit, 3);
  assert.equal(fs.existsSync(retain), false, 'a STOP retains nothing');
}
{
  // the report cannot be persisted (the file exists): the staged artifact is removed, no artifact, the run fails
  const base = tmp('reportfail'), retain = path.join(base, 'artifact'), report = path.join(base, 'r.json');
  fs.writeFileSync(report, 'existing');
  const out = await cli(d1Standin(copyWorld('ret-reportfail')), argvFor({report, retain}));
  assert.notEqual(out.exit, 0);
  assert.equal(fs.existsSync(retain), false, 'a report failure leaves no reusable artifact');
  assert.equal(fs.readFileSync(report, 'utf8'), 'existing', 'the existing report is never overwritten');
}
{
  // a retention publication failure after the report: the directory is removed and the run ends with its own reason
  const base = tmp('pubfail'), retain = path.join(base, 'artifact'), report = path.join(base, 'r.json');
  const result = await V1.execute('verify', {binding: d1Standin(copyWorld('ret-pubfail')), params: verifyArgs({retentionDir: retain, workDir: path.join(tmp('w'), 'replica')}), now, gitProbe});
  assert.equal(result.passed, true);
  const stage = result.retentionStage;
  assert.ok(fs.existsSync(path.join(retain, '.staging')), 'staged, not yet consumable');
  assert.throws(() => Retained.verifyRetained({dir: retain, acceptedEvidenceSha256: result.evidenceSha256, reportFile: report, ...withExpected()}), error => error.reason === 'retained_incomplete');
  assert.throws(() => V1.publishRetention(stage, {...result, evidenceSha256: 'f'.repeat(64)}), error => error.reason === 'retention_not_eligible');
  assert.equal(fs.existsSync(retain), false, 'a failed publication removes everything it staged');
  assert.throws(() => V1.publishRetention(stage, result), error => error.reason === 'retention_not_eligible', 'a discarded stage is not published later');
}

// TAMPER / MISSING / MISMATCH: every one refuses, never repairs
{
  const cases = [];
  const accept = good.accepted;
  const fresh = async tag => { const art = await publish('t-' + tag); return art; };
  const unlock = target => fs.chmodSync(target, 0o600);
  const run1 = async (tag, mutate, reason, {accepted, args} = {}) => {
    const art = await fresh(tag);
    await mutate(art);
    assert.throws(() => Retained.verifyRetained({dir: art.retain, acceptedEvidenceSha256: accepted ?? art.accepted, reportFile: art.report, ...withExpected(), ...(args ?? {})}), error => error.name === 'RetainedRefusal' && error.reason === reason, tag);
    cases.push(tag);
  };
  await run1('file-bytes', art => { const f = path.join(art.retain, 'replica.sqlite'); unlock(f); fs.appendFileSync(f, 'x'); fs.chmodSync(f, 0o400); }, 'retained_file_digest_mismatch');
  await run1('file-same-size', art => { const f = path.join(art.retain, 'replica.sqlite'); const b = fs.readFileSync(f); b[b.length - 1] ^= 1; unlock(f); fs.writeFileSync(f, b); fs.chmodSync(f, 0o400); }, 'retained_file_digest_mismatch');
  await run1('manifest-body', art => { const f = path.join(art.retain, 'manifest.json'); const e = JSON.parse(fs.readFileSync(f, 'utf8')); e.body.pins.tree = 'c'.repeat(40); unlock(f); fs.writeFileSync(f, JSON.stringify(e)); fs.chmodSync(f, 0o400); }, 'retained_manifest_digest_mismatch');
  await run1('manifest-missing', art => fs.rmSync(path.join(art.retain, 'manifest.json')), 'retained_incomplete');
  await run1('replica-missing', art => fs.rmSync(path.join(art.retain, 'replica.sqlite')), 'retained_unexpected_member');
  await run1('sidecar', art => fs.writeFileSync(path.join(art.retain, 'replica.sqlite-wal'), ''), 'retained_unexpected_member');
  await run1('mutable', art => fs.chmodSync(path.join(art.retain, 'replica.sqlite'), 0o600), 'retained_not_private');
  await run1('mode-0444', art => fs.chmodSync(path.join(art.retain, 'replica.sqlite'), 0o444), 'retained_not_private');
  await run1('mode-0440', art => fs.chmodSync(path.join(art.retain, 'manifest.json'), 0o440), 'retained_not_private');
  await run1('dir-mode', art => fs.chmodSync(art.retain, 0o755), 'retained_not_private');
  await run1('expected-omitted', () => {}, 'retained_expected_invalid', {args: {expected: undefined}});
  await run1('expected-partial', () => {}, 'retained_expected_invalid', {args: {expected: {approved: EXPECTED.approved, consumer: {contract: EXPECTED.consumer.contract}}}});
  await run1('expected-extra-key', () => {}, 'retained_expected_invalid', {args: {expected: {...EXPECTED, extra: 1}}});
  await run1('harness-version', () => {}, 'retained_contract_incompatible', {args: withExpected({consumer: {harnessVersion: 999}})});
  await run1('scope-tables', () => {}, 'retained_contract_incompatible', {args: withExpected({consumer: {tables: ['x']}})});
  await run1('approved-tree', () => {}, 'retained_pins_incompatible', {args: withExpected({approved: {tree: 'd'.repeat(40)}})});
  await run1('ancestor-symlink', art => { const real = path.dirname(art.retain) + '-real'; fs.renameSync(path.dirname(art.retain), real); fs.symlinkSync(real, path.dirname(art.retain)); }, 'retained_path_symlink');
  await run1('report-eligibility', art => { const r = JSON.parse(fs.readFileSync(art.report, 'utf8')); r.evidence.eligibility.groundingComplete = false; fs.writeFileSync(art.report, JSON.stringify(r)); }, 'retained_report_mismatch');
  await run1('wrong-anchor', () => {}, 'retained_evidence_mismatch', {accepted: 'a'.repeat(64)});
  await run1('schema-pin', () => {}, 'retained_schema_incompatible', {args: withExpected({consumer: {schemaObjectsSha256: 'b'.repeat(64)}})});
  await run1('operator-pin', () => {}, 'retained_pins_incompatible', {args: withExpected({approved: {operatorSha256: 'b'.repeat(64)}})});
  await run1('contract', art => { const f = path.join(art.retain, 'manifest.json'); const e = JSON.parse(fs.readFileSync(f, 'utf8')); e.format = 'canonical-person-v1-retained-replica/2'; unlock(f); fs.writeFileSync(f, JSON.stringify(e)); fs.chmodSync(f, 0o400); }, 'retained_contract_incompatible');
  await run1('report-tampered', art => { const r = JSON.parse(fs.readFileSync(art.report, 'utf8')); r.evidence.retention.fileSha256 = '0'.repeat(64); fs.writeFileSync(art.report, JSON.stringify(r)); }, 'retained_report_mismatch');
  await run1('symlink-dir', art => { const real = art.retain + '-real'; fs.renameSync(art.retain, real); fs.symlinkSync(real, art.retain); }, 'retained_path_symlink');
  // a self-consistent replacement of file + manifest (digests recomputed, accepted evidence digest copied) is not the accepted run: the report names the ORIGINAL manifest body
  await run1('self-consistent-replacement', art => {
    const f = path.join(art.retain, 'replica.sqlite'), m = path.join(art.retain, 'manifest.json');
    const bytes = Buffer.concat([fs.readFileSync(f), Buffer.from('z')]);
    const e = JSON.parse(fs.readFileSync(m, 'utf8'));
    e.body.file = {name: 'replica.sqlite', sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length};
    e.manifestBodySha256 = crypto.createHash('sha256').update(stableJson(e.body)).digest('hex');
    unlock(f); fs.writeFileSync(f, bytes); fs.chmodSync(f, 0o400);
    unlock(m); fs.writeFileSync(m, JSON.stringify(e)); fs.chmodSync(m, 0o400);
  }, 'retained_report_mismatch');
  assert.ok(cases.length >= 23);
  assert.ok(accept);
}

// an accepted V1 stays consumable when only the whole numbered chain identity or schema_contract.version moved (0084–0086)
{
  const art = await publish('unrelated-chain');
  const sameObjects = over => Retained.verifyRetained({dir: art.retain, acceptedEvidenceSha256: art.accepted, reportFile: art.report, ...withExpected(over)});
  assert.equal(sameObjects({consumer: {migrationsIdentity: 'd51e5119e0517f64778a1cecb170ee6c8c2a354062a607f699b4db02f56e172c'}}).evidenceSha256, art.accepted);
  assert.equal(sameObjects({consumer: {schemaVersion: EXPECTED.consumer.schemaVersion + 3}}).evidenceSha256, art.accepted);
}

// OFFLINE O3-STYLE WORKING COPY: admissions and a cross-holder change after the retained run; the retained original is never touched
{
  const art = await publish('delta');
  const originalDigest = crypto.createHash('sha256').update(fs.readFileSync(path.join(art.retain, 'replica.sqlite'))).digest('hex');
  const copy = art.copy;
  exec(copy, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:901',1,'tmdb:901','${AT}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:901',1,'${AT}');`);
  bypass(copy, ['person_record_external_id', 'person_key_claim'], `
    INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('${TA(600)}','${TA(600)}','imdb_nm','nm0000600',1,0,'tmdb','external_ids','${AT}');
    DELETE FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000600';
    INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('imdb_nm','nm0000600','${TA(600)}',1);
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`);
  const liveBinding = d1Standin(copy);
  const fresh = await V1.readFence(liveBinding, {now});
  const open = (workDir, over = {}) => Retained.openWorkingCopy({dir: art.retain, workDir, acceptedEvidenceSha256: art.accepted, reportFile: art.report, ...withExpected(), ...over});
  const fresh_ = tag => path.join(tmp(tag), 'wc');
  const working = await open(fresh_('wc'));
  assert.notEqual(working.file, path.join(art.retain, 'replica.sqlite'), 'a separate working copy');
  assert.equal(modeOf(working.workDir), 0o700);
  assert.equal(modeOf(working.file), 0o600);
  const delta = Retained.causalDelta(working.reflected, fresh);
  assert.deepEqual(delta.appeared.films, ['film:tmdb:901']);
  assert.ok(delta.increased.persons.includes(TA(600)) || delta.appeared.persons.includes(TA(600)));
  assert.deepEqual(delta.refusals, []);
  const refreshed = await Retained.refreshWorkingCopy({live: liveBinding, working, freshFence: fresh, now});
  assert.equal(refreshed.changed, true);
  for (const spec of V1.EXTRACT_TABLES) assert.deepEqual(await V1.extractTable(working.db, spec, () => {}), await V1.extractTable(liveBinding, spec, () => {}), 'the refreshed working copy equals the independent live projection of ' + spec.name);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(art.retain, 'replica.sqlite'))).digest('hex'), originalDigest, 'the retained original is preserved');
  assert.equal(modeOf(path.join(art.retain, 'replica.sqlite')), 0o400);
  Retained.verifyRetained({dir: art.retain, acceptedEvidenceSha256: art.accepted, reportFile: art.report, ...withExpected()});
  // REFLECTED-fence tracking: the copy now reflects `fresh`; a later regression back to the ORIGINAL retained revisions (unchanged row counts) must refuse, and the immutable manifest fence is untouched
  assert.deepEqual(working.reflected.revisions, fresh.revisions);
  assert.notDeepEqual(working.body.fence.revisions, working.reflected.revisions);
  const back = structuredClone(fresh); back.revisions.person[TA(600)] = (working.body.fence.revisions.person[TA(600)] ?? 0);
  assert.ok(Retained.causalDelta(working.reflected, back).refusals.some(r => r.reason === 'revision_regressed'), 'regression below the reflected fence refuses even though it is not below the retained one');
  // a valid advancing second refresh
  exec(copy, `UPDATE canonical_revision SET revision=revision+1,updated_at='${AT}' WHERE kind='film' AND id='film:tmdb:901';`);
  const fresh2 = await V1.readFence(liveBinding, {now});
  const advanced = await Retained.refreshWorkingCopy({live: liveBinding, working, freshFence: fresh2, now});
  assert.deepEqual(working.reflected.revisions, fresh2.revisions);
  assert.ok(advanced.delta.increased.films.includes('film:tmdb:901'));
  // a newly appeared then missing row refuses on the next refresh and the failed copy is discarded and cannot be reused
  const missing = structuredClone(fresh2); delete missing.revisions.film['film:tmdb:901'];
  await assert.rejects(Retained.refreshWorkingCopy({live: liveBinding, working, freshFence: missing, now}), error => error.reason === 'revision_vanished');
  assert.equal(working.invalid, true);
  assert.equal(fs.existsSync(working.workDir), false, 'a failed refresh removes its copy');
  await assert.rejects(Retained.refreshWorkingCopy({live: liveBinding, working, freshFence: fresh2, now}), error => error.reason === 'working_copy_invalid');
  // schema_contract.version is recorded, not an invalidation pin; real authority markers still refuse
  const second = await open(fresh_('wc2'));
  const schemaBumped = structuredClone(second.reflected);
  schemaBumped.markers.schemaContract = schemaBumped.markers.schemaContract.map(row => ({...row, version: Number(row.version) + 3}));
  schemaBumped.markersDigest = V1.markersDigestOf(schemaBumped.markers);
  assert.notEqual(schemaBumped.markersDigest, second.reflected.markersDigest);
  assert.equal(Retained.causalDelta(second.reflected, schemaBumped).markersMoved, false);
  await Retained.refreshWorkingCopy({live: liveBinding, working: second, freshFence: schemaBumped, now});
  assert.equal(second.invalid, false);
  for (const [name, mutate] of [
    ['personAuthority', m => { m.personAuthority = m.personAuthority.map(row => ({...row, generation: Number(row.generation) + 1})); }],
    ['filmPerson', m => { m.filmPerson = m.filmPerson.map(row => ({...row, generation: Number(row.generation) + 1})); }],
    ['filmBaseline', m => { m.filmBaseline = m.filmBaseline.map(row => ({...row, state: row.state + '-moved'})); }],
    ['owner', m => { m.owner = m.owner.map(row => ({...row, generation: Number(row.generation) + 1})); }],
  ]) {
    const moved = structuredClone(schemaBumped);
    mutate(moved.markers);
    const delta = Retained.causalDelta(second.reflected, moved);
    assert.equal(delta.markersMoved, true, name);
    assert.deepEqual(delta.movedMarkers, [name], name);
  }
  const personMoved = structuredClone(schemaBumped);
  personMoved.markers.personAuthority = personMoved.markers.personAuthority.map(row => ({...row, generation: Number(row.generation) + 1}));
  await assert.rejects(Retained.refreshWorkingCopy({live: liveBinding, working: second, freshFence: personMoved, now}), error => error.reason === 'retained_authority_moved' && error.details.markers.includes('personAuthority'));
  assert.equal(second.invalid, true);
  const digestOnly = await open(fresh_('wc-digest'));
  const digestFence = structuredClone(fresh); digestFence.markersDigest = 'e'.repeat(64);
  await Retained.refreshWorkingCopy({live: liveBinding, working: digestOnly, freshFence: digestFence, now});
  assert.equal(digestOnly.invalid, false, 'a whole-digest change with unchanged pin rows does not refuse');
  Retained.discardWorkingCopy(digestOnly);
  const schemaCopy = copy.replace(/\.sqlite$/, '-schema.sqlite');
  fs.copyFileSync(copy, schemaCopy);
  exec(schemaCopy, `UPDATE schema_contract SET version=version+3 WHERE id=1;`);
  const schemaBinding = d1Standin(schemaCopy);
  const schemaFence = await V1.readFence(schemaBinding, {now});
  assert.notEqual(schemaFence.markersDigest, fresh.markersDigest, 'the whole markers digest moved with schema_contract');
  assert.deepEqual(V1.movedAuthorityMarkers(fresh, schemaFence), []);
  const schemaWc = await open(fresh_('wc-schema'));
  await Retained.refreshWorkingCopy({live: schemaBinding, working: schemaWc, freshFence: schemaFence, now});
  assert.equal(schemaWc.invalid, false);
  Retained.discardWorkingCopy(schemaWc);
  const otherCopy = copy.replace(/\.sqlite$/, '-other.sqlite');
  fs.copyFileSync(copy, otherCopy);
  bypass(otherCopy, ['film_person_authority'], `UPDATE film_person_authority SET generation=generation+7 WHERE id=1;`);
  exec(otherCopy, `UPDATE owner_review_authority SET generation=generation+7 WHERE id=1;`);
  const otherBinding = d1Standin(otherCopy);
  const otherFence = await V1.readFence(otherBinding, {now});
  assert.deepEqual(V1.movedAuthorityMarkers(fresh, otherFence), ['filmPerson', 'owner']);
  const otherWc = await open(fresh_('wc-other'));
  await assert.rejects(Retained.refreshWorkingCopy({live: otherBinding, working: otherWc, freshFence: otherFence, now}), error => error.reason === 'retained_authority_moved' && error.details.markers.join() === 'filmPerson,owner');
  assert.equal(otherWc.invalid, true);
  // working directory safety: existing, in repository, overlapping, symlinked parent, missing parent, alias of the retained directory
  const keep = await open(fresh_('wc3'));
  await assert.rejects(open(path.dirname(keep.file)), error => error.reason === 'working_copy_dir_exists');
  await assert.rejects(open(path.join(os.tmpdir())), error => error.reason === 'working_copy_dir_exists');
  await assert.rejects(open(path.join(path.resolve('scratch-wc'))), error => error.reason === 'working_copy_in_repository');
  await assert.rejects(open(path.join(art.retain, 'wc')), error => error.reason === 'working_copy_dir_overlap');
  await assert.rejects(open(path.join(tmp('nope'), 'missing', 'wc')), error => error.reason === 'working_copy_parent_missing');
  const aliasParent = tmp('alias'), aliasLink = aliasParent + '-link'; fs.symlinkSync(aliasParent, aliasLink);
  await assert.rejects(open(path.join(aliasLink, 'wc')), error => error.reason === 'working_copy_path_symlink');
  // a copy failure leaves nothing this invocation created
  const failDir = fresh_('wc4');
  await assert.rejects(open(failDir, {onCopied: () => { throw new Error('injected'); }}), error => error.message === 'injected');
  assert.equal(fs.existsSync(failDir), false);
  assert.equal(fs.existsSync(art.retain), true);
}
// TERMINAL BINDING: the finalized SQLite must be the manifest's state (schema, counts, revision maps AND the singleton authority markers), and the manifest/report must agree on the fence and grounded records
{
  const art = await publish('binding');
  const verified = Retained.verifyRetained({dir: art.retain, acceptedEvidenceSha256: art.accepted, reportFile: art.report, ...withExpected()});
  const makeCopy = tag => { const target = path.join(tmp(tag), 'c.sqlite'); fs.copyFileSync(path.join(art.retain, 'replica.sqlite'), target); fs.chmodSync(target, 0o600); return target; };
  const refusesWith = async (target, what, tag) => assert.rejects(Retained.checkReplicaAgainstManifest(d1Standin(target), verified.body), error => error.reason === 'retained_terminal_mismatch' && error.details.what === what, tag);
  await Retained.checkReplicaAgainstManifest(d1Standin(makeCopy('b-ok')), verified.body);
  const gen = makeCopy('b-gen');
  bypass(gen, ['canonical_person_authority'], `UPDATE canonical_person_authority SET generation=generation+7;`);
  await refusesWith(gen, 'markers', 'same-count authority generation change');
  const own = makeCopy('b-owner');
  bypass(own, ['owner_review_authority'], `UPDATE owner_review_authority SET generation=generation+7;`);
  await refusesWith(own, 'markers', 'owner-review marker change');
  const rev = makeCopy('b-rev');
  exec(rev, `UPDATE canonical_revision SET revision=revision+5 WHERE kind='person' AND id=(SELECT id FROM canonical_revision WHERE kind='person' LIMIT 1);`);
  await refusesWith(rev, 'revisions', 'revision mismatch with unchanged counts');
  const cnt = makeCopy('b-count');
  bypass(cnt, ['person_key_claim'], `DELETE FROM person_key_claim WHERE rowid=(SELECT rowid FROM person_key_claim LIMIT 1);`);
  await refusesWith(cnt, 'count', 'count mismatch');
  const sch = makeCopy('b-schema');
  exec(sch, `CREATE INDEX air763_extra ON person_key_claim(person_id,scheme);`);
  await refusesWith(sch, 'schema', 'schema mismatch');
  // report/manifest disagreement that survives the outer digest: a freshly re-sealed report (new accepted digest, envelope updated) whose evidence names another terminal fence or grounded-record digest
  const reseal = async (tag, mutate) => {
    const a = await publish('rs-' + tag);
    const r = JSON.parse(fs.readFileSync(a.report, 'utf8')); mutate(r.evidence);
    r.evidenceSha256 = V1.evidenceSha256(r.evidence); fs.writeFileSync(a.report, JSON.stringify(r));
    const m = path.join(a.retain, 'manifest.json'), e = JSON.parse(fs.readFileSync(m, 'utf8')); e.evidenceSha256 = r.evidenceSha256;
    fs.chmodSync(m, 0o600); fs.writeFileSync(m, JSON.stringify(e)); fs.chmodSync(m, 0o400);
    return () => Retained.verifyRetained({dir: a.retain, acceptedEvidenceSha256: r.evidenceSha256, reportFile: a.report, ...withExpected()});
  };
  assert.throws(await reseal('fence', ev => { ev.fences.afterGrounding.personDigest = 'e'.repeat(64); }), error => error.reason === 'retained_report_mismatch' && error.details.field === 'terminal_fence');
  assert.throws(await reseal('grounded', ev => { ev.grounding.records.sha256 = 'e'.repeat(64); }), error => error.reason === 'retained_report_mismatch' && error.details.field === 'grounded_records');
}

// the other private outputs are bounded by real path too: a symlink alias of the repository or of the state directory as the report parent or work directory is refused before anything is written
{
  const base = tmp('alias2'), repoAlias = path.join(base, 'repo-link'), stateAlias = path.join(base, 'state-link');
  fs.symlinkSync(path.resolve('.'), repoAlias); fs.symlinkSync(stateDir, stateAlias);
  const retain = path.join(base, 'artifact');
  const attempt = extra => V1.execute('verify', {binding: d1Standin(copyWorld('ret-alias2')), params: verifyArgs({retentionDir: retain, reportFile: path.join(base, 'r.json'), ...extra}), now, gitProbe});
  const before = fs.readdirSync(path.resolve('.')).sort().join();
  await assert.rejects(attempt({reportFile: path.join(repoAlias, 'air763-private-report.json')}), error => error.reason === 'retention_dir_invalid' && error.details.step === 'report_in_repository');
  await assert.rejects(attempt({workDir: path.join(repoAlias, 'air763-work')}), error => error.reason === 'retention_dir_invalid' && error.details.step === 'work_in_repository');
  await assert.rejects(attempt({workDir: path.join(stateAlias, 'work')}), error => error.reason === 'retention_dir_invalid' && error.details.step === 'work_state_overlap');
  await assert.rejects(attempt({reportFile: path.join(stateAlias, 'r.json')}), error => error.reason === 'retention_dir_invalid' && error.details.step === 'report_state_overlap');
  await assert.rejects(attempt({workDir: path.join(base, 'w'), reportFile: path.join(base, 'w', 'r.json')}), error => error.reason === 'retention_dir_invalid' && error.details.step === 'work_report_overlap');
  assert.equal(fs.readdirSync(path.resolve('.')).sort().join(), before, 'nothing created in the repository');
  assert.equal(fs.existsSync(retain), false);
  assert.equal(fs.existsSync(path.join(base, 'w')), false);
}
console.log('canonical-person-v1-retention: ok');
