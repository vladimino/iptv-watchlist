// AIR-1072 (ADR 0291 section 9, stage 1): the Notification Center routes of the built Worker on the real migration chain, over a production-shaped D1 binding (prepare/bind only):
// inert with the flag off, the feed (order, keyset pages, unread count, canonical title, current availability, merged Films), GET writing nothing, the mutation guards, read state and settings.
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

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-notification-api-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
const H=3600000,now=Date.now(),iso=ms=>new Date(ms).toISOString();
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const insert=(table,row)=>'INSERT INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const T='2026-12-01T00:00:00.000Z',SITE='https://iptv.test';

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
note(2,'film:b',stamp(1),[['anticipated',stamp(1)]],stamp(2));
for(let n=3;n<=20;n++)note(n,'film:b',stamp(n),[['find',stamp(n)]]);
note(21,'film:old',stamp(21),[['find',stamp(21)]]);
note(22,'film:a',stamp(22),[['find',stamp(22)],['anticipated',stamp(23)]]);

let statements=[];
const bucket=new Proxy({},{get(){throw new Error('R2 touched');}});
const env=(flag='on')=>({BUCKET:bucket,DB:d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5,onQuery:text=>{statements.push(text);}}),NOTIFICATIONS:flag});
async function call(route,{method='GET',body,origin=SITE,type='application/json',flag='on',environment}={}){
 statements=[];
 const headers={};
 if(method==='POST'){if(origin)headers.Origin=origin;if(type)headers['Content-Type']=type;}
 const response=await worker.fetch(new Request(SITE+route,{method,headers,...(method==='POST'?{body:typeof body==='string'?body:JSON.stringify(body)}:{})}),environment??env(flag),{waitUntil(){}});
 const text=await response.text();
 return {status:response.status,body:text?JSON.parse(text):null};
}
const hash=()=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ---- flag off: the routes do not exist and nothing is read ----
for(const flag of [undefined,'off','ON']){
 for(const [route,options] of [['/api/notifications',{}],['/api/notification-settings',{}],['/api/notifications/1/read',{method:'POST',body:{read:true}}],['/api/notifications/read-all',{method:'POST',body:{upTo:22}}]]){
  const before=hash(),answer=await call(route,{...options,flag:flag??''});
  assert.deepEqual([answer.status,statements.length,hash()===before],[404,0,true],route+' '+flag);
 }
}

// ---- the feed, and GET/HEAD writing nothing ----
{
 const before=hash();
 const first=await call('/api/notifications');
 assert.equal(first.status,200);
 assert.ok(statements.length&&statements.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),'reads only');
 const feed=first.body;
 assert.deepEqual([feed.contract,feed.unread,feed.latestId,feed.items.length],['notifications/1',21,22,20]);
 assert.deepEqual(feed.items.slice(0,3).map(item=>[item.id,item.filmId]),[[22,'film:a'],[21,'film:c'],[20,'film:b']]);
 const [a,merged]=feed.items;
 assert.deepEqual(a.reasons.map(reason=>[reason.kind,reason.addedLater]),[['find',false],['anticipated',true]]);
 assert.deepEqual([a.film.titleState,a.film.titleFallback,a.film.originalTitle],['title_missing',{value:'Alpha',label:'original_title'},'Alpha']);
 assert.equal(a.availability.state,'available');
 assert.equal(merged.film.originalTitle,'Gamma','a retired id answers as its survivor');
 const second=await call('/api/notifications?cursor='+encodeURIComponent(feed.next));
 assert.deepEqual([second.body.items.map(item=>item.id),second.body.next],[[2,1],null]);
 assert.equal(second.body.items[0].readAt,stamp(2));
 assert.equal((await call('/api/notifications',{method:'HEAD'})).status,200);
 assert.equal((await call('/api/notification-settings')).status,200);
 assert.equal(hash(),before,'no GET or HEAD wrote');
 for(const cursor of ['x','2026-12-01T00:00:00.000Z_0'])assert.equal((await call('/api/notifications?cursor='+cursor)).status,400);
}

// ---- the unread view (AIR-1141): the whole history, keyset pages that survive a mark between them, reads only ----
{
 const before=hash();
 const first=(await call('/api/notifications?unread=1')).body;
 assert.ok(statements.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),'reads only');
 assert.deepEqual([first.unread,first.latestId,first.items.length,first.items.some(item=>item.id===2)],[21,22,20,false]);
 assert.deepEqual([(await call('/api/notifications?unread=1&cursor='+encodeURIComponent(first.next))).body.items.map(item=>item.id),hash()===before],[[1],true]);
 exec('UPDATE notification SET read_at=created_at WHERE id IN (22,21,20);');
 const rest=(await call('/api/notifications?unread=1&cursor='+encodeURIComponent(first.next))).body;
 assert.deepEqual([rest.items.map(item=>item.id),rest.next,rest.unread],[[1],null,18],'no row skipped after marks');
 assert.deepEqual((await call('/api/notifications?unread=1')).body.items.map(item=>item.id),[19,18,17,16,15,14,13,12,11,10,9,8,7,6,5,4,3,1]);
 exec('UPDATE notification SET read_at=NULL WHERE id IN (22,21,20);');
 for(const value of ['0','true',''])assert.equal((await call('/api/notifications?unread='+value)).status,400,value);
}

// ---- unprovable availability is unknown, never "no show" ----
{
 exec("UPDATE published_epg_authority SET cutover='held';");
 assert.deepEqual((await call('/api/notifications')).body.items[0].availability,{state:'unknown'});
 exec("UPDATE published_epg_authority SET cutover='open';");
}

// ---- indexed plans ----
{
 const plan=async text=>(await d1Standin(file).prepare('EXPLAIN QUERY PLAN '+text).all()).results.map(row=>row.detail).join(' | ');
 assert.match(await plan("SELECT id FROM notification WHERE (created_at,id)<('x',1) ORDER BY created_at DESC,id DESC LIMIT 21"),/SEARCH notification USING (COVERING )?INDEX notification_feed/);
 assert.match(await plan('SELECT COUNT(*) FROM notification WHERE read_at IS NULL'),/notification_unread/);
 assert.match(await plan("SELECT id,film_id FROM notification INDEXED BY notification_unread WHERE read_at IS NULL AND (created_at,id)<('x',1) ORDER BY created_at DESC,id DESC LIMIT 21"),/notification_unread/);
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
 assert.deepEqual([one.id,one.unread,typeof one.readAt],[1,20,'string']);
 assert.equal((await set(1,true)).body.readAt,one.readAt);
 assert.deepEqual((await set(1,false)).body,{id:1,readAt:null,unread:21});
 assert.equal((await set(999,true)).status,404);
 note(23,'film:b',stamp(30),[['find',stamp(30)]]); // arrives after the client read latestId 22
 assert.deepEqual((await call('/api/notifications/read-all',{method:'POST',body:{upTo:22}})).body,{unread:1});
 assert.equal(sql('SELECT read_at FROM notification WHERE id=2')[0].read_at,stamp(2),'an earlier read time is kept');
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
