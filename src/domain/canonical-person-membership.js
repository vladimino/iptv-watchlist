// AIR-753 / ADR 0236 (Accepted) card S2: the PURE planners behind the dormant reversible merge and split writers (src/canonical-person-membership.js).
// No I/O and no D1 here. Merge and split change MEMBERSHIP, never data: every function below only decides which record belongs to which Person
// and what happens to Person-level facts whose scope is a set of records. Nothing imports this module at runtime until a later card wires a writer.
import {canonicalPersons} from './canonical-person.js';

export const MEMBERSHIP_VERSION = 1;
// The caps are the arithmetic of one D1 batch, not product limits (decision of AIR-753): a batch carries at most MUTATION_STATEMENT_CAP (60) statements and a statement at most 100 bound
// parameters. A merge batch is about 20 fixed statements plus one revision assertion and one bump per Person (8 Persons: 16), so 8 Persons; a ledger member row binds 4 values, so 24 rows
// per insert and at most 4 inserts (96 records); the exact-evidence assertion binds one composite string per key row plus the Person ids (88 + 8 = 96). A decision beyond a cap is never truncated:
// planMergeChain splits it into chained merges, each its own ledger row with the previous one as parent, each proven by the resolver on its own.
export const MERGE_PERSON_CAP = 8;
export const MERGE_RECORD_CAP = 96;
export const SPLIT_GROUP_CAP = 6;
export const KEY_ROWS_CAP = 88;
export const MEMBER_ROWS_PER_STATEMENT = 24;
export const SCOPED_FACT_KINDS = ['owner_name', 'owner_preferred', 'ai_localization', 'person_decision'];
const SCHEME_RANK = ['tmdb_person', 'letterboxd_person'];

const text = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sorted = values => [...new Set(values)].sort(text);

// Sorted keys, so two descriptions of one decision are one digest input.
export function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  return JSON.stringify(value ?? null);
}

export async function evidenceDigest(value) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableJson(value))));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

// The id of a Person created by a split. It never equals the id of a retired Person (a retired id stays a redirect and is never reused as a different Person):
// it is derived from the split's own stable identity and the records it takes, so a replay of the same split names the same Person.
export async function mintSplitPersonId({splitId, recordIds}) {
  if (typeof splitId !== 'string' || !splitId || !Array.isArray(recordIds) || !recordIds.length) throw new Error('mint_split_invalid');
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode('split:' + splitId + ':' + sorted(recordIds).join('\n'))));
  return 'person:h/' + Array.from(bytes.slice(0, 12), byte => byte.toString(16).padStart(2, '0')).join('');
}

// The deterministic survivor of a merge (decision 1): a Person with a trusted TMDB key, then one with a Letterboxd key, then the smallest id.
// persons: [{id, keys: [{scheme, value}]}], only trusted, non-conflicting keys.
export function chooseSurvivor(persons) {
  const list = (Array.isArray(persons) ? persons : []).filter(person => typeof person?.id === 'string');
  if (!list.length) return null;
  for (const scheme of SCHEME_RANK) {
    const holders = list.filter(person => (person.keys || []).some(key => key.scheme === scheme)).map(person => person.id).sort(text);
    if (holders.length) return holders[0];
  }
  return list.map(person => person.id).sort(text)[0];
}

// What a Person-level fact does when the membership it was decided over changes (decision 1, "Person-level facts keep their scope").
// facts: [{factId, kind, scope: [recordId...]}]. A fact whose scope falls wholly inside ONE resulting Person goes with that Person. A fact whose scope spans several
// resulting Persons is transferred to NONE of them: it stays as history, the owner is asked to re-apply it (owner kinds) and every Person it touched is re-armed so
// external and AI names are re-derived per Person. A fact with an empty scope is invalid and a fact whose records are all outside the change is untouched; neither is ever attributed anywhere by default.
// groups: [{personId, recordIds}] the Persons AFTER the change.
export function planFactScopes({facts = [], groups = []} = {}) {
  const home = new Map();
  for (const group of groups) for (const recordId of group.recordIds || []) home.set(recordId, group.personId);
  const transferred = [];
  const held = [];
  const rearm = new Set();
  const reviews = [];
  const issues = [];
  const untouched = [];
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (!fact || typeof fact.factId !== 'string' || !SCOPED_FACT_KINDS.includes(fact.kind) || !Array.isArray(fact.scope) || !fact.scope.length || fact.scope.some(item => typeof item !== 'string')) {
      issues.push({code: 'invalid_fact', factId: typeof fact?.factId === 'string' ? fact.factId : null});
      continue;
    }
    const owners = sorted(fact.scope.map(recordId => home.get(recordId) ?? null).map(value => value ?? '\u0000unknown'));
    if (owners.length === 1 && owners[0] !== '\u0000unknown') {
      transferred.push({factId: fact.factId, kind: fact.kind, personId: owners[0]});
      continue;
    }
    const known = owners.filter(value => value !== '\u0000unknown');
    // A fact whose records are all outside this change is not affected by it.
    if (!known.length) { untouched.push(fact.factId); continue; }
    held.push({factId: fact.factId, kind: fact.kind, personIds: known, reason: owners.includes('\u0000unknown') ? 'scope_outside_change' : 'scope_spans_persons'});
    for (const personId of known) rearm.add(personId);
    if (fact.kind === 'owner_name' || fact.kind === 'owner_preferred' || fact.kind === 'person_decision') reviews.push({item: 'owner_scope_review', factId: fact.factId, kind: fact.kind, personIds: known});
  }
  const order = (a, b) => text(a.factId, b.factId);
  return {transferred: transferred.sort(order), held: held.sort(order), reviews: reviews.sort((a, b) => text(a.factId, b.factId)), rearm: [...rearm].sort(text), untouched: untouched.sort(text), issues: issues.sort((a, b) => text(String(a.factId), String(b.factId)))};
}

