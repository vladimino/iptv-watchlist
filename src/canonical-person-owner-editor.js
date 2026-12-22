// AIR-756 (ADR 0236 card S5, ADR 0242): the PERSISTENCE and SETTLEMENT side of the owner editor, over the existing contracts and no new table, route or authority.
//   registerOwnerDecision   stores ONE owner decision in `decisions` of an existing owner-review person entry, through the existing owner-review writer (`commit`, compare-and-set on the document revision), after the
//                           read-only registration check (`validateOwnerRegistration`) said it may be registered. The same id with the same content is `already` (nothing is written); the registration never executes
//                           anything: the stored decision is only the AUTHORIZATION an authenticated command later consumes (`applyOwnerCommand`), and the writers prove everything again at commit time.
//   durableOwnerReplan      the settlement correlation of an owner command RECONSTRUCTED FROM DURABLE DATA: a receipt row (request id, origin, target Person, content digest) is matched to the stored decision whose own
//                           request id it is, so a restart, another Worker or a later reconcile pass needs no remembered id.
//   personReceiptRegistry   the `reconcileReceipts` registry of the Person operations (owner command, enrichment name); `reconcilePersonReceipts` runs one bounded pass.
// The authenticated consumer is the EXISTING owner name-review route (src/admin/person-name-route.js: Access, Origin and action-header checks), which calls `registerOwnerDecision` and `applyRegisteredDecision` for a command that carries
// an `ownerDecision`; the settlement caller is the Person lane's per-run pass (`settlePersonReceipts`). Both stay behind the existing fences: the owner-review authority, the writer route marker and the receipts' own guards.
import {failed} from './film-person-authority.js';
import {readFenced, commit, ownerReviewRevision} from './owner-review-d1.js';
import {validateOwnerRegistration} from './canonical-person-owner-registration.js';
import {readOwnerPersonSnapshot, OWNER_UNAVAILABLE} from './canonical-person-owner.js';
import {OWNER_COMMAND_OPERATION, applyOwnerCommand, decisionDigest, ownerCommandOperation} from './canonical-person-owner-commands.js';
import {operationRegistry, reconcileReceipts} from './canonical-receipts.js';
import {producerRequestId} from './canonical-producer-adapters.js';
import {personNameOperation, personPortraitOperation, PERSON_ENRICHMENT_ORIGIN} from './person-enrichment-writer.js';

// input: {sourceKey, decision}. -> {registered, already, decision, revision?}. Throws the typed refusal of the registration check, or `person_owner_registration_<reason>` when the owner-review writer refuses.
// `createEntry` (AIR-982 S6a): the Admin editor decides about a canonical Person that may have no owner-review entry yet; the entry is then created empty in the same commit (the owner-review writer classifies its source key, a Person id,
// as verified). Without it a missing entry is refused exactly as before.
export async function registerOwnerDecision(env, {sourceKey, decision, createEntry = false} = {}) {
  if (typeof sourceKey !== 'string' || !sourceKey) throw failed('person_owner_decision_invalid');
  const snapshot = await readFenced(env);
  if (!snapshot.ok || snapshot.mode !== 'd1') throw failed(OWNER_UNAVAILABLE);
  if (snapshot.writes !== 'open') throw failed('person_owner_registration_writes_held');
  const stored = snapshot.body.people[sourceKey];
  const entry = stored === undefined && createEntry === true ? {} : stored;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw failed('person_owner_decision_invalid');
  const checked = await validateOwnerRegistration(env, {decision, entry});
  if (checked.already) return {registered: false, already: true, decision: checked.decision};
  const decisions = [...(Array.isArray(entry.decisions) ? entry.decisions : []), checked.decision];
  const document = {...snapshot.body, people: {...snapshot.body.people, [sourceKey]: {...entry, decisions}}};
  const result = await commit(env, {expectedRevision: ownerReviewRevision(snapshot.generation), document});
  if (!result?.ok) throw failed('person_owner_registration_' + (result?.reason || 'unavailable'));
  return {registered: true, already: false, decision: checked.decision, revision: result.revision};
}

// receipt -> the id of the stored decision that produced it, or null. Only the decisions about the receipt's target Person are candidates; the match is the request id itself (origin, operation, event, target, digest).
export function durableOwnerReplan(env) {
  return async receipt => {
    if (!receipt || receipt.operation !== OWNER_COMMAND_OPERATION) return null;
    const snapshot = await readOwnerPersonSnapshot(env);
    for (const decision of snapshot.decisions.values()) {
      if (decision.personId !== receipt.target?.id) continue;
      const requestId = await producerRequestId({origin: receipt.origin, operation: OWNER_COMMAND_OPERATION, event: 'owner:' + decision.id, target: {kind: 'person', id: decision.personId}, digest: await decisionDigest(decision)});
      if (requestId === receipt.requestId) return decision.id;
    }
    // no exact match: the decision is gone or was edited (registration refuses an id reused with other content); no plan, so the receipt follows its bounded retry and is then abandoned, never replayed
    return null;
  };
}

export function personReceiptRegistry(env, {now} = {}) {
  return operationRegistry([ownerCommandOperation({replan: durableOwnerReplan(env), now}), personNameOperation({now}), personPortraitOperation({now})]);
}
// One bounded settlement pass over the Person receipts (`origin` narrows it, e.g. the enrichment origin).
export function reconcilePersonReceipts(env, {origin = null, now, limit = 20, settle = true} = {}) {
  return reconcileReceipts(env, {operations: personReceiptRegistry(env, {now}), origin, now, limit, settle});
}

// The origin of the owner-command receipts (the request id binds origin, operation, decision and digest).
export const PERSON_OWNER_ORIGIN = 'person_owner_editor';
// ONE registered decision, by its stored id, through the existing owner command (a receipted, fenced writer). The marker closed, a vanished Person and an already stored effect answer without writing.
export function applyRegisteredDecision(env, {decisionId, now} = {}) {
  return applyOwnerCommand(env, {origin: PERSON_OWNER_ORIGIN, decisionId, replan: durableOwnerReplan(env), now});
}
// One bounded settlement pass over the pending receipts of BOTH Person origins (name enrichment and owner commands). -> the number of receipts that left the pending set.
export async function settlePersonReceipts(env, {now, limit = 20} = {}) {
  let settled = 0;
  for (const origin of [PERSON_ENRICHMENT_ORIGIN, PERSON_OWNER_ORIGIN]) {
    const result = await reconcilePersonReceipts(env, {origin, now: () => now, limit, settle: true});
    settled += result.applied.length + result.replayed.length + result.abandoned.length;
  }
  return settled;
}
export {PERSON_ENRICHMENT_ORIGIN};
