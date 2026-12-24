// AIR-982 S6b (ADR 0270 decision 7, Accepted): the NO-WRITE PREVIEW of an owner MERGE ("identity same") and of its UNDO (the exact reversal that restores the prior Person ids). DORMANT: nothing here writes, registers or receipts anything; the
// confirmation and the Admin route are slice S6b-2. It is the `merge` and `undo` branch of `previewOwnerCommand` (src/canonical-person-owner-preview.js), with the same contract (`person-owner-preview/1`), the same digest discipline and the same unit bound.
//   merge  {action:'merge', personIds, revisions:{personId: revision}}   the exact consequences of the two ordered steps the confirmation will run: (1) the owner `same` evidence through the owner-review writer, (2) `mergePersons` with the stored
//                                                                       decision. Judged by `readMergePlan`, the read half the writer itself runs, with the evidence MODELLED as stored. The revisions are pinned per Person and refused when stale.
//   undo   {action:'undo', personId (the survivor), revision, mergeId}  the exact consequences of the two ordered steps of the undo: (1) revoke the merge's `same` links, (2) `splitPerson` with `reverts`. Judged by `readRevertPlan`, so every
//                                                                       blocker of `undo_not_exact` is refused here too, typed and listed. The revisions of the restored ids are READ HERE and pinned; a write after the preview changes them, changes the digest and makes the undo stale.
// The preview digest binds the command, its consequences and the pins. For an undo it binds the owner-review state as CONTENT (the links to revoke and the decisions), never the generation number: the undo's own revoke advances the generation,
// and an undo must not be stale merely because of that; a change to the owner evidence by anyone else changes that content and does make it stale.
// The merge unit set is bound here (S2 evidence: a merge of 19 Persons is 445 statements and 1.34 MB over the 1 000 000-byte project reference; the writers do not refuse over it; the typed bound belongs to this preview): `person_owner_unit_bound`.
import {database, failed, many, one} from './film-person-authority.js';
import {readPersonSchema} from './canonical-person-key.js';
import {digestOf} from './canonical-digest.js';
import {readOwnerPersonSnapshot, ownerIncident, OWNER_MERGE_PERSON_CAP} from './canonical-person-owner.js';
import {previewMerge, previewRevert} from './canonical-person-membership.js';
// The shared preview helpers (contract, command id, unit bound, claim model) are handed in by the preview module (`kit`): importing them would make an import cycle, which the Worker bundle (one scope per module) cannot express.
import {OWNER_MERGE_REASON, recordOwnerSameLinks, revokeOwnerDecision} from './owner-review-d1.js';

export const OWNER_MERGE_ACTIONS = Object.freeze(['merge', 'undo']);
const PERSON_ID = /^person:.+/;
const invalid = () => failed('person_owner_input_invalid');
const isPersonId = value => typeof value === 'string' && PERSON_ID.test(value) && value.length <= 300;
const only = (raw, keys) => { for (const key of Object.keys(raw)) if (!keys.includes(key)) throw invalid(); };
const sortedUnique = list => [...new Set(list)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const revisionOf = async (db, id) => Number((await one(db, "SELECT revision FROM canonical_revision WHERE kind='person' AND id=?", [id]))?.revision ?? 0);
const nativeRecordIds = (scheme, value) => (scheme === 'tmdb_person' ? ['person:tmdb_actor/' + value, 'person:tmdb_director/' + value] : scheme === 'letterboxd_person' ? ['person:actor/' + value, 'person:director/' + value] : []);

// PURE. {action:'merge', personIds, revisions}: 2 to the merge cap, distinct, one revision per listed Person and no other. Anything else is `person_owner_input_invalid`.
export function normalizeMergeInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.action !== 'merge') throw invalid();
  only(raw, ['action', 'personIds', 'revisions']);
  if (!Array.isArray(raw.personIds) || raw.personIds.length < 2 || raw.personIds.length > OWNER_MERGE_PERSON_CAP || !raw.personIds.every(isPersonId)) throw invalid();
  const personIds = sortedUnique(raw.personIds);
  if (personIds.length !== raw.personIds.length) throw invalid();
  if (!raw.revisions || typeof raw.revisions !== 'object' || Array.isArray(raw.revisions)) throw invalid();
  const keys = Object.keys(raw.revisions).sort();
  if (keys.length !== personIds.length || keys.some((key, index) => key !== personIds[index]) || !keys.every(key => Number.isSafeInteger(raw.revisions[key]) && raw.revisions[key] >= 0)) throw invalid();
  return {action: 'merge', personIds, revisions: Object.fromEntries(keys.map(key => [key, raw.revisions[key]]))};
}
// PURE. {action:'undo', personId (the survivor), revision (the one the owner saw), mergeId (the ledger id of the merge)}.
export function normalizeUndoInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.action !== 'undo') throw invalid();
  only(raw, ['action', 'personId', 'revision', 'mergeId']);
  if (!isPersonId(raw.personId) || !Number.isSafeInteger(raw.revision) || raw.revision < 0 || typeof raw.mergeId !== 'string' || !raw.mergeId || raw.mergeId.length > 200) throw invalid();
  return {action: 'undo', personId: raw.personId, revision: raw.revision, mergeId: raw.mergeId};
}