// The groups of a split. `separate` names the records that leave `personId`; the REMAINING records stay with it. The separated records are regrouped by the single
// resolver from current evidence (a shared trusted key, a verified bridge or co-credit, the owner), so two separated records that are still one human stay together.
// A separated record that still shares a trusted, non-conflicting key with a remaining one cannot be split off: the key must be quarantined first (decision 2).
// input: {personId, recordIds (all records of the Person), separate: [recordId...], persons (resolver records), externalIds, credits, films, decisions}
export function planSplit(input) {
  const personId = input?.personId;
  const all = sorted(input?.recordIds || []);
  const leaving = sorted(input?.separate || []);
  const issues = [];
  if (typeof personId !== 'string' || !all.length) return {ok: false, reason: 'invalid', groups: [], issues};
  if (!leaving.length || leaving.some(id => !all.includes(id))) return {ok: false, reason: 'separate_not_members', groups: [], issues};
  if (leaving.length >= all.length) return {ok: false, reason: 'nothing_remains', groups: [], issues};
  const staying = all.filter(id => !leaving.includes(id));
  const shared = new Map();
  for (const row of input.externalIds || []) {
    if (!row || row.conflicting || !row.trusted || !all.includes(row.recordId)) continue;
    const id = row.scheme + ':' + row.value;
    if (!shared.has(id)) shared.set(id, new Set());
    shared.get(id).add(row.recordId);
  }
  for (const [key, holders] of [...shared.entries()].sort((a, b) => text(a[0], b[0]))) {
    const sides = new Set([...holders].map(id => (leaving.includes(id) ? 'leaving' : 'staying')));
    if (sides.size > 1) issues.push({code: 'shared_trusted_key', key, recordIds: sorted([...holders])});
  }
  if (issues.length) return {ok: false, reason: 'shared_trusted_key', groups: [], issues};
  const own = new Set(leaving);
  // The leaving records are regrouped by the single resolver over their COMPLETE current evidence: key rows (a key conflicting ANYWHERE, on a staying record or on a Person outside the split, is quarantined
  // for the whole key), credits on verified Films (co_credit) and the neighbour records outside the split that share a key or a credited Film and role with them. Implied keys are never evidence here.
  const quarantined = new Set();
  for (const row of [...(input.externalIds || []), ...(input.neighborExternalIds || [])]) if (row?.conflicting) quarantined.add(row.scheme + '\n' + row.value);
  const mark = row => (quarantined.has(row.scheme + '\n' + row.value) ? {...row, trusted: false, conflicting: true} : row);
  const neighborIds = new Set((input.neighborPersons || []).map(person => person.id));
  const model = canonicalPersons({
    persons: [...(input.persons || []).filter(person => own.has(person.id)), ...(input.neighborPersons || [])],
    externalIds: [...(input.externalIds || []).filter(row => own.has(row.recordId)), ...(input.neighborExternalIds || [])].map(mark),
    credits: [...(input.credits || []).filter(credit => own.has(credit.personId)), ...(input.neighborCredits || [])],
    films: input.films || [],
    decisions: [],
    impliedKeys: false
  });
  for (const human of model.humans) {
    const members = human.memberIds || [];
    if (members.some(id => own.has(id)) && members.some(id => neighborIds.has(id))) return {ok: false, reason: 'neighbor_joined', groups: [], issues};
  }
  const byHuman = new Map();
  for (const id of leaving) {
    const human = model.humanOf[id] ?? id;
    if (!byHuman.has(human)) byHuman.set(human, []);
    byHuman.get(human).push(id);
  }
  const groups = [...byHuman.values()].map(ids => sorted(ids)).sort((a, b) => text(a[0], b[0]));
  const links = model.humans.filter(human => (human.memberIds || []).some(id => own.has(id))).flatMap(human => human.links || []);
  return {ok: true, reason: null, staying, groups, links, issues};
}

