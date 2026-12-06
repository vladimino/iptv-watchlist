// AIR-756 (ADR 0236 card S5, ADR 0242): the owner `same` evidence of the Canonical Person writers. WRITER-FREE and DORMANT: it reads the owner-review authority and the owner-review rows of kind
// `person` and builds (a) a snapshot the membership writers judge an owner decision by and (b) the batch predicates that pin exactly what was read. It imports only the authority reader.
//
// What an owner decision IS here. An owner decision is never an input of a writer. It is what the owner-review domain stored (`owner_review_entry`, kind `person`, `source_key` = a Person RECORD id,
// written only by the Access-protected owner path and replaced as one document under one `owner_review_authority.generation`): the `roleLinks` of a stored entry are the owner's `same` decisions between that
// record and the linked one (the AIR-126 contract, which the pure resolver already reads). The writers read the rows themselves, so a caller can neither supply nor forge a decision. There is no stored owner
// `different` verdict: ADR 0242 turns a legitimate `different` into a row rejection or a native-closed detach, which are their own commands.
//
// The snapshot is the authority consistency contract of src/owner-review-d1.js `readFenced` (ADR 0081 decision 3), bounded: the marker is D1-authoritative, EVERY `person` row carries the generation read, the marker
// did not move while the rows were read, and every payload has the stored shape. It is the WHOLE `person` row set (an owner edge is itself candidate evidence: incoming edges can only be found by reading the rows, so
// no caller-chosen record set may filter them). Held rows (the canonical row was not proven) contribute no edge. A row set over OWNER_ROWS_CAP is a TECHNICAL refusal (`film_person_bounded`), never an identity verdict.
//
// Proof. Every owner-review commit replaces all rows at a raised `generation` in one batch, so pinning `mode = d1`, the generation, that no `person` row carries another generation and the exact row count pins the
// whole row set: a commit between the read and the writer's batch (any decision added, changed or removed, even a same-count replacement) fails the batch with nothing written. Absent tables, mode `r2`, an unreadable
// marker, a stale or mixed row generation, a malformed row or a marker that moved while the rows were read all fail closed with `person_owner_authority_unavailable`.
import {database, failed, many, one} from './film-person-authority.js';

export const OWNER_UNAVAILABLE = 'person_owner_authority_unavailable';
export const OWNER_ROWS_CAP = 2000;
export const OWNER_CLOSURE_CAP = 64;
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

// Read only. Returns the generation, the row count (pinned) and the edge lists by record id.
export async function readOwnerPersonSnapshot(env) {
  const db = database(env);
  const before = await marker(db);
  let page;
  try { page = await many(db, "SELECT source_key,identity_state,payload_json,generation FROM owner_review_entry WHERE kind='person' ORDER BY source_key LIMIT ?", [OWNER_ROWS_CAP + 1]); } catch { throw failed(OWNER_UNAVAILABLE); }
  if (page.length > OWNER_ROWS_CAP) throw failed('film_person_bounded');
  const out = new Map();
  for (const row of page) {
    if (!isId(row.source_key) || Number(row.generation) !== before.generation) throw failed(OWNER_UNAVAILABLE);
    let payload;
    try { payload = JSON.parse(row.payload_json); } catch { throw failed(OWNER_UNAVAILABLE); }
    const links = linksOf(row.source_key, row.identity_state, payload);
    if (links.length) out.set(row.source_key, links);
  }
  const after = await marker(db);
  if (after.generation !== before.generation || after.writes !== before.writes) throw failed(OWNER_UNAVAILABLE);
  return {generation: before.generation, rowCount: page.length, out};
}

// The connected component(s) of the seed records over the stored edges, in both directions and transitively. Returns the closure ids (sorted), the resolver-shaped `persons` (`{id, roleLinks}`: the OUTGOING
// links of each member that has a row) and the link tuples (digest). A closure over OWNER_CLOSURE_CAP is a technical refusal.
export function ownerClosure(snapshot, seeds) {
  const adjacent = new Map();
  const add = (a, b) => { if (!adjacent.has(a)) adjacent.set(a, new Set()); adjacent.get(a).add(b); };
  for (const [from, links] of snapshot.out) for (const link of links) { add(from, link.id); add(link.id, from); }
  const seen = new Set();
  const queue = [...new Set(seeds)];
  for (const id of queue) seen.add(id);
  for (let at = 0; at < queue.length; at += 1) {
    for (const next of adjacent.get(queue[at]) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); if (seen.size > OWNER_CLOSURE_CAP) throw failed('film_person_bounded'); }
  }
  if (seen.size > OWNER_CLOSURE_CAP) throw failed('film_person_bounded');
  const ids = [...seen].sort();
  const persons = ids.filter(id => snapshot.out.has(id)).map(id => ({id, roleLinks: snapshot.out.get(id)}));
  const links = persons.flatMap(item => item.roleLinks.map(link => [item.id, link.id, link.at, link.reason]));
  return {ids, persons, links};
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
