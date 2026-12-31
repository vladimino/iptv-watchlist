// AIR-764 (ADR 0236 decision 11 steps 6-7, ADR 0242, ADR 0253): the dormant O3 operator. Offline only: a scratch world reconciled by the real O2 operator, a PASS-only
// retained artifact published by the real V1 runner, then O3 preflight (verify, working copy, causal delta, revalidation, grounding), the one-batch CAS cutover, races,
// STOP semantics and the rollback. Nothing here calls Cloudflare or production; no real data in fixtures.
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
import * as Retained from '../scripts/canonical-person-v1-retained.mjs';
import * as O3 from '../scripts/canonical-person-o3-production.mjs';
import {resolvePersonByKey} from '../src/canonical-person-reader.js';
import * as Store from '../src/canonical-person-store.js';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';
import {readPersons} from '../src/canonical-read-model.js';
import {stableJson} from '../src/canonical-person-key.js';

const AT = '2026-12-13T10:00:00.000Z';
const now = () => AT;
const sha = O3.operatorSha256();
assert.match(sha, /^[0-9a-f]{64}$/);
assert.notEqual(sha, V1.operatorSha256());
const proof = O3.proofSha256();
assert.match(proof, /^[0-9a-f]{64}$/);
assert.notEqual(proof, sha);
const exec = (file, statements) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + statements, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const reason = async (promise, expected) => { try { await promise; } catch (error) { assert.equal(error.reason, expected, String(error.reason) + ' ' + String(error.stack).slice(0, 500)); return error; } assert.fail('expected ' + expected); };
const LA = s => 'person:actor/' + s, LD = s => 'person:director/' + s, TA = n => 'person:tmdb_actor/' + n, TD = n => 'person:tmdb_director/' + n;
const ALL = [LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190), LA('b-actor'), TA(700), TA(600), TA(601), 'person:role/alone'];
const NAMES = {[LA('clint-eastwood')]: 'Clint Eastwood', [LD('clint-eastwood')]: 'Clint Eastwood', [TA(190)]: 'Clint Eastwood', [TD(190)]: 'Clint Eastwood', [TA(600)]: 'Same Name', [TA(601)]: 'Same Name'};

// ---- the reconciled world (the same legacy shape the V1 retention test uses), O2 seed + run with saved state ----
const file = migrated();
exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
  INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,'tmdb:2','${AT}');
  INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ALL.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
  INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'${AT}' FROM person;
  INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
    ('${LA('clint-eastwood')}','wikidata','Q43203',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(190)}','wikidata','Q43203',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
    ('${LA('b-actor')}','imdb','nm0000999',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(700)}','imdb','nm0000999',1,0,'{"source":"tmdb","obtained":"external_ids"}');
  INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ${ALL.map(id => `('${id}','name','${NAMES[id] ?? id.split('/')[1]}','{"source":"legacy"}')`).join(',')};
  INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
    ('film:tmdb:1','${LA('clint-eastwood')}','actor',0),('film:tmdb:1','${TA(190)}','actor',1),('film:tmdb:1','${LD('clint-eastwood')}','director',0),('film:tmdb:1','${TD(190)}','director',1),
    ('film:tmdb:1','${TA(600)}','actor',2),('film:tmdb:1','${TA(601)}','actor',3),('film:tmdb:2','${TA(700)}','actor',0),('film:tmdb:2','${LA('b-actor')}','actor',1);
`);
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air764-o2-'));
{
  const db = d1Standin(file), o2sha = O2.operatorSha256();
  await O2.execute('seed', {binding: db, params: {operatorSha256: o2sha, at: AT, batchSize: 4}, now});
  await O2.execute('preflight', {binding: db, now, params: {stateDir}});
  const ran = await O2.execute('run', {binding: db, params: {operatorSha256: o2sha, at: AT, stateDir}, now});
  assert.equal(ran.validation.ok, true);
}
const o2 = V1.loadO2State(stateDir);

// ---- one retained PASS artifact from the real V1 runner; each scenario works on its own copy of the live world ----
const TREE = 'a'.repeat(40);
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), 'air764-' + tag + '-'));
const base = tmp('art'), report = path.join(base, 'report.json'), retain = path.join(base, 'artifact');
const v1 = await V1.runCanonicalPersonV1Parity({argv: ['node', 'v1', '--target', 'iptv', '--verify', '--operator-sha256', V1.operatorSha256(), '--tree', TREE, '--state-dir', stateDir, '--work-dir', path.join(tmp('w'), 'replica'), '--witnesses-per-class', '3', '--report-file', report, '--retain-pass-replica', retain], deps: {binding: d1Standin(file), now, gitProbe: () => ({tree: TREE, commit: 'b'.repeat(40), clean: true}), sleep: async () => {}}});
assert.equal(v1.exit, 0, JSON.stringify(v1.result).slice(0, 300));
assert.equal(v1.result.passed, true);
const accepted = v1.result.evidenceSha256;
const artifactDigest = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(retain, 'replica.sqlite'))).digest('hex');
const originalDigest = artifactDigest();
const expected = {approved: {operatorSha256: V1.operatorSha256(), tree: TREE}, consumer: await Retained.currentCompatibility()};
const retained = (over = {}) => ({dir: retain, acceptedEvidenceSha256: accepted, reportFile: report, expected, ...over});
let copies = 0;
const world = () => { const copy = file.replace(/\.sqlite$/, '-o3-' + (copies++) + '.sqlite'); fs.copyFileSync(file, copy); return copy; };
const READY = O3.CONSUMERS.map(item => ({...item, ready: true}));
const BUDGET = 100000;
const measured = {};
const plan = (copy, extra = {}) => O3.preflight({live: d1Standin(copy), retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), statementBudget: BUDGET, consumers: READY, now, sleep: async () => {}, pins: {proofSha256: proof}, ...extra});
const revision = (copy, kind, id) => Number(sql(copy, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0) r`)[0].r);
const authority = copy => sql(copy, 'SELECT mode,generation FROM canonical_person_authority')[0];
const claims = copy => JSON.stringify(sql(copy, 'SELECT scheme,value,person_id,revision FROM person_key_claim ORDER BY scheme,value'));
const writeEvidence = (copy, personId, recordId, value) => Store.writeRecordEvidence({DB: d1Standin(copy)}, {at: AT, personId, expectedRevision: revision(copy, 'person', personId), records: [{recordId, source: 'tmdb', externalIds: (Array.isArray(value) ? value : [value]).map(item => ({scheme: 'imdb_nm', value: item, trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}))}]});
const holderOf = (copy, recordId) => sql(copy, `SELECT person_id FROM person_record WHERE record_id='${recordId}'`)[0].person_id;
const bypass = (copy, tables, body) => { const triggers = sql(copy, `SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN (${tables.map(name => `'${name}'`).join(',')})`); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + '\n' + body + '\n' + triggers.map(row => row.sql + ';').join('\n')); };

