// AIR-756 (ADR 0236 card S5, ADR 0242): the RECEIPT ADAPTER and settlement of the authenticated owner commands (reject, reverse, detach). DORMANT: nothing in the Worker imports it, it is not bundled, and no route, job or
// cron calls it. It writes NOTHING itself: every mutation is the existing fenced writer (`rejectKeyRow`, `reverseKeyRowRejection`, `splitPerson` of src/canonical-person-membership.js) with the `receiptMark` tail, so the
// canonical mutation and its applied receipt are ONE fenced batch (ADR 0119 atomic mode). There is no second write path, no new authority and no new table.
//
// One command is one STORED owner decision. The caller names only its id: the decision (action, row or record set, decided Person and captured revision, time) is read from the generation-pinned owner snapshot, never
// supplied, and the captured revision is never refreshed. The receipt is keyed to that identity: the request id comes from the decision id, the target (the decided Person) and the digest of the stored decision, so a
// retry, a replay and a settlement all name the same request, and an edited decision is another request (`producer_source_changed` abandon on a replay whose digest moved).
//   - plan     read-only: the stored decision, the Person revision and whether the effect already exists (the writer's own replay marker: the owner event of this decision on the row, or the ledger row `owner:<id>`).
//   - apply    marker not `open`: `skipped`; Person absent: `absent`; effect already stored: `noop` with no receipt; otherwise one atomic receipted batch whose planned revision is the CAPTURED one.
//   - settle   `reconcileReceipts` with `ownerCommandOperation`: readback (effect stored is content without evidence, so `needs_review`, never `applied`), replay (the same command by the same request id), and `revalidate`,
//              which never proceeds when the Person moved: the stored decision no longer authorizes the state (`stale`, abandoned for repair), exactly like the writer's own fence.
// Stored: operation kind, origin, target, digest, revisions, state; no payload, name or personal data.
import {database, failed, one} from './film-person-authority.js';
import {writerRoute} from './canonical-writer-route.js';
import {RETRY_POLICY, defineOperation, digestOf, receiptedWrite} from './canonical-receipts.js';
import {readOwnerPersonSnapshot, ownerDecision} from './canonical-person-owner.js';
import {SOURCE_CHANGED, producerRequestId} from './canonical-producer-adapters.js';
import {mergePersons, rejectKeyRow, reverseKeyRowRejection, splitPerson} from './canonical-person-membership.js';

export const OWNER_COMMAND_OPERATION = 'person_owner_command';
const eventOf = decision => ({reject: 'conflict', reverse: 'reversal'})[decision.action];

const revisionOf = async (db, id) => Number((await one(db, "SELECT revision FROM canonical_revision WHERE kind='person' AND id=?", [id]))?.revision ?? 0);
export const decisionDigest = async decision => digestOf({operation: OWNER_COMMAND_OPERATION, decision});

// Read-only. {decision, absent, noop, revision}: `noop` is the writer's own replay marker (the same test it uses to answer `already`).
export async function planOwnerCommand(env, decisionId) {
  const snapshot = await readOwnerPersonSnapshot(env);
  const decision = ownerDecision(snapshot, decisionId, () => true);
  const db = database(env);
  const revision = await revisionOf(db, decision.personId);
  const absent = !(await one(db, 'SELECT 1 AS x FROM person WHERE id=?', [decision.personId])) || !!(await one(db, 'SELECT 1 AS x FROM person_redirect WHERE from_id=?', [decision.personId]));
  let noop = false;
  if (decision.action === 'detach' || decision.action === 'merge') noop = !!(await one(db, 'SELECT 1 AS x FROM person_merge WHERE merge_id=?', ['owner:' + decision.id]));
  else {
    const row = await one(db, 'SELECT provenance_json FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=?', [decision.recordId, decision.scheme, decision.value]);
    try { noop = (JSON.parse(row?.provenance_json || '{}').events || []).some(item => item?.type === eventOf(decision) && item?.obtained === 'owner' && item?.provenance?.ownerDecision === decision.id); } catch { noop = false; }
  }
  return {decision, absent, noop, revision};
}

const markOf = (ctx, clock) => ({requestId: ctx.requestId, attempt: ctx.attempt, now: clock(), target: ctx.target});
// The existing writer of the action, handed ONLY the decision id (and the receipt mark): revision, row and time come from the stored decision.
function writeOwnerCommand(env, decision, ctx, clock) {
  const base = {ownerDecision: decision.id, expectedOwnerDecision: decision, at: clock(), receiptMark: markOf(ctx, clock)};
  if (decision.action === 'detach') return splitPerson(env, {separate: decision.recordIds, ...base});
  // AIR-982 S6b: a merge decision names its Persons and revisions itself (basis `owner`, the evidence is what the owner-review writer stored); an undo is the `detach` above, whose decision carries `reverts`.
  if (decision.action === 'merge') return mergePersons(env, {basis: 'owner', ...base});
  const row = {scheme: decision.scheme, value: decision.value, recordId: decision.recordId};
  return (decision.action === 'reject' ? rejectKeyRow : reverseKeyRowRejection)(env, {...row, ...base});
}

