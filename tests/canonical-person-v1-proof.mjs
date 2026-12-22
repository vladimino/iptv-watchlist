import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-763 (ADR 0236 card V1), part 4: the reusable Film proof and the grounding re-judgement after movement. Split from canonical-person-v1-parity.mjs so each file stays well inside the per-file time limit; the reconciled-world preamble is identical.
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

// ---- the reusable Film proof: after the replica is gone, a retained report alone adjudicates a later Film movement (offline O3 evidence contract, no O3 here) ----
{
  const setup = `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old:1','film:tmdb:1','${AT}'); INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:1','tmdb','1',1,0); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:2',3,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=3, updated_at=excluded.updated_at;`;
  const base = async tag => { const copy = filmWorld(tag, setup); const report = await run(d1Standin(copy)); return {copy, report}; };
  const clone = report => JSON.parse(JSON.stringify(report));
  const judge = (copy, report) => V1.adjudicateAgainstProof({binding: d1Standin(copy), report, now});
  const bump = id => `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${id}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`;
  const {copy, report} = await base('proof');
  assert.equal(report.passed, true);
  const proof = report.filmProof;
  assert.equal(report.evidence.filmProof.sha256, proof.sha256, 'the proof is bound into the report evidence');
  assert.equal(report.evidence.filmProof.contractSha256, V1.FILM_PROJECTION_CONTRACT_SHA256);
  assert.equal(V1.evidenceSha256(report.evidence), report.evidenceSha256);
  assert.equal(Object.keys(proof.body.revisions).length, report.evidence.filmProof.filmRevisionRows);
  assert.ok(proof.body.projection['film:tmdb:1'] && proof.body.projection['film:tmdb:2'] && proof.body.projection['film:old:1'], 'incoming, outgoing and credit-only Films are keyed');
  assert.equal(JSON.stringify(proof).includes('Moved'), false); assert.equal(Object.values(proof.body.projection).every(value => /^[0-9a-f]{64}$/.test(value)), true, 'digests only, no rows');
  // nothing moved since: accepted without any movement; then a metadata-only bump (the replica no longer exists): accepted
  assert.equal((await judge(copy, report)).movedFilms, 0);
  exec(copy, `UPDATE film SET updated_at='2026-12-10T00:00:00.000Z' WHERE id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
  const accepted = await judge(copy, report);
  assert.equal(accepted.accepted, true); assert.equal(accepted.movedFilms, 1);
  // a revision that merely appears for a Film that never had one and an increase of an existing one are also fine
  exec(copy, `${bump('film:tmdb:2')} UPDATE film SET updated_at='2026-12-10T00:00:01.000Z' WHERE id='film:tmdb:2';`);
  assert.equal((await judge(copy, report)).movedFilms, 2);
  // relevant changes (same-count UPDATEs) are rejected: identity, trust/conflict, outgoing redirect, incoming redirect, both credit tables
  const rejects = async (tag, statements, reason = 'film_proof_projection_changed') => {
    const {copy: c, report: r} = await base(tag); exec(c, statements);
    const error = await stop2(judge(c, r), reason); return error;
  };
  const stop2 = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + JSON.stringify(error.details)); return error; } assert.fail('expected ' + reason); };
  await rejects('proof-identity', `UPDATE film SET canonical_identity='tmdb:80' WHERE id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
  await rejects('proof-trust', `UPDATE film_external_id SET trusted=0,conflicting=1 WHERE film_id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
  await rejects('proof-redirect-out', `UPDATE film_redirect SET from_id='film:old:2' WHERE from_id='film:old:1'; ${bump('film:old:1')}`);
  await rejects('proof-redirect-in', `UPDATE film_redirect SET to_film_id='film:tmdb:2' WHERE from_id='film:old:1'; ${bump('film:tmdb:1')}`);
  await rejects('proof-credit', `UPDATE film_person_credit SET ordinal=9 WHERE film_id='film:tmdb:1' AND person_id='${TA(190)}' AND role='actor'; ${bump('film:tmdb:1')}`);
  await rejects('proof-credit-record', `UPDATE film_person_credit_record SET observed_at='2026-12-10T00:00:00.000Z' WHERE film_id='film:tmdb:1' AND role='director'; ${bump('film:tmdb:1')}`);
  // revision presence: a decrease or a disappearance of a proven revision is rejected; counts/markers/Person movement is a different refusal
  await rejects('proof-regress', `UPDATE canonical_revision SET revision=2 WHERE kind='film' AND id='film:tmdb:2';`, 'film_proof_revision_regressed');
  await rejects('proof-vanish', `DELETE FROM canonical_revision WHERE kind='film' AND id='film:tmdb:2';`, 'film_proof_revision_regressed');
  await rejects('proof-admit', `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:9',1,'tmdb:9','${AT}'); ${bump('film:tmdb:9')}`, 'film_proof_state_moved');
  await rejects('proof-person', `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`, 'film_proof_state_moved');
  await rejects('proof-marker', `UPDATE owner_review_authority SET writes='held' WHERE id=1;`, 'film_proof_state_moved');
  // a Film that appears with a revision and a projection (unknown to the proof) cannot pass as irrelevant; a racing movement during the recheck is refused
  {
    const {copy: c, report: r} = await base('proof-race'); let raced = false;
    exec(c, `UPDATE film SET updated_at='2026-12-10T00:00:02.000Z' WHERE id='film:tmdb:1'; ${bump('film:tmdb:1')}`);
    const live = d1Standin(c, {onQuery: text => { if (!raced && /^SELECT id,canonical_identity FROM film WHERE \(id IN/.test(text)) { raced = true; exec(c, bump('film:tmdb:1')); } }});
    await stop2(V1.adjudicateAgainstProof({binding: live, report: r, now}), 'film_proof_moved_during_recheck');
    assert.equal(raced, true);
  }
  // a NON-passing V1 (a real run with zero witnesses: the live grounding is not complete) is never eligible: no proof is carried, the evidence says so, and the adjudicator refuses
  // from the report alone - zero reads - for it, for a missing or false verdict and for a flipped outer verdict over unchanged evidence
  {
    const copyN = filmWorld('proof-nonpassing', setup);
    const nonpassing = await run(d1Standin(copyN), {witnessesPerClass: 0});
    assert.equal(nonpassing.passed, false); assert.equal(nonpassing.evidence.eligibility.v1Passed, false); assert.equal(nonpassing.evidence.filmProof, null);
    assert.equal('filmProof' in nonpassing, false, 'a failed or diagnostic run carries no reusable proof');
    let reads = 0;
    const counting = c => d1Standin(c, {onQuery: () => { reads++; }});
    const refuse = async (r, reason) => { reads = 0; await stop2(V1.adjudicateAgainstProof({binding: counting(copyN), report: r, now}), reason); assert.equal(reads, 0, reason + ' is decided before any read'); };
    await refuse(nonpassing, 'film_proof_ineligible');
    await refuse({...clone(nonpassing), passed: true}, 'film_proof_ineligible');                 // flipped outer verdict, evidence unchanged
    await refuse({...clone(report), passed: false}, 'film_proof_ineligible');                    // a passing report whose outer verdict was flipped
    { const r = clone(report); delete r.passed; await refuse(r, 'film_proof_ineligible'); }      // missing verdict
    { const r = clone(report); delete r.evidence.eligibility; await refuse(r, 'film_proof_ineligible'); }
    { const r = clone(nonpassing); r.passed = true; r.evidence.eligibility.v1Passed = true; await refuse(r, 'film_proof_ineligible'); }   // flipped inside the evidence too: the evidence still says the grounding was incomplete
    { const r = clone(report); r.evidence.eligibility.groundingComplete = false; await refuse(r, 'film_proof_ineligible'); }
    // and a passing report is still accepted after all the refusals
    assert.equal((await judge(copy, report)).accepted, true);
  }
  // missing / tampered / contract-mismatched proof or evidence
  await stop2(judge(copy, {...clone(report), filmProof: undefined}), 'film_proof_missing');
  { const t = clone(report); t.filmProof.body.projection['film:tmdb:1'] = 'f'.repeat(64); await stop2(judge(copy, t), 'film_proof_tampered'); }
  { const t = clone(report); t.filmProof.body.revisions['film:tmdb:2'] = 99; await stop2(judge(copy, t), 'film_proof_tampered'); }
  { const t = clone(report); t.evidence.filmProof.sha256 = '0'.repeat(64); await stop2(judge(copy, t), 'film_proof_tampered'); }
  { const t = clone(report); t.evidence.schema.objects = 1; await stop2(judge(copy, t), 'film_proof_tampered'); }
  {
    const t = clone(report); t.filmProof.body.contractSha256 = '1'.repeat(64); t.filmProof.sha256 = V1.filmProofDigest(t.filmProof.body);
    t.evidence.filmProof = {...t.evidence.filmProof, sha256: t.filmProof.sha256, contractSha256: t.filmProof.body.contractSha256}; t.evidenceSha256 = V1.evidenceSha256(t.evidence);
    await stop2(judge(copy, t), 'film_proof_contract_mismatch');
  }
}

{
  const copy = copyWorld('move-redirect'); let moved = false;
  const live = d1Standin(copy, {onQuery: text => { if (!moved && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { moved = true; exec(copy, `UPDATE owner_review_authority SET writes='held' WHERE id=1;`); } }});
  const error = await stop(run(live), 'snapshot_moved_during_capture');
  assert.equal(error.details.markersMoved, true, 'an authority/owner marker movement is a stop');
}
{
  // a Person that moves during the live grounding: its closure is refreshed, ONLY the witnesses that depend on it are grounded again, the rest keep their result
  const copy = copyWorld('move-ground');
  const live = firstRecursive(copy, () => exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';`));
  const baseline = await run(d1Standin(copyWorld('move-ground-ref')));
  const result = await run(live);
  assert.equal(result.passed, true);
  const log = result.evidence.fences.reconcile;
  assert.equal(log.afterGrounding.find(item => item.round === 1).movedPersons, 1);
  assert.equal(log.regroundingPasses, 1);
  const second = log.groundingPasses[1];
  assert.equal(second.retained, second.calls, 'a revision bump that changes no answer keeps every successful observation: ' + JSON.stringify(log.groundingPasses));
  assert.equal(second.liveStatements, 0);
  assert.equal(result.evidence.grounding.retainedCalls, second.calls);
  assert.equal(result.evidence.grounding.attempted, baseline.evidence.grounding.attempted, 'the final grounding covers the same witnesses as an undisturbed run');
  assert.equal(result.evidence.grounding.observed, result.evidence.grounding.attempted);
}

{
  // a movement that DOES change an answer: only the calls whose complete local answer changed are observed live again, the rest are retained
  const copy = copyWorld('move-ground-data');
  const live = firstRecursive(copy, () => { const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_record_alias'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_record_alias SET value='Renamed Eastwood' WHERE record_id='${TA(190)}'; UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';` + triggers.map(row => row.sql + ';').join('\n')); });
  const result = await run(live);
  const log = result.evidence.fences.reconcile;
  const second = log.groundingPasses[1];
  assert.ok(second.retained >= 1 && second.retained < second.calls, JSON.stringify(log.groundingPasses));
  assert.ok(second.liveStatements > 0);
  assert.equal(result.evidence.grounding.finalCalls, result.evidence.grounding.attempted);
  assert.equal(result.evidence.grounding.observed, result.evidence.grounding.attempted, 'every call of the final contract has a successful observation');
}
{
  // (P1.2a) reuse is bound to the exact normalized call arguments: the same complete answer under a different limit is NOT retained
  const copy = copyWorld('w-args');
  const witness = {class: 'multi_page_aliases', id: TA(190)};
  const db = () => d1Standin(copy);
  const first = await V1.ground({live: db(), replica: db(), witnesses: [witness], counts: new Map([[TA(190), {films: 1, aliases: 1}]])});
  assert.equal(first.failures.length, 0, JSON.stringify(first.failures));
  const prior = new Map(first.records.map(record => [record.key, record]));
  const same = await V1.ground({live: db(), replica: db(), witnesses: [witness], counts: new Map([[TA(190), {films: 1, aliases: 1}]]), prior, pass: 2});
  assert.equal(same.observed.retained, same.observed.attempted, 'identical arguments and answer: retained');
  const limits = V1.groundingCalls(witness, {films: 1, aliases: 1}).map(call => call.args.limit).filter(Boolean);
  const wider = V1.groundingCalls(witness, {films: 1, aliases: 9}).map(call => call.args.limit).filter(Boolean);
  assert.notDeepEqual(limits, wider, 'the fixture really changes a limit');
  const changed = await V1.ground({live: db(), replica: db(), witnesses: [witness], counts: new Map([[TA(190), {films: 1, aliases: 9}]]), prior, pass: 2});
  assert.ok(changed.observed.retained < changed.observed.attempted, 'a changed limit is a different call: observed live again');
  assert.ok(changed.records.every(record => record.argsDigest && record.pass), 'every record carries its normalized argument identity and originating pass');
}
{
  // (P1.2a) a failure observed in an earlier pass whose call left the cohort is still accounted (sanitized), and the terminal evidence carries the record digest and cumulative live work
  const copy = copyWorld('move-ground-data-ev');
  const live = firstRecursive(copy, () => { const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_record_alias'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_record_alias SET value='Renamed Eastwood' WHERE record_id='${TA(190)}'; UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';` + triggers.map(row => row.sql + ';').join('\n')); });
  const result = await run(live);
  const g = result.evidence.grounding;
  assert.equal(g.records.count, g.records.items.length);
  assert.equal(g.records.sha256.length, 64);
  assert.ok(g.records.items.some(item => item.pass === 2 && !item.retained) && g.records.items.some(item => item.pass === 1 && item.retained), 'originating pass is kept for retained records');
  assert.equal(g.cumulative.livePassesRun, 2);
  assert.ok(g.cumulative.liveCallsAttempted > 0 && g.cumulative.readerRetries >= g.readerRetries);
  assert.ok(!JSON.stringify(g.records).includes('Renamed Eastwood'), 'digests only, no raw answers');
}
{
  // (P1.3a) the envelope is enforced at the binding: mid-refresh (during capture follow) and mid-regrounding, no statement is sent beyond it
  const mk = (tag, budget) => {
    const copy = copyWorld(tag); let sent = 0, done = false;
    const live = d1Standin(copy, {onQuery: text => { sent++; if (!done && /^\s*WITH RECURSIVE/i.test(text)) { done = true; const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_record_alias'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_record_alias SET value='Renamed Eastwood' WHERE record_id='${TA(190)}'; UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(190)}';` + triggers.map(row => row.sql + ';').join('\n')); } }});
    return {live, sent: () => sent, budget};
  };
  const ref = mk('w-env-ref', 100000);
  const done = await run(ref.live, {reconcileBudget: 100000});
  const followed = done.evidence.fences.reconcile.statementsFollowing;
  assert.ok(followed > 6, 'the fixture follows a movement with several statements: ' + followed);
  for (const limit of [2, followed - 1]) {
    const probe = mk('w-env-' + limit, limit);
    const error = await stop(run(probe.live, {reconcileBudget: limit}), 'reconcile_budget_exhausted');
    assert.equal(error.details.enforcedAt, 'binding');
    assert.ok(error.details.statements <= error.details.limit, 'never beyond the envelope: ' + JSON.stringify(error.details));
    const before = probe.sent();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(probe.sent(), before, 'no statement is sent after the stop');
    assert.ok(!('writes' in error.details) || error.details.writes === 0);
  }
}
console.log('canonical-person-v1-proof: ok');
