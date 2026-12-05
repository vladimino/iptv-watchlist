// AIR-758 / ADR 0236 card S7 (Accepted), ADR 0242. The DORMANT Canonical Person read model over the D1 shadow of migration 0058.
// Nothing in the Worker imports this module, it is not bundled and no route, job, Task or cron calls it (tests/canonical-person-reader.mjs pins this). It needs the Canonical Person schema,
// which is applied only by card O1, and it serves no consumer before the cutover O3: Finds, the Watchlist and the Film page keep their current legacy reads (compatibility; no live switch).
//
// Every function here is a READ: SELECT statements only, no network, no provider call, no model call, no repair, no write. A missing field of a later card (a portrait before S6, an AI or external
// name before S5) is reported as absent, never fabricated. The reader runs in both authority modes: before O3 the shadow is derived and the reader describes it; the mode is reported, not enforced.
//
// Identity: a Person id is permanent; a retired id resolves through `person_redirect` (bounded). A key `(scheme, value)` resolves with the ONE holder function of the writers (`holderSql`, ADR 0242:
// a native key maps to the Person holding its native records whatever a disputed bridge row says; a bridge-only key maps to the one Person holding its trusted rows). There is no second resolver and no
// materialized ambiguity: an ambiguous key is computed and reported as `ambiguous`.
//
// Filmography: ONE keyset-paginated, bounded read over `film_person_credit_record_by_person (person_id, role, film_id)`. A page costs at most 2 index seeks of limit + 1 distinct film ids plus one
// redirect lookup; it never reads the whole filmography, never joins Watchlist, EPG, favourites or the display top ten, and returns every role of each distinct Film.
import {database,failed,many,one,readAuthority} from './film-person-authority.js';
import {holderSql,nativeKeyOf,readPersonSchema,resolvePersonId,SCHEMES,validKey} from './canonical-person-store.js';
import {decodeCursor,encodeCursor,FILMOGRAPHY_MAX_LIMIT,mergeRoleLists,originalName,pageLimit,preferredName,projectAliases,ROLES} from './domain/canonical-person-read-model.js';

export const PERSON_RECORD_CAP = 200;
export const PERSON_ALIAS_CAP = 400;
export const PERSON_KEY_CAP = 200;
export const PERSON_REDIRECT_CAP = 200;
const PERSON_ID = /^person:.+/;

const idOf = value => { if (typeof value !== 'string' || !PERSON_ID.test(value) || value.length > 300) throw failed('person_read_invalid'); return value; };
const bound = (rows, cap) => ({rows: rows.slice(0, cap), truncated: rows.length > cap});

// The gate of every read: the Person schema is complete and the Film/Person marker is open. A held marker is the fail-closed gate of ADR 0162 and is refused, never read through.
async function gate(env) {
  const schema = await readPersonSchema(env);
  if (schema.verdict !== 'ready') throw failed('canonical_person_schema');
  const marker = await readAuthority(env);
  if (marker.state === 'held') throw failed('film_person_held');
  return {authority: {mode: schema.mode, generation: schema.generation}};
}

// Resolves a requested id to the Person that holds it now. {found:false} for an id that is neither a Person with records nor a retired id.
async function locate(db, env, requested) {
  const resolved = await resolvePersonId(env, requested);
  if (resolved.cycle || resolved.truncated) throw failed('person_redirect_unresolvable');
  const holds = await one(db, 'SELECT 1 AS present FROM person_record WHERE person_id=? LIMIT 1', [resolved.id]);
  return {requestedId: requested, id: resolved.id, redirected: resolved.redirected, found: Boolean(holds)};
}

