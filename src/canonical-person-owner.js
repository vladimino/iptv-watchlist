// AIR-756 (ADR 0236 card S5, ADR 0242): the owner `same` evidence of the Canonical Person writers. WRITER-FREE and DORMANT: it reads the owner-review authority and the owner-review rows of kind
// `person` and builds (a) a token the membership writers judge an owner decision by and (b) the batch predicates that pin exactly what was read. It imports only the authority reader.
//
// What an owner decision IS here. An owner decision is never an input of a writer. It is what the owner-review domain stored (`owner_review_entry`, kind `person`, `source_key` = a Person RECORD id,
// written only by the Access-protected owner path and replaced as one document under one `owner_review_authority.generation`): the `roleLinks` of a stored entry are the owner's `same` decisions between that
// record and the linked one (the AIR-126 contract, which the pure resolver already reads). The writers read the rows themselves, so a caller can neither supply nor forge a decision. There is no stored owner
// `different` verdict: ADR 0242 turns a legitimate `different` into a row rejection or a native-closed detach, which are their own commands.
//
// Proof. Every owner-review commit raises `owner_review_authority.generation` in the same batch that replaces the rows, so pinning `mode = d1` and the generation pins EVERY row; the exact row count over the
// records read is pinned too. A commit between the read and the writer's batch (any decision added, changed or removed) therefore fails the batch with nothing written. The authority must be D1-authoritative:
// absent tables, mode `r2`, an unreadable marker, a malformed row or a marker that moved while the rows were read all fail closed with `person_owner_authority_unavailable`.
import {database, failed, many, one} from './film-person-authority.js';

export const OWNER_UNAVAILABLE = 'person_owner_authority_unavailable';
export const OWNER_RECORDS_CAP = 128;
const IDS_PER_STATEMENT = 50;
const chunks = (list, size) => { const out = []; for (let at = 0; at < list.length; at += size) out.push(list.slice(at, at + size)); return out; };
const marks = list => list.map(() => '?').join(',');
const isWrites = value => value === 'open' || value === 'held';

async function marker(db) {
  let row;
  try { row = await one(db, 'SELECT mode,generation,writes FROM owner_review_authority WHERE id=1'); } catch { throw failed(OWNER_UNAVAILABLE); }
  const generation = Number(row?.generation);
  if (!row || row.mode !== 'd1' || !isWrites(row.writes) || !Number.isSafeInteger(generation) || generation < 0) throw failed(OWNER_UNAVAILABLE);
  return generation;
}

// The links a stored owner entry makes: only well-formed `{id}` links to ANOTHER record of the set count, and only from an entry whose identity is not `held` (held = the canonical row was not proven).
function linksOf(sourceKey, state, payload, inSet) {
  if (state === 'held' || !payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.roleLinks)) return [];
  const out = [];
  for (const link of payload.roleLinks) {
    if (!link || typeof link !== 'object' || typeof link.id !== 'string' || link.id === sourceKey || !inSet.has(link.id)) continue;
    out.push({id: link.id, at: typeof link.at === 'string' ? link.at : null, reason: typeof link.reason === 'string' ? link.reason : null});
  }
  return out;
}

// Read only. `recordIds` are the Person RECORD ids of the decided set (at most OWNER_RECORDS_CAP). Returns the generation, the rows read (pinned by count) and `persons`, shaped for the pure resolver
// (`{id, roleLinks}`), so the resolver turns the stored links into owner `same` decisions exactly as the derived projection does.
export async function readOwnerPersonToken(env, recordIds) {
  const ids = [...new Set(recordIds)].sort();
  if (!ids.length || ids.length > OWNER_RECORDS_CAP || ids.some(id => typeof id !== 'string' || !id.startsWith('person:'))) throw failed('film_person_invalid');
  const db = database(env);
  const before = await marker(db);
  const rows = [];
  for (const part of chunks(ids, IDS_PER_STATEMENT)) {
    let page;
    try { page = await many(db, "SELECT source_key,identity_state,payload_json FROM owner_review_entry WHERE kind='person' AND source_key IN (" + marks(part) + ') ORDER BY source_key', part); } catch { throw failed(OWNER_UNAVAILABLE); }
    for (const row of page) {
      let payload;
      try { payload = JSON.parse(row.payload_json); } catch { throw failed(OWNER_UNAVAILABLE); }
      rows.push({sourceKey: row.source_key, state: row.identity_state, payload});
    }
  }
  if (await marker(db) !== before) throw failed(OWNER_UNAVAILABLE);
  const inSet = new Set(ids);
  const persons = rows.map(row => ({id: row.sourceKey, roleLinks: linksOf(row.sourceKey, row.state, row.payload, inSet)})).filter(item => item.roleLinks.length);
  const counts = ids.map(id => rows.filter(row => row.sourceKey === id).length);
  return {generation: before, recordIds: ids, rowCount: rows.length, counts, persons, links: persons.flatMap(item => item.roleLinks.map(link => [item.id, link.id, link.at, link.reason]))};
}

// The batch predicates that pin a token, built with the caller's fence builder (`assertion` of the membership writers), so this module needs no writer: the owner-review authority is D1-authoritative at
// exactly the generation read, and the stored rows over the records read still number exactly what was read, chunk by chunk.
export function ownerTokenStatements(token, assertion) {
  const out = [assertion("EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode='d1' AND generation=?)", [token.generation])];
  for (const part of chunks(token.recordIds, IDS_PER_STATEMENT)) {
    const read = part.reduce((sum, id) => sum + token.counts[token.recordIds.indexOf(id)], 0);
    out.push(assertion("(SELECT COUNT(*) FROM owner_review_entry WHERE kind='person' AND source_key IN (" + marks(part) + '))=?', [...part, read]));
  }
  return out;
}
