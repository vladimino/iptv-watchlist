// AIR-1310: the READ-ONLY stored facts the same-name, same-Film judgment (`judgeSameFilmName`) stands on. A leaf of its own, so that the live Admin reader
// reads them without reaching the membership writers; those writers import it to prove the same facts again. No write, no upstream call.
import {many} from './film-person-authority.js';
import {isNativeRow, nativeKeyOf} from './canonical-person-key.js';
import {PersonSearchIndex} from './person-search-index-access.js';
import {normalizeFilmSearchText} from './domain/film-search.js';
import {AUTO_NAME_MASK, ORIGINAL_NAME_MASK, MERGE_PERSON_CAP, NAMESAKE_PAGE, PERSON_NAMESAKE_CAP, russianFold, russianVariants} from './domain/canonical-person-membership.js';

// The message of a failed run for the log: quoted values, ids of People and Films and URLs are removed (no personal data), then it is truncated.
export const failureMessage = error => String(error?.message ?? error ?? '').replace(/'[^']*'|"[^"]*"|\b(?:person|film):[^\s,;)\]]+|https?:\/\/\S+/g, '?').slice(0, 200);
// The Russian-name matches, or none with the error: a failed Russian read must not take the older rules down with it. No match only ever means fewer merges.
export async function russianOrNone(db, ids) {
  try { return {matches: await readRussianMatches(db, ids)}; }
  catch (error) {
    console.warn(JSON.stringify({event: 'person_russian_names_failed', stage: 'russian', message: failureMessage(error)}));
    return {matches: [], error};
  }
}

export const KEY_JOIN = "json_each(?) j JOIN person_record_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]')";

// The record ids whose own id carries one native key (the inverse of the native-key function).
export const nativeRecordIds = (scheme, value) => (scheme === 'tmdb_person' ? ['person:tmdb_actor/' + value, 'person:tmdb_director/' + value] : scheme === 'letterboxd_person' ? ['person:actor/' + value, 'person:director/' + value] : []);

const chunks = (list, size) => { const out = []; for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size)); return out; };
// READ ONLY. The stored facts of these People for `judgeSameFilmName`, each read by index from a bound JSON list of at most FACT_PAGE ids.
const FACT_PAGE = 2000;
const pagedRows = async (db, ids, run) => { const out = []; for (const page of chunks(ids, FACT_PAGE)) out.push(...await run(JSON.stringify(page))); return out; };
const OF_RECORDS = 'FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value';
export const SPLIT_RECORDS = OF_RECORDS + " CROSS JOIN person_merge_member m ON m.record_id=r.record_id CROSS JOIN person_merge p ON p.merge_id=m.merge_id WHERE p.kind='split'";
// The pairs the owner declared different among these People, by their current ids: a Person retired into one of them by a merge (`person_redirect`, kept flat by the merge writer) keeps its pairs.
export async function readDifferentPersonPairs(db, ids) {
  const found = new Set();
  const current = new Map(ids.map(id => [id, id]));
  for (const row of await pagedRows(db, ids, list => many(db, 'SELECT r.from_id AS from_id,r.to_person_id AS to_person_id FROM json_each(?) j CROSS JOIN person_redirect r ON r.to_person_id=j.value', [list]))) current.set(row.from_id, row.to_person_id);
  for (const row of await pagedRows(db, [...current.keys()], list => many(db, 'SELECT d.person_low AS low,d.person_high AS high FROM json_each(?) j CROSS JOIN person_duplicate_dismissal d ON d.person_low=j.value', [list]))) {
    if (current.has(row.high)) found.add([current.get(row.low), current.get(row.high)].sort().join('\u0000'));
  }
  return {pairs: found, ids: current};
}
// The owner's «different» and an undone merge, asserted inside the batch of an automatic merge.
export function ownerRefusalFence(ids, facts) {
  const current = JSON.stringify([...facts.currentIds].filter(([, now]) => ids.includes(now)));
  return [
    {sql: 'NOT EXISTS (SELECT 1 ' + SPLIT_RECORDS + ')', params: [JSON.stringify(ids)]},
    {sql: "NOT EXISTS (SELECT 1 FROM person_duplicate_dismissal d JOIN json_each(?) a ON json_extract(a.value,'$[0]')=d.person_low JOIN json_each(?) b ON json_extract(b.value,'$[0]')=d.person_high WHERE json_extract(a.value,'$[1]')<>json_extract(b.value,'$[1]'))", params: [current, current]},
  ];
}

