// AIR-982 S6b-2 (ADR 0270 decision 7): the owner MERGE and UNDO over the REAL Admin write route (src/admin/person-name-route.js run in a vm as the Worker runs it), the real orchestration (src/canonical-person-owner-merge.js), the real writers and the real
// migration chain. Proves: preview writes nothing; confirm is digest bound, exact version and idempotent by the command id; the LOSSLESS merge -> undo THROUGH THE ROUTE restores every table the writer-level fixture names (ids, records, evidence, names,
// keys, portraits, credits, redirects, claims, search units); the scope gate and canonical-only; typed handling of every partial-failure state with a retry on the ORIGINAL digest; typed undo_not_exact blockers and the unit bound in the answers.
// Sections (ROUTE_ONLY=1,2,... runs a subset; ROUTE_SOURCE_MERGE points the orchestration at a mutant, tests/admin-person-merge-route-mutation.mjs).
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {mergeWorld, content, linksOf, decisionsOf, A1, A2, B1, C1, rev, exec, rows, q, AT, writeEnv} from './support/person-merge-fixture.mjs';
import {ownerRouteHarness} from './support/person-owner-route-harness.mjs';
import {d1Standin} from './d1-standin.mjs';
import {recordOwnerSameLinks} from '../src/owner-review-d1.js';
import * as Reader from '../src/canonical-person-reader.js';

const only = process.env.ROUTE_ONLY ? new Set(process.env.ROUTE_ONLY.split(',')) : null;
const on = n => !only || only.has(String(n));
const T = '2026-12-22T09:00:00.000Z';
const dump = file => JSON.stringify(rows(file, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(t => rows(file, `SELECT * FROM ${t.name}`)));

function client(file) {
  const h = ownerRouteHarness(file);
  const call = async body => { const response = await h.fetch('/api/admin/people/' + encodeURIComponent(body.personId) + '/name-review', {method: 'POST', headers: {'X-IPTV-Admin-Action': 'person_name_review', 'Content-Type': 'application/json'}, body: JSON.stringify(body)}); return {status: response.status, body: await response.json()}; };
  const mergeInput = ids => ({action: 'merge', personIds: ids, revisions: Object.fromEntries(ids.map(id => [id, rev(file, id)]))});
  const undoInput = (personId, mergeId) => ({action: 'undo', personId, revision: rev(file, personId), mergeId});
  const preview = (personId, input) => call({personId, ownerPreview: input});
  const confirm = (personId, input, digest) => call({personId, ownerConfirm: {input, digest}});
  const ledger = personId => call({personId, ownerLedger: true});
  return {h, call, mergeInput, undoInput, preview, confirm, ledger};
}
const flow = async (c, personId, input) => { const shown = await c.preview(personId, input); assert.equal(shown.status, 200, JSON.stringify(shown.body)); const done = await c.confirm(personId, input, shown.body.preview.digest); return {shown, done}; };

// ---- 1. lossless merge then undo through the route ----
if (on(1)) {
  for (const index of [false, true]) {
    const file = await mergeWorld({index});
    const c = client(file);
    const before = content(file);
    const reads = async () => JSON.stringify([await Reader.readCanonicalPerson(c.h.env, A1), await Reader.readCanonicalPerson(c.h.env, B1)], (key, value) => (/^(revision|updatedAt|at)$/.test(key) ? undefined : value));
    const beforeReads = await reads();
    const input = c.mergeInput([A1, B1]);
    const frozen = dump(file);
    const shown = await c.preview(A1, input);
    assert.equal(shown.status, 200);
    assert.equal(shown.body.preview.action, 'merge');
    assert.equal(dump(file), frozen, 'the route preview writes nothing');
    const done = await c.confirm(A1, input, shown.body.preview.digest);
    assert.deepEqual([done.status, done.body.result.state], [200, 'applied']);
    assert.deepEqual(rows(file, 'SELECT from_id,to_person_id FROM person_redirect'), [{from_id: B1, to_person_id: A1}]);
    // idempotent by the command id
    const again = await c.confirm(A1, input, shown.body.preview.digest);
    assert.deepEqual([again.status, again.body.result.state], [200, 'replayed']);
    assert.equal((await c.confirm(A1, input, 'f'.repeat(64))).body.error, 'person_preview_digest_mismatch', 'a replay under another digest is refused');
    // the ledger the card offers to undo
    const listed = await c.ledger(A1);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.ledger.map(item => [item.mergeId, item.basis, item.retired, item.recordIds]), [['owner:' + shown.body.preview.commandId, 'owner', [B1], [B1]]]);
    assert.deepEqual((await c.ledger(B1)).body.ledger, [], 'the retired Person survived nothing');
    // the undo, same two-step route
    const undo = c.undoInput(A1, listed.body.ledger[0].mergeId);
    const un = await flow(c, A1, undo);
    assert.deepEqual([un.done.status, un.done.body.result.state], [200, 'applied']);
    assert.deepEqual(content(file), before, 'the Admin ROUTE path restores ids, records, evidence, names, keys, portraits, credits, redirects, claims' + (index ? ' and search units' : '') + ' exactly');
    assert.equal(await reads(), beforeReads, 'the readers see the pre-merge state');
    assert.deepEqual(linksOf(file), [], 'the evidence was revoked');
    assert.equal(decisionsOf(file).filter(item => item.action === 'merge').every(item => item.revoked === true), true);
    assert.deepEqual((await c.ledger(A1)).body.ledger, []);
    const replay = await c.confirm(A1, undo, un.shown.body.preview.digest);
    assert.equal(replay.body.result.state, 'replayed');
  }
}

