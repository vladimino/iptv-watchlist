// AIR-1072 / ADR 0291 (Accepted) section 9: the storage side of the Notification Center routes: the feed with its unread count, read state and the type settings (`person` only while the stage 2 table exists, AIR-1135).
//
// The reads issue only SELECT statements (ADR 0107). The writes touch only `notification.read_at` and `notification_setting`; episodes, reasons and the pass row belong to the reconciling step.
// Everything goes through `db.prepare(...).bind(...)`: the production binding is a raw D1 binding. A film id stored before a merge is resolved through `film_redirect` at read time.
import {database,many,one} from './film-person-authority.js';
import {readAvailabilityByFilm} from './availability-reader.js';
import {NOTIFICATION_REDIRECT_HOPS} from './notification-reconciler.js';
import {personSubscriptionsPresent} from './person-subscriptions.js';

export const NOTIFICATION_FEED_CONTRACT='notifications/1';
export const NOTIFICATION_SETTINGS_CONTRACT='notification-settings/1';
export const NOTIFICATION_PAGE=20;
export const NOTIFICATION_KINDS=Object.freeze(['anticipated','find']);
// Stage 2: the type exists only once its storage does.
export const notificationKinds=async env=>await personSubscriptionsPresent(env)?[...NOTIFICATION_KINDS,'person']:NOTIFICATION_KINDS;

// Keyset pages, newest first, over the index notification_feed (created_at, id).
const PAGE_SQL='SELECT id,film_id,episode_at,created_at,read_at FROM notification ORDER BY created_at DESC,id DESC LIMIT ?';
const NEXT_PAGE_SQL='SELECT id,film_id,episode_at,created_at,read_at FROM notification WHERE (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?';
// The unread view (AIR-1141) reads only the unread rows: the partial index notification_unread finds them and they are sorted in the statement, so the cost
// follows the unread count, not the history. The keyset is the same as above, so a row read meanwhile moves no page boundary.
export const UNREAD_PAGE_SQL='SELECT id,film_id,episode_at,created_at,read_at FROM notification INDEXED BY notification_unread WHERE read_at IS NULL ORDER BY created_at DESC,id DESC LIMIT ?';
export const UNREAD_NEXT_PAGE_SQL='SELECT id,film_id,episode_at,created_at,read_at FROM notification INDEXED BY notification_unread WHERE read_at IS NULL AND (created_at,id)<(?,?) ORDER BY created_at DESC,id DESC LIMIT ?';
// The partial index notification_unread serves the count and "mark all".
export const UNREAD_SQL='SELECT COUNT(*) AS n FROM notification WHERE read_at IS NULL';
const LATEST_SQL='SELECT MAX(id) AS id FROM notification';
const REASONS_SQL='SELECT notification_id,kind,added_at,details_json FROM notification_reason WHERE notification_id IN (SELECT value FROM json_each(?)) ORDER BY notification_id,added_at,kind,subject_id';
const SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_film_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.from_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const FILM_SQL='SELECT f.id AS film_id,f.original_title AS original_title,m.year AS year,m.poster AS poster FROM json_each(?) j CROSS JOIN film f ON f.id=j.value LEFT JOIN film_metadata m ON m.film_id=f.id';
const ONE_SQL='SELECT id,read_at FROM notification WHERE id=?';
const READ_SQL='UPDATE notification SET read_at=? WHERE id=? AND read_at IS NULL';
const UNSET_SQL='UPDATE notification SET read_at=NULL WHERE id=?';
const READ_ALL_SQL='UPDATE notification SET read_at=? WHERE read_at IS NULL AND id<=?';
const SETTINGS_SQL='SELECT kind,enabled FROM notification_setting';
// A missing row means enabled. `enabled_at` moves only on a real disabled -> enabled change, so a repeated "on" never hides notifications and a re-enable backfills nothing.
const SETTING_SQL='INSERT INTO notification_setting (kind,enabled,enabled_at) VALUES (?,?,NULL) '
 +'ON CONFLICT(kind) DO UPDATE SET enabled=excluded.enabled,enabled_at=CASE WHEN excluded.enabled=1 AND notification_setting.enabled=0 THEN ? ELSE notification_setting.enabled_at END';

const list=values=>JSON.stringify(values);
const CURSOR=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)_([1-9]\d{0,15})$/;
export function parseNotificationCursor(value){
 const found=CURSOR.exec(value);
 return found&&Number.isSafeInteger(Number(found[2]))?[found[1],Number(found[2])]:null;
}

// The same title states as the other Film lists: the current canonical display title, the original title only as a labelled fallback.
function titleOf(entry,original){
 if(entry?.tier==='owner_conflict')return {title:null,titleState:'title_conflict'};
 if(typeof entry?.value==='string'&&entry.value)return {title:entry.value,titleState:'resolved'};
 return {title:null,titleState:'title_missing',...(original?{titleFallback:{value:original,label:'original_title'}}:{})};
}
async function titlesOf(displayTitles,ids){
 try{
  const answer=await displayTitles(ids);
  return answer?.titles instanceof Map?answer.titles:new Map(Object.entries(answer?.titles||{}));
 }catch{return null;}
}