async function gate(env) {
  const schema = await readPersonSchema(env);
  if (schema.verdict !== 'ready') throw failed('canonical_person_schema');
  if (schema.mode !== 'canonical') throw failed('person_authority_legacy');
}

// The claim of every key the decided Persons touch, before and after, by the holder function of the writers (native first): after a merge every decided Person is the survivor.
function claimsOf(read, survivor, modelKeyClaim) {
  const keyList = JSON.parse(read.nb.keyList);
  const outsideTuples = JSON.parse(read.nb.keyTuples);
  const trustOf = new Map(read.nb.externalIds.map(item => [item.recordId + '\n' + item.scheme + '\n' + item.value, item]));
  const outsideNative = JSON.parse(read.nb.nativeTuples);
  const insideNative = new Map(read.identity.records.map(item => [item.record_id, item.person_id]));
  return keyList.map(([scheme, value]) => {
    const inside = read.identity.keyRows.filter(item => item.scheme === scheme && item.value === value).map(item => ({record_id: item.record_id, person_id: item.person_id, trusted: item.trusted, conflicting: item.conflicting}));
    const outside = outsideTuples.filter(item => item[0] === scheme && item[1] === value).map(item => { const trust = trustOf.get(item[2] + '\n' + scheme + '\n' + value); return {record_id: item[2], person_id: item[3], trusted: trust && trust.trusted ? 1 : 0, conflicting: trust && trust.conflicting ? 1 : 0}; });
    const natives = nativeRecordIds(scheme, value);
    const nativeBefore = [...natives.filter(recordId => insideNative.has(recordId)).map(recordId => insideNative.get(recordId)), ...outsideNative.filter(item => natives.includes(item[0])).map(item => item[1])];
    const nativeAfter = [...natives.filter(recordId => insideNative.has(recordId)).map(() => survivor), ...outsideNative.filter(item => natives.includes(item[0])).map(item => item[1])];
    return {scheme, value, before: modelKeyClaim(nativeBefore, [...inside, ...outside]), after: modelKeyClaim(nativeAfter, [...inside.map(item => ({...item, person_id: survivor})), ...outside])};
  });
}

// The merge's attempt id. A deterministic refusal rolls the registered decision back (it is revoked and authorizes nothing), and the base command id (a digest of the input) does not change when no revision moved, so a retry would re-preview as
// confirmable yet could never be applied. Every revoked decision under the base id therefore advances an attempt counter folded into the id (`oc-<hash>.r<n>`): the same input after a rollback is a FRESH command with fresh evidence tags.
// A decision that is stored and live (an interrupted attempt) keeps its id, so the retry resumes it.
export async function mergeAttemptId(kit, input, snapshot) {
  const base = await kit.ownerCommandId(input);
  let id = base, attempt = 0;
  while (snapshot.decisions.get(id)?.revoked === true) { attempt += 1; id = base + '.r' + attempt; }
  return id;
}

