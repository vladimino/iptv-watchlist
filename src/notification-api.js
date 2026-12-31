// AIR-1072 / ADR 0291 (Accepted) section 9: the storage side of the Notification Center routes: the feed grouped by reason (AIR-1143), read state and the type
// settings (`person` only while the stage 2 table exists, AIR-1135).
//
// The reads issue only SELECT statements (ADR 0107). The writes touch only `notification.read_at` and `notification_setting`; episodes, reasons and the pass row belong to the reconciling step.
// Everything goes through `db.prepare(...).bind(...)`: the production binding is a raw D1 binding. A film or Person id stored before a merge is resolved through its redirects at read time.
//
// Grouping is computed at read time, nothing is stored: a notification belongs to exactly one group, chosen by the priority `anticipated` -> `person` -> `find` -> `rare_find` -> `rare`
// (between two Persons: the earlier reason, then the smaller stored id), so the group counts add up to the total. A group count covers every shown notification, so the
// group list reads every notification of the view once (the unread view: only the unread ones) in ONE statement; a group page walks the feed index and stops at a full page.
//
// AIR-1150 and AIR-1251 (ADR 0291 amendments 2 and 6): an unread notification is shown and counted for 14 days after it was created, and one with an «Особо жду»
// reason until it is read. A read one is shown for 24 hours after `read_at`, and only if it was still shown when it was read. The rule is derived at read time from
// `created_at`, `read_at` and the reasons. Rows are never deleted: the reconciling step needs them to not notify again.
import {personPaths} from './person-path.js';
import {isPersonId} from './domain/person-id-rule.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {database,many,one} from './film-person-authority.js';
import {readAvailabilityByFilm} from './availability-reader.js';
import {NOTIFICATION_REDIRECT_HOPS,notificationPersonNames} from './notification-reconciler.js';
import {personSubscriptionsPresent} from './person-subscriptions.js';
import {rarityActivatedAt} from './airing-rarity.js';
import {readCountriesByFilm} from './film-tmdb-detail.js';
import {showPhase,AVAILABILITY_SOON_MS} from './domain/film-availability.js';

export const NOTIFICATION_FEED_CONTRACT='notifications/2';
export const NOTIFICATION_SETTINGS_CONTRACT='notification-settings/1';
export const NOTIFICATION_PAGE=20;            // rows of one group page
export const NOTIFICATION_GROUP_PAGE=10;      // groups of one group list
export const NOTIFICATION_PREVIEW=3;          // first rows of a group in the group list
export const NOTIFICATION_MENU_GROUPS=5;      // the header list: fewer groups and rows, titles only
export const NOTIFICATION_MENU_PREVIEW=2;
export const NOTIFICATION_AVAILABILITY_CHUNK=10; // Films per by-film read: 10 x its per-Film cap stays within its request cap
export const NOTIFICATION_LIFETIME_MS=14*24*3600000; // unread: 14 x 24 hours from created_at
export const NOTIFICATION_READ_LIFETIME_MS=24*3600000; // read: 24 hours from read_at
export const NOTIFICATION_KINDS=Object.freeze(['anticipated','find']);
// ADR 0322: the two rare types exist only after the owner's activation of the rarity projection.
export const RARE_NOTIFICATION_KINDS=Object.freeze(['rare','rare_find']);
const rareActive=async env=>await rarityActivatedAt(database(env))!==null;
// Before the activation a rare type or group is as unknown to the routes as before ADR 0322.
export const inactiveRareFilter=async(env,...values)=>values.some(value=>RARE_NOTIFICATION_KINDS.includes(value))&&!await rareActive(env);
// Stage 2: the type exists only once its storage does.
export const notificationKinds=async env=>[...NOTIFICATION_KINDS,...(await personSubscriptionsPresent(env)?['person']:[]),...(await rareActive(env)?RARE_NOTIFICATION_KINDS:[])];