const UNKNOWN=Object.freeze({state:'unknown'});
// Current availability from the by-film reader (ADR 0114). Anything it cannot prove is `unknown`: in particular an incomplete read never claims that there is no show.
async function availabilityOf(env,ids,{nowMs,read}){
 const out=new Map();
 try{
  const answer=await read(env,ids,{nowMs});
  if(answer?.status!=='ok'&&answer?.status!=='partial')return out;
  for(const film of answer.films){
   const found=film.availability;
   if(!found||(found.state==='unavailable'&&film.coverage!=='known_only'))continue;
   out.set(film.filmId,{state:found.state,nextStartMs:found.nextStart??null,appearsAtMs:found.appearsAt??null,archiveUntilMs:found.archiveUntil??null});
  }
 }catch{/* every Film stays unknown */}
 return out;
}

const detailsOf=text=>{try{return JSON.parse(text);}catch{return null;}};

// `after` is a parsed cursor or null. `displayTitles(ids)` is the canonical title reader, injected by the Worker.
export async function readNotificationFeed(env,{after=null,unreadOnly=false,nowMs=Date.now(),displayTitles,readAvailability=readAvailabilityByFilm}={}){
 const db=database(env);
 const [page,unread,latest]=await db.batch([
  after?db.prepare(unreadOnly?UNREAD_NEXT_PAGE_SQL:NEXT_PAGE_SQL).bind(after[0],after[1],NOTIFICATION_PAGE+1):db.prepare(unreadOnly?UNREAD_PAGE_SQL:PAGE_SQL).bind(NOTIFICATION_PAGE+1),
  db.prepare(UNREAD_SQL).bind(),
  db.prepare(LATEST_SQL).bind(),
 ]);
 const rows=page.results.slice(0,NOTIFICATION_PAGE),last=rows[rows.length-1];
 const answer={contract:NOTIFICATION_FEED_CONTRACT,unread:Number(unread.results[0].n),latestId:latest.results[0].id??null,items:[],next:page.results.length>NOTIFICATION_PAGE?last.created_at+'_'+last.id:null};
 if(!rows.length)return answer;
 const [reasons,redirects]=await Promise.all([
  many(db,REASONS_SQL,[list(rows.map(row=>row.id))]),
  many(db,SURVIVOR_SQL,[list([...new Set(rows.map(row=>row.film_id))])]),
 ]);
 // Ordered by depth: the deepest target of each stored id is its survivor.
 const survivor=new Map(redirects.map(row=>[row.root,row.id]));
 const ids=[...new Set(rows.map(row=>survivor.get(row.film_id)??row.film_id))];
 const [films,titles,availability]=await Promise.all([
  many(db,FILM_SQL,[list(ids)]),
  titlesOf(displayTitles,ids),
  availabilityOf(env,ids,{nowMs,read:readAvailability}),
 ]);
 const filmOf=new Map(films.map(row=>[row.film_id,row]));
 const reasonsOf=new Map(rows.map(row=>[row.id,[]]));
 for(const row of reasons)reasonsOf.get(row.notification_id).push(row);
 answer.items=rows.map(row=>{
  const filmId=survivor.get(row.film_id)??row.film_id,film=filmOf.get(filmId);
  return {
   id:row.id,filmId,episodeAt:row.episode_at,createdAt:row.created_at,readAt:row.read_at??null,
   reasons:reasonsOf.get(row.id).map(reason=>({kind:reason.kind,addedAt:reason.added_at,addedLater:reason.added_at>row.created_at,details:detailsOf(reason.details_json)})),
   film:{...(titles?titleOf(titles.get(filmId),film?.original_title):{title:null,titleState:'unavailable'}),originalTitle:film?.original_title??null,year:film?.year??null,poster:film?.poster??null},
   availability:availability.get(filmId)??UNKNOWN,
  };
 });
 return answer;
}

// Idempotent set-state: a read notification keeps its first read_at. null: no such notification.
export async function setNotificationRead(env,id,read,{nowMs=Date.now()}={}){
 const db=database(env);
 if(read)await db.prepare(READ_SQL).bind(new Date(nowMs).toISOString(),id).run();
 else await db.prepare(UNSET_SQL).bind(id).run();
 const row=await one(db,ONE_SQL,[id]);
 if(!row)return null;
 return {id:row.id,readAt:row.read_at??null,unread:Number((await one(db,UNREAD_SQL)).n)};
}

// Every unread notification not newer than the newest one the client has seen (ids grow with creation).
export async function readAllNotifications(env,upTo,{nowMs=Date.now()}={}){
 const db=database(env);
 await db.prepare(READ_ALL_SQL).bind(new Date(nowMs).toISOString(),upTo).run();
 return {unread:Number((await one(db,UNREAD_SQL)).n)};
}

export async function readNotificationSettings(env){
 const stored=new Map((await many(database(env),SETTINGS_SQL)).map(row=>[row.kind,Number(row.enabled)===1]));
 return {contract:NOTIFICATION_SETTINGS_CONTRACT,settings:(await notificationKinds(env)).map(kind=>({kind,enabled:stored.get(kind)??true}))};
}
export async function setNotificationSetting(env,kind,enabled,{nowMs=Date.now()}={}){
 await database(env).prepare(SETTING_SQL).bind(kind,enabled?1:0,new Date(nowMs).toISOString()).run();
 return readNotificationSettings(env);
}
