// AIR-1310: the READ-ONLY stored facts the same-name, same-Film judgment (`judgeSameFilmName`) stands on. A leaf of its own, so that the live Admin reader
// reads them without reaching the membership writers; those writers import it to prove the same facts again. No write, no upstream call.
import {many} from './film-person-authority.js';
import {isNativeRow, nativeKeyOf} from './canonical-person-key.js';
import {PersonSearchIndex} from './person-search-index-access.js';
import {normalizeFilmSearchText} from './domain/film-search.js';
import {AUTO_NAME_MASK, ORIGINAL_NAME_MASK, MERGE_PERSON_CAP, NAMESAKE_PAGE, PERSON_NAMESAKE_CAP, namesContain} from './domain/canonical-person-membership.js';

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
// AIR-1311, contained names. Two People who both hold a TMDB id are either one already or two different humans, so one side of a pair always holds none: the search starts from those (`LOOSE_SQL`), not from every cast.
const ANCHOR_FILMS_SQL = 'SELECT DISTINCT c.film_id AS film_id FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value';
// `+e.scheme` keeps the Person's records as the outer loop (D1 has no statistics; see src/person-name-link-backlog.js)
const LOOSE_SQL = "SELECT DISTINCT c.person_id AS person_id FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.film_id=j.value WHERE c.record_id NOT GLOB 'person:tmdb_*' AND NOT EXISTS (SELECT 1 FROM person_record m WHERE m.person_id=c.person_id AND m.record_id GLOB 'person:tmdb_*') AND NOT EXISTS (SELECT 1 FROM person_record m CROSS JOIN person_record_external_id e ON e.record_id=m.record_id WHERE m.person_id=c.person_id AND +e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0)";
const CO_CREDIT_SQL = 'SELECT DISTINCT c.person_id AS person_id,d.person_id AS other_id FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value CROSS JOIN film_person_credit_record d ON d.film_id=c.film_id AND d.role=c.role WHERE d.person_id<>c.person_id';
// the casts of this many People are compared at a time, so that only the matches are kept
const CAST_PAGE = 200;
// -> {candidates: Map(id -> Set(id)), ids: Set}: `ids` are the People of a contained-name pair with one side among `anchors`; `candidates` holds for each of them every Person of one of their Films and roles
// whose name equals, holds or is held by theirs (any indexed name: more candidates only refuse more).
export async function readContained(db, anchors) {
  const films = [...new Set((await pagedRows(db, anchors, list => many(db, ANCHOR_FILMS_SQL, [list]))).map(row => row.film_id))];
  const loose = [...new Set((await pagedRows(db, films, list => many(db, LOOSE_SQL, [list]))).map(row => row.person_id))];
  const names = new Map(), candidates = new Map(), ids = new Set(), asked = new Set(), anchored = new Set(anchors);
  const readNames = async people => {
    const missing = people.filter(id => !names.has(id));
    for (const id of missing) names.set(id, []);
    for (const row of await pagedRows(db, missing, list => { const query = PersonSearchIndex.namesOfMany(list); return many(db, query.sql, query.params); })) names.get(row.person_id).push(row.term);
  };
  const ask = async people => {
    for (const page of chunks(people, CAST_PAGE)) {
      for (const id of page) asked.add(id);
      const rows = await many(db, CO_CREDIT_SQL, [JSON.stringify(page)]);
      await readNames([...new Set(rows.flatMap(row => [row.person_id, row.other_id]))]);
      for (const {person_id: id, other_id: other} of rows) {
        const pairs = names.get(id).flatMap(a => names.get(other).map(b => [a, b]));
        if (!pairs.some(([a, b]) => a === b || namesContain(a, b))) continue;
        candidates.set(id, (candidates.get(id) || new Set()).add(other));
        if ((anchored.has(id) || anchored.has(other)) && pairs.some(([a, b]) => a !== b && namesContain(a, b))) { ids.add(id); ids.add(other); }
      }
    }
  };
  await ask(loose);
  await ask([...ids].filter(id => !asked.has(id)));
  return {candidates, ids};
}
// AIR-1311: who has a Film among the holders of these names (the names of People with no Film; none of them held by more than PERSON_NAMESAKE_CAP People).
const FILM_HOLDERS_SQL = "SELECT t.term AS term,t.person_id AS person_id FROM json_each(?) j CROSS JOIN person_search_term t ON t.kind='name' AND t.term=j.value WHERE EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=t.person_id)";
// TMDB's own `original_name` of a member record (kind `original_name`, AIR-1013). The `original` of the search index is derived from the credit names and prefers a Cyrillic one, so it is only the fallback.
const SOURCE_ORIGINALS = 'SELECT r.person_id AS person_id,a.value AS value ' + OF_RECORDS + " CROSS JOIN person_record_alias a ON a.record_id=r.record_id AND a.kind='original_name'";
const CYRILLIC = /\p{Script=Cyrillic}/u;
// -> {persons, dismissed, natives: Map(id -> Map(scheme -> Set(value))), heldElsewhere(ids, keys), candidates, filmHolders}. `contained` also reads the contained-name pairs and their People (AIR-1311).
export async function readSameFilmFacts(db, given, {contained = false} = {}) {
  const matches = contained ? await readContained(db, given) : {candidates: new Map(), ids: new Set()};
  const ids = [...new Set([...given, ...matches.ids])].sort();
  const records = await pagedRows(db, ids, list => many(db, 'SELECT r.person_id AS person_id,r.record_id AS record_id ' + OF_RECORDS, [list]));
  const keyRows = await pagedRows(db, ids, list => many(db, 'SELECT r.person_id AS person_id,e.record_id AS record_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting ' + OF_RECORDS + ' CROSS JOIN person_record_external_id e ON e.record_id=r.record_id', [list]));
  const names = await pagedRows(db, ids, list => { const query = PersonSearchIndex.namesOfMany(list); return many(db, query.sql, query.params); });
  const films = await pagedRows(db, ids, list => many(db, 'SELECT DISTINCT c.person_id AS person_id,c.film_id AS film_id,c.role AS role FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value', [list]));
  const split = new Set((await pagedRows(db, ids, list => many(db, 'SELECT DISTINCT r.person_id AS person_id ' + SPLIT_RECORDS, [list]))).map(row => row.person_id));
  const different = await readDifferentPersonPairs(db, ids);
  const persons = new Map(ids.map(id => [id, {id, names: [], originals: [], films: [], credits: [], keys: [], rejected: [], split: split.has(id)}]));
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
  for (const row of films) {
    const person = persons.get(row.person_id);
    if (!person.films.includes(row.film_id)) person.films.push(row.film_id);
    person.credits.push(row.film_id + '\u0000' + row.role);
  }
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
  return {persons: [...persons.values()], dismissed: different.pairs, currentIds: different.ids, natives, heldElsewhere, candidates: matches.candidates, filmHolders};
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

