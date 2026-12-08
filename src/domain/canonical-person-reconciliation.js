// AIR-754 / ADR 0236 (Accepted) card S3, ADR 0242: the PURE, OFFLINE reconciliation plan of the Canonical Person (decision 11, steps 3 and 4).
// No I/O, no D1, no clock, no provider call. Nothing in the Worker imports this module; it is the proof and the plan that the production operation O2 later executes with the dormant writers of card S2
// (`mergePersons`, `splitPerson`) under its own owner-approved contract. It is NOT a second resolver: every identity decision is the single `canonicalPersons` of src/domain/canonical-person.js (and the pure
// `planMerge` / `planSplit` of src/domain/canonical-person-membership.js); this module only turns their answers into bounded, resumable, replay-safe work units and into the validation that proves them.
// It never writes, merges or deletes a row.
//
// THE PLANNER'S PROOF IS THE WRITER'S PROOF. A unit is `ready` only if the writer, reading the stored evidence exactly as it does (`readIdentity`, `neighborEvidence`: the decided records, the other holders of
// their keys, native ids and, for a co_credit decision, credit slots, with every cap of the writer), reaches the same conclusion. `proveMerge` and `proveSplit` mirror those reads over the plan input and
// run the same resolver; the offline test runs the REAL writers on a scratch sqlite for realistic and random shapes and requires that every `ready` unit commits and every other unit is refused.
// The basis of a merge is the first of same_key, external_bridge, co_credit that proves the COMPLETE group through that view (a human joined by a native pair and by one co_credit link needs co_credit: only that basis
// loads credits). A unit the writer cannot execute is never `ready`: it is `continuation_required` (a cap, with the exact bound), `pending_owner_same` (needs a decision the decision-less writer cannot prove),
// `blocked_by_split` (waits for a correction) or `unproven`; none is excluded, none is "unresolved identity", and none makes `complete` true.
//
// Owner decisions. An owner `same` that is already realized (every record of the human held by one Person) is `applied`, never undone; one that no writer can execute yet (card S5) is `pending_owner_same`;
// an owner `different` is a constraint the resolver honours. A Person is split only when it spans several humans of the FULL model (owner decisions included): a genuine wrong link or a `different`.
//
// Baseline and causal delta. `planReconciliation` is a function of the evidence snapshot (digested) and the current membership. `planDelta` recomputes the CLOSURE of the changed records over BOTH the
// dependencies the baseline plan recorded (the humans and refused groups it saw) and the current evidence and membership, so the old and the new side of a key, credit, owner, Film-verification or
// membership change are both in it, and a removed record is a seed. The delta is never a completion claim: the final validation against the live state is.
import {canonicalPersons, nativeKey} from './canonical-person.js';
import {MERGE_PERSON_CAP, SPLIT_GROUP_CAP, connectedStep, evidenceDigest, planMerge, planSplit, stableJson} from './canonical-person-membership.js';
import {validKey} from '../canonical-person-key.js';

export const RECONCILIATION_VERSION = 2;
export const UNIT_KINDS = Object.freeze(['merge', 'split']);
export const UNIT_STATUSES = Object.freeze(['ready', 'applied', 'pending_owner_same', 'continuation_required', 'blocked_by_split', 'unproven']);
// The caps of ONE writer command, as the writer applies them (src/canonical-person-membership.js). `neighborParamBytes` is NEIGHBOR_PARAM_BYTES_CAP (the size of each bound JSON list of the other
// holders of the keys, native ids and credit slots a decision is judged and fenced against; there is no count cap); `credits` is CREDIT_ROWS_CAP (raw credit rows read for a co_credit decision or a split); `slots` is PAIR_ROWS_CAP.
// A test keeps every value equal to the writer's source. They classify a unit; they never shrink a human.
export const WRITER_BOUNDS = Object.freeze({persons: MERGE_PERSON_CAP, paramBytes: 512 * 1024, splitGroups: SPLIT_GROUP_CAP});
export const DEFAULT_BATCH_UNITS = 20;
const BASIS_ORDER = ['same_key', 'external_bridge', 'co_credit'];

const text = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sorted = values => [...new Set(values)].sort(text);
const records = value => (Array.isArray(value) ? value : []);
// The position of a unit in the execution order (corrections first, then joins, each by unit id).
export const unitOrder = unit => (unit.kind === 'split' ? '0:' : '1:') + unit.unitId;

function personOf(membership, recordId) {
  if (!membership) return recordId;
  const value = membership instanceof Map ? membership.get(recordId) : membership[recordId];
  return typeof value === 'string' && value ? value : recordId;
}
const hasMember = (membership, recordId) => (!membership ? true : membership instanceof Map ? membership.has(recordId) : typeof membership[recordId] === 'string');
const membershipEntries = (membership, ids) => ids.map(id => id + '\n' + personOf(membership, id)).sort(text);

// The input as the writer sees it: a record's name is an alias of kind `name` (the original credit text is one), no localization.
function normalize(input) {
  const persons = records(input.persons).filter(person => person && typeof person.id === 'string').map(person => {
    const aliases = records(person.aliases).filter(alias => alias?.kind === 'name' && typeof alias.value === 'string').map(alias => ({kind: 'name', value: alias.value}));
    if (typeof person.original === 'string' && person.original.trim() && !aliases.some(alias => alias.value === person.original)) aliases.push({kind: 'name', value: person.original});
    return {id: person.id, original: null, aliases, localization: null};
  });
  return {persons, externalIds: records(input.externalIds), credits: records(input.credits), films: records(input.films), decisions: records(input.decisions)};
}

export async function snapshotDigest({persons, externalIds, credits, films, decisions} = {}) {
  const byId = list => records(list).map(item => stableJson(item)).sort(text);
  return evidenceDigest({v: RECONCILIATION_VERSION, persons: byId(persons), externalIds: byId(externalIds), credits: byId(credits), films: byId(films), decisions: byId(decisions)});
}
export const membershipDigest = (input, membership) => evidenceDigest({membership: membershipEntries(membership, records(input.persons).map(person => person?.id).filter(id => typeof id === 'string'))});