// The type filter (AIR-1251): a notification matches every type it holds a reason of. The values are the reason kinds, checked before they reach a statement.
export const NOTIFICATION_TYPES=Object.freeze(['person','anticipated','find']);
export const isNotificationType=value=>NOTIFICATION_TYPES.includes(value)||RARE_NOTIFICATION_KINDS.includes(value);
const OWN_GROUPS=Object.freeze(['anticipated','find',...RARE_NOTIFICATION_KINDS]); // the types that are one group each
const typeOf=type=>{if(type!==null&&!isNotificationType(type))throw new Error('notification_type');return type;};
const has=(alias,type)=>typeOf(type)===null?'':"EXISTS (SELECT 1 FROM notification_reason t WHERE t.notification_id="+alias+".id AND t.kind='"+type+"')";
// The group of the notification row `alias`, before Person merges are resolved: 'anticipated', 'find' or the stored Person id of the deciding reason.
// Under a type filter the reasons of that type decide, so a row is grouped by what was asked for.
const rawGroup=(alias,type=null)=>OWN_GROUPS.includes(typeOf(type))?"'"+type+"'"
 :"COALESCE((SELECT CASE r.kind WHEN 'anticipated' THEN 'anticipated' WHEN 'person' THEN r.subject_id WHEN 'rare' THEN 'rare' WHEN 'rare_find' THEN 'rare_find' ELSE 'find' END FROM notification_reason r WHERE r.notification_id="+alias+'.id '+(type?"AND r.kind='person' ":'')
 +"ORDER BY CASE r.kind WHEN 'anticipated' THEN 0 WHEN 'person' THEN 1 WHEN 'rare_find' THEN 3 WHEN 'rare' THEN 4 ELSE 2 END,r.added_at,r.subject_id LIMIT 1),'find')";
// The group key and every stored Person id merged into it (index person_redirect_by_target). For 'anticipated' and 'find' it is the key alone.
const FAMILY='WITH RECURSIVE f(id,depth) AS (SELECT ?,0 UNION ALL SELECT r.from_id,f.depth+1 FROM f CROSS JOIN person_redirect r ON r.to_person_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') ';
// ---- visibility (AIR-1150, AIR-1251) ----
const bell=alias=>"EXISTS (SELECT 1 FROM notification_reason a WHERE a.notification_id="+alias+".id AND a.kind='anticipated')";
// ADR 0311: a removed Film's notifications are neither listed nor counted. The rows stay, so a restore shows them again.
const live=alias=>notRemoved(alias+'.film_id');
// An unread row. Binds: the unread cutoff.
const unreadShown=alias=>'('+alias+'.created_at>? OR '+bell(alias)+')';
// A row of either state. Binds: the unread cutoff, the read cutoff. The last term keeps a row hidden that had expired before a "mark all" covered it.
const shown=alias=>'('+alias+'.read_at IS NULL AND '+unreadShown(alias)+' OR '+alias+'.read_at>? AND ('+alias+".created_at>strftime('%Y-%m-%dT%H:%M:%fZ',"+alias+".read_at,'-"+NOTIFICATION_LIFETIME_MS/86400000+" days') OR "+bell(alias)+')) AND '+live(alias);
// `range`: no shown row without «Особо жду» was created before it (read at most 24 hours ago, and then at most 14 days old).
export const cutoffsOf=nowMs=>({unread:new Date(nowMs-NOTIFICATION_LIFETIME_MS).toISOString(),read:new Date(nowMs-NOTIFICATION_READ_LIFETIME_MS).toISOString(),
 range:new Date(nowMs-NOTIFICATION_LIFETIME_MS-NOTIFICATION_READ_LIFETIME_MS).toISOString()});
const where=terms=>' WHERE '+terms.filter(Boolean).join(' AND ');