// ---- 2. gates: transport, scope, canonical only, path Person, strict input ----
if (on(2)) {
  const file = await mergeWorld({index: true});
  const c = client(file);
  const input = c.mergeInput([A1, B1]);
  const frozen = dump(file);
  c.h.control.scope = false;
  for (const body of [{personId: A1, ownerPreview: input}, {personId: A1, ownerConfirm: {input, digest: '0'.repeat(64)}}, {personId: A1, ownerLedger: true}]) {
    const answer = await c.call(body);
    assert.deepEqual([answer.status, answer.body.error], [409, 'scope_off']);
  }
  assert.equal(dump(file), frozen, 'nothing is read into a write or written while the scope is off');
  c.h.control.scope = true;
  // the path Person must be part of the command
  assert.equal((await c.preview(C1, input)).status, 400);
  assert.equal((await c.preview(A1, c.undoInput(B1, 'owner:x'))).status, 400);
  for (const bad of [{...input, extra: 1}, {...input, personIds: [A1]}, {action: 'merge', personIds: [A1, B1]}, {action: 'undo', personId: A1}, {action: 'undo', personId: A1, revision: 1, mergeId: ''}]) {
    const answer = await c.preview(A1, bad);
    assert.deepEqual([answer.status, answer.body.error], [400, 'person_owner_input_invalid'], JSON.stringify(bad));
  }
  assert.equal((await c.call({personId: A1, ownerLedger: false})).status, 400);
  assert.equal((await c.call({personId: A1, ownerLedger: true, extra: 1})).status, 400);
  assert.equal((await c.confirm(A1, input, 'zz')).body.error, 'person_preview_digest_invalid');
  // legacy mode refuses typed and writes nothing
  exec(file, "UPDATE canonical_person_authority SET mode='legacy', generation=generation+1 WHERE id=1;");
  const legacy = await c.preview(A1, input);
  assert.deepEqual([legacy.status, legacy.body.error], [409, 'person_authority_legacy']);
}