// ---- consumer readiness is pinned against the code ----
{
  const readiness = O3.consumerReadiness();
  assert.equal(readiness.ready, true);
  assert.deepEqual(readiness.blockers.map(item => item.id), []);
  const srcFiles = fs.readdirSync('src').filter(name => name.endsWith('.js'));
  const text = name => fs.readFileSync(path.join('src', name), 'utf8');
  const importers = target => srcFiles.filter(name => name !== target && new RegExp("from\\s+['\"]\\./" + target.replace(/[.]/g, '\\.') + "['\"]").test(text(name)));
  assert.deepEqual(importers('canonical-person-reader.js').sort(), ['admin-live-reader.js', 'canonical-catalog-reader.js', 'canonical-person-owner-overlay.js', 'canonical-person-owner-preview.js', 'notification-reconciler.js', 'person-detail-route.js', 'person-enrichment-lane.js', 'person-filmography-reader.js', 'person-page-route.js', 'person-search-reader.js'], 'the catalog reader imports S7 for the identity route; the Person Enrichment lane and the AIR-982 S4 Admin Person reader and detail route (read-only, ADR 0270) are the other importers, with the AIR-982 S6a owner command (preview and overlay disposition, read-only SELECTs over the S7 reader) and the read-only public Person page of ADR 0271: person-page-route.js (detail and document status) and person-filmography-reader.js (year-ordered filmography); and the Notification Center step of ADR 0291 stage 2 (AIR-1135), which takes only the read-only authority gate before it reads credits');
  assert.match(text('canonical-catalog-reader.js'), /proof\.mode!=='canonical'/);
  assert.match(text('canonical-catalog-reader.js'), /readCanonicalPerson/);
  assert.doesNotMatch(text('catalog-d1.js'), /canonical-person-reader/);
  // the shadow-only writers (no legacy projection) are reachable in the Worker only through the O4 lane
  const writerNames = /\b(writeRecordEvidence|mergePersons|splitPerson|rejectKeyRow|reverseKeyRowRejection)\b/;
  const direct = srcFiles.filter(name => !['canonical-person-store.js', 'canonical-person-evidence-writer.js', 'canonical-person-membership.js'].includes(name) && /^import[^;]*from\s+['"]\.\/canonical-person-(store|evidence-writer|membership)\.js['"]/m.test(text(name)) && [...text(name).matchAll(/^import\s*\{([^}]*)\}\s*from\s+['"]\.\/canonical-person-(?:store|evidence-writer|membership)\.js['"]/gm)].some(match => writerNames.test(match[1])));
  // ADR 0276 (AIR-1013) is the second direct caller: the name link's rollback contract is that it changes membership only (no legacy row), so a return to legacy authority shows the two source Persons as before the link.
  // AIR-1310 (ADR 0296 amendment 4) is the third, under the same contract: canonical mode only, membership only, no legacy row, undone by the ordinary undo.
  assert.deepEqual(direct, ['canonical-person-name-link.js', 'canonical-person-owner-commands.js', 'person-duplicate-sweep.js']);
  // AIR-1311: the default-off backlog run is the linker's second runtime caller, with the same guards, ledger and undo.
  // The C1 credits step is the name link's runtime caller (the linker itself writes only in canonical mode), so the walk stops there as it does at the Person lane.
  const reached = new Set(), queue = [...direct];
  while (queue.length) { const name = queue.shift(); if (reached.has(name)) continue; reached.add(name); if (name === 'person-enrichment-lane.js' || name === 'catalog-enrichment-producer.js') continue; queue.push(...importers(name)); }
  assert.deepEqual([...reached].sort(), ['canonical-person-name-link.js', 'canonical-person-owner-commands.js', 'canonical-person-owner-editor.js', 'canonical-person-owner-preview.js', 'catalog-enrichment-producer.js', 'person-duplicate-sweep.js', 'person-enrichment-lane.js', 'person-name-link-backlog.js'], 'a shadow-only writer (the S6a owner preview only reads and, on a confirmed command, calls the editor) reachable outside the O4 lane needs its projection/rollback contract first');
}

// ---- the count+sum CAS rests on the revision-writer invariant: no runtime or production writer deletes, lowers or replaces a canonical_revision row ----
{
  const LOCAL_ONLY = ['canonical-person-v1-parity.mjs', 'canonical-person-v1-scale-measure.mjs', 'epg-producer-m2b-synthetic.mjs']; // replica/synthetic files, never production
  const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
  const files = [...walk('src').filter(name => name.endsWith('.js')), ...walk('migrations').filter(name => name.endsWith('.sql')), ...walk('scripts').filter(name => /\.m?js$/.test(name) && !LOCAL_ONLY.includes(path.basename(name)))];
  const writes = [];
  for (const name of files) for (const match of fs.readFileSync(name, 'utf8').matchAll(/(delete\s+from|update|replace\s+into|insert(?:\s+or\s+\w+)?\s+into)\s+canonical_revision\b[^\n]*/gi)) writes.push({name, verb: match[1].toLowerCase().replace(/\s+/g, ' '), text: match[0]});
  assert.ok(writes.length >= 3, 'the writer inventory is found');
  for (const write of writes) {
    assert.equal(write.verb, 'insert into', write.name + ': only the increment insert writes canonical_revision');
    assert.match(write.text, /ON CONFLICT\(kind,id\) DO UPDATE SET revision=revision\+1/, write.name);
  }
}

// ---- status, and a quiet world: an empty closure, the whole copy revalidated (O2 checks and the S8 legacy/shadow checks), nothing grounded ----
{
  const copy = world();
  const status = await O3.execute('status', {binding: d1Standin(copy)});
  assert.deepEqual([status.writes, status.authority.mode, status.authority.generation, status.operatorSha256, status.proofSha256], [false, 'legacy', 0, sha, proof]);
  const before = fs.readFileSync(copy);
  const out = await plan(copy, {consumers: undefined});
  assert.ok(before.equals(fs.readFileSync(copy)), 'preflight writes nothing to the live database');
  assert.deepEqual([out.writes, out.production.writes, out.plan.delta.touchedPersons, out.plan.delta.holders.length, out.plan.grounding.calls], [false, 0, 0, 0, 0]);
  assert.equal(out.plan.validation.ok, true);
  assert.equal(out.plan.parity.passed, true);
  assert.equal(out.plan.consumers.ready, true);
  assert.equal(out.plan.proofSha256, proof);
  assert.equal(out.plan.tree, undefined);
  assert.equal(out.plan.contract, 'canonical-person-o3-plan/2');
  assert.ok(out.plan.budget.spent > 0 && out.plan.budget.spent <= BUDGET);
  measured.quiet = out.plan.budget.spent;
  assert.equal(out.planSha256, crypto.createHash('sha256').update(stableJson(out.plan)).digest('hex'));
  assert.equal(artifactDigest(), originalDigest, 'the retained original is never modified');
  await reason(O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: O3.CONSUMERS.map(item => item.id === 'person_reader' ? {...item, ready: false} : item)}), 'o3_consumers_not_ready');
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0});
}