// ---- the writer's view of the stored evidence ----
function buildView(norm, membership) {
  const personById = id => personOf(membership, id);
  const rowsOf = new Map(), creditsOf = new Map(), byKey = new Map(), bySlot = new Map(), recordsOfPerson = new Map(), filmVerified = new Map();
  const add = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
  for (const person of norm.persons) add(recordsOfPerson, personById(person.id), person.id);
  for (const row of norm.externalIds) { add(rowsOf, row.recordId, row); add(byKey, row.scheme + '\n' + row.value, row.recordId); }
  const seenCredit = new Set();
  for (const credit of norm.credits) {
    add(creditsOf, credit.personId, credit);
    const token = credit.filmId + '\n' + credit.personId + '\n' + credit.role;
    if (!seenCredit.has(token)) { seenCredit.add(token); add(bySlot, credit.filmId + '\n' + credit.role, credit.personId); }
  }
  for (const film of norm.films) filmVerified.set(film.id, film.verified === true);
  const personsById = new Map(norm.persons.map(person => [person.id, person]));
  // The stored key rows and distinct credit slots of a set of records, as the writer reads them (`readIdentity`): their JSON size is the bound, not a count of rows.
  const keyRowsJson = ids => JSON.stringify(ids.flatMap(id => records(rowsOf.get(id)).map(row => ({record_id: id, person_id: personById(id), scheme: row.scheme, value: row.value, trusted: row.trusted ? 1 : 0, conflicting: row.conflicting ? 1 : 0, obtained: row.obtained}))));
  const creditsJson = ids => JSON.stringify(distinctCredits(ids.flatMap(id => records(creditsOf.get(id)))).map(credit => ({film_id: credit.filmId, record_id: credit.personId, role: credit.role})));
  return {keyRowsJson, creditsJson, norm, personById, rowsOf, creditsOf, byKey, bySlot, recordsOfPerson, filmVerified, personsById};
}

// The neighbourhood the writer reads (`neighborEvidence`): the other holders of every candidate key (the explicit rows of the decided records and their native keys), of every candidate native record id,
// and, when the decision reads credits, of every (film, role) slot a decided record is credited in. Outside means: not a decided record's Person.
function neighborhood(view, decidedRecords, outside, {withSlots}) {
  const decided = new Set(decidedRecords);
  const keys = new Map();
  for (const id of decidedRecords) {
    for (const row of records(view.rowsOf.get(id))) keys.set(row.scheme + '\n' + row.value, {scheme: row.scheme, value: row.value});
    const native = nativeKey(id);
    if (native) keys.set(native.scheme + '\n' + native.value, native);
  }
  const slots = new Map();
  if (withSlots) for (const id of decidedRecords) for (const credit of records(view.creditsOf.get(id))) slots.set(credit.filmId + '\n' + credit.role, {filmId: credit.filmId, role: credit.role});
  const exceeds = [];
  const keyList = JSON.stringify([...keys.values()].map(key => [key.scheme, key.value])), slotList = JSON.stringify([...slots.values()].map(slot => [slot.filmId, slot.role]));
  if (keyList.length > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'candidateKeys', value: keyList.length, cap: WRITER_BOUNDS.paramBytes});
  if (slotList.length > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'candidateSlots', value: slotList.length, cap: WRITER_BOUNDS.paramBytes});
  // The tuples the writer reads and fences (`neighborEvidence`): one bound JSON value per list; the size of each list is the real bound (NEIGHBOR_PARAM_BYTES_CAP), not a count of holders.
  const holders = new Set(), keyTuples = new Set(), nativeTuples = new Set(), slotTuples = new Set();
  for (const [token, key] of keys) {
    for (const id of records(view.byKey.get(token))) if (!decided.has(id) && outside(id)) { holders.add(id); keyTuples.add(JSON.stringify([key.scheme, key.value, id, view.personById(id)])); }
    const natives = key.scheme === 'tmdb_person' ? ['person:tmdb_actor/' + key.value, 'person:tmdb_director/' + key.value] : key.scheme === 'letterboxd_person' ? ['person:actor/' + key.value, 'person:director/' + key.value] : [];
    for (const id of natives) if (view.personsById.has(id) && !decided.has(id) && outside(id)) { holders.add(id); nativeTuples.add(JSON.stringify([id, view.personById(id)])); }
  }
  const slotHolders = new Set();
  for (const [token, slot] of slots) for (const id of records(view.bySlot.get(token))) if (!decided.has(id) && outside(id)) { holders.add(id); slotHolders.add(id); slotTuples.add(JSON.stringify([slot.filmId, slot.role, id, view.personById(id)])); }
  const persons = sorted([...holders].map(view.personById));
  const lists = {keys: [...keyTuples].sort(text), natives: [...nativeTuples].sort(text), slots: [...slotTuples].sort(text), records: [...holders].sort(text), persons};
  for (const [list, items] of Object.entries(lists)) {
    const size = list === 'records' || list === 'persons' ? JSON.stringify(items).length : ('[' + items.join(',') + ']').length;
    if (size > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list, value: size, cap: WRITER_BOUNDS.paramBytes});
  }
  // The writer returns, for a slot holder, ONLY the credit rows at the decided slots (`neighborEvidence`: one tuple per (film, role, record)), never the rest of that holder's credits.
  const slotCredits = [];
  for (const id of [...slotHolders].sort(text)) for (const credit of records(view.creditsOf.get(id))) if (slots.has(credit.filmId + '\n' + credit.role)) slotCredits.push(credit);
  return {exceeds, neighborIds: [...holders].sort(text), slotHolders: [...slotHolders].sort(text), slotCredits};
}

const filmsOfCredits = (view, credits) => sorted(credits.map(credit => credit.filmId)).map(id => ({id, verified: view.filmVerified.get(id) === true}));
const distinctCredits = credits => credits.filter((credit, index, all) => all.findIndex(other => other.filmId === credit.filmId && other.personId === credit.personId && other.role === credit.role) === index);