// Every group of the view with its counts, newest first, and the first rows of the groups of this page. `bounded` leaves out what arrived after the view the client
// holds was read (`upTo`), so a later page counts what "mark read" of that view marks. Binds: `groupsViewBinds`, [latest_at, latest_id] after a cursor, groups+1, rows per group.
const VIEW_ROW='SELECT n.id AS id,n.created_at AS created_at,n.read_at AS read_at,';
// The all view scans the table: a read «Особо жду» row may be of any age and no index holds `read_at`. The unread view reads the partial unread index.
function viewSql(unreadOnly,bounded,type){
 const upTo=bounded?'n.id<=?':'';
 if(unreadOnly)return VIEW_ROW+rawGroup('n',type)+' AS raw FROM notification n INDEXED BY notification_unread'+where(['n.read_at IS NULL',upTo,unreadShown('n'),live('n'),has('n',type)]);
 return VIEW_ROW+rawGroup('n',type)+' AS raw FROM notification n'+where([upTo,shown('n'),has('n',type)]);
}
export function groupsViewBinds(unreadOnly,upTo,cutoffs){
 return [...(upTo===null?[]:[upTo]),cutoffs.unread,...(unreadOnly?[]:[cutoffs.read])];
}
export const groupsSql=(unreadOnly,after,bounded=false,type=null)=>'WITH RECURSIVE k AS MATERIALIZED ('+viewSql(unreadOnly,bounded,type)+'),'
 +"s(raw,id,depth) AS (SELECT DISTINCT raw,raw,0 FROM k WHERE raw GLOB 'person:*' UNION ALL SELECT s.raw,r.to_person_id,s.depth+1 FROM s CROSS JOIN person_redirect r ON r.from_id=s.id WHERE s.depth<"+NOTIFICATION_REDIRECT_HOPS+'),'
 // The bare column follows MAX: the deepest target of a stored id is its survivor.
 +'m AS MATERIALIZED (SELECT raw,id AS survivor,MAX(depth) AS depth FROM s GROUP BY raw),'
 +'x AS MATERIALIZED (SELECT k.id AS id,k.created_at AS created_at,k.read_at AS read_at,COALESCE(m.survivor,k.raw) AS grp FROM k LEFT JOIN m ON m.raw=k.raw),'
 +'g AS (SELECT grp,COUNT(*) AS n,SUM(read_at IS NULL) AS unread,MAX(created_at) AS latest_at,MAX(id) AS latest_id FROM x GROUP BY grp),'
 +'page AS MATERIALIZED (SELECT * FROM g'+(after?' WHERE (latest_at,latest_id)<(?,?)':'')+' ORDER BY latest_at DESC,latest_id DESC LIMIT ?),'
 +'top AS (SELECT grp,id,ROW_NUMBER() OVER (PARTITION BY grp ORDER BY created_at DESC,id DESC) AS rn FROM x WHERE grp IN (SELECT grp FROM page)) '
 +'SELECT page.grp AS grp,page.n AS n,page.unread AS unread,page.latest_at AS latest_at,page.latest_id AS latest_id,o.id AS id,o.film_id AS film_id,o.episode_at AS episode_at,o.created_at AS created_at,o.read_at AS read_at '
 +'FROM page JOIN top ON top.grp=page.grp AND top.rn<=? JOIN notification o ON o.id=top.id ORDER BY page.latest_at DESC,page.latest_id DESC,top.rn';
