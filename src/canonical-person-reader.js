// AIR-758 / ADR 0236 card S7 (Accepted), ADR 0242. The Canonical Person read model over the D1 shadow of migration 0058.
// The Worker bundles this module. The Person Enrichment lane calls readPersonForEnrichment. The retained D1 Person identity route
// calls readCanonicalPerson and readPersonFilmography only after the caller has branched on canonical_person_authority.mode:
// this reader reports the mode and does not enforce it, so a legacy read must not call it. Legacy identity, Finds, the Watchlist
// and the Film page keep their current reads while the mode is legacy.
//
// Every function here is a READ: SELECT statements only, no network, no provider call, no model call, no repair, no write. A missing field of a later card (an AI or external
// name before S5) is reported as absent, never fabricated. The reader runs in both authority modes: before O3 the shadow is derived and the reader describes it; the mode is reported, not enforced.
// The portrait (AIR-757) is projected from the per-record source rows through the CURRENT membership (record_id join), so a merge reads the best row of its members and a split reads each record's own
// rows; a schema without the portrait table (before its staged apply) reads as the proven absent portrait, never as an error and never as another record's image.
//
// Identity: a Person id is permanent; a retired id resolves through `person_redirect` (bounded). A key `(scheme, value)` resolves with the ONE holder function of the writers (`holderSql`, ADR 0242:
// a native key maps to the Person holding its native records whatever a disputed bridge row says; a bridge-only key maps to the one Person holding its trusted rows). There is no second resolver and no
// materialized ambiguity: an ambiguous key is computed and reported as `ambiguous`. The read projection uses the SAME native-key function (`nativeKeyOf`): a native key is computed from the member record ids and
// needs no explicit evidence row; raw assertions are listed separately and never change the effective native key.
//
// Names are read by PRIORITY, never from a prefix: the owner, external, AI and historical facts of the member records are all read (their number is the Person's own record count) and the hierarchy
// is applied to all of them. A list projection (records, ids, aliases) is bounded and says when it was cut; it never decides a scalar.
//
// Work per call is bounded by the Person's own rows or by the page limit, never by the catalog and never by duplicate credits: a filmography page walks the index `(person_id, role, film_id)` with one seek per
// distinct Film (a recursive MIN seek, not a DISTINCT scan), so ten thousand duplicate credits of one Film cost the same as one.
//
// Canonical Films. The shadow credits are written against canonical film ids. The legacy Film merge moves only `film_person_credit`, so a shadow credit can still name a RETIRED Film. The reader never serves a
// retired id as a second Film and never guesses its survivor's roles: a page that meets one fails closed with `person_filmography_noncanonical` (the invariant is coordinated with the Film merge and S4, not repaired on GET).
import {notRemoved,removalAware} from './film-removal-sql.js';
import {createGateReuse,database,failed,many,one,readAuthority,readServedMarker} from './film-person-authority.js';
import {externalIdProjection,holderSql,nativeKeyOf,readPersonSchema,resolvePersonId,SCHEMES,validKey} from './canonical-person-key.js';
import {declaredLanguage} from './localization-sources.js';
import {decodeCursor,encodeCursor,effectivePortrait,mergeFilmIds,membershipDigest,nameFactOf,originalName,pageLimit,PAGE_MAX_LIMIT,preferredName,projectAliases,ROLES,topNameFact} from './domain/canonical-person-read-model.js';

export const PERSON_RECORD_CAP = 200;
export const PERSON_ALIAS_CAP = 400;
export const PERSON_KEY_CAP = 400;
export const PERSON_REDIRECT_CAP = 200;
const PERSON_ID = /^person:.+/;

const idOf = value => { if (typeof value !== 'string' || !PERSON_ID.test(value) || value.length > 300) throw failed('person_read_invalid'); return value; };
const bound = (rows, cap) => ({rows: rows.slice(0, cap), truncated: rows.length > cap});

