// AIR-1322 (ADR 0335). Films are refreshed from TMDB: the `release` lane becomes the Film source recheck, the changes feed marks changed Films and a computed safety pass marks the long-unread ones.
// Nothing new is stored: marks are `recheck_at`, versions `source_version`, the refresh mark and the two small digests are keys of a part row's `film_json`, and the cursors and the day counter are rows of `projection_run`.
// `FILM_SOURCE_REFRESH` absent or `off`: nothing here reads the feed, marks or reopens. `observe` writes only its own cursor row and counts. `on` needs provenance mode `enforce`, else it behaves as `observe`.
// No signal is written and the comparison never runs inside a producer step.
import {database,many,one} from './film-person-authority.js';
import {Plan} from './catalog-enrichment-plan.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {PRE_RELEASE_STATUSES} from './film-release-sql.js';
import {madridToday,releaseReady} from './film-release.js';
import {fetchTmdb,fetchTmdbChanges} from './catalog-enrichment-sources.js';
import {readControl as readProvenanceControl} from './film-metadata-provenance.js';

const HOUR=3600000,DAY=24*HOUR;
export const FEED_PROJECTION='film_source_refresh';
export const OBSERVE_PROJECTION='film_source_refresh_observe';
export const DAY_PROJECTION='film_source_refresh_day';
export const PAUSE_PROJECTION='film_source_refresh_pause';
// Engineering defaults (ADR 0335); the daily cap is provisional.
// one declaration each: the Worker bundle scope exports only the first name of a statement
export const FEED_PAGES_PER_RUN=5;
export const REOPEN_CAP=1000,FEED_PAGE_TRIES=3,FEED_RETRY_MS=15*60000,FEED_MAX_AGE_DAYS=90;
export const PASS_BATCH=500,MOVIE_STALE_DAYS=90,TV_STALE_DAYS=7;
export const OBSERVE_SAMPLE_PER_PAGE=2,OBSERVE_SAMPLE_PER_DAY=50;
// the pauses after a failure, by the number of failures in a row
export const PAUSE_MINUTES=[5,15,60];
const FEED_STALL_MAX_MS=6*HOUR;

export const refreshFlag=env=>env?.FILM_SOURCE_REFRESH==='on'||env?.FILM_SOURCE_REFRESH==='observe'?env.FILM_SOURCE_REFRESH:'off';
// The effective mode. An unreadable or non-enforce provenance control turns `on` into `observe`: existing values are replaced only in `enforce`.
export async function refreshMode(env){
 const flag=refreshFlag(env);
 if(flag==='off'||!await releaseReady(env))return 'off';
 if(flag!=='on')return flag;
 try{return (await readProvenanceControl(database(env)))?.mode==='enforce'?'on':'observe';}
 catch{return 'observe';}
}

const dayOf=now=>now.slice(0,10);
const addDays=(day,days)=>new Date(Date.parse(day+'T00:00:00.000Z')+days*DAY).toISOString().slice(0,10);
const startOf=day=>day+'T00:00:00.000Z';
const parse=text=>{try{const value=JSON.parse(text);return value&&typeof value==='object'?value:null;}catch{return null;}};
const fence=({leaseId,generation,now})=>{const lease=Plan.leaseGuard(leaseId,now),control=Plan.controlGuard(generation);return {sql:lease.sql+' AND '+control.sql,params:[...lease.params,...control.params]};};
const batch=(db,statements)=>removalAware(text=>db.batch(statements.map(([sql,params])=>db.prepare(text(sql)).bind(...params))));
const readRow=async(db,projection)=>{const row=await one(db,'SELECT summary_json FROM projection_run WHERE projection=?',[projection]);return row?{text:row.summary_json,value:parse(row.summary_json)}:null;};
const cursorName=mode=>mode==='on'?FEED_PROJECTION:OBSERVE_PROJECTION;

