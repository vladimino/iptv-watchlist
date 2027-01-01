// AIR-1267 (ADR 0321 decision 5). Release facts of a Film (`film_release`) and the `release` part of the Catalog Enrichment state that keeps them current. Catalog Enrichment is the only writer of the table.
// The part is never `due`: its row is always `complete` and `recheck_at` alone says when TMDB is asked again, so it is in no queue index, no due count and, after a code rollback, in no older Worker's work.
// `recheck_at` NULL: the release is confirmed, or there is nothing to ask. Before schema 120 every entry point does nothing and every read answers `unknown`.
import {database,many,one} from './film-person-authority.js';
import {Plan} from './catalog-enrichment-plan.js';
import {readSchemaFact} from './schema-fact.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {fetchTmdbRelease} from './catalog-enrichment-sources.js';
import {HELD_RELEASE_SQL,PRE_RELEASE_STATUSES,RELEASED_STATUSES} from './film-release-sql.js';

const HOUR=3600000,DAY=24*HOUR;
export const RELEASE_BATCH=10;
export const UPCOMING_RECHECK_MS=7*DAY,UNDATED_RECHECK_MS=30*DAY,STALE_RECHECK_MS=180*DAY,STALE_AFTER_MS=180*DAY;
// A canceled series is not released by its status alone, but with a date that has passed there is nothing left to wait for.
const SETTLED=Object.freeze({tmdb_movie:RELEASED_STATUSES.tmdb_movie,tmdb_tv:new Set(['Returning Series','Ended','Canceled'])});

export function madridToday(now){
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(now)).map(item=>[item.type,item.value]));
 return parts.year+'-'+parts.month+'-'+parts.day;
}
// The one reading of the facts (ADR 0321 decision 5): a date decides; without one the status does; otherwise unknown. -> 'released'|'unreleased'|'unknown'
export function releaseState(facts,today){
 if(facts?.date)return facts.date<=today?'released':'unreleased';
 if(RELEASED_STATUSES[facts?.source]?.has(facts.status))return 'released';
 return PRE_RELEASE_STATUSES.has(facts?.status)?'unreleased':'unknown';
}
const nextHour=ms=>new Date((Math.floor(ms/HOUR)+1)*HOUR).toISOString();
// -> the ISO time of the next question, or null once TMDB reports the work released with a date that has passed.
export function releaseRecheckAt(facts,{now,year=null}){
 const ms=Date.parse(now),today=madridToday(ms),date=facts.date;
 if(date&&date<=today&&SETTLED[facts.source]?.has(facts.status))return null;
 if(date&&date>today)return nextHour(Math.min(Date.parse(date)+DAY,ms+UPCOMING_RECHECK_MS));
 const stale=date?ms-Date.parse(date)>STALE_AFTER_MS:Number.isInteger(year)&&year<Number(today.slice(0,4))-1;
 return nextHour(ms+(stale?STALE_RECHECK_MS:date?UPCOMING_RECHECK_MS:UNDATED_RECHECK_MS));
}

export async function releaseReady(env){
 const db=database(env);
 if(!db)return false;
 return readSchemaFact(db,'film_release',async()=>!!await one(db,"SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='film_release'"));
}

// The read contract for consumers. -> Map filmId -> {state,date,status,source,observedAt}: every requested id has an entry; no stored row (or no schema), or facts of an id the Film no longer holds, is `unknown` with null facts. Writes nothing.
export async function readFilmReleaseStates(env,filmIds,{now=new Date().toISOString()}={}){
 const ids=[...new Set((filmIds||[]).filter(Boolean))],today=madridToday(Date.parse(now));
 const out=new Map(ids.map(id=>[id,{state:'unknown',date:null,status:null,source:null,observedAt:null}]));
 if(!ids.length||!await releaseReady(env))return out;
 for(const row of await many(database(env),"SELECT r.film_id,r.source,r.release_date,r.release_status,r.observed_at FROM film_release r WHERE r.film_id IN (SELECT value FROM json_each(?)) AND "+HELD_RELEASE_SQL,[JSON.stringify(ids)])){
  const facts={date:row.release_date??null,status:row.release_status??null,source:row.source};
  out.set(row.film_id,{state:releaseState(facts,today),...facts,observedAt:row.observed_at});
 }
 return out;
}

