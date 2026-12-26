// AIR-997. A presentation read of the public Person page, kept out of src/canonical-person-reader.js on purpose: the year lives in `film_metadata`, which is not part of the Film projection the canonical
// Person proof pins (FILM_PROJECTION). Identity, cursor codec and membership digest are the canonical reader's own.
// The caller holds the Person gate around the call (src/person-page-route.js: opening and closing read); no gate is read here a second time.
import {database,failed,readBatch} from './film-person-authority.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {locatePerson} from './canonical-person-reader.js';
import {decodeCursor,encodeCursor,membershipDigest,pageLimit,ROLES} from './domain/canonical-person-read-model.js';

// ADR 0271 decision 3: the filmography of the public Person page in YEAR order (new to old, or old to new; an unknown year is last in both; ties by film id) with filters applied BEFORE the limit over the WHOLE filmography.
// `filters` are {sql, params} predicates over the film id expression PERSON_FILM_ID_SQL (src/person-film-facts.js); `scope` is an opaque string naming the request (order and filters) the cursor is bound to.
// One pass over this Person's credits (the covering index `(person_id, role, film_id)`), never over the catalog. The cursor is the existing one: bound to the Person that holds the id now, the role and the
// membership digest, with `after` = [scope, year, film id]. The membership is read again in the batch of the page, so a page never mixes two memberships. A retired Film is refused as above; with a filter the
// WHOLE filmography is probed, because the facts of a retired Film are stored on its survivor and the filter would silently drop it.
export const PERSON_FILM_ID_SQL = 'f.id';
const YEAR_FILMS_SQL = "SELECT f.id AS film_id,f.director,f.actor,m.year AS year,(SELECT r.to_film_id FROM film_redirect r WHERE r.from_id=f.id) AS retired_to FROM (SELECT film_id AS id,MAX(role='director') AS director,MAX(role='actor') AS actor FROM film_person_credit_record WHERE person_id=? GROUP BY film_id) f LEFT JOIN film_metadata m ON m.film_id=f.id";
const RETIRED_CREDIT_SQL = 'SELECT c.film_id,r.to_film_id FROM film_person_credit_record c JOIN film_redirect r ON r.from_id=c.film_id WHERE c.person_id=? LIMIT 1';
export function personFilmsByYearSql({role = null, order = 'new', filters = [], after = null, limit}) {
  // ADR 0311: a removed Film is in no filmography; the Person stays listed even with nothing left.
  const where = [notRemoved(PERSON_FILM_ID_SQL)], params = [];
  if (role) where.push('f.' + role + '=1');
  for (const filter of filters) { where.push(filter.sql); params.push(...(filter.params || [])); }
  if (after && after.year === null) { where.push('m.year IS NULL AND f.id>?'); params.push(after.filmId); }
  else if (after) { where.push('(m.year' + (order === 'old' ? '>' : '<') + '? OR (m.year=? AND f.id>?) OR m.year IS NULL)'); params.push(after.year, after.year, after.filmId); }
  return {sql: YEAR_FILMS_SQL + ' WHERE ' + where.join(' AND ') + ' ORDER BY m.year IS NULL,m.year' + (order === 'old' ? '' : ' DESC') + ',f.id LIMIT ?', params: [...params, limit + 1]};
}
const yearAfter = (text, scope) => {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  return Array.isArray(value) && value.length === 3 && value[0] === scope && (value[1] === null || Number.isSafeInteger(value[1])) && typeof value[2] === 'string' && value[2] ? {year: value[1], filmId: value[2]} : null;
};
// The Person a cursor names now. A forged value that is no Person id is a bad cursor, not a failed read.
async function cursorPerson(db, env, id) {
  try { return (await locatePerson(db, env, id)).id; }
  catch (error) { if (error?.code === 'person_read_invalid') throw failed('person_cursor_invalid'); throw error; }
}
// A sorted or computed-filter cursor keeps [scope, ...tuple]: the sort tuple of the last film of the page, whose last item is its film id.
const arrangedAfter = (text, scope) => {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  return Array.isArray(value) && value.length === 4 && value[0] === scope && (value[1] === null || typeof value[1] === 'string' || Number.isFinite(value[1])) && (value[2] === null || Number.isSafeInteger(value[2])) && typeof value[3] === 'string' && value[3] ? value.slice(1) : null;
};
const filmOfRow = row => ({filmId: row.film_id, roles: ROLES.filter(name => Number(row[name]) === 1), year: row.year === null || row.year === undefined ? null : Number(row.year)});
// `arrange` (optional) takes over order and pagination for an order or a filter that SQL over this Person cannot answer (title, my rating, genre, forecast): it gets the WHOLE filmography that passes
// `role` and `filters` and returns {films:[{filmId,roles,year,sort:[primary,year,filmId]}], compare(tupleA,tupleB)} with the films it keeps, in order. Above PERSON_STATS_MAX_FILMS the answer is `tooLarge`, never cut.
// -> {found, moved, id, redirected, films, nextCursor}. `moved`: the membership changed between the lookup and the page; no film is returned.
export async function readPersonFilmsByYear(env, input = {}) {
  const requested = input.personId;
  const limit = pageLimit(input.limit);
  const role = input.role ?? null, order = input.order ?? 'new', scope = input.scope ?? '', filters = input.filters ?? [];
  const arrange = input.arrange ?? null;
  if (limit === null || (role !== null && !ROLES.includes(role)) || !(arrange || ['new', 'old'].includes(order))) throw failed('person_read_invalid');
  const db = database(env);
  const located = await locatePerson(db, env, requested);
  let after = null;
  if (input.cursor !== undefined && input.cursor !== null) {
    const cursor = decodeCursor(input.cursor);
    after = cursor && cursor.kind === 'film' && cursor.role === role ? (arrange ? arrangedAfter : yearAfter)(cursor.after, scope) : null;
    if (!after) throw failed('person_cursor_invalid');
    // A cursor of a Person that now resolves to this one (a merge) is stale; one of any other Person is not a cursor of this list.
    if (cursor.personId !== located.id && (await cursorPerson(db, env, cursor.personId)) !== located.id) throw failed('person_cursor_invalid');
    if (!located.found || cursor.personId !== located.id || cursor.member !== await membershipDigest(located.id, located.recordIds)) throw failed('person_cursor_stale');
  }
  if (!located.found) return {found: false, moved: false, id: located.id, redirected: located.redirected, films: [], nextCursor: null};
  const query = arrange ? personFilmsByYearSql({role, filters, limit: PERSON_STATS_MAX_FILMS}) : personFilmsByYearSql({role, order, filters, after, limit});
  const [rows, members, retired] = await removalAware(sql => readBatch(db, [
    [sql(query.sql), [located.id, ...query.params], 'many'],
    ['SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id', [located.id], 'many'],
    ...(filters.length || arrange ? [[RETIRED_CREDIT_SQL, [located.id], 'one']] : []),
  ]));
  const member = await membershipDigest(located.id, located.recordIds);
  if (member !== await membershipDigest(located.id, members.map(row => row.record_id))) return {found: true, moved: true, id: located.id, redirected: located.redirected, films: [], nextCursor: null};
  if (arrange && rows.length > PERSON_STATS_MAX_FILMS) return {found: true, moved: false, tooLarge: true, id: located.id, redirected: located.redirected, films: [], nextCursor: null};
  const page = arrange ? [] : rows.slice(0, limit);
  const gone = retired ?? page.filter(row => row.retired_to).map(row => ({film_id: row.film_id, to_film_id: row.retired_to}))[0];
  if (gone) { const error = failed('person_filmography_noncanonical'); error.filmId = gone.film_id; error.redirectedTo = gone.to_film_id; throw error; }
  let films, more, tail;
  if (arrange) {
    const arranged = await arrange(rows.map(filmOfRow));
    const rest = after ? arranged.films.filter(film => arranged.compare(film.sort, after) > 0) : arranged.films;
    more = rest.length > limit;
    const kept = rest.slice(0, limit);
    films = kept.map(({filmId, roles, year}) => ({filmId, roles, year}));
    tail = () => [scope, ...kept[kept.length - 1].sort];
  } else {
    films = page.map(filmOfRow);
    more = rows.length > limit;
    tail = () => [scope, films[films.length - 1].year, films[films.length - 1].filmId];
  }
  return {found: true, moved: false, id: located.id, redirected: located.redirected, films, nextCursor: more ? encodeCursor({kind: 'film', personId: located.id, role, after: JSON.stringify(tail()), member}) : null};
}
// AIR-1020. The WHOLE filtered filmography for the Person statistics: the same statement as a page, so a number and the list it describes never disagree. Above the cap the read is refused, never cut.
export const PERSON_STATS_MAX_FILMS = 2000;
// -> {found, moved, id, films:[{filmId,year}]} in the default page order (new to old, unknown year last).
export async function readAllPersonFilms(env, {personId, filters = [], max = PERSON_STATS_MAX_FILMS}) {
  const db = database(env);
  const located = await locatePerson(db, env, personId);
  if (!located.found) return {found: false, moved: false, id: located.id, films: []};
  const query = personFilmsByYearSql({filters, limit: max});
  const [rows, members, retired] = await removalAware(sql => readBatch(db, [
    [sql(query.sql), [located.id, ...query.params], 'many'],
    ['SELECT record_id FROM person_record WHERE person_id=? ORDER BY record_id', [located.id], 'many'],
    [RETIRED_CREDIT_SQL, [located.id], 'one'],
  ]));
  if (await membershipDigest(located.id, located.recordIds) !== await membershipDigest(located.id, members.map(row => row.record_id))) return {found: true, moved: true, id: located.id, films: []};
  if (retired) { const error = failed('person_filmography_noncanonical'); error.filmId = retired.film_id; error.redirectedTo = retired.to_film_id; throw error; }
  if (rows.length > max) return {found: true, moved: false, tooLarge: true, id: located.id, films: []};
  return {found: true, moved: false, id: located.id, films: rows.map(row => ({filmId: row.film_id, year: row.year === null || row.year === undefined ? null : Number(row.year)}))};
}