// The gate of every read: the Person schema is complete and the Film/Person marker is open. A held marker is the fail-closed gate of ADR 0162 and is refused, never read through.
// The two reads are independent, so they run together; the schema refusal still comes first. `readMarker` is `readServedMarker` only for the closing read of `openPersonGate`.
async function gate(env, readMarker = readAuthority) {
  const [schema, marker] = await Promise.all([readPersonSchema(env), readMarker(env).then(value => ({value}), error => ({error}))]);
  if (schema.verdict !== 'ready') throw failed('canonical_person_schema');
  if (marker.error) throw marker.error;
  if (marker.value.state === 'held') throw failed('film_person_held');
  return {authority: {mode: schema.mode, generation: schema.generation}, marker: marker.value.state + '/' + marker.value.generation};
}

// AIR-982 S4: the same gate for the Admin Person search and detail routes ({authority:{mode,generation}}; throws the typed `canonical_person_schema` / `film_person_held`). The reader reports the mode; the ROUTE branches on it.
export const readPersonGate = async env => ({authority: (await gate(env)).authority});

// AIR-997: the same gate held around ONE request. Await it before the first content read and `unmoved()` after the last one. `env` carries a request-scoped schema reuse for the reads in between, so the gates
// they take and the closing read repeat only the authority rows (the installed objects only move forward). `unmoved()` throws the refusals of the gate, and answers false when an authority or the marker moved (a mode never changes without its generation).
export async function openPersonGate(env) {
  const scoped = {...env, gateReuse: createGateReuse()}, before = await gate(scoped);
  return {env: scoped, authority: before.authority, unmoved: async () => {
    const after = await gate(scoped, readServedMarker);
    return after.authority.generation === before.authority.generation && after.marker === before.marker;
  }};
}

// Resolves a requested id to the Person that holds it now, with its member record ids (the membership the cursors are bound to). {found:false} when no record belongs to it.
async function locate(db, env, requested) {
  const resolved = await resolvePersonId(env, requested);
  if (resolved.cycle || resolved.truncated) throw failed('person_redirect_unresolvable');
  const members = await many(db, 'SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id', [resolved.id]);
  return {requestedId: requested, id: resolved.id, redirected: resolved.redirected, found: members.length > 0, recordIds: members.map(row => row.record_id)};
}

// The same identity lookup for the public Person page (src/person-filmography-reader.js): {id, redirected, recordIds, found}.
export const locatePerson = (db, env, id) => locate(db, env, idOf(id));
const nativeIds = (scheme, value) => scheme === 'tmdb_person' ? ['person:tmdb_actor/' + value, 'person:tmdb_director/' + value] : scheme === 'letterboxd_person' ? ['person:actor/' + value, 'person:director/' + value] : [null, null];

// Maps (scheme, value) to the Person that holds that key now, with the writers' own holder function. Redirects are followed so a retired holder answers with its survivor.
// `native` is true only when a record that carries the key as its own id exists (an actual native holder), not merely when the scheme is a native scheme.
export async function resolvePersonByKey(env, {scheme, value}) {
  if (!SCHEMES.includes(scheme) || !validKey(scheme, value)) throw failed('person_read_invalid');
  await gate(env);
  const db = database(env);
  const [first, second] = nativeIds(scheme, value);
  const native = first === null ? false : Boolean(await one(db, 'SELECT 1 AS present FROM person_record WHERE record_id IN (?,?) LIMIT 1', [first, second]));
  const row = await one(db, 'SELECT ' + holderSql('k') + ' AS person_id FROM (SELECT ? AS scheme, ? AS value) k', [scheme, value]);
  if (row?.person_id) {
    const located = await locate(db, env, row.person_id);
    return {state: located.found ? 'resolved' : 'unknown', personId: located.found ? located.id : null, native, key: {scheme, value}};
  }
  // No unique holder: nobody holds the key, or two Persons do (a computed ambiguity, never stored).
  const holders = await many(db, 'SELECT person_id FROM (SELECT r.person_id AS person_id FROM person_record r WHERE r.record_id IN (?,?) UNION SELECT e.person_id FROM person_record_external_id e WHERE e.scheme=? AND e.value=? AND e.trusted=1 AND e.conflicting=0) LIMIT 3', [first ?? '', second ?? '', scheme, value]);
  return {state: holders.length > 1 ? 'ambiguous' : 'unknown', personId: null, native, key: {scheme, value}};
}

