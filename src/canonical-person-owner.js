// AIR-756 (ADR 0236 card S5, ADR 0242): the owner `same` evidence of the Canonical Person writers. WRITER-FREE and DORMANT: it reads the owner-review authority and the owner-review rows of kind
// `person` and builds (a) a snapshot the membership writers judge an owner decision by and (b) the batch predicates that pin exactly what was read. It imports only the authority reader.
//
// What an owner decision IS here. An owner decision is never an input of a writer. It is what the owner-review domain stored (`owner_review_entry`, kind `person`, `source_key` = a Person RECORD id,
// written only by the Access-protected owner path and replaced as one document under one `owner_review_authority.generation`): the `roleLinks` of a stored entry are the owner's `same` decisions between that
// record and the linked one (the AIR-126 contract, which the pure resolver already reads). The writers read the rows themselves, so a caller can neither supply nor forge a decision. There is no stored owner
// `different` verdict: ADR 0242 turns a legitimate `different` into a row rejection or a native-closed detach, which are their own commands.
//
// The snapshot is the authority consistency contract of src/owner-review-d1.js `readFenced` (ADR 0081 decision 3), bounded per work unit instead of per table: the marker is D1-authoritative, every row READ carries the
// generation read, the marker did not move while the rows were read, and every payload read has the stored shape. An owner edge is itself candidate evidence, so the reader is ADDRESSABLE: it loads, in chunks, exactly the
// rows that touch the records of the closure (the row of a record and every row that links to it, through `json_each` over `roleLinks`), until the closure is stable; no caller-chosen record set filters an edge, and
// unrelated owner rows never block a merge. Held rows (the canonical row was not proven) contribute no edge. A closure over OWNER_CLOSURE_CAP records or a chunk over OWNER_ROWS_PER_CHUNK rows is a TECHNICAL refusal
// (`film_person_bounded`), never an identity verdict; both bounds are temporary dormant limits whose exit is the shared S3/S4 bounded continuation. The scan of one chunk is a table scan of the `person` rows (no index
// on links); that cost is measured, not budgeted (AGENTS: Workers Paid baseline).
//
// Proof. Every owner-review commit replaces all rows at a raised `generation` in one batch, so pinning `mode = d1`, the generation, that no `person` row carries another generation and, per chunk read, the exact number
// of rows touching its records pins every row read: a commit between the read and the writer's batch (any decision added, changed or removed, even a same-count replacement) fails the batch with nothing written. Absent tables, mode `r2`, an unreadable
// marker, a stale or mixed row generation, a malformed row or a marker that moved while the rows were read all fail closed with `person_owner_authority_unavailable`.
import {database, failed, many, one} from './film-person-authority.js';

export const OWNER_UNAVAILABLE = 'person_owner_authority_unavailable';
export const OWNER_ROWS_PER_CHUNK = 200;
export const OWNER_CLOSURE_CAP = 64;
const CHUNK_IDS = 40;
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

const chunks = (list, size) => { const out = []; for (let at = 0; at < list.length; at += size) out.push(list.slice(at, at + size)); return out; };
const marks = list => list.map(() => '?').join(',');
// Rows that touch a chunk of records: the row of each record, or any row whose `roleLinks` names one of them.
const TOUCHING = "kind='person' AND (source_key IN (CHUNK) OR EXISTS (SELECT 1 FROM json_each(owner_review_entry.payload_json,'$.roleLinks') j WHERE json_extract(j.value,'$.id') IN (CHUNK)))";
const touching = part => TOUCHING.replace(/CHUNK/g, marks(part));

// Read only. Opens one consistent snapshot: `closure(seeds)` loads on demand, `seal()` proves the marker did not move while the rows were read, `statements(assertion)` pins what was read.
export async function openOwnerSnapshot(env) {
  const db = database(env);
  const before = await marker(db);
  const rows = new Map();
  const queried = new Set();
  const pins = [];
  const adjacent = new Map();
  const add = (a, b) => { if (!adjacent.has(a)) adjacent.set(a, new Set()); adjacent.get(a).add(b); };
  async function load(part) {
    let page;
    try { page = await many(db, 'SELECT source_key,identity_state,payload_json,generation FROM owner_review_entry WHERE ' + touching(part) + ' ORDER BY source_key LIMIT ?', [...part, ...part, OWNER_ROWS_PER_CHUNK + 1]); } catch { throw failed(OWNER_UNAVAILABLE); }
    if (page.length > OWNER_ROWS_PER_CHUNK) throw failed('film_person_bounded');
    for (const row of page) {
      if (!isId(row.source_key) || Number(row.generation) !== before.generation) throw failed(OWNER_UNAVAILABLE);
      let payload;
      try { payload = JSON.parse(row.payload_json); } catch { throw failed(OWNER_UNAVAILABLE); }
      const links = linksOf(row.source_key, row.identity_state, payload);
      rows.set(row.source_key, links);
      for (const link of links) { add(row.source_key, link.id); add(link.id, row.source_key); }
    }
    pins.push({ids: part, count: page.length});
    for (const id of part) queried.add(id);
  }
  // The connected component(s) of the seeds over the stored edges, in both directions and transitively. Returns the closure ids (sorted), the resolver-shaped `persons` (`{id, roleLinks}`: the OUTGOING links of each
  // member that has a row) and the link tuples (digest).
  async function closure(seeds) {
    for (;;) {
      const seen = new Set(seeds);
      const queue = [...seen];
      for (let at = 0; at < queue.length; at += 1) {
        for (const next of adjacent.get(queue[at]) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
        if (seen.size > OWNER_CLOSURE_CAP) throw failed('film_person_bounded');
      }
      const missing = [...seen].filter(id => !queried.has(id)).sort();
      if (!missing.length) {
        const ids = [...seen].sort();
        const persons = ids.filter(id => rows.get(id)?.length).map(id => ({id, roleLinks: rows.get(id)}));
        return {ids, persons, links: persons.flatMap(item => item.roleLinks.map(link => [item.id, link.id, link.at, link.reason]))};
      }
      for (const part of chunks(missing, CHUNK_IDS)) await load(part);
    }
  }
  async function seal() {
    const after = await marker(db);
    if (after.generation !== before.generation || after.writes !== before.writes) throw failed(OWNER_UNAVAILABLE);
  }
  // The batch predicates, built with the caller's fence builder (`assertion` of the membership writers), so this module needs no writer.
  function statements(assertion) {
    return [
      assertion("EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode='d1' AND generation=?)", [before.generation]),
      assertion("NOT EXISTS (SELECT 1 FROM owner_review_entry WHERE kind='person' AND generation<>?)", [before.generation]),
      ...pins.map(pin => assertion('(SELECT COUNT(*) FROM owner_review_entry WHERE ' + touching(pin.ids) + ')=?', [...pin.ids, ...pin.ids, pin.count])),
    ];
  }
  return {generation: before.generation, closure, seal, statements, rowsRead: () => pins.reduce((sum, pin) => sum + pin.count, 0)};
}