// The writer's decision for a MERGE of the Persons `personIds` by `basis`: ok, or why not (`bounded` with every exceeded cap, `unproven` when the stored evidence does not make exactly these records one human by that basis).
export function proveMerge(view, personIds, basis, {chained = false} = {}) {
  const ids = sorted(personIds);
  const personRecords = id => sorted(records(view.recordsOfPerson.get(id)));
  const facts = ids.map(id => ({id, recordIds: personRecords(id), keys: sorted(personRecords(id).flatMap(record => records(view.rowsOf.get(record)).filter(row => row.trusted && !row.conflicting).map(row => row.scheme + '\n' + row.value))).map(token => { const [scheme, value] = token.split('\n'); return {scheme, value}; })}));
  const exceeds = [];
  const merge = planMerge({persons: facts});
  if (!merge.ok) {
    if (merge.reason !== 'bounded') return {ok: false, reason: 'invalid', exceeds};
    if (merge.persons) exceeds.push({bound: 'persons', value: merge.persons, cap: WRITER_BOUNDS.persons});
  }
  const movingBytes = JSON.stringify(facts.flatMap(item => item.recordIds.map(id => [id, item.id]))).length;
  if (movingBytes > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'movingRecords', value: movingBytes, cap: WRITER_BOUNDS.paramBytes});
  const decidedRecords = facts.flatMap(item => item.recordIds);
  const keyRows = view.keyRowsJson(decidedRecords).length;
  if (keyRows > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'keyRows', value: keyRows, cap: WRITER_BOUNDS.paramBytes});
  const withCredits = basis === 'co_credit';
  if (withCredits) {
    const raw = view.creditsJson(decidedRecords).length;
    if (raw > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'credits', value: raw, cap: WRITER_BOUNDS.paramBytes});
  }
  const idSet = new Set(ids);
  const outside = id => !idSet.has(view.personById(id));
  const near = neighborhood(view, decidedRecords, outside, {withSlots: withCredits});
  exceeds.push(...near.exceeds);
  if (exceeds.length) return {ok: false, reason: 'bounded', exceeds};
  const decidedSet = new Set(decidedRecords);
  const everyone = [...decidedRecords, ...near.neighborIds];
  const credits = withCredits ? distinctCredits([...decidedRecords.flatMap(id => records(view.creditsOf.get(id))), ...near.slotCredits]) : [];
  const model = canonicalPersons({
    persons: everyone.map(id => view.personsById.get(id)).filter(Boolean),
    externalIds: everyone.flatMap(id => records(view.rowsOf.get(id))),
    credits,
    films: withCredits ? filmsOfCredits(view, decidedRecords.flatMap(id => records(view.creditsOf.get(id)))) : [],
    decisions: []
  });
  const humans = new Set(decidedRecords.map(id => model.humanOf[id] ?? null));
  const human = humans.size === 1 && !humans.has(null) ? model.humans.find(item => item.id === [...humans][0]) : null;
  const personOfRecord = Object.fromEntries(decidedRecords.map(id => [id, view.personById(id)]));
  const proven = human && (chained ? connectedStep({links: human.links, personOfRecord, personIds: ids, basis}) : !human.memberIds.some(id => !decidedSet.has(id)) && human.links.some(link => link.basis === basis));
  if (!proven) return {ok: false, reason: 'unproven', exceeds};
  return {ok: true, reason: null, exceeds, survivor: merge.survivor, links: human.links};
}

// The writer's decision for a SPLIT: the Person `personId` loses the records `separate` (`splitPerson`: the whole Person is read with its caps, then the neighbourhood of the separated records).
export function proveSplit(view, personId, separate) {
  const all = sorted(records(view.recordsOfPerson.get(personId)));
  const exceeds = [];
  const movingBytes = JSON.stringify(separate.map(id => [id, personId])).length;
  if (movingBytes > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'movingRecords', value: movingBytes, cap: WRITER_BOUNDS.paramBytes});
  const keyRows = view.keyRowsJson(all).length;
  if (keyRows > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'keyRows', value: keyRows, cap: WRITER_BOUNDS.paramBytes});
  const raw = view.creditsJson(all).length;
  if (raw > WRITER_BOUNDS.paramBytes) exceeds.push({bound: 'paramBytes', list: 'credits', value: raw, cap: WRITER_BOUNDS.paramBytes});
  const outside = id => view.personById(id) !== personId;
  const near = neighborhood(view, separate, outside, {withSlots: true});
  exceeds.push(...near.exceeds);
  if (exceeds.length) return {ok: false, reason: 'bounded', exceeds};
  const own = all.flatMap(id => records(view.creditsOf.get(id)));
  const plan = planSplit({
    personId, recordIds: all, separate,
    persons: all.map(id => view.personsById.get(id)).filter(Boolean),
    externalIds: all.flatMap(id => records(view.rowsOf.get(id))),
    credits: distinctCredits(own),
    films: filmsOfCredits(view, own),
    neighborPersons: near.neighborIds.map(id => view.personsById.get(id)).filter(Boolean),
    neighborExternalIds: near.neighborIds.flatMap(id => records(view.rowsOf.get(id))),
    neighborCredits: distinctCredits(near.slotCredits)
  });
  if (!plan.ok) return {ok: false, reason: 'unproven', exceeds, why: plan.reason};
  if (plan.groups.length > WRITER_BOUNDS.splitGroups) return {ok: false, reason: 'bounded', exceeds: [{bound: 'splitGroups', value: plan.groups.length, cap: WRITER_BOUNDS.splitGroups}]};
  return {ok: true, reason: null, exceeds, groups: plan.groups};
}