// The name facts of the member records, ALL of them (the Person's own record count, reached through the index of its records). `language` is proven with the existing value-bound
// evidence of src/localization-sources.js, never from the source name or from Cyrillic alone.
async function nameFacts(db, person) {
  const [dimension, sources] = await Promise.all([
    many(db, "SELECT d.person_id AS record_id,d.status,d.source,d.authority,d.value,d.provenance_json,d.updated_at AS observed_at FROM person_record r JOIN person_dimension d ON d.person_id=r.record_id AND d.dimension='localization' WHERE r.person_id=? ORDER BY r.record_id", [person]),
    many(db, "SELECT s.person_id AS record_id,s.source,s.value,s.source_version,s.provenance_json,s.observed_at,CASE WHEN json_valid(s.provenance_json) AND json_type(s.provenance_json,'$.scope')='array' AND EXISTS (SELECT 1 FROM json_each(s.provenance_json,'$.scope') j WHERE j.value NOT IN (SELECT m.record_id FROM person_record m WHERE m.person_id=?)) THEN 1 ELSE 0 END AS scope_spans FROM person_record r JOIN person_localization_source s ON s.person_id=r.record_id WHERE r.person_id=? ORDER BY r.record_id,s.source", [person, person]),
  ]);
  return [...dimension.map(row => nameFactOf({...row, origin: 'dimension'}, declaredLanguage)), ...sources.map(row => nameFactOf({...row, origin: 'source'}, declaredLanguage))];
}

// The original-alphabet name, chosen by priority from ALL name aliases of the member records, never from a page of them.
async function readOriginal(db, person) {
  const row = await one(db, "SELECT a.value,a.type,a.record_id FROM person_record r JOIN person_record_alias a ON a.record_id=r.record_id WHERE r.person_id=? AND a.kind='name' ORDER BY CASE WHEN a.record_id GLOB 'person:tmdb_*' AND a.value GLOB '*[А-Яа-яЁё]*' THEN 0 ELSE 1 END,CASE a.type WHEN 'original' THEN 0 WHEN 'credit' THEN 1 WHEN 'legacy' THEN 2 ELSE 3 END,a.record_id,a.value LIMIT 1", [person]);
  return row ? originalName([{kind: 'name', value: row.value, type: row.type, recordId: row.record_id}]) : null;
}

const ALIAS_SQL = 'SELECT a.record_id,a.kind,a.value,a.source,a.language,a.type,a.observed_at FROM person_record r JOIN person_record_alias a ON a.record_id=r.record_id WHERE r.person_id=?';
const aliasRow = row => ({recordId: row.record_id, kind: row.kind, value: row.value, source: row.source, language: row.language, type: row.type, observedAt: row.observed_at});
const aliasAfter = token => { try { const value = JSON.parse(token); return Array.isArray(value) && value.length === 4 && value.every(item => typeof item === 'string') ? value : null; } catch { return null; } };
// Stored aliases in primary-key order of the member records (record, kind, value, source): an index walk, resumable with a keyset.
async function aliasPage(db, person, after, limit) {
  const tuple = after ? ' AND (a.record_id,a.kind,a.value,a.source)>(?,?,?,?)' : '';
  const rows = await many(db, ALIAS_SQL + tuple + ' ORDER BY a.record_id,a.kind,a.value,a.source LIMIT ?', [person, ...(after || []), limit + 1]);
  const page = rows.slice(0, limit);
  return {rows: page.map(aliasRow), more: rows.length > limit, last: page.length ? [page[page.length - 1].record_id, page[page.length - 1].kind, page[page.length - 1].value, page[page.length - 1].source] : null};
}

// The portrait source rows of the member records (AIR-757), read through the current membership on record_id - never on the denormalized
// person_id copy alone, so the projection follows a merge/split even if a copy lagged. A schema without the table is the proven absent portrait.
async function portraitFacts(db, person) {
  try {
    return await many(db, 'SELECT p.record_id,p.source,p.status,p.reference,p.license,p.license_url,p.attribution,p.observed_at FROM person_record r JOIN person_portrait_source p ON p.record_id=r.record_id WHERE r.person_id=? ORDER BY p.record_id,p.source', [person]);
  } catch (error) {
    if (/no such table/i.test(String(error?.cause?.message || error?.message || error))) return [];
    throw failed('film_person_unavailable', error);
  }
}