export async function previewMergeCommand(env, raw, kit) {
  const {OWNER_PREVIEW_CONTRACT, ownerCommandId, checkUnitBound, modelKeyClaim} = kit;
  const input = normalizeMergeInput(raw);
  await gate(env);
  const snapshot = await readOwnerPersonSnapshot(env);
  const id = await mergeAttemptId(kit, input, snapshot);
  const db = database(env);
  // Every listed Person is a live holder at exactly the revision the owner saw (never refreshed).
  const pins = {};
  for (const personId of input.personIds) {
    if (!(await one(db, 'SELECT 1 AS x FROM person WHERE id=?', [personId])) || await one(db, 'SELECT 1 AS x FROM person_redirect WHERE from_id=?', [personId])) throw failed('person_owner_decision_state');
    pins[personId] = await revisionOf(db, personId);
    if (pins[personId] !== input.revisions[personId]) throw failed('person_owner_decision_stale');
  }
  const read = await previewMerge(env, {personIds: input.personIds});
  const survivor = read.survivor, losers = read.plan.retired;
  const reason = OWNER_MERGE_REASON(id);
  const stored = [];
  // Foreign owner evidence: any live `same` link incident to the records of the listed Persons that is not this decision's own. It is bound into the digest, so a link added after the preview refuses the confirmation instead of being
  // merged over (and later making the undo conflict).
  const memberRecords = read.facts.flatMap(item => item.recordIds);
  const foreignSame = sortedLinks(ownerIncident(snapshot, memberRecords).links.filter(([, , , why]) => why !== reason).map(([from, to]) => [from, to]));
  for (const [from, list] of snapshot.out) for (const link of list) if (link.reason === reason) stored.push([from, link.id]);
  const moved = new Map(read.plan.moving.map(item => [item.recordId, item.from]));
  const keyRows = read.identity.keyRows.filter(item => moved.has(item.record_id)).map(item => ({recordId: item.record_id, scheme: item.scheme, value: item.value, trusted: Number(item.trusted), conflicting: Number(item.conflicting), fromPerson: item.person_id}));
  const bound = checkUnitBound(read.index ? read.index.statements : null, read.index ? read.index.units : 0);
  const effects = {
    survivor,
    retired: losers,
    survivorRecords: read.facts.find(item => item.id === survivor).recordIds,
    movedRecords: read.plan.moving.map(item => ({recordId: item.recordId, fromPerson: item.from})),
    movedKeyRows: keyRows,
    claims: claimsOf(read, survivor, modelKeyClaim),
    redirects: {written: losers.map(from => ({from, to: survivor})), repointed: read.repointed.map(row => ({from: row.from_id, to: survivor}))},
    evidence: {links: sortedLinks(read.proposed), alreadyStored: sortedLinks(stored), reason},
    foreignSame,
    revisionsAfter: Object.fromEntries(input.personIds.map(personId => [personId, pins[personId] + 1])),
    note: 'Люди объединяются в одного: записи, ключи, имена, кредиты и портреты не копируются и не удаляются, меняется только принадлежность записи. Старые id остаются перенаправлениями на выжившего. Сначала владелец записывает «тот же человек» через владельческий писатель, затем выполняется слияние.',
  };
  const body = {contract: OWNER_PREVIEW_CONTRACT, action: 'merge', commandId: id, input, pins, effects, bound, overlay: null, confirmable: true};
  // As for the undo: the digest does not move when the confirmation's own first step (the evidence) has been written, so a retry after "evidence written, merge refused" confirms with the original digest. What is bound is the evidence
  // the merge would rely on (the links), whether stored yet or not; the display keeps `alreadyStored`.
  const bound4digest = {...body, effects: {...effects, evidence: {links: effects.evidence.links, reason}}};
  return {...body, digest: await digestOf(bound4digest)};
}
const sortedLinks = pairs => [...pairs].map(([from, to]) => [from, to]).sort((a, b) => (a[0] + '\n' + a[1] < b[0] + '\n' + b[1] ? -1 : 1));

