// AIR-753 / ADR 0236 (Accepted) card S2: the PURE planners behind the dormant reversible merge and split writers (src/canonical-person-membership.js).
// No I/O and no D1 here. Merge and split change MEMBERSHIP, never data: every function below only decides which record belongs to which Person
// and what happens to Person-level facts whose scope is a set of records. Nothing imports this module at runtime until a later card wires a writer.
import {canonicalPersons, nativeKey} from './canonical-person.js';
import {stableJson} from '../canonical-person-key.js';

export const MEMBERSHIP_VERSION = 1;
// The caps are the arithmetic of one D1 batch, not product limits (decision of AIR-753): a batch carries at most MUTATION_STATEMENT_CAP (60) statements and a statement at most 100 bound
// parameters. A merge batch is about 20 fixed statements plus one revision assertion and one bump per Person (8 Persons: 16), so 8 Persons; a ledger member row binds 4 values, so 24 rows
// per insert and at most 4 inserts (96 records); the exact-evidence assertion binds one composite string per key row plus the Person ids (88 + 8 = 96). A decision beyond a cap is never truncated:
// There is NO chain here: a trusted key held by more Persons than one batch carries cannot be merged in provable steps (every step must see the whole holder set), so a larger decision is refused
// (`film_person_bounded`) and is the explicit prerequisite of card S3 (see the contract).
export const MERGE_PERSON_CAP = 19;
export const SPLIT_GROUP_CAP = 6;
// AIR-1310: a full name held by more People than this identifies nobody; People are asked for their namesakes this many at a time.
export const PERSON_NAMESAKE_CAP = 50;
export const NAMESAKE_PAGE = 2000;
// The `src_mask` bits of the term index a merge may stand on: the current preferred name (1) and the original-alphabet name (4). A stored alias (8), and a name fact that is not the
// preferred one (2: unaccepted, or replaced by the owner), only offers a pair to the owner.
export const AUTO_NAME_MASK = 5;
export const ORIGINAL_NAME_MASK = 4;
export const SCOPED_FACT_KINDS = ['owner_name', 'owner_preferred', 'ai_localization', 'person_decision'];
const SCHEME_RANK = ['tmdb_person', 'letterboxd_person'];

const text = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sorted = values => [...new Set(values)].sort(text);