// AIR-1311: who has a Film among the holders of these names (the names of People with no Film; none of them held by more than PERSON_NAMESAKE_CAP People).
const FILM_HOLDERS_SQL = "SELECT t.term AS term,t.person_id AS person_id FROM json_each(?) j CROSS JOIN person_search_term t ON t.kind='name' AND t.term=j.value WHERE EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=t.person_id)";
// TMDB's own `original_name` of a member record (kind `original_name`, AIR-1013). The `original` of the search index is derived from the credit names and prefers a Cyrillic one, so it is only the fallback.
const SOURCE_ORIGINALS = 'SELECT r.person_id AS person_id,a.value AS value ' + OF_RECORDS + " CROSS JOIN person_record_alias a ON a.record_id=r.record_id AND a.kind='original_name'";
const CYRILLIC = /\p{Script=Cyrillic}/u;
// -> {persons, dismissed, natives: Map(id -> Map(scheme -> Set(value))), heldElsewhere(ids, keys), filmHolders, russian, russianError}
export async function readSameFilmFacts(db, ids) {
  const records = await pagedRows(db, ids, list => many(db, 'SELECT r.person_id AS person_id,r.record_id AS record_id ' + OF_RECORDS, [list]));
  const keyRows = await pagedRows(db, ids, list => many(db, 'SELECT r.person_id AS person_id,e.record_id AS record_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting ' + OF_RECORDS + ' CROSS JOIN person_record_external_id e ON e.record_id=r.record_id', [list]));
  const names = await pagedRows(db, ids, list => { const query = PersonSearchIndex.namesOfMany(list); return many(db, query.sql, query.params); });
  const films = await pagedRows(db, ids, list => many(db, 'SELECT DISTINCT c.person_id AS person_id,c.film_id AS film_id FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value', [list]));
  const split = new Set((await pagedRows(db, ids, list => many(db, 'SELECT DISTINCT r.person_id AS person_id ' + SPLIT_RECORDS, [list]))).map(row => row.person_id));
  const different = await readDifferentPersonPairs(db, ids);
  const persons = new Map(ids.map(id => [id, {id, names: [], originals: [], films: [], keys: [], rejected: [], split: split.has(id)}]));
  const natives = new Map(ids.map(id => [id, new Map()]));
  for (const row of records) {
    const key = nativeKeyOf(row.record_id);
    if (!key) continue;
    persons.get(row.person_id).keys.push(key);
    natives.get(row.person_id).set(key.scheme, (natives.get(row.person_id).get(key.scheme) || new Set()).add(key.value));
  }
  const bridges = new Map();
  for (const row of keyRows) {
    const key = {scheme: row.scheme, value: row.value};
    if (Number(row.conflicting) === 1) persons.get(row.person_id).rejected.push(key);
    else if (Number(row.trusted) === 1) { persons.get(row.person_id).keys.push(key); if (!isNativeRow(row.record_id, row.scheme, row.value)) bridges.set(row.scheme + '\n' + row.value, [row.scheme, row.value]); }
  }
  // A name of more than PERSON_NAMESAKE_CAP People never merges: only part of its holders are ever in hand.
  const shared = new Map();
  for (const row of names) if (Number(row.src_mask) & AUTO_NAME_MASK) shared.set(row.term, (shared.get(row.term) || 0) + 1);
  const crowded = new Set();
  for (const page of chunks([...shared].filter(([, count]) => count > 1).map(([term]) => term), FACT_PAGE)) {
    const query = PersonSearchIndex.crowdedOf(JSON.stringify(page), PERSON_NAMESAKE_CAP);
    for (const row of await many(db, query.sql, query.params)) crowded.add(row.term);
  }
  for (const row of names) {
    const person = persons.get(row.person_id), mask = Number(row.src_mask);
    if (mask & AUTO_NAME_MASK && !crowded.has(row.term)) person.names.push(row.term);
    if (mask & ORIGINAL_NAME_MASK) person.originals.push(row.term);
  }
  const sourced = new Map();
  for (const row of await pagedRows(db, ids, list => many(db, SOURCE_ORIGINALS, [list]))) {
    const value = CYRILLIC.test(row.value) ? '' : normalizeFilmSearchText(row.value);
    if (value) sourced.set(row.person_id, (sourced.get(row.person_id) || new Set()).add(value));
  }
  for (const [id, values] of sourced) persons.get(id).originals = [...values];
  for (const row of films) persons.get(row.person_id).films.push(row.film_id);
  const filmHolders = new Map();
  const filmless = [...new Set([...persons.values()].filter(person => !person.films.length).flatMap(person => person.names))];
  for (const row of await pagedRows(db, filmless, list => many(db, FILM_HOLDERS_SQL, [list]))) filmHolders.set(row.term, (filmHolders.get(row.term) || new Set()).add(row.person_id));
  // Who else holds a bridge key of these People: by a trusted row of that key or by a native record of it.
  const holders = new Map();
  const hold = (key, personId) => holders.set(key, (holders.get(key) || new Set()).add(personId));
  for (const page of chunks([...bridges.values()], FACT_PAGE)) {
    for (const row of await many(db, 'SELECT e.scheme AS scheme,e.value AS value,e.person_id AS person_id FROM ' + KEY_JOIN + ' WHERE e.trusted=1 AND e.conflicting=0', [JSON.stringify(page)])) hold(row.scheme + '\n' + row.value, row.person_id);
    const nativeKeys = new Map(page.flatMap(([scheme, value]) => nativeRecordIds(scheme, value).map(recordId => [recordId, scheme + '\n' + value])));
    for (const row of await many(db, 'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))', [JSON.stringify([...nativeKeys.keys()])])) hold(nativeKeys.get(row.record_id), row.person_id);
  }
  const heldElsewhere = (set, keys) => keys.some(key => [...(holders.get(key.scheme + '\n' + key.value) || [])].some(id => !set.includes(id)));
  const russian = await russianOrNone(db, ids);
  return {persons: [...persons.values()], dismissed: different.pairs, currentIds: different.ids, natives, heldElsewhere, filmHolders, russian: russian.matches, russianError: russian.error};
}