// AIR-1291. The Persons among `ids` whose stored source gender is female (`person_gender_source`, migration 0123), read through the current membership on record_id so
// a merge or split moves it with the records. TMDB decides when it names a gender, Wikidata only when TMDB says nothing; two different answers of one source are unknown.
// Gender only words a label: a schema before 0123 and any failed read are "unknown", never a failed Person.
const GENDER_SQL='SELECT r.person_id,g.source,g.gender FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value CROSS JOIN person_gender_source g ON g.record_id=r.record_id';
export function resolveGender(rows){
  for (const source of ['tmdb', 'wikidata']) {
    const values = new Set(rows.filter(row => row.source === source && row.gender !== 'unknown').map(row => row.gender));
    if (values.size) return values.size === 1 ? [...values][0] : null;
  }
  return null;
}
export async function readFemalePersons(db, ids) {
  if (!ids.length) return new Set();
  let rows;
  try { rows = await many(db, GENDER_SQL, [JSON.stringify(ids)]); } catch { return new Set(); }
  return new Set(ids.filter(id => resolveGender(rows.filter(row => row.person_id === id)) === 'female'));
}

// The Canonical Person: preferred name and status, aliases (original, accepted and unverified) for search, external ids, roles, redirects and the member records.
// Every list is bounded and `partial` names the lists that were cut; `aliasCursor` continues the stored aliases (readPersonAliases).
// `portraitOptional` (ADR 0271): a portrait table that cannot be read answers `portrait: null` (unknown, never `absent`) instead of failing the whole Person.
export async function readCanonicalPerson(env, id, {portraitOptional = false} = {}) {
  const requested = idOf(id);
  const {authority} = await gate(env);
  const db = database(env);
  const located = await locate(db, env, requested);
  if (!located.found) return {found: false, requestedId: requested, id: located.id, redirected: located.redirected, authority};
  const person = located.id;
  const [facts, original, firstAliases, assertions, formerIds, hasDirector, hasActor, portraits, female] = await Promise.all([
    nameFacts(db, person),
    readOriginal(db, person),
    aliasPage(db, person, null, PERSON_ALIAS_CAP),
    many(db, 'SELECT e.record_id,e.scheme,e.value,e.trusted,e.conflicting,e.source,e.obtained,e.observed_at FROM person_record r JOIN person_record_external_id e ON e.record_id=r.record_id WHERE r.person_id=? ORDER BY r.record_id,e.scheme,e.value LIMIT ?', [person, PERSON_KEY_CAP + 1]),
    many(db, 'SELECT from_id FROM person_redirect WHERE to_person_id=? ORDER BY from_id LIMIT ?', [person, PERSON_REDIRECT_CAP + 1]),
    removalAware(sql => one(db, sql("SELECT EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=? AND c.role='director' AND " + notRemoved('c.film_id') + ") AS present"), [person])),
    removalAware(sql => one(db, sql("SELECT EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.person_id=? AND c.role='actor' AND " + notRemoved('c.film_id') + ") AS present"), [person])),
    portraitFacts(db, person).catch(error => { if (portraitOptional) return null; throw error; }),
    readFemalePersons(db, [person]),
  ]);
  const recordPage = bound(located.recordIds, PERSON_RECORD_CAP), assertionPage = bound(assertions, PERSON_KEY_CAP), formerPage = bound(formerIds, PERSON_REDIRECT_CAP);
  const name = preferredName(facts, original);
  const roles = ROLES.filter(role => Number((role === 'director' ? hasDirector : hasActor)?.present) === 1);
  const member = await membershipDigest(person, located.recordIds);
  return {
    found: true,
    requestedId: requested,
    id: person,
    redirected: located.redirected,
    authority,
    name,
    aliases: projectAliases({aliases: firstAliases.rows, facts, preferred: name}),
    aliasCursor: firstAliases.more ? encodeCursor({kind: 'alias', personId: requested, role: null, after: JSON.stringify(firstAliases.last), member}) : null,
    externalIds: await externalIdProjection(db, person, recordPage.rows, assertionPage.rows),
    roles,
    // present only when female: anything else keeps the default wording
    ...(female.has(person) ? {gender: 'female'} : {}),
    records: recordPage.rows.map(recordId => ({recordId, native: nativeKeyOf(recordId)})),
    formerIds: formerPage.rows.map(row => row.from_id),
    portrait: portraits === null ? null : effectivePortrait(portraits.map(row => ({recordId: row.record_id, source: row.source, status: row.status, reference: row.reference, license: row.license, attribution: row.attribution, licenseUrl: row.license_url, observedAt: row.observed_at}))),
    partial: {records: recordPage.truncated, externalIds: assertionPage.truncated || recordPage.truncated, aliases: firstAliases.more, formerIds: formerPage.truncated},
  };
}

