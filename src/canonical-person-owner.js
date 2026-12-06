// AIR-756 (ADR 0236 card S5, ADR 0242): the owner `same` evidence of the Canonical Person writers. WRITER-FREE and DORMANT: it reads the owner-review authority and the owner-review rows of kind
// `person` and builds (a) a snapshot the membership writers judge an owner decision by and (b) the batch predicates that pin exactly what was read. It imports only the authority reader.
//
// What an owner decision IS here. An owner decision is never an input of a writer. It is what the owner-review domain stored (`owner_review_entry`, kind `person`, `source_key` = a Person RECORD id,
// written only by the Access-protected owner path and replaced as one document under one `owner_review_authority.generation`): the `roleLinks` of a stored entry are the owner's `same` decisions between that
// record and the linked one (the AIR-126 contract, which the pure resolver already reads). The writers read the rows themselves, so a caller can neither supply nor forge a decision. There is no stored owner
// `different` verdict: ADR 0242 turns a legitimate `different` into a row rejection or a native-closed detach, which are their own commands. Those commands are authenticated the same way: the entry payload may
// carry `decisions` (AIR-756 slice 4, no schema change): `{id, action: 'reject'|'reverse', scheme, value, recordId, at}` or `{id, action: 'detach', recordIds, at}`. A writer is handed only a decision ID; it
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
const ACTIONS = new Set(['reject', 'reverse', 'detach']);
const DETACH_CAP = 20;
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
function decisionOf(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !text(entry.id, 64) || !ACTIONS.has(entry.action) || !text(entry.at, 32)) throw failed(OWNER_UNAVAILABLE);
  if (entry.action === 'detach') {
    if (!Array.isArray(entry.recordIds) || !entry.recordIds.length || entry.recordIds.length > DETACH_CAP || !entry.recordIds.every(isId) || new Set(entry.recordIds).size !== entry.recordIds.length) throw failed(OWNER_UNAVAILABLE);
    return {id: entry.id, action: 'detach', at: entry.at, recordIds: [...entry.recordIds].sort()};
  }
  if (!isId(entry.recordId) || !text(entry.scheme, 32) || !text(entry.value, 200)) throw failed(OWNER_UNAVAILABLE);
  return {id: entry.id, action: entry.action, at: entry.at, recordId: entry.recordId, scheme: entry.scheme, value: entry.value};
}

// REGISTRATION check for the owner editor (a later slice calls it before storing an entry): the decisions of one payload must not contradict each other or the `same` links. Two decisions on one row
// (the same action on the same scheme/value/record twice, or the same ID twice; a rejection and its later reversal are not a contradiction) and a detach that separates two records the entry links as `same` are refused instead of being resolved automatically.
export function ownerDecisionConflicts(payload) {
  const list = Array.isArray(payload?.decisions) ? payload.decisions : [];
  const seen = new Set(), rows = new Set(), same = new Set((Array.isArray(payload?.roleLinks) ? payload.roleLinks : []).map(link => link?.id));
  const conflicts = [];
  for (const entry of list) {
    const d = decisionOf(entry);
    if (seen.has(d.id)) conflicts.push(['duplicate_id', d.id]);
    seen.add(d.id);
    if (d.action === 'detach') { if (d.recordIds.filter(id => same.has(id)).length) conflicts.push(['detach_of_same', d.id]); continue; }
    const key = [d.action, d.recordId, d.scheme, d.value].join('\u0000');
    if (rows.has(key)) conflicts.push(['row_decided_twice', d.id]);
    rows.add(key);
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
  if (!d || !match(d)) throw failed(DECISION_UNPROVEN);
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
