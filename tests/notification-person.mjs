// AIR-1135 (ADR 0291, stage 2): the Person bell. The `person` reason of the reconciling step, the POST step, the routes and the settings entry, on the real migration chain: inert without the table of 0105,
// silent episodes, unwatched only, merged Persons and Films, repeats, pauses. Offline scratch sqlite behind the D1 stand-in; no production, provider or network.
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
import {reconcileNotifications,reconcilePersonNotifications} from '../src/notification-reconciler.js';
import {readPersonSubscriptions,setPersonSubscription} from '../src/person-subscriptions.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-notification-person-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const H=3600000,D=24*H,T='2026-12-01T00:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const insert=(table,row,verb='INSERT')=>verb+' INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(q).join(',')+');';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const at=text=>Date.parse(text),iso=ms=>new Date(ms).toISOString();
const ANNA='person:tmdb_actor/1',ANNA_DIR='person:tmdb_director/1',BORIS='person:tmdb_actor/2';

let worlds=0;
function world({table=true}={}){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite');
 migratedCopy(file);
 exec(file,(table?'':'DROP TABLE person_subscription;')
  +"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;"
  +"UPDATE published_epg_authority SET mode='d1',cutover='open',generation=5;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;"
  +['A','B'].map(stage=>insert('personal_stage',{stage,state:'open',generation:1,flip_generation:1,updated_at:T})).join(''));
 let runs=0;
 const statements=[];
 const w={
  file,statements,
  sql:text=>{const r=sqliteSync(['-json',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];},
  run:text=>exec(file,text),
  env:(extra={})=>({DB:d1Standin(file,{maxBinds:100,exprDepth:100,compoundSelect:5,onQuery:text=>{statements.push(text);}}),...extra}),
  film(id,tmdb){
   exec(file,insert('film',{id,contract_version:1,updated_at:T,original_title:id})+insert('canonical_revision',{kind:'film',id,revision:1,updated_at:T})+insert('film_external_id',{film_id:id,scheme:'tmdb',value:tmdb,trusted:1,conflicting:0}));
  },
  mergeFilm(from,to){exec(file,insert('film_redirect',{from_id:from,to_film_id:to,at:T})+'UPDATE OR IGNORE film_external_id SET film_id='+q(to)+' WHERE film_id='+q(from)+';DELETE FROM film_external_id WHERE film_id='+q(from)+';');},
  person(id,name){
   exec(file,insert('person',{id,role_id:id.slice(7),contract_version:1,updated_at:T})+insert('person_record',{record_id:id,person_id:id,source:'tmdb',created_at:T,updated_at:T})
    +insert('person_record_alias',{record_id:id,person_id:id,kind:'name',value:name,source:'tmdb',type:'credit',observed_at:T}));
  },
  credit(person,film,role='actor',record=person){exec(file,insert('film_person_credit_record',{film_id:film,record_id:record,person_id:person,role,source:'tmdb',source_ordinal:0,observed_at:T}));},
  // What a Person merge leaves: the records and credits follow the survivor, the retired id redirects.
  mergePerson(from,to){exec(file,'UPDATE person_record SET person_id='+q(to)+' WHERE person_id='+q(from)+';UPDATE film_person_credit_record SET person_id='+q(to)+' WHERE person_id='+q(from)+';'+insert('person_redirect',{from_id:from,to_person_id:to,at:T}));},
  publish(publishedAt,shows){
   const run='run-'+(++runs),stamp=iso(at(publishedAt));
   exec(file,insert('published_epg_generation',{programme_run_id:run,phase:'published',published_at:stamp,payload_sha256:crypto.createHash('sha256').update(run).digest('hex'),created_at:stamp,discovery_replayed_at:stamp})
    +shows.map(([film,start],n)=>{const tmdb=w.sql('SELECT value FROM film_external_id WHERE film_id='+q(film))[0].value;return insert('published_epg_show',{programme_run_id:run,film_id:'tmdb_'+tmdb,channel_id:'c'+n,channel:'Name '+n,start_ms:at(start),end_ms:at(start)+2*H,basis:'discovery',match_reason:'slot',source_tmdb:tmdb,canonical_film_id:film});}).join('')
    +"UPDATE published_epg_authority SET programme_run_id='"+run+"';");
  },
  setting(kind,enabled){exec(file,insert('notification_setting',{kind,enabled,enabled_at:null},'INSERT OR REPLACE'));},
  async pass(now){
   const result=await reconcileNotifications(w.env(),{now:at(now),log:()=>{}});
   assert.notEqual(result.outcome,'failed',result.reason);
   return result;
  },
  async step(person,now){
   const lines=[];
   const result=await reconcilePersonNotifications(w.env(),person,{now:at(now),log:line=>lines.push(line)});
   assert.notEqual(result.outcome,'failed',result.reason);
   assert.equal(lines.length,1);
   assert.ok(!lines[0].includes('film:')&&!lines[0].includes('person:'),'no id in the log line');
   return result;
  },
  subscribe:(person,now)=>setPersonSubscription(w.env(),person,true,{nowMs:at(now)}),
  unsubscribe:person=>setPersonSubscription(w.env(),person,false),
  notes:()=>w.sql('SELECT n.id,n.film_id,n.episode_at,n.read_at,r.kind,r.subject_id,r.details_json FROM notification n JOIN notification_reason r ON r.notification_id=n.id ORDER BY n.id,r.kind,r.subject_id'),
  reasons:()=>w.notes().map(row=>row.film_id+':'+row.kind+':'+row.subject_id).sort(),
  state:()=>w.sql('SELECT * FROM notification_pass')[0],
 };
 return w;
}
// Films a, b, c are listed before the baseline (silent episodes); Anna acts in a and b, Boris directs c.
async function started(options){
 const w=world(options);
 for(const [id,tmdb] of [['film:a','10'],['film:b','20'],['film:c','30'],['film:z','99']])w.film(id,tmdb);
 w.person(ANNA,'Anna');w.person(BORIS,'Boris');
 w.credit(ANNA,'film:a');w.credit(ANNA,'film:b');w.credit(BORIS,'film:c','director');
 w.publish('2027-01-01T09:00:00Z',[['film:a','2027-01-03T10:00:00Z'],['film:b','2027-01-03T12:00:00Z'],['film:c','2027-01-03T14:00:00Z']]);
 assert.equal((await w.pass('2027-01-01T10:00:00Z')).mode,'baseline');
 assert.deepEqual(w.notes(),[]);
 return w;
}

// ---- absent table: inert, and nothing but the presence probe is read ----
{
 const w=await started({table:false});
 w.statements.length=0;
 assert.deepEqual((await w.pass('2027-01-01T11:00:00Z')).skipped,[]);
 assert.deepEqual(w.statements.filter(text=>/person_(subscription|record|redirect|dimension)|film_person_credit|canonical_person/i.test(text)&&!/sqlite_master/.test(text)),[],'no Person read without the table');
 assert.deepEqual(w.notes(),[]);
 assert.equal((await w.step(ANNA,'2027-01-01T11:00:00Z')).outcome,'nothing');
}

// ---- enabling with no subscription emits nothing ----
{
 const w=await started();
 w.setting('person',1);
 await w.pass('2027-01-01T11:00:00Z');
 assert.deepEqual(w.notes(),[]);
}

// ---- subscribe: films already listed (silent rows), unwatched only, pass row untouched, repeats nothing ----
{
 const w=await started();
 w.run(insert('personal_fact',{film_id:'film:b',kind:'rating',value:4,observed_at:T,source:'owner',source_key:'k',observation_id:'a'.repeat(64),rev:1,updated_at:T}));
 const before=JSON.stringify(w.state());
 assert.deepEqual(await w.subscribe(ANNA,'2027-01-01T11:00:00Z'),{personId:ANNA,subscribed:true,subscribedAt:'2027-01-01T11:00:00.000Z'});
 assert.equal((await w.subscribe(ANNA,'2027-01-01T11:01:00Z')).subscribedAt,'2027-01-01T11:00:00.000Z','a repeated on keeps the epoch');
 assert.equal((await w.step(ANNA,'2027-01-01T11:00:00Z')).outcome,'ok');
 assert.deepEqual(w.reasons(),['film:a:person:'+ANNA],'the watched film:b and the other Person are left out');
 assert.deepEqual(JSON.parse(w.notes()[0].details_json),{personId:ANNA,name:'Anna',roles:['actor'],firstShow:{startMs:at('2027-01-03T10:00:00Z'),channelId:'c0',channel:'Name 0'}});
 assert.equal(JSON.stringify(w.state()),before,'the POST step never writes notification_pass');
 await w.step(ANNA,'2027-01-01T11:00:00Z');await w.pass('2027-01-01T12:00:00Z');await w.pass('2027-01-01T12:00:00Z');
 assert.equal(w.notes().length,1,'double POST and repeated passes repeat nothing');
 await w.unsubscribe(ANNA);await w.subscribe(ANNA,'2027-01-01T13:00:00Z');await w.step(ANNA,'2027-01-01T13:00:00Z');await w.pass('2027-01-01T13:00:00Z');
 assert.equal(w.notes().length,1,'unsubscribe and subscribe again repeats nothing in the same episode');
 // A late credit for a Film already listed notifies; a removed subscription stops new reasons and keeps the old ones.
 w.film('film:d','40');w.publish('2027-01-01T13:00:00Z',[['film:a','2027-01-03T10:00:00Z'],['film:c','2027-01-03T14:00:00Z'],['film:d','2027-01-04T10:00:00Z']]);
 await w.pass('2027-01-01T14:00:00Z');
 w.credit(ANNA,'film:d','director');
 await w.pass('2027-01-01T15:00:00Z');
 assert.deepEqual(w.reasons(),['film:a:person:'+ANNA,'film:d:person:'+ANNA]);
 await w.unsubscribe(ANNA);w.credit(ANNA,'film:c');
 await w.pass('2027-01-01T16:00:00Z');
 assert.equal(w.notes().length,2);
}

// ---- appended to a read notification; actor and director is one reason; several Persons; many Persons of one Film ----
{
 const w=await started();
 w.credit(ANNA,'film:a','director');
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');await w.pass('2027-01-01T11:00:00Z');
 w.run("UPDATE notification SET read_at='2027-01-01T11:30:00.000Z'");
 w.credit(BORIS,'film:a');
 await w.subscribe(BORIS,'2027-01-01T12:00:00Z');await w.step(BORIS,'2027-01-01T12:00:00Z');
 const a=w.notes().filter(row=>row.film_id==='film:a');
 assert.deepEqual(a.map(row=>[row.id,row.subject_id,row.read_at]),[[a[0].id,ANNA,'2027-01-01T11:30:00.000Z'],[a[0].id,BORIS,'2027-01-01T11:30:00.000Z']],'appended, stays read');
 assert.deepEqual(JSON.parse(a[0].details_json).roles,['actor','director']);
 assert.ok(!w.reasons().includes('film:c:person:'+ANNA));
 // 40 subscribed Persons of one Film stay within the D1 bound-parameter limit of the stand-in.
 w.film('film:m','50');w.publish('2027-01-01T13:00:00Z',[['film:m','2027-01-05T10:00:00Z']]);
 for(let n=100;n<140;n++){w.person('person:tmdb_actor/'+n,'P'+n);w.credit('person:tmdb_actor/'+n,'film:m');await w.subscribe('person:tmdb_actor/'+n,'2027-01-01T13:00:00Z');}
 await w.pass('2027-01-01T14:00:00Z');await w.pass('2027-01-01T15:00:00Z');
 assert.equal(w.notes().filter(row=>row.film_id==='film:m').length,40);
 assert.equal(w.sql("SELECT COUNT(*) n FROM notification WHERE film_id='film:m'")[0].n,1);
}

// ---- before the baseline and after a long pause the POST step does nothing; the baseline and rebaseline write no person reason ----
{
 const w=world();
 w.film('film:a','10');w.person(ANNA,'Anna');w.credit(ANNA,'film:a');
 w.publish('2027-01-01T09:00:00Z',[['film:a','2027-01-03T10:00:00Z']]);
 await w.subscribe(ANNA,'2027-01-01T09:30:00Z');
 assert.equal((await w.step(ANNA,'2027-01-01T09:30:00Z')).outcome,'deferred');
 assert.deepEqual([w.state(),w.notes()],[undefined,[]]);
 assert.equal((await w.pass('2027-01-01T10:00:00Z')).mode,'baseline');
 assert.deepEqual(w.notes(),[]);
 await w.pass('2027-01-01T11:00:00Z');
 assert.equal(w.notes().length,1,'the following pass');
 w.film('film:b','20');w.credit(ANNA,'film:b');
 w.publish('2027-01-03T12:00:00Z',[['film:b','2027-01-05T10:00:00Z']]);
 const before=JSON.stringify(w.state());
 assert.equal((await w.step(ANNA,'2027-01-03T12:00:00Z')).outcome,'deferred','older than 48 h');
 assert.equal(JSON.stringify(w.state()),before);
 assert.equal((await w.pass('2027-01-03T12:00:00Z')).mode,'rebaseline');
 assert.equal(w.notes().length,1);
 await w.pass('2027-01-03T13:00:00Z');
 assert.equal(w.notes().length,2);
}

// ---- disable and re-enable ----
{
 const w=await started();
 w.setting('person',0);
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');
 assert.equal((await w.step(ANNA,'2027-01-01T11:00:00Z')).outcome,'nothing');
 await w.pass('2027-01-01T11:00:00Z');
 assert.deepEqual(w.notes(),[]);
 w.setting('person',1);
 await w.pass('2027-01-01T12:00:00Z');
 assert.deepEqual(w.reasons(),['film:a:person:'+ANNA,'film:b:person:'+ANNA],'what is in the programme now');
}

// ---- `person` is once per Film: a new episode does not repeat it, also after a later subscription to another Person of the Film ----
{
 const w=await started();
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');await w.pass('2027-01-01T11:00:00Z');
 for(let day=at('2027-01-04T09:00:00Z');day<=at('2027-01-20T09:00:00Z');day+=D){w.publish(iso(day),[['film:z',iso(day+3*D)]]);await w.pass(iso(day));}
 w.run(insert('prediction_pointer',{film_id:'tmdb_10',predicted_rating:5,r2_key:'k',content_sha256:'s',updated_at:T,display_json:JSON.stringify({confidence:'high'})}));
 w.publish('2027-01-21T09:00:00Z',[['film:a','2027-01-22T10:00:00Z']]);
 await w.pass('2027-01-21T10:00:00Z');
 assert.deepEqual(w.reasons().filter(key=>key.startsWith('film:a')),['film:a:find:','film:a:person:'+ANNA]);

 // Two episodes: the first notification has the Person, the second only the find.
 assert.equal(w.sql("SELECT COUNT(*) n FROM notification WHERE film_id='film:a'")[0].n,2);
}

// ---- AIR-1153: a short gap of a subscribed Film is a new episode, the POST step opens it and the next pass adds `anticipated`; `person` is not repeated ----
{
 const w=await started();
 w.run(insert('film_anticipation',{film_id:'film:a',subscribed_at:'2027-01-01T10:30:00.000Z',subscribed_on:'2027-01-01'}));
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');await w.pass('2027-01-01T11:00:00Z');
 for(const day of ['2027-01-04','2027-01-05','2027-01-06']){w.publish(day+'T09:00:00Z',[['film:z',iso(at(day+'T09:00:00Z')+3*D)]]);await w.pass(day+'T10:00:00Z');}
 w.publish('2027-01-07T09:00:00Z',[['film:a','2027-01-07T20:00:00Z']]);
 await w.step(ANNA,'2027-01-07T09:30:00Z');
 assert.equal(w.reasons().filter(key=>key.startsWith('film:a')).length,1,'the step does not repeat `person` for the new episode');
 await w.pass('2027-01-07T10:00:00Z');await w.pass('2027-01-07T11:00:00Z');
 assert.deepEqual(w.reasons().filter(key=>key.startsWith('film:a')),['film:a:anticipated:','film:a:person:'+ANNA]);
}

// ---- merged Films: no repeat for either id's current episode ----
{
 const w=await started();
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');await w.pass('2027-01-01T11:00:00Z');
 w.mergeFilm('film:a','film:c');
 w.publish('2027-01-01T12:00:00Z',[['film:c','2027-01-03T14:00:00Z']]);
 await w.pass('2027-01-01T12:00:00Z');await w.step(ANNA,'2027-01-01T12:30:00Z');
 assert.equal(w.notes().filter(row=>row.film_id==='film:c').length,0,'the credit and the reason of the retired id count for the survivor');
 assert.equal(w.notes().length,2);
}

// ---- Person merge before and after a notification; a split keeps the subscription with the surviving id ----
{
 const w=await started();
 w.person(ANNA_DIR,'Anna');w.credit(ANNA_DIR,'film:c','director');
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');await w.pass('2027-01-01T11:00:00Z');
 assert.equal(w.notes().length,2);
 // Anna is merged into the director id: the subscription and the earlier reasons follow.
 w.mergePerson(ANNA,ANNA_DIR);
 await w.pass('2027-01-01T12:00:00Z');await w.step(ANNA,'2027-01-01T12:00:00Z');
 assert.deepEqual(w.reasons(),['film:a:person:'+ANNA,'film:b:person:'+ANNA,'film:c:person:'+ANNA_DIR],'the newly joined credit only');
 assert.deepEqual((await readPersonSubscriptions(w.env())).subscriptions,[{personId:ANNA_DIR,subscribedAt:'2027-01-01T11:00:00.000Z'}]);
 assert.equal((await w.subscribe(ANNA_DIR,'2027-01-01T13:00:00Z')).subscribedAt,'2027-01-01T11:00:00.000Z','one subscription for the merged Person');
 assert.equal(w.sql('SELECT COUNT(*) n FROM person_subscription')[0].n,1);
 // Split: the director record leaves for a fresh id; the subscription stays.
 w.run('UPDATE person_record SET person_id='+q(ANNA)+' WHERE record_id='+q(ANNA_DIR)+';DELETE FROM film_person_credit_record WHERE record_id='+q(ANNA_DIR)+';');
 assert.equal((await readPersonSubscriptions(w.env())).subscriptions[0].personId,ANNA_DIR);
 assert.equal((await w.unsubscribe(ANNA)).subscribed,false,'off by a retired id removes the subscription');
 assert.deepEqual((await readPersonSubscriptions(w.env())).subscriptions,[]);
}

// ---- unreadable authorities skip only this kind ----
{
 const w=await started();
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');
 w.run("UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1");
 assert.deepEqual((await w.pass('2027-01-01T11:00:00Z')).skipped,['person']);
 w.run("UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1;UPDATE personal_stage SET state='closed' WHERE stage='A'");
 assert.deepEqual((await w.pass('2027-01-01T12:00:00Z')).skipped,['person']);
 assert.deepEqual(w.notes(),[]);
}

// ---- a Watchlist Film gets no `person` reason (AIR-1149): POST step and pass, a merged family, existing notifications stay ----
{
 const listed=(w,film)=>w.run(insert('watchlist_film',{film_id:film,updated_at:T}));
 const w=await started();
 listed(w,'film:b');
 await w.subscribe(ANNA,'2027-01-01T11:00:00Z');await w.step(ANNA,'2027-01-01T11:00:00Z');
 assert.deepEqual(w.reasons(),['film:a:person:'+ANNA],'the POST step leaves the listed film:b out');
 await w.pass('2027-01-01T12:00:00Z');
 assert.deepEqual(w.reasons(),['film:a:person:'+ANNA],'so does the pass');
 // Added to the Watchlist after it notified: the notification stays.
 listed(w,'film:a');
 await w.pass('2027-01-01T13:00:00Z');
 assert.equal(w.notes().length,1);
 // The membership may sit on the retired or on the surviving id of a merged family.
 for(const [from,to,member] of [['film:c','film:z','film:c'],['film:z','film:c','film:c']]){
  const m=await started();
  m.credit(ANNA,'film:c');listed(m,member);
  m.mergeFilm(from,to);
  m.publish('2027-01-01T11:00:00Z',[[to,'2027-01-03T14:00:00Z']]);
  await m.subscribe(ANNA,'2027-01-01T11:00:00Z');await m.step(ANNA,'2027-01-01T11:00:00Z');await m.pass('2027-01-01T12:00:00Z');
  assert.deepEqual(m.notes(),[],from+' into '+to);
 }
 // An unreadable Watchlist authority skips the kind; a later pass adds it.
 const u=await started();
 await u.subscribe(ANNA,'2027-01-01T11:00:00Z');
 u.run('ALTER TABLE watchlist_membership_authority RENAME TO held_authority;');
 assert.deepEqual((await u.pass('2027-01-01T11:00:00Z')).skipped,['person']);
 assert.deepEqual(u.notes(),[]);
 u.run('ALTER TABLE held_authority RENAME TO watchlist_membership_authority;');
 await u.pass('2027-01-01T12:00:00Z');
 assert.equal(u.notes().length,2);
}

// ---- indexed: the credits are read by Person ----
{
 const w=world();
 const plan=(await d1Standin(w.file).prepare("EXPLAIN QUERY PLAN SELECT DISTINCT c.person_id,c.film_id,c.role FROM json_each('[]') j CROSS JOIN film_person_credit_record c ON c.person_id=j.value AND c.role IN ('actor','director')").all()).results.map(row=>row.detail).join(' | ');
 assert.match(plan,/SEARCH c USING COVERING INDEX film_person_credit_record_by_person \(person_id=\? AND role=\?\)/);
}

// ---- the built Worker: routes, guards, GET writes nothing, the POST step after the answer, a failing step, settings ----
{
 const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
 const SITE='https://iptv.test',now=Date.now();
 const w=world();
 w.film('film:a','10');w.person(ANNA,'Anna');w.credit(ANNA,'film:a');
 w.publish(iso(now-2*H),[['film:a',iso(now+D)]]);
 await w.pass(iso(now-H));
 const env=flag=>({BUCKET:new Proxy({},{get(){throw new Error('R2 touched');}}),DB:w.env().DB,NOTIFICATIONS:flag});
 const tasks=[];
 const call=async(route,{method='GET',body,origin=SITE,type='application/json',flag,environment}={})=>{
  const headers=method==='POST'?{...(origin?{Origin:origin}:{}),...(type?{'Content-Type':type}:{})}:{};
  const response=await worker.fetch(new Request(SITE+route,{method,headers,...(method==='POST'?{body:typeof body==='string'?body:JSON.stringify(body)}:{})}),environment??env(flag),{waitUntil(task){tasks.push(task);}});
  const text=await response.text();
  return {status:response.status,body:text?JSON.parse(text):null};
 };
 const R='/api/person-subscriptions',hash=()=>crypto.createHash('sha256').update(fs.readFileSync(w.file)).digest('hex');
 let before=hash();
 // The retired NOTIFICATIONS binding (AIR-1142) changes nothing.
 for(const flag of ['off','ON','on'])assert.deepEqual((await call(R,{flag})).body,{contract:'person-subscriptions/1',subscriptions:[]},flag);
 assert.deepEqual((await call(R)).body,{contract:'person-subscriptions/1',subscriptions:[]});
 assert.equal((await call(R,{method:'DELETE'})).status,405);
 assert.equal((await call(R,{method:'POST',body:{personId:ANNA,subscribed:true},origin:'https://evil.test'})).status,403);
 assert.equal((await call(R,{method:'POST',body:{personId:ANNA,subscribed:true},type:'text/plain'})).status,415);
 for(const body of ['{',{},{personId:ANNA},{personId:'x',subscribed:true},{personId:ANNA,subscribed:1},{personId:ANNA,subscribed:true,x:1},'x'.repeat(1100)])assert.equal((await call(R,{method:'POST',body})).status,400,JSON.stringify(body));
 assert.equal((await call(R,{method:'POST',body:{personId:'person:tmdb_actor/404',subscribed:true}})).body.code,'person_not_found');
 assert.deepEqual([hash(),tasks.length],[before,0],'refused requests write and start nothing');

 const on=await call(R,{method:'POST',body:{personId:ANNA,subscribed:true}});
 assert.deepEqual([on.status,on.body.personId,on.body.subscribed],[200,ANNA,true]);
 assert.equal(tasks.length,1);
 const quiet=console.log;console.log=()=>{};
 try{await tasks.pop();}finally{console.log=quiet;}
 assert.deepEqual(w.reasons(),['film:a:person:'+ANNA]);
 before=hash();
 assert.equal((await call(R)).body.subscriptions[0].personId,ANNA);
 assert.equal((await call(R,{method:'HEAD'})).status,200);
 const feed=(await call('/api/notifications')).body;
 assert.deepEqual([feed.groups[0].key,feed.groups[0].person.name,feed.groups[0].items[0].showing.state],[ANNA,'Anna','soon'],'the reconciled reason forms the group of the Person');
 assert.equal(hash(),before,'GET and HEAD write nothing');
 assert.deepEqual((await call('/api/notification-settings')).body.settings.map(row=>row.kind),['anticipated','find','person']);
 assert.deepEqual((await call('/api/notification-settings',{method:'POST',body:{kind:'person',enabled:false}})).body.settings[2],{kind:'person',enabled:false});
 assert.equal((await call(R,{method:'POST',body:{personId:ANNA,subscribed:false}})).body.subscribed,false);
 assert.equal(tasks.length,0,'unsubscribing runs no step');

 // The POST run fails (the window cannot be read): the answer stands and the tick completes the work.
 w.run('DELETE FROM notification_reason;DELETE FROM notification;DELETE FROM notification_setting;');
 w.run('ALTER TABLE published_epg_show RENAME TO published_epg_show_away;');
 assert.equal((await call(R,{method:'POST',body:{personId:ANNA,subscribed:true}})).status,200);
 console.log=()=>{};
 try{await tasks.pop();}finally{console.log=quiet;}
 assert.deepEqual(w.notes(),[]);
 w.run('ALTER TABLE published_epg_show_away RENAME TO published_epg_show;');
 await w.pass(iso(Date.now()));
 assert.equal(w.notes().length,1);
}

console.log('notification-person: all sections passed');