// Every Person credited on these Films, any role and any billing place: the ONE holder rule of the duplicate candidates, for the Admin read and the hourly merge alike.
const FILM_PEOPLE_SQL = 'SELECT DISTINCT c.person_id AS person_id FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.film_id=j.value';
export const readFilmPeople = async (db, filmIds, run = many) => (filmIds.length ? (await run(db, FILM_PEOPLE_SQL, [JSON.stringify(filmIds)])).map(row => row.person_id) : []);
// The namesakes of the anchor People, followed to a fixed point: whoever is found by a preferred or original name is asked for theirs too, so a chain A-B-C is judged whole. MERGE_PERSON_CAP rounds
// are enough: a longer chain already holds more People than one merge takes. A name of more than PERSON_NAMESAKE_CAP People pairs only the anchors that hold it, for the owner only.
// -> [{term, ids: [a, b], auto}]; `auto` says both sides hold the name as preferred or original. Rows that are not `auto` are candidates for the owner and are never followed.
export async function readNamesakes(db, anchors, run = many) {
  const seen = new Set(anchors), found = [], crowded = new Map();
  const auto = mask => (Number(mask) & AUTO_NAME_MASK) !== 0;
  let frontier = [...seen];
  for (let round = 0; frontier.length && round < MERGE_PERSON_CAP; round += 1) {
    const next = [];
    for (const page of chunks(frontier, NAMESAKE_PAGE)) {
      const query = PersonSearchIndex.namesakesOf(JSON.stringify(page), PERSON_NAMESAKE_CAP);
      for (const row of await run(db, query.sql, query.params)) {
        if (row.other_id === null) {
          if (!round) crowded.set(row.term, [...(crowded.get(row.term) || []), row.person_id]);
          continue;
        }
        const both = auto(row.src_mask) && auto(row.other_mask);
        if (!round || both) found.push({term: row.term, ids: [row.person_id, row.other_id], auto: both});
        if (both && !seen.has(row.other_id)) { seen.add(row.other_id); next.push(row.other_id); }
      }
    }
    frontier = next;
  }
  for (const [term, held] of crowded) {
    for (let a = 0; a < held.length; a += 1) for (let b = a + 1; b < held.length; b += 1) found.push({term, ids: [held[a], held[b]], auto: false});
  }
  return found;
}