// Maps (scheme, value) to the Person that holds that key now, with the writers' own holder function. Redirects are followed so a retired holder answers with its survivor.
export async function resolvePersonByKey(env, {scheme, value}) {
  if (!SCHEMES.includes(scheme) || !validKey(scheme, value)) throw failed('person_read_invalid');
  await gate(env);
  const db = database(env);
  const row = await one(db, 'SELECT ' + holderSql('k') + ' AS person_id FROM (SELECT ? AS scheme, ? AS value) k', [scheme, value]);
  if (row?.person_id) {
    const located = await locate(db, env, row.person_id);
    return {state: located.found ? 'resolved' : 'unknown', personId: located.found ? located.id : null, native: nativeHeld(scheme, value), key: {scheme, value}};
  }
  // No unique holder: either nobody holds the key, or two Persons do (computed ambiguity, never stored). Count the holders to tell them apart.
  const holders = await many(db, 'SELECT DISTINCT person_id FROM (SELECT r.person_id FROM person_record r WHERE r.record_id IN (?,?) UNION SELECT e.person_id FROM person_record_external_id e WHERE e.scheme=? AND e.value=? AND e.trusted=1 AND e.conflicting=0) LIMIT 3', nativeIds(scheme, value).concat([scheme, value]));
  return {state: holders.length > 1 ? 'ambiguous' : 'unknown', personId: null, native: nativeHeld(scheme, value), key: {scheme, value}};
}
const nativeIds = (scheme, value) => scheme === 'tmdb_person' ? ['person:tmdb_actor/' + value, 'person:tmdb_director/' + value] : scheme === 'letterboxd_person' ? ['person:actor/' + value, 'person:director/' + value] : ['', ''];
const nativeHeld = scheme => scheme === 'tmdb_person' || scheme === 'letterboxd_person';

// The Canonical Person: preferred name and status, aliases (original and accepted) for search, external ids, roles, redirects and the member records.
// `portrait` is null until card S6 stores one. Every list is bounded and says when it was cut (`partial`), never silently.
export async function readCanonicalPerson(env, id) {
  const requested = idOf(id);
  const {authority} = await gate(env);
  const db = database(env);
  const located = await locate(db, env, requested);
  if (!located.found) return {found: false, requestedId: requested, id: located.id, redirected: located.redirected, authority};
  const person = located.id;
  const [records, keys, aliases, facts, sources, formerIds, hasDirector, hasActor] = await Promise.all([
    many(db, 'SELECT record_id,source FROM person_record WHERE person_id=? ORDER BY record_id LIMIT ?', [person, PERSON_RECORD_CAP + 1]),
    many(db, 'SELECT record_id,scheme,value,trusted,conflicting,source,obtained,observed_at FROM person_record_external_id WHERE person_id=? ORDER BY scheme,value,record_id LIMIT ?', [person, PERSON_KEY_CAP + 1]),
    many(db, 'SELECT record_id,kind,value,source,language,type,observed_at FROM person_record_alias WHERE person_id=? ORDER BY kind,value,record_id,source LIMIT ?', [person, PERSON_ALIAS_CAP + 1]),
    many(db, "SELECT d.person_id AS record_id,d.status,d.source,d.authority,d.value,d.updated_at AS observed_at FROM person_record r JOIN person_dimension d ON d.person_id=r.record_id AND d.dimension='localization' WHERE r.person_id=? ORDER BY r.record_id LIMIT ?", [person, PERSON_RECORD_CAP + 1]),
    many(db, 'SELECT s.person_id AS record_id,s.source,s.value,s.observed_at FROM person_record r JOIN person_localization_source s ON s.person_id=r.record_id WHERE r.person_id=? ORDER BY r.record_id,s.source LIMIT ?', [person, PERSON_RECORD_CAP + 1]),
    many(db, 'SELECT from_id FROM person_redirect WHERE to_person_id=? ORDER BY from_id LIMIT ?', [person, PERSON_REDIRECT_CAP + 1]),
    one(db, "SELECT EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id=? AND role='director') AS present", [person]),
    one(db, "SELECT EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id=? AND role='actor') AS present", [person]),
  ]);
  const recordPage = bound(records, PERSON_RECORD_CAP), keyPage = bound(keys, PERSON_KEY_CAP), aliasPage = bound(aliases, PERSON_ALIAS_CAP), formerPage = bound(formerIds, PERSON_REDIRECT_CAP);
  const factPage = bound(facts, PERSON_RECORD_CAP), sourcePage = bound(sources, PERSON_RECORD_CAP);
  const aliasRows = aliasPage.rows.map(row => ({recordId: row.record_id, kind: row.kind, value: row.value, source: row.source, language: row.language, type: row.type, observedAt: row.observed_at}));
  const nameFacts = [
    ...factPage.rows.map(row => ({origin: 'dimension', recordId: row.record_id, status: row.status, source: row.source, authority: row.authority, value: row.value, observedAt: row.observed_at})),
    ...sourcePage.rows.map(row => ({origin: 'source', recordId: row.record_id, status: null, source: row.source, authority: null, value: row.value, observedAt: row.observed_at})),
  ];
  const original = originalName(aliasRows);
  const name = preferredName(nameFacts, original);
  // One entry per (scheme, value): trusted when some record holds it trusted and none rejected it; `native` is the key some member record's own id carries (ADR 0242).
  const grouped = new Map();
  for (const row of keyPage.rows) {
    const key = row.scheme + '\u0000' + row.value;
    const entry = grouped.get(key) || {scheme: row.scheme, value: row.value, trusted: false, conflicting: false, native: false, records: []};
    const native = nativeKeyOf(row.record_id);
    entry.trusted = entry.trusted || (Number(row.trusted) === 1 && Number(row.conflicting) === 0);
    entry.conflicting = entry.conflicting || Number(row.conflicting) === 1;
    entry.native = entry.native || (native !== null && native.scheme === row.scheme && native.value === row.value);
    entry.records.push({recordId: row.record_id, source: row.source, obtained: row.obtained, observedAt: row.observed_at});
    grouped.set(key, entry);
  }
  const roles = ROLES.filter(role => Number((role === 'director' ? hasDirector : hasActor)?.present) === 1);
  return {
    found: true,
    requestedId: requested,
    id: person,
    redirected: located.redirected,
    authority,
    name,
    aliases: projectAliases({aliases: aliasRows, facts: nameFacts, preferred: name}),
    externalIds: [...grouped.values()],
    roles,
    records: recordPage.rows.map(row => ({recordId: row.record_id, source: row.source, native: nativeKeyOf(row.record_id)})),
    formerIds: formerPage.rows.map(row => row.from_id),
    portrait: null,
    partial: {records: recordPage.truncated, externalIds: keyPage.truncated, aliases: aliasPage.truncated, formerIds: formerPage.truncated, names: factPage.truncated || sourcePage.truncated},
  };
}