// THE PLAN. input: {persons, externalIds, credits, films, decisions} as canonicalPersons takes them (externalIds required: a plan is made from stored evidence). Credits may carry `rows` (the raw stored rows of
// that credit, default 1: the writer's credit cap counts rows). membership: current recordId -> personId (default the baseline). watermark: caller data copied into the plan. revisions: the live person revisions
// (id -> revision) read at the same snapshot, kept in the plan as the manifest a later delta compares against exactly.
export async function planReconciliation(input = {}, {membership = null, watermark = null, batchUnits = DEFAULT_BATCH_UNITS, revisions = null} = {}) {
  if (!Array.isArray(input.externalIds)) throw new Error('reconciliation_needs_evidence_mode');
  if (!Number.isInteger(batchUnits) || batchUnits < 1) throw new Error('reconciliation_invalid_batch');
  if (records(input.persons).some(person => records(person?.roleLinks).length)) throw new Error('reconciliation_role_links_are_owner_same_decisions: pass them as decisions');
  const norm = normalize(input);
  const view = buildView(norm, membership);
  const ownerSame = norm.decisions.filter(decision => decision?.verdict === 'same');
  const run = decisions => canonicalPersons({persons: norm.persons, externalIds: norm.externalIds, credits: norm.credits, films: norm.films, decisions});
  const full = run(norm.decisions);
  const proven = ownerSame.length ? run(norm.decisions.filter(decision => decision?.verdict !== 'same')) : full;
  const snapshot = await snapshotDigest(input);
  const unitsOf = {merge: [], split: []};
  const settled = [];

  // 1. Corrections: a Person that holds records of several humans of the FULL model (a wrong link, a rejected bridge, an owner `different`). An owner `same` already realized is not one of them.
  const byPerson = new Map();
  for (const person of norm.persons) { const id = view.personById(person.id); if (!byPerson.has(id)) byPerson.set(id, []); byPerson.get(id).push(person.id); }
  const splitting = new Map();
  for (const [personId, recordIds] of [...byPerson.entries()].sort((a, b) => text(a[0], b[0]))) {
    if (recordIds.length < 2) continue;
    const groups = new Map();
    for (const recordId of recordIds) { const human = full.humanOf[recordId]; if (!groups.has(human)) groups.set(human, []); groups.get(human).push(recordId); }
    if (groups.size < 2) continue;
    const parts = [...groups.entries()].map(([humanId, ids]) => ({humanId, recordIds: sorted(ids)}));
    // The part that keeps the Person: the one holding the Person's own record, else the largest, then the smallest first record. The others leave, at most SPLIT_GROUP_CAP of them per command.
    // The command is judged by what the WRITER would do with it (its pure `planSplit` has no owner decisions): the groups it would produce must be EXACTLY the intended parts, or the command would undo an
    // association the full model keeps (an owner `same`). Other kept parts are tried in turn (the owner-joined part may stay where it is); if none is exact the unit is not ready.
    const preferred = parts.find(part => part.recordIds.includes(personId)) ?? [...parts].sort((a, b) => b.recordIds.length - a.recordIds.length || text(a.recordIds[0], b.recordIds[0]))[0];
    const attempts = [preferred, ...parts.filter(part => part !== preferred).sort((a, b) => text(a.recordIds[0], b.recordIds[0]))];
    let chosen = null;
    for (const keep of attempts) {
      const leaving = parts.filter(part => part !== keep).sort((a, b) => text(a.recordIds[0], b.recordIds[0]));
      const batch = leaving.slice(0, WRITER_BOUNDS.splitGroups);
      const separate = sorted(batch.flatMap(part => part.recordIds));
      const proof = proveSplit(view, personId, separate);
      const intended = batch.map(part => part.recordIds.join('\n')).sort(text);
      const writer = proof.ok ? proof.groups.map(group => group.join('\n')).sort(text) : null;
      const exact = Boolean(writer) && stableJson(writer) === stableJson(intended);
      const candidate = {keep, leaving, batch, separate, proof, exact};
      if (!chosen || (exact && !chosen.exact)) chosen = candidate;
      if (exact) break;
    }
    const {keep, leaving, batch, separate, proof, exact} = chosen;
    const ownerJoined = Boolean(proof.ok) && !exact && ownerSame.length > 0;
    const fingerprint = (await evidenceDigest({kind: 'split', personId, separate})).slice(0, 24);
    splitting.set(personId, 'recon:split:' + fingerprint);
    unitsOf.split.push({
      unitId: 'recon:split:' + fingerprint, splitId: 'recon:split:' + fingerprint, kind: 'split', personId,
      keepRecordIds: keep.recordIds, separate, parts: parts.map(part => part.recordIds), remainingAfter: leaving.length - batch.length,
      recordIds: sorted(recordIds), bounds: {groups: batch.length, records: recordIds.length},
      status: proof.ok ? (exact ? 'ready' : ownerJoined ? 'pending_owner_same' : 'unproven') : proof.reason === 'bounded' ? 'continuation_required' : 'unproven', exceeds: proof.exceeds ?? [], ...(proof.ok && !exact ? {reason: 'writer_partition_differs'} : proof.why ? {reason: proof.why} : {})
    });
  }

  // 2. Joins: one unit per human of the writer-provable model that is held by several Persons.
  const decisionsOf = memberIds => ownerSame.filter(decision => records(decision.personIds).some(id => memberIds.includes(id))).map(decision => ({personIds: decision.personIds, at: decision.at ?? null}));
  for (const human of proven.humans) {
    const memberIds = human.memberIds;
    const holders = sorted(memberIds.map(view.personById));
    if (memberIds.length === 1) continue;
    if (holders.length === 1) { settled.push({humanId: human.id, personId: holders[0], recordIds: memberIds}); continue; }
    const waiting = sorted(holders.filter(id => splitting.has(id)).map(id => splitting.get(id)));
    const base = {kind: 'merge', humanId: human.id, personIds: holders, recordIds: memberIds, links: human.links.map(link => ({basis: link.basis, key: link.key ?? null, personIds: link.personIds}))};
    const idOf = async basis => 'recon:merge:' + (await evidenceDigest({kind: 'merge', humanId: human.id, members: memberIds, holders, basis})).slice(0, 24);
    // A holder that also holds records of ANOTHER proven human of the same full human is an owner-joined Person: a decision-less writer cannot prove a set that pulls those records along.
    const foreign = holders.some(id => records(view.recordsOfPerson.get(id)).some(record => !memberIds.includes(record) && full.humanOf[record] === full.humanOf[memberIds[0]]));
    if (waiting.length) {
      const unitId = await idOf('blocked');
      unitsOf.merge.push({...base, unitId, mergeId: unitId, basis: null, status: 'blocked_by_split', after: waiting, bounds: null, exceeds: []});
      continue;
    }
    if (foreign) {
      const unitId = await idOf('owner');
      unitsOf.merge.push({...base, unitId, mergeId: unitId, basis: null, status: 'pending_owner_same', reason: 'holder_spans_owner_joined_records', decisions: decisionsOf(memberIds), bounds: null, exceeds: []});
      continue;
    }
    const present = new Set(human.links.map(link => link.basis));
    const attempts = [];
    let chosen = null;
    for (const basis of BASIS_ORDER) {
      if (!present.has(basis)) continue;
      const proof = proveMerge(view, holders, basis);
      attempts.push({basis, ...proof});
      if (proof.ok) { chosen = {basis, proof}; break; }
    }
    // A human of more Persons than one batch fences is joined in CHAINED steps: a connected subset (the largest holder first, then the holders its links reach) that the writer proves as one step; the next plan
    // (after the step moved the revisions) continues from the survivor. A step is never the whole human, so a chain ends with an ordinary unit or an empty plan.
    let step = null;
    if (!chosen) {
      const wanted = attempts.filter(attempt => attempt.reason === 'bounded' && attempt.exceeds.some(item => item.bound === 'persons'));
      for (const attempt of wanted) {
        const holderOf = record => view.personById(record);
        const chosenIds = [holders.slice().sort((a, b) => records(view.recordsOfPerson.get(b)).length - records(view.recordsOfPerson.get(a)).length || text(a, b))[0]];
        const taken = new Set(chosenIds);
        for (let grown = true; grown && taken.size < WRITER_BOUNDS.persons;) {
          grown = false;
          for (const link of human.links) {
            const held = [...new Set(link.personIds.map(holderOf))];
            if (!held.some(id => taken.has(id))) continue;
            for (const id of sorted(held)) if (!taken.has(id) && taken.size < WRITER_BOUNDS.persons) { taken.add(id); grown = true; }
          }
        }
        const ids = sorted([...taken]);
        const proof = proveMerge(view, ids, attempt.basis, {chained: true});
        if (proof.ok) { step = {basis: attempt.basis, ids, proof}; break; }
      }
    }
    if (step) {
      const unitId = 'recon:merge:' + (await evidenceDigest({kind: 'merge', humanId: human.id, members: memberIds, holders: step.ids, basis: step.basis, chained: true})).slice(0, 24);
      unitsOf.merge.push({...base, personIds: step.ids, unitId, mergeId: unitId, basis: step.basis, chained: true, remainingAfter: holders.length - step.ids.length, status: 'ready', bounds: {persons: step.ids.length, movingRecords: null}, exceeds: []});
      continue;
    }
    const unitId = await idOf(chosen ? chosen.basis : 'none');
    const bounded = attempts.filter(attempt => attempt.reason === 'bounded');
    const unit = {...base, unitId, mergeId: unitId, exceeds: []};
    const reasons = attempts.map(attempt => ({basis: attempt.basis, reason: attempt.reason}));
    if (chosen) Object.assign(unit, {basis: chosen.basis, status: 'ready', bounds: {persons: holders.length, movingRecords: memberIds.length - records(view.recordsOfPerson.get(chosen.proof.survivor)).length}});
    else if (bounded.length) Object.assign(unit, {basis: bounded[bounded.length - 1].basis, status: 'continuation_required', bounds: null, exceeds: bounded[bounded.length - 1].exceeds, attempts: reasons});
    else Object.assign(unit, {basis: null, status: 'unproven', bounds: null, attempts: reasons});
    unitsOf.merge.push(unit);
  }
  // 3. Owner `same` joins no writer can execute yet: full humans that the writer-provable model keeps apart. Realized ones are applied.
  const pending = [];
  for (const human of full.humans) {
    const parts = sorted(human.memberIds.map(id => proven.humanOf[id]));
    if (parts.length < 2) continue;
    const holders = sorted(human.memberIds.map(view.personById));
    const digest = (await evidenceDigest({humanId: human.id, members: human.memberIds})).slice(0, 24);
    pending.push({unitId: 'recon:owner:' + digest, kind: 'merge', humanId: human.id, personIds: holders, recordIds: human.memberIds, provableParts: parts, decisions: human.links.filter(link => link.basis === 'owner').map(link => ({personIds: link.personIds, at: link.at ?? null})), status: holders.length === 1 ? 'applied' : 'pending_owner_same'});
  }
  const rank = unit => UNIT_KINDS.indexOf(unit.kind);
  const units = [...unitsOf.split, ...unitsOf.merge].sort((a, b) => rank(b) - rank(a) || text(a.unitId, b.unitId));
  const ready = units.filter(unit => unit.status === 'ready');
  const batches = [];
  for (let index = 0; index < ready.length; index += batchUnits) {
    const slice = ready.slice(index, index + batchUnits);
    batches.push({index: batches.length, unitIds: slice.map(unit => unit.unitId), cursor: unitOrder(slice[slice.length - 1])});
  }
  const count = status => units.filter(unit => unit.status === status).length;
  const totals = {
    records: norm.persons.length, humans: proven.humans.length, ready: ready.length,
    applied: settled.length + pending.filter(item => item.status === 'applied').length,
    pendingOwnerSame: pending.filter(item => item.status === 'pending_owner_same').length + units.filter(unit => unit.kind === 'split' && unit.status === 'pending_owner_same').length,
    continuationRequired: count('continuation_required'), blockedBySplit: count('blocked_by_split'), unproven: count('unproven'),
    merges: units.filter(unit => unit.kind === 'merge').length, splits: units.filter(unit => unit.kind === 'split').length,
    candidates: proven.candidates.length, issues: proven.issues.length
  };
  const complete = totals.ready === 0 && totals.pendingOwnerSame === 0 && totals.continuationRequired === 0 && totals.blockedBySplit === 0 && totals.unproven === 0;
  // What a later delta needs from this plan, compactly: the groups of records whose decisions depended on each other (the humans and the refused candidate groups) and the Film verification it judged by.
  const dependencies = [...full.humans.filter(human => human.memberIds.length > 1).map(human => human.memberIds), ...full.candidates.map(item => item.personIds || []).filter(ids => ids.length > 1)].map(sorted);
  return {
    version: RECONCILIATION_VERSION, watermark: watermark ?? null, snapshot, membership: await membershipDigest(input, membership), bounds: WRITER_BOUNDS, batchUnits, totals, complete,
    units, pendingOwner: pending.filter(item => item.status === 'pending_owner_same'), settled, batches,
    candidates: proven.candidates, issues: proven.issues,
    manifest: {revisions: revisions ? {...revisions} : null, films: Object.fromEntries(norm.films.map(film => [film.id, film.verified === true]).sort((a, b) => text(a[0], b[0]))), dependencies}
  };
}

