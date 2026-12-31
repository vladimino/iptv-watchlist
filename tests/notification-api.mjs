// AIR-1072 (ADR 0291 section 9, stage 1): the Notification Center routes of the built Worker on the real migration chain, over a production-shaped D1 binding (prepare/bind only):
// the leftover NOTIFICATIONS binding ignored, the feed (order, keyset pages, unread count, canonical title, current availability, merged Films), GET writing nothing, the mutation guards, read state and settings.
// Offline scratch sqlite behind the D1 stand-in; no production, provider or network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopy} from './schema-template.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {groupsSql,groupPageSql,showingOf,readNotificationGroups,readNotificationGroup,readGroupSql,UNREAD_SQL,TOTAL_SQL,cutoffsOf,NOTIFICATION_LIFETIME_MS,NOTIFICATION_AVAILABILITY_CHUNK} from '../src/notification-api.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-notification-api-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
const H=3600000,now=Date.now(),iso=ms=>new Date(ms).toISOString();
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const insert=(table,row)=>'INSERT INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
// Fixtures are inside the 14-day lifetime (AIR-1150) whatever the day is.
const T=iso(now-5*24*H),SITE='https://iptv.test';

const file=path.join(root,'w.sqlite');
migratedCopy(file);
const exec=text=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const sql=text=>{const r=sqliteSync(['-json',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
// Stage 1 schema: the stage 2 table of 0105 is not applied (tests/notification-person.mjs covers it).
exec('DROP TABLE person_subscription;');
exec("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"UPDATE published_epg_authority SET mode='d1',cutover='open',generation=5;");
const film=(id,tmdb,title)=>exec(insert('film',{id,contract_version:1,updated_at:T,original_title:title})+insert('canonical_revision',{kind:'film',id,revision:1,updated_at:T})+(tmdb?insert('film_external_id',{film_id:id,scheme:'tmdb',value:tmdb,trusted:1,conflicting:0}):''));
film('film:a','10','Alpha');film('film:b','20','Beta');film('film:c','30','Gamma');
// film:old was merged into film:c; its notification stays under the retired id.
exec(insert('film_redirect',{from_id:'film:old',to_film_id:'film:c',at:T}));
exec(insert('published_epg_generation',{programme_run_id:'run-1',phase:'published',published_at:iso(now-H),payload_sha256:crypto.createHash('sha256').update('run-1').digest('hex'),created_at:iso(now-H),discovery_replayed_at:iso(now-H)})
 +insert('published_epg_show',{programme_run_id:'run-1',film_id:'tmdb_10',channel_id:'c',channel:'C',start_ms:now-5*H,end_ms:now-3*H,basis:'discovery',match_reason:'slot',source_tmdb:'10',canonical_film_id:'film:a'})
 +"UPDATE published_epg_authority SET programme_run_id='run-1';");
const note=(id,filmId,createdAt,reasons,readAt=null)=>exec(insert('notification',{id,film_id:filmId,episode_at:createdAt,created_at:createdAt,read_at:readAt})
 +reasons.map(([kind,addedAt,details])=>insert('notification_reason',{notification_id:id,kind,subject_id:'',added_at:addedAt,details_json:JSON.stringify(details??{})})).join(''));
// 22 notifications: two pages; 1 and 2 share created_at, so the id breaks the tie.
const stamp=n=>iso(Date.parse(T)+n*H);
note(1,'film:a',stamp(1),[['find',stamp(1),{predictedRating:4.5,confidence:'medium'}]]);
note(2,'film:b',stamp(1),[['anticipated',stamp(1)]],iso(now-H));
for(let n=3;n<=20;n++)note(n,'film:b',stamp(n),[['find',stamp(n)]]);
note(21,'film:old',stamp(21),[['find',stamp(21)]]);
note(22,'film:a',stamp(22),[['find',stamp(22)],['anticipated',stamp(23)]]);

let statements=[];
const bucket=new Proxy({},{get(){throw new Error('R2 touched');}});
const env=flag=>({BUCKET:bucket,DB:d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5,onQuery:text=>{statements.push(text);}}),NOTIFICATIONS:flag});
async function call(route,{method='GET',body,origin=SITE,type='application/json',flag,environment}={}){
 statements=[];
 const headers={};
 if(method==='POST'){if(origin)headers.Origin=origin;if(type)headers['Content-Type']=type;}
 const response=await worker.fetch(new Request(SITE+route,{method,headers,...(method==='POST'?{body:typeof body==='string'?body:JSON.stringify(body)}:{})}),environment??env(flag),{waitUntil(){}});
 const text=await response.text();
 return {status:response.status,body:text?JSON.parse(text):null};
}
const hash=()=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---- the retired NOTIFICATIONS binding (AIR-1142) changes nothing: with any value, or none, the reads answer and write nothing ----
for(const flag of [undefined,'off','ON','on']){
 for(const route of ['/api/notifications','/api/notification-settings']){
  const before=hash(),answer=await call(route,{flag});
  assert.deepEqual([answer.status,statements.length>0,statements.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),hash()===before],[200,true,true,true],route+' '+flag);
 }
}

// ---- production countries travel with the page rows, not with the header list (ADR 0244 amendment) ----
{
 exec("INSERT INTO film_production_country (film_id,country_code,position) VALUES ('film:b','US',1),('film:b','FR',0);");
 const rows=(await call('/api/notifications?group=find')).body.items;
 assert.deepEqual([rows.find(item=>item.filmId==='film:b').film.countries,rows.find(item=>item.filmId==='film:c').film.countries],[['FR','US'],undefined]);
 const menu=(await call('/api/notifications?brief=1')).body.groups.flatMap(group=>group.items);
 assert.ok(menu.every(item=>item.film.countries===undefined),'the popup carries none');
 exec('DELETE FROM film_production_country;');
}

// ---- genres travel with the page rows only; an unreadable stored list is left out (AIR-1251) ----
{
 exec("INSERT OR REPLACE INTO film_metadata (film_id,genres_json,payload_json,schema_version,updated_at) VALUES ('film:b','[\"Мелодрама\",\"Мюзикл\"]','{}',1,'2027-01-01T00:00:00.000Z'),('film:c','{broken','{}',1,'2027-01-01T00:00:00.000Z');");
 const rows=(await call('/api/notifications?group=find')).body.items;
 assert.deepEqual([rows.find(item=>item.filmId==='film:b').film.genres,rows.find(item=>item.filmId==='film:c').film.genres],[['Мелодрама','Мюзикл'],undefined]);
 const menu=(await call('/api/notifications?brief=1')).body.groups.flatMap(group=>group.items);
 assert.ok(menu.every(item=>item.film.genres===undefined),'the popup carries none');
 exec('DELETE FROM film_metadata;');
}

// ---- the group list, and GET/HEAD writing nothing ----
const rowIds=group=>group.items.map(item=>item.id);
const shape=feed=>feed.groups.map(group=>[group.key,group.count,group.unread]);
{
 const before=hash();
 const first=await call('/api/notifications');
 assert.equal(first.status,200);
 assert.ok(statements.length&&statements.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),'reads only');
 const feed=first.body;
 assert.deepEqual([feed.contract,feed.unread,feed.total,feed.latestId,feed.nextGroups],['notifications/2',21,22,22,null]);
 // 22 has «find» and «anticipated»: once, in «Особо жду»; 2 is read. The group with the newest notification first; counts add up to the total.
 assert.deepEqual(shape(feed),[['anticipated',2,1],['find',20,20]]);
 assert.deepEqual(feed.groups.map(rowIds),[[22,2],[21,20,19]]);
 const [anticipated,find]=feed.groups,a=anticipated.items[0],merged=find.items[0];
 assert.deepEqual([anticipated.kind,anticipated.person,a.also,a.find,a.addedLater],['anticipated',null,[{kind:'find'}],{predictedRating:null,confidence:null},true]);
 assert.deepEqual([a.film.titleState,a.film.titleFallback,a.film.originalTitle],['title_missing',{value:'Alpha',label:'original_title'},'Alpha']);
 assert.deepEqual(a.showing,{state:'recording',startMs:now-5*H,channel:'C'},'the full ready showing from current availability');
 assert.deepEqual([merged.filmId,merged.film.originalTitle],['film:c','Gamma'],'a retired id answers as its survivor');
 assert.equal((await call('/api/notifications',{method:'HEAD'})).status,200);
 assert.equal((await call('/api/notification-settings')).status,200);
 // The group is reachable to its end, page by page, from the cursor of the preview.
 const rest=(await call('/api/notifications?group=find&cursor='+encodeURIComponent(find.next))).body;
 assert.ok(statements.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),'reads only');
 assert.deepEqual([rest.group,rest.items.length,rest.items[0].id,rest.items.at(-1).id,rest.next],['find',17,18,1,null]);
 const page=(await call('/api/notifications?group=find')).body;
 assert.equal(page.items.length,20);
 assert.equal(page.next,null);
 assert.deepEqual((await call('/api/notifications?group=anticipated')).body.items.map(item=>item.id),[22,2]);
 // The header list: titles only, no availability read.
 const brief=(await call('/api/notifications?brief=1&unread=1')).body;
 assert.deepEqual(brief.groups.map(group=>[group.key,group.count,group.items.length]),[['anticipated',1,1],['find',20,2]]);
 assert.deepEqual(Object.keys(brief.groups[0].items[0]).sort(),['createdAt','film','filmId','id','readAt']);
 assert.ok(!statements.some(text=>/published_epg/.test(text)),'no availability in the header list');
 assert.equal(hash(),before,'no GET or HEAD wrote');
 for(const query of ['cursor=x','cursor=2026-12-01T00:00:00.000Z_0','group=rare','group=person%3A','brief=0','brief=1&group=find','brief=1&upTo=3','upTo=x','unread=0','unread=true','unread='])assert.equal((await call('/api/notifications?'+query)).status,400,query);
}