// ---- pauses ----
// The lane, the feed and the pass each wait after a failure that would otherwise be retried at once. `{until,streak}` per key, one row.
export async function refreshPauses(env){return (await readRow(database(env),PAUSE_PROJECTION))?.value||{};}
export const paused=(pauses,key,now)=>pauses?.[key]?.until>now;
export async function pauseRefresh(env,key,{leaseId,generation,now}){
 const guard=fence({leaseId,generation,now}),streak=Number((await refreshPauses(env))[key]?.streak||0)+1;
 const until=new Date(Date.parse(now)+PAUSE_MINUTES[Math.min(streak,PAUSE_MINUTES.length)-1]*60000).toISOString();
 const value=JSON.stringify({until,streak});
 await database(env).prepare(`INSERT INTO projection_run (projection,summary_json) SELECT ?,json_object('${key}',json(?)) WHERE ${guard.sql} ON CONFLICT(projection) DO UPDATE SET summary_json=json_set(COALESCE(projection_run.summary_json,'{}'),'$.${key}',json(?))`).bind(PAUSE_PROJECTION,value,...guard.params,value).run();
}
export async function clearPause(env,key,{leaseId,generation,now}){
 const guard=fence({leaseId,generation,now});
 await database(env).prepare(`UPDATE projection_run SET summary_json=json_remove(summary_json,'$.${key}') WHERE projection=? AND ${guard.sql}`).bind(PAUSE_PROJECTION,...guard.params).run();
}

// ---- the daily cap ----
export async function reopenedToday(env,{now}){
 const row=await readRow(database(env),DAY_PROJECTION);
 return row?.value?.day===dayOf(now)?Number(row.value.reopened)||0:0;
}
export const capped=async(env,{now})=>await reopenedToday(env,{now})>=REOPEN_CAP;

// ---- marking ----
// One rule for the feed and the safety pass: `recheck_at` becomes due only where it is empty or later, never on a row that backs off after a failed answer. An unreleased or a Watchlist Film gets the earlier time.
// `films` is a SELECT of (film_id, anchor) and its parameters.
function markStatement({films,filmParams,now,day,guard}){
 const pre=[...PRE_RELEASE_STATUSES].map(value=>"'"+value+"'").join(','),today=madridToday(Date.parse(now)),early=startOf(day);
 const due=`CASE WHEN EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=x.film_id) OR EXISTS (SELECT 1 FROM film_release r WHERE r.film_id=x.film_id AND (r.release_date>'${today}' OR (r.release_date IS NULL AND r.release_status IN (${pre})))) THEN ? ELSE ? END`;
 return [`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,anchor,due_since,updated_at,recheck_at) SELECT x.film_id,'release','tmdb',0,'complete',x.anchor,?,?,${due} FROM (${films}) x WHERE NOT EXISTS (SELECT 1 FROM film_redirect d WHERE d.from_id=x.film_id) AND ${notRemoved('x.film_id')} AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state i WHERE i.film_id=x.film_id AND i.part='film' AND i.source='*' AND i.status='identity_disagreement') AND ${guard.sql} ON CONFLICT(film_id,part,source,slot) DO UPDATE SET recheck_at=excluded.recheck_at,updated_at=excluded.updated_at WHERE catalog_enrichment_state.failures=0 AND catalog_enrichment_state.held=0 AND catalog_enrichment_state.status IN ('complete','complete_with_gaps') AND (catalog_enrichment_state.recheck_at IS NULL OR catalog_enrichment_state.recheck_at>?)`,
  [now,now,early,now,...filmParams,...guard.params,now]];
}
const FEED_FILMS="SELECT e.film_id AS film_id,'movie:'||e.value AS anchor FROM film_external_id e WHERE e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 AND e.value IN (SELECT value FROM json_each(?))";