export async function previewUndoCommand(env, raw, kit) {
  const {OWNER_PREVIEW_CONTRACT, ownerCommandId, checkUnitBound} = kit;
  const input = normalizeUndoInput(raw);
  await gate(env);
  const id = await ownerCommandId(input);
  const db = database(env);
  const holder = await revisionOf(db, input.personId);
  if (holder !== input.revision) throw failed('person_owner_decision_stale');
  const read = await previewRevert(env, {personId: input.personId, reverts: input.mergeId});
  // the owner evidence of the merge: the links of the merge decision (`owner:<decision id>` is its ledger id) are revoked first; any OTHER `same` link among the member records is not this command's to remove and refuses
  const snapshot = await readOwnerPersonSnapshot(env);
  const decisionId = input.mergeId.startsWith('owner:') ? input.mergeId.slice('owner:'.length) : null;
  const incident = ownerIncident(snapshot, read.survivorRecords);
  const reason = decisionId === null ? null : OWNER_MERGE_REASON(decisionId);
  const revoke = [];
  const foreign = [];
  // a link between records that stay in ONE restore group (an earlier merge's evidence inside a moved group) separates nothing: only a link across groups conflicts with the undo
  for (const [from, to, , why] of incident.links) if (read.homeOf[from] !== read.homeOf[to]) (reason !== null && why === reason ? revoke : foreign).push([from, to]);
  if (foreign.length) { const error = failed('person_owner_decision_conflict'); error.details = {detach_of_same: sortedLinks(foreign)}; throw error; }
  const decision = decisionId === null ? null : snapshot.decisions.get(decisionId) ?? null;
  const bound = checkUnitBound(read.index ? read.index.statements : null, read.index ? read.index.units : 0);
  const pins = {...read.revisions};
  const effects = {
    survivor: input.personId,
    restored: read.groups.map(group => ({personId: group.personId, recordIds: group.recordIds, revisionBefore: read.revisions[group.personId], revisionAfter: read.revisions[group.personId] + 1})),
    movedRecords: read.recordIds,
    redirects: {deleted: read.restored, repointed: read.repoint, kept: read.keep},
    survivorRevisionAfter: read.revisions[input.personId] + 1,
    // The owner-review state as CONTENT: what is revoked and which decision entries are involved (never the generation: the undo's own revoke advances it).
    ownerEvidence: {revoke: sortedLinks(revoke), decision: decision ? {id: decision.id, action: decision.action, revoked: decision.revoked === true} : null, alreadyRevoked: revoke.length === 0 && (decision === null || decision.revoked === true)},
    note: 'Слияние отменяется точно по журналу: возвращаются прежние id, записи каждого и прежние перенаправления; доказательство «тот же человек» сначала отзывается. Правки на уровне записей, сделанные после слияния, остаются при своих записях. Ревизии не откатываются.',
  };
  const body = {contract: OWNER_PREVIEW_CONTRACT, action: 'undo', commandId: id, input, pins, effects, bound, overlay: null, confirmable: true};
  // The digest is invariant under the undo's OWN revoke (a retry after "revoke done, revert refused" confirms with the original digest): the mutable owner-review state (which links are still present, the revoked flag) is shown but bound only as the
  // decision id. A real foreign change still refuses: a foreign `same` link is `person_owner_decision_conflict` above, and every restored revision is pinned.
  const bound4digest = {...body, effects: {...effects, ownerEvidence: {decisionId}}};
  return {...body, digest: await digestOf(bound4digest)};
}