// ---- an unrelated schema_contract.version bump does not refuse preflight; a Person authority row change (updated_at; mode stays legacy) still does ----
{
  const versioned = world();
  exec(versioned, 'UPDATE schema_contract SET version=version+3 WHERE id=1;');
  const planned = await plan(versioned);
  assert.equal(planned.writes, false);
  assert.equal(planned.plan.validation.ok, true);
  const moved = world();
  exec(moved, "UPDATE canonical_person_authority SET updated_at='2026-12-20T09:52:00.000Z' WHERE id=1;");
  await reason(plan(moved), 'retained_authority_moved');
}

// ---- P1.1: the O2 state is bound to the retained manifest before any refresh: a substituted baseline or emptied facts refuse with only the authority read sent ----
{
  const copy = world();
  const variant = mutate => { const dir = tmp('o2v'); for (const name of ['baseline.json', 'facts.json']) fs.copyFileSync(path.join(stateDir, name), path.join(dir, name)); mutate(dir); return V1.loadO2State(dir); };
  const substituted = variant(dir => { const body = JSON.parse(fs.readFileSync(path.join(dir, 'baseline.json'), 'utf8')); fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify(body, null, 1)); });
  const emptied = variant(dir => fs.writeFileSync(path.join(dir, 'facts.json'), JSON.stringify({records: [], externalIds: [], aliases: [], credits: []})));
  const watermark = {...o2, baselineWatermark: {moved: true}};
  for (const [tag, state, field] of [['baseline', substituted, 'baselineFileSha256'], ['facts', emptied, 'factsFileSha256'], ['watermark', watermark, 'baselineWatermark']]) {
    const live = V1.counted(d1Standin(copy));
    const stopped = await reason(O3.preflight({live: live.binding, retained: retained(), o2: state, workDir: path.join(tmp('wc'), 'wc'), statementBudget: BUDGET, now}), 'o3_o2_state_mismatch');
    assert.equal(stopped.details.field, field, tag);
    assert.equal(live.counts.statements, 1, tag + ': nothing but the authority read reached production (no fence, no refresh)');
  }
  // through execute: no plan file is published
  const planFile = path.join(tmp('pf'), 'plan.json'), emptyState = tmp('o2e');
  for (const name of ['baseline.json', 'facts.json']) fs.copyFileSync(path.join(stateDir, name), path.join(emptyState, name));
  fs.writeFileSync(path.join(emptyState, 'facts.json'), JSON.stringify({records: [], externalIds: [], aliases: [], credits: []}));
  const params = {operatorSha256: sha, proofSha256: proof, retainedDir: retain, acceptedEvidenceSha256: accepted, reportFile: report, approvedOperatorSha256: V1.operatorSha256(), approvedTree: TREE, stateDir: emptyState, workDir: path.join(tmp('wc'), 'wc'), planFile, statementBudget: BUDGET};
  await reason(O3.execute('preflight', {binding: d1Standin(copy), params, now}), 'o3_o2_state_mismatch');
  assert.equal(fs.existsSync(planFile), false);
  // the executable is pinned: the operator digest and the SQL/proof-input digest. The whole tree is not a pin.
  await reason(O3.execute('preflight', {binding: d1Standin(copy), params: {...params, stateDir, proofSha256: '0'.repeat(64)}, now}), 'proof_sha256_mismatch');
  await reason(O3.execute('preflight', {binding: d1Standin(copy), params: {...params, stateDir, operatorSha256: '0'.repeat(64)}, now}), 'operator_sha256_mismatch');
  const unrelatedChain = {approved: expected.approved, consumer: {...expected.consumer, migrationsIdentity: 'd51e5119e0517f64778a1cecb170ee6c8c2a354062a607f699b4db02f56e172c', schemaVersion: 83}};
  assert.equal(Retained.verifyRetained({...retained({expected: unrelatedChain})}).evidenceSha256, accepted, 'an unrelated numbered-chain identity does not invalidate an accepted V1');
  const good = await O3.execute('preflight', {binding: d1Standin(copy), params: {...params, stateDir}, now, consumers: READY});
  assert.equal(JSON.parse(fs.readFileSync(planFile, 'utf8')).planSha256, good.planSha256);
  assert.equal((fs.statSync(planFile).mode & 0o777), 0o600);
  assert.equal(good.plan.proofSha256, proof);
  // a plan runs only against the proof inputs that produced it
  const drifted = structuredClone(good.plan); drifted.proofSha256 = 'd'.repeat(64);
  const driftedSha = crypto.createHash('sha256').update(stableJson(drifted)).digest('hex');
  fs.writeFileSync(planFile, JSON.stringify({plan: drifted, planSha256: driftedSha}));
  await reason(O3.execute('cutover', {binding: d1Standin(copy), params: {operatorSha256: sha, proofSha256: proof, at: AT, planFile, planSha256: driftedSha}, consumers: READY}), 'o3_plan_proof_mismatch');
  fs.writeFileSync(planFile, JSON.stringify({plan: good.plan, planSha256: good.planSha256}));
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0});
}

// ---- proof inputs: an unrelated file is outside the digest; a proof-input byte change is not ----
{
  const files = O3.proofInputFiles();
  assert.ok(files.includes('scripts/canonical-person-o3-production.mjs'));
  assert.ok(files.includes('scripts/canonical-person-v1-parity.mjs'));
  assert.ok(files.includes('src/canonical-person-reader.js'));
  assert.equal(V1.personRelevantSql(fs.readFileSync('migrations/0058_canonical_person.sql', 'utf8')), true);
  assert.equal(V1.personRelevantSql(fs.readFileSync('migrations/0084_prediction_shadow_artifact_witness.sql', 'utf8')), false);
  assert.ok(files.includes('migrations/0058_canonical_person.sql'));
  assert.ok(files.includes('migrations/0080_film_person_credit_record_rank.sql'));
  assert.equal(files.includes('migrations/0084_prediction_shadow_artifact_witness.sql'), false);
  assert.equal(files.includes('migrations/0085_film_prediction_reconciliation_decision.sql'), false);
  assert.equal(files.includes('migrations/0086_prediction_recovery_canonical_owner.sql'), false);
  assert.equal(files.includes('src/watchlist-d1.js'), false);
  assert.equal(files.includes('src/letterboxd-diary-identity.js'), false);
  const root = tmp('proof');
  for (const rel of files) {
    fs.mkdirSync(path.join(root, path.dirname(rel)), {recursive: true});
    fs.copyFileSync(rel, path.join(root, rel));
  }
  assert.equal(O3.proofSha256({root}), proof);
  fs.writeFileSync(path.join(root, 'unrelated-later-merge.txt'), 'not a proof input\n');
  assert.equal(O3.proofSha256({root}), proof, 'an unrelated file does not change the proof digest');
  fs.mkdirSync(path.join(root, 'migrations'), {recursive: true});
  fs.writeFileSync(path.join(root, 'migrations/0087_unrelated_prediction_shadow.sql'), 'CREATE TABLE o3_unrelated_proof_pin (id TEXT PRIMARY KEY NOT NULL) STRICT;\n');
  assert.equal(O3.proofSha256({root}), proof, 'an unrelated numbered migration does not change the proof digest');
  fs.appendFileSync(path.join(root, 'migrations/0058_canonical_person.sql'), '\n');
  assert.notEqual(O3.proofSha256({root}), proof, 'a Person-relevant SQL byte change refuses');
  fs.copyFileSync('migrations/0058_canonical_person.sql', path.join(root, 'migrations/0058_canonical_person.sql'));
  fs.appendFileSync(path.join(root, 'src/canonical-person-reader.js'), '\n');
  assert.notEqual(O3.proofSha256({root}), proof, 'a proof-input byte change refuses');
}

