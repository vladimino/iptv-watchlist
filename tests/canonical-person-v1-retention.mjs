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

// PASS: the artifact is exactly {replica, manifest}, immutable, sealed, anchored to the persisted report; the report never carries the path or rows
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
  const verified = Retained.verifyRetained({dir: good.retain, acceptedEvidenceSha256: good.accepted, reportFile: good.report});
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
  assert.throws(() => Retained.verifyRetained({dir: retain, acceptedEvidenceSha256: result.evidenceSha256, reportFile: report}), error => error.reason === 'retained_incomplete');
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
    assert.throws(() => Retained.verifyRetained({dir: art.retain, acceptedEvidenceSha256: accepted ?? art.accepted, reportFile: art.report, ...(args ?? {})}), error => error.name === 'RetainedRefusal' && error.reason === reason, tag);
    cases.push(tag);
  };
  await run1('file-bytes', art => { const f = path.join(art.retain, 'replica.sqlite'); unlock(f); fs.appendFileSync(f, 'x'); fs.chmodSync(f, 0o400); }, 'retained_file_digest_mismatch');
  await run1('file-same-size', art => { const f = path.join(art.retain, 'replica.sqlite'); const b = fs.readFileSync(f); b[b.length - 1] ^= 1; unlock(f); fs.writeFileSync(f, b); fs.chmodSync(f, 0o400); }, 'retained_file_digest_mismatch');
  await run1('manifest-body', art => { const f = path.join(art.retain, 'manifest.json'); const e = JSON.parse(fs.readFileSync(f, 'utf8')); e.body.pins.tree = 'c'.repeat(40); unlock(f); fs.writeFileSync(f, JSON.stringify(e)); fs.chmodSync(f, 0o400); }, 'retained_manifest_digest_mismatch');
  await run1('manifest-missing', art => fs.rmSync(path.join(art.retain, 'manifest.json')), 'retained_incomplete');
  await run1('replica-missing', art => fs.rmSync(path.join(art.retain, 'replica.sqlite')), 'retained_unexpected_member');
  await run1('sidecar', art => fs.writeFileSync(path.join(art.retain, 'replica.sqlite-wal'), ''), 'retained_unexpected_member');
  await run1('mutable', art => fs.chmodSync(path.join(art.retain, 'replica.sqlite'), 0o600), 'retained_not_immutable');
  await run1('wrong-anchor', () => {}, 'retained_evidence_mismatch', {accepted: 'a'.repeat(64)});
  await run1('schema-pin', () => {}, 'retained_schema_incompatible', {args: {expected: {schemaObjectsSha256: 'b'.repeat(64)}}});
  await run1('operator-pin', () => {}, 'retained_pins_incompatible', {args: {expected: {operatorSha256: 'b'.repeat(64)}}});
  await run1('contract', art => { const f = path.join(art.retain, 'manifest.json'); const e = JSON.parse(fs.readFileSync(f, 'utf8')); e.format = 'canonical-person-v1-retained-replica/2'; unlock(f); fs.writeFileSync(f, JSON.stringify(e)); fs.chmodSync(f, 0o400); }, 'retained_contract_incompatible');
  await run1('report-tampered', art => { const r = JSON.parse(fs.readFileSync(art.report, 'utf8')); r.evidence.retention.fileSha256 = '0'.repeat(64); fs.writeFileSync(art.report, JSON.stringify(r)); }, 'retained_report_mismatch');
  await run1('symlink-dir', art => { const real = art.retain + '-real'; fs.renameSync(art.retain, real); fs.symlinkSync(real, art.retain); }, 'retained_not_a_directory');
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
  assert.ok(cases.length >= 14);
  assert.ok(accept);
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
  const working = await Retained.openWorkingCopy({dir: art.retain, workDir: path.join(tmp('wc'), 'wc'), acceptedEvidenceSha256: art.accepted, reportFile: art.report});
  assert.notEqual(working.file, path.join(art.retain, 'replica.sqlite'), 'a separate working copy');
  const delta = Retained.causalDelta(working.body.fence, fresh);
  assert.deepEqual(delta.appeared.films, ['film:tmdb:901']);
  assert.ok(delta.increased.persons.includes(TA(600)) || delta.appeared.persons.includes(TA(600)));
  assert.deepEqual(delta.refusals, []);
  const refreshed = await Retained.refreshWorkingCopy({live: liveBinding, working, freshFence: fresh, now});
  assert.equal(refreshed.changed, true);
  for (const spec of V1.EXTRACT_TABLES) assert.deepEqual(await V1.extractTable(working.db, spec, () => {}), await V1.extractTable(liveBinding, spec, () => {}), 'the refreshed working copy equals the independent live projection of ' + spec.name);
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(art.retain, 'replica.sqlite'))).digest('hex'), originalDigest, 'the retained original is preserved');
  assert.equal(modeOf(path.join(art.retain, 'replica.sqlite')), 0o400);
  // the original still verifies after the working copy was refreshed
  Retained.verifyRetained({dir: art.retain, acceptedEvidenceSha256: art.accepted, reportFile: art.report});
  // refusals: a previously present revision row that vanished or regressed, and an authority marker movement
  const vanished = structuredClone(fresh); delete vanished.revisions.person[Object.keys(vanished.revisions.person)[0]];
  assert.equal(Retained.causalDelta(working.body.fence, vanished).refusals[0].reason, 'revision_vanished');
  const regressed = structuredClone(fresh); const id = Object.keys(regressed.revisions.person)[0]; regressed.revisions.person[id] = -1;
  assert.equal(Retained.causalDelta(working.body.fence, regressed).refusals[0].reason, 'revision_regressed');
  const second = await Retained.openWorkingCopy({dir: art.retain, workDir: path.join(tmp('wc2'), 'wc'), acceptedEvidenceSha256: art.accepted, reportFile: art.report});
  await assert.rejects(Retained.refreshWorkingCopy({live: liveBinding, working: second, freshFence: regressed, now}), error => error.reason === 'revision_regressed');
  const moved = structuredClone(fresh); moved.markersDigest = 'd'.repeat(64);
  await assert.rejects(Retained.refreshWorkingCopy({live: liveBinding, working: second, freshFence: moved, now}), error => error.reason === 'retained_authority_moved');
  // a working directory that is not empty is refused
  await assert.rejects(Retained.openWorkingCopy({dir: art.retain, workDir: path.dirname(second.file), acceptedEvidenceSha256: art.accepted, reportFile: art.report}), error => error.reason === 'working_copy_dir_not_empty');
}
console.log('canonical-person-v1-retention: ok');
