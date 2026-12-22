// AIR-982 S6b-2: mutation check of the owner merge and undo ORCHESTRATION, the Admin route additions and the card UI. Each mutant is a copy of ONE file with ONE rule removed; the named test (with its sections) must FAIL on it. A resolve hook
// (tests/support/mutant-hooks.mjs) makes a module mutant the module every importer uses; the route and the UI files are read by the tests from an environment path. Mutants live OUTSIDE the repository tree and are removed afterwards.
// [file, name, text, replacement, test, env var of the test, sections]
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const X = 'src/canonical-person-owner-merge.js', RT = 'src/admin/person-name-route.js', CL = 'src/admin/person-merge-client.js', VW = 'src/admin/person-merge-view.js', PV = 'src/admin/person-view.js';
const ROUTE = 'tests/admin-person-merge-route.mjs', PAGE = 'tests/admin-person-merge-page.mjs';
const MUTANTS = [
  // orchestration (module mutants)
  [X, 'the merge digest binds the evidence state again', "const bound4digest = {...body, effects: {...effects, evidence: {links: effects.evidence.links, reason}}};", "const bound4digest = body;", ROUTE, 'module', '4'],
  [X, 'the merge confirmation skips the digest comparison', "if (preview.digest !== digest) throw failed('person_preview_digest_mismatch');\n  if (stored && stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n  const at = now();\n  const reason", "const at = now();\n  const reason", ROUTE, 'module', '1,3'],
  [X, 'the undo confirmation skips the digest comparison', "if (preview.digest !== digest) throw failed('person_preview_digest_mismatch');\n  if (stored && stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n  const at = now();\n  const mergeDecisionId", "const at = now();\n  const mergeDecisionId", ROUTE, 'module', '1,3'],
  [X, 'a replay of a merge is not recognised', "    return result({state: 'replayed', already: true});\n  }\n  const preview = await previewMergeCommand(", "  }\n  const preview = await previewMergeCommand(", ROUTE, 'module', '1'],
  [X, 'a replay of a merge under another digest is accepted', "    if (stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n    return result({state: 'replayed', already: true});\n  }\n  const preview = await previewMergeCommand(", "    return result({state: 'replayed', already: true});\n  }\n  const preview = await previewMergeCommand(", ROUTE, 'module', '1'],
  [X, 'the evidence of a deterministic refusal is kept', "!TRANSIENT.test(String(error?.code))) {", "false) {", ROUTE, 'module', '4'],
  [X, 'the evidence of a transient refusal is removed', "!hadEvidence && !TRANSIENT.test(String(error?.code))) {", "!hadEvidence) {", ROUTE, 'module', '4'],
  [X, 'evidence that existed before is removed', "!hadEvidence && !TRANSIENT", "true && !TRANSIENT", ROUTE, 'module', '4'],
  [X, 'a merge refusal carries no progress', "    throw stage(error, progress);\n  }\n}\n\n// input: the raw undo command.", "    throw error;\n  }\n}\n\n// input: the raw undo command.", ROUTE, 'module', '4'],
  [X, 'an undo refusal carries no progress', "  } catch (error) { throw stage(error, progress); }", "  } catch (error) { throw error; }", ROUTE, 'module', '4'],
  [X, 'the undo does not revoke the evidence first', "if (mergeDecisionId !== null) { await evidenceStep(env, revokeOwnerDecision, {decisionId: mergeDecisionId, at}); progress.revoked = true; }", "", ROUTE, 'module', '1,4'],
  [X, 'the merge writes no evidence first', "const evidence = await evidenceStep(env, recordOwnerSameLinks, {decisionId: id, links: preview.effects.evidence.links, at});", "const evidence = {already: false};", ROUTE, 'module', '1'],
  [X, 'an evidence refusal is ignored', "if (!result.ok) throw failed(EVIDENCE_REFUSAL[result.reason] ?? 'person_owner_authority_unavailable');", "", ROUTE, 'module', '4'],
  [X, 'the merge decision is registered twice', "    if (!stored) {\n      await registerOwnerDecision(env, {sourceKey: preview.effects.survivor,", "    if (true) {\n      await registerOwnerDecision(env, {sourceKey: preview.effects.survivor,", ROUTE, 'module', '4'],
  [X, 'the ledger lists reverted merges', "WHERE kind='merge' AND survivor_person_id=? AND reverted_by IS NULL ORDER", "WHERE kind='merge' AND survivor_person_id=? ORDER", ROUTE, 'module', '1'],
  [X, 'the undo decision pins no restored revision', "const revisions = Object.fromEntries(preview.effects.restored.map(item => [item.personId, item.revisionBefore]));", "const revisions = Object.fromEntries(preview.effects.restored.map(item => [item.personId, item.revisionBefore + 1]));", ROUTE, 'module', '1,4'],
  // review hardening (digest content, rollback attempts, two tabs, held store, replay, stored digest, ledger gate)
  [X, 'the merge digest keeps only the command (no effects, no bound)', "return {...body, digest: await digestOf(bound4digest)};\n}\nconst sortedLinks", "return {...body, digest: await digestOf({contract: OWNER_PREVIEW_CONTRACT, action: 'merge', commandId: id, input, pins})};\n}\nconst sortedLinks", ROUTE, 'module', '6'],
  [X, 'the merge digest drops the moved records, key rows and claims', "const bound4digest = {...body, effects: {...effects, evidence: {links: effects.evidence.links, reason}}};", "const bound4digest = {...body, effects: {...effects, movedRecords: [], movedKeyRows: [], claims: null, evidence: {links: effects.evidence.links, reason}}};", ROUTE, 'module', '6'],
  [X, 'the merge digest drops the foreign same links', "const bound4digest = {...body, effects: {...effects, evidence: {links: effects.evidence.links, reason}}};", "const bound4digest = {...body, effects: {...effects, foreignSame: [], evidence: {links: effects.evidence.links, reason}}};", ROUTE, 'module', '6'],
  [X, 'the foreign evidence of the preview counts the own links too', ".filter(([, , , why]) => why !== reason)", ".filter(() => true)", ROUTE, 'module', '4,6'],
  [X, 'a rolled-back attempt keeps its command id', "while (snapshot.decisions.get(id)?.revoked === true) {", "while (false) {", ROUTE, 'module', '4'],
  [X, 'a second rolled-back attempt reuses the first attempt id (counter does not increment)', "while (snapshot.decisions.get(id)?.revoked === true) { attempt += 1; id = base + '.r' + attempt; }", "if (snapshot.decisions.get(id)?.revoked === true) { attempt = 1; id = base + '.r' + attempt; }", ROUTE, 'module', '4'],
  [X, 'a held catalogue store rolls the evidence back', "const TRANSIENT = /unavailable|held$|writes_held|version_conflict/;", "const TRANSIENT = /unavailable|writes_held|version_conflict/;", ROUTE, 'module', '6'],
  [X, 'a stored merge decision is a replay even when not applied', "if (stored && (await planOwnerCommand(env, id)).noop) {\n    if (stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n    return result({state: 'replayed', already: true});\n  }\n  const preview = await previewMergeCommand(", "if (stored) {\n    if (stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n    return result({state: 'replayed', already: true});\n  }\n  const preview = await previewMergeCommand(", ROUTE, 'module', '6'],
  [X, 'a stored undo decision is a replay even when not applied', "if (stored && (await planOwnerCommand(env, id)).noop) {\n    if (stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n    return result({state: 'replayed', already: true});\n  }\n  const preview = await previewUndoCommand(", "if (stored) {\n    if (stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n    return result({state: 'replayed', already: true});\n  }\n  const preview = await previewUndoCommand(", ROUTE, 'module', '6'],
  [X, 'the registered merge digest is not compared after the fresh preview', "if (stored && stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n  const at = now();\n  const reason", "const at = now();\n  const reason", ROUTE, 'module', '6'],
  [X, 'the ledger is read without the gate', "export async function readMergeLedger(env, personId) {\n  await gate(env);", "export async function readMergeLedger(env, personId) {", ROUTE, 'module', '6'],
  [RT, 'the ledger path Person is not validated', "||!/^person:\\S{1,300}$/.test(personId)", "", ROUTE, 'route', '6'],
  // the route
  [RT, 'the route does not check the path Person against a merge', "const about=input.action==='merge'?(Array.isArray(input.personIds)&&input.personIds.includes(personId)):input.personId===personId;", "const about=true;", ROUTE, 'route', '2'],
  [RT, 'the route drops the undo blockers', "if(code==='undo_not_exact'&&Array.isArray(error?.details?.blockers))answer.blockers=error.details.blockers;", "", ROUTE, 'route', '3'],
  [RT, 'the route drops the progress', "if(error?.progress&&typeof error.progress==='object')answer.progress=error.progress;", "", ROUTE, 'route', '4'],
  [RT, 'the route drops the conflict links', "if(code==='person_owner_decision_conflict'&&Array.isArray(error?.details?.detach_of_same))answer.conflict=error.details.detach_of_same;", "", ROUTE, 'route', '3'],
  [RT, 'the ledger accepts any value', "if(command.ownerLedger!==true||", "if(false||", ROUTE, 'route', '2'],
  [RT, 'the route keys of a command are not strict', "if(keys!==(ledger?'ownerLedger,personId':confirming?'ownerConfirm,personId':'ownerPreview,personId'))return json({error:'person_owner_input_invalid'},400);", "", ROUTE, 'route', '2'],
  [RT, 'the unit bound measures are not returned', "if(error?.details&&code==='person_owner_unit_bound')answer.bound=error.details;", "", ROUTE, 'route', '3'],
  // the UI
  [CL, 'the confirm sends another digest', "{ownerConfirm: {input, digest: shown.digest}}", "{ownerConfirm: {input, digest: 'f'.repeat(64)}}", PAGE, 'client', '2,5'],
  [CL, 'the preview confirms on its own', "if (act === 'merge-typed') return mergeWith(readPartner());", "if (act === 'merge-typed') return mergeWith(readPartner()).then(confirm);", PAGE, 'client', '2'],
  [CL, 'the card is not re-read after an applied command', "if (state.result.state === 'applied' && deps.reload) {", "if (false) {", PAGE, 'client', '2'],
  [CL, 'a revision of the other Person is not required', "|| !Number.isSafeInteger(detail.person.revision)) {", ") {", PAGE, 'client', '3'],
  [CL, 'the other Person may be the Person itself', "if (!partnerId || partnerId === person.personId) {", "if (!partnerId) {", PAGE, 'client', '3'],
  [CL, 'a refusal keeps the old preview for a retry', "else { state.phase = 'refused'; state.error = adminMergeFailure(result); state.preview = null; state.input = null; }", "else { state.phase = 'refused'; state.error = adminMergeFailure(result); }", PAGE, 'client', '3'],
  [CL, 'the failure drops the blockers', "...(body && Array.isArray(body.blockers) ? {blockers: body.blockers} : {}),", "", PAGE, 'client', '4'],
  [CL, 'the failure drops the progress', "...(body && body.progress ? {progress: body.progress} : {}),", "", PAGE, 'client', '5'],
  [VW, 'a stale refusal is offered as a retry', "const ADMIN_MERGE_RETRIABLE = ['person_owner_writes_held',", "const ADMIN_MERGE_RETRIABLE = ['person_owner_decision_stale', 'person_owner_writes_held',", PAGE, 'view', '3'],
  [VW, 'the blockers are not rendered', "${adminMergeBlockers(err.blockers)}${adminMergeProgress(err.progress)}", "${adminMergeProgress(err.progress)}", PAGE, 'view', '4'],
  [VW, 'the progress is not rendered', "${adminMergeBlockers(err.blockers)}${adminMergeProgress(err.progress)}", "${adminMergeBlockers(err.blockers)}", PAGE, 'view', '5'],
  [VW, 'a blocker code is not escaped', "data-merge-blocker=\"${adminEscape(item && item.code)}\"", "data-merge-blocker=\"${item && item.code}\"", PAGE, 'view', '6'],
  [VW, 'a ledger value is not escaped', "<li data-merge-id=\"${adminEscape(item.mergeId)}\">${adminEscape((item.retired || []).join(', '))}", "<li data-merge-id=\"${item.mergeId}\">${(item.retired || []).join(', ')}", PAGE, 'view', '6'],
  [VW, 'an effect value is not escaped', "const li = text => `<li>${adminEscape(text)}</li>`;\n  const rows = [];\n  if (preview.action === 'merge') {", "const li = text => `<li>${text}</li>`;\n  const rows = [];\n  if (preview.action === 'merge') {", PAGE, 'view', '6'],
  [VW, 'the pick is never shown as selected', "aria-pressed=\"${on ? 'true' : 'false'}\"", "aria-pressed=\"false\"", PAGE, 'view', '1'],
  [VW, 'a blocker has no text', "  later_operation: 'С этим человеком связано более позднее слияние или разделение. Сначала отмени его.',\n", "", PAGE, 'view', '4'],
  [PV, 'the merge block is offered on any card', "${editable ? adminPersonMergeEditor(person,", "${true ? adminPersonMergeEditor(person,", PAGE, 'personview', '1'],
  [PV, 'the search row has no pick button', " + adminMergePickButton(row, typeof adminMergePick === 'object' ? adminMergePick : null);", ";", PAGE, 'personview', '1'],
];
const missing = MUTANTS.filter(([file, , from]) => fs.readFileSync(file, 'utf8').split(from).length !== 2).map(([file, name]) => name + ' [' + file + ']');
assert.deepEqual(missing, [], 'mutation texts that do not occur exactly once');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-merge-ui-mutants-'));
const absolute = (text, file) => text.replace(/from '\.\/([^']+)'/g, (_, name) => "from '" + pathToFileURL(path.resolve(path.dirname(file), name)).href + "'");
const run = (testFile, env) => new Promise(resolve => {
  const child = spawn(process.execPath, ['--import', './tests/support/mutant-register.mjs', testFile], {env: {...process.env, ...env}, stdio: ['ignore', 'ignore', 'pipe']});
  let err = '';
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('close', code => { assert.ok(!/SyntaxError|ReferenceError: [a-zA-Z]+ is not defined\n.*mutant/.test(err), 'broken mutant ' + JSON.stringify(env) + ': ' + err.slice(0, 300)); resolve(code); });
});
const ENV = {route: 'MERGE_SOURCE_ROUTE', client: 'MERGEUI_SOURCE_CLIENT', view: 'MERGEUI_SOURCE_VIEW', personview: 'MERGEUI_SOURCE_PERSONVIEW'};
try {
  const queue = MUTANTS.map(([file, name, from, to, test, kind, sections], index) => {
    const mutant = path.join(dir, 'mutant' + index + '.mjs');
    fs.writeFileSync(mutant, kind === 'module' ? absolute(fs.readFileSync(file, 'utf8').replace(from, () => to), file) : fs.readFileSync(file, 'utf8').replace(from, () => to));
    const env = kind === 'module' ? {MUTANT_MAP: JSON.stringify({[pathToFileURL(path.resolve(file)).href]: pathToFileURL(mutant).href})} : {[ENV[kind]]: mutant};
    return {name, test, env: {...env, ROUTE_ONLY: sections}};
  });
  assert.equal(await run(ROUTE, {}), 0, 'the unmutated route test passes');
  assert.equal(await run(PAGE, {}), 0, 'the unmutated page test passes');
  const survivors = [];
  await Promise.all(Array.from({length: 4}, async () => { while (queue.length) { const item = queue.shift(); if (await run(item.test, item.env) === 0) survivors.push(item.name); } }));
  assert.deepEqual(survivors, [], 'mutants that no test kills: ' + survivors.join(', '));
  console.log('admin-person-merge-mutation: ok (' + MUTANTS.length + ' mutants killed)');
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