// ---- writing ----
const CLOSED='none';
const keyOf=anchor=>anchor?(anchor.scheme==='tmdb_tv'?'tv:':'movie:')+anchor.value:null;
const ROW="film_id=? AND part='release' AND source='tmdb' AND slot=0";
const fence=({leaseId,generation,now})=>{const lease=Plan.leaseGuard(leaseId,now),control=Plan.controlGuard(generation);return {sql:lease.sql+' AND '+control.sql,params:[...lease.params,...control.params]};};
// The TV id of a Film admitted as TMDB TV: its only trusted TMDB claim of either kind, not conflicting and held by no other Film (the rule of the name link, ADR 0283).
const TV_ANCHOR="SELECT t.value FROM film_external_id t WHERE t.film_id=? AND t.scheme='tmdb_tv' AND t.trusted=1 AND t.conflicting=0 AND (SELECT COUNT(*) FROM film_external_id c WHERE c.film_id=? AND c.scheme IN ('tmdb','tmdb_tv') AND c.trusted=1)=1 AND NOT EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme='tmdb_tv' AND o.value=t.value AND o.trusted=1 AND o.film_id<>t.film_id)";
// The Film's release anchor: its trusted TMDB movie, else its TMDB TV id (ADR 0262). -> {scheme,value}|null
export async function releaseAnchor(env,filmId,anchors){
 if(anchors.tmdb&&!anchors.tv)return {scheme:'tmdb',value:String(anchors.tmdb.value)};
 const tv=await one(database(env),TV_ANCHOR,[filmId,filmId]);
 return tv?{scheme:'tmdb_tv',value:String(tv.value)}:null;
}
// The planner's part of the lifecycle: a Film with an anchor has the row; a row of another anchor is asked again. The first question waits for the next hour, so the producer's own TMDB answer comes first.
export async function ensureReleaseRow(env,{filmId,anchor,row,leaseId,generation,now}){
 const key=keyOf(anchor);
 // `none` marks a row closed for want of an id, so a returning id reopens it; a catch-up seeded row (anchor NULL) is left to the lane
 if(row?row.status==='complete'&&(row.anchor===null||row.anchor===key||(!key&&row.anchor===CLOSED)):!anchor)return;
 // a lost id has nothing to wait for: the lane drops its facts at once
 const guard=fence({leaseId,generation,now}),at=key?nextHour(Date.parse(now)):now;
 await database(env).prepare(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,anchor,due_since,updated_at,recheck_at) SELECT ?,'release','tmdb',0,'complete',?,?,?,? WHERE ${guard.sql} ON CONFLICT(film_id,part,source,slot) DO UPDATE SET status='complete',reason=NULL,anchor=excluded.anchor,failures=0,retry_at=NULL,recheck_at=excluded.recheck_at,updated_at=excluded.updated_at`)
  .bind(filmId,key,now,now,at,...guard.params).run();
}
// The one writer of `film_release`: the facts of one TMDB answer and the part's next question in one batch, only while the Film still holds the id the answer came from.
export async function writeFilmRelease(env,{filmId,anchor,release,leaseId,generation,now}){
 const db=database(env),source=anchor.scheme==='tmdb_tv'?'tmdb_tv':'tmdb_movie';
 const year=(await one(db,'SELECT year FROM film_metadata WHERE film_id=?',[filmId]))?.year;
 const recheck=releaseRecheckAt({...release,source},{now,year:year==null?null:Number(year)});
 const lease=fence({leaseId,generation,now});
 const guard={sql:`${lease.sql} AND EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)`,params:[...lease.params,filmId,anchor.scheme,anchor.value,filmId]};
 await db.batch([
  db.prepare(`INSERT INTO film_release (film_id,source,source_id,release_date,release_status,observed_at) SELECT ?,?,?,?,?,? WHERE ${guard.sql} ON CONFLICT(film_id) DO UPDATE SET source=excluded.source,source_id=excluded.source_id,release_date=excluded.release_date,release_status=excluded.release_status,observed_at=excluded.observed_at`)
   .bind(filmId,source,anchor.value,release.date,release.status,now,...guard.params),
  db.prepare(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,anchor,due_since,updated_at,recheck_at) SELECT ?,'release','tmdb',0,'complete',?,?,?,? WHERE ${guard.sql} ON CONFLICT(film_id,part,source,slot) DO UPDATE SET status='complete',reason=NULL,anchor=excluded.anchor,failures=0,retry_at=NULL,recheck_at=excluded.recheck_at,updated_at=excluded.updated_at`)
   .bind(filmId,keyOf(anchor),now,now,recheck,...guard.params),
 ]);
}

