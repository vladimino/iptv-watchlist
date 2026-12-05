// AIR-754 / ADR 0236 (Accepted) card S3, ADR 0242: the PURE, OFFLINE reconciliation plan of the Canonical Person (decision 11, steps 3 and 4).
// No I/O, no D1, no clock, no provider call. Nothing in the Worker imports this module; it is the proof and the plan that the production operation O2 later executes with the dormant writers of card S2
// (`mergePersons`, `splitPerson`) under its own owner-approved contract. It is NOT a second resolver: every identity decision is the single `canonicalPersons` of src/domain/canonical-person.js, run over the stored
// evidence; this module only turns its answer into bounded, resumable, replay-safe work units and into the validation that proves them. It never writes, merges or deletes a row: a unit only names which
// Persons a writer will join and what that writer is expected to leave behind.
//
// What a unit is. At the baseline every legacy row is its own record and its own Person (decision 11 step 1). A resolved human of two or more records is ONE unit: one `mergePersons` command over the Persons that
// hold its records. A human is never cut to fit a number: a human that one writer batch cannot carry is a unit of status `continuation_required`, reported with the exact bound it exceeds, counted, never
// excluded and never reported as unresolved identity or as reconciled. Only an owner `same` that no authenticated writer can execute yet (card S5) is legitimately `pending_owner_same`.
// An owner `different` and every computed candidate (conflicting native ids, ambiguous co-credit, namesakes) are constraints and findings, never units: the resolver already refused the join.
//
// Baseline and causal delta. `planReconciliation` is a function of the evidence snapshot (digested) and of the current membership; `planDelta` recomputes only the CLOSURE of the changed records
// (everything that shares a key, a credit slot or an owner pair with them, transitively) and is proven equal to the full recomputation restricted to that closure (tests). A rerun at a later watermark yields
// only the units that are still needed (already-merged humans are `applied`, a Person that now spans two humans is a `split` unit), so the plan is idempotent and interruption at any unit is resumed by the same call.
import {canonicalPersons, nativeKey} from './canonical-person.js';
import {MERGE_PERSON_CAP, MERGE_RECORD_CAP, KEY_ROWS_CAP, SPLIT_GROUP_CAP, chooseSurvivor, evidenceDigest, stableJson} from './canonical-person-membership.js';

export const RECONCILIATION_VERSION = 1;
export const UNIT_KINDS = Object.freeze(['merge', 'split']);
export const UNIT_STATUSES = Object.freeze(['ready', 'applied', 'pending_owner_same', 'continuation_required', 'blocked_by_split']);
// The caps of ONE writer command (src/canonical-person-membership.js, the arithmetic of one D1 batch of 60 statements). They classify a unit; they never shrink a human.
// `credits` is the co_credit read of the writer (CREDIT_ROWS_CAP there); it only applies to a unit whose strongest provable basis is co_credit.
export const WRITER_BOUNDS = Object.freeze({persons: MERGE_PERSON_CAP, movingRecords: MERGE_RECORD_CAP, keyRows: KEY_ROWS_CAP, credits: 400, splitGroups: SPLIT_GROUP_CAP});
// The unit of WORK an operation executes in one pass: a number of writer commands, never a number of humans or records of the model. A cursor (the last unit id) resumes it.
export const DEFAULT_BATCH_UNITS = 20;
const BASIS_ORDER = ['same_key', 'external_bridge', 'co_credit'];

const text = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sorted = values => [...new Set(values)].sort(text);
const records = value => (Array.isArray(value) ? value : []);
// The position of a unit in the execution order (corrections first, then joins, each by unit id). A cursor is such a position, so it stays valid when finished units have left a recomputed plan.
export const unitOrder = unit => (unit.kind === 'split' ? '0:' : '1:') + unit.unitId;

// The caller's current membership: recordId -> personId. Absent means the baseline (every record is its own Person, decision 11 step 1).
function personOf(membership, recordId) {
  if (!membership) return recordId;
  const value = membership instanceof Map ? membership.get(recordId) : membership[recordId];
  return typeof value === 'string' && value ? value : recordId;
}

// A digest of the evidence snapshot a plan was computed from: the proof that O2 executes the plan on the data it was proven for, and the identity of a plan at a watermark.
export async function snapshotDigest({persons, externalIds, credits, films, decisions} = {}) {
  const byId = list => records(list).map(item => stableJson(item)).sort(text);
  return evidenceDigest({v: RECONCILIATION_VERSION, persons: byId(persons), externalIds: byId(externalIds), credits: byId(credits), films: byId(films), decisions: byId(decisions)});
}