// The registry spec, for `reconcileReceipts`. replan(receipt) answers the stored decision id of the receipt's request (the caller's own correlation) or null; a decision that is no longer stored is no plan (bounded retry),
// and a plan whose digest is not the receipt's is a decision that was edited (`producer_source_changed`, terminal). A read failure PROPAGATES: the receipt stays due instead of being abandoned on a transient error.
export function ownerCommandOperation({replan, now = () => new Date().toISOString()} = {}) {
  if (typeof replan !== 'function') throw failed('film_person_invalid');
  const plannedCommand = async (env, receipt) => {
    let id = null;
    try { id = await replan(receipt); } catch { id = null; }
    if (!id) return null;
    let plan;
    try { plan = await planOwnerCommand(env, id); } catch (error) { if (error?.code === 'person_owner_decision_unproven') return null; throw error; }
    return {plan, ok: (await decisionDigest(plan.decision)) === receipt.contentDigest};
  };
  return defineOperation({
    operation: OWNER_COMMAND_OPERATION,
    atomic: true,
    // Is the effect already stored? Content alone is never proof (the receipts module turns an equal digest into `needs_review`); an absent effect lets the same request id be retried.
    readback: async (env, target, receipt) => {
      const found = await plannedCommand(env, receipt);
      if (found && !found.ok) return {disposition: 'abandon', errorClass: SOURCE_CHANGED};
      if (!found) return {digest: null, revision: await revisionOf(database(env), target.id)};
      return {digest: found.plan.noop ? receipt.contentDigest : null, revision: found.plan.revision};
    },
    replay: async (env, receipt, ctx) => {
      const found = await plannedCommand(env, receipt);
      if (!found) throw failed('producer_replan_unavailable');
      if (!found.ok) throw failed('film_person_invalid');
      return writeOwnerCommand(env, found.plan.decision, ctx, now);
    },
    // Called only when the Person revision moved since planning. The stored decision captured the revision the owner saw and is never refreshed, so a moved Person never proceeds; an already stored effect or a vanished
    // Person is superseded; anything else is `stale` (abandoned for repair: the owner decides again).
    revalidate: async (env, receipt) => {
      const found = await plannedCommand(env, receipt);
      if (!found || !found.ok) return 'stale';
      return found.plan.absent || found.plan.noop ? 'superseded' : 'stale';
    },
  });
}

// ONE owner command, by its stored decision id. opts: {origin, decisionId, replan?, now?, policy?}. Returns
//   {state:'skipped', reason:'film_person_route_not_open', receipt:false}   the marker is not `open`: one marker read, nothing else;
//   {state:'absent', receipt:false}                                        the decided Person is not in the store (or redirected): nothing is written;
//   {state:'noop', receipt:false}                                          the effect of this decision is already stored: no receipt, no batch;
//   {state:'applied'|'unknown'|..., requestId, ...}                        the receiptedWrite outcome (`already:true` when the same request was applied before).
export async function applyOwnerCommand(env, {origin, decisionId, replan, now, policy = RETRY_POLICY} = {}) {
  const route = await writerRoute(env);
  if (route.writer !== 'canonical') return {state: 'skipped', reason: 'film_person_route_not_open', receipt: false};
  const clock = typeof now === 'function' ? now : () => now || new Date().toISOString();
  const plan = await planOwnerCommand(env, decisionId);
  const digest = await decisionDigest(plan.decision);
  const target = {kind: 'person', id: plan.decision.personId};
  const requestId = await producerRequestId({origin, operation: OWNER_COMMAND_OPERATION, event: 'owner:' + plan.decision.id, target, digest});
  if (plan.absent) return {state: 'absent', receipt: false, requestId};
  if (plan.noop) return {state: 'noop', receipt: false, requestId};
  const hooks = ownerCommandOperation({replan: replan || (async () => decisionId), now: clock});
  // The receipt is planned against the CAPTURED revision, not the current one: a Person that moved since the owner decided makes the writer's own fence refuse and the command never refreshes its authorization.
  const outcome = await receiptedWrite(env, {requestId, operation: OWNER_COMMAND_OPERATION, origin, target, expectedRevision: plan.decision.revision, digest, now: clock, policy}, {
    atomic: true,
    readback: hooks.readback,
    revalidate: hooks.revalidate,
    run: ctx => writeOwnerCommand(env, plan.decision, ctx, clock),
  });
  return {...outcome, requestId};
}

// Test seam: the writer of one planned decision exactly as `applyOwnerCommand` runs it.
export const __write = writeOwnerCommand;