// The cursor of a pass is valid for the IMMUTABLE plan it came from: it names a position in that plan and the snapshot and membership it stands on. A plan recomputed after any change (finished units, new evidence,
// a correction) restarts at its first ready unit; finished units have left it, so a restart is idempotent and a newly eligible unit that sorts before the old position is never skipped.
export const cursorOf = (plan, unit) => ({snapshot: plan.snapshot, membership: plan.membership, position: unitOrder(unit)});
export function nextBatch(plan, cursor = null) {
  const valid = Boolean(cursor) && typeof cursor === 'object' && cursor.snapshot === plan.snapshot && cursor.membership === plan.membership;
  const ready = plan.units.filter(unit => unit.status === 'ready' && (!valid || text(unitOrder(unit), cursor.position) > 0));
  return ready.slice(0, plan.batchUnits);
}

// The exact input of the writer for one merge unit. `revisions` are the live canonical_revision of EVERY listed Person (read by the operation at execution time, never planned in advance).
export function mergeInput(unit, {revisions, at, guards} = {}) {
  if (unit?.kind !== 'merge' || unit.status !== 'ready') throw new Error('reconciliation_unit_not_mergeable');
  const missing = unit.personIds.filter(id => !Number.isInteger(revisions?.[id]));
  if (missing.length) throw new Error('reconciliation_revisions_missing');
  return {mergeId: unit.mergeId, personIds: unit.personIds, expectedRevisions: Object.fromEntries(unit.personIds.map(id => [id, revisions[id]])), basis: unit.basis, at, ...(unit.chained ? {chained: true} : {}), ...(guards ? {guards} : {})};
}

