// AIR-982 S4 (ADR 0270 decisions 3 and 4): the ONE narrow seam between the Person search reader and the Person-owned derived term index.
//
// The reader (src/person-search-reader.js) never writes SQL against the index itself: every statement it needs is built here, as {sql, params}, and every row it gets back is
// normalized here to {pos, personId, nameId, term?, ...}. The physical names below are those of S1's staged schema (migrations/staged/person-search-index.sql, numbered 0092, not applied); a rename there changes only this file,
// and tests/person-search-index-seam.mjs (run on that schema) is the conformance contract:
//   term table   (kind, term, person_id, name_id, src_mask)  PRIMARY KEY (kind, term, person_id, name_id), WITHOUT ROWID
//                kind 'name' (the verified normalized text), 'gram' (trigram candidate), 'token' (word, for queries whose every token is shorter than three characters)
//   by-person    covering index (person_id, kind, name_id)
//   sort table   one row per Person: (person_id, sort_key, unnamed, indexed_partial)   `partial` here = 1 when the Person was `indexed_partial` (more than 64 names)
//   sort order   index (unnamed, sort_key, person_id)
//   readiness    one-row marker of the same derived family: (id = 1, state) where only the reconciler sets state = 'open', on a parity report with no skipped range
// An absent table, an absent marker row or a marker that is not `open` is the typed state `unbuilt`, never an error and never a fallback to another search path.
export const PERSON_SEARCH_TABLES = Object.freeze({term: 'person_search_term', byPerson: 'person_search_term_by_person', sort: 'person_search_sort', sortOrder: 'person_search_sort_order', state: 'person_search_state'});
const T = PERSON_SEARCH_TABLES;
export const PERSON_SEARCH_PREFIX_TOP = '\u{10FFFF}';
const TOP = PERSON_SEARCH_PREFIX_TOP;

// One statement proving the term table, the sort table, both covering indexes and the readiness marker, installed or not. `no such table|index` is `unbuilt`; the marker row decides `open`.
export const READY_SQL = 'SELECT (SELECT 1 FROM ' + T.term + ' INDEXED BY ' + T.byPerson + ' LIMIT 1) AS term,(SELECT 1 FROM ' + T.sort + ' INDEXED BY ' + T.sortOrder + ' LIMIT 1) AS sort,(SELECT state FROM ' + T.state + ' WHERE id=1) AS state';
export const NO_SUCH_SCHEMA = /no such (table|index)/i;
export function readyVerdict(row) {
  if (!row || typeof row !== 'object') return {state: 'unbuilt', reason: 'person_search_index_unbuilt', detail: 'marker_absent'};
  if (row.state !== 'open') return {state: 'unbuilt', reason: 'person_search_index_unbuilt', detail: 'marker_not_open'};
  return {state: 'open'};
}

// The relation (person_id, sort_key) of every named Person, for a consumer that filters or orders the whole population in one statement (the Person catalog, ADR 0271). SQLite flattens it into the outer query.
export const NAMED_PERSONS_RELATION = '(SELECT person_id,sort_key FROM ' + T.sort + ' WHERE unnamed=0)';

const after = (pos, tuple, params) => (pos ? ' AND ' + tuple + '>(' + pos.map(() => '?').join(',') + ')' : '');
const rowsOf = {
  name: row => ({pos: [row.person_id, Number(row.name_id)], personId: row.person_id, nameId: Number(row.name_id)}),
  termed: row => ({pos: [row.term, row.person_id, Number(row.name_id)], term: row.term, personId: row.person_id, nameId: Number(row.name_id)}),
};
const placeholders = list => list.map(() => '?').join(',');

