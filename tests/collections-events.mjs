// AIR-1265 (ADR 0321 decision 8): the `collection` Events and the milestone evaluator on the real migration chain, with Events on D1. Offline scratch sqlite; no network or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import * as Store from '../src/collections-store.js';
const settleOne=(env,{importKey,...entry})=>Store.settleImportItems(env,{importKey,entries:[entry]});
import {listCollections,readCollection} from '../src/collections-read.js';
import {evaluateCollection,evaluateForFilms,sweepCollections,IMPORT_IDLE_MS} from '../src/collection-evaluator.js';
import {runCollectionCommand} from '../src/collections-api.js';
import {milestonePlan} from '../src/domain/collections.js';
// The owner's exclusion list is a global of the built Worker; the direct imports of src need it too.
vm.runInThisContext(fs.readFileSync('src/domain/resolution-acceptance.js','utf8'));

const T='2026-12-01T00:00:00.000Z';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};

// ---- the pure split ----
{
 const plan=(members,current,watched,extra={})=>milestonePlan({baseline:{members:new Map(members),halfEmitted:false,threeQuartersEmitted:false,completionOutstanding:false,importProcessed:false,...extra.baseline},
  current,watched:new Set(watched),imported:new Set(extra.imported??[]),importOpen:!!extra.importOpen,hasProcessedImport:!!extra.processed});
 const kinds=out=>out.events.map(event=>event.kind+':'+event.cause);
 assert.deepEqual(kinds(plan([],['a','b'],['a','b'])),[],'a first fill is silent');
 assert.deepEqual(kinds(plan([['a',false],['b',false],['c',false],['d',false]],['a','b','c','d'],['a','b','c','d'])),
  ['progress_half:viewing','progress_three_quarters:viewing','completed:viewing']);
 assert.deepEqual(kinds(plan([['a',true],['b',false]],['a'],['a'])),['completed:composition'],'a removal completes, and composition emits no percentage mark');
 assert.deepEqual(kinds(plan([['a',true]],[],['a'],{baseline:{completionOutstanding:true}})),['reopened:composition'],'empty is not complete');
 assert.deepEqual(kinds(plan([['a',true]],['a','b'],['a','b'],{imported:['b']})),[],'still complete');
 assert.deepEqual(kinds(plan([['a',false]],['b'],['b'],{imported:['b']})),[],'the first import fills silently');
 assert.deepEqual(kinds(plan([['a',false]],['b'],['b'],{imported:['b'],baseline:{importProcessed:true}})),['completed:composition']);
 const open=plan([['a',false]],['a','b'],['a'],{importOpen:true,imported:['b']});
 assert.deepEqual(kinds(open),['progress_half:viewing','progress_three_quarters:viewing','completed:viewing']);
 assert.deepEqual([...open.members.keys()],['a'],'an open import is not composed yet');
 assert.equal(plan([['a',false],['b',false]],['a','b'],['a'],{baseline:{halfEmitted:true}}).events.length,0,'once per collection');
}

// ---- the real chain ----
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
const EVENTS_D1="UPDATE event_authority SET mode='d1',generation=1,switched_at='"+T+"';";
const film=id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'Film ${id}','${T}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','tmdb','${id.charCodeAt(0)}',1,0);`;
const world=(events=true)=>{const file=migrated();exec(file,OPEN+STAGE_A_OPEN_SQL+(events?EVENTS_D1:'')+['a','b','c','d'].map(film).join(''));return {file,env:{DB:d1Standin(file)}};};

const {file,env}=world();
const events=()=>sql(file,"SELECT type,details FROM event_record ORDER BY seq").map(row=>{assert.equal(row.type,'collection');return JSON.parse(row.details);});
let seen=0;
const news=()=>{const all=events(),fresh=all.slice(seen);seen=all.length;return fresh.map(e=>e.kind+(e.cause?':'+e.cause:''));};
const watch=(id,value=1)=>exec(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,observation_id,source_key,rev,updated_at) VALUES ('film:${id}','watched',${value},'${T}','owner','${(id.charCodeAt(0)+'0'+value).padStart(64,'0')}','k-${id}',1,'${T}') ON CONFLICT(film_id,kind) DO UPDATE SET value=excluded.value,rev=rev+1;`);
const command=body=>runCollectionCommand(env,body,{origin:'site'});
const C='collection:1';