// ---- the safety pass: due is computed, not stored ----
const PASS_FILMS=`SELECT a.film_id AS film_id,a.anchor AS anchor FROM (SELECT e.film_id AS film_id,'movie:'||e.value AS anchor FROM film_external_id e WHERE e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 AND (SELECT COUNT(*) FROM film_external_id c WHERE c.film_id=e.film_id AND c.scheme='tmdb' AND c.trusted=1 AND c.conflicting=0)=1 AND NOT EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme='tmdb' AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision t WHERE t.film_id=e.film_id AND t.movie_id=e.value AND t.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision u WHERE u.supersedes_seq=t.seq)) UNION ALL SELECT e.film_id,'tv:'||e.value FROM film_external_id e WHERE e.scheme='tmdb_tv' AND e.trusted=1 AND e.conflicting=0 AND (SELECT COUNT(*) FROM film_external_id c WHERE c.film_id=e.film_id AND c.scheme IN ('tmdb','tmdb_tv') AND c.trusted=1)=1 AND NOT EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme='tmdb_tv' AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id)) a
 LEFT JOIN film_release r ON r.film_id=a.film_id LEFT JOIN catalog_enrichment_state s ON s.film_id=a.film_id AND s.part='release' AND s.source='tmdb' AND s.slot=0
 WHERE (r.observed_at IS NULL OR r.observed_at<CASE WHEN a.anchor GLOB 'tv:*' THEN ? ELSE ? END) AND COALESCE(s.failures,0)=0 AND COALESCE(s.held,0)=0 AND (s.recheck_at IS NULL OR s.recheck_at>?) AND NOT EXISTS (SELECT 1 FROM film_redirect d WHERE d.from_id=a.film_id) AND ${notRemoved('a.film_id')}
 AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state i WHERE i.film_id=a.film_id AND i.part='film' AND i.source='*' AND i.status='identity_disagreement') ORDER BY COALESCE(r.observed_at,''),a.film_id LIMIT ?`;
export async function passDue(env,{now}){
 const row=await readRow(database(env),DAY_PROJECTION);
 return row?.value?.passDay!==dayOf(now);
}
// Once a UTC day the oldest unread Films are marked. -> the number of Films selected, or null when today's pass has run.
export async function runSafetyPass(env,{leaseId,generation,now}){
 const db=database(env),today=dayOf(now);
 if(!await passDue(env,{now}))return null;
 const ago=days=>new Date(Date.parse(now)-days*DAY).toISOString();
 const films=await removalAware(text=>many(db,text(PASS_FILMS),[ago(TV_STALE_DAYS),ago(MOVIE_STALE_DAYS),now,PASS_BATCH]));
 const guard=fence({leaseId,generation,now});
 await batch(db,[
  ...(films.length?[markStatement({films:"SELECT json_extract(value,'$[0]') AS film_id,json_extract(value,'$[1]') AS anchor FROM json_each(?)",filmParams:[JSON.stringify(films.map(row=>[row.film_id,row.anchor]))],now,day:today,guard})]:[]),
  [`INSERT INTO projection_run (projection,summary_json) SELECT ?,json_object('passDay',?) WHERE ${guard.sql} ON CONFLICT(projection) DO UPDATE SET summary_json=json_set(COALESCE(projection_run.summary_json,'{}'),'$.passDay',?)`,[DAY_PROJECTION,today,...guard.params,today]],
 ]);
 return films.length;
}

// ---- the changes feed ----
// The cursor of a mode, before it exists: `observe` starts at the last completed day, `on` at the first day `observe` read, else at the day of activation.
async function startCursor(db,mode,now){
 if(mode!=='on'){const day=addDays(dayOf(now),-1);return {first:day,day,page:1};}
 const observed=(await readRow(db,OBSERVE_PROJECTION))?.value?.first;
 return {day:typeof observed==='string'?observed:dayOf(now),page:1};
}
// Days more than FEED_MAX_AGE_DAYS old are skipped.
function clamp(cursor,now){
 const oldest=addDays(dayOf(now),-FEED_MAX_AGE_DAYS);
 return cursor.day<oldest?{...cursor,day:oldest,page:1,total:undefined,tries:0,retryAt:undefined}:cursor;
}
const feedReady=(cursor,now)=>cursor.day<dayOf(now)&&!(cursor.retryAt>now);
export async function feedState(env,{mode,now}){
 const db=database(env),stored=(await readRow(db,cursorName(mode)))?.value;
 const cursor=clamp(stored||await startCursor(db,mode,now),now);
 // a cursor not yet stored is work: its first run stores it
 return {cursor,stored:!!stored,due:!stored||feedReady(cursor,now)};
}
export const lagDays=(cursor,now)=>Math.max(0,Math.round((Date.parse(startOf(dayOf(now)))-Date.parse(startOf(cursor.day)))/DAY)-1);

