// AIR-1072 / ADR 0291 (Accepted) section 9: the storage side of the Notification Center routes: the feed grouped by reason (AIR-1143), read state and the type
// settings (`person` only while the stage 2 table exists, AIR-1135).
//
// The reads issue only SELECT statements (ADR 0107). The writes touch only `notification.read_at` and `notification_setting`; episodes, reasons and the pass row belong to the reconciling step.
// Everything goes through `db.prepare(...).bind(...)`: the production binding is a raw D1 binding. A film or Person id stored before a merge is resolved through its redirects at read time.
//
// Grouping is computed at read time, nothing is stored: a notification belongs to exactly one group, chosen by the priority `anticipated` -> `person` -> `find`
// (between two Persons: the earlier reason, then the smaller stored id), so the group counts add up to the total. A group count is over the whole history, so the
// group list reads every notification of the view once (the unread view: only the unread ones) in ONE statement; a group page walks the feed index and stops at a full page.
import {database,many,one} from './film-person-authority.js';
import {readAvailabilityByFilm} from './availability-reader.js';
import {NOTIFICATION_REDIRECT_HOPS,notificationPersonNames} from './notification-reconciler.js';
import {personSubscriptionsPresent} from './person-subscriptions.js';
import {showPhase,AVAILABILITY_SOON_MS} from './domain/film-availability.js';

export const NOTIFICATION_FEED_CONTRACT='notifications/2';
export const NOTIFICATION_SETTINGS_CONTRACT='notification-settings/1';
export const NOTIFICATION_PAGE=20;            // rows of one group page
export const NOTIFICATION_GROUP_PAGE=10;      // groups of one group list
export const NOTIFICATION_PREVIEW=3;          // first rows of a group in the group list
export const NOTIFICATION_MENU_GROUPS=5;      // the header list: fewer groups and rows, titles only
export const NOTIFICATION_MENU_PREVIEW=2;
export const NOTIFICATION_AVAILABILITY_CHUNK=10; // Films per by-film read: 10 x its per-Film cap stays within its request cap
export const NOTIFICATION_KINDS=Object.freeze(['anticipated','find']);
// Stage 2: the type exists only once its storage does.
export const notificationKinds=async env=>await personSubscriptionsPresent(env)?[...NOTIFICATION_KINDS,'person']:NOTIFICATION_KINDS;

// The group of the notification row `alias`, before Person merges are resolved: 'anticipated', 'find' or the stored Person id of the deciding reason.
const rawGroup=alias=>"COALESCE((SELECT CASE r.kind WHEN 'anticipated' THEN 'anticipated' WHEN 'person' THEN r.subject_id ELSE 'find' END FROM notification_reason r WHERE r.notification_id="+alias+'.id '
 +"ORDER BY CASE r.kind WHEN 'anticipated' THEN 0 WHEN 'person' THEN 1 ELSE 2 END,r.added_at,r.subject_id LIMIT 1),'find')";
// The group key and every stored Person id merged into it (index person_redirect_by_target). For 'anticipated' and 'find' it is the key alone.
const FAMILY='WITH RECURSIVE f(id,depth) AS (SELECT ?,0 UNION ALL SELECT r.from_id,f.depth+1 FROM f CROSS JOIN person_redirect r ON r.to_person_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') ';
const SOURCE={all:'notification n',unread:'notification n INDEXED BY notification_unread'};