// The links of a human that a writer can PROVE: the owner basis is not among them (mergePersons refuses `decisions` until the owner authority of card S5 exists).
function provableBasis(human) {
  const present = new Set(human.links.map(link => link.basis));
  return BASIS_ORDER.find(basis => present.has(basis)) ?? null;
}

function boundsOf(memberIds, personIds, input, basis) {
  const set = new Set(memberIds);
  const held = new Set(personIds);
  const survivor = chooseSurvivor(personIds.map(id => ({id, keys: []})));
  const keyRows = records(input.externalIds).filter(row => set.has(row.recordId)).length;
  const movingRecords = memberIds.filter(recordId => input.personOf(recordId) !== survivor).length;
  const credits = basis === 'co_credit' ? new Set(records(input.credits).filter(credit => set.has(credit.personId)).map(credit => credit.filmId + '\n' + credit.personId + '\n' + credit.role)).size : 0;
  return {persons: held.size, movingRecords, keyRows, credits};
}

function exceeded(bounds, kind = 'merge') {
  const over = [];
  if (kind === 'split') {
    if (bounds.groups > WRITER_BOUNDS.splitGroups) over.push({bound: 'splitGroups', value: bounds.groups, cap: WRITER_BOUNDS.splitGroups});
    return over;
  }
  if (bounds.persons > WRITER_BOUNDS.persons) over.push({bound: 'persons', value: bounds.persons, cap: WRITER_BOUNDS.persons});
  if (bounds.movingRecords > WRITER_BOUNDS.movingRecords) over.push({bound: 'movingRecords', value: bounds.movingRecords, cap: WRITER_BOUNDS.movingRecords});
  if (bounds.keyRows > WRITER_BOUNDS.keyRows) over.push({bound: 'keyRows', value: bounds.keyRows, cap: WRITER_BOUNDS.keyRows});
  if (bounds.credits > WRITER_BOUNDS.credits) over.push({bound: 'credits', value: bounds.credits, cap: WRITER_BOUNDS.credits});
  return over;
}

