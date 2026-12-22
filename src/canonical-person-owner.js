// AIR-756 (ADR 0236 card S5, ADR 0242): the owner `same` evidence of the Canonical Person writers. WRITER-FREE and DORMANT: it reads the owner-review authority and the owner-review rows of kind
// `person` and builds (a) a snapshot the membership writers judge an owner decision by and (b) the batch predicates that pin exactly what was read. It imports only the authority reader.
//
// What an owner decision IS here. An owner decision is never an input of a writer. It is what the owner-review domain stored (`owner_review_entry`, kind `person`, `source_key` = a Person RECORD id,
// written only by the Access-protected owner path and replaced as one document under one `owner_review_authority.generation`): the `roleLinks` of a stored entry are the owner's `same` decisions between that
// record and the linked one (the AIR-126 contract, which the pure resolver already reads). The writers read the rows themselves, so a caller can neither supply nor forge a decision. There is no stored owner
// `different` verdict: ADR 0242 turns a legitimate `different` into a row rejection or a native-closed detach, which are their own commands. Those commands are authenticated the same way: the entry payload may
// carry `decisions` (AIR-756 slice 4, no schema change): `{id, action: 'reject'|'reverse', personId, revision, scheme, value, recordId, at}` or `{id, action: 'detach', personId, revision, recordIds, at}` (personId and revision are the holder and Person revision the owner saw). A writer is handed only a decision ID; it
// reads the decision from the snapshot, derives source, time and provenance from it, and refuses an ID that is not stored (`person_owner_decision_unproven`). Decision IDs are unique across the snapshot.
//
// The snapshot is the authority consistency contract of src/owner-review-d1.js `readFenced` (ADR 0081 decision 3), bounded: the marker is D1-authoritative, EVERY `person` row carries the generation read, the marker
// did not move while the rows were read, and every payload has the stored shape. It is one bounded read of the `person` rows (incoming edges can only be found by reading the rows, so the writer never drops a link: see ownerIncident). Held rows (the canonical row was not proven) contribute no edge. A row set over OWNER_ROWS_CAP is a TECHNICAL refusal (`film_person_bounded`), never an identity verdict.
//
// Proof. Every owner-review commit replaces all rows at a raised `generation` in one batch, so pinning `mode = d1`, the generation, that no `person` row carries another generation and the exact row count pins the
// whole row set: a commit between the read and the writer's batch (any decision added, changed or removed, even a same-count replacement) fails the batch with nothing written. Absent tables, mode `r2`, an unreadable
// marker, a stale or mixed row generation, a malformed row or a marker that moved while the rows were read all fail closed with `person_owner_authority_unavailable`.
import {database, failed, many, one} from './film-person-authority.js';

export const OWNER_UNAVAILABLE = 'person_owner_authority_unavailable';
export const OWNER_ROWS_CAP = 2000;
export const DECISION_UNPROVEN = 'person_owner_decision_unproven';
const ACTIONS = new Set(['reject', 'reverse', 'detach', 'merge']);
// AIR-982 S6b (ADR 0270 decision 7): the largest set one merge decision names. Mirrors MERGE_PERSON_CAP of src/domain/canonical-person-membership.js (tests/canonical-person-owner-merge.mjs asserts they agree).
export const OWNER_MERGE_PERSON_CAP = 19;
const text = (value, cap) => typeof value === 'string' && value.length > 0 && value.length <= cap;
const isWrites = value => value === 'open' || value === 'held';
const isId = value => typeof value === 'string' && value.startsWith('person:');

async function marker(db) {
  let row;
  try { row = await one(db, 'SELECT mode,generation,writes FROM owner_review_authority WHERE id=1'); } catch { throw failed(OWNER_UNAVAILABLE); }
  const generation = Number(row?.generation);
  if (!row || row.mode !== 'd1' || !isWrites(row.writes) || !Number.isSafeInteger(generation) || generation < 0) throw failed(OWNER_UNAVAILABLE);
  return {generation, writes: row.writes};
}

// The stored shape of one entry: a plain object whose `roleLinks`, when present, is a list of `{id}` objects naming Person records. Anything else is a damaged snapshot, not an absent decision.
function linksOf(sourceKey, state, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw failed(OWNER_UNAVAILABLE);
  if (payload.roleLinks !== undefined && !Array.isArray(payload.roleLinks)) throw failed(OWNER_UNAVAILABLE);
  const out = [];
  for (const link of payload.roleLinks ?? []) {
    if (!link || typeof link !== 'object' || Array.isArray(link) || !isId(link.id)) throw failed(OWNER_UNAVAILABLE);
    if (state === 'held' || link.id === sourceKey) continue;
    out.push({id: link.id, at: typeof link.at === 'string' ? link.at : null, reason: typeof link.reason === 'string' ? link.reason : null});
  }
  return out;
}

