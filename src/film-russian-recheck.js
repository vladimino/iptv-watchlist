// AIR-1292. A Film without a Russian title or a Russian synopsis is asked again every few weeks, so data that appears later at TMDB or Wikidata arrives by itself.
// No new part, table, queue or cron: the settled `localization` and `core` rows of Catalog Enrichment carry `recheck_at` (schema 120), and when it passes the drainer, with nothing else runnable, reopens a small batch
// as ordinary due work. The one writer of the values stays the producer, so owner locks, provenance and the Russian-first rules apply unchanged: a value that is already Russian is never a reason to ask.
import {database,many} from './film-person-authority.js';
import {Plan} from './catalog-enrichment-plan.js';
import {MISSING,hour,nextShift,rankOf,scheduleRussianStatement,yearOf} from './catalog-enrichment-store.js';
import {releaseReady} from './film-release.js';

export const RUSSIAN_BATCH=5;
const fence=({leaseId,generation,now})=>{const lease=Plan.leaseGuard(leaseId,now),control=Plan.controlGuard(generation);return {sql:lease.sql+' AND '+control.sql,params:[...lease.params,...control.params]};};

export async function scheduleRussianRecheck(env,{filmId,leaseId,generation,now}){
 if(!await releaseReady(env))return;
 const [sql,params]=scheduleRussianStatement({filmIds:[filmId],now,guard:fence({leaseId,generation,now})});
 await database(env).prepare(sql).bind(...params).run();
}

// The head of the due rows in the recheck index, Watchlist and programme first. One bounded indexed read. -> [{film_id}]
const DUE_HEAD=50;
const DUE=`SELECT d.film_id AS film_id FROM (SELECT s.film_id AS film_id,s.recheck_at AS at FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_recheck WHERE s.recheck_at IS NOT NULL AND s.status IN ('complete','complete_with_gaps') AND s.held=0 AND s.recheck_at<=? AND s.part IN ('core','localization') ORDER BY s.recheck_at,s.film_id LIMIT ${DUE_HEAD}) d GROUP BY d.film_id ORDER BY ${rankOf('d.film_id')},MIN(d.at),d.film_id LIMIT ?`;
export async function dueRussianFilms(env,{now,limit=RUSSIAN_BATCH}){
 if(!await releaseReady(env))return [];
 return many(database(env),DUE,[now,limit]);
}
// One due Film: what still misses Russian data becomes ordinary due work (history cohort, the newest `due_since`), keeping its next question in `recheck_at` for when it settles again; a due row with nothing missing
// leaves the schedule. -> the number of parts reopened (null when the binding reports no change count)
export async function reopenRussian(env,{filmId,leaseId,generation,now}){
 const db=database(env),guard=fence({leaseId,generation,now});
 const out=await db.batch([
  db.prepare(`UPDATE catalog_enrichment_state AS s SET status='due',reason=NULL,cohort='history',refresh_epoch=refresh_epoch+1,failures=0,retry_at=NULL,due_since=?,updated_at=?,recheck_at=${hour(nextShift)} WHERE s.film_id=? AND s.recheck_at<=? AND ${MISSING} AND ${guard.sql}`).bind(now,now,now,yearOf(now),filmId,now,...guard.params),
  db.prepare(`UPDATE catalog_enrichment_state SET recheck_at=NULL WHERE film_id=? AND part IN ('core','localization') AND status IN ('complete','complete_with_gaps') AND recheck_at<=? AND ${guard.sql}`).bind(filmId,now,...guard.params),
 ]);
 return out[0]?.meta?.changes??null;
}