// THE PLAN. input: {persons, externalIds, credits, films, decisions} exactly as canonicalPersons takes them (externalIds selects the evidence mode and is required here: a plan is made from stored evidence),
// membership: current recordId -> personId (default the baseline), watermark: caller data copied into the plan (the canonical_revision watermark and time the snapshot was read at), batchUnits: units per pass.
export async function planReconciliation(input = {}, {membership = null, watermark = null, batchUnits = DEFAULT_BATCH_UNITS} = {}) {
  if (!Array.isArray(input.externalIds)) throw new Error('reconciliation_needs_evidence_mode');
  if (!Number.isInteger(batchUnits) || batchUnits < 1) throw new Error('reconciliation_invalid_batch');
  const view = {...input, personOf: id => personOf(membership, id)};
  const decisions = records(input.decisions);
  // The full model (every owner decision) and the model a writer can prove (owner `same` removed; `different` kept: it is a constraint any writer must respect, and the resolver refuses the join).
  const full = canonicalPersons({persons: input.persons, externalIds: input.externalIds, credits: input.credits, films: input.films, decisions});
  const writerDecisions = decisions.filter(decision => decision?.verdict !== 'same');
  const proven = writerDecisions.length === decisions.length ? full : canonicalPersons({persons: input.persons, externalIds: input.externalIds, credits: input.credits, films: input.films, decisions: writerDecisions});
  const roleLinks = records(input.persons).some(person => records(person?.roleLinks).length);
  if (roleLinks) throw new Error('reconciliation_role_links_are_owner_same_decisions: pass them as decisions');
  const digest = await snapshotDigest(input);

  const units = [];
  const settled = [];
  // A Person that holds records of SEVERAL resolved humans (a wrong link merged earlier, or evidence that arrived or was rejected since) is corrected by a native-closed split, never left merged (ADR 0242 decision 3).
  const byPerson = new Map();
  for (const recordId of records(input.persons).map(person => person?.id).filter(id => typeof id === 'string')) {
    const person = view.personOf(recordId);
    if (!byPerson.has(person)) byPerson.set(person, []);
    byPerson.get(person).push(recordId);
  }
  for (const [personId, recordIds] of [...byPerson.entries()].sort((a, b) => text(a[0], b[0]))) {
    if (recordIds.length < 2) continue;
    const groups = new Map();
    for (const recordId of recordIds) {
      const human = proven.humanOf[recordId];
      if (!groups.has(human)) groups.set(human, []);
      groups.get(human).push(recordId);
    }
    if (groups.size < 2) continue;
    const parts = [...groups.entries()].map(([humanId, ids]) => ({humanId, recordIds: ids.sort(text)})).sort((a, b) => text(a.recordIds[0], b.recordIds[0]));
    // The Person keeps the part that holds its own id (or the first part); the others are separated, so the number of NEW Persons is parts - 1 and a group above the writer cap is a continuation.
    const bounds = {groups: parts.length - 1, records: recordIds.length};
    const over = exceeded(bounds, 'split');
    const fingerprint = await evidenceDigest({kind: 'split', personId, parts});
    units.push({unitId: 'recon:split:' + fingerprint.slice(0, 24), splitId: 'recon:split:' + fingerprint.slice(0, 24), kind: 'split', personId, parts, recordIds: sorted(recordIds), bounds, status: over.length ? 'continuation_required' : 'ready', exceeds: over});
  }
  // A merge over a Person that still spans two humans cannot be proven by the writer (its set would pull a foreign record): it waits for the split of that Person (stage order: corrections first).
  const splitting = new Map(units.filter(unit => unit.kind === 'split').map(unit => [unit.personId, unit.unitId]));
  for (const human of proven.humans) {
    const memberIds = human.memberIds;
    const holders = sorted(memberIds.map(view.personOf));
    if (holders.length === 1 && memberIds.length === 1) continue; // a human of one record: nothing to reconcile
    if (holders.length === 1) { settled.push({humanId: human.id, personId: holders[0], recordIds: memberIds}); continue; }
    const basis = provableBasis(human);
    const bounds = boundsOf(memberIds, holders, view, basis);
    const over = exceeded(bounds);
    const fingerprint = await evidenceDigest({kind: 'merge', humanId: human.id, members: memberIds, holders, basis});
    const unit = {
      unitId: 'recon:merge:' + fingerprint.slice(0, 24),
      mergeId: 'recon:merge:' + fingerprint.slice(0, 24),
      kind: 'merge',
      humanId: human.id,
      personIds: holders,
      recordIds: memberIds,
      basis,
      links: human.links.map(link => ({basis: link.basis, key: link.key ?? null, personIds: link.personIds})),
      bounds,
      status: over.length ? 'continuation_required' : 'ready',
      exceeds: over
    };
    const waiting = sorted(holders.filter(id => splitting.has(id)).map(id => splitting.get(id)));
    if (waiting.length) { unit.status = 'blocked_by_split'; unit.after = waiting; }
    if (!basis) { unit.status = 'continuation_required'; unit.exceeds = [{bound: 'basis', value: 0, cap: 1}]; }
    units.push(unit);
  }
  // The pending owner `same` decisions: humans of the FULL model that the writer-provable model keeps apart. Reported with the decisions they wait for; never applied, never an error.
  const pending = [];
  for (const human of full.humans) {
    const parts = sorted(human.memberIds.map(id => proven.humanOf[id]));
    if (parts.length < 2) continue;
    const owners = human.links.filter(link => link.basis === 'owner').map(link => ({personIds: link.personIds, at: link.at ?? null}));
    const holders = sorted(human.memberIds.map(view.personOf));
    pending.push({unitId: 'recon:owner:' + (await evidenceDigest({humanId: human.id, members: human.memberIds})).slice(0, 24), kind: 'merge', status: holders.length === 1 ? 'applied' : 'pending_owner_same', humanId: human.id, personIds: holders, recordIds: human.memberIds, provableParts: parts, decisions: owners});
  }
  // Stage order: corrections (splits) before joins; within a stage by unit id. A pass never mixes a join with the split it waits for.
  units.sort((a, b) => UNIT_KINDS.indexOf(b.kind) - UNIT_KINDS.indexOf(a.kind) || text(a.unitId, b.unitId));
  const ready = units.filter(unit => unit.status === 'ready');
  const batches = [];
  for (let index = 0; index < ready.length; index += batchUnits) {
    const slice = ready.slice(index, index + batchUnits);
    batches.push({index: batches.length, unitIds: slice.map(unit => unit.unitId), cursor: unitOrder(slice[slice.length - 1])});
  }
  const totals = {
    records: proven.totals.persons,
    humans: proven.totals.humans,
    ready: ready.length,
    applied: settled.length + pending.filter(item => item.status === 'applied').length,
    pendingOwnerSame: pending.filter(item => item.status === 'pending_owner_same').length,
    continuationRequired: units.filter(unit => unit.status === 'continuation_required').length,
    blockedBySplit: units.filter(unit => unit.status === 'blocked_by_split').length,
    merges: units.filter(unit => unit.kind === 'merge').length,
    splits: units.filter(unit => unit.kind === 'split').length,
    candidates: proven.candidates.length,
    issues: proven.issues.length
  };
  // `complete` is the only statement of success: nothing left to execute AND nothing that a bound or a missing owner writer kept out. A fail-closed refusal is never completion.
  const complete = totals.ready === 0 && totals.pendingOwnerSame === 0 && totals.continuationRequired === 0 && totals.blockedBySplit === 0;
  return {
    version: RECONCILIATION_VERSION,
    watermark: watermark ?? null,
    snapshot: digest,
    bounds: WRITER_BOUNDS,
    batchUnits,
    totals,
    complete,
    units,
    pendingOwner: pending.filter(item => item.status === 'pending_owner_same'),
    settled,
    batches,
    candidates: proven.candidates,
    issues: proven.issues
  };
}