await command({action:'create',id:C,name:'Noir'});
await command({action:'create',id:C,name:'Noir'});
assert.deepEqual(news(),['created'],'a repeated command announces nothing');
for(const id of ['a','b','c','d'])await command({action:'add',collectionId:C,filmId:'film:'+id});
assert.deepEqual(news(),['added','added','added','added']);
await command({action:'add',collectionId:C,filmId:'film:a'});
assert.deepEqual(news(),[]);

// Viewing: 50% once, 75% once, completion every time.
watch('a');watch('b');await evaluateForFilms(env,['film:a']);
assert.deepEqual(news(),['progress_half:viewing']);
await evaluateCollection(env,C);await evaluateCollection(env,C);
assert.deepEqual(news(),[],'idempotent');
watch('b',0);await evaluateCollection(env,C);watch('b');await evaluateCollection(env,C);
assert.deepEqual(news(),[],'the half mark is emitted once per collection');
watch('c');watch('d');
assert.equal((await readCollection(env,{id:C})).completedAt,null,'no date before the history holds one');
const before=sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n;
await Promise.all([evaluateCollection(env,C),evaluateCollection(env,C)]);
assert.deepEqual(news(),['progress_three_quarters:viewing','completed:viewing'],'concurrent callers cannot emit twice');
assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,Number(before)+2);
const dump=()=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<28}).stdout);
const snapshot=dump();
assert.match((await readCollection(env,{id:C})).completedAt,/^\d{4}-/);
assert.match((await listCollections(env,{})).items[0].completedAt,/^\d{4}-/);
assert.equal(dump(),snapshot,'reads write nothing');

// Reopen and complete again, by composition and by viewing.
await command({action:'exclude',collectionId:C,filmId:'film:d'});
assert.deepEqual(news(),['excluded'],'still complete');
await command({action:'restore',collectionId:C,filmId:'film:d'});
watch('d',0);await evaluateCollection(env,C);
assert.deepEqual(news(),['restored','reopened:viewing']);
assert.equal((await readCollection(env,{id:C})).completedAt,null);
await command({action:'exclude',collectionId:C,filmId:'film:d'});
assert.deepEqual(news(),['excluded','completed:composition']);
await command({action:'restore',collectionId:C,filmId:'film:d'});
assert.deepEqual(news(),['restored','reopened:composition']);
await command({action:'exclude_global',filmId:'film:d'});
assert.deepEqual(news(),['excluded_global','completed:composition']);
await command({action:'restore_global',filmId:'film:d'});
assert.deepEqual(news(),['restored_global','reopened:composition']);

// Facts that cannot be read change nothing.
exec(file,`INSERT INTO letterboxd_import_job (id,archive_sha256,generated_at,state,phase,created_at,updated_at) VALUES ('j','${'0'.repeat(64)}','${T}','running','films','${T}','${new Date().toISOString()}');`);
watch('d');
assert.equal((await evaluateCollection(env,C)).reason,'archive_import_running');
assert.deepEqual(news(),[]);
assert.equal((await evaluateCollection(env,C,{now:Date.now()+3600000})).outcome,'evaluated','a stale job does not hold it');
assert.deepEqual(news(),['completed:viewing']);
exec(file,"DELETE FROM letterboxd_import_job;");

// An import: one Event for the batch, one composition change, the first one silent.
const D='collection:2';
await command({action:'create',id:D,name:'Western'});
watch('a');watch('b');
await Store.openImport(env,{importKey:'i1',collectionId:D,source:{sourceKey:'s',name:'Source',url:'https://e.test/s'},items:[{itemKey:'1',filmId:'film:a'},{itemKey:'2',filmId:'film:b'}]});
await settleOne(env,{importKey:'i1',itemKey:'1',filmId:'film:a'});
await evaluateCollection(env,D);
await settleOne(env,{importKey:'i1',itemKey:'2',filmId:'film:b'});
await Store.finishImport(env,{importKey:'i1',state:'processed'});
await Store.finishImport(env,{importKey:'i1',state:'processed'});
await evaluateCollection(env,D);
assert.deepEqual(news(),['created','imported'],'a filled and already watched collection gets no congratulation');
assert.deepEqual(events().at(-1).counts.added,2);
// An idle open import is closed by age by the tick, which also repairs a missed evaluation and walks all collections.
await Store.openImport(env,{importKey:'i2',collectionId:D,source:{sourceKey:'s',name:'Source',url:'https://e.test/s'},items:[{itemKey:'1',filmId:'film:c'},{itemKey:'2',filmId:'film:d'}]});
await settleOne(env,{importKey:'i2',itemKey:'1',filmId:'film:c'});
watch('c',0);
const swept=await sweepCollections(env,{now:Date.now()+IMPORT_IDLE_MS+60000,page:1,pages:5});
assert.deepEqual([swept.closedImports,swept.evaluated],[1,2]);
assert.deepEqual(news(),['reopened:viewing','imported'],'the tick repairs the missed reopening of the first list; the silently complete second has none');
assert.equal(sql(file,'SELECT after_collection_id AS a FROM collection_evaluation_cursor')[0].a,'');