// ---- the unread view: the same groups over the unread ones only; a page cursor survives a mark ----
{
 const before=hash();
 const first=(await call('/api/notifications?unread=1')).body;
 assert.deepEqual([shape(first),first.total,first.unread],[[['anticipated',1,1],['find',20,20]],22,21]);
 const cursor=encodeURIComponent(first.groups[1].next);
 exec('UPDATE notification SET read_at=created_at WHERE id IN (21,20,19);');
 assert.notEqual(hash(),before);
 assert.deepEqual((await call('/api/notifications?unread=1&group=find&cursor='+cursor)).body.items.map(item=>item.id),[18,17,16,15,14,13,12,11,10,9,8,7,6,5,4,3,1],'no row skipped after marks');
 exec('UPDATE notification SET read_at=NULL WHERE id IN (21,20,19);');
}

// ---- unprovable availability is unknown, never "no show" ----
{
 exec("UPDATE published_epg_authority SET cutover='held';");
 assert.deepEqual((await call('/api/notifications')).body.groups[0].items[0].showing,{state:'unknown',startMs:null,channel:null});
 exec("UPDATE published_epg_authority SET cutover='open';");
}

// ---- which showing is named ----
{
 const film=(state,shows,extra={})=>({availability:{state,...extra},shows,coverage:'known_only',runtimeMinutes:null});
 const show=(startMs,endMs,channel)=>({startMs,endMs,channel,channelId:'id-'+channel});
 // On air (ends later) and a later one inside 24 hours: the recording that appears first.
 assert.deepEqual(showingOf(film('soon',[show(now-H,now+H,'live'),show(now+2*H,now+3*H,'next')]),now),{state:'soon',startMs:now-H,channel:'live'});
 assert.deepEqual(showingOf(film('unavailable',[show(now+48*H,now+50*H,null)],{nextStart:now+48*H}),now),{state:'later',startMs:now+48*H,channel:'id-null'},'further than 24 hours is not «Скоро»');
 assert.equal(showingOf(film('unavailable',[]),now).state,'none');
 assert.equal(showingOf({...film('unavailable',[]),coverage:'incomplete'},now).state,'unknown','an incomplete read never claims there is no show');
}