// ---- AIR-1311: the owner's rule for a Russian name ----
// The same Film and role, an equal Russian name (е, э and ё are one letter), a TMDB id on at most one of the two, no other holder of that name on the Film, and one candidate on each side.
// The name the owner sees is the preferred one of the term index (`src_mask` 1: an owner, TMDB, Wikidata or AI Russian name, whichever table holds it), else the original one (4). A TMDB record also
// keeps TMDB's own Russian spellings as stored names, and those count for it. A shared name is shown on at least one of the two sides: the lookups start from the People of one side and ask for what they show.
const TMDB_NAMES_SQL = 'SELECT r.person_id AS person_id,a.value AS value ' + OF_RECORDS + " CROSS JOIN person_record_alias a ON a.record_id=r.record_id AND a.kind='name' WHERE r.record_id GLOB 'person:tmdb_*'";
const TERM_HOLDERS_SQL = "SELECT t.term AS term,t.person_id AS person_id FROM json_each(?) j CROSS JOIN person_search_term t ON t.kind='name' AND t.term=j.value";
const SLOTS_SQL = 'SELECT DISTINCT c.person_id AS person_id,c.film_id AS film_id,c.role AS role FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value';
const RECORD_IDS_SQL = 'SELECT r.person_id AS person_id,r.record_id AS record_id ' + OF_RECORDS;
const RECORD_KEYS_SQL = 'SELECT r.person_id AS person_id,e.value AS value ' + OF_RECORDS + " CROSS JOIN person_record_external_id e ON e.record_id=r.record_id WHERE +e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0";
// -> [{ids: [a, b] (in order), terms: [of a, of b], variants, filmId, role}], only the pairs the rule merges. Read by index: the names of the People asked about, the holders of the spellings of
// those names, and the Films of those holders. A holder that becomes a candidate is asked about in turn, so «one candidate» is judged from both sides. A name of more than PERSON_NAMESAKE_CAP People is nobody's.
export async function readRussianMatches(db, anchors) {
  const names = new Map(), tmdbIds = new Set(), slots = new Map(), holders = new Map(), crowded = new Set();
  const add = (map, key, value) => map.set(key, (map.get(key) || new Set()).add(value));
  const identified = new Set();
  const identify = async ids => {
    const fresh = [...new Set(ids)].filter(id => !identified.has(id));
    for (const id of fresh) identified.add(id);
    for (const row of await pagedRows(db, fresh, list => many(db, RECORD_IDS_SQL, [list]))) if (nativeKeyOf(row.record_id)?.scheme === 'tmdb_person') tmdbIds.add(row.person_id);
    for (const row of await pagedRows(db, fresh, list => many(db, RECORD_KEYS_SQL, [list]))) tmdbIds.add(row.person_id);
  };
  const load = async ids => {
    const fresh = [...new Set(ids)].filter(id => !names.has(id));
    if (!fresh.length) return;
    const shown = new Map(), original = new Map();
    for (const id of fresh) names.set(id, {shown: new Set(), all: new Map()});
    for (const row of await pagedRows(db, fresh, list => { const query = PersonSearchIndex.namesOfMany(list); return many(db, query.sql, query.params); })) {
      if (!CYRILLIC.test(row.term)) continue;
      if (Number(row.src_mask) & 1) add(shown, row.person_id, row.term);
      if (Number(row.src_mask) & ORIGINAL_NAME_MASK) add(original, row.person_id, row.term);
    }
    for (const id of fresh) for (const term of shown.get(id) || original.get(id) || []) { names.get(id).shown.add(russianFold(term)); names.get(id).all.set(russianFold(term), term); }
    await identify(fresh);
    for (const row of await pagedRows(db, fresh.filter(id => tmdbIds.has(id)), list => many(db, TMDB_NAMES_SQL, [list]))) {
      const term = normalizeFilmSearchText(row.value);
      if (CYRILLIC.test(term) && !names.get(row.person_id).all.has(russianFold(term))) names.get(row.person_id).all.set(russianFold(term), term);
    }
  };
  // the Films of EVERY holder of a looked-up spelling: a third one counts by any stored name, shown or not
  const credited = new Set();
  const loadSlots = async ids => {
    const fresh = [...new Set(ids)].filter(id => !credited.has(id));
    for (const id of fresh) credited.add(id);
    for (const row of await pagedRows(db, fresh, list => many(db, SLOTS_SQL, [list]))) add(slots, row.person_id, row.film_id + '\n' + row.role);
  };
  const lookUp = async terms => {
    const fresh = [...new Set(terms)].filter(term => !holders.has(term));
    for (const term of fresh) holders.set(term, new Set());
    for (const page of chunks(fresh, FACT_PAGE)) {
      const query = PersonSearchIndex.crowdedOf(JSON.stringify(page), PERSON_NAMESAKE_CAP);
      for (const row of await many(db, query.sql, query.params)) crowded.add(row.term);
      const open = page.filter(term => !crowded.has(term));
      if (open.length) for (const row of await many(db, TERM_HOLDERS_SQL, [JSON.stringify(open)])) holders.get(row.term).add(row.person_id);
    }
  };
  const variantsOf = (id, fold) => [...new Set([...russianVariants(fold), names.get(id).all.get(fold)])];
  const sharedSlot = (left, right) => [...(slots.get(left) || [])].sort().find(slot => slots.get(right)?.has(slot)) ?? null;
  const filmsOf = id => new Set([...(slots.get(id) || [])].map(slot => slot.split('\n')[0]));
  const candidates = new Map(), found = new Map(), asked = new Set();
  // a pair has at least one side without a TMDB id, so only such People start the search, and nothing else of the others is read
  await identify(anchors);
  const seeds = [...new Set(anchors)].filter(id => !tmdbIds.has(id));
  await load(seeds);
  let frontier = seeds.filter(id => names.get(id).all.size);
  await loadSlots(frontier);
  while (frontier.length) {
    for (const id of frontier) asked.add(id);
    await lookUp(frontier.flatMap(id => [...names.get(id).all.keys()].flatMap(fold => variantsOf(id, fold))));
    const spelled = (id, fold) => variantsOf(id, fold).flatMap(term => [...(holders.get(term) || [])]);
    const held = frontier.flatMap(id => [...names.get(id).all.keys()].flatMap(fold => spelled(id, fold)));
    await load(held);
    await loadSlots(held);
    const next = new Set();
    for (const id of frontier) {
      for (const fold of names.get(id).all.keys()) {
        if (variantsOf(id, fold).some(term => crowded.has(term))) continue;
        const namesakes = new Set(spelled(id, fold));
        for (const other of namesakes) {
          if (other === id || (tmdbIds.has(id) && tmdbIds.has(other))) continue;
          const theirs = names.get(other);
          if (!theirs.all.has(fold) || !(names.get(id).shown.has(fold) || theirs.shown.has(fold))) continue;
          const slot = sharedSlot(id, other);
          if (slot === null) continue;
          add(candidates, id, other);
          add(candidates, other, id);
          if (!asked.has(other)) next.add(other);
          const [filmId, role] = slot.split('\n');
          // any third holder of the name on any Film the two share, in any role, leaves the pair to the owner
          const both = [...filmsOf(id)].filter(each => filmsOf(other).has(each));
          if ([...namesakes].some(third => third !== id && third !== other && both.some(each => filmsOf(third).has(each)))) continue;
          const ids = [id, other].sort();
          found.set(ids.join('\u0000'), {ids, terms: ids.map(each => names.get(each).all.get(fold)), variants: variantsOf(id, fold), filmId, role});
        }
      }
    }
    frontier = [...next];
  }
  return [...found.values()].filter(match => match.ids.every(id => candidates.get(id).size === 1));
}