// The served shape carries the Film the way every Event card reads it.
{
 const {readEventFeed}=await import('../src/event-record-reader.js');
 const {legacyShape}=await import('../src/event-legacy-shape.js');
 const served=(await readEventFeed(env,{type:'collection'})).events.map(event=>legacyShape(event)).find(event=>event.kind==='added');
 assert.match(served.film.title,/^Film /);
 assert.match(served.filmId,/^film:/);
}
await command({action:'rename',collectionId:D,name:'Westerns'});
await command({action:'delete',collectionId:D});
assert.deepEqual(news(),['renamed','deleted']);

// Concurrent callers of one transition: the Event id is deterministic, so the loser answers "nothing to do".
{
 const race=world();
 await runCollectionCommand(race.env,{action:'create',id:C,name:'Noir'},{origin:'site'});
 for(const [n,delay] of [0,1,2].entries()){
  const importKey='r'+n;
  await Store.openImport(race.env,{importKey,collectionId:C,source:{sourceKey:'s',name:'Source',url:'https://e.test/s'},items:[{itemKey:'1',filmId:'film:'+'abc'[n]}]});
  await settleOne(race.env,{importKey,itemKey:'1',filmId:'film:'+'abc'[n]});
  const out=await Promise.allSettled([Store.finishImport(race.env,{importKey,state:'processed',at:T}),
   new Promise(done=>setTimeout(done,delay)).then(()=>Store.finishImport(race.env,{importKey,state:'processed',at:'2026-12-01T00:00:00.00'+(n+1)+'Z'}))]);
  assert.deepEqual(out.map(item=>item.status),['fulfilled','fulfilled'],String(out.find(item=>item.reason)?.reason));
  assert.deepEqual(out.map(item=>item.value.changed).sort(),[false,true]);
 }
 assert.equal(sql(race.file,"SELECT COUNT(*) AS n FROM event_record WHERE json_extract(details,'$.kind')='imported'")[0].n,3);
 exec(race.file,['a','b','c'].map(id=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,observation_id,source_key,rev,updated_at) VALUES ('film:${id}','watched',1,'${T}','owner','${id.repeat(64)}','k',1,'${T}');`).join(''));
 await evaluateCollection(race.env,C);
 exec(race.file,"UPDATE personal_fact SET value=0,rev=2;");
 await evaluateCollection(race.env,C);
 exec(race.file,"UPDATE personal_fact SET value=1,rev=3;");
 const both=await Promise.all([evaluateCollection(race.env,C,{now:Date.parse(T)}),evaluateCollection(race.env,C,{now:Date.parse(T)+2})]);
 assert.deepEqual(both.map(item=>item.outcome).sort(),['evaluated','skipped'].sort(),JSON.stringify(both));
 assert.equal(both.find(item=>item.outcome==='skipped').reason,'contended');
 // A full last page wraps at once: the next tick evaluates again.
 for(const id of ['collection:2','collection:3','collection:4'])await runCollectionCommand(race.env,{action:'create',id,name:id},{origin:'site'});
 for(let tick=0;tick<2;tick++)assert.equal((await sweepCollections(race.env,{page:2,pages:2})).evaluated,4);
}

// The last added item settles between the Event's read and the closing UPDATE: the import is still announced, once.
for(const state of ['processed','closed']){
 const race=world(),db=race.env.DB;
 await runCollectionCommand(race.env,{action:'create',id:C,name:'Noir'},{origin:'site'});
 await Store.openImport(race.env,{importKey:'late',collectionId:C,source:{sourceKey:'s',name:'Source',url:'https://e.test/s'},items:[{itemKey:'1',filmId:'film:a'}]});
 let forced=false;
 const wrap=(statement,sql)=>({...statement,bind:(...params)=>wrap(statement.bind(...params),sql),
  all:async()=>{const out=await statement.all();if(!forced&&sql.includes('SUM(source_is_new)')){forced=true;await settleOne(race.env,{importKey:'late',itemKey:'1',filmId:'film:a'});}return out;}});
 const env={DB:{...db,prepare:sql=>wrap(db.prepare(sql),sql),batch:list=>db.batch(list)}};
 assert.equal((await Store.finishImport(env,{importKey:'late',state,at:T})).changed,true);
 assert.equal(forced,true);
 assert.equal(sql(race.file,"SELECT COUNT(*) AS n FROM event_record WHERE json_extract(details,'$.kind')='imported'")[0].n,1,state);
}

// A run of several steps is one composition change: evaluated once, after the whole run.
{
 const many=world(),C3='collection:run';
 exec(many.file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+T+"';");
 const run=(body,more)=>runCollectionCommand(many.env,body,{origin:'mcp',...more});
 await run({action:'create',id:C3,name:'Run'});
 await run({action:'add',collectionId:C3,filmId:'film:a'});
 exec(many.file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,observation_id,source_key,rev,updated_at) VALUES ('film:a','watched',1,'${T}','owner','${'a'.repeat(64)}','k',1,'${T}');`);
 await evaluateCollection(many.env,C3);
 const revision=()=>Number(sql(many.file,'SELECT revision FROM collection_baseline')[0].revision),was=revision(),from=sql(many.file,'SELECT COUNT(*) AS n FROM event_record')[0].n;
 const items=Array.from({length:12},(_,at)=>({itemKey:'n'+at,tmdbId:String(900+at)}));
 const readMovie=async(_,tmdb)=>({id:Number(tmdb),title:'Movie '+tmdb,original_title:'Movie '+tmdb,overview:'A story.',runtime:100,release_date:'1999-05-01',adult:false,genres:[{id:18,name:'драма'}]});
 const out=await run({action:'import',importKey:'long',collectionId:C3,source:{sourceKey:'s',name:'Source',url:'https://e.test/s'},items},{readMovie,runUntil:Date.now()+3600000});
 assert.deepEqual([out.import.state,out.counts.added,out.step.steps>=3],['processed',12,true]);
 const fresh=sql(many.file,`SELECT details FROM event_record WHERE seq>(SELECT COALESCE(MAX(seq),0) FROM (SELECT seq FROM event_record ORDER BY seq LIMIT ${Number(from)})) ORDER BY seq`).map(row=>JSON.parse(row.details)).map(e=>e.kind+(e.cause?':'+e.cause:''));
 assert.deepEqual(fresh.sort(),['imported','reopened:composition']);
 assert.equal(revision(),was+1);
}