// The facts Person Enrichment plans from (AIR-756), through the SAME gate, locate, name facts and key projection as the read model: {keys:{tmdb_person,wikidata}} (only keys this Person effectively holds; a key with no holder
// or an ambiguous one is absent, never guessed), the original-alphabet name, the PERSISTED fact of the stored display (`effective`) and the Person revision. null = the Person is gone or was merged away.
export async function readPersonForEnrichment(env, id) {
  const requested = idOf(id);
  await gate(env);
  const db = database(env);
  const located = await locate(db, env, requested);
  if (!located.found || located.redirected) return null;
  const [facts, original, assertions, revision] = await Promise.all([
    nameFacts(db, located.id),
    readOriginal(db, located.id),
    many(db, 'SELECT e.record_id,e.scheme,e.value,e.trusted,e.conflicting,e.source,e.obtained,e.observed_at FROM person_record r JOIN person_record_external_id e ON e.record_id=r.record_id WHERE r.person_id=? AND e.scheme IN (\'tmdb_person\',\'wikidata\') ORDER BY r.record_id,e.scheme,e.value LIMIT ?', [located.id, PERSON_KEY_CAP]),
    one(db, "SELECT revision FROM canonical_revision WHERE kind='person' AND id=?", [located.id]),
  ]);
  // `null` is a PROVEN absence: no record or assertion of this Person names any key of the scheme. A key that exists but is not effectively held (another Person or two hold it) stays missing, which is unknown, never absent.
  const keys = {};
  const projection = await externalIdProjection(db, located.id, located.recordIds, assertions);
  for (const scheme of ['tmdb_person', 'wikidata']) {
    const own = projection.filter(item => item.scheme === scheme);
    const held = own.find(item => item.effective);
    if (held) keys[scheme] = held.value; else if (!own.length) keys[scheme] = null;
  }
  return {keys, original, effective: topNameFact(facts), revision: Number(revision?.revision ?? 0)};
}

async function checkCursor(token, {kind, requested, role, located}) {
  const cursor = decodeCursor(token);
  if (!cursor || cursor.kind !== kind || cursor.personId !== requested || cursor.role !== role) throw failed('person_cursor_invalid');
  if (cursor.member !== await membershipDigest(located.id, located.recordIds)) throw failed('person_cursor_stale');
  return cursor;
}

// The rest of the stored aliases of one Person (the list `readCanonicalPerson` cut), one keyset page at a time, raw rows in the primary-key order of the member records.
export async function readPersonAliases(env, input = {}) {
  const requested = idOf(input.personId);
  const limit = pageLimit(input.limit);
  if (limit === null) throw failed('person_read_invalid');
  const {authority} = await gate(env);
  const db = database(env);
  const located = await locate(db, env, requested);
  const hasCursor = input.cursor !== undefined && input.cursor !== null;
  // A cursor is checked BEFORE the Person is declared absent: a continuation of a Person whose records are gone is stale, never an empty complete list.
  if (!located.found) {
    if (hasCursor) { const cursor = decodeCursor(input.cursor); if (!cursor || cursor.kind !== 'alias' || cursor.personId !== requested || cursor.role !== null) throw failed('person_cursor_invalid'); throw failed('person_cursor_stale'); }
    return {found: false, requestedId: requested, id: located.id, redirected: located.redirected, authority, aliases: [], complete: true, nextCursor: null};
  }
  let after = null;
  if (hasCursor) {
    const cursor = await checkCursor(input.cursor, {kind: 'alias', requested, role: null, located});
    after = aliasAfter(cursor.after);
    if (!after) throw failed('person_cursor_invalid');
  }
  const page = await aliasPage(db, located.id, after, limit);
  const member = await membershipDigest(located.id, located.recordIds);
  return {found: true, requestedId: requested, id: located.id, redirected: located.redirected, authority, aliases: page.rows, complete: !page.more, nextCursor: page.more ? encodeCursor({kind: 'alias', personId: requested, role: null, after: JSON.stringify(page.last), member}) : null};
}