// ---- S6b-2: the CONFIRMATION orchestration (ADR 0270 decision 7) ----
const TRANSIENT = /unavailable|held$|writes_held|version_conflict/;
const EVIDENCE_REFUSAL = {overlay_invalid: 'person_owner_input_invalid', writes_held: 'person_owner_writes_held', owner_review_unavailable: 'person_owner_authority_unavailable', version_conflict: 'person_owner_registration_version_conflict', storage_conflict: 'person_owner_registration_version_conflict'};
const DIGEST_SHAPE = /^[0-9a-f]{64}$/;
// A refusal that happens AFTER a step was written says so: `error.progress` is what is stored now, so the owner (and the retry) know the state. Nothing here ever hides a partial state.
function stage(error, progress) { if (error && typeof error === 'object') error.progress = {...(error.progress ?? {}), ...progress}; return error; }
async function evidenceStep(env, call, args) {
  const result = await call(env, args);
  if (!result.ok) throw failed(EVIDENCE_REFUSAL[result.reason] ?? 'person_owner_authority_unavailable');
  return result;
}

// input: the raw merge command; digest: the one the owner confirmed. Replay is recognised first (the decision applied under this id: nothing is written). Otherwise a fresh plan must yield exactly that digest, then: (1) the `same`
// evidence, (2) the decision registered once under its stable id, (3) `mergePersons({ownerDecision})`. A refusal after (1) leaves the evidence and, after (2), the decision: both are reported in `error.progress`, a retry with the same
// digest resumes (both steps are idempotent), and a DETERMINISTIC refusal of step 3 (stale, state, unproven...) removes the evidence this call wrote (never evidence that existed before) and says so.
export async function confirmMergeCommand(env, {input: raw, digest, now = () => new Date().toISOString()} = {}, kit) {
  const {OWNER_RESULT_CONTRACT, planOwnerCommand, registerOwnerDecision, applyRegisteredDecision} = kit;
  const input = normalizeMergeInput(raw);
  if (typeof digest !== 'string' || !DIGEST_SHAPE.test(digest)) throw failed('person_preview_digest_invalid');
  await gate(env);
  const snapshot = await readOwnerPersonSnapshot(env);
  const id = await mergeAttemptId(kit, input, snapshot);
  const result = fields => ({contract: OWNER_RESULT_CONTRACT, action: 'merge', commandId: id, previewDigest: digest, ...fields});
  const stored = snapshot.decisions.get(id);
  if (stored && (await planOwnerCommand(env, id)).noop) {
    if (stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');
    return result({state: 'replayed', already: true});
  }
  const preview = await previewMergeCommand(env, input, kit);
  // Hardening: the id this confirmation registers, applies and reports is the id of the preview it just matched. The digest binds the command id already, so this cannot differ today; it keeps a later change of either derivation from applying one attempt under another's id.
  if (preview.commandId !== id) throw failed('person_preview_digest_mismatch');
  if (preview.digest !== digest) throw failed('person_preview_digest_mismatch');
  if (stored && stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');
  const at = now();
  const reason = OWNER_MERGE_REASON(id);
  const hadEvidence = preview.effects.evidence.alreadyStored.length > 0;
  const progress = {evidenceWritten: false, decisionRegistered: stored !== undefined, evidenceRemoved: false};
  try {
    const evidence = await evidenceStep(env, recordOwnerSameLinks, {decisionId: id, links: preview.effects.evidence.links, at});
    progress.evidenceWritten = evidence.already === false || hadEvidence;
    if (!stored) {
      await registerOwnerDecision(env, {sourceKey: preview.effects.survivor, decision: {id, action: 'merge', survivorId: preview.effects.survivor, personIds: input.personIds, revisions: input.revisions, at, previewDigest: digest}, createEntry: true});
      progress.decisionRegistered = true;
    }
    const applied = await applyRegisteredDecision(env, {decisionId: id, now: () => at});
    return result({state: applied.state, ...(applied.reason ? {reason: applied.reason} : {}), ...(applied.requestId ? {requestId: applied.requestId} : {}), pins: preview.pins, evidence: {reason, links: preview.effects.evidence.links}});
  } catch (error) {
    if (progress.evidenceWritten && !hadEvidence && !TRANSIENT.test(String(error?.code))) {
      try { const removed = await revokeOwnerDecision(env, {decisionId: id, at}); progress.evidenceRemoved = removed.ok === true; } catch { /* the evidence stays and is reported */ }
    }
    throw stage(error, progress);
  }
}

// input: the raw undo command. (1) the merge's links are revoked (idempotent), (2) the undo decision is registered once, (3) `splitPerson` with `reverts` restores the ids. After (1) the merge STAYS in force until (3) succeeds: the refusal
// reports `revoked`, and the retry with the same digest resumes (the digest does not move with the revoke).
export async function confirmUndoCommand(env, {input: raw, digest, now = () => new Date().toISOString()} = {}, kit) {
  const {OWNER_RESULT_CONTRACT, planOwnerCommand, registerOwnerDecision, applyRegisteredDecision} = kit;
  const input = normalizeUndoInput(raw);
  if (typeof digest !== 'string' || !DIGEST_SHAPE.test(digest)) throw failed('person_preview_digest_invalid');
  await gate(env);
  const id = await kit.ownerCommandId(input);
  const result = fields => ({contract: OWNER_RESULT_CONTRACT, action: 'undo', commandId: id, previewDigest: digest, ...fields});
  const snapshot = await readOwnerPersonSnapshot(env);
  const stored = snapshot.decisions.get(id);
  if (stored && (await planOwnerCommand(env, id)).noop) {
    if (stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');
    return result({state: 'replayed', already: true});
  }
  const preview = await previewUndoCommand(env, input, kit);
  if (preview.digest !== digest) throw failed('person_preview_digest_mismatch');
  if (stored && stored.previewDigest !== digest) throw failed('person_preview_digest_mismatch');
  const at = now();
  const mergeDecisionId = input.mergeId.startsWith('owner:') ? input.mergeId.slice('owner:'.length) : null;
  const progress = {revoked: false, decisionRegistered: stored !== undefined};
  try {
    if (mergeDecisionId !== null) { await evidenceStep(env, revokeOwnerDecision, {decisionId: mergeDecisionId, at}); progress.revoked = true; }
    if (!stored) {
      const revisions = Object.fromEntries(preview.effects.restored.map(item => [item.personId, item.revisionBefore]));
      await registerOwnerDecision(env, {sourceKey: input.personId, decision: {id, action: 'detach', personId: input.personId, revision: input.revision, recordIds: preview.effects.movedRecords, reverts: input.mergeId, revisions, at, previewDigest: digest}, createEntry: true});
      progress.decisionRegistered = true;
    }
    const applied = await applyRegisteredDecision(env, {decisionId: id, now: () => at});
    return result({state: applied.state, ...(applied.reason ? {reason: applied.reason} : {}), ...(applied.requestId ? {requestId: applied.requestId} : {}), pins: preview.pins});
  } catch (error) { throw stage(error, progress); }
}

// READ ONLY. The live (not reverted) merges the Person survived, newest first: what the card offers to undo. Owner merges carry their decision id; each lists the Persons it retired and the records it moved.
export async function readMergeLedger(env, personId) {
  await gate(env);
  const db = database(env);
  const merges = await many(db, "SELECT merge_id,basis,at FROM person_merge WHERE kind='merge' AND survivor_person_id=? AND reverted_by IS NULL ORDER BY seq DESC LIMIT 20", [personId]);
  const out = [];
  for (const merge of merges) {
    const members = await many(db, 'SELECT record_id,from_person_id FROM person_merge_member WHERE merge_id=? ORDER BY record_id', [merge.merge_id]);
    out.push({mergeId: merge.merge_id, basis: merge.basis, at: merge.at, retired: [...new Set(members.map(row => row.from_person_id))].sort(), recordIds: members.map(row => row.record_id)});
  }
  return out;
}