// Every group of the view with its counts, newest first, and the first rows of the groups of this page. `bounded` leaves out what arrived after the view the client
// holds was read (`upTo`), so a later page counts what "mark read" of that view marks. Binds: [upTo], [latest_at, latest_id] after a cursor, groups+1, rows per group.
const viewWhere=(unreadOnly,bounded)=>[unreadOnly?'n.read_at IS NULL':'',bounded?'n.id<=?':''].filter(Boolean);
const where=terms=>terms.length?' WHERE '+terms.join(' AND '):'';
export const groupsSql=(unreadOnly,after,bounded=false)=>'WITH RECURSIVE k AS MATERIALIZED (SELECT n.id AS id,n.created_at AS created_at,n.read_at AS read_at,'+rawGroup('n')+' AS raw FROM '+SOURCE[unreadOnly?'unread':'all']+where(viewWhere(unreadOnly,bounded))+'),'
 +"s(raw,id,depth) AS (SELECT DISTINCT raw,raw,0 FROM k WHERE raw GLOB 'person:*' UNION ALL SELECT s.raw,r.to_person_id,s.depth+1 FROM s CROSS JOIN person_redirect r ON r.from_id=s.id WHERE s.depth<"+NOTIFICATION_REDIRECT_HOPS+'),'
 // The bare column follows MAX: the deepest target of a stored id is its survivor.
 +'m AS MATERIALIZED (SELECT raw,id AS survivor,MAX(depth) AS depth FROM s GROUP BY raw),'
 +'x AS MATERIALIZED (SELECT k.id AS id,k.created_at AS created_at,k.read_at AS read_at,COALESCE(m.survivor,k.raw) AS grp FROM k LEFT JOIN m ON m.raw=k.raw),'
 +'g AS (SELECT grp,COUNT(*) AS n,SUM(read_at IS NULL) AS unread,MAX(created_at) AS latest_at,MAX(id) AS latest_id FROM x GROUP BY grp),'
 +'page AS MATERIALIZED (SELECT * FROM g'+(after?' WHERE (latest_at,latest_id)<(?,?)':'')+' ORDER BY latest_at DESC,latest_id DESC LIMIT ?),'
 +'top AS (SELECT grp,id,ROW_NUMBER() OVER (PARTITION BY grp ORDER BY created_at DESC,id DESC) AS rn FROM x WHERE grp IN (SELECT grp FROM page)) '
 +'SELECT page.grp AS grp,page.n AS n,page.unread AS unread,page.latest_at AS latest_at,page.latest_id AS latest_id,o.id AS id,o.film_id AS film_id,o.episode_at AS episode_at,o.created_at AS created_at,o.read_at AS read_at '
 +'FROM page JOIN top ON top.grp=page.grp AND top.rn<=? JOIN notification o ON o.id=top.id ORDER BY page.latest_at DESC,page.latest_id DESC,top.rn';
// One page of a group. Binds: the group key, [upTo], [created_at, id] after a cursor, the page+1.
export const groupPageSql=(unreadOnly,after,bounded=false)=>FAMILY+'SELECT n.id,n.film_id,n.episode_at,n.created_at,n.read_at FROM '+(unreadOnly?SOURCE.unread:'notification n INDEXED BY notification_feed')
 +where([...viewWhere(unreadOnly,bounded),...(after?['(n.created_at,n.id)<(?,?)']:[]),rawGroup('n')+' IN (SELECT id FROM f)'])+' ORDER BY n.created_at DESC,n.id DESC LIMIT ?';
// The partial index notification_unread serves the counts and both "mark all" statements.
export const UNREAD_SQL='SELECT COUNT(*) AS n FROM notification WHERE read_at IS NULL';
export const TOTAL_SQL='SELECT COUNT(*) AS n FROM notification';
const LATEST_SQL='SELECT MAX(id) AS id FROM notification';
const REASONS_SQL='SELECT notification_id,kind,subject_id,added_at,details_json FROM notification_reason WHERE notification_id IN (SELECT value FROM json_each(?)) ORDER BY notification_id,added_at,subject_id,kind';
const SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_film_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.from_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const PERSON_SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_person_id,f.depth+1 FROM f CROSS JOIN person_redirect r ON r.from_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const FILM_SQL='SELECT f.id AS film_id,f.original_title AS original_title,m.year AS year,m.poster AS poster FROM json_each(?) j CROSS JOIN film f ON f.id=j.value LEFT JOIN film_metadata m ON m.film_id=f.id';
const ONE_SQL='SELECT id,read_at FROM notification WHERE id=?';
const READ_SQL='UPDATE notification SET read_at=? WHERE id=? AND read_at IS NULL';
const UNSET_SQL='UPDATE notification SET read_at=NULL WHERE id=?';
const READ_ALL_SQL='UPDATE notification SET read_at=? WHERE read_at IS NULL AND id<=?';
export const READ_GROUP_SQL=FAMILY+'UPDATE notification SET read_at=? WHERE read_at IS NULL AND id<=? AND '+rawGroup('notification')+' IN (SELECT id FROM f)';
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
const GROUP_KEY=/^(anticipated|find|person:[\x21-\x7e]{1,300})$/;
export const isNotificationGroup=value=>typeof value==='string'&&GROUP_KEY.test(value);
const kindOf=key=>key==='anticipated'||key==='find'?key:'person';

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

