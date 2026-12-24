// AIR-982 S6b-1: mutation check of the safety-critical rules of the owner merge and undo (writers, owner-review revoke, decision shapes, registration, previews), in the pattern of tests/person-owner-preview-mutation.mjs.
// Each mutant is a copy of ONE module with ONE rule removed; tests/canonical-person-owner-merge.mjs must FAIL on it. A resolve hook (tests/support/mutant-hooks.mjs) makes the mutant the module every importer in the process uses.
// The mutants live OUTSIDE the repository tree (a temporary directory, removed afterwards). [file, name, text, replacement, the sections that must kill it]
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const M = 'src/canonical-person-membership.js', O = 'src/canonical-person-owner.js', R = 'src/owner-review-d1.js', G = 'src/canonical-person-owner-registration.js', P = 'src/canonical-person-owner-preview.js', X = 'src/canonical-person-owner-merge.js', C = 'src/canonical-person-owner-commands.js';
const LEDGER_LAYER = () => { const lines = fs.readFileSync(M, 'utf8').split('\n'); const from = lines.findIndex(line => line.startsWith("  statements.push(assertion(\"EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND kind='merge' AND reverted_by IS NULL")); const to = lines.findIndex(line => line.startsWith("  statements.push(['INSERT INTO person_merge (merge_id,parent_merge_id,kind,survivor_person_id,basis,evidence_digest,at) VALUES (?,?,?,?,?,?,?)', [splitId, reverts")); return lines.slice(from, to).join('\n') + '\n'; };
const MUTANTS = [
  // -- previews --
  [X, 'the merge preview writes (a revision bump)', "  const read = await previewMerge(env, {personIds: input.personIds});", "  await db.prepare(\"UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=?\").bind(input.personIds[0]).run();\n  const read = await previewMerge(env, {personIds: input.personIds});", '2'],
  [X, 'the undo preview writes (a revision bump)', "  const read = await previewRevert(env, {personId: input.personId, reverts: input.mergeId});\n  // the owner", "  await db.prepare(\"UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=?\").bind(input.personId).run();\n  const read = await previewRevert(env, {personId: input.personId, reverts: input.mergeId});\n  // the owner", '2'],
  [X, 'the merge digest binds nothing', "return {...body, digest: await digestOf(bound4digest)};\n}\nconst sortedLinks", "return {...body, digest: await digestOf({contract: OWNER_PREVIEW_CONTRACT})};\n}\nconst sortedLinks", '2'],
  [X, 'the undo digest ignores the pins', "const body = {contract: OWNER_PREVIEW_CONTRACT, action: 'undo', commandId: id, input, pins, effects, bound, overlay: null, confirmable: true};", "const body = {contract: OWNER_PREVIEW_CONTRACT, action: 'undo', commandId: id, input, pins: {}, effects: {...effects, restored: []}, bound, overlay: null, confirmable: true};", '2'],
  [X, 'the undo digest binds the owner-review generation', "ownerEvidence: {decisionId}}};", "ownerEvidence: {decisionId, generation: snapshot.generation}}};", '2'],
  [X, 'the merge confirmation does not check the preview attempt id', "  if (preview.commandId !== id) throw failed('person_preview_digest_mismatch');\n", "", '14'],
  [X, 'the undo unit bound is never measured', "  const bound = checkUnitBound(read.index ? read.index.statements : null, read.index ? read.index.units : 0);\n  const pins = {...read.revisions};", "  const bound = {state: 'inert', units: 0};\n  const pins = {...read.revisions};", '12'],
  [X, 'a stale merge revision is accepted', "if (pins[personId] !== input.revisions[personId]) throw failed('person_owner_decision_stale');", "", '2'],
  [X, 'a stale undo revision is accepted', "if (holder !== input.revision) throw failed('person_owner_decision_stale');", "", '2'],
  [X, 'the merge unit bound is never measured', "const bound = checkUnitBound(read.index ? read.index.statements : null, read.index ? read.index.units : 0);\n  const effects = {\n    survivor,", "const bound = {state: 'inert', units: 0};\n  const effects = {\n    survivor,", '12'],
  [X, 'a foreign same link does not refuse the undo preview', "if (foreign.length) {", "if (false) {", '7'],
  [X, 'the merge input accepts unknown fields', "  only(raw, ['action', 'personIds', 'revisions']);", "", '2'],
  // -- decision shapes and the revoke marker --
  [O, 'a revoked decision still authorizes', "if (!d || d.revoked || !match(d)) throw failed(DECISION_UNPROVEN);", "if (!d || !match(d)) throw failed(DECISION_UNPROVEN);", '1'],
  [O, 'the revoked marker is dropped from the decision shape', "...preview, ...revoked};\n  }\n  // The decided Person", "...preview};\n  }\n  // The decided Person", '1'],
  [O, 'a merge decision does not require one revision per Person', "if (keys.length !== ids.length || keys.some((key, index) => key !== ids[index])) throw failed(OWNER_UNAVAILABLE);", "", '1'],
  [O, 'a revoked decision is a conflict', "    if (d.revoked) continue;\n", "", '1'],
  [O, 'an undo decision may pin the survivor as a restored id', "|| ids.includes(entry.personId)) throw failed(OWNER_UNAVAILABLE);\n      return {id: entry.id, action: 'detach'", ") throw failed(OWNER_UNAVAILABLE);\n      return {id: entry.id, action: 'detach'", '1'],
  [R, 'the revoke does not mark the decision revoked', "{...item,revoked:true,revokedAt:at}", "item", '4,6,10'],
  [R, 'the revoke removes every link of the pair, not the decision\'s', "link&&link.reason===reason)){next={...next,roleLinks:entry.roleLinks.filter(link=>!(link&&link.reason===reason))}", "link&&link.reason===reason)){next={...next,roleLinks:entry.roleLinks.filter(link=>!(link&&link.id===entry.roleLinks.find(x=>x.reason===reason).id))}", '10'],
  [R, 'the revoke is never idempotent', "return changed?document:null;\n });\n}\n\n", "return document;\n });\n}\n\n", '6,10'],
  [R, 'the evidence writer stores no decision tag', "list=entry.roleLinks??[];\n   if(list.some(link=>link&&link.id===to&&link.reason===reason))continue;\n   document.people[from]={...entry,roleLinks:[...list,{id:to,at,reason}]};", "list=entry.roleLinks??[];\n   if(list.some(link=>link&&link.id===to&&link.reason===reason))continue;\n   document.people[from]={...entry,roleLinks:[...list,{id:to,at,reason:'owner_same_person'}]};", '3,10'],
  [R, 'the revoke ignores the writer being held', "if(snap.writes!=='open')return {ok:false,reason:'writes_held'};\n const next=mutate", "const next=mutate", '10'],
  // -- registration --
  [G, 'the undo registration exempts surviving same links', "if (across.length) {", "if (false) {", '7'],
  [G, 'the undo registration skips the ledger exactness check', "const read = await previewRevert(env, {personId: decision.personId, reverts: decision.reverts});", "const read = {recordIds: decision.recordIds, revisions: {...decision.revisions, [decision.personId]: decision.revision}, restored: Object.keys(decision.revisions), survivorRecords: [], homeOf: {}};", '7'],
  [G, 'the undo registration does not compare the pinned revisions', "|| read.restored.some(id => decision.revisions[id] !== read.revisions[id])) throw failed('person_owner_decision_stale');", ") throw failed('person_owner_decision_stale');", '5'],
  [G, 'the merge registration does not need the stored evidence', "{personIds: decision.personIds, stored: true}", "{personIds: decision.personIds, stored: false}", '10'],
  [G, 'the merge registration accepts a stale revision', "if ((await currentRevision(db, id)) !== decision.revisions[id]) throw failed('person_owner_decision_stale');", "", '10'],
  // -- the writers --
  [M, 'the merge batch does not pin the owner snapshot', "if (read.owner) statements.push(...ownerSnapshotStatements(read.owner.snapshot, assertion));", "", '11'],
  [M, 'the merge does not fence the revisions the decision pinned', "const entities = owner ? ids.map(id => ({kind: 'person', id, expected: owner.decision.revisions[id]})) : expectedOf(input, ids);", "const entities = owner ? [] : expectedOf(input, ids);", '11'],
  [M, 'the merge accepts any survivor the decision names', "if (owner && owner.decision.survivorId !== survivor) throw failed('film_person_precondition');", "", '6'],
  [M, 'an owner decision is accepted under another basis', "if (owner && basis !== OWNER_MERGE_BASIS) throw failed('film_person_invalid');", "", '6'],
  [M, 'the caller may supply the merge id of an owner command', " || input.mergeId !== undefined || input.personIds !== undefined || input.chained !== undefined || input.reverts !== undefined) throw failed('film_person_invalid');", ") throw failed('film_person_invalid');", '6'],
  [M, 'the undo does not fence the restored revisions', "...plan.restored.map(id => ({kind: 'person', id, expected: pinned[id]}))];", "];", '5,11'],
  [M, 'the undo does not pin the owner snapshot', "  statements.push(...owner.pins(assertion));\n  statements.push(parentGuard([person], reverts)", "  statements.push(parentGuard([person], reverts)", '11'],
  [M, 'the undo has no parent guard', "statements.push(parentGuard([person], reverts), ...guards, ...identityFence([person], identity), ...filmFence(identity.films));", "statements.push(...guards, ...identityFence([person], identity), ...filmFence(identity.films));", '11'],
  [M, 'the undo does not fence ledger descendants', " AND NOT EXISTS (SELECT 1 FROM person_merge WHERE parent_merge_id=?)\", [reverts, person, reverts]));", "\", [reverts, person]));", '11'],
  [M, 'the undo does not fence the redirects accounted for', "statements.push(assertion(\"(SELECT COUNT(*) FROM person_redirect WHERE to_person_id=?)=? AND", "statements.push(assertion(\"1=1 OR (SELECT COUNT(*) FROM person_redirect WHERE to_person_id=?)=? AND", '11'],
  [M, 'the undo does not restore the prior redirect', "for (const item of plan.repoint) statements.push(['UPDATE person_redirect SET to_person_id=? WHERE from_id=? AND to_person_id=?', [item.to, item.from, person]]);", "", '8'],
  [M, 'the undo keeps the redirect of a restored id', "statements.push(['DELETE FROM person_redirect WHERE from_id IN (' + marks(plan.restored) + ') AND to_person_id=?', [...plan.restored, person]]);", "", '3,4'],
  [M, 'the undo does not mark the merge reverted', "statements.push(['UPDATE person_merge SET reverted_by=? WHERE merge_id=? AND reverted_by IS NULL', [splitId, reverts]]);\n  statements.push(assertion('EXISTS (SELECT 1 FROM person_merge WHERE merge_id=? AND reverted_by=?)', [reverts, splitId]));\n  statements.push(['DELETE FROM person_key_claim WHERE person_id=?', [person]]);\n  const tables", "statements.push(['DELETE FROM person_key_claim WHERE person_id=?', [person]]);\n  const tables", '4,7'],
  [M, 'the undo does not restore the claims', "  statements.push(...claimsOfKeys(keysOfPersonsSql(all.length), keyParamsOf(all), all));\n  const movedFilms = await movingCreditFilms(db, movingRecords);\n  statements.push(...movingCreditFilmStatements(fenced.assertSql, {recordIds: movingRecords, films: movedFilms, at}));\n  for (const id of all) statements.push([fenced.BUMP, ['person', id, at]]);\n  const index = await planMembershipSearchIndex(db, all,", "  const movedFilms = await movingCreditFilms(db, movingRecords);\n  statements.push(...movingCreditFilmStatements(fenced.assertSql, {recordIds: movingRecords, films: movedFilms, at}));\n  for (const id of all) statements.push([fenced.BUMP, ['person', id, at]]);\n  const index = await planMembershipSearchIndex(db, all,", '4'],
  [M, 'the undo rewrites no search unit', "const index = await planMembershipSearchIndex(db, all, plan.groups.map(group => [group.personId, group.recordIds]));\n  await commit(env, gate, statements, entities, tail, movedFilms.map(film => ({kind: 'film', id: film.id, expected: film.revision})), index ? index.statements : []);\n  return {splitId, personId: person, restored", "const index = null;\n  await commit(env, gate, statements, entities, tail, movedFilms.map(film => ({kind: 'film', id: film.id, expected: film.revision})), index ? index.statements : []);\n  return {splitId, personId: person, restored", '4'],
  [M, 'the undo bumps no revision', "for (const id of all) statements.push([fenced.BUMP, ['person', id, at]]);\n  const index = await planMembershipSearchIndex(db, all,", "const index = await planMembershipSearchIndex(db, all,", '4,5'],
  // -- the complete refusal set --
  [M, 'undo_not_exact: a non-merge row is accepted', "if (merge.kind !== 'merge') blockers.push({code: 'not_a_merge', kind: merge.kind});", "", '7'],
  [M, 'undo_not_exact: an already reverted merge is accepted', "if (merge.reverted_by !== null) blockers.push({code: 'already_reverted', revertedBy: merge.reverted_by});", "", '7'],
  [M, 'undo_not_exact: another survivor is accepted', "if (merge.survivor_person_id !== person) blockers.push({code: 'survivor_mismatch', survivor: merge.survivor_person_id});", "", '7'],
  [M, 'undo_not_exact: a redirected survivor is accepted', "if (await one(db, 'SELECT 1 AS x FROM person_redirect WHERE from_id=?', [person])) return {blockers: [{code: 'survivor_redirected'}], merge, members, restored, groups};", "", '7'],
  [M, 'undo_not_exact: a member that left the survivor is accepted', "for (const row of members) if (holders.get(row.record_id) !== person) blockers.push({code: 'member_moved', recordId: row.record_id, holder: holders.get(row.record_id) ?? null});", "", '7'],
  [M, 'undo_not_exact: a ledger descendant is accepted', "if (newest !== reverts || descendants.length) blockers.push({code: 'later_operation', newest, descendants: descendants.map(row => ({mergeId: row.merge_id, kind: row.kind}))});", "", '7'],
  [M, 'undo_not_exact: a restored id in a wrong state is accepted', "if (!exists || held !== 0 || !redirectOf.has(id)) blockers.push(", "if (false) blockers.push(", '7'],
  [M, 'undo_not_exact: a spanning Person fact is accepted', "if (spanned.length > 1) blockers.push({code: 'fact_spans_groups'", "if (false) blockers.push({code: 'fact_spans_groups'", '7'],
  [M, 'undo_not_exact: an underivable redirect is accepted', "else blockers.push({code: 'redirect_not_derivable', from: row.from_id, reason:", "else if (false) blockers.push({code: 'redirect_not_derivable', from: row.from_id, reason:", '7,8'],
  [M, 'undo_not_exact: a different separate set is accepted', "if (separate.length !== memberIds.length || separate.some((id, index) => id !== memberIds[index])) throw undoNotExact([{code: 'separate_differs'}]);", "", '11'],
  [M, 'undo_not_exact: a different restore set is accepted', "if (pinnedIds.length !== plan.restored.length || pinnedIds.some((id, index) => id !== plan.restored[index])) throw undoNotExact(", "if (false) throw undoNotExact(", '11'],
  [M, 'undo rule 3: a redirect kept to the survivor is treated as underivable', "if (target === person) keep.push({from: row.from_id, to: person});", "if (false) keep.push({from: row.from_id, to: person});", '8'],
  // the ledger-state assertions of the revert batch (exact member rows, survivor records, restored ids, redirect accounting, Person facts, the merge unfinished with no descendant) are overlapping layers: single assertions are covered by a neighbour (the
  // survivor revision, the identity fence, the parent guard), so the whole LAYER is mutated; a batch without it must be refused by the tests
  [M, 'the undo batch carries no ledger-state assertions', LEDGER_LAYER(), "", '11'],
  [M, 'the undo batch carries no parent guard and no ledger-state assertions', "statements.push(parentGuard([person], reverts), ...guards, ...identityFence([person], identity), ...filmFence(identity.films));\n" + LEDGER_LAYER(), "statements.push(...guards, ...identityFence([person], identity), ...filmFence(identity.films));\n", '11'],
  [R, 'an invalid evidence input is a silent no-op again', "||from===to)return false;", "||from===to)return null;", '13'],
  [R, 'the revoke removes any owner_merge link, not the decision\'s', "entry.roleLinks.some(link=>link&&link.reason===reason)){next={...next,roleLinks:entry.roleLinks.filter(link=>!(link&&link.reason===reason))}", "entry.roleLinks.some(link=>link&&String(link.reason).startsWith('owner_merge:'))){next={...next,roleLinks:entry.roleLinks.filter(link=>!(link&&String(link.reason).startsWith('owner_merge:')))}", '13'],
  [R, 'a legacy link of the pair stands in for the decision link', "if(list.some(link=>link&&link.id===to&&link.reason===reason))continue;", "if(list.some(link=>link&&link.id===to))continue;", '13'],
  [M, 'rule 3 accepts a survivor outside the restored set', "else if (target !== null && restoredSet.has(target)) repoint.push", "else if (target !== null) repoint.push", '13'],
  [X, 'the undo digest binds the revocable owner-review state', "const bound4digest = {...body, effects: {...effects, ownerEvidence: {decisionId}}};", "const bound4digest = body;", '13'],
  [C, 'a merge decision is not dispatched', "if (decision.action === 'merge') return mergePersons(env, {basis: 'owner', ...base});", "if (decision.action === 'merge') throw failed('film_person_invalid');", '3,4'],
];
const missing = MUTANTS.filter(([file, , from]) => fs.readFileSync(file, 'utf8').split(from).length !== 2).map(([file, name]) => name + ' [' + file + ']');
assert.deepEqual(missing, [], 'mutation texts that do not occur exactly once');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-owner-merge-mutants-'));
const absolute = (text, file) => text.replace(/from '\.\/([^']+)'/g, (_, name) => "from '" + pathToFileURL(path.resolve(path.dirname(file), name)).href + "'");
const run = env => new Promise(resolve => {
  const child = spawn(process.execPath, ['--import', './tests/support/mutant-register.mjs', 'tests/canonical-person-owner-merge.mjs'], {env: {...process.env, ...env}, stdio: ['ignore', 'ignore', 'pipe']});
  let err = '';
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('close', code => { assert.ok(!/SyntaxError|ReferenceError/.test(err), 'broken mutant ' + JSON.stringify(env) + ': ' + err.slice(0, 300)); resolve(code); });
});
try {
  const queue = MUTANTS.map(([file, name, from, to, sections], index) => {
    const mutant = path.join(dir, 'mutant' + index + '.mjs');
    fs.writeFileSync(mutant, absolute(fs.readFileSync(file, 'utf8').replace(from, () => to), file));
    return {name, env: {MUTANT_MAP: JSON.stringify({[pathToFileURL(path.resolve(file)).href]: pathToFileURL(mutant).href}), MERGE_ONLY: sections}};
  });
  assert.equal(await run({}), 0, 'the unmutated test passes');
  const survivors = [];
  await Promise.all(Array.from({length: 4}, async () => { while (queue.length) { const item = queue.shift(); if (await run(item.env) === 0) survivors.push(item.name); } }));
  assert.deepEqual(survivors, [], 'mutants that no test kills: ' + survivors.join(', '));
  console.log('canonical-person-owner-merge-mutation: ok (' + MUTANTS.length + ' mutants killed)');
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