// A merge plan: the records of every involved Person, the survivor, and the records whose membership changes.
// persons: [{id, recordIds, keys}]. Fails closed (never guesses) on more than MERGE_RECORD_CAP moving records or MERGE_PERSON_CAP Persons, a repeated Person or fewer than two Persons.
export function planMerge({persons = []} = {}) {
  const list = Array.isArray(persons) ? persons : [];
  const ids = sorted(list.map(person => person?.id));
  if (list.length < 2 || ids.length !== list.length || ids.some(id => typeof id !== 'string')) return {ok: false, reason: 'invalid'};
  if (list.length > MERGE_PERSON_CAP) return {ok: false, reason: 'bounded', persons: list.length};
  const survivor = chooseSurvivor(list);
  const moving = [];
  for (const person of list) if (person.id !== survivor) for (const recordId of person.recordIds || []) moving.push({recordId, from: person.id, to: survivor});
  if (!moving.length) return {ok: false, reason: 'nothing_moves'};
  if (moving.length > MERGE_RECORD_CAP) return {ok: false, reason: 'bounded', moving: moving.length};
  moving.sort((a, b) => text(a.recordId, b.recordId));
  return {ok: true, survivor, retired: ids.filter(id => id !== survivor), moving};
}

// The chain of merges for a decision over more Persons or records than one batch carries. persons: [{id, recordIds, keys}], links: [[personIdA, personIdB]] the evidence adjacency between Persons
// (from the resolver). The survivor is the deterministic one of the WHOLE set; losers are taken breadth first from the survivor along the links, so every step joins Persons that are already
// connected to what the survivor holds and is provable by the resolver on its own. Fails closed on a loser whose own records exceed one batch or that no link reaches.
export function planMergeChain({persons = [], links = []} = {}) {
  const list = Array.isArray(persons) ? persons : [];
  if (list.length < 2) return {ok: false, reason: 'invalid', steps: []};
  const survivor = chooseSurvivor(list);
  const byId = new Map(list.map(person => [person.id, person]));
  const keysOf = person => (Number.isInteger(person.keyRows) ? person.keyRows : (person.recordIds || []).length);
  const adjacent = new Map(list.map(person => [person.id, new Set()]));
  for (const [a, b] of links) if (adjacent.has(a) && adjacent.has(b) && a !== b) { adjacent.get(a).add(b); adjacent.get(b).add(a); }
  const reached = new Set([survivor]);
  const order = [];
  const queue = [survivor];
  while (queue.length) {
    const head = queue.shift();
    for (const next of [...adjacent.get(head)].sort(text)) if (!reached.has(next)) { reached.add(next); order.push(next); queue.push(next); }
  }
  if (order.length !== list.length - 1) return {ok: false, reason: 'unconnected', steps: []};
  const steps = [];
  let current = [];
  let records = 0;
  // Every step reads the key rows of the growing survivor too and must stay within KEY_ROWS_CAP; a set whose key rows cannot fit even then has no safe chain here
  // (`key_rows_cap`): that is the explicit prerequisite of the offline reconciliation card S3 (evidence compaction), never a silent truncation or a product ceiling.
  let accumulated = keysOf(byId.get(survivor));
  let chunkKeys = 0;
  for (const id of order) {
    const size = (byId.get(id).recordIds || []).length;
    const keys = keysOf(byId.get(id));
    if (size > MERGE_RECORD_CAP) return {ok: false, reason: 'record_cap', personId: id, steps: []};
    if (current.length >= MERGE_PERSON_CAP - 1 || records + size > MERGE_RECORD_CAP || accumulated + chunkKeys + keys > KEY_ROWS_CAP) {
      if (current.length) { steps.push(current); accumulated += chunkKeys; current = []; records = 0; chunkKeys = 0; }
      if (accumulated + keys > KEY_ROWS_CAP) return {ok: false, reason: 'key_rows_cap', personId: id, steps: []};
    }
    current.push(id);
    records += size;
    chunkKeys += keys;
  }
  if (current.length) steps.push(current);
  return {ok: true, survivor, steps: steps.map(chunk => [survivor, ...chunk])};
}