// One stored decision: a plain object of the documented shape, else a damaged snapshot. `recordId` of a reject/reverse decision names the row's record; a detach lists the records to separate.
export function decisionOf(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !text(entry.id, 64) || !ACTIONS.has(entry.action) || !text(entry.at, 32)) throw failed(OWNER_UNAVAILABLE);
  // AIR-982 S6a: the digest of the no-write preview the owner confirmed (src/canonical-person-owner-preview.js), carried by a decision that the Admin editor registered. Optional: older decisions have none.
  if (entry.previewDigest !== undefined && !(typeof entry.previewDigest === 'string' && /^[0-9a-f]{64}$/.test(entry.previewDigest))) throw failed(OWNER_UNAVAILABLE);
  const preview = entry.previewDigest === undefined ? {} : {previewDigest: entry.previewDigest};
  // AIR-982 S6b: the `revoked` marker. A revoked decision stays as history (its id stays unique in the snapshot) and authorizes nothing (`ownerDecision`); the owner-review revoke writer sets it.
  if (entry.revoked !== undefined && entry.revoked !== true) throw failed(OWNER_UNAVAILABLE);
  if (entry.revokedAt !== undefined && !text(entry.revokedAt, 32)) throw failed(OWNER_UNAVAILABLE);
  const revoked = entry.revoked === true ? {revoked: true, ...(entry.revokedAt === undefined ? {} : {revokedAt: entry.revokedAt})} : {};
  if (entry.revoked !== true && entry.revokedAt !== undefined) throw failed(OWNER_UNAVAILABLE);
  const revisionsOf = (value, ids) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw failed(OWNER_UNAVAILABLE);
    const keys = Object.keys(value).sort();
    if (keys.length !== ids.length || keys.some((key, index) => key !== ids[index])) throw failed(OWNER_UNAVAILABLE);
    return Object.fromEntries(keys.map(key => { if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw failed(OWNER_UNAVAILABLE); return [key, value[key]]; }));
  };
  if (entry.action === 'merge') {
    // {action:'merge', survivorId, personIds, revisions:{personId: revision}}: one revision per Person, exactly the listed Persons. personId and revision are the survivor and its revision (what the receipt targets).
    if (!isId(entry.survivorId) || !Array.isArray(entry.personIds) || entry.personIds.length < 2 || entry.personIds.length > OWNER_MERGE_PERSON_CAP || !entry.personIds.every(isId) || new Set(entry.personIds).size !== entry.personIds.length) throw failed(OWNER_UNAVAILABLE);
    const ids = [...entry.personIds].sort();
    if (!ids.includes(entry.survivorId)) throw failed(OWNER_UNAVAILABLE);
    const revisions = revisionsOf(entry.revisions, ids);
    if ((entry.personId !== undefined && entry.personId !== entry.survivorId) || (entry.revision !== undefined && entry.revision !== revisions[entry.survivorId])) throw failed(OWNER_UNAVAILABLE);
    return {id: entry.id, action: 'merge', at: entry.at, personId: entry.survivorId, revision: revisions[entry.survivorId], survivorId: entry.survivorId, personIds: ids, revisions, ...preview, ...revoked};
  }
  // The decided Person and its revision are what the owner saw when deciding; they are the authorization of the operation, never refreshed by a caller.
  if (!isId(entry.personId) || !Number.isSafeInteger(entry.revision) || entry.revision < 0) throw failed(OWNER_UNAVAILABLE);
  if (entry.action === 'detach') {
    if (!Array.isArray(entry.recordIds) || !entry.recordIds.length || !entry.recordIds.every(isId) || new Set(entry.recordIds).size !== entry.recordIds.length) throw failed(OWNER_UNAVAILABLE);
    // AIR-982 S6b: an undo is a detach that `reverts` one merge: the survivor (`personId`, `revision`) plus one pinned revision per restored id (`revisions`, exactly the ledger's restore set, never the survivor).
    if (entry.reverts !== undefined || entry.revisions !== undefined) {
      if (!text(entry.reverts, 200) || !entry.revisions || typeof entry.revisions !== 'object' || Array.isArray(entry.revisions)) throw failed(OWNER_UNAVAILABLE);
      const ids = Object.keys(entry.revisions).sort();
      if (!ids.length || ids.length > OWNER_MERGE_PERSON_CAP || !ids.every(isId) || ids.includes(entry.personId)) throw failed(OWNER_UNAVAILABLE);
      return {id: entry.id, action: 'detach', at: entry.at, personId: entry.personId, revision: entry.revision, recordIds: [...entry.recordIds].sort(), reverts: entry.reverts, revisions: revisionsOf(entry.revisions, ids), ...preview, ...revoked};
    }
    return {id: entry.id, action: 'detach', at: entry.at, personId: entry.personId, revision: entry.revision, recordIds: [...entry.recordIds].sort(), ...preview, ...revoked};
  }
  if (!isId(entry.recordId) || !text(entry.scheme, 32) || !text(entry.value, 200)) throw failed(OWNER_UNAVAILABLE);
  return {id: entry.id, action: entry.action, at: entry.at, personId: entry.personId, revision: entry.revision, recordId: entry.recordId, scheme: entry.scheme, value: entry.value, ...preview, ...revoked};
}