const nextPage=(cursor,total)=>cursor.page<total?{...cursor,page:cursor.page+1,total,tries:0,stalls:0,retryAt:undefined}:{...cursor,day:addDays(cursor.day,1),page:1,total:undefined,tries:0,stalls:0,retryAt:undefined};
const swap=(name,before,next,guard)=>[`UPDATE projection_run SET summary_json=? WHERE projection=? AND summary_json IS ? AND ${guard.sql}`,[JSON.stringify(next),name,before,...guard.params]];

// One page of the feed. -> {progress} (true when the cursor moved)
export async function readFeedPage(env,{mode,leaseId,generation,now,fetchImpl,coordinator=null,fetchChanges=fetchTmdbChanges,fetchDetail=fetchTmdb}){
 const db=database(env),name=cursorName(mode),guard=fence({leaseId,generation,now});
 let row=await readRow(db,name);
 if(!row){
  const first=await startCursor(db,mode,now);
  await db.prepare(`INSERT INTO projection_run (projection,summary_json) SELECT ?,? WHERE ${guard.sql} ON CONFLICT(projection) DO NOTHING`).bind(name,JSON.stringify(first),...guard.params).run();
  row=await readRow(db,name);
  if(!row)return {progress:false};
 }
 const cursor=clamp(row.value||await startCursor(db,mode,now),now);
 if(!feedReady(cursor,now))return {progress:false};
 const answer=await fetchChanges(env,{day:cursor.day,page:cursor.page,coordinator,fetchImpl});
 if(answer.status!=='ok'){
  let next;
  if(answer.reason==='upstream_cooldown'||answer.reason==='rate_limited'){
   // not the page's fault: it costs no try
   const until=Date.parse(answer.cooldownUntil||'')||0;
   next={...cursor,retryAt:new Date(Math.max(until,Date.parse(now)+HOUR)).toISOString()};
  }else if(answer.status==='transport'||answer.httpStatus===401){
   // an outage or a refused credential is not the page's fault either: the day is never dropped for it
   const stalls=(cursor.stalls||0)+1;
   next={...cursor,stalls,retryAt:new Date(Date.parse(now)+Math.min(FEED_RETRY_MS*2**(stalls-1),FEED_STALL_MAX_MS)).toISOString()};
  }else{
   const tries=(cursor.tries||0)+1;
   if(tries<FEED_PAGE_TRIES)next={...cursor,tries,retryAt:new Date(Date.parse(now)+FEED_RETRY_MS*tries).toISOString()};
   // skipped, counted and left to the safety pass; a first page that never answered takes its day with it (the page count is unknown)
   else next={...nextPage(cursor,cursor.page>1?cursor.total||cursor.page:0),skipped:(cursor.skipped||0)+1};
  }
  await db.prepare(swap(name,row.text,next,guard)[0]).bind(...swap(name,row.text,next,guard)[1]).run();
  return {progress:false,failed:true};
 }
 const advanced=nextPage(cursor,answer.totalPages);
 const ids=JSON.stringify(answer.ids);
 if(mode==='on'){
  // the marks and the cursor are one transaction, and the marks hold only while the cursor is still the one read
  const unmoved={sql:guard.sql+' AND EXISTS (SELECT 1 FROM projection_run c WHERE c.projection=? AND c.summary_json IS ?)',params:[...guard.params,name,row.text]};
  await batch(db,[markStatement({films:FEED_FILMS,filmParams:[ids],now,day:cursor.day,guard:unmoved}),swap(name,row.text,advanced,guard)]);
  return {progress:true};
 }
 const counts={pages:0,matched:0,sampled:0,unchanged:0,failed:0,core:0,localization:0,credits:0,alias:0,originalTitle:0,...cursor.counts};
 const films=await many(db,FEED_FILMS,[ids]);
 counts.pages++;counts.matched+=films.length;
 const today=dayOf(now);
 let sampled=cursor.sampleDay===today?cursor.sampled||0:0;
 for(const film of films.slice(0,OBSERVE_SAMPLE_PER_PAGE)){
  if(sampled>=OBSERVE_SAMPLE_PER_DAY)break;
  const token=film.anchor.slice('movie:'.length);
  const detail=await fetchDetail(env,{id:token,coordinator,fetchImpl});
  sampled++;
  if(detail.status!=='ok'){counts.failed++;if(detail.status==='transport')break;continue;}
  const found=await compareFilm(env,{filmId:film.film_id,token,answer:detail,leaseId,generation,now,dry:true});
  counts.sampled++;
  if(!found.changes.length)counts.unchanged++;
  for(const kind of found.changes)counts[kind]++;
 }
 const [sql,params]=swap(name,row.text,{...advanced,counts,sampleDay:today,sampled},guard);
 await db.prepare(sql).bind(...params).run();
 return {progress:true,observed:counts};
}