// Without Events on D1 the change is stored and nothing is evaluated.
{
 const off=world(false);
 await runCollectionCommand(off.env,{action:'create',id:C,name:'Noir'},{origin:'site'});
 await runCollectionCommand(off.env,{action:'add',collectionId:C,filmId:'film:a'},{origin:'site'});
 assert.equal(sql(off.file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0);
 assert.equal(sql(off.file,'SELECT COUNT(*) AS n FROM collection_manual_addition')[0].n,1);
 assert.equal(sql(off.file,'SELECT COUNT(*) AS n FROM collection_baseline')[0].n,0);
}
// The served feed and the card: a list is linked only while it exists, and an import keeps its two counts apart.
{
 const {pathToFileURL}=await import('node:url');
 const {workerBundle}=await import('./worker-bundle.mjs');
 const fs=(await import('node:fs')).default,vm=(await import('node:vm')).default;
 const {scoped}=await import('../scripts/bundle-scope.mjs');
 const worker=(await import(pathToFileURL(workerBundle().index).href)).default;
 const w=world(),run=body=>runCollectionCommand(w.env,body,{origin:'site'});
 await run({action:'create',id:C,name:'Noir <1>'});
 await run({action:'add',collectionId:C,filmId:'film:a'});
 await run({action:'create',id:'collection:gone',name:'Gone'});
 await run({action:'delete',collectionId:'collection:gone'});
 await run({action:'exclude_global',filmId:'film:d'});
 let reads=0;
 const DB=new Proxy(w.env.DB,{get:(db,key)=>key==='prepare'?text=>{if(/FROM collection WHERE id IN/.test(text))reads++;return db.prepare(text);}:typeof db[key]==='function'?db[key].bind(db):db[key]});
 const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/events'),{DB,BUCKET:{get:async()=>null,head:async()=>null,list:async()=>({objects:[]})}},{waitUntil(){}});
 const served=(await response.json()).events;
 assert.equal(reads,1,'one existence read for the whole page');
 assert.deepEqual(served.filter(e=>e.collectionLive).map(e=>e.collectionId),[C,C]);

 const ctx=vm.createContext({URL,URLSearchParams,Set,Map,Date,Intl,document:{querySelector:()=>null,querySelectorAll:()=>[]},window:{location:{href:'https://iptv.example/'}}});
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ctx);
 const card=event=>{ctx.ev={id:'e',type:'collection',at:T,...event};return vm.runInContext('eventHTML(ev)',ctx);};
 const kinds=['created','renamed','batch','added','excluded','restored','imported','progress_half','progress_three_quarters','completed','reopened'];
 for(const kind of kinds)assert.match(card({kind,collectionId:C,name:'Noir <1>',collectionLive:true}),/<a href="\/collections\/collection%3A1">Noir &lt;1&gt;<\/a>|<a href="\/collections\/collection%3A1">«Noir &lt;1&gt;»<\/a>/,kind);
 assert.doesNotMatch(served.filter(e=>!e.collectionLive).map(card).join(''),/href="\/collections/,'deleted and global Events');
 assert.match(card(served.find(e=>e.kind==='added')),/href="\/film\/a"/,'the Film link stays');

 const imported=(counts,extra={})=>card({kind:'imported',collectionId:C,name:'Noir',source:'Кинопоиск',counts,...extra});
 const main=line=>`<p class="event-line">Источник: Кинопоиск</p><p class="event-line">${line}</p>`;
 const none={added:0,sourceAdded:0,excluded:0,hidden:0,unresolved:0,refused:0,pending:0};
 // The three live payloads of the acceptance: no repeat under «Подробности», and no empty block.
 for(const [counts,line] of [[{added:10,sourceAdded:10},'Добавлено: 10 · Обновлено: 10'],[{added:1,sourceAdded:0},'Добавлено: 1']]){
  const html=imported({...none,...counts});
  assert.ok(html.includes(main(line)),line);
  assert.doesNotMatch(html,/<details|Подробности/,line);
 }
 const first=imported({...none,added:23,excluded:1});
 assert.ok(first.includes(main('Добавлено: 23')+'<details class="event-details"><summary>Подробности</summary><dl><div><dt>Исключено</dt><dd>1</dd></div></dl></details>'));
 // Unresolved, refused and pending are visible at once and not repeated below.
 const mixed=imported({added:2,sourceAdded:3,excluded:1,hidden:4,unresolved:5,refused:6,pending:7});
 assert.ok(mixed.includes(main('Добавлено: 2 · Обновлено: 3 · Не распознано: 5 · Отклонено: 6 · Не обработано: 7')+'<details'));
 assert.equal(mixed.slice(mixed.indexOf('<details')).replace(/<[^>]+>/g,' ').replace(/ +/g,' ').trim(),'Подробности Исключено 1 Скрыто 4');
 assert.ok(imported({added:0,sourceAdded:4}).includes(main('Обновлено: 4')));
 // A legacy or damaged record: an absent or unknown count is neither a zero nor a number.
 for(const counts of [undefined,{},{added:null,excluded:'1'}])assert.doesNotMatch(imported(counts),/Добавлено|Обновлено|Исключено|<details/);
 assert.doesNotMatch(card({kind:'imported',name:'Noir',counts:{added:1}}),/Обновлено|Источник|<details/,'an unknown field is not a zero');
 // A batch count is the Films the change was news for, never worded as new or returned members.
 for(const [change,count,title] of [['add',32,'Ручное добавление в LIST: 32 фильма'],['add',1,'Ручное добавление в LIST: 1 фильм'],['add',5,'Ручное добавление в LIST: 5 фильмов'],
  ['remove',21,'Убрано из LIST: 21 фильм'],['restore',2,'Снято исключение в LIST: 2 фильма'],['exclude_global',2,'Исключено из всех списков: 2 фильма'],['restore_global',11,'Снято исключение из всех списков: 11 фильмов']]){
  const html=card({kind:'batch',change,count,...(change.endsWith('global')?{}:{collectionId:C,name:'Noir',collectionLive:true})});
  assert.ok(html.includes('<p class="event-title">'+title.replace('LIST','<a href="/collections/collection%3A1">«Noir»</a>')+'</p>'),change+' '+count);
 }
 ctx.ev={type:'collection',kind:'imported',name:'Noir',collectionId:C,collectionLive:true};
 assert.equal(vm.runInContext('eventToastDetail(ev)',ctx),'«Noir» импорт');
}
console.log('collections-events ok');