// ONE splitPerson command per unit: the kept part stays with the Person (the one holding the Person's own record, else the largest), up to SPLIT_GROUP_CAP other parts leave together and each becomes a new Person.
// `remainingAfter` more parts leave in later commands: the operation recomputes the plan after this command (the Person revision moved), so every command reads a live revision and the next one is planned from the
// state the previous one left. The split id is derived from the Person and the separated records, so a replay of the same command is the writer's proven no-op.
export function splitInput(unit, {revision, at, guards} = {}) {
  if (unit?.kind !== 'split' || unit.status !== 'ready') throw new Error('reconciliation_unit_not_splittable');
  if (!Number.isInteger(revision)) throw new Error('reconciliation_revisions_missing');
  return {splitId: unit.splitId, personId: unit.personId, expectedRevision: revision, separate: unit.separate, at, ...(guards ? {guards} : {})};
}

// ---- the causal delta ----

// The closure of a set of seed records over every dependency the decisions can have had: the CURRENT key, credit slot and owner edges, the dependencies the BASELINE plan recorded (so the old side of a
// removed bridge, credit or decision is reached), and the membership (a Person holding one closure record belongs to the closure with all its records). Seeds missing from the input are tombstones: they
// are not returned, but their recorded dependencies are.
export function affectedClosure(input = {}, seedRecordIds = [], {baseline = null, membership = null} = {}) {
  const ids = new Set(records(input.persons).map(person => person?.id).filter(id => typeof id === 'string'));
  const links = new Map();
  const touch = (token, id) => { if (!links.has(token)) links.set(token, new Set()); links.get(token).add(id); };
  for (const id of ids) { const native = nativeKey(id); if (native) touch('key\n' + native.scheme + '\n' + native.value, id); touch('person\n' + personOf(membership, id), id); }
  for (const row of records(input.externalIds)) if (ids.has(row.recordId)) touch('key\n' + row.scheme + '\n' + row.value, row.recordId);
  for (const credit of records(input.credits)) if (ids.has(credit.personId)) touch('slot\n' + credit.filmId + '\n' + credit.role, credit.personId);
  for (const decision of records(input.decisions)) {
    const pair = records(decision?.personIds).filter(id => ids.has(id));
    if (pair.length === 2) { touch('owner\n' + pair.join('\n'), pair[0]); touch('owner\n' + pair.join('\n'), pair[1]); }
  }
  // The dependencies of the baseline plan: a group of records that were decided together stays together while any member is affected.
  const groups = records(baseline?.manifest?.dependencies);
  groups.forEach((group, index) => { for (const id of group) touch('before\n' + index, id); });
  const byRecord = new Map();
  for (const [token, members] of links) for (const id of members) { if (!byRecord.has(id)) byRecord.set(id, []); byRecord.get(id).push(token); }
  const seen = new Set();
  const queue = sorted(seedRecordIds);
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const token of byRecord.get(id) || []) for (const other of links.get(token) || []) if (!seen.has(other)) queue.push(other);
  }
  return sorted([...seen].filter(id => ids.has(id)));
}

export function restrictInput(input = {}, recordIds = []) {
  const keep = new Set(recordIds);
  return {
    persons: records(input.persons).filter(person => keep.has(person?.id)),
    externalIds: records(input.externalIds).filter(row => keep.has(row.recordId)),
    credits: records(input.credits).filter(credit => keep.has(credit.personId)),
    films: input.films,
    decisions: records(input.decisions).filter(decision => records(decision?.personIds).some(id => keep.has(id)))
  };
}

// The seeds a delta stands on, derived exactly (equality, not an assumed order): every record of a Person whose revision differs from the baseline manifest or that did not exist then, every record of a
// Film whose verification differs, every record of the baseline's dependency groups that is gone, plus the caller's explicit ids (changed or removed).
export function deltaSeeds(baseline, input, {membership = null, revisions = null, changedRecordIds = [], removedRecordIds = []} = {}) {
  const ids = records(input.persons).map(person => person?.id).filter(id => typeof id === 'string');
  const present = new Set(ids);
  const seeds = new Set([...changedRecordIds, ...removedRecordIds]);
  const before = baseline?.manifest?.revisions;
  if (before && revisions) for (const id of ids) { const person = personOf(membership, id); if (before[person] !== revisions[person]) seeds.add(id); }
  const films = baseline?.manifest?.films || {};
  const verified = new Map(records(input.films).map(film => [film.id, film.verified === true]));
  const changedFilms = new Set([...Object.keys(films), ...verified.keys()].filter(id => (films[id] ?? null) !== (verified.has(id) ? verified.get(id) : null)));
  for (const credit of records(input.credits)) if (changedFilms.has(credit.filmId)) seeds.add(credit.personId);
  for (const group of records(baseline?.manifest?.dependencies)) for (const id of group) if (!present.has(id)) seeds.add(id);
  return sorted([...seeds]);
}