// The next pass after an interruption: the ready units that follow the cursor (the `unitOrder` of the last unit the previous pass finished), at most `batchUnits`. With no cursor, the first pass. A cursor names a position, so a plan
// recomputed from the live membership resumes at the same place even though finished units have left it.
export function nextBatch(plan, cursor = null) {
  const ready = plan.units.filter(unit => unit.status === 'ready' && (cursor === null || text(unitOrder(unit), cursor) > 0));
  return ready.slice(0, plan.batchUnits);
}

// The exact input of the writer for one merge unit. `revisions` are the live canonical_revision of EVERY listed Person (read by the operation at execution time, never planned in advance).
export function mergeInput(unit, {revisions, at, guards} = {}) {
  if (unit?.kind !== 'merge' || unit.status !== 'ready') throw new Error('reconciliation_unit_not_mergeable');
  const missing = unit.personIds.filter(id => !Number.isInteger(revisions?.[id]));
  if (missing.length) throw new Error('reconciliation_revisions_missing');
  return {mergeId: unit.mergeId, personIds: unit.personIds, expectedRevisions: Object.fromEntries(unit.personIds.map(id => [id, revisions[id]])), basis: unit.basis, at, ...(guards ? {guards} : {})};
}

// The exact input of splitPerson for a split unit: the smallest part stays; each other part leaves as one native-closed group per call.
export function splitInputs(unit, {revision, at, guards} = {}) {
  if (unit?.kind !== 'split' || unit.status !== 'ready') throw new Error('reconciliation_unit_not_splittable');
  const [stay, ...leave] = [...unit.parts].sort((a, b) => b.recordIds.length - a.recordIds.length || text(a.recordIds[0], b.recordIds[0]));
  void stay;
  return leave.map(part => ({splitId: unit.splitId + ':' + part.recordIds[0], personId: unit.personId, expectedRevision: revision, separate: part.recordIds, at, ...(guards ? {guards} : {})}));
}

// ---- the causal delta ----

// The closure of a set of records: every record that shares a key (native keys included, from the record id), a credit slot (film and role) or an owner pair with a member, transitively. The resolver's decision about
// a record depends only on the records in its closure, so recomputing the closure alone answers exactly as recomputing everything (proven in the tests against the full run).
export function affectedClosure(input = {}, seedRecordIds = []) {
  const ids = new Set(records(input.persons).map(person => person?.id).filter(id => typeof id === 'string'));
  const links = new Map();
  const touch = (token, id) => { if (!links.has(token)) links.set(token, new Set()); links.get(token).add(id); };
  for (const id of ids) {
    const native = nativeKey(id);
    if (native) touch('key\n' + native.scheme + '\n' + native.value, id);
  }
  for (const row of records(input.externalIds)) if (ids.has(row.recordId)) touch('key\n' + row.scheme + '\n' + row.value, row.recordId);
  for (const credit of records(input.credits)) if (ids.has(credit.personId)) touch('slot\n' + credit.filmId + '\n' + credit.role, credit.personId);
  for (const decision of records(input.decisions)) {
    const pair = records(decision?.personIds).filter(id => ids.has(id));
    if (pair.length === 2) { touch('owner\n' + pair.join('\n'), pair[0]); touch('owner\n' + pair.join('\n'), pair[1]); }
  }
  const byRecord = new Map();
  for (const [token, members] of links) for (const id of members) { if (!byRecord.has(id)) byRecord.set(id, []); byRecord.get(id).push(token); }
  const seen = new Set();
  const queue = sorted(seedRecordIds).filter(id => ids.has(id));
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const token of byRecord.get(id) || []) for (const other of links.get(token)) if (!seen.has(other)) queue.push(other);
  }
  return sorted([...seen]);
}

