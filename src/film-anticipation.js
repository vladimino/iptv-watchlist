// ADR 0285 (AIR-1047, AIR-1049): the owner's «Особо жду» preference. One table, `film_anticipation` (migration 0095), holds intent only and is no authority for any viewing fact.
// Consumption is derived at read time and nothing deletes a consumed row but the next "on", "off" and the manual watched mark. While the table is absent every caller behaves as before.
import {database,many,one} from './film-person-authority.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {madridDayKey} from './domain/orchestration-policy.js';

export const ANTICIPATION_CONTRACT='anticipated/1';

// Decision 2: THE one "active subscription" predicate. The HTTP read, the write, the merge rule and AIR-1012 use this statement; no consumer restates it. The existing index `personal_viewing_film_date` serves the subquery;
// `julianday` because `first_observed_at` is stored with or without milliseconds; a viewing without a watched date never matches.
export const ACTIVE_ANTICIPATION_SQL='SELECT a.film_id, a.subscribed_at, a.subscribed_on FROM film_anticipation a '
 +'WHERE NOT EXISTS (SELECT 1 FROM personal_viewing v WHERE v.film_id = a.film_id AND v.watched_date > a.subscribed_on AND julianday(v.first_observed_at) > julianday(a.subscribed_at))';
const ACTIVE_FOR_FILM='SELECT 1 FROM ('+ACTIVE_ANTICIPATION_SQL+') x WHERE x.film_id=';

const TABLE_SQL="SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='film_anticipation'";
// Owner rows are few; a list beyond this bound is refused, never truncated.
export const ANTICIPATION_ROW_LIMIT=5000;
const STAGE_B_SQL="SELECT state,generation,flip_generation AS flip FROM personal_stage WHERE stage='B'";
const ALIAS_PREFIX={letterboxd:'',tmdb:'tmdb_',tmdb_tv:'tmdb_tv:'};
// ADR 0311: a removed Film is not listed (a subscription cannot exist at removal; a later merge or import must not surface it).
const LIST_SQL='SELECT s.film_id, s.subscribed_at, s.subscribed_on, e.scheme, e.value FROM ('+ACTIVE_ANTICIPATION_SQL+') s '
 +"LEFT JOIN film_external_id e ON e.film_id = s.film_id AND e.trusted = 1 AND e.conflicting = 0 AND e.scheme IN ('letterboxd','tmdb','tmdb_tv') "
 +'WHERE '+notRemoved('s.film_id')+' '
 +'ORDER BY s.subscribed_at, s.film_id, e.scheme, e.value LIMIT ?';
// Decision 3: one statement. It inserts a row, or replaces it only when it is not active; an active row keeps its epoch.
const SUBSCRIBE_SQL='INSERT INTO film_anticipation (film_id, subscribed_at, subscribed_on) VALUES (?,?,?) '
 +'ON CONFLICT(film_id) DO UPDATE SET subscribed_at = excluded.subscribed_at, subscribed_on = excluded.subscribed_on '
 +'WHERE NOT EXISTS ('+ACTIVE_FOR_FILM+'film_anticipation.film_id)';
const DELETE_SQL='DELETE FROM film_anticipation WHERE film_id=?';
// Decision 5: `from` moves onto `to` when `to` has no row. With both rows it replaces the survivor's row only when it is the active one, or when both are active and it is the later epoch.
const MERGE_SQL='INSERT INTO film_anticipation (film_id, subscribed_at, subscribed_on) SELECT ?, f.subscribed_at, f.subscribed_on FROM film_anticipation f WHERE f.film_id = ? '
 +'ON CONFLICT(film_id) DO UPDATE SET subscribed_at = excluded.subscribed_at, subscribed_on = excluded.subscribed_on '
 +'WHERE EXISTS ('+ACTIVE_FOR_FILM+'?) AND (NOT EXISTS ('+ACTIVE_FOR_FILM+'film_anticipation.film_id) OR julianday(excluded.subscribed_at) > julianday(film_anticipation.subscribed_at))';

export async function anticipationPresent(env){
 const db=database(env);
 return !!db&&!!(await one(db,TABLE_SQL));
}

// The statements `mergeFilms` puts in its batch before the retired Film is deleted. None while the table is absent.
export async function anticipationMergeStatements(db,from,to){
 if(!(await one(db,TABLE_SQL)))return [];
 return [[MERGE_SQL,[to,from,from]],[DELETE_SQL,[from]]];
}

// Decision 4: the companion statements of the manual watched mark for the Film the fact writer resolved.
export const anticipationClearStatements=filmId=>[[DELETE_SQL,[filmId]]];

// The same delete for a caller whose "off" state was read earlier: only an inert row goes, so a bell turned on meanwhile is not removed without its Event.
export async function clearInertAnticipation(env,filmId){
 await database(env).prepare(DELETE_SQL+' AND NOT EXISTS ('+ACTIVE_FOR_FILM+'film_anticipation.film_id)').bind(filmId).run();
}

export async function clearAnticipation(env,filmId){
 await database(env).prepare(DELETE_SQL).bind(filmId).run();
}

// The state read back after a write: `subscribedAt` is null when off.
export async function readAnticipation(env,filmId){
 const row=await database(env).prepare('SELECT * FROM ('+ACTIVE_ANTICIPATION_SQL+') x WHERE x.film_id=?').bind(filmId).first();
 return {filmId,anticipated:!!row,subscribedAt:row?.subscribed_at??null};
}

// Decision 3 as ONE statement of one change, for the writer that publishes the change's Event in the same batch (src/anticipation-events.js). `changes()` is 1 exactly when the active state changed:
// "on" inserts or replaces a row that is not active, "off" deletes only an active row. A consumed row is inert, so deleting it changes nothing the owner sees (`clearAnticipation`).
export function anticipationChangeStatement(env,filmId,anticipated,ms){
 const db=database(env);
 return anticipated
  ?db.prepare(SUBSCRIBE_SQL).bind(filmId,new Date(ms).toISOString(),madridDayKey(ms))
  :db.prepare(DELETE_SQL+' AND EXISTS ('+ACTIVE_FOR_FILM+'film_anticipation.film_id)').bind(filmId);
}

function unavailable(){const error=new Error('anticipated_unavailable');error.code='anticipated_unavailable';return error;}

// Active subscriptions only, with the Film's trusted ids in the typed card grammar. Reads only. A Diary domain that is flipped but not open cannot answer the predicate, so it refuses.
export async function listAnticipated(env){
 const db=database(env);
 const [stage,rows]=await removalAware(sql=>db.batch([db.prepare(STAGE_B_SQL).bind(),db.prepare(sql(LIST_SQL)).bind(ANTICIPATION_ROW_LIMIT+1)]));
 const marker=stage.results?.[0];
 if(marker&&marker.flip!=null&&!(marker.state==='open'&&Number(marker.generation)===Number(marker.flip)))throw unavailable();
 const list=rows.results;
 if(!Array.isArray(list)||list.length>ANTICIPATION_ROW_LIMIT)throw unavailable();
 const items=new Map();
 for(const row of list){
  let item=items.get(row.film_id);
  if(!item)items.set(row.film_id,item={filmId:row.film_id,ids:[],subscribedAt:row.subscribed_at,subscribedOn:row.subscribed_on});
  if(row.value!=null)item.ids.push(ALIAS_PREFIX[row.scheme]+row.value);
 }
 return [...items.values()];
}