// THE DELTA at a later watermark. Returns a plan of the same shape for the closure only, `retired` (baseline unit ids that touch the closure and no longer describe any unit), and `scope: 'closure'`:
// it is never a statement that the whole state is reconciled. A removed or replaced record retires its old unit; the final validation against the live state is the only proof of completion.
export async function planDelta(baseline, input, options = {}) {
  const seeds = deltaSeeds(baseline, input, options);
  const closure = affectedClosure(input, seeds, {baseline, membership: options.membership});
  const plan = await planReconciliation(restrictInput(input, closure), {membership: options.membership, batchUnits: options.batchUnits, watermark: options.watermark, revisions: options.revisions});
  const live = new Set(plan.units.map(unit => unit.unitId));
  const touched = new Set([...closure, ...seeds]);
  const retired = (baseline?.units || []).filter(unit => !live.has(unit.unitId) && (unit.recordIds || []).some(id => touched.has(id))).map(unit => unit.unitId).sort(text);
  const {complete, ...rest} = plan;
  void complete;
  return {...rest, scope: 'closure', finalValidationRequired: true, seeds, closure: {records: closure.length, recordIds: closure}, retired, baselineSnapshot: baseline?.snapshot ?? null};
}

// ---- the validation ----

// The claim of every key, derived from the membership exactly as the store does (`holderSql`, ADR 0242): a key some record NATIVELY carries belongs to the one Person holding those records (none if they are
// several: a native key is never decided by a bridge row); any other key to the one Person holding it as a trusted, non-rejected row (none if several). `competing` lists the keys with no claim for that reason.
// Only keys of a valid form are claimable at all: every writer path that maintains the stored map filters by the
// shared `validKey` (KEY_FORMS, ADR 0236 decision 2 — e.g. a Letterboxd slug with spaces is not a key), so the
// derived universe applies the same filter. The stored map is NOT filtered here: an invalid stored claim stays
// visible to compareClaims as `extra` and fails parity, exactly as a missing or wrong-owner valid claim does.
export function deriveClaims(input, membership) {
  const personById = id => personOf(membership, id);
  const native = new Map();
  for (const person of records(input.persons)) {
    const key = nativeKey(person.id);
    if (!key || !validKey(key.scheme, key.value)) continue;
    const token = key.scheme + ':' + key.value;
    if (!native.has(token)) native.set(token, new Set());
    native.get(token).add(personById(person.id));
  }
  const bridge = new Map();
  const present = new Set(records(input.persons).map(person => person.id));
  for (const row of records(input.externalIds)) {
    if (!present.has(row.recordId)) continue;
    if (!validKey(row.scheme, row.value)) continue;
    const token = row.scheme + ':' + row.value;
    if (native.has(token)) continue;
    if (!bridge.has(token)) bridge.set(token, new Set());
    if (row.trusted && !row.conflicting) bridge.get(token).add(personById(row.recordId));
  }
  const claims = {};
  const competing = [];
  for (const [token, holders] of [...native.entries()].sort((a, b) => text(a[0], b[0]))) {
    if (holders.size === 1) claims[token] = [...holders][0]; else competing.push({key: token, kind: 'native', personIds: sorted([...holders])});
  }
  for (const [token, holders] of [...bridge.entries()].sort((a, b) => text(a[0], b[0]))) {
    if (holders.size === 1) claims[token] = [...holders][0]; else if (holders.size > 1) competing.push({key: token, kind: 'bridge', personIds: sorted([...holders])});
  }
  return {claims, competing};
}

// Exact bidirectional parity of the stored claim map and the derived one: missing, extra and wrong-owner claims.
export function compareClaims(stored, expected) {
  const missing = [], extra = [], wrong = [];
  for (const [key, person] of Object.entries(expected)) { if (!(key in stored)) missing.push({key, expected: person}); else if (stored[key] !== person) wrong.push({key, expected: person, stored: stored[key]}); }
  for (const [key, person] of Object.entries(stored)) if (!(key in expected)) extra.push({key, stored: person});
  return {ok: !missing.length && !extra.length && !wrong.length, missing, extra, wrong};
}

const FACT_KEYS = {records: ['record_id'], externalIds: ['record_id', 'scheme', 'value'], aliases: ['record_id', 'kind', 'value', 'source'], credits: ['film_id', 'record_id', 'role', 'source', 'source_ordinal']};
// What may change in a stored row without losing it: a rejected assertion (`trusted`, `conflicting`, its provenance events) and nothing else. Membership (`person_id`) is not part of a fact.
const MUTABLE = {externalIds: ['trusted', 'conflicting', 'provenance_json']};
const without = (item, drop) => stableJson(Object.fromEntries(Object.entries(item).filter(([key]) => !drop.includes(key))));

// The lossless comparison of the record-keyed facts between two watermarks: nothing may be lost or altered; rows that ARRIVED in between are reported, not counted against it, and a rejection (a conflicting
// bridge row) is the only permitted change of a stored row. `person_id` is membership, not fact.
export function compareFacts(before = {}, after = {}) {
  const lost = [], altered = [], added = [], rejected = [];
  const member = ['person_id', 'personId'];
  for (const table of Object.keys(FACT_KEYS)) {
    const key = row => FACT_KEYS[table].map(name => row[name]).join('\u0000');
    const now = new Map(records(after[table]).map(row => [key(row), row]));
    const seen = new Set();
    for (const row of records(before[table])) {
      const id = key(row);
      seen.add(id);
      const other = now.get(id);
      if (!other) { lost.push({table, key: id}); continue; }
      if (without(row, member) === without(other, member)) continue;
      const mutable = MUTABLE[table] || [];
      if (without(row, [...member, ...mutable]) !== without(other, [...member, ...mutable])) altered.push({table, key: id});
      else if (row.conflicting === 0 && other.conflicting === 1 && other.trusted === 0) rejected.push({table, key: id});
      else altered.push({table, key: id});
    }
    for (const [id] of now) if (!seen.has(id)) added.push({table, key: id});
  }
  return {ok: !lost.length && !altered.length, lost, altered, added, rejected};
}