// One page of a group. Binds: `groupPageBinds`.
const PAGE_COLUMNS='SELECT n.id,n.film_id,n.episode_at,n.created_at,n.read_at FROM notification n INDEXED BY ';
const PAGE_ORDER=' ORDER BY n.created_at DESC,n.id DESC LIMIT ?';
// Rows older than the range are «Особо жду» ones. Without a type filter they are all in that group; under «Персоны» or «Находки» they are in the groups of that type.
const hasOlder=(group,type)=>group==='anticipated'||type!==null&&type!=='anticipated';
export function groupPageSql(group,unreadOnly,after,bounded=false,type=null){
 const upTo=bounded?'n.id<=?':'',cursor=after?'(n.created_at,n.id)<(?,?)':'';
 const state=unreadOnly?['n.read_at IS NULL',unreadShown('n'),live('n')]:[shown('n')];
 const own=[has('n',type),rawGroup('n',type)+' IN (SELECT id FROM f)'];
 const recent=PAGE_COLUMNS+'notification_feed'+where(['n.created_at>?',upTo,...state,cursor,...own])+PAGE_ORDER;
 if(!hasOlder(group,type))return FAMILY+recent;
 // Each arm is cut to a page of its own, then the two are merged.
 const older=PAGE_COLUMNS+(unreadOnly?'notification_unread':'notification_feed')+where(['n.created_at<=?',upTo,...state,cursor,bell('n'),...own])+PAGE_ORDER;
 return FAMILY+'SELECT * FROM ('+recent+') UNION ALL SELECT * FROM ('+older+') ORDER BY created_at DESC,id DESC LIMIT ?';
}
export function groupPageBinds(group,{unreadOnly,after,upTo,cutoffs,limit,type=null}){
 const arm=[cutoffs.range,...(upTo===null?[]:[upTo]),cutoffs.unread,...(unreadOnly?[]:[cutoffs.read]),...(after||[]),limit];
 return hasOlder(group,type)?[group,...arm,...arm,limit]:[group,...arm];
}
// Both counts follow the same rule. Binds: the unread cutoff for unread; both cutoffs for the total.
export const UNREAD_SQL='SELECT COUNT(*) AS n FROM notification n INDEXED BY notification_unread WHERE n.read_at IS NULL AND '+unreadShown('n')+' AND '+live('n');
// One statement counts the shown rows and, among them, each type: {total,unread} of «все» and of every type. Binds: both cutoffs.
const totalSql=types=>'SELECT COUNT(*) AS n,SUM(n.read_at IS NULL) AS unread'+types.map(type=>',SUM('+has('n',type)+') AS '+type+'_n,SUM(n.read_at IS NULL AND '+has('n',type)+') AS '+type+'_unread').join('')+' FROM notification n WHERE '+shown('n');
export const TOTAL_SQL=totalSql(NOTIFICATION_TYPES);
const LATEST_SQL='SELECT MAX(id) AS id FROM notification';
const REASONS_SQL='SELECT notification_id,kind,subject_id,added_at,details_json FROM notification_reason WHERE notification_id IN (SELECT value FROM json_each(?)) ORDER BY notification_id,added_at,subject_id,kind';
const SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_film_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.from_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const PERSON_SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_person_id,f.depth+1 FROM f CROSS JOIN person_redirect r ON r.from_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const FILM_SQL='SELECT f.id AS film_id,f.original_title AS original_title,m.year AS year,m.poster AS poster,m.genres_json AS genres_json FROM json_each(?) j CROSS JOIN film f ON f.id=j.value LEFT JOIN film_metadata m ON m.film_id=f.id';
const ONE_SQL='SELECT n.id,n.read_at,'+shown('n')+' AS visible FROM notification n WHERE n.id=?';
const READ_SQL='UPDATE notification SET read_at=? WHERE id=? AND read_at IS NULL';
const UNSET_SQL='UPDATE notification SET read_at=NULL WHERE id=?';
export const readAllSql=(type=null)=>'UPDATE notification SET read_at=? WHERE read_at IS NULL AND id<=?'+(type?' AND '+has('notification',type):'');
export const readGroupSql=(type=null)=>FAMILY+'UPDATE notification SET read_at=? WHERE read_at IS NULL AND id<=?'+(type?' AND '+has('notification',type):'')+' AND '+rawGroup('notification',type)+' IN (SELECT id FROM f)';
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
export const isNotificationGroup=value=>OWN_GROUPS.includes(value)||isPersonId(value);
const kindOf=key=>OWN_GROUPS.includes(key)?key:'person';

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
 const [films,titles,showings,nameOf,countries]=await Promise.all([
  ids.length?many(db,FILM_SQL,[list(ids)]):[],
  ids.length?titlesOf(displayTitles,ids):new Map(),
  brief?new Map():showingsOf(env,ids,{nowMs,read:readAvailability}),
  notificationPersonNames(db,personIds),
  brief?new Map():readCountriesByFilm(env,ids),
 ]);
 const filmOf=new Map(films.map(row=>[row.film_id,row]));
 // Decorative, like the countries: an unreadable stored list leaves the line out. Not for the header list.
 const genresOf=row=>{if(brief)return [];const value=detailsOf(row?.genres_json);return Array.isArray(value)?value.filter(name=>typeof name==='string'&&name):[];};
 const reasonsOf=new Map(rows.map(row=>[row.id,[]]));
 // The name of the moment is kept only for a Person whose current record has none.
 for(const row of reasons){
  const details=detailsOf(row.details_json),id=row.kind==='person'?persons.get(row.subject_id)??row.subject_id:null;
  if(id&&!nameOf.get(id)&&typeof details.name==='string'&&details.name)nameOf.set(id,details.name);
  reasonsOf.get(row.notification_id)?.push({...row,details,personId:id});
 }
 const paths=await personPaths(env,[...personIds,...persons.values()]);
 const person=id=>({id,name:nameOf.get(id)??null,...(paths.has(id)?{path:paths.get(id)}:{})});
 const item=(row,group)=>{
  const filmId=redirects.get(row.film_id)??row.film_id,film=filmOf.get(filmId);
  const out={id:row.id,filmId,createdAt:row.created_at,readAt:row.read_at??null,
   film:{...(titles?titleOf(titles.get(filmId),film?.original_title):{title:null,titleState:'unavailable'}),originalTitle:film?.original_title??null,year:film?.year??null,poster:film?.poster??null,...(countries.has(filmId)?{countries:countries.get(filmId)}:{}),...(genresOf(film).length?{genres:genresOf(film)}:{})}};
  if(brief)return out;
  const own=reasonsOf.get(row.id),find=own.find(reason=>reason.kind==='find'),also=[],seen=new Set([group]);
  for(const reason of own){
   const key=reason.kind==='person'?reason.personId:reason.kind;
   if(seen.has(key))continue;
   seen.add(key);
   also.push({kind:reason.kind,...(reason.kind==='person'?{person:person(key)}:{})});
  }
  // ADR 0322: present only on a notification with a rare reason. «Rare find» carries the prediction it was given for.
  const rare=own.find(reason=>RARE_NOTIFICATION_KINDS.includes(reason.kind));
  return {...out,also,find:find?{predictedRating:find.details.predictedRating??null,confidence:find.details.confidence??null}:null,
   ...(rare?{rare:{kind:rare.kind,startDay:rare.details.startDay??null,previousDay:rare.details.previousDay??null,coveredDays:rare.details.coveredDays??null,
    ...(rare.kind==='rare_find'?{predictedRating:rare.details.predictedRating??null,confidence:rare.details.confidence??null}:{})}}:{}),
   addedLater:own.some(reason=>reason.added_at>row.created_at),showing:showings.get(filmId)??UNKNOWN};
 };
 return {item,person};
}