const UNKNOWN=Object.freeze({state:'unknown',startMs:null,channel:null});
const NONE=Object.freeze({state:'none',startMs:null,channel:null});
// The one showing that matters now, from the current availability of the by-film reader (ADR 0114): `recording` (the ready show that stays longest), `soon`
// (on air or within 24 hours: the show whose recording appears first), `later` (the next known show), `none`, or `unknown`. An incomplete read never claims `none`.
export function showingOf(film,nowMs){
 const found=film?.availability;
 if(!found)return UNKNOWN;
 const shows=film.shows||[],at=(state,show)=>show?{state,startMs:show.startMs,channel:show.channel??show.channelId??null}:UNKNOWN;
 const startingAt=start=>shows.find(show=>show.startMs===start);
 if(found.state==='available')return at('recording',startingAt(found.archiveShow?.start));
 if(found.state==='soon'){
  const candidates=shows.map(show=>({show,...showPhase({start:show.startMs,end:show.endMs},nowMs,{runtimeMinutes:film.runtimeMinutes})}))
   .filter(item=>item.phase==='on_air'||item.phase==='future'&&item.start<nowMs+AVAILABILITY_SOON_MS)
   .sort((a,b)=>(a.end??Infinity)-(b.end??Infinity)||a.start-b.start);
  return at('soon',candidates[0]?.show);
 }
 if(found.nextStart!=null)return at('later',startingAt(found.nextStart));
 return film.coverage==='known_only'?NONE:UNKNOWN;
}
// The reader keeps per-Film and per-request caps: the Films of a page are read a few at a time, and anything it cannot prove stays `unknown`.
async function showingsOf(env,ids,{nowMs,read}){
 const out=new Map(),chunks=[];
 for(let at=0;at<ids.length;at+=NOTIFICATION_AVAILABILITY_CHUNK)chunks.push(ids.slice(at,at+NOTIFICATION_AVAILABILITY_CHUNK));
 await Promise.all(chunks.map(async chunk=>{
  try{
   const answer=await read(env,chunk,{nowMs});
   if(answer?.status!=='ok'&&answer?.status!=='partial')return;
   for(const film of answer.films)out.set(film.filmId,showingOf(film,nowMs));
  }catch{/* these Films stay unknown */}
 }));
 return out;
}

const detailsOf=text=>{try{return JSON.parse(text)??{};}catch{return {};}};
const survivorsOf=async(db,sql,ids)=>ids.length?new Map((await many(db,sql,[list(ids)])).map(row=>[row.root,row.id])):new Map();

// The rows of a page as items, and the display names of the given Person groups. `brief` (the header list) reads titles only.
async function itemsOf(env,rows,groupKeys,{brief,nowMs,displayTitles,readAvailability}){
 const db=database(env);
 const [reasons,redirects]=await Promise.all([
  // The header list needs them too: a Person with no current name is named as the reason recorded it.
  !rows.length?[]:many(db,REASONS_SQL,[list(rows.map(row=>row.id))]),
  survivorsOf(db,SURVIVOR_SQL,[...new Set(rows.map(row=>row.film_id))]),
 ]);
 const persons=await survivorsOf(db,PERSON_SURVIVOR_SQL,[...new Set(reasons.filter(row=>row.kind==='person').map(row=>row.subject_id))]);
 const personIds=[...new Set([...groupKeys.filter(key=>kindOf(key)==='person'),...persons.values()])];
 const ids=[...new Set(rows.map(row=>redirects.get(row.film_id)??row.film_id))];
 const [films,titles,showings,nameOf]=await Promise.all([
  ids.length?many(db,FILM_SQL,[list(ids)]):[],
  ids.length?titlesOf(displayTitles,ids):new Map(),
  brief?new Map():showingsOf(env,ids,{nowMs,read:readAvailability}),
  notificationPersonNames(db,personIds),
 ]);
 const filmOf=new Map(films.map(row=>[row.film_id,row]));
 const reasonsOf=new Map(rows.map(row=>[row.id,[]]));
 // The name of the moment is kept only for a Person whose current record has none.
 for(const row of reasons){
  const details=detailsOf(row.details_json),id=row.kind==='person'?persons.get(row.subject_id)??row.subject_id:null;
  if(id&&!nameOf.get(id)&&typeof details.name==='string'&&details.name)nameOf.set(id,details.name);
  reasonsOf.get(row.notification_id)?.push({...row,details,personId:id});
 }
 const person=id=>({id,name:nameOf.get(id)??null});
 const item=(row,group)=>{
  const filmId=redirects.get(row.film_id)??row.film_id,film=filmOf.get(filmId);
  const out={id:row.id,filmId,createdAt:row.created_at,readAt:row.read_at??null,
   film:{...(titles?titleOf(titles.get(filmId),film?.original_title):{title:null,titleState:'unavailable'}),originalTitle:film?.original_title??null,year:film?.year??null,poster:film?.poster??null}};
  if(brief)return out;
  const own=reasonsOf.get(row.id),find=own.find(reason=>reason.kind==='find'),also=[],seen=new Set([group]);
  for(const reason of own){
   const key=reason.kind==='person'?reason.personId:reason.kind;
   if(seen.has(key))continue;
   seen.add(key);
   also.push({kind:reason.kind,...(reason.kind==='person'?{person:person(key)}:{})});
  }
  return {...out,also,find:find?{predictedRating:find.details.predictedRating??null,confidence:find.details.confidence??null}:null,
   addedLater:own.some(reason=>reason.added_at>row.created_at),showing:showings.get(filmId)??UNKNOWN};
 };
 return {item,person};
}

