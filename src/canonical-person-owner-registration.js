// AIR-756 (ADR 0236 card S5, ADR 0242): the REGISTRATION check of one owner decision, the validation core of the later owner editor. READ-ONLY and DORMANT: nothing in the Worker imports it, it writes nothing, and storing
// the entry stays with the existing owner-review writer (an Access-protected route, not wired here). It answers one question against the REAL stored state: may this decision be registered as it is?
//
// A registered decision is `{id, action, personId, revision, at, ...}` (src/canonical-person-owner.js `decisionOf`). `id` is its STABLE identity: it is the command identity the writers consume (`ownerDecision`), so a
// retry or a re-registration of the same id with the same content is `already`, and the same id with other content is refused (`person_owner_decision_id_reused`). `personId` and `revision` are the holder and Person revision
// the owner SAW; they are validated against the current state and never refreshed: a decision about a state that is no longer current is refused (`person_owner_decision_stale`) and the owner decides again.
//   reject   the row exists, is a bridge row (a native row is fixed), is held by `personId` and is not rejected now.
//   reverse  the row exists, is held by `personId` and is rejected now (the revision is the one after that rejection).
//   detach   every listed record is held by `personId` and the Person keeps at least one record.
// Contradictions are refused, never resolved (ownerDecisionConflicts: a repeated id, a detach of a record the entry links as `same`). The writers still prove everything again at commit time; this check only keeps a decision
// that can never apply out of the store.
import {database, failed, many, one} from './film-person-authority.js';
import {readOwnerPersonSnapshot, decisionOf, ownerDecisionConflicts, OWNER_UNAVAILABLE} from './canonical-person-owner.js';
import {isNativeRow} from './canonical-person-store.js';

const ID = /^[A-Za-z0-9:_.-]{1,64}$/;
const stable = value => JSON.stringify(value, (key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);

// input: {decision, entry?}. `entry` is the payload the decision would be stored in (its `roleLinks` and current `decisions`); default: an empty entry. Returns {ok: true, already, decision}; throws a typed refusal.
export async function validateOwnerRegistration(env, input) {
  let decision;
  try { decision = decisionOf(input?.decision); } catch { throw failed('person_owner_decision_invalid'); }
  if (!ID.test(decision.id)) throw failed('person_owner_decision_invalid');
  const snapshot = await readOwnerPersonSnapshot(env);
  const stored = snapshot.decisions.get(decision.id);
  if (stored) {
    if (stable(stored) !== stable(decision)) throw failed('person_owner_decision_id_reused');
    return {ok: true, already: true, decision: stored};
  }
  const entry = input?.entry && typeof input.entry === 'object' && !Array.isArray(input.entry) ? input.entry : {};
  if (ownerDecisionConflicts({...entry, decisions: [...(Array.isArray(entry.decisions) ? entry.decisions : []), decision]}).length) throw failed('person_owner_decision_conflict');
  const db = database(env);
  const revision = Number((await one(db, "SELECT revision FROM canonical_revision WHERE kind='person' AND id=?", [decision.personId]))?.revision ?? 0);
  if (revision !== decision.revision) throw failed('person_owner_decision_stale');
  if (!(await one(db, 'SELECT 1 AS x FROM person WHERE id=?', [decision.personId])) || await one(db, 'SELECT 1 AS x FROM person_redirect WHERE from_id=?', [decision.personId])) throw failed('person_owner_decision_state');
  if (decision.action === 'detach') {
    const held = await many(db, 'SELECT record_id FROM person_record WHERE person_id=?', [decision.personId]);
    const mine = new Set(held.map(row => row.record_id));
    if (!decision.recordIds.every(id => mine.has(id)) || mine.size <= decision.recordIds.length) throw failed('person_owner_decision_state');
  } else {
    if (isNativeRow(decision.recordId, decision.scheme, decision.value)) throw failed('person_native_key_fixed');
    const row = await one(db, 'SELECT person_id,conflicting FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=?', [decision.recordId, decision.scheme, decision.value]);
    if (!row || row.person_id !== decision.personId || (decision.action === 'reject') !== (row.conflicting === 0)) throw failed('person_owner_decision_state');
  }
  return {ok: true, already: false, decision};
}

export {OWNER_UNAVAILABLE};