// ---- natural writes after V1: closure, scoped S8, complete grounding, then the one-batch CAS flips the mode and creates no claim ----
{
  const copy = world();
  await writeEvidence(copy, holderOf(copy, TA(600)), TA(600), 'nm0000600');
  const out = await plan(copy);
  assert.ok(out.plan.delta.touchedPersons >= 1, JSON.stringify(out.plan.delta));
  assert.ok(out.plan.delta.holders.includes(holderOf(copy, TA(600))));
  assert.ok(out.plan.delta.keys.includes('imdb_nm:nm0000600'));
  measured.oneWrite = {statements: out.plan.budget.spent, holders: out.plan.delta.holders.length, keys: out.plan.delta.keys.length, calls: out.plan.grounding.calls};
  assert.ok(out.plan.parity.readerHolders >= 1 && out.plan.parity.keyProbes >= 1);
  assert.equal(out.plan.grounding.complete, true);
  assert.equal(out.plan.grounding.calls, out.plan.grounding.observed);
  assert.equal(out.plan.grounding.sample, true);
  assert.ok(out.plan.grounding.calls > 0);
  assert.equal(out.plan.grounding.perClass, 3);
  assert.ok(out.plan.grounding.witnesses.length > 0);
  const allowed = new Set([...out.plan.delta.holders, ...out.plan.delta.keys]);
  for (const witness of out.plan.grounding.witnesses) {
    if (witness.class === 'unknown_key') continue;
    if (witness.class === 'former_id') continue;
    assert.ok(allowed.has(witness.id), 'live sample stays inside the O3 closure: ' + JSON.stringify(witness));
  }
  for (const [name, row] of Object.entries(out.plan.grounding.coverage)) assert.ok(row.selected <= (name === 'unknown_key' ? 1 : 3), name + ' ' + JSON.stringify(row));
  const claimsBefore = claims(copy);
  const fingerprint = await O3.readFingerprint(d1Standin(copy));
  assert.deepEqual(fingerprint, out.plan.validated.fingerprint);
  const done = await O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY});
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
  assert.equal(done.readback.flipped, true);
  assert.equal(claims(copy), claimsBefore, 'no claim is created, deleted or changed by the flip');
  assert.deepEqual(await O3.readFingerprint(d1Standin(copy)), fingerprint, 'no revision moves at the flip');
  await reason(O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY}), 'o3_cas_failed');
  await reason(plan(copy), 'o3_authority_not_legacy');

  // after O3: the 0058 second-owner refusal is live (whole batch refused)
  const other = holderOf(copy, TA(601));
  assert.notEqual(other, holderOf(copy, TA(600)));
  await assert.rejects(writeEvidence(copy, other, TA(601), 'nm0000600'), error => /person_key_claim_conflict/.test(error.code || error.message));
  assert.equal(sql(copy, "SELECT COUNT(*) n FROM person_record_external_id WHERE value='nm0000600'")[0].n, 1);

  // P1.3: the runtime writers after the flip write BOTH representations in one batch (mutatePerson, mutateFilm), and the legacy reader sees the writes after the rollback
  const env = {DB: d1Standin(copy)};
  await mutatePerson(env, {id: TA(601), expectedRevision: revision(copy, 'person', TA(601)), at: AT, person: {roleId: 'tmdb_actor/601', contractVersion: 1, externalIds: [{scheme: 'imdb', value: 'nm0000611', trusted: true, provenance: {source: 'tmdb', obtained: 'external_ids'}}], aliases: [{kind: 'name', value: 'Post Switch Alias', provenance: {source: 'tmdb'}}]}});
  await mutateFilm(env, {id: 'film:tmdb:2', expectedRevision: revision(copy, 'film', 'film:tmdb:2'), at: AT, film: {contractVersion: 1}, credits: {upsert: [{personId: TA(601), role: 'actor'}]}});
  const representations = () => ({
    legacyExternal: sql(copy, `SELECT person_id,value FROM person_external_id WHERE value='nm0000611'`),
    legacyAlias: sql(copy, `SELECT person_id,value FROM person_alias WHERE value='Post Switch Alias'`),
    legacyCredit: sql(copy, `SELECT film_id,person_id,role FROM film_person_credit WHERE film_id='film:tmdb:2' AND person_id='${TA(601)}'`),
    shadowExternal: sql(copy, `SELECT record_id,value FROM person_record_external_id WHERE value='nm0000611'`),
    shadowAlias: sql(copy, `SELECT record_id,value FROM person_record_alias WHERE value='Post Switch Alias'`),
    shadowCredit: sql(copy, `SELECT film_id,record_id,role FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${TA(601)}'`),
  });
  const postSwitch = representations();
  for (const [name, rows] of Object.entries(postSwitch)) assert.equal(rows.length, 1, name + ' written after the flip');

  // rollback: a stale generation refuses whole; the right one returns to legacy, every representation stays and the legacy reader serves the post-switch writes
  await reason(O3.rollback({binding: d1Standin(copy), expectedGeneration: 0, at: AT}), 'o3_rollback_cas_failed');
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
  const rolled = await O3.rollback({binding: d1Standin(copy), expectedGeneration: 1, at: AT});
  assert.deepEqual(rolled.authority, {mode: 'legacy', generation: 2});
  assert.deepEqual(representations(), postSwitch);
  const legacyView = (await readPersons({DB: d1Standin(copy)}, [TA(601)])).items.get(TA(601));
  assert.ok(legacyView.externalIds.some(item => item.value === 'nm0000611'), 'legacy reader: external id');
  assert.ok(legacyView.aliases.some(item => item.value === 'Post Switch Alias'), 'legacy reader: alias');
  assert.ok(legacyView.filmography.some(item => item.filmId === 'film:tmdb:2' && item.role === 'actor'), 'legacy reader: credit');
  // in legacy mode the second-owner refusal is off again
  await writeEvidence(copy, other, TA(601), 'nm0000600');
  assert.equal(artifactDigest(), originalDigest);
}