// Sorted keys, so two descriptions of one decision are one digest input.
export {stableJson};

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
// ADR 0242 decision 3: the separated set must be CLOSED UNDER NATIVE KEYS. All records of one native key (the actor and the director record of one TMDB id or Letterboxd slug) leave together or stay together;
// a native pair is never torn apart (`native_key_not_closed`). A bridge key shared with a staying record is NOT a refusal: detaching the wrongly linked contribution is exactly how a wrong link is corrected, and the key is then
// ambiguous (it maps to no Person) until its wrong row is rejected.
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
  const nativeSides = new Map();
  for (const recordId of all) {
    const key = nativeKey(recordId);
    if (!key) continue;
    const id = key.scheme + ':' + key.value;
    if (!nativeSides.has(id)) nativeSides.set(id, {leaving: [], staying: []});
    nativeSides.get(id)[leaving.includes(recordId) ? 'leaving' : 'staying'].push(recordId);
  }
  for (const [key, sides] of [...nativeSides.entries()].sort((a, b) => text(a[0], b[0]))) {
    if (sides.leaving.length && sides.staying.length) issues.push({code: 'native_key_not_closed', key, recordIds: sorted([...sides.leaving, ...sides.staying])});
  }
  if (issues.length) return {ok: false, reason: 'native_key_not_closed', groups: [], issues};
  const own = new Set(leaving);
  // The leaving records are regrouped by the single resolver over their COMPLETE current evidence: key rows, credits on verified Films (co_credit) and the neighbour records
  // outside the split that share a key or a candidate credited Film and role with them. The native key of every record is evidence; a rejected (`conflicting`) bridge row links nothing.
  const neighborIds = new Set((input.neighborPersons || []).map(person => person.id));
  const model = canonicalPersons({
    persons: [...(input.persons || []).filter(person => own.has(person.id)), ...leaving.filter(id => !(input.persons || []).some(person => person.id === id)).map(id => ({id, original: null, aliases: [], localization: null})), ...(input.neighborPersons || [])],
    // The native key of a separated record is its identity (a function of its id), so it is always evidence here, with or without a stored row, as is a neighbour's.
    externalIds: [...(input.externalIds || []).filter(row => own.has(row.recordId)), ...leaving.flatMap(recordId => { const key = nativeKey(recordId); return key ? [{recordId, scheme: key.scheme, value: key.value, trusted: true, obtained: 'credit'}] : []; }), ...(input.neighborExternalIds || [])],
    credits: [...(input.credits || []).filter(credit => own.has(credit.personId)), ...(input.neighborCredits || [])],
    films: input.films || [],
    decisions: []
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
// persons: [{id, recordIds, keys}]. Fails closed (never guesses) on more than MERGE_PERSON_CAP Persons, a repeated Person or fewer than two Persons.
export function planMerge({persons = []} = {}) {
  const list = Array.isArray(persons) ? persons : [];
  const ids = sorted(list.map(person => person?.id));
  if (list.length < 2 || ids.length !== list.length || ids.some(id => typeof id !== 'string')) return {ok: false, reason: 'invalid'};
  if (list.length > MERGE_PERSON_CAP) return {ok: false, reason: 'bounded', persons: list.length};
  const survivor = chooseSurvivor(list);
  const moving = [];
  for (const person of list) if (person.id !== survivor) for (const recordId of person.recordIds || []) moving.push({recordId, from: person.id, to: survivor});
  if (!moving.length) return {ok: false, reason: 'nothing_moves'};
  moving.sort((a, b) => text(a.recordId, b.recordId));
  return {ok: true, survivor, retired: ids.filter(id => id !== survivor), moving};
}

// A CHAINED merge step (AIR-754): a human of more Persons than one atomic batch can fence is joined in steps. Every step is a subset of ONE resolver human that is itself connected by the human's own links
// (a link joins the members of the subset it lists; a link of the step's basis must join at least two of them). Nothing outside the human is ever joined and the later steps reach the rest through the survivor.
// links: [{basis, personIds: [recordId]}] of the resolver human; personOfRecord: recordId -> the Person holding it now; personIds: the Persons of the step.
export function connectedStep({links = [], personOfRecord = {}, personIds = [], basis} = {}) {
  const inStep = new Set(personIds);
  const parent = new Map(personIds.map(id => [id, id]));
  const find = id => { let at = id; while (parent.get(at) !== at) at = parent.get(at); return at; };
  let basisJoin = false;
  for (const link of links) {
    const held = [...new Set((link.personIds || []).map(record => personOfRecord[record]).filter(id => inStep.has(id)))];
    if (held.length < 2) continue;
    if (link.basis === basis) basisJoin = true;
    for (const id of held.slice(1)) parent.set(find(id), find(held[0]));
  }
  return basisJoin && new Set(personIds.map(find)).size === 1;
}

// A side's originals are TMDB's `original_name` where a record holds a non-Cyrillic one (`readSameFilmFacts`), else the derived original of the search index, which prefers a Cyrillic credit name.
// A Cyrillic value is a Russian spelling, so it says nothing about two originals differing. Every other script counts: two originals in different scripts are two names, and stay with the owner.
const CYRILLIC = /\p{Script=Cyrillic}/u;
const comparableOriginals = person => (person.originals || []).filter(name => !CYRILLIC.test(name));

// AIR-1311: two People who hold one trusted TMDB person id are the same human by the name link (ADR 0276), which may have compared the `en-US` name, so their originals do not contradict each other.
const sharesTmdb = (left, right) => left.keys.some(key => key.scheme === 'tmdb_person' && right.keys.some(other => other.scheme === 'tmdb_person' && other.value === key.value));

// AIR-1311 (the owner's rule for a Russian name): the spellings of one Russian name, compared with е, э and ё as one letter (the fold of the term index already writes ё as е).
export const russianFold = term => term.replace(/э/g, 'е');
// Every way the index can hold a name of this fold. Past RUSSIAN_VARIANT_LETTERS such letters (4096 lookups) only the fold and the spellings in hand are looked up: fewer merges, never a wrong one.
export const RUSSIAN_VARIANT_LETTERS = 12;
export function russianVariants(term) {
  const parts = russianFold(term).split('е');
  if (parts.length - 1 > RUSSIAN_VARIANT_LETTERS) return [...new Set([term, russianFold(term)])];
  return parts.slice(1).reduce((out, part) => out.flatMap(head => [head + 'е' + part, head + 'э' + part]), [parts[0]]);
}

// AIR-1310: the pure judgment of «one name and one shared Film». persons: [{id, names (preferred and original only, AUTO_NAME_MASK, never a crowded one), originals, films, keys: [{scheme, value}] (trusted, not rejected, native included), rejected: [{scheme, value}], split}];
// `dismissed` holds the pairs the owner declared different ('a\u0000b', ids in order); `heldElsewhere(ids, keys)` answers whether a Person outside `ids` holds one of the bridge keys.
// AIR-1311 (the owner's rule for a Person with no Film): `filmHolders` (Map name -> ids of the People of that name who have a Film) links a Person with no Film to the only such Person.
// Two Persons are linked when they share a full normalized name and a Film. Every connected group is one verdict: eligible only when nothing in it needs a guess, else `refused` says why.
export function judgeSameFilmName({persons = [], dismissed = new Set(), heldElsewhere = () => false, filmHolders = new Map(), russian = []} = {}) {
  const list = [...persons].sort((a, b) => text(a.id, b.id));
  const shared = (left, right) => sorted(left).find(value => right.includes(value)) ?? null;
  const parent = new Map(list.map(item => [item.id, item.id]));
  const find = id => { while (parent.get(id) !== id) id = parent.get(id); return id; };
  // Only holders of one name are ever compared.
  const byName = new Map(), linked = new Map();
  for (const item of list) for (const name of new Set(item.names)) byName.set(name, [...(byName.get(name) || []), item]);
  for (const name of sorted(byName.keys())) {
    const held = byName.get(name);
    for (let a = 0; a < held.length; a += 1) for (let b = a + 1; b < held.length; b += 1) {
      const pair = held[a].id + '\u0000' + held[b].id;
      const filmId = linked.has(pair) ? null : shared(held[a].films, held[b].films);
      if (filmId === null) continue;
      linked.set(pair, {basis: 'co_credit', personIds: [held[a].id, held[b].id], name, filmId});
      parent.set(find(held[b].id), find(held[a].id));
    }
  }
  const byId = new Map(list.map(item => [item.id, item]));
  const join = (key, edge) => { linked.set(key, edge); const [a, b] = edge.personIds; parent.set(find(b), find(a)); };
  // AIR-1311: the pairs of the owner's Russian-name rule (`readRussianMatches`, ids in order): their Latin names and originals may differ however they like.
  const byRussian = new Set();
  for (const match of russian) {
    if (!match.ids.every(id => byId.has(id))) continue;
    const key = match.ids.join('\u0000');
    byRussian.add(key);
    if (linked.has(key)) linked.get(key).russian = match;
    else join(key, {basis: 'co_credit', personIds: match.ids, name: null, filmId: match.filmId, russian: match});
  }
  // the People each Person is linked to by one name and one Film
  const partners = new Map();
  for (const edge of linked.values()) for (const [a, b] of [edge.personIds, [...edge.personIds].reverse()]) partners.set(a, (partners.get(a) || new Set()).add(b));
  for (const item of list) {
    if (item.films.length || !item.names.length) continue;
    const targets = new Set(item.names.flatMap(name => [...(filmHolders.get(name) || [])]));
    if (targets.size !== 1) continue;
    const target = byId.get([...targets][0]);
    const name = target && sorted(item.names).find(value => target.names.includes(value));
    // a target that is still to be joined with another Person of its own Films is taken first; this one follows by the next run
    if (!name || [...(partners.get(target.id) || [])].some(id => byId.get(id).films.length)) continue;
    const pair = [item.id, target.id].sort(text);
    join(pair.join('\u0000'), {basis: 'co_credit', personIds: pair, name, filmId: null, filmless: item.id});
  }
  const edges = [...linked.values()];
  const groups = new Map();
  for (const item of list) groups.set(find(item.id), [...(groups.get(find(item.id)) || []), item]);
  return [...groups.values()].filter(members => members.length > 1).map(members => {
    const ids = members.map(item => item.id);
    const values = new Map();
    for (const key of members.flatMap(item => item.keys)) values.set(key.scheme, (values.get(key.scheme) || new Set()).add(key.value));
    // an oversized group is refused before its pairs are built
    const pairs = members.length > MERGE_PERSON_CAP ? [] : members.flatMap((left, at) => members.slice(at + 1).map(right => [left, right]));
    const refused = members.length > MERGE_PERSON_CAP ? 'too_many'
      : [...values.values()].some(set => set.size > 1) ? 'keys_differ'
      : pairs.some(([left, right]) => dismissed.has(left.id + '\u0000' + right.id)) ? 'declared_different'
      : members.some(item => item.split) ? 'undone'
      : members.some(item => item.rejected.some(key => values.get(key.scheme)?.has(key.value))) ? 'rejected_key'
      // two original names that do not match are two people, however alike the displayed (possibly machine-written) name is
      : pairs.some(([left, right]) => { if (sharesTmdb(left, right) || byRussian.has(left.id + '\u0000' + right.id)) return false; const [a, b] = [comparableOriginals(left), comparableOriginals(right)]; return a.length && b.length && shared(a, b) === null; }) ? 'originals_differ'
      : pairs.some(([left, right]) => !byRussian.has(left.id + '\u0000' + right.id) && shared(left.names, right.names) === null) ? 'names_differ'
      : heldElsewhere(ids, [...values].flatMap(([scheme, set]) => [...set].map(value => ({scheme, value})))) ? 'key_held_elsewhere'
      : null;
    return {personIds: ids, edges: edges.filter(edge => ids.includes(edge.personIds[0])), refused};
  });
}

// AIR-1311: the People of one trusted TMDB person id (the name link claims the id on the Letterboxd side; a credit write may admit the TMDB record later as a Person of its own). No name is asked. `facts` are those of
// `readSameFilmFacts`; `groups` are lists of Person ids. -> [{personIds, refused}], with the refusals of every automatic merge.
export function judgeSameTmdbId(groups, {persons, dismissed, heldElsewhere}) {
  const byId = new Map(persons.map(item => [item.id, item]));
  return groups.map(ids => {
    const members = ids.map(id => byId.get(id));
    const values = new Map();
    for (const key of members.flatMap(item => item.keys)) values.set(key.scheme, (values.get(key.scheme) || new Set()).add(key.value));
    const pairs = ids.length > MERGE_PERSON_CAP ? [] : ids.flatMap((left, at) => ids.slice(at + 1).map(right => left + '\u0000' + right));
    const refused = ids.length > MERGE_PERSON_CAP ? 'too_many'
      : [...values.values()].some(set => set.size > 1) ? 'keys_differ'
      : pairs.some(pair => dismissed.has(pair)) ? 'declared_different'
      : members.some(item => item.split) ? 'undone'
      : members.some(item => item.rejected.some(key => values.get(key.scheme)?.has(key.value))) ? 'rejected_key'
      : heldElsewhere(ids, [...values].flatMap(([scheme, set]) => [...set].map(value => ({scheme, value})))) ? 'key_held_elsewhere'
      : null;
    return {personIds: ids, refused};
  });
}