// ---- the by-film reader is asked in bounded chunks, so its per-request cap is never the reason a Film is unknown ----
{
 const asked=[];
 const env2={DB:d1Standin(file,{maxBinds:100})};
 await readNotificationGroups(env2,{displayTitles:async()=>({titles:{}}),readAvailability:async(_env,ids)=>{asked.push(ids.length);return {status:'ok',films:[]};}});
 assert.ok(asked.length&&asked.every(count=>count<=NOTIFICATION_AVAILABILITY_CHUNK),String(asked));
}

// ---- Persons: a group per favourite, one deterministic choice between two, merges, and the group mark ----
{
 const copy=path.join(root,'persons.sqlite');
 fs.copyFileSync(file,copy);
 const run=text=>{const r=sqliteSync(['-bail',copy],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
 const read=text=>{const r=sqliteSync(['-json',copy],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
 const environment={BUCKET:bucket,DB:d1Standin(copy,{maxBinds:100,exprDepth:100,compoundSelect:5,onQuery:text=>{statements.push(text);}})};
 const get=async route=>(await call(route,{environment})).body;
 const post=(route,body)=>call(route,{method:'POST',body,environment});
 const EVA='person:tmdb_actor/1',BRUCE='person:tmdb_actor/2',OLD='person:tmdb_actor/3';
 const person=(id,name)=>run(insert('person',{id,role_id:id.slice(7),contract_version:1,updated_at:T})+insert('person_record',{record_id:id,person_id:id,source:'tmdb',created_at:T,updated_at:T})
  +insert('person_record_alias',{record_id:id,person_id:id,kind:'name',value:name,source:'tmdb',type:'credit',observed_at:T}));
 run("UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
 person(EVA,'Ева Грин');person(BRUCE,'Брюс Уиллис');
 // OLD was merged into Eva: its reasons count for her group.
 run(insert('person_redirect',{from_id:OLD,to_person_id:EVA,at:T}));
 run('DELETE FROM notification_reason;DELETE FROM notification;');
 const add=(id,filmId,reasons,readAt=null)=>run(insert('notification',{id,film_id:filmId,episode_at:stamp(id),created_at:stamp(id),read_at:readAt})
  +reasons.map(([kind,subject,addedAt])=>insert('notification_reason',{notification_id:id,kind,subject_id:subject,added_at:addedAt??stamp(id),details_json:JSON.stringify(kind==='find'?{predictedRating:4.5,confidence:'medium'}:{name:'тогда'})})).join(''));
 add(1,'film:a',[['person',EVA]]);
 add(2,'film:a',[['find',''],['person',OLD]]);                      // person outranks find
 add(3,'film:b',[['person',EVA,stamp(9)],['person',BRUCE,stamp(3)]]); // the earlier reason decides
 add(4,'film:b',[['person',EVA],['person',BRUCE]]);                  // same moment: the smaller stored id
 add(5,'film:c',[['person',BRUCE],['anticipated','']]);              // «Особо жду» outranks a Person
 add(6,'film:c',[['find','']],iso(now-H));
 const feed=await get('/api/notifications');
 assert.deepEqual(shape(feed),[['find',1,0],['anticipated',1,1],[EVA,3,3],[BRUCE,1,1]]);
 assert.equal(feed.groups.reduce((sum,group)=>sum+group.count,0),feed.total);
 const [,anticipated,eva,bruce]=feed.groups;
 assert.deepEqual([eva.kind,eva.person,rowIds(eva),bruce.person.name,rowIds(bruce)],['person',{id:EVA,name:'Ева Грин',path:'/person/1'},[4,2,1],'Брюс Уиллис',[3]]);
 assert.deepEqual(anticipated.items[0].also,[{kind:'person',person:{id:BRUCE,name:'Брюс Уиллис',path:'/person/2'}}]);
 assert.deepEqual(eva.items[1].also,[{kind:'find'}],'its own merged id is not listed again');
 assert.deepEqual([bruce.items[0].also,bruce.items[0].addedLater],[[{kind:'person',person:{id:EVA,name:'Ева Грин',path:'/person/1'}}],true]);
 for(const key of [EVA,OLD])assert.deepEqual((await get('/api/notifications?group='+encodeURIComponent(key))).items.map(item=>item.id),[4,2,1],key);
 assert.deepEqual((await get('/api/notifications?unread=1')).groups.map(group=>group.key),['anticipated',EVA,BRUCE]);
 // The group mark is bounded by what the client has seen, and leaves every other group alone.
 add(7,'film:a',[['person',EVA]]);
 assert.equal((await post('/api/notifications/read-all',{upTo:6,group:'rare'})).status,400);
 assert.deepEqual((await post('/api/notifications/read-all',{upTo:6,group:EVA})).body,{unread:3});
 assert.deepEqual(read('SELECT id FROM notification WHERE read_at IS NULL ORDER BY id').map(row=>row.id),[3,5,7]);
 assert.deepEqual((await post('/api/notifications/read-all',{upTo:7,group:'anticipated'})).body,{unread:2});
 assert.deepEqual((await post('/api/notifications/read-all',{upTo:7,group:'find'})).body,{unread:2},'a notification of a Person group is not a find');
 // A Person with no current name is named as the reason recorded it, in the header list too.
 const NAMELESS='person:tmdb_actor/7';
 run(insert('person',{id:NAMELESS,role_id:NAMELESS.slice(7),contract_version:1,updated_at:T}));
 add(8,'film:a',[['person',NAMELESS]]);
 for(const route of ['/api/notifications?brief=1&unread=1','/api/notifications'])assert.equal((await get(route)).groups.find(group=>group.key===NAMELESS).person.name,'тогда',route);
 // Later pages of a view are bounded by it: what arrived after is neither listed nor counted.
 const bounded=await get('/api/notifications?upTo=6');
 assert.deepEqual([shape(bounded).find(group=>group[0]===EVA),bounded.groups.some(group=>group.key===NAMELESS)],[[EVA,3,0],false]);
 assert.deepEqual((await get('/api/notifications?upTo=6&group='+encodeURIComponent(EVA))).items.map(item=>item.id),[4,2,1]);
 assert.equal((await call('/api/notifications?upTo=0',{environment})).status,400);
 run('DELETE FROM notification_reason WHERE notification_id=8;DELETE FROM notification WHERE id=8;');
 // The group list pages: nothing is skipped or repeated.
 for(let n=0;n<12;n++){person('person:tmdb_actor/9'+n,'P'+n);add(20+n,'film:a',[['person','person:tmdb_actor/9'+n]]);}
 const one=await get('/api/notifications'),two=await get('/api/notifications?cursor='+encodeURIComponent(one.nextGroups));
 assert.deepEqual([one.groups.length,two.nextGroups],[10,null]);
 assert.equal(new Set([...one.groups,...two.groups].map(group=>group.key)).size,16);
 assert.equal(one.groups.length+two.groups.length,16);
}

// ---- the type filter (AIR-1251): a row matches every type it has a reason of, is grouped by that type, and a filtered mark covers nothing else ----
{
 const copy=path.join(root,'types.sqlite');
 fs.copyFileSync(file,copy);
 const run=text=>{const r=sqliteSync(['-bail',copy],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
 const read=text=>{const r=sqliteSync(['-json',copy],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
 const environment={BUCKET:bucket,DB:d1Standin(copy,{maxBinds:100,exprDepth:100,compoundSelect:5})};
 const get=async query=>(await call('/api/notifications?'+query,{environment})).body;
 const post=async body=>call('/api/notifications/read-all',{method:'POST',body,environment});
 run('DELETE FROM notification_reason;DELETE FROM notification;');
 const ANNA='person:tmdb_actor/91',BOB='person:tmdb_actor/92';
 const add=(id,days,reasons)=>run(insert('notification',{id,film_id:'film:b',episode_at:iso(now-days*24*H-id),created_at:iso(now-days*24*H-id),read_at:null})
  +reasons.map(([kind,subject])=>insert('notification_reason',{notification_id:id,kind,subject_id:subject,added_at:iso(now-days*24*H),details_json:'{}'})).join(''));
 add(1,30,[['anticipated',''],['person',ANNA],['find','']]);   // old, held by «Особо жду»: in all three types
 add(2,3,[['person',BOB],['find','']]);
 add(3,2,[['find','']]);
 add(4,1,[['anticipated','']]);
 const all=await get('');
 assert.deepEqual(all.types,{person:{total:2,unread:2},anticipated:{total:2,unread:2},find:{total:3,unread:3}});
 assert.deepEqual([all.total,shape(all)],[4,[['anticipated',2,2],['find',1,1],[BOB,1,1]]]);
 assert.deepEqual(shape(await get('type=person')),[[BOB,1,1],[ANNA,1,1]]);
 for(const unread of ['','&unread=1']){
  const find=await get('type=find'+unread);
  assert.deepEqual([shape(find),find.groups.map(rowIds),find.total],[[['find',3,3]],[[3,2,1]],4],'totals stay those of the whole feed');
  assert.deepEqual((await get('type=find&group=find'+unread)).items.map(item=>item.id),[3,2,1]);
  assert.deepEqual((await get('type=person&group='+encodeURIComponent(ANNA)+unread)).items.map(item=>item.id),[1]);
 }
 assert.deepEqual((await get('type=anticipated&group=anticipated')).items.map(item=>item.id),[4,1]);
 for(const query of ['type=rare','type=find&brief=1'])assert.equal((await call('/api/notifications?'+query,{environment})).status,400,query);
 assert.equal((await post({upTo:4,type:'rare'})).status,400);
 // A person group under «Персоны» takes the rows it shows, including the one that is «Особо жду» without the filter.
 assert.equal((await post({upTo:4,group:ANNA,type:'person'})).status,200);
 assert.deepEqual(read('SELECT id FROM notification WHERE read_at IS NULL ORDER BY id').map(row=>row.id),[2,3,4]);
 assert.deepEqual((await post({upTo:4,type:'find'})).body,{unread:1});
 assert.deepEqual(read('SELECT id FROM notification WHERE read_at IS NULL ORDER BY id').map(row=>row.id),[4]);
}

// ---- indexed plans of the real statements, and their cost over 10,000 notifications ----
{
 const copy=path.join(root,'large.sqlite');
 fs.copyFileSync(file,copy);
 const run=text=>{const r=sqliteSync(['-bail',copy],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
 run('DELETE FROM notification_reason;DELETE FROM notification;'
  +"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO notification (id,film_id,episode_at,created_at) SELECT i,'film:'||i,'2026-12-01T00:00:00.000Z',strftime('%Y-%m-%dT%H:%M:%S.000Z',"+(Math.floor(now/1000)-86400)+"+i,'unixepoch') FROM n;"
  +"INSERT INTO notification_reason (notification_id,kind,subject_id,added_at,details_json) SELECT id,CASE id%3 WHEN 0 THEN 'find' ELSE 'person' END,CASE id%3 WHEN 0 THEN '' ELSE 'person:p'||(id%40) END,created_at,'{}' FROM notification;");
 const db=d1Standin(copy),cuts=cutoffsOf(now),cut=cuts.unread;
 const plan=async(text,binds)=>(await db.prepare('EXPLAIN QUERY PLAN '+text).bind(...binds).all()).results.map(row=>row.detail).join(' | ');
 const reasons=/SEARCH r USING (COVERING )?(INDEX sqlite_autoindex_notification_reason_1|PRIMARY KEY)/;
 const all=await plan(groupsSql(false,false),[cut,cuts.read,11,3]);
 assert.match(all,reasons);assert.match(all,/SEARCH o USING INTEGER PRIMARY KEY/);
 const unread=await plan(groupsSql(true,false),[cut,11,3]);
 assert.match(unread,/notification_unread/);assert.match(unread,reasons);
 const page=await plan(groupPageSql('find',false,true),['find',cuts.range,'x',cut,cuts.read,1,21]);
 assert.match(page,/SEARCH n USING INDEX notification_feed \(created_at>\?/);assert.match(page,reasons);assert.match(page,/person_redirect_by_target/);
 // The only sort is of one notification's reasons: the page itself comes off the index in order.
 assert.equal(page.match(/TEMP B-TREE/g).length,1);
 assert.match(await plan(groupPageSql('anticipated',true,false),['anticipated',cuts.range,cut,21,cuts.range,cut,21,21]),/notification_unread/);
 assert.match(await plan(readGroupSql(),['find','x',1]),/SEARCH notification USING/);
 assert.match(await plan(UNREAD_SQL,[cut]),/notification_unread/);
 // A read «Особо жду» row may be of any age and no index holds `read_at`: the total (and the all view) scans the table (AIR-1251, API reference «Cost»).
 assert.match(await plan(TOTAL_SQL,[cut,cuts.read]),/SCAN n\b/);
 // Statements are a fixed number whatever the history holds, and the answer stays a page.
 statements=[];
 let asked=0;
 const answer=await readNotificationGroups({DB:d1Standin(copy,{maxBinds:100,onQuery:text=>{statements.push(text);}})},{displayTitles:async()=>({titles:{}}),readAvailability:async()=>{asked++;return {status:'ok',films:[]};}});
 assert.deepEqual([answer.total,answer.unread,answer.groups.length,answer.groups.every(group=>group.items.length<=3),answer.groups.reduce((sum,group)=>sum+group.count,0)<=10000],[10000,10000,10,true,true]);
 assert.ok(statements.length<=12&&asked<=3,statements.length+' statements, '+asked+' availability reads');
 const bound={groups:await db.prepare(groupsSql(false,false)).bind(cut,cuts.read,11,3).all()};
 assert.equal(bound.groups.results.length,33,"ten groups and the one that proves a next page, three rows each");
}

// ---- the 14-day lifetime (AIR-1150): derived at read time, nothing deleted; an unread «Особо жду» stays until read; a read one is shown for 24 hours (AIR-1251) ----
{
 const copy=path.join(root,'lifetime.sqlite');
 fs.copyFileSync(file,copy);
 const run=text=>{const r=sqliteSync(['-bail',copy],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
 const read=text=>{const r=sqliteSync(['-json',copy],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
 const environment={BUCKET:bucket,DB:d1Standin(copy,{maxBinds:100,exprDepth:100,compoundSelect:5})};
 const get=async route=>(await call(route,{environment})).body;
 const post=async(route,body)=>(await call(route,{method:'POST',body,environment})).body;
 run('DELETE FROM notification_reason;DELETE FROM notification;');
 const ago=days=>iso(now-days*24*H);
 const add=(id,createdAt,kinds,readAt=null)=>run(insert('notification',{id,film_id:'film:b',episode_at:createdAt,created_at:createdAt,read_at:readAt})
  +kinds.map(kind=>insert('notification_reason',{notification_id:id,kind,subject_id:'',added_at:createdAt,details_json:'{}'})).join(''));
 add(1,ago(40),['find']);                        // old unread find: gone
 add(2,ago(30),['find','anticipated']);          // old unread «Особо жду»: stays
 add(3,ago(20),['anticipated'],ago(19));         // read more than 24 hours ago: gone
 add(4,ago(15),['find']);                        // gone
 add(5,ago(13),['find'],ago(0.5));               // read 12 hours ago: shown
 add(6,ago(1),['find']);
 add(7,ago(2),['anticipated']);
 const all=await get('/api/notifications');
 assert.deepEqual([all.total,all.unread,all.latestId,shape(all),all.groups.map(rowIds)],[4,3,7,[['find',2,1],['anticipated',2,2]],[[6,5],[7,2]]]);
 const unread=await get('/api/notifications?unread=1');
 assert.deepEqual([shape(unread),unread.groups.map(rowIds)],[[['find',1,1],['anticipated',2,2]],[[6],[7,2]]]);
 assert.deepEqual((await get('/api/notifications?brief=1&unread=1')).groups.map(rowIds),[[6],[7,2]]);
 assert.deepEqual((await get('/api/notifications?group=find')).items.map(item=>item.id),[6,5]);
 assert.deepEqual((await get('/api/notifications?group=find&unread=1')).items.map(item=>item.id),[6]);
 // ADR 0311: a removed Film's notifications are neither listed nor counted; a restore shows the kept rows again.
 {
  const gone=read('SELECT film_id FROM notification WHERE id=6')[0].film_id,total=(await get('/api/notifications')).total;
  const decide=(columns,values)=>run('INSERT INTO film_catalog_removal_decision ('+columns+",film_id,origin,recorded_at) VALUES ("+values+",'"+gone+"','site','"+iso(now)+"');");
  decide('seq,request_id,kind',"1,'rm','remove'");
  const hidden=await get('/api/notifications?group=find');
  assert.equal(hidden.items.some(item=>item.filmId===gone),false);assert.ok(hidden.total<total&&hidden.unread<unread.unread);
  decide('request_id,kind,supersedes_seq',"'rs','restore',1");
  assert.equal((await get('/api/notifications')).total,total);
 }
 for(const query of ['','&unread=1','&upTo=7'])assert.deepEqual((await get('/api/notifications?group=anticipated'+query)).items.map(item=>item.id),[7,2],query);
 assert.deepEqual((await get('/api/notifications?group=anticipated&upTo=6')).items.map(item=>item.id),[2]);
 // A reason added later revives nothing, unless it makes an unread row «Особо жду».
 const reason=(id,kind)=>run(insert('notification_reason',{notification_id:id,kind,subject_id:'',added_at:iso(now),details_json:'{}'}));
 reason(3,'find');
 assert.equal((await get('/api/notifications')).total,4);
 reason(4,'anticipated');
 assert.deepEqual([(await get('/api/notifications')).total,(await get('/api/notifications?group=anticipated')).items.map(item=>item.id)],[5,[7,4,2]]);
 // The exactly 14 days old row is out.
 const at=Date.now(),env3={DB:d1Standin(copy,{maxBinds:100})},nothing={displayTitles:async()=>({titles:{}}),readAvailability:async()=>({status:'ok',films:[]})};
 add(8,iso(at-NOTIFICATION_LIFETIME_MS),['find']);add(9,iso(at-NOTIFICATION_LIFETIME_MS+1),['find']);
 assert.deepEqual((await readNotificationGroups(env3,{...nothing,nowMs:at})).groups.find(group=>group.key==='find').items.map(item=>item.id),[6,5,9]);
 run('DELETE FROM notification_reason WHERE notification_id IN (8,9);DELETE FROM notification WHERE id IN (8,9);');
 // Read: 24 hours from `read_at`, whatever the age of the row; nothing expired unread comes back by being marked.
 {
  const at=Date.now(),env4={DB:d1Standin(copy,{maxBinds:100})},none={displayTitles:async()=>({titles:{}}),readAvailability:async()=>({status:'ok',films:[]})};
  const before=(await readNotificationGroups(env4,{...none,nowMs:at})).total,when=hours=>iso(at-hours*H);
  add(10,ago(3.001),['find'],when(24));add(11,ago(3.002),['find'],when(23));add(12,ago(14.5),['find'],when(23));   // exactly 24 h: gone; the last was read on its 14th day
  add(13,ago(20.5),['find'],when(1));                                                                      // marked after it had expired: stays gone
  add(14,ago(60),['anticipated'],when(1));                                                                 // a long held «Особо жду», just read
  const groups=(await readNotificationGroups(env4,{...none,nowMs:at}));
  assert.deepEqual([groups.total-before,groups.groups.find(group=>group.key==='find').items.map(item=>item.id)],[3,[6,11,5]]);
  assert.deepEqual((await readNotificationGroup(env4,'find',{...none,nowMs:at})).items.map(item=>item.id),[6,11,5,12]);
  assert.deepEqual((await readNotificationGroup(env4,'anticipated',{...none,nowMs:at})).items.map(item=>item.id),[7,4,2,14]);
  assert.equal((await readNotificationGroups(env4,{...none,unreadOnly:true,nowMs:at})).unread,4);
  run('DELETE FROM notification_reason WHERE notification_id>=10;DELETE FROM notification WHERE id>=10;');
 }
 // Reading an old «Особо жду» row keeps it for 24 hours; unread again it is held as before. An expired row of another kind stays hidden either way.
 assert.deepEqual(await post('/api/notifications/2/read',{read:true}).then(body=>[body.visible,body.unread]),[true,3]);
 assert.deepEqual(await post('/api/notifications/1/read',{read:true}).then(body=>[body.visible,body.unread]),[false,3]);
 assert.deepEqual(await post('/api/notifications/2/read',{read:false}).then(body=>[body.visible,body.unread]),[true,4]);
 assert.deepEqual(await post('/api/notifications/1/read',{read:false}).then(body=>[body.visible,body.unread]),[false,4]);
 // The group mark and "mark all" answer with what is still shown; no row is ever deleted.
 assert.deepEqual(await post('/api/notifications/read-all',{upTo:7,group:'anticipated'}),{unread:1});
 assert.deepEqual([(await get('/api/notifications')).total,(await get('/api/notifications?group=anticipated')).items.map(item=>item.id)],[5,[7,4,2]]);
 assert.deepEqual(await post('/api/notifications/read-all',{upTo:7}),{unread:0});
 assert.equal(read('SELECT COUNT(*) AS n FROM notification')[0].n,7);

 // A long expired history: the group pages walk only the last 15 days; old unread «Особо жду» rows are still paged to the end.
 run('DELETE FROM notification_reason;DELETE FROM notification;'
  +"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO notification (id,film_id,episode_at,created_at,read_at) SELECT i,'film:'||i,'2026-01-01T00:00:00.000Z',strftime('%Y-%m-%dT%H:%M:%S.000Z',"+(Math.floor(now/1000)-100*86400)+"+i,'unixepoch'),CASE WHEN i>30 THEN '2026-01-01T00:00:00.000Z' END FROM n;"
  +"INSERT INTO notification_reason (notification_id,kind,subject_id,added_at,details_json) SELECT id,'anticipated','',created_at,'{}' FROM notification;");
 const first=await get('/api/notifications?group=anticipated');
 const second=await get('/api/notifications?group=anticipated&cursor='+encodeURIComponent(first.next));
 assert.deepEqual([first.total,first.unread,first.items.length,first.items[0].id,second.items.length,second.items.at(-1).id,second.next],[30,30,20,30,10,1,null]);
}

// ---- mutation guards ----
{
 const before=hash();
 const route='/api/notifications/1/read';
 assert.equal((await call(route,{method:'POST',body:{read:true},origin:'https://evil.test'})).status,403);
 assert.equal((await call(route,{method:'POST',body:{read:true},origin:null})).status,403);
 assert.equal((await call(route,{method:'POST',body:{read:true},type:'text/plain'})).status,415);
 for(const body of ['{',{},{read:1},{read:true,x:1},'x'.repeat(600)])assert.equal((await call(route,{method:'POST',body})).status,400,JSON.stringify(body));
 for(const body of [{},{upTo:0},{upTo:'22'}])assert.equal((await call('/api/notifications/read-all',{method:'POST',body})).status,400);
 assert.deepEqual([(await call('/api/person-subscriptions')).status,(await call('/api/person-subscriptions')).body.code],[503,'person_subscriptions_unavailable'],'the table is absent');
 for(const body of [{kind:'person',enabled:true},{kind:'rare',enabled:true},{kind:'find'}])assert.equal((await call('/api/notification-settings',{method:'POST',body})).status,400);
 assert.equal((await call(route)).status,405);
 assert.equal((await call('/api/notifications',{method:'POST',body:{}})).status,405);
 assert.equal((await call('/api/notifications/0/read',{method:'POST',body:{read:true}})).status,404);
 assert.equal(hash(),before);
}

// ---- read state: idempotent, unread again, mark all bounded by what the client has seen ----
{
 const set=(id,read)=>call('/api/notifications/'+id+'/read',{method:'POST',body:{read}});
 const one=(await set(1,true)).body;
 assert.deepEqual([one.id,one.unread,typeof one.readAt,one.visible],[1,20,'string',true]);
 assert.equal((await set(1,true)).body.readAt,one.readAt);
 assert.deepEqual((await set(1,false)).body,{id:1,readAt:null,visible:true,unread:21});
 assert.equal((await set(999,true)).status,404);
 note(23,'film:b',stamp(30),[['find',stamp(30)]]); // arrives after the client read latestId 22
 assert.deepEqual((await call('/api/notifications/read-all',{method:'POST',body:{upTo:22}})).body,{unread:1});
 assert.equal(sql('SELECT read_at FROM notification WHERE id=2')[0].read_at,iso(now-H),'an earlier read time is kept');
 assert.equal(sql('SELECT read_at FROM notification WHERE id=23')[0].read_at,null);
}

// ---- settings: on by default; enabled_at moves only on a real re-enable ----
{
 const get=async()=>(await call('/api/notification-settings')).body.settings;
 const set=(kind,enabled)=>call('/api/notification-settings',{method:'POST',body:{kind,enabled}});
 const row=()=>sql("SELECT enabled,enabled_at FROM notification_setting WHERE kind='find'")[0];
 assert.deepEqual(await get(),[{kind:'anticipated',enabled:true},{kind:'find',enabled:true}]);
 await set('find',true);
 assert.equal(row().enabled_at,null,'"on" over the default hides nothing');
 assert.deepEqual((await set('find',false)).body.settings[1],{kind:'find',enabled:false});
 assert.equal(row().enabled_at,null);
 await set('find',true);
 const enabledAt=row().enabled_at;
 assert.ok(Date.parse(enabledAt)>=now);
 await set('find',true);
 assert.equal(row().enabled_at,enabledAt);
 assert.equal(sql('SELECT COUNT(*) n FROM notification_pass')[0].n,0,'the routes never write the pass row');
}

// ---- a missing schema is a typed 503, never an empty feed ----
{
 exec('DROP TABLE notification_reason;DROP TABLE notification;DROP TABLE notification_setting;');
 const logged=console.error;console.error=()=>{};
 try{
  for(const [route,options] of [['/api/notifications',{}],['/api/notification-settings',{}],['/api/notifications/1/read',{method:'POST',body:{read:true}}]]){
   const answer=await call(route,options);
   assert.deepEqual([answer.status,answer.body.code],[503,'notifications_unavailable'],route);
  }
 }finally{console.error=logged;}
}

console.log('notification-api: all sections passed');