// The next distinct film ids of a Person and role after a film id, ONE index seek per Film (a recursive MIN), so duplicate credits of one Film never add work. Exported for the work test.
export const FILM_IDS_SQL = 'WITH RECURSIVE f(id) AS (SELECT (SELECT MIN(film_id) FROM film_person_credit_record WHERE person_id=? AND role=? AND film_id>?) UNION ALL SELECT (SELECT MIN(film_id) FROM film_person_credit_record WHERE person_id=? AND role=? AND film_id>f.id) FROM f WHERE f.id IS NOT NULL LIMIT ?) SELECT id FROM f WHERE id IS NOT NULL';
// Every role of the Person in each page Film, one existence seek per Film and role.
// The roles of one page of Films: the page ids travel as ONE bound JSON array (`json_each`), so the statement has a fixed shape and three parameters whatever the page size. A `SELECT ? AS film_id UNION ALL ...`
// of one term per Film is a compound SELECT, which D1 refuses beyond a handful of terms (AIR-763: the live failure of a 20-Film page; sqlite has no such limit, so the replica never showed it).
const ROLES_SQL = "SELECT p.value AS film_id,EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id=? AND role='director' AND film_id=p.value) AS director,EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id=? AND role='actor' AND film_id=p.value) AS actor FROM json_each(?) p";

// One page of the complete reverse filmography: distinct canonical Films, each with EVERY role of the Person, in film-id order after the cursor.
// input: {personId, role?: 'director'|'actor', limit?: 1..PAGE_MAX_LIMIT, cursor?}. The role filter decides which Films are INCLUDED; every role of an included Film is still returned.
// `complete: true` only on the last page. A total is never computed (it would scan the filmography on a GET). A retired Film id among the credits fails closed (`person_filmography_noncanonical`).
export async function readPersonFilmography(env, input = {}) {
  const requested = idOf(input.personId);
  const role = input.role ?? null;
  if (role !== null && !ROLES.includes(role)) throw failed('person_read_invalid');
  const limit = pageLimit(input.limit);
  if (limit === null) throw failed('person_read_invalid');
  const {authority} = await gate(env);
  const db = database(env);
  const located = await locate(db, env, requested);
  let after = '';
  if (input.cursor !== undefined && input.cursor !== null) {
    if (!located.found) throw failed('person_cursor_stale');
    after = (await checkCursor(input.cursor, {kind: 'film', requested, role, located})).after;
  }
  if (!located.found) return {found: false, requestedId: requested, id: located.id, redirected: located.redirected, authority, films: [], complete: true, nextCursor: null};
  const lists = {};
  await Promise.all((role ? [role] : [...ROLES]).map(async name => {
    lists[name] = (await many(db, FILM_IDS_SQL, [located.id, name, after, located.id, name, limit + 1])).map(row => row.id);
  }));
  const {page, hasMore} = mergeFilmIds(lists, limit);
  let films = [];
  if (page.length) {
    const [roleRows, redirects] = await Promise.all([
      many(db, ROLES_SQL, [located.id, located.id, JSON.stringify(page)]),
      many(db, 'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (' + page.map(() => '?').join(',') + ')', page),
    ]);
    if (redirects.length) { const error = failed('person_filmography_noncanonical'); error.filmId = redirects[0].from_id; error.redirectedTo = redirects[0].to_film_id; throw error; }
    const byFilm = new Map(roleRows.map(row => [row.film_id, ROLES.filter(name => Number(row[name]) === 1)]));
    films = page.map(filmId => ({filmId, roles: byFilm.get(filmId) || []}));
  }
  const last = films.length ? films[films.length - 1].filmId : null;
  const member = await membershipDigest(located.id, located.recordIds);
  return {found: true, requestedId: requested, id: located.id, redirected: located.redirected, authority, role, limit, films, complete: !hasMore, nextCursor: hasMore && last ? encodeCursor({kind: 'film', personId: requested, role, after: last, member}) : null};
}
export {PAGE_MAX_LIMIT as FILMOGRAPHY_MAX_LIMIT};