async function countsOf(db,first){
 const [page,unread,total,latest]=await db.batch([first,db.prepare(UNREAD_SQL).bind(),db.prepare(TOTAL_SQL).bind(),db.prepare(LATEST_SQL).bind()]);
 return {rows:page.results,head:{contract:NOTIFICATION_FEED_CONTRACT,unread:Number(unread.results[0].n),total:Number(total.results[0].n),latestId:latest.results[0].id??null}};
}

// The group list. `after` is a parsed cursor or null. `displayTitles(ids)` is the canonical title reader, injected by the Worker.
export async function readNotificationGroups(env,{after=null,upTo=null,unreadOnly=false,brief=false,nowMs=Date.now(),displayTitles,readAvailability=readAvailabilityByFilm}={}){
 const db=database(env),groupPage=brief?NOTIFICATION_MENU_GROUPS:NOTIFICATION_GROUP_PAGE;
 const {rows,head}=await countsOf(db,db.prepare(groupsSql(unreadOnly,after,upTo!==null)).bind(...(upTo!==null?[upTo]:[]),...(after||[]),groupPage+1,brief?NOTIFICATION_MENU_PREVIEW:NOTIFICATION_PREVIEW));
 const grouped=new Map();
 for(const row of rows)(grouped.get(row.grp)??grouped.set(row.grp,[]).get(row.grp)).push(row);
 const keys=[...grouped.keys()].slice(0,groupPage),shown=keys.flatMap(key=>grouped.get(key));
 const {item,person}=await itemsOf(env,shown,keys,{brief,nowMs,displayTitles,readAvailability});
 const groups=keys.map(key=>{
  const own=grouped.get(key),[first]=own,last=own[own.length-1],kind=kindOf(key);
  return {key,kind,person:kind==='person'?person(key):null,count:Number(first.n),unread:Number(first.unread),latestAt:first.latest_at,
   items:own.map(row=>item(row,key)),next:Number(first.n)>own.length?last.created_at+'_'+last.id:null};
 });
 const tail=grouped.size>groupPage?grouped.get(keys[keys.length-1])[0]:null;
 return {...head,groups,nextGroups:tail?tail.latest_at+'_'+tail.latest_id:null};
}

// One page of one group, after the item cursor `after`.
export async function readNotificationGroup(env,group,{after=null,upTo=null,unreadOnly=false,nowMs=Date.now(),displayTitles,readAvailability=readAvailabilityByFilm}={}){
 const db=database(env);
 // A merged Person id answers as its survivor.
 const key=kindOf(group)==='person'?(await survivorsOf(db,PERSON_SURVIVOR_SQL,[group])).get(group)??group:group;
 const {rows,head}=await countsOf(db,db.prepare(groupPageSql(unreadOnly,after,upTo!==null)).bind(key,...(upTo!==null?[upTo]:[]),...(after||[]),NOTIFICATION_PAGE+1));
 const shown=rows.slice(0,NOTIFICATION_PAGE),last=shown[shown.length-1];
 const {item}=await itemsOf(env,shown,[],{brief:false,nowMs,displayTitles,readAvailability});
 return {...head,group:key,items:shown.map(row=>item(row,key)),next:rows.length>NOTIFICATION_PAGE?last.created_at+'_'+last.id:null};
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

// Every unread notification not newer than the newest one the client has seen (ids grow with creation), of the whole store or of one group.
export async function readAllNotifications(env,upTo,{group=null,nowMs=Date.now()}={}){
 const db=database(env),now=new Date(nowMs).toISOString();
 const key=group&&kindOf(group)==='person'?(await survivorsOf(db,PERSON_SURVIVOR_SQL,[group])).get(group)??group:group;
 await (key?db.prepare(READ_GROUP_SQL).bind(key,now,upTo):db.prepare(READ_ALL_SQL).bind(now,upTo)).run();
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