// ---- the comparison ----
const TERMINAL=new Set(['complete','complete_with_gaps']);
const LOCKED="SELECT 1 AS x FROM film_dimension WHERE film_id=? AND dimension='metadata' AND (status='reviewed' OR COALESCE(authority,'')='owner')";
// What an answer of the full detail says against what is stored, part by part. A version is the producer's own projection with the anchor STORED on the part row. Nothing is compared for a part with no verified version.
// `dry` reads only. `processed` are the `part|slot` rows the producer step worked itself. `token` is the anchor the answer came from. -> {changes:[kind], reopened:boolean, capped}
export async function compareFilm(env,{filmId,token,answer,leaseId,generation,now,dry=false,processed=new Set()}){
 const db=database(env);
 const rows=await many(db,"SELECT part,source,slot,status,reason,held,source_version,anchor,film_json FROM catalog_enrichment_state WHERE film_id=? AND source='tmdb' AND part IN ('core','localization','credits')",[filmId]);
 const locked=!!await one(db,LOCKED,[filmId]);
 const open=[],record=[],changes=new Set();
 const original=answer.observation?.originalTitle,title=original?.coverage==='verified'&&typeof original.value==='string'?original.value.trim():'';
 const titleDigest=title?await Plan.digestOf({originalTitle:title}):null;
 for(const row of rows){
  if(!TERMINAL.has(row.status)||Number(row.held)||processed.has(row.part+'|'+Number(row.slot)))continue;
  const extra={};let differs=false;
  if(row.part==='core'){
   if(locked)continue;
   const version=await Plan.coreVersion('tmdb',row.anchor,answer.observation);
   if(version&&version!==row.source_version){differs=true;changes.add('core');}
   const film=parse(row.film_json)||{};
   if(titleDigest&&film.originalTitleDigest!==titleDigest){
    if(film.originalTitleDigest){differs=true;changes.add('originalTitle');}
    extra.originalTitleDigest=titleDigest;
   }
   if(film.notFound!==undefined)record.push({row,set:{},remove:'$.notFound'});
  }else if(row.part==='localization'){
   const version=await Plan.localizationVersion('tmdb',row.anchor,answer.title);
   if(version&&version!==row.source_version){differs=true;changes.add('localization');}
   if(answer.alternatives?.length){
    const stored=new Set((await many(db,"SELECT value FROM film_alias WHERE film_id=? AND kind='alternative_ru'",[filmId])).map(item=>item.value));
    if(answer.alternatives.some(value=>!stored.has(value))){differs=true;changes.add('alias');}
   }
  }else{
   if(row.reason==='credits_other_namespace')continue;
   const version=await Plan.creditsVersion('tmdb',row.anchor,answer.credits);
   if(version&&version!==row.source_version){differs=true;changes.add('credits');}
  }
  if(differs)open.push({row,extra});
  else if(Object.keys(extra).length)record.push({row,set:extra});
 }
 const out={changes:[...changes],reopened:false,capped:false};
 if(dry)return out;
 const guard=fence({leaseId,generation,now});
 const held='EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0)';
 const claim=Plan.isTvAnchor(token)?[filmId,'tmdb_tv',Plan.tvIdOf(token)]:[filmId,'tmdb',String(token)];
 const statements=record.map(({row,set,remove})=>{
  const value=remove?`json_remove(film_json,'${remove}')`:`json_set(COALESCE(film_json,'{}'),${Object.keys(set).map(key=>`'$.${key}',?`).join(',')})`;
  return [`UPDATE catalog_enrichment_state SET film_json=${value},updated_at=? WHERE film_id=? AND part=? AND source='tmdb' AND slot=? AND status=? AND ${held} AND ${guard.sql}`,[...Object.values(set),now,filmId,row.part,row.slot,row.status,...claim,...guard.params]];
 });
 if(open.length&&await capped(env,{now})){
  // the difference is not stored: the Film is asked again the next day
  out.capped=true;
  statements.push(requeueStatement({filmId,anchor:(Plan.isTvAnchor(token)?'tv:'+Plan.tvIdOf(token):'movie:'+token),now,guard}));
 }
 else if(open.length){
  out.reopened=true;
  statements.push(...open.map(({row,extra})=>reopenStatement({filmId,row,set:extra,now,held,claim,guard})),...reopenTail({filmId,now,guard}));
 }
 if(statements.length)await batch(db,statements);
 return out;
}
function requeueStatement({filmId,anchor,now,guard}){
 const next=startOf(addDays(dayOf(now),1));
 return [`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,anchor,due_since,updated_at,recheck_at) SELECT ?,'release','tmdb',0,'complete',?,?,?,? WHERE ${guard.sql} ON CONFLICT(film_id,part,source,slot) DO UPDATE SET recheck_at=excluded.recheck_at,updated_at=excluded.updated_at WHERE catalog_enrichment_state.failures=0 AND catalog_enrichment_state.held=0 AND catalog_enrichment_state.status IN ('complete','complete_with_gaps') AND (catalog_enrichment_state.recheck_at IS NULL OR catalog_enrichment_state.recheck_at>?)`,
  [filmId,anchor,now,now,next,...guard.params,next]];
}
// One part becomes ordinary due work, marked as a refresh: it has already earned its terminal state (ADR 0335 decision 2).
function reopenStatement({filmId,row,set={},now,held,claim,guard}){
 const keys=Object.keys(set).map(key=>`,'$.${key}',?`).join('');
 return [`UPDATE catalog_enrichment_state SET status='due',reason=NULL,failures=0,transport_streak=0,failure_class=NULL,pending_since=NULL,retry_at=NULL,refresh_epoch=refresh_epoch+1,due_since=?,updated_at=?,expected_json=CASE WHEN part='credits' THEN NULL ELSE expected_json END,film_json=json_set(COALESCE(film_json,'{}'),'$.refresh',1${keys}) WHERE film_id=? AND part=? AND source='tmdb' AND slot=? AND status=? AND source_version IS ? AND held=0 AND ${held} AND ${guard.sql}`,
  [now,now,...Object.values(set),filmId,row.part,row.slot,row.status,row.source_version,...claim,...guard.params]];
}
// The Film's plan epoch and the day counter move only when a part above was reopened.
function reopenTail({filmId,now,guard}){
 const did="EXISTS (SELECT 1 FROM catalog_enrichment_state p WHERE p.film_id=? AND p.part<>'film' AND p.status='due' AND p.due_since=? AND json_extract(p.film_json,'$.refresh')=1)",today=dayOf(now);
 return [
  [`UPDATE catalog_enrichment_state SET plan_epoch=plan_epoch+1,updated_at=? WHERE film_id=? AND part='film' AND source='*' AND ${did} AND ${guard.sql}`,[now,filmId,filmId,now,...guard.params]],
  [`INSERT INTO projection_run (projection,summary_json) SELECT ?,json_object('day',?,'reopened',1) WHERE ${did} AND ${guard.sql} ON CONFLICT(projection) DO UPDATE SET summary_json=json_set(COALESCE(projection_run.summary_json,'{}'),'$.day',?,'$.reopened',CASE WHEN json_extract(projection_run.summary_json,'$.day')=? THEN COALESCE(json_extract(projection_run.summary_json,'$.reopened'),0)+1 ELSE 1 END)`,
   [DAY_PROJECTION,today,filmId,now,...guard.params,today,today]],
 ];
}
// The first `not found` of an anchor reopens the completed TMDB core, so the dead-id handling and the `not found` stop of the producer apply. The anchor is kept, so it is done once until an answer succeeds.
export async function reopenNotFound(env,{filmId,token,leaseId,generation,now}){
 const db=database(env);
 const row=await one(db,"SELECT part,source,slot,status,held,source_version,film_json FROM catalog_enrichment_state WHERE film_id=? AND part='core' AND source='tmdb' AND slot=0",[filmId]);
 if(!row||!TERMINAL.has(row.status)||Number(row.held)||(parse(row.film_json)||{}).notFound===String(token)||await one(db,LOCKED,[filmId])||await capped(env,{now}))return false;
 const claim=Plan.isTvAnchor(token)?[filmId,'tmdb_tv',Plan.tvIdOf(token)]:[filmId,'tmdb',String(token)];
 const guard=fence({leaseId,generation,now});
 const held='EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value=? AND trusted=1 AND conflicting=0)';
 await batch(db,[reopenStatement({filmId,row,set:{notFound:String(token)},now,held,claim,guard}),...reopenTail({filmId,now,guard})]);
 return true;
}