// The part of an input that concerns a set of records.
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

// THE DELTA at a later watermark: the rows committed after the baseline are `changedRecordIds` (the operation reads them from the canonical revision of the records). Only their closure is recomputed.
// The result is a plan of the same shape restricted to the closure plus `retired`: unit ids of the baseline plan that no longer describe any human (their evidence changed), so a caller never executes a stale unit.
export async function planDelta(baseline, input, changedRecordIds, options = {}) {
  const closure = affectedClosure(input, changedRecordIds);
  const plan = await planReconciliation(restrictInput(input, closure), options);
  const live = new Set(plan.units.map(unit => unit.unitId));
  const touched = new Set(closure);
  const retired = (baseline?.units || []).filter(unit => !live.has(unit.unitId) && (unit.recordIds || []).some(id => touched.has(id))).map(unit => unit.unitId).sort(text);
  return {...plan, closure: {records: closure.length, recordIds: closure}, retired, baselineSnapshot: baseline?.snapshot ?? null};
}

// ---- the validation ----

// The claim of every key, derived from the membership exactly as the store does (ADR 0242): a NATIVE key belongs to the Person that holds the records carrying it; a bridge-only key to the Person of the one resolved
// human whose members hold it as a trusted, non-rejected row. Returns the keys with competing effective owners (should be none) and the derived claims.
export function deriveClaims(input, membership) {
  const personById = id => personOf(membership, id);
  const native = new Map();
  for (const person of records(input.persons)) {
    const key = nativeKey(person.id);
    if (!key) continue;
    const token = key.scheme + ':' + key.value;
    if (!native.has(token)) native.set(token, new Set());
    native.get(token).add(personById(person.id));
  }
  const bridge = new Map();
  for (const row of records(input.externalIds)) {
    if (!row.trusted || row.conflicting) continue;
    const token = row.scheme + ':' + row.value;
    if (native.has(token)) continue;
    if (!bridge.has(token)) bridge.set(token, new Set());
    bridge.get(token).add(personById(row.recordId));
  }
  const claims = {};
  const competing = [];
  for (const [token, holders] of [...native.entries()].sort((a, b) => text(a[0], b[0]))) {
    if (holders.size === 1) claims[token] = [...holders][0]; else competing.push({key: token, kind: 'native', personIds: sorted([...holders])});
  }
  for (const [token, holders] of [...bridge.entries()].sort((a, b) => text(a[0], b[0]))) {
    if (holders.size === 1) claims[token] = [...holders][0]; else competing.push({key: token, kind: 'bridge', personIds: sorted([...holders])});
  }
  return {claims, competing};
}

// The facts of a record WITHOUT their Person: what must be byte-identical before and after a reconciliation (membership moves, data never does).
export function factsDigest(facts = {}) {
  const strip = list => records(list).map(item => { const {personId, person_id, ...rest } = item; void personId; void person_id; return stableJson(rest); }).sort(text);
  return evidenceDigest({records: strip(facts.records), externalIds: strip(facts.externalIds), aliases: strip(facts.aliases), credits: strip(facts.credits)});
}