// One page of the complete reverse filmography: distinct Films, each with every role of the Person, in film-id order after the cursor.
// input: {personId, role?: 'director'|'actor', limit?: 1..FILMOGRAPHY_MAX_LIMIT, cursor?}. `complete: true` only on the last page; `nextCursor` is the token of the next one.
// The page is exact for the rows it returns and never claims a total: a total would need a scan of the whole filmography, which a GET does not do.
export async function readPersonFilmography(env, input = {}) {
  const requested = idOf(input.personId);
  const role = input.role ?? null;
  if (role !== null && !ROLES.includes(role)) throw failed('person_read_invalid');
  const limit = pageLimit(input.limit);
  if (limit === null) throw failed('person_read_invalid');
  let after = '';
  if (input.cursor !== undefined && input.cursor !== null) {
    const cursor = decodeCursor(input.cursor);
    if (!cursor || cursor.personId !== requested || cursor.role !== role) throw failed('person_cursor_invalid');
    after = cursor.after;
  }
  const {authority} = await gate(env);
  const db = database(env);
  const located = await locate(db, env, requested);
  if (!located.found) return {found: false, requestedId: requested, id: located.id, redirected: located.redirected, authority, films: [], complete: true, nextCursor: null};
  const wanted = role ? [role] : [...ROLES];
  const lists = {};
  await Promise.all(wanted.map(async name => {
    const rows = await many(db, 'SELECT DISTINCT film_id FROM film_person_credit_record WHERE person_id=? AND role=? AND film_id>? ORDER BY film_id LIMIT ?', [located.id, name, after, limit + 1]);
    lists[name] = rows.map(row => row.film_id);
  }));
  const {page, hasMore} = mergeRoleLists(lists, limit);
  let redirects = new Map();
  if (page.length) {
    const rows = await many(db, 'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (' + page.map(() => '?').join(',') + ')', page.map(item => item.filmId));
    redirects = new Map(rows.map(row => [row.from_id, row.to_film_id]));
  }
  const films = page.map(item => redirects.has(item.filmId) ? {...item, redirectedTo: redirects.get(item.filmId)} : item);
  const last = films.length ? films[films.length - 1].filmId : null;
  return {
    found: true,
    requestedId: requested,
    id: located.id,
    redirected: located.redirected,
    authority,
    role,
    limit,
    films,
    complete: !hasMore,
    nextCursor: hasMore && last ? encodeCursor({personId: requested, role, after: last}) : null,
  };
}
export {FILMOGRAPHY_MAX_LIMIT};