// ---- for the drainer ----
// Is there refresh work now: a feed page, or (on) today's safety pass.
export async function refreshDue(env,{mode,now}){
 if(mode==='off')return false;
 const pauses=await refreshPauses(env);
 if(mode==='on'&&!paused(pauses,'pass',now)&&await passDue(env,{now}))return true;
 return !paused(pauses,'feed',now)&&(await feedState(env,{mode,now})).due;
}
// The next time the refresh has something to do, for the parked wake only: it is not deferred work, so the idle proof never counts it.
export async function refreshWake(env,{mode,now}){
 if(mode==='off')return null;
 const {cursor}=await feedState(env,{mode,now});
 const times=[cursor.retryAt>now?cursor.retryAt:startOf(addDays(cursor.day>=dayOf(now)?cursor.day:dayOf(now),1))];
 if(mode==='on'){
  const next=await one(database(env),"SELECT MIN(s.recheck_at) AS at FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_recheck WHERE s.recheck_at IS NOT NULL AND s.status IN ('complete','complete_with_gaps') AND s.held=0 AND s.recheck_at>? AND s.part='release'",[now]);
  if(next?.at)times.push(next.at);
  // at the cap the due rows wait for the next day
  times.push(startOf(addDays(dayOf(now),1)));
 }
 times.push(...Object.values(await refreshPauses(env)).map(item=>item?.until).filter(Boolean));
 return times.filter(value=>value>now).sort()[0]??null;
}
// The run report: how late the oldest due recheck is and how far the feed is behind.
export async function refreshReport(env,{mode,now}){
 if(mode==='off')return null;
 const oldest=await one(database(env),"SELECT MIN(s.recheck_at) AS at FROM catalog_enrichment_state s INDEXED BY catalog_enrichment_state_recheck WHERE s.recheck_at IS NOT NULL AND s.status IN ('complete','complete_with_gaps') AND s.held=0 AND s.recheck_at<=? AND s.part='release'",[now]);
 const {cursor}=await feedState(env,{mode,now});
 return {mode,oldestDueMinutes:oldest?.at?Math.round((Date.parse(now)-Date.parse(oldest.at))/60000):0,feedDay:cursor.day,feedLagDays:lagDays(cursor,now),skippedPages:cursor.skipped||0,reopenedToday:await reopenedToday(env,{now}),...(cursor.counts?{observed:cursor.counts}:{})};
}