// ---- the recheck lane: the drainer's lowest priority ----
const DUE="SELECT s.film_id AS film_id,s.failures AS failures FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_recheck WHERE s.recheck_at IS NOT NULL AND s.status IN ('complete','complete_with_gaps') AND s.held=0 AND s.recheck_at<=? AND s.part='release' ORDER BY s.recheck_at,s.film_id LIMIT ?";
export async function dueReleaseRows(env,{now,limit=RELEASE_BATCH}){
 if(!await releaseReady(env))return [];
 return many(database(env),DUE,[now,limit]);
}
const later=(env,ctx,filmId,at,failures)=>{const guard=fence(ctx);return database(env).prepare(`UPDATE catalog_enrichment_state SET failures=?,recheck_at=?,updated_at=? WHERE ${ROW} AND ${guard.sql}`).bind(failures,at,ctx.now,filmId,...guard.params).run();};
const after=(now,ms)=>new Date(Date.parse(now)+ms).toISOString();
// One due row. -> 'written' | 'deferred' | 'closed' | 'transport' | 'stalled' (`source` only: this Film's answer failed in transport; the caller pauses the lane). A transport outcome is an outage, not the Film's: every other due row waits an hour and this one two, so the lane never loops on a provider that does not answer.
// `source` (ADR 0335, flag `on`): the full detail in place of the release document, with `fetch`, `apply` (the comparison) and `notFound`. Without it the lane is the release recheck alone.
export async function recheckRelease(env,{row,leaseId,generation,now,fetchImpl,coordinator=null,fetchRelease=fetchTmdbRelease,source=null}){
 const filmId=row.film_id,ctx={leaseId,generation,now},failures=Number(row.failures);
 const db=database(env);
 const skip=await removalAware(sql=>one(db,sql(`SELECT CASE WHEN ${notRemoved('f.id')} AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state d WHERE d.film_id=f.id AND d.part='film' AND d.source='*' AND d.status='identity_disagreement') THEN 0 ELSE 1 END AS skip FROM film f WHERE f.id=?`),[filmId]));
 if(Number(skip?.skip)){await later(env,ctx,filmId,after(now,UPCOMING_RECHECK_MS),failures);return 'deferred';}
 const claims=await many(db,"SELECT e.scheme,e.value,e.trusted,e.conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id=? AND e.scheme='tmdb' AND e.trusted=1",[filmId]);
 const anchor=await releaseAnchor(env,filmId,Plan.computeAnchors(claims.map(item=>({scheme:item.scheme,value:item.value,trusted:item.trusted,conflicting:item.conflicting,otherOwner:!!item.other_owner,retired:!!item.retired}))));
 if(!anchor){
  // no id to ask: facts of an id the Film no longer holds are not its facts. The row stays on the lane (no TMDB call), because a returning TV id emits no signal that would plan the Film
  const guard=fence(ctx);
  await db.batch([db.prepare(`DELETE FROM film_release WHERE film_id=? AND ${guard.sql}`).bind(filmId,...guard.params),db.prepare(`UPDATE catalog_enrichment_state SET anchor=?,recheck_at=?,updated_at=? WHERE ${ROW} AND ${guard.sql}`).bind(CLOSED,after(now,UPCOMING_RECHECK_MS),now,filmId,...guard.params)]);
  return 'closed';
 }
 const token=(anchor.scheme==='tmdb_tv'?'tv:':'')+anchor.value;
 const answer=source?await source.fetch(env,{id:token,coordinator,fetchImpl}):await fetchRelease(env,{id:anchor.value,tv:anchor.scheme==='tmdb_tv',coordinator,fetchImpl});
 if(answer.status==='transport'){
  // with the full detail only a cooldown or a limit is everyone's; a slow or failing answer for one Film defers that Film alone
  if(source&&answer.reason!=='upstream_cooldown'&&answer.reason!=='rate_limited'){await later(env,ctx,filmId,after(now,2*HOUR),failures);return 'stalled';}
  const guard=fence(ctx);
  await db.prepare(`UPDATE catalog_enrichment_state SET recheck_at=?,updated_at=? WHERE recheck_at IS NOT NULL AND recheck_at<=? AND status IN ('complete','complete_with_gaps') AND held=0 AND part='release' AND ${guard.sql}`).bind(after(now,HOUR),now,now,...guard.params).run();
  await later(env,ctx,filmId,after(now,2*HOUR),failures);
  return 'transport';
 }
 if(answer.status!=='ok'){
  await later(env,ctx,filmId,after(now,DAY*2**Math.min(failures,6)),failures+1);
  if(source&&answer.reason==='not_found')await source.notFound({filmId,token});
  return 'deferred';
 }
 await writeFilmRelease(env,{filmId,anchor,release:answer.release,leaseId,generation,now});
 if(source)await source.apply({filmId,token,answer});
 return 'written';
}
// A row whose step threw waits a day, so one broken record never holds the head of the lane.
export const deferRelease=(env,{row,leaseId,generation,now})=>later(env,{leaseId,generation,now},row.film_id,after(now,DAY),Number(row.failures)+1);