async function countsOf(db,pageSql,pageBinds,cutoffs){
 const names=await rarityActivatedAt(db)===null?NOTIFICATION_TYPES:[...NOTIFICATION_TYPES,...RARE_NOTIFICATION_KINDS];
 const [page,unread,total,latest]=await removalAware(sql=>db.batch([db.prepare(sql(pageSql)).bind(...pageBinds),db.prepare(sql(UNREAD_SQL)).bind(cutoffs.unread),db.prepare(sql(totalSql(names))).bind(cutoffs.unread,cutoffs.read),db.prepare(LATEST_SQL).bind()]));
 const counted=total.results[0],of=(n,u)=>({total:Number(counted[n]??0),unread:Number(counted[u]??0)});
 const types=Object.fromEntries(names.map(type=>[type,of(type+'_n',type+'_unread')]));
 return {rows:page.results,head:{contract:NOTIFICATION_FEED_CONTRACT,unread:Number(unread.results[0].n),total:Number(counted.n),types,latestId:latest.results[0].id??null}};
}

// The group list. `after` is a parsed cursor or null. `displayTitles(ids)` is the canonical title reader, injected by the Worker.
export async function readNotificationGroups(env,{after=null,upTo=null,unreadOnly=false,type=null,brief=false,nowMs=Date.now(),displayTitles,readAvailability=readAvailabilityByFilm}={}){
 const db=database(env),groupPage=brief?NOTIFICATION_MENU_GROUPS:NOTIFICATION_GROUP_PAGE;
 const cutoffs=cutoffsOf(nowMs);
 const {rows,head}=await countsOf(db,groupsSql(unreadOnly,after,upTo!==null,type),[...groupsViewBinds(unreadOnly,upTo,cutoffs),...(after||[]),groupPage+1,brief?NOTIFICATION_MENU_PREVIEW:NOTIFICATION_PREVIEW],cutoffs);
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
export async function readNotificationGroup(env,group,{after=null,upTo=null,unreadOnly=false,type=null,nowMs=Date.now(),displayTitles,readAvailability=readAvailabilityByFilm}={}){
 const db=database(env);
 // A merged Person id answers as its survivor.
 const key=kindOf(group)==='person'?(await survivorsOf(db,PERSON_SURVIVOR_SQL,[group])).get(group)??group:group;
 const cutoffs=cutoffsOf(nowMs);
 const {rows,head}=await countsOf(db,groupPageSql(key,unreadOnly,after,upTo!==null,type),groupPageBinds(key,{unreadOnly,after,upTo,cutoffs,type,limit:NOTIFICATION_PAGE+1}),cutoffs);
 const shown=rows.slice(0,NOTIFICATION_PAGE),last=shown[shown.length-1];
 const {item}=await itemsOf(env,shown,[],{brief:false,nowMs,displayTitles,readAvailability});
 return {...head,group:key,items:shown.map(row=>item(row,key)),next:rows.length>NOTIFICATION_PAGE?last.created_at+'_'+last.id:null};
}

const unreadOf=async(db,cutoffs)=>Number((await removalAware(sql=>one(db,sql(UNREAD_SQL),[cutoffs.unread]))).n);

// Idempotent set-state: a read notification keeps its first read_at. null: no such notification. `visible` says whether the row is still shown after the change.
export async function setNotificationRead(env,id,read,{nowMs=Date.now()}={}){
 const db=database(env);
 if(read)await db.prepare(READ_SQL).bind(new Date(nowMs).toISOString(),id).run();
 else await db.prepare(UNSET_SQL).bind(id).run();
 const cutoffs=cutoffsOf(nowMs),row=await removalAware(sql=>one(db,sql(ONE_SQL),[cutoffs.unread,cutoffs.read,id]));
 if(!row)return null;
 return {id:row.id,readAt:row.read_at??null,visible:Number(row.visible)===1,unread:await unreadOf(db,cutoffs)};
}

// Every unread notification not newer than the newest one the client has seen (ids grow with creation), of the whole store or of one group. A hidden (expired) unread
// row may be marked too: it shows nowhere, and marking it keeps the unread index small.
export async function readAllNotifications(env,upTo,{group=null,type=null,nowMs=Date.now()}={}){
 const db=database(env),now=new Date(nowMs).toISOString();
 const key=group&&kindOf(group)==='person'?(await survivorsOf(db,PERSON_SURVIVOR_SQL,[group])).get(group)??group:group;
 await (key?db.prepare(readGroupSql(type)).bind(key,now,upTo):db.prepare(readAllSql(type)).bind(now,upTo)).run();
 return {unread:await unreadOf(db,cutoffsOf(nowMs))};
}

export async function readNotificationSettings(env){
 const stored=new Map((await many(database(env),SETTINGS_SQL)).map(row=>[row.kind,Number(row.enabled)===1]));
 return {contract:NOTIFICATION_SETTINGS_CONTRACT,settings:(await notificationKinds(env)).map(kind=>({kind,enabled:stored.get(kind)??true}))};
}
export async function setNotificationSetting(env,kind,enabled,{nowMs=Date.now()}={}){
 await database(env).prepare(SETTING_SQL).bind(kind,enabled?1:0,new Date(nowMs).toISOString()).run();
 return readNotificationSettings(env);
}