// The VALIDATION of a reconciled state against its evidence snapshot, a pure function. `facts` is {before, after} (the lossless record-keyed rows); omit it to skip the lossless check.
// ok means: every writer-provable human is one Person, no Person spans two humans, no key has competing effective owners except the computed candidates the resolver reports, nothing was lost.
export async function validateReconciliation(input, membership, {facts = null, plan = null} = {}) {
  const current = plan || await planReconciliation(input, {membership});
  const checks = [];
  const add = (name, ok, detail = null) => checks.push({name, ok, detail});
  add('no_unexecuted_merge', current.totals.ready === 0 && !current.units.some(unit => unit.kind === 'merge' && unit.status === 'ready'), current.units.filter(unit => unit.kind === 'merge' && unit.status === 'ready').map(unit => unit.humanId));
  add('no_person_spans_two_humans', !current.units.some(unit => unit.kind === 'split'), current.units.filter(unit => unit.kind === 'split').map(unit => unit.personId));
  add('no_unbounded_remainder', current.totals.continuationRequired === 0, current.units.filter(unit => unit.status === 'continuation_required').map(unit => unit.humanId ?? unit.personId));
  add('no_pending_owner_same', current.totals.pendingOwnerSame === 0, current.pendingOwner.map(item => item.humanId));
  const claims = deriveClaims(input, membership);
  // A key with competing owners is acceptable only where the resolver itself reports it as a computed candidate (a bridge key that the evidence does not make one human); a native key never.
  const candidateKeys = new Set(current.candidates.flatMap(item => item.keys || []));
  const unexplained = claims.competing.filter(item => item.kind === 'native' || !candidateKeys.has(item.key));
  add('zero_competing_effective_owners', unexplained.length === 0, unexplained);
  // With an explicit membership every record must be mapped: a record without a Person is a lost record, never silently its own Person.
  const unmapped = membership ? records(input.persons).map(person => person?.id).filter(id => (membership instanceof Map ? !membership.has(id) : typeof membership[id] !== 'string')) : [];
  add('every_record_has_one_person', unmapped.length === 0, unmapped);
  if (facts) {
    const [before, after] = await Promise.all([factsDigest(facts.before), factsDigest(facts.after)]);
    add('lossless_facts_identical', before === after, {before, after});
  }
  return {ok: checks.every(check => check.ok), complete: current.complete, checks, plan: current.totals, claims: claims.claims, snapshot: current.snapshot};
}

// ---- the validation query (read-only SQL over the 0058 schema) ----
// Each query returns ONE row `{n}` and is expected to return 0 at a reconciled, validated state; none writes. They are a cheap, indexed second check that does not replace the resolver's answer
// (validateReconciliation): they prove the structural invariants the schema can express (a native key is held by one Person, every claim is held by the Person that holds its evidence, no record is lost).
export const RECONCILIATION_VALIDATION_SQL = Object.freeze({
  nativeKeyOnTwoPersons: "SELECT COUNT(*) AS n FROM (SELECT scheme, value FROM (SELECT 'tmdb_person' AS scheme, substr(record_id, CASE WHEN record_id GLOB 'person:tmdb_actor/*' THEN 19 ELSE 22 END) AS value, person_id FROM person_record WHERE record_id GLOB 'person:tmdb_actor/*' OR record_id GLOB 'person:tmdb_director/*' UNION ALL SELECT 'letterboxd_person', substr(record_id, CASE WHEN record_id GLOB 'person:actor/*' THEN 14 ELSE 17 END), person_id FROM person_record WHERE record_id GLOB 'person:actor/*' OR record_id GLOB 'person:director/*') GROUP BY scheme, value HAVING COUNT(DISTINCT person_id) > 1)",
  claimHeldElsewhere: "SELECT COUNT(*) AS n FROM person_key_claim c WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = c.person_id)",
  redirectCycle: "SELECT COUNT(*) AS n FROM person_redirect a JOIN person_redirect b ON b.from_id = a.to_person_id",
  retiredPersonWithRecords: "SELECT COUNT(*) AS n FROM person_redirect d JOIN person_record r ON r.person_id = d.from_id",
  evidenceOwnedByOtherPerson: "SELECT COUNT(*) AS n FROM person_record_external_id e JOIN person_record r ON r.record_id = e.record_id WHERE e.person_id <> r.person_id",
  aliasOwnedByOtherPerson: "SELECT COUNT(*) AS n FROM person_record_alias a JOIN person_record r ON r.record_id = a.record_id WHERE a.person_id <> r.person_id",
  creditOwnedByOtherPerson: "SELECT COUNT(*) AS n FROM film_person_credit_record c JOIN person_record r ON r.record_id = c.record_id WHERE c.person_id <> r.person_id"
});
// The lossless counts that must be EQUAL before and after (membership moves, no row is created, copied or deleted): the operation reads them at the watermark and again after the last unit.
export const RECONCILIATION_COUNT_SQL = Object.freeze({
  records: 'SELECT COUNT(*) AS n FROM person_record',
  evidence: 'SELECT COUNT(*) AS n FROM person_record_external_id',
  aliases: 'SELECT COUNT(*) AS n FROM person_record_alias',
  credits: 'SELECT COUNT(*) AS n FROM film_person_credit_record'
});