export const PersonSearchIndex = Object.freeze({
  // relevance phase 0 (tier 1: the whole normalized query equals a name) by (person_id, name_id)
  exact: (term, pos, n) => ({sql: "SELECT person_id,name_id FROM " + T.term + " WHERE kind='name' AND term=?" + after(pos, '(person_id,name_id)') + ' ORDER BY person_id,name_id LIMIT ?', params: [term, ...(pos || []), n], row: rowsOf.name}),
  // relevance phase 1 (tier 2: a name starts with the query) by (term, person_id, name_id)
  prefix: (term, pos, n, inclusive = false) => ({sql: "SELECT term,person_id,name_id FROM " + T.term + " WHERE kind='name' AND term>" + (inclusive ? '=' : '') + "? AND term<?" + after(pos, '(term,person_id,name_id)') + ' ORDER BY term,person_id,name_id LIMIT ?', params: [term, term + TOP, ...(pos || []), n], row: rowsOf.termed}),
  // relevance phase 2 (tier 3), long tokens: the postings of ONE trigram by (person_id, name_id)
  gram: (term, pos, n) => ({sql: "SELECT person_id,name_id FROM " + T.term + " WHERE kind='gram' AND term=?" + after(pos, '(person_id,name_id)') + ' ORDER BY person_id,name_id LIMIT ?', params: [term, ...(pos || []), n], row: rowsOf.name}),
  // relevance phase 2, every token shorter than three characters: the word rows that start with the first token by (term, person_id, name_id)
  token: (term, pos, n) => ({sql: "SELECT term,person_id,name_id FROM " + T.term + " WHERE kind='token' AND term>=? AND term<?" + after(pos, '(term,person_id,name_id)') + ' ORDER BY term,person_id,name_id LIMIT ?', params: [term, term + TOP, ...(pos || []), n], row: rowsOf.termed}),
  // bounded selectivity probes (a count capped at `cap`, never a result cap)
  gramCount: (term, cap) => ({sql: "SELECT COUNT(*) AS n FROM (SELECT 1 FROM " + T.term + " WHERE kind='gram' AND term=? LIMIT ?)", params: [term, cap]}),
  tokenCount: (term, cap) => ({sql: "SELECT COUNT(*) AS n FROM (SELECT 1 FROM " + T.term + " WHERE kind='token' AND term>=? AND term<? LIMIT ?)", params: [term, term + TOP, cap]}),
  gramPostings: (term, cap) => ({sql: "SELECT person_id FROM " + T.term + " WHERE kind='gram' AND term=? LIMIT ?", params: [term, cap]}),
  tokenPostings: (term, cap) => ({sql: "SELECT person_id FROM " + T.term + " WHERE kind='token' AND term>=? AND term<? LIMIT ?", params: [term, term + TOP, cap]}),
  // alphabetical walk of the sort rows, named first by (sort_key, person_id), then unnamed by person_id (direction reverses within each group)
  sortNamed: (desc, pos, n) => ({sql: 'SELECT sort_key,person_id,indexed_partial AS partial FROM ' + T.sort + ' WHERE unnamed=0' + (pos ? ' AND (sort_key,person_id)' + (desc ? '<' : '>') + '(?,?)' : '') + ' ORDER BY sort_key' + (desc ? ' DESC' : '') + ',person_id' + (desc ? ' DESC' : '') + ' LIMIT ?', params: [...(pos || []), n], row: row => ({pos: [row.sort_key, row.person_id], personId: row.person_id, sortKey: row.sort_key, unnamed: 0, partial: Number(row.partial)})}),
  sortUnnamed: (desc, pos, n) => ({sql: "SELECT person_id,indexed_partial AS partial FROM " + T.sort + " WHERE unnamed=1 AND sort_key=''" + (pos ? ' AND person_id' + (desc ? '<' : '>') + '?' : '') + ' ORDER BY person_id' + (desc ? ' DESC' : '') + ' LIMIT ?', params: [...(pos || []), n], row: row => ({pos: [row.person_id], personId: row.person_id, sortKey: '', unnamed: 1, partial: Number(row.partial)})}),
  // per-candidate probes for a chunk of Persons: the indexed `name` rows (verification text and src_mask) and the sort row
  namesOf: ids => ({sql: 'SELECT person_id,name_id,term,src_mask FROM ' + T.term + ' INDEXED BY ' + T.byPerson + " WHERE person_id IN (" + placeholders(ids) + ") AND kind='name' ORDER BY person_id,name_id", params: ids}),
  // AIR-1113: every indexed full name of many Persons at once (the ids are one bound JSON list), for the duplicate candidates of Admin.
  namesOfMany: json => ({sql: 'SELECT t.person_id AS person_id,t.term AS term,t.src_mask AS src_mask FROM json_each(?) j CROSS JOIN ' + T.term + ' t INDEXED BY ' + T.byPerson + " ON t.person_id=j.value AND t.kind='name'", params: [json]}),
  // AIR-1310: who in the WHOLE catalogue shares a full name with one of these People (one bound JSON list), with both sides' `src_mask`. A name of more than `cap` People identifies nobody:
  // its holders are not read, and the asking Person's row comes back with `other_id` NULL so that the caller can still pair the People it already holds. The count is taken once per name row (LIMIT -1 keeps SQLite from flattening the subquery).
  // The cap is inside the lookup value (NULL for a crowded name), so the index seek of a crowded name reads no holder; as a separate ON term it would filter rows already read.
  namesakesOf: (json, cap) => ({sql: 'SELECT a.term AS term,a.person_id AS person_id,a.src_mask AS src_mask,n.person_id AS other_id,n.src_mask AS other_mask FROM (SELECT t.term AS term,t.person_id AS person_id,t.src_mask AS src_mask,(SELECT COUNT(*) FROM (SELECT 1 FROM ' + T.term + " x WHERE x.kind='name' AND x.term=t.term LIMIT ?)) AS holders FROM json_each(?) j CROSS JOIN " + T.term + ' t INDEXED BY ' + T.byPerson + " ON t.person_id=j.value AND t.kind='name' LIMIT -1) a LEFT JOIN " + T.term + " n ON n.kind='name' AND n.term=CASE WHEN a.holders<=? THEN a.term END AND n.person_id<>a.person_id WHERE a.holders>? OR n.person_id IS NOT NULL", params: [cap + 1, json, cap, cap]}),
  // AIR-1310: which of these names (one bound JSON list) more than `cap` People hold; at most cap+1 index rows are read per name.
  crowdedOf: (json, cap) => ({sql: 'SELECT j.value AS term FROM json_each(?) j WHERE (SELECT COUNT(*) FROM (SELECT 1 FROM ' + T.term + " x WHERE x.kind='name' AND x.term=j.value LIMIT ?))>?", params: [json, cap + 1, cap]}),
  sortOf: ids => ({sql: 'SELECT person_id,sort_key,unnamed,indexed_partial AS partial FROM ' + T.sort + ' WHERE person_id IN (' + placeholders(ids) + ')', params: ids}),
});