// ---- 3. typed refusals in the answers: stale, unproven, undo_not_exact with every blocker, unit bound, conflict ----
if (on(3)) {
  const file = await mergeWorld({index: true});
  const c = client(file);
  const input = c.mergeInput([A1, B1]);
  const shown = await c.preview(A1, input);
  exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
  const stale = await c.preview(A1, input);
  assert.deepEqual([stale.status, stale.body.error], [409, 'person_owner_decision_stale'], 'a moved Person is never refreshed');
  assert.deepEqual([(await c.confirm(A1, input, shown.body.preview.digest)).status, (await c.confirm(A1, input, shown.body.preview.digest)).body.error], [409, 'person_owner_decision_stale']);
  assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
  assert.equal(linksOf(file).length, 0, 'a refusal before the first step writes no evidence');
  // a confirmation under a digest that is not the preview's is refused before any write, merge and undo alike
  {
    const wrong = await c.confirm(A1, c.mergeInput([A1, B1]), 'f'.repeat(64));
    assert.deepEqual([wrong.status, wrong.body.error], [409, 'person_preview_digest_mismatch']);
    assert.equal(linksOf(file).length, 0);
    assert.equal(decisionsOf(file).length, 0);
  }
  // two distinct native TMDB keys are never one human
  const unproven = await c.preview(A1, c.mergeInput([A1, 'person:tmdb_actor/300']));
  assert.deepEqual([unproven.status, unproven.body.error], [409, 'person_merge_unproven']);
  // undo_not_exact: the typed blockers travel in the answer
  const fresh = await mergeWorld({index: true});
  const d = client(fresh);
  const { shown: s2 } = await flow(d, A1, d.mergeInput([A1, B1]));
  const mergeId = 'owner:' + s2.body.preview.commandId;
  exec(fresh, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:legacy-gone','legacy-gone',1,'${AT}'); INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:legacy-gone',${q(A1)},'${AT}');`);
  const refused = await d.preview(A1, d.undoInput(A1, mergeId));
  assert.deepEqual([refused.status, refused.body.error], [409, 'undo_not_exact']);
  assert.deepEqual(refused.body.blockers.map(item => [item.code, item.from, item.reason]), [['redirect_not_derivable', 'person:legacy-gone', 'absent']]);
  assert.equal((await d.preview(A1, d.undoInput(A1, 'owner:nope'))).body.blockers[0].code, 'merge_missing');
  exec(fresh, "DELETE FROM person_redirect WHERE from_id='person:legacy-gone'; DELETE FROM person WHERE id='person:legacy-gone';");
  {
    const before = JSON.stringify(rows(fresh, 'SELECT * FROM person_merge'));
    const wrong = await d.confirm(A1, d.undoInput(A1, mergeId), 'f'.repeat(64));
    assert.deepEqual([wrong.status, wrong.body.error], [409, 'person_preview_digest_mismatch']);
    assert.equal(JSON.stringify(rows(fresh, 'SELECT * FROM person_merge')), before, 'a wrong digest reverts nothing');
  }
  exec(fresh, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:legacy-gone','legacy-gone',1,'${AT}'); INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:legacy-gone',${q(A1)},'${AT}');`);
  assert.equal((await d.preview(A1, d.undoInput(B1, mergeId))).status, 400, 'the path Person must be the survivor named');
  // a surviving cross-group same link conflicts, with the links in the answer
  const e = await mergeWorld({index: true});
  const f = client(e);
  const { shown: s3 } = await flow(f, A1, f.mergeInput([A1, B1]));
  exec(e, `UPDATE owner_review_entry SET payload_json=json_set(payload_json,'$.roleLinks[#]',json('{"id":"${B1}","reason":"owner_same_person"}')) WHERE kind='person' AND source_key=${q(A1)};`);
  const conflict = await f.preview(A1, f.undoInput(A1, 'owner:' + s3.body.preview.commandId));
  assert.deepEqual([conflict.status, conflict.body.error], [409, 'person_owner_decision_conflict']);
  assert.ok(Array.isArray(conflict.body.conflict));
  // unit bound
  const big = await mergeWorld({index: true});
  const ids = Array.from({length: 18}, (_, k) => 'person:role/heavy-' + String(k).padStart(2, '0'));
  let sql = '';
  for (const [k, id] of ids.entries()) sql += `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(AT)});INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(id)},${q(id)},'role',${q(AT)},${q(AT)});INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ` + Array.from({length: 420}, (_, j) => `(${q(id)},${q(id)},'name',${q('Heavy' + k + 'n' + String(j).padStart(3, '0') + ' ' + 'x'.repeat(90))},'role','credit','${AT}')`).join(',') + ';';
  exec(big, sql);
  const g = client(big);
  const bound = await g.preview(A1, g.mergeInput([A1, ...ids]));
  assert.deepEqual([bound.status, bound.body.error], [409, 'person_owner_unit_bound']);
  assert.equal(bound.body.bound.state, 'checked');
  assert.equal(rows(big, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
}

// ---- 4. partial failures: evidence written but merge refused; revoke done but revert refused. A retry on the ORIGINAL digest ----
if (on(4)) {
  const racing = (file, c, when, act) => { let fired = false; const real = c.h.env.DB; c.h.env.DB = d1Standin(file, {onBatch: async list => { if (fired || !list.some(item => when.test(item.text))) return; fired = true; await act(); }}); return {fired: () => fired, restore: () => { c.h.env.DB = real; }}; };
  const holdSecond = (file, c) => { let seen = 0, held = false; const real = c.h.env.DB; c.h.env.DB = d1Standin(file, {onBatch: async list => { if (held || !list.some(item => /owner_review/.test(item.text))) return; seen += 1; if (seen === 2) { held = true; exec(file, "UPDATE owner_review_authority SET writes='held' WHERE id=1;"); } }}); return {held: () => held, restore: () => { c.h.env.DB = real; exec(file, "UPDATE owner_review_authority SET writes='open' WHERE id=1;"); }}; };
  // a. DETERMINISTIC refusal of the merge step: the evidence this call wrote is removed and reported
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    const race = racing(file, c, /INSERT INTO person_merge \(/, async () => exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`));
    const failed = await c.confirm(A1, input, shown.body.preview.digest);
    race.restore();
    assert.equal(race.fired(), true);
    assert.equal(failed.status, 409, JSON.stringify(failed.body));
    assert.deepEqual(failed.body.progress, {evidenceWritten: true, decisionRegistered: true, evidenceRemoved: true}, 'the answer says which steps were written and that the evidence was taken back');
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0, 'the merge did not happen');
    assert.deepEqual(linksOf(file), [], 'no orphan evidence is left');
    assert.equal(decisionsOf(file).every(item => item.revoked === true), true, 'the registered decision is history and authorizes nothing');
    const fresh = await c.preview(A1, c.mergeInput([A1, B1]));
    assert.equal(fresh.status, 200, 'a fresh preview of the moved Persons works');
  }
  // b. TRANSIENT refusal after the evidence (the decision cannot be registered: owner-review writes held): the evidence stays, the retry on the ORIGINAL digest completes
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    const hold = holdSecond(file, c);
    const failed = await c.confirm(A1, input, shown.body.preview.digest);
    assert.equal(hold.held(), true);
    assert.deepEqual([failed.status, failed.body.error], [409, 'person_owner_registration_version_conflict'], JSON.stringify(failed.body));
    assert.deepEqual(failed.body.progress, {evidenceWritten: true, decisionRegistered: false, evidenceRemoved: false}, 'a transient failure keeps the evidence for the retry');
    hold.restore();
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
    assert.equal(linksOf(file).length, 1);
    const retry = await c.confirm(A1, input, shown.body.preview.digest);
    assert.deepEqual([retry.status, retry.body.result.state], [200, 'applied'], 'the retry with the original digest resumes: ' + JSON.stringify(retry.body));
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 1);
    assert.equal(linksOf(file).length, 1, 'one link, never two');
  }
  // b2. a storage failure INSIDE the merge batch: the outcome of that write is unknown to the receipts, the answer is typed and the evidence is kept; a retry never writes twice
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    const race = racing(file, c, /INSERT INTO person_merge \(/, async () => { throw Object.assign(new Error('storage'), {code: 'film_person_unavailable'}); });
    const failed = await c.confirm(A1, input, shown.body.preview.digest);
    race.restore();
    assert.equal(race.fired(), true);
    assert.equal(failed.body.progress.evidenceWritten, true);
    assert.equal(failed.body.progress.evidenceRemoved, false, 'an unavailable store keeps the evidence');
    const retry = await c.confirm(A1, input, shown.body.preview.digest);
    assert.ok(['applied', 'unknown', 'replayed'].includes(retry.body.result.state), JSON.stringify(retry.body));
    assert.ok(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n <= 1 && linksOf(file).length === 1, 'never a second merge, never a second link');
  }
  // c. the undo: revoke done, revert refused (transient): the merge stays in force, the retry on the ORIGINAL digest completes
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const before = content(file);
    const { shown: s1 } = await flow(c, A1, c.mergeInput([A1, B1]));
    const undo = c.undoInput(A1, 'owner:' + s1.body.preview.commandId);
    const shown = await c.preview(A1, undo);
    const hold = holdSecond(file, c);
    const failed = await c.confirm(A1, undo, shown.body.preview.digest);
    hold.restore();
    assert.equal(hold.held(), true);
    assert.equal(failed.body.progress.revoked, true);
    assert.equal(rows(file, "SELECT reverted_by FROM person_merge WHERE kind='merge'")[0].reverted_by, null, 'the merge stays in force');
    assert.deepEqual(linksOf(file), [], 'only its evidence is revoked');
    const again = await c.preview(A1, c.undoInput(A1, 'owner:' + s1.body.preview.commandId));
    assert.equal(again.body.preview.digest, shown.body.preview.digest, 'the digest did not move with the revoke');
    assert.equal(again.body.preview.effects.ownerEvidence.alreadyRevoked, true);
    const retry = await c.confirm(A1, undo, shown.body.preview.digest);
    assert.deepEqual([retry.status, retry.body.result.state], [200, 'applied'], JSON.stringify(retry.body));
    assert.deepEqual(content(file), before);
  }
  // d. DETERMINISTIC refusal of the undo (a record-level write between preview and confirm): stale, merge still in force, nothing half done beyond the revoke
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const { shown: s1 } = await flow(c, A1, c.mergeInput([A1, B1]));
    const undo = c.undoInput(A1, 'owner:' + s1.body.preview.commandId);
    const shown = await c.preview(A1, undo);
    exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`);
    const failed = await c.confirm(A1, undo, shown.body.preview.digest);
    assert.equal(failed.status, 409);
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 1, 'nothing reverted');
    assert.equal(failed.body.progress === undefined || failed.body.progress.revoked !== true, true, 'a refusal before the first step reports no step');
    assert.equal(linksOf(file).length, 1, 'the evidence was not touched');
  }
  // g. M1: after a rolled-back deterministic refusal the SAME input (revisions unchanged) previews AND confirms again: the rollback revoked the decision, so the retry is a fresh attempt (a fresh command id and evidence tags), never "unproven forever"
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    // three CONSECUTIVE rolled-back deterministic refusals: the attempt counter advances every time (base, .r1, .r2, .r3), and every older digest stays dead
    const digests = [shown.body.preview.digest], ids = [shown.body.preview.commandId];
    assert.match(ids[0], /^oc-[0-9a-f]{40}$/, 'the first attempt carries the base id');
    for (let round = 1; round <= 3; round += 1) {
      const race = racing(file, c, /INSERT INTO person_merge \(/, async () => exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`));
      const failed = await c.confirm(A1, input, digests[round - 1]);
      race.restore();
      assert.equal(failed.body.progress.evidenceRemoved, true, 'round ' + round);
      exec(file, `UPDATE canonical_revision SET revision=revision-1 WHERE kind='person' AND id=${q(B1)};`);
      const again = await c.preview(A1, input);
      assert.equal(again.status, 200);
      ids.push(again.body.preview.commandId);
      digests.push(again.body.preview.digest);
      assert.equal(ids[round], ids[0] + '.r' + round, 'round ' + round + ': the attempt id advances by exactly one');
      assert.equal(new Set(ids).size, ids.length, 'every attempt id is fresh');
      // the digest of EVERY older attempt confirms nothing any more (replay safety)
      for (let older = 0; older < round; older += 1) {
        const old = await c.confirm(A1, input, digests[older]);
        assert.deepEqual([old.status, old.body.error], [409, 'person_preview_digest_mismatch'], 'round ' + round + ' older digest ' + older);
      }
      assert.equal(linksOf(file).length, 0);
    }
    const again = {body: {preview: {digest: digests[3]}}};
    const ok = await c.confirm(A1, input, again.body.preview.digest);
    assert.deepEqual([ok.status, ok.body.result.state], [200, 'applied'], JSON.stringify(ok.body));
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 1);
    const replay = await c.confirm(A1, input, again.body.preview.digest);
    assert.equal(replay.body.result.state, 'replayed', 'replay of the applied attempt');
    assert.equal(linksOf(file).length, 1);
  }
  // e. evidence that was ALREADY stored (an earlier transient attempt) is never taken back by a later deterministic refusal
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    const hold = holdSecond(file, c);
    await c.confirm(A1, input, shown.body.preview.digest);
    hold.restore();
    assert.equal(linksOf(file).length, 1);
    const race = racing(file, c, /INSERT INTO person_merge \(/, async () => exec(file, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`));
    const failed = await c.confirm(A1, input, shown.body.preview.digest);
    race.restore();
    assert.equal(race.fired(), true);
    assert.equal(failed.status, 409, JSON.stringify(failed.body));
    assert.equal(linksOf(file).length, 1, 'evidence stored before this call stays');
    assert.equal(failed.body.progress.evidenceRemoved, false);
  }
  // f. the evidence step itself refused (owner-review writes held before the first write): typed, nothing written, no later step runs
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    exec(file, "UPDATE owner_review_authority SET writes='held' WHERE id=1;");
    const failed = await c.confirm(A1, input, shown.body.preview.digest);
    exec(file, "UPDATE owner_review_authority SET writes='open' WHERE id=1;");
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    assert.equal(failed.body.error, 'person_owner_writes_held');
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
    assert.equal(decisionsOf(file).length, 0, 'no decision is registered after a refused evidence step');
    assert.equal(linksOf(file).length, 0);
  }
}