// ---- P1.2: the closure reads the OLD side and every touched key ----
{
  // a credit removal that moves ONLY the Film revision: the copy before the refresh still names the holder, the copy after it does not
  const before = world(), after = world();
  const holder = holderOf(after, TA(700));
  exec(after, `DELETE FROM film_person_credit WHERE film_id='film:tmdb:2';
    DELETE FROM film_person_credit_record WHERE film_id='film:tmdb:2';`);
  const touched = {persons: [], films: ['film:tmdb:2']};
  const oldSide = await O3.closureOf(d1Standin(before), touched), newSide = await O3.closureOf(d1Standin(after), touched);
  assert.ok(oldSide.ids.has(holder) && !newSide.ids.has(holder));
  const acc = {ids: new Set([...oldSide.ids, ...newSide.ids]), keys: new Set([...oldSide.keys, ...newSide.keys])};
  const closure = await O3.currentClosure(d1Standin(after), acc, {});
  assert.ok(closure.holders.includes(holder), 'the holder whose filmography changed without a Person revision is in the closure and locally replayed');
  assert.ok(closure.keys.includes('imdb:nm0000999') || closure.keys.some(token => token.startsWith('tmdb_person:700')), JSON.stringify(closure.keys));
  // the same removal through the real Film writer is reported against the pinned O2 facts and does not stop O3, and preflight does not write the credit back
  const copy = world();
  const shadowBefore = sql(copy, "SELECT COUNT(*) n FROM film_person_credit_record")[0].n;
  await mutateFilm({DB: d1Standin(copy)}, {id: 'film:tmdb:2', expectedRevision: revision(copy, 'film', 'film:tmdb:2'), at: AT, film: {contractVersion: 1}, credits: {remove: [{personId: TA(700), role: 'actor'}]}});
  const removed = await plan(copy);
  assert.equal(removed.writes, false);
  assert.equal(removed.plan.validation.factsComparison.informational, true);
  assert.equal(removed.plan.validation.factsComparison.ok, false);
  assert.equal(sql(copy, "SELECT COUNT(*) n FROM film_person_credit_record")[0].n, shadowBefore - 1, 'preflight does not recreate a removed credit');
  // a legacy credit with no shadow row is admitted by the existing seed, once; a shadow-only row stays; a second seed does not duplicate
  const gap = world();
  exec(gap, `DELETE FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${TA(700)}' AND role='actor' AND source='legacy';
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:2',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`);
  const beforeSeed = await plan(gap);
  assert.equal(beforeSeed.writes, false);
  assert.equal(sql(gap, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${TA(700)}'`)[0].n, 0);
  await O2.execute('seed', {binding: d1Standin(gap), params: {operatorSha256: O2.operatorSha256(), at: AT, batchSize: 20}, now});
  assert.equal(sql(gap, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${TA(700)}' AND source='legacy'`)[0].n, 1);
  await O2.execute('seed', {binding: d1Standin(gap), params: {operatorSha256: O2.operatorSha256(), at: AT, batchSize: 20}, now});
  assert.equal(sql(gap, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${TA(700)}' AND source='legacy'`)[0].n, 1);
  const kept = world();
  exec(kept, `DELETE FROM film_person_credit WHERE film_id='film:tmdb:2' AND person_id='${TA(700)}';
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:2',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`);
  const shadowKept = sql(kept, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${TA(700)}'`)[0].n;
  assert.ok(shadowKept >= 1);
  await plan(kept);
  await O2.execute('seed', {binding: d1Standin(kept), params: {operatorSha256: O2.operatorSha256(), at: AT, batchSize: 20}, now});
  assert.equal(sql(kept, `SELECT COUNT(*) n FROM film_person_credit_record WHERE film_id='film:tmdb:2' AND record_id='${TA(700)}'`)[0].n, shadowKept);
  exec(kept, `UPDATE film_person_credit SET ordinal=7 WHERE film_id='film:tmdb:1' AND person_id='${TA(600)}';
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`);
  await plan(kept);
}
{
  // a current legacy Person with no shadow row, with and without a credit, is a seed gap: preflight does not stop or write, and the existing seed admits each record once
  const copy = world();
  const bare = 'person:tmdb_actor/880', credited = 'person:tmdb_actor/881';
  exec(copy, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${bare}','tmdb_actor/880',1,'${AT}'),('${credited}','tmdb_actor/881',1,'${AT}');
    INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:1','${credited}','actor',9);
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${bare}',1,'${AT}'),('person','${credited}',1,'${AT}');
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`);
  const gap = await plan(copy);
  assert.equal(O3.o3FindingBlocks({kind:'legacy_record_missing_in_shadow',class:'loss',recordId:bare}), false);
  assert.equal(O3.o3FindingBlocks({kind:'legacy_record_unmapped',class:'loss',recordId:bare}), false);
  assert.equal(O3.o3CheckBlocks('claims_parity', {missing:[{key:'imdb:nm'}], extra:[], wrong:[]}), false);
  assert.equal(O3.o3CheckBlocks('claims_parity', {missing:[], extra:[], wrong:[{key:'imdb:nm'}]}), true);
  assert.equal(O3.o3FindingBlocks({kind:'validation_failed',class:'regression',check:'claims_parity',detail:{missing:[],extra:[{key:'imdb:nm'}],wrong:[]}}), true);
  assert.equal(gap.writes, false);
  assert.equal(gap.plan.parity.blockingCount, 0);
  assert.equal(sql(copy, `SELECT COUNT(*) n FROM person_record WHERE record_id IN ('${bare}','${credited}')`)[0].n, 0);
  const seed = () => O2.execute('seed', {binding: d1Standin(copy), params: {operatorSha256: O2.operatorSha256(), at: AT, batchSize: 20}, now});
  await seed();
  assert.equal(sql(copy, `SELECT COUNT(*) n FROM person_record WHERE record_id IN ('${bare}','${credited}')`)[0].n, 2);
  assert.equal(sql(copy, `SELECT COUNT(*) n FROM film_person_credit_record WHERE record_id='${credited}' AND role='actor' AND source='legacy'`)[0].n, 1);
  await seed();
  assert.equal(sql(copy, `SELECT COUNT(*) n FROM person_record WHERE record_id IN ('${bare}','${credited}')`)[0].n, 2);
  assert.equal(sql(copy, `SELECT COUNT(*) n FROM film_person_credit_record WHERE record_id='${credited}' AND role='actor' AND source='legacy'`)[0].n, 1);
  // a missing claim is the same gap; a canonical Person keeps its row when an external id is gone
  const claimCopy = world();
  const claim = sql(claimCopy, "SELECT scheme,value,person_id FROM person_key_claim WHERE scheme='tmdb_person' ORDER BY value LIMIT 1")[0];
  exec(claimCopy, `DELETE FROM person_key_claim WHERE scheme='${claim.scheme}' AND value='${claim.value}';
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${claim.person_id}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`);
  await plan(claimCopy);
  await O2.execute('seed', {binding: d1Standin(claimCopy), params: {operatorSha256: O2.operatorSha256(), at: AT, batchSize: 20}, now});
  assert.equal(sql(claimCopy, `SELECT COUNT(*) n FROM person_key_claim WHERE scheme='${claim.scheme}' AND value='${claim.value}'`)[0].n, 1);
  const source = world();
  const holder = holderOf(source, TA(190));
  const recordsBefore = sql(source, `SELECT COUNT(*) n FROM person_record WHERE person_id='${holder}'`)[0].n;
  exec(source, `DELETE FROM person_record_external_id WHERE record_id='${TA(190)}';
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${holder}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`);
  await plan(source);
  assert.equal(sql(source, `SELECT COUNT(*) n FROM person_record WHERE person_id='${holder}'`)[0].n, recordsBefore);
}
{
  // a key that becomes competing has no claim before (unknown to the retained copy) and none after: it is still probed locally; live grounding is a sample of the closure
  const copy = world();
  await writeEvidence(copy, holderOf(copy, TA(600)), TA(600), 'nm0000555');
  await writeEvidence(copy, holderOf(copy, TA(601)), TA(601), 'nm0000555');
  assert.equal(sql(copy, "SELECT COUNT(*) n FROM person_key_claim WHERE value='nm0000555'")[0].n, 0, 'competing: no claim');
  const out = await plan(copy);
  assert.ok(out.plan.delta.keys.includes('imdb_nm:nm0000555'));
  assert.ok(out.plan.delta.holders.includes(holderOf(copy, TA(600))) && out.plan.delta.holders.includes(holderOf(copy, TA(601))));
  // the key answers are one-to-one and state-exact: only the competing token is answered wrongly, every other answer is the real reader's
  const COMPETING = 'imdb_nm:nm0000555';
  const isCompeting = key => `${key.scheme}:${key.value}` === COMPETING;
  const only = fake => async (env, key) => isCompeting(key) ? fake(key) : resolvePersonByKey(env, key);
  const blocking = async (resolveKey, kind) => {
    const stopped = await reason(plan(copy, {resolveKey}), 'o3_parity_failed');
    assert.ok(stopped.details.blocking.some(item => item.kind === kind && item.key === COMPETING), JSON.stringify(stopped.details.blocking));
  };
  await blocking(only(key => ({state: 'unknown', personId: null, native: false, key})), 'key_resolution_mismatch');
  await blocking(only(key => ({state: 'resolved', personId: holderOf(copy, TA(600)), key})), 'key_resolution_mismatch');
  await blocking(only(key => ({state: 'gone', key})), 'key_probe_malformed');
  await blocking(only(key => ({state: 'ambiguous', key: {scheme: key.scheme, value: 'nm0000556'}})), 'key_probe_missing');
  await blocking(only(() => null), 'key_probe_missing');
}
{
  // a wrong or incomplete reader answer refuses on the S8 comparison, even when the live and local readers would agree
  const copy = world();
  await writeEvidence(copy, holderOf(copy, TA(190)), TA(190), 'nm0000190');
  const wrong = async (env, id) => { const out = await V1.replayHolder(env, id); if (out.snapshot) out.snapshot.filmography = out.snapshot.filmography.slice(1); return out; };
  const stopped = await reason(plan(copy, {replay: wrong}), 'o3_parity_failed');
  assert.ok(stopped.details.blocking.some(item => item.kind === 'filmography_missing_film'), JSON.stringify(stopped.details).slice(0, 400));
  const partial = async (env, id) => { const out = await V1.replayHolder(env, id); if (out.snapshot) out.snapshot.partial = {...out.snapshot.partial, records: true}; return out; };
  const cut = await reason(plan(copy, {replay: partial}), 'o3_parity_failed');
  assert.ok(cut.details.blocking.some(item => item.kind === 'reader_records_partial'));
  const misresolved = async (env, key) => ({state: 'unknown', personId: null, native: false, key});
  const keyed = await reason(plan(copy, {resolveKey: misresolved}), 'o3_parity_failed');
  assert.ok(keyed.details.blocking.some(item => item.kind === 'key_resolution_mismatch'));
}

// ---- P1.4: the work is bounded by the approved statement envelope, not by an entity count ----
{
  // a legitimate delta with more than 60 keys is processed whole locally; live grounding is a V1-style sample, not a census of those keys
  const copy = world();
  for (let batch = 0; batch < 14; batch++) await writeEvidence(copy, holderOf(copy, TA(700)), TA(700), Array.from({length: 5}, (_, index) => 'nm07' + String(batch * 5 + index).padStart(5, '0')));
  const out = await plan(copy);
  assert.ok(out.plan.delta.keys.length > 60);
  assert.ok(out.plan.parity.keyProbes > 60, 'every closure key is still resolved locally');
  assert.ok(out.plan.grounding.calls > 0);
  assert.ok(out.plan.grounding.calls < 60, 'live grounding is a sample, not the former full-closure census: ' + out.plan.grounding.calls);
  assert.equal(out.plan.grounding.sample, true);
  measured.seventyKeys = {statements: out.plan.budget.spent, holders: out.plan.delta.holders.length, keys: out.plan.delta.keys.length, calls: out.plan.grounding.calls};
  assert.equal(out.plan.grounding.complete, true);
  // the same work under a smaller envelope stops as a budget stop, before the statement that would exceed it
  const live = V1.counted(d1Standin(copy));
  const stopped = await reason(O3.preflight({live: live.binding, retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), statementBudget: 40, now, sleep: async () => {}}), 'o3_budget_exhausted');
  assert.equal(stopped.details.limit, 40);
  assert.ok(live.counts.statements <= 40);
  assert.equal(typeof stopped.stopEvidence.phase, 'string');
  assert.ok(['readFence', 'refreshClosure', 'ground'].includes(stopped.stopEvidence.phase), stopped.stopEvidence.phase);
  assert.equal(typeof stopped.stopEvidence.round, 'number');
  assert.equal(typeof stopped.stopEvidence.movedPersons, 'number');
  assert.equal(typeof stopped.stopEvidence.movedFilms, 'number');
  assert.deepEqual(Object.keys(stopped.stopEvidence.statements).sort(), ['ground', 'readFence', 'refreshClosure']);
  assert.equal((stopped.stopEvidence.statements.readFence ?? 0) + (stopped.stopEvidence.statements.refreshClosure ?? 0) + (stopped.stopEvidence.statements.ground ?? 0), live.counts.statements);
  await reason(O3.preflight({live: d1Standin(copy), retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), now}), 'o3_budget_required');
}
{
  // a non-empty closure whose live sample is empty cannot pass; local replay of the closure is not a substitute for live grounding
  const copy = world();
  await writeEvidence(copy, holderOf(copy, TA(600)), TA(600), 'nm0000601');
  const stopped = await reason(plan(copy, {selectWitnessesForClosure: async () => ({selected: [], coverage: {}, missingShapes: ['singleton'], perClass: 3})}), 'o3_grounding_failed');
  assert.equal(stopped.details.reason, 'empty_sample');
}
{
  // movement that keeps arriving inside the refresh is a budget stop, never an integrity finding
  const copy = world();
  const holder = holderOf(copy, TA(700));
  let writes = 0, busy = false;
  const moving = d1Standin(copy, {onQuery: async text => { if (busy || !/FROM canonical_revision/.test(text)) return; busy = true; try { await writeEvidence(copy, holder, TA(700), 'nm08' + String(writes++).padStart(5, '0')); } finally { busy = false; } }});
  let stopped = null;
  try { await O3.preflight({live: moving, retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), statementBudget: 400, now, sleep: async () => {}}); } catch (error) { stopped = error; }
  assert.ok(stopped, 'endless movement never yields a plan');
  assert.ok(['o3_budget_exhausted', 'reconcile_budget_exhausted', 'o3_delta_not_converged'].includes(stopped.reason), stopped.reason);
  assert.ok(writes > 1, 'the writes kept arriving');
  assert.ok(stopped.stopEvidence, 'a cost stop names the phase');
  assert.ok(stopped.stopEvidence.movedPersons >= 1 || stopped.reason === 'o3_delta_not_converged', JSON.stringify(stopped.stopEvidence));
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0});
}
{
  // Film-only revision growth (title/updated_at) is the V1 projection recheck, not `moved`: a quiet-Person window yields a plan
  const copy = world();
  const FILM_ONLY = `UPDATE film SET updated_at='2026-12-20T20:00:00.000Z' WHERE id='film:tmdb:1'; INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`;
  let filmWrites = 0, busy = false;
  const moving = d1Standin(copy, {onQuery: async text => { if (busy || !/FROM canonical_revision/.test(text)) return; busy = true; try { exec(copy, FILM_ONLY); filmWrites++; } finally { busy = false; } }});
  const out = await O3.preflight({live: moving, retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), statementBudget: BUDGET, consumers: READY, now, sleep: async () => {}, pins: {proofSha256: proof}});
  assert.equal(out.writes, false);
  assert.ok(out.planSha256);
  assert.ok(filmWrites >= 1, 'Film revisions kept arriving');
  assert.equal(out.plan.delta.touchedFilms, 0, 'an equal consumed projection is not followed');
  assert.equal(out.plan.delta.rounds.every(item => item.closingMoved === false), true, JSON.stringify(out.plan.delta.rounds));
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0});
}
{
  // a relevant Film projection change is followed; Person/count/marker movement stays fail-closed
  const relevant = world();
  exec(relevant, `UPDATE film SET canonical_identity='tmdb:77' WHERE id='film:tmdb:1'; INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at='${AT}';`);
  const followed = await plan(relevant);
  assert.ok(followed.plan.delta.touchedFilms >= 1, 'changed identity is followed');
  assert.ok(followed.plan.delta.holders.length >= 1);
  const countedLive = world();
  bypass(countedLive, ['film_person_credit'], `INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:2','${TA(600)}','actor',9);`);
  await reason(plan(countedLive), 'unexplained_count_movement');
}
{
  // prior successful grounding observations are kept when a later round re-grounds an unchanged local answer
  const copy = world();
  await writeEvidence(copy, holderOf(copy, TA(700)), TA(700), 'nm0000710');
  let seenGround = false, injected = false;
  const live = d1Standin(copy, {onQuery: async text => {
    if (/^\s*WITH RECURSIVE/i.test(text)) seenGround = true;
    if (seenGround && !injected && /FROM canonical_revision WHERE kind IN/.test(text)) {
      injected = true;
      await writeEvidence(copy, holderOf(copy, TA(700)), TA(700), 'nm0000711');
    }
  }});
  const out = await O3.preflight({live, retained: retained(), o2, workDir: path.join(tmp('wc'), 'wc'), statementBudget: BUDGET, consumers: READY, now, sleep: async () => {}, pins: {proofSha256: proof}});
  assert.equal(injected, true);
  assert.ok(out.plan.delta.rounds.length >= 2, JSON.stringify(out.plan.delta.rounds));
  assert.ok(out.plan.delta.rounds.slice(1).some(item => item.witnessRetained > 0), 'V1 prior is passed into ground: ' + JSON.stringify(out.plan.delta.rounds));
}

// ---- races: a writer between the validated watermark and the flip fails the CAS whole; a new preflight follows the delta ----
{
  const copy = world();
  const first = await plan(copy);
  await writeEvidence(copy, holderOf(copy, TA(700)), TA(700), 'nm0000700');
  const racing = await reason(O3.cutover({binding: d1Standin(copy), plan: first.plan, planSha256: first.planSha256, at: AT, consumers: READY}), 'o3_cas_failed');
  assert.match(racing.details.next, /preflight/);
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0}, 'nothing written by a failed CAS');
  const second = await plan(copy);
  assert.ok(second.plan.delta.touchedPersons >= 1);
  assert.notDeepEqual(second.plan.validated.fingerprint, first.plan.validated.fingerprint);
  await O3.cutover({binding: d1Standin(copy), plan: second.plan, planSha256: second.planSha256, at: AT, consumers: READY});
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
}
// a bump-less row change (no revision moves) and a moved marker also fail the CAS
for (const [tag, change] of [['count', copy => exec(copy, `INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:gone/1','${holderOf(copy, TA(700))}','${AT}');`)], ['marker', copy => exec(copy, "UPDATE owner_review_authority SET generation=2 WHERE id=1;")]]) {
  const copy = world();
  const out = await plan(copy);
  change(copy);
  await reason(O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY}), 'o3_cas_failed');
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0}, tag);
}
// an in-flight writer that read the legacy authority before the flip and commits after it fails closed
{
  const copy = world();
  const out = await plan(copy);
  const personId = holderOf(copy, TA(700));
  const input = {at: AT, personId, expectedRevision: revision(copy, 'person', personId), records: [{recordId: TA(700), source: 'tmdb', externalIds: [{scheme: 'imdb_nm', value: 'nm0000777', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}]}]};
  let flipped = false;
  const live = d1Standin(copy, {onBatch: statements => { if (!flipped) { assert.ok(statements.some(item => /canonical_person_authority/.test(item.text ?? item.sql ?? String(item))), 'the writer batch asserts the authority it read'); flipped = true; return O3.cutover({binding: d1Standin(copy), plan: out.plan, planSha256: out.planSha256, at: AT, consumers: READY}); } }});
  await assert.rejects(Store.writeRecordEvidence({DB: live}, input));
  assert.equal(flipped, true);
  assert.deepEqual(authority(copy), {mode: 'canonical', generation: 1});
  assert.equal(sql(copy, "SELECT COUNT(*) n FROM person_record_external_id WHERE value='nm0000777'")[0].n, 0, 'the stale batch wrote nothing');
}

// ---- retained-vs-live fence: schema_contract.version does not refuse; Person, Film/Person, owner still do and are named ----
{
  assert.equal(V1.MARKER_TABLES.personAuthority, 'canonical_person_authority');
  const schema = world();
  const beforeVersion = Number(sql(schema, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
  exec(schema, `UPDATE schema_contract SET version=version+3 WHERE id=1;`);
  const schemaOut = await plan(schema);
  assert.equal(schemaOut.writes, false);
  assert.equal(schemaOut.plan.authority.generation, 0);
  assert.equal(schemaOut.plan.validated.markers.schemaContract[0].version, beforeVersion + 3, 'the plan records the live schema version after refresh');
  const other = world();
  bypass(other, ['film_person_authority'], `UPDATE film_person_authority SET generation=generation+7 WHERE id=1;`);
  exec(other, `UPDATE owner_review_authority SET generation=generation+7 WHERE id=1;`);
  const otherStopped = await reason(plan(other), 'retained_authority_moved');
  assert.deepEqual(otherStopped.details.markers, ['filmPerson', 'owner']);
  const moved = world();
  bypass(moved, ['canonical_person_authority'], `UPDATE canonical_person_authority SET generation=generation+1,updated_at='${AT}';`);
  const stopped = await reason(plan(moved), 'retained_authority_moved');
  assert.deepEqual(stopped.details.markers, ['personAuthority']);
  const cli = await O3.runCanonicalPersonO3Production({argv: ['node', 'o3', '--preflight', '--target', 'iptv', '--operator-sha256', sha, '--proof-sha256', proof, '--retained-dir', retain, '--accepted-evidence-sha256', accepted, '--report-file', report, '--approved-operator-sha256', V1.operatorSha256(), '--approved-tree', TREE, '--state-dir', stateDir, '--work-dir', path.join(tmp('cli-wc'), 'wc'), '--plan-file', path.join(tmp('cli-plan'), 'plan.json'), '--statement-budget', String(BUDGET)], deps: {binding: d1Standin(moved), now}});
  assert.equal(cli.exit, 1);
  assert.equal(cli.result.reason, 'retained_authority_moved');
  assert.deepEqual(cli.result.details.markers, ['personAuthority']);
  assert.equal(cli.result.writes, false);
}

// ---- refusals before any write: artifact, anchor, plan integrity ----
{
  const copy = world();
  await reason(plan(copy, {retained: retained({acceptedEvidenceSha256: 'f'.repeat(64)})}), 'retained_evidence_mismatch');
  await reason(plan(copy, {retained: retained({expected: {...expected, approved: {...expected.approved, tree: 'c'.repeat(40)}}})}), 'retained_pins_incompatible');
  await writeEvidence(copy, holderOf(copy, TA(700)), TA(700), 'nm0000701');
  const out = await plan(copy);
  const tampered = structuredClone(out.plan); tampered.validated.fingerprint.person.s += 1;
  await reason(O3.cutover({binding: d1Standin(copy), plan: tampered, planSha256: out.planSha256, at: AT, consumers: READY}), 'o3_plan_digest_mismatch');
  const foreign = structuredClone(out.plan); foreign.operatorSha256 = '0'.repeat(64);
  const foreignSha = crypto.createHash('sha256').update(stableJson(foreign)).digest('hex');
  await reason(O3.cutover({binding: d1Standin(copy), plan: foreign, planSha256: foreignSha, at: AT, consumers: READY}), 'o3_plan_operator_mismatch');
  const proofless = structuredClone(out.plan); proofless.proofSha256 = null;
  await reason(O3.cutover({binding: d1Standin(copy), plan: proofless, planSha256: crypto.createHash('sha256').update(stableJson(proofless)).digest('hex'), at: AT, consumers: READY}), 'o3_plan_invalid');
  assert.deepEqual(authority(copy), {mode: 'legacy', generation: 0});
  await reason(O3.execute('cutover', {binding: d1Standin(copy), params: {operatorSha256: '0'.repeat(64), proofSha256: proof}}), 'operator_sha256_mismatch');
  assert.equal(artifactDigest(), originalDigest);
}
// a validation failure on the working copy (a claim the derived map does not explain, written past the writers) stops before any plan
{
  const copy = world();
  const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_key_claim'");
  exec(copy, triggers.map(row => `DROP TRIGGER ${row.name};`).join('\n') + `\nINSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('wikidata','Q999','${holderOf(copy, TA(700))}',1);\nUPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${holderOf(copy, TA(700))}';\n` + triggers.map(row => row.sql + ';').join('\n'));
  await reason(plan(copy), 'o3_validation_failed');
}

// ---- arguments ----
{
  const P = (...args) => O3.parseArgs(['node', 'o3', ...args]);
  assert.deepEqual(P().report, {configured: false, writes: false, writeState: 'none'});
  assert.throws(() => P('--target', 'other'), error => error.reason === 'target_invalid');
  assert.throws(() => P('--cutover', '--target', 'iptv', '--confirm', 'rollback', '--operator-sha256', sha, '--proof-sha256', proof, '--at', AT, '--plan-file', '/x', '--plan-sha256', 'a'.repeat(64)), error => error.reason === 'confirm');
  assert.throws(() => P('--status', '--target', 'iptv', '--at', AT), error => error.reason === 'usage', 'read commands take no write options');
  assert.throws(() => P('--preflight', '--target', 'iptv'), error => error.reason === 'usage');
  assert.throws(() => P('--rollback', '--target', 'iptv', '--confirm', 'rollback', '--operator-sha256', sha, '--at', AT, '--expected-generation', '1'), error => error.reason === 'usage', 'a write names the proof digest');
  assert.throws(() => P('--rollback', '--target', 'iptv', '--confirm', 'rollback', '--operator-sha256', sha, '--tree', TREE, '--proof-sha256', proof, '--at', AT, '--expected-generation', '1'), error => error.reason === 'usage', 'the whole tree is not an O3 pin');
  assert.deepEqual(P('--rollback', '--target', 'iptv', '--confirm', 'rollback', '--operator-sha256', sha, '--proof-sha256', proof, '--at', AT, '--expected-generation', '1').params, {operatorSha256: sha, proofSha256: proof, at: AT, expectedGeneration: 1});
  const pre = ['--preflight', '--target', 'iptv', '--operator-sha256', sha, '--proof-sha256', proof, '--retained-dir', '/r', '--accepted-evidence-sha256', 'a'.repeat(64), '--report-file', '/p', '--approved-operator-sha256', 'b'.repeat(64), '--approved-tree', TREE, '--state-dir', '/s', '--work-dir', '/w', '--plan-file', '/f'];
  assert.throws(() => P(...pre), error => error.reason === 'usage', 'the statement budget is mandatory');
  assert.throws(() => P(...pre, '--statement-budget', '0'), error => error.reason === 'usage');
  assert.equal(P(...pre, '--statement-budget', '5000').params.statementBudget, 5000);
  const cli = await O3.runCanonicalPersonO3Production({argv: ['node', 'o3', '--status', '--target', 'iptv'], deps: {binding: d1Standin(world())}});
  assert.equal(cli.exit, 0);
  assert.equal(cli.result.consumers.ready, true);
  assert.equal(cli.result.proofSha256, proof);
}

console.log('canonical-person-o3-production: ok', JSON.stringify({measuredLogicalStatements: measured}));