// ---- AIR-1311: one TMDB person id on two People ----
// Every trusted bridge claim of a Letterboxd record whose TMDB record another Person holds: one range of the evidence primary key per role. Read once for a new rule version.
export const CLAIMED_ELSEWHERE_SQL = "SELECT e.value AS value FROM person_record_external_id e CROSS JOIN person_record n ON n.record_id IN ('person:tmdb_actor/'||e.value,'person:tmdb_director/'||e.value) WHERE e.record_id>=? AND e.record_id<? AND +e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0 AND n.person_id<>e.person_id";
const RECORD_RANGES = [['person:actor/', 'person:actor0'], ['person:director/', 'person:director0']];
// -> groups of Person ids (in order) that hold one TMDB person id by a trusted row or a native record: of the ids of these People, or with `everyClaim` of every claim in the catalogue too.
export async function readSameTmdbGroups(db, people, {everyClaim = false} = {}) {
  const values = new Set();
  for (const row of await pagedRows(db, people, list => many(db, RECORD_IDS_SQL, [list]))) { const key = nativeKeyOf(row.record_id); if (key?.scheme === 'tmdb_person') values.add(key.value); }
  for (const row of await pagedRows(db, people, list => many(db, RECORD_KEYS_SQL, [list]))) values.add(row.value);
  if (everyClaim) for (const range of RECORD_RANGES) for (const row of await many(db, CLAIMED_ELSEWHERE_SQL, range)) values.add(row.value);
  const holders = new Map();
  const hold = (value, id) => holders.set(value, (holders.get(value) || new Set()).add(id));
  for (const page of chunks([...values], FACT_PAGE)) {
    for (const row of await many(db, 'SELECT e.value AS value,e.person_id AS person_id FROM ' + KEY_JOIN + ' WHERE e.trusted=1 AND e.conflicting=0', [JSON.stringify(page.map(value => ['tmdb_person', value]))])) hold(row.value, row.person_id);
    const natives = new Map(page.flatMap(value => nativeRecordIds('tmdb_person', value).map(recordId => [recordId, value])));
    for (const row of await many(db, 'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))', [JSON.stringify([...natives.keys()])])) hold(natives.get(row.record_id), row.person_id);
  }
  // one Person in two groups joins them
  const groups = [];
  for (const set of [...holders.values()].filter(item => item.size > 1)) {
    const joined = new Set(set);
    for (let at = groups.length - 1; at >= 0; at -= 1) if ([...groups[at]].some(id => joined.has(id))) for (const id of groups.splice(at, 1)[0]) joined.add(id);
    groups.push(joined);
  }
  return groups.map(set => [...set].sort());
}
