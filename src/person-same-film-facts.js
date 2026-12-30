// AIR-1310: the READ-ONLY stored facts the same-name, same-Film judgment (`judgeSameFilmName`) stands on. A leaf of its own, so that the live Admin reader
// reads them without reaching the membership writers; those writers import it to prove the same facts again. No write, no upstream call.
import {many} from './film-person-authority.js';
import {isNativeRow, nativeKeyOf} from './canonical-person-key.js';
import {PersonSearchIndex} from './person-search-index-access.js';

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
// -> {persons, dismissed, natives: Map(id -> Map(scheme -> Set(value))), heldElsewhere(ids, keys)}
export async function readSameFilmFacts(db, ids) {
  const records = await pagedRows(db, ids, list => many(db, 'SELECT r.person_id AS person_id,r.record_id AS record_id ' + OF_RECORDS, [list]));
  const keyRows = await pagedRows(db, ids, list => many(db, 'SELECT r.person_id AS person_id,e.record_id AS record_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting ' + OF_RECORDS + ' CROSS JOIN person_record_external_id e ON e.record_id=r.record_id', [list]));
  const names = await pagedRows(db, ids, list => { const query = PersonSearchIndex.namesOfMany(list); return many(db, query.sql, query.params); });
  const films = await pagedRows(db, ids, list => many(db, 'SELECT DISTINCT c.person_id AS person_id,c.film_id AS film_id FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value', [list]));
  const split = new Set((await pagedRows(db, ids, list => many(db, 'SELECT DISTINCT r.person_id AS person_id ' + SPLIT_RECORDS, [list]))).map(row => row.person_id));
  const different = await readDifferentPersonPairs(db, ids);
  const persons = new Map(ids.map(id => [id, {id, names: [], films: [], keys: [], rejected: [], split: split.has(id)}]));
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
  for (const row of names) persons.get(row.person_id).names.push(row.term);
  for (const row of films) persons.get(row.person_id).films.push(row.film_id);
  // Who else holds a bridge key of these People: by a trusted row of that key or by a native record of it.
  const holders = new Map();
  const hold = (key, personId) => holders.set(key, (holders.get(key) || new Set()).add(personId));
  for (const page of chunks([...bridges.values()], FACT_PAGE)) {
    for (const row of await many(db, 'SELECT e.scheme AS scheme,e.value AS value,e.person_id AS person_id FROM ' + KEY_JOIN + ' WHERE e.trusted=1 AND e.conflicting=0', [JSON.stringify(page)])) hold(row.scheme + '\n' + row.value, row.person_id);
    const nativeKeys = new Map(page.flatMap(([scheme, value]) => nativeRecordIds(scheme, value).map(recordId => [recordId, scheme + '\n' + value])));
    for (const row of await many(db, 'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))', [JSON.stringify([...nativeKeys.keys()])])) hold(nativeKeys.get(row.record_id), row.person_id);
  }
  const heldElsewhere = (set, keys) => keys.some(key => [...(holders.get(key.scheme + '\n' + key.value) || [])].some(id => !set.includes(id)));
  return {persons: [...persons.values()], dismissed: different.pairs, currentIds: different.ids, natives, heldElsewhere};
}