// ---- 6. review hardening: the digest binds what the owner saw (foreign evidence, moved records, outside claims), two tabs, held store, replay and stored-digest checks, the ledger gate ----
if (on(6)) {
  const racing = (file, c, when, act) => { let fired = false; const real = c.h.env.DB; c.h.env.DB = d1Standin(file, {onBatch: async list => { if (fired || !list.some(item => when.test(item.text))) return; fired = true; await act(); }}); return {fired: () => fired, restore: () => { c.h.env.DB = real; }}; };
  // a. M2: a FOREIGN same link added after the preview refuses the confirmation (and the undo is not made conflicting)
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    const link = await recordOwnerSameLinks(writeEnv(file), {decisionId: 'foreign-1', links: [[A1, B1]], at: AT});
    assert.equal(link.ok, true, JSON.stringify(link));
    const refused = await c.confirm(A1, input, shown.body.preview.digest);
    assert.deepEqual([refused.status, refused.body.error], [409, 'person_preview_digest_mismatch'], 'evidence the owner never saw is not merged over');
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
    assert.equal(decisionsOf(file).length, 0);
    const again = await c.preview(A1, input);
    assert.notEqual(again.body.preview.digest, shown.body.preview.digest);
    assert.deepEqual(again.body.preview.effects.foreignSame, [[A1, B1]], 'the preview shows the foreign link');
  }
  // b. M3: the digest binds the effects: a record that joined a Person after the preview (no revision bump) and a key row of a record OUTSIDE the merge change it
  for (const [name, sql] of [
    ['a key row of a moved record', `INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('${B1}','${B1}','wikidata','Q4242',1,0,'test','external_ids','${AT}');`],
  ]) {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    exec(file, sql);
    const refused = await c.confirm(A1, input, shown.body.preview.digest);
    assert.deepEqual([refused.status, refused.body.error], [409, 'person_preview_digest_mismatch'], name);
    assert.equal(rows(file, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0, name);
    assert.equal(linksOf(file).length, 0, name);
  }
  // c. M3: two tabs. A concurrent tab writes the evidence between this call's preview and its evidence batch: the owner-review generation fence refuses this call (transient), it reports that IT wrote nothing, and the other tab's evidence is never revoked; the retry sees the evidence as stored and resumes on the original digest
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    let tab2 = false;
    const real = c.h.env.DB;
    c.h.env.DB = d1Standin(file, {onBatch: async list => {
      if (!tab2 && list.some(item => /owner_review/.test(item.text))) { tab2 = true; const other = await recordOwnerSameLinks(writeEnv(file), {decisionId: shown.body.preview.commandId, links: shown.body.preview.effects.evidence.links, at: AT}); assert.equal(other.ok, true); }
    }});
    const failed = await c.confirm(A1, input, shown.body.preview.digest);
    c.h.env.DB = real;
    assert.equal(tab2, true);
    assert.equal(failed.status, 409, JSON.stringify(failed.body));
    assert.equal(failed.body.progress.evidenceWritten, false, 'the evidence was written by the other tab');
    assert.equal(failed.body.progress.evidenceRemoved, false);
    assert.equal(linksOf(file).length, 1, "the other tab's evidence is not revoked");
    const retry = await c.confirm(A1, input, shown.body.preview.digest);
    assert.equal(retry.body.result.state, 'applied', JSON.stringify(retry.body));
    assert.equal(linksOf(file).length, 1);
    // and the other order: the other tab's evidence is stored when this call previews; a deterministic refusal after it never revokes it
    const file2 = await mergeWorld({index: true});
    const c2 = client(file2);
    const input2 = c2.mergeInput([A1, B1]);
    const first = await c2.preview(A1, input2);
    await recordOwnerSameLinks(writeEnv(file2), {decisionId: first.body.preview.commandId, links: first.body.preview.effects.evidence.links, at: AT});
    const race = racing(file2, c2, /INSERT INTO person_merge \(/, async () => exec(file2, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=${q(B1)};`));
    const failed2 = await c2.confirm(A1, input2, first.body.preview.digest);
    race.restore();
    assert.equal(failed2.status, 409, JSON.stringify(failed2.body));
    assert.equal(linksOf(file2).length, 1, "the other tab's evidence stays");
    assert.equal(failed2.body.progress.evidenceRemoved, false);
  }
  // d. M3: a HELD catalogue store (film_person_held) is transient: the evidence stays; the stored registered decision is resumed on retry and a retry never answers "replayed" for a merge that was not applied
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const input = c.mergeInput([A1, B1]);
    const shown = await c.preview(A1, input);
    // the Person catalogue marker is held after the decision was registered: the merge writer refuses `film_person_held` before it writes
    let seen = 0;
    const real = c.h.env.DB;
    c.h.env.DB = d1Standin(file, {onBatch: async list => { if (list.some(item => /owner_review/.test(item.text))) { seen += 1; if (seen === 2) exec(file, "UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1;"); } }});
    const failed = await c.confirm(A1, input, shown.body.preview.digest);
    c.h.env.DB = real;
    exec(file, "UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1;");
    assert.equal(failed.body.error, 'film_person_held', JSON.stringify(failed.body));
    assert.equal(failed.body.progress.evidenceRemoved, false, JSON.stringify(failed.body));
    assert.equal(linksOf(file).length, 1, 'a held store keeps the evidence');
    assert.equal(decisionsOf(file).filter(item => item.revoked !== true).length, 1, 'the decision stays registered');
    const retry = await c.confirm(A1, input, shown.body.preview.digest);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.ok(['applied', 'unknown'].includes(retry.body.result.state), 'a registered but unapplied decision is applied (or unknown after the in-batch error), never replayed: ' + retry.body.result.state);
    // e. the stored decision carries the digest it was registered under: another valid digest of the SAME command is refused (here a registered-but-unapplied decision, then a foreign link moves the digest)
    const file2 = await mergeWorld({index: true});
    const c2 = client(file2);
    const input2 = c2.mergeInput([A1, B1]);
    const first = await c2.preview(A1, input2);
    const race2 = racing(file2, c2, /INSERT INTO person_merge \(/, async () => { throw Object.assign(new Error('held'), {code: 'film_person_held'}); });
    await c2.confirm(A1, input2, first.body.preview.digest);
    race2.restore();
    await recordOwnerSameLinks(writeEnv(file2), {decisionId: 'foreign-2', links: [[A1, B1]], at: AT});
    const second = await c2.preview(A1, input2);
    assert.notEqual(second.body.preview.digest, first.body.preview.digest);
    const mismatch = await c2.confirm(A1, input2, second.body.preview.digest);
    assert.deepEqual([mismatch.status, mismatch.body.error], [409, 'person_preview_digest_mismatch'], 'the registered digest is the only one that confirms');
    assert.equal(rows(file2, 'SELECT COUNT(*) n FROM person_merge')[0].n, 0);
  }
  // f. the undo: a registered-but-unapplied undo is applied on retry, never answered "replayed"
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    const before = content(file);
    const { shown: s1 } = await flow(c, A1, c.mergeInput([A1, B1]));
    const undo = c.undoInput(A1, 'owner:' + s1.body.preview.commandId);
    const shown = await c.preview(A1, undo);
    const race = racing(file, c, /INSERT INTO person_merge \(/, async () => { throw Object.assign(new Error('held'), {code: 'film_person_held'}); });
    const failed = await c.confirm(A1, undo, shown.body.preview.digest);
    race.restore();
    assert.equal(race.fired(), true);
    assert.equal(failed.body.progress.revoked, true);
    const retry = await c.confirm(A1, undo, shown.body.preview.digest);
    assert.ok(['applied', 'unknown'].includes(retry.body.result.state), JSON.stringify(retry.body));
    assert.notEqual(retry.body.result.state, 'replayed');
  }
  // g. the ledger is gated like every command: legacy mode refuses it
  {
    const file = await mergeWorld({index: true});
    const c = client(file);
    exec(file, "UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1;");
    const refused = await c.ledger(A1);
    assert.deepEqual([refused.status, refused.body.error], [409, 'person_authority_legacy']);
    const bad = await c.call({personId: 'not-a-person-id', ownerLedger: true});
    assert.equal(bad.status, 400);
  }
}

// ---- 5. the Person Enrichment writes are untouched: S6a commands still work beside merge and undo ----
if (on(5)) {
  const file = await mergeWorld({index: true});
  const c = client(file);
  const { done } = await flow(c, A1, {action: 'prefer', personId: A1, revision: rev(file, A1), value: 'Анна Первая'});
  assert.equal(done.body.result.state, 'applied');
}
console.log('admin-person-merge-route: ok' + (only ? ' (sections ' + [...only].join(',') + ')' : ''));