// The VALIDATION of a reconciled state against its evidence snapshot, a pure function over ONE consistent snapshot: `input`, `membership` and `storedClaims` (the persisted claim map) must be read together.
// A caller-supplied plan is used only to be CHECKED against this snapshot and membership. ok means: every writer-provable human is one Person, no Person spans two humans, nothing unbounded or
// owner-pending remains, the stored claims equal the derived claims exactly, every record is mapped, and (with `facts`) nothing was lost or altered between the two watermarks.
export async function validateReconciliation(input, membership, {storedClaims, facts = null, plan = null} = {}) {
  const current = await planReconciliation(input, {membership});
  const checks = [];
  const add = (name, ok, detail = null) => checks.push({name, ok, detail});
  if (plan) add('plan_is_current', plan.snapshot === current.snapshot && plan.membership === current.membership, {plan: plan.snapshot, current: current.snapshot});
  const open = current.units.filter(unit => unit.kind === 'merge' && ['ready', 'blocked_by_split', 'unproven'].includes(unit.status));
  add('no_unexecuted_merge', open.length === 0, open.map(unit => unit.humanId));
  const splits = current.units.filter(unit => unit.kind === 'split');
  add('no_person_spans_two_humans', splits.length === 0, splits.map(unit => unit.personId));
  const bounded = current.units.filter(unit => unit.status === 'continuation_required');
  add('no_unbounded_remainder', bounded.length === 0, bounded.map(unit => unit.humanId ?? unit.personId));
  const waiting = [...current.pendingOwner, ...current.units.filter(unit => unit.status === 'pending_owner_same')];
  add('no_pending_owner_same', current.totals.pendingOwnerSame === 0 && waiting.length === 0, waiting.map(item => item.humanId));
  const derived = deriveClaims(input, membership);
  if (storedClaims === undefined) add('claims_parity', false, 'the stored claim map was not supplied');
  else { const parity = compareClaims(storedClaims, derived.claims); add('claims_parity', parity.ok, parity); }
  const candidateKeys = new Set(current.candidates.flatMap(item => item.keys || []));
  const unexplained = derived.competing.filter(item => item.kind === 'native' || !candidateKeys.has(item.key));
  add('zero_competing_effective_owners', unexplained.length === 0, unexplained);
  const unmapped = membership ? records(input.persons).map(person => person?.id).filter(id => typeof id === 'string' && !hasMember(membership, id)) : [];
  add('every_record_has_one_person', unmapped.length === 0, unmapped);
  if (facts) { const lossless = compareFacts(facts.before, facts.after); add('lossless_facts', lossless.ok, lossless); }
  return {ok: checks.every(check => check.ok), complete: current.complete, checks, plan: current.totals, claims: derived.claims, snapshot: current.snapshot};
}

// ---- the validation query (read-only SQL over the 0058 schema) ----
// Each query returns ONE row `{n}` and is expected to return 0 at a reconciled, validated state; none writes. They are a cheap, indexed second check of the structural invariants the schema can express; the exact
// claim parity is `compareClaims` over `RECONCILIATION_CLAIMS_SQL`, and the identity decision is the resolver's (`validateReconciliation`).
export const RECONCILIATION_VALIDATION_SQL = Object.freeze({
  nativeKeyOnTwoPersons: "SELECT COUNT(*) AS n FROM (SELECT scheme, value FROM (SELECT 'tmdb_person' AS scheme, substr(record_id, CASE WHEN record_id GLOB 'person:tmdb_actor/*' THEN 19 ELSE 22 END) AS value, person_id FROM person_record WHERE record_id GLOB 'person:tmdb_actor/*' OR record_id GLOB 'person:tmdb_director/*' UNION ALL SELECT 'letterboxd_person', substr(record_id, CASE WHEN record_id GLOB 'person:actor/*' THEN 14 ELSE 17 END), person_id FROM person_record WHERE record_id GLOB 'person:actor/*' OR record_id GLOB 'person:director/*') GROUP BY scheme, value HAVING COUNT(DISTINCT person_id) > 1)",
  claimNotEvidencedByItsPerson: "SELECT COUNT(*) AS n FROM person_key_claim c WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = c.person_id AND ((c.scheme = 'tmdb_person' AND r.record_id IN ('person:tmdb_actor/' || c.value, 'person:tmdb_director/' || c.value)) OR (c.scheme = 'letterboxd_person' AND r.record_id IN ('person:actor/' || c.value, 'person:director/' || c.value)) OR EXISTS (SELECT 1 FROM person_record_external_id e WHERE e.record_id = r.record_id AND e.scheme = c.scheme AND e.value = c.value)))",
  redirectCycle: "SELECT COUNT(*) AS n FROM person_redirect a JOIN person_redirect b ON b.from_id = a.to_person_id",
  retiredPersonWithRecords: "SELECT COUNT(*) AS n FROM person_redirect d JOIN person_record r ON r.person_id = d.from_id",
  evidenceOwnedByOtherPerson: "SELECT COUNT(*) AS n FROM person_record_external_id e JOIN person_record r ON r.record_id = e.record_id WHERE e.person_id <> r.person_id",
  aliasOwnedByOtherPerson: "SELECT COUNT(*) AS n FROM person_record_alias a JOIN person_record r ON r.record_id = a.record_id WHERE a.person_id <> r.person_id",
  creditOwnedByOtherPerson: "SELECT COUNT(*) AS n FROM film_person_credit_record c JOIN person_record r ON r.record_id = c.record_id WHERE c.person_id <> r.person_id"
});
// The persisted claim map, read at the same snapshot as the membership and the evidence; `compareClaims` makes the exact two-way comparison.
export const RECONCILIATION_CLAIMS_SQL = 'SELECT scheme, value, person_id FROM person_key_claim ORDER BY scheme, value';
export const claimMapOf = rows => Object.fromEntries(records(rows).map(row => [row.scheme + ':' + row.value, row.person_id]));
// Row counts, informational at a single watermark: the lossless proof between two watermarks is `compareFacts` over the record-keyed rows (counts legitimately grow by arrivals).
export const RECONCILIATION_COUNT_SQL = Object.freeze({
  records: 'SELECT COUNT(*) AS n FROM person_record',
  evidence: 'SELECT COUNT(*) AS n FROM person_record_external_id',
  aliases: 'SELECT COUNT(*) AS n FROM person_record_alias',
  credits: 'SELECT COUNT(*) AS n FROM film_person_credit_record'
});