// REGISTRATION check for the owner editor (a later slice calls it before storing an entry). A small preliminary helper, not a history policy: it reports a repeated decision ID and a detach that separates two records
// the entry links as `same`, and never resolves them; a later correction of a row that has an earlier action is legitimate, and final validation belongs to the editor.
export function ownerDecisionConflicts(payload) {
  const list = Array.isArray(payload?.decisions) ? payload.decisions : [];
  const seen = new Set(), same = new Set((Array.isArray(payload?.roleLinks) ? payload.roleLinks : []).map(link => link?.id));
  const conflicts = [];
  for (const entry of list) {
    const d = decisionOf(entry);
    if (seen.has(d.id)) conflicts.push(['duplicate_id', d.id]);
    seen.add(d.id);
    if (d.revoked) continue;
    if (d.action === 'detach' && d.recordIds.some(id => same.has(id))) conflicts.push(['detach_of_same', d.id]);
  }
  return conflicts;
}

// Read only. Returns the generation, the row count (pinned) and the edge lists by record id.
export async function readOwnerPersonSnapshot(env) {
  const db = database(env);
  const before = await marker(db);
  let page;
  try { page = await many(db, "SELECT source_key,identity_state,payload_json,generation FROM owner_review_entry WHERE kind='person' ORDER BY source_key LIMIT ?", [OWNER_ROWS_CAP + 1]); } catch { throw failed(OWNER_UNAVAILABLE); }
  if (page.length > OWNER_ROWS_CAP) throw failed('film_person_bounded');
  const out = new Map(), decisions = new Map();
  for (const row of page) {
    if (!isId(row.source_key) || Number(row.generation) !== before.generation) throw failed(OWNER_UNAVAILABLE);
    let payload;
    try { payload = JSON.parse(row.payload_json); } catch { throw failed(OWNER_UNAVAILABLE); }
    const links = linksOf(row.source_key, row.identity_state, payload);
    if (links.length) out.set(row.source_key, links);
    if (payload.decisions !== undefined && !Array.isArray(payload.decisions)) throw failed(OWNER_UNAVAILABLE);
    for (const entry of row.identity_state === 'held' ? [] : payload.decisions ?? []) {
      const d = decisionOf(entry);
      if (decisions.has(d.id)) throw failed(OWNER_UNAVAILABLE);
      decisions.set(d.id, d);
    }
  }
  const after = await marker(db);
  if (after.generation !== before.generation || after.writes !== before.writes) throw failed(OWNER_UNAVAILABLE);
  return {generation: before.generation, rowCount: page.length, out, decisions};
}

// The stored decision with this ID, only when it is exactly the one the command is about (`match` is a predicate over the stored decision). Nothing else authenticates an owner command.
export function ownerDecision(snapshot, id, match) {
  const d = typeof id === 'string' ? snapshot.decisions.get(id) : undefined;
  // AIR-982 S6b: a revoked decision is history, never an authorization.
  if (!d || d.revoked || !match(d)) throw failed(DECISION_UNPROVEN);
  return d;
}

// The owner links the decided records are INCIDENT to (their own row, or any row that links to them), split by whether the other endpoint is inside the decided set. A link that leaves the set is relevant
// evidence the proposed set does not contain: the writer refuses it instead of dropping it and claiming a complete proof. `persons` is resolver-shaped (`{id, roleLinks}`) over the decided records only.
export function ownerIncident(snapshot, recordIds) {
  const set = new Set(recordIds);
  const persons = [], links = [], outside = [];
  for (const [from, list] of snapshot.out) {
    for (const link of list) {
      if (!set.has(from) && !set.has(link.id)) continue;
      if (set.has(from) && set.has(link.id)) links.push([from, link.id, link.at, link.reason]);
      else outside.push([from, link.id]);
    }
  }
  for (const id of [...set].sort()) if (snapshot.out.has(id)) persons.push({id, roleLinks: snapshot.out.get(id).filter(link => set.has(link.id))});
  return {persons: persons.filter(item => item.roleLinks.length), links: links.sort(), outside: outside.sort()};
}

// The batch predicates that pin a snapshot, built with the caller's fence builder (`assertion` of the membership writers), so this module needs no writer: the owner-review authority is D1-authoritative at
// exactly the generation read, no `person` row carries another generation, and the `person` rows number exactly what was read.
export function ownerSnapshotStatements(snapshot, assertion) {
  return [
    assertion("EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode='d1' AND generation=?)", [snapshot.generation]),
    assertion("NOT EXISTS (SELECT 1 FROM owner_review_entry WHERE kind='person' AND generation<>?)", [snapshot.generation]),
    assertion("(SELECT COUNT(*) FROM owner_review_entry WHERE kind='person')=?", [snapshot.rowCount]),
  ];
}
