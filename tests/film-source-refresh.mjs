// AIR-1322 (ADR 0338): the Film source recheck, the TMDB changes feed, the safety pass, the comparison and the flag, on the real migrated schema with injected fetches. Synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import * as F from '../src/film-source-refresh.js';
import * as R from '../src/film-release.js';
import * as W from '../src/catalog-enrichment-workflow.js';
import {fetchTmdbChanges} from '../src/catalog-enrichment-sources.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-refresh-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
exec(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-26T14:12:00.000Z';
let tick=0,worldNo=0,offset=0;
const clock=()=>new Date(Date.parse(T)+offset+(tick++)*1000).toISOString();
const DAY=86400000;
function world(ids,{flag='on',mode='enforce',tv=[]}={}){
 offset=0;
 const file=path.join(root,'w'+(worldNo++)+'.sqlite');
 fs.copyFileSync(template,file);
 const films=[...ids.map(id=>['film:tmdb:'+id,'tmdb',id]),...tv.map(id=>['film:lb:tv'+id,'tmdb_tv',id])];
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +`INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${EMPTY}','${EMPTY}','2026-11-11T09:00:01.000Z');`
  +films.map(([film,scheme,id])=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${film}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('${film}','${scheme}','${id}',1,0,NULL);`).join('')
  +`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`
  +"DELETE FROM enrichment_signal WHERE kind='anchor_changed';"
  +films.map(([film])=>`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('present','${film}','','',1,'pending','${T}') ON CONFLICT DO NOTHING;`).join('')
  +(mode==='off'?'':`UPDATE film_metadata_provenance_control SET mode='enforce',revision=2,updated_at='${T}',updated_by='test';`)
  +(mode==='hold'?`UPDATE film_metadata_provenance_control SET mode='hold',revision=3,updated_at='${T}',updated_by='test';`:''));
 return {file,env:{DB:d1Standin(file),FILM_SOURCE_REFRESH:flag}};
}
const res=(status,body)=>({status,ok:status<300,headers:{get:()=>null},text:async()=>JSON.stringify(body),body:null});
const facts={},changed={ids:[]},fail={feed:null,detail:{}};
function upstream(){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  if(url.startsWith('https://query.wikidata.org/'))return res(200,{results:{bindings:[]}});
  const parsed=new URL(url);
  if(parsed.pathname==='/3/movie/changes'){
   if(fail.feed==='malformed')return res(200,{});
   if(fail.feed)return res(fail.feed,{});
   return res(200,{results:changed.ids.map(id=>({id,adult:false})),page:Number(parsed.searchParams.get('page')),total_pages:1});
  }
  const match=/\/3\/(movie|tv)\/(\d+)/.exec(url);
  const id=Number(match[2]);
  if(fail.detail[id])return res(fail.detail[id],{});
  const common={id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{overview:'Описание',title:'Название',name:'Название'}}]},images:{posters:[]}};
  return res(200,match[1]==='tv'
   ?{...common,first_air_date:'2015-04-01',status:'Ended',original_name:'O'+id,aggregate_credits:{cast:[],crew:[]},...facts[id]}
   :{...common,runtime:100,release_date:'1999-03-30',status:'Released',original_title:'O'+id,credits:{cast:[{id:7000+id,name:'A',original_name:'A',order:0}],crew:[]},...facts[id]});
 };
 impl.calls=calls;
 impl.feed=()=>calls.filter(url=>url.includes('/movie/changes'));
 impl.detail=()=>calls.filter(url=>/themoviedb\.org\/3\/(movie|tv)\/\d/.test(url));
 return impl;
}
async function run(w,up=upstream()){
 let out,stops=0;
 do{out=await D.drain(w.env,{runId:'run-'+(tick++),clock,tools:{},fetchImpl:up});}while(out.stop==='handover'&&++stops<10);
 return {...out,up};
}
const parts=(w,film)=>rows(w.file,`SELECT part,status,refresh_epoch,plan_epoch,source_version,json_extract(film_json,'$.refresh') AS refresh FROM catalog_enrichment_state WHERE film_id='${film}' AND source IN ('tmdb','*') AND part<>'release' ORDER BY part`);
const release=(w,film)=>rows(w.file,`SELECT recheck_at,failures FROM catalog_enrichment_state WHERE film_id='${film}' AND part='release'`)[0];
const cursor=(w,name=F.FEED_PROJECTION)=>{const row=rows(w.file,`SELECT summary_json FROM projection_run WHERE projection='${name}'`)[0];return row&&JSON.parse(row.summary_json);};
const epochs=(w,film)=>parts(w,film).map(row=>[row.part,row.refresh_epoch,row.status]);
const synopsis=(w,film)=>rows(w.file,`SELECT synopsis,runtime FROM film_metadata WHERE film_id='${film}'`)[0];
const translation=text=>({translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{overview:text,title:'Название'}}]}});

// ---- the flag ----
{
 const env=value=>({FILM_SOURCE_REFRESH:value});
 assert.deepEqual([undefined,'','yes','off','observe','on'].map(value=>F.refreshFlag(env(value))),['off','off','off','off','observe','on']);
 assert.equal(await F.refreshMode(world([],{flag:'on',mode:'enforce'}).env),'on');
 for(const mode of ['off','hold'])assert.equal(await F.refreshMode(world([],{flag:'on',mode}).env),'observe',mode);
}
// the feed answer is accepted only when well formed
{
 const answer=body=>fetchTmdbChanges({},{day:'2026-11-25',page:1,fetchImpl:async()=>res(200,body)});
 assert.deepEqual(await answer({results:[],page:1,total_pages:0}),{status:'ok',ids:[],totalPages:0});
 for(const body of [{},{results:[],page:2,total_pages:1},{results:null,page:1,total_pages:1}])assert.equal((await answer(body)).status,'failed');
}

// ---- off: nothing is read from the feed and nothing is marked ----
{
 const w=world([1],{flag:'off'});
 await run(w);
 offset+=400*DAY;
 const out=await run(w);
 assert.equal(out.up.feed().length,0);
 assert.equal(release(w,'film:tmdb:1').recheck_at,null);
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM projection_run WHERE projection LIKE 'film_source_refresh%'")[0].n,0);
}

// ---- an unchanged movie, TV Film and identity-corrected Film reopen nothing ----
{
 const w=world([1,2],{tv:[9]});
 await run(w);
 // the identity of film 2 is corrected and it is enriched again
 exec(w.file,"UPDATE film_external_id SET value='22' WHERE film_id='film:tmdb:2';INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('anchor_changed','film:tmdb:2','','',50,'pending','"+T+"') ON CONFLICT DO UPDATE SET version=50,state='pending'");
 offset+=3600000*5;
 await run(w);
 const films=['film:tmdb:1','film:tmdb:2','film:lb:tv9'];
 const before=films.map(film=>epochs(w,film));
 for(const film of films)assert.ok(parts(w,film).some(row=>row.part==='core'&&row.status.startsWith('complete')),film+' is enriched');
 // the safety pass: 91 days later every Film is marked, read in full and compared
 offset+=91*DAY;
 const out=await run(w);
 assert.deepEqual(films.map(film=>epochs(w,film)),before,'equal answers reopen nothing');
 assert.equal(out.counts.refreshReopened,0);
 assert.ok(out.up.detail().filter(url=>url.includes('append_to_response')).length>=3,'the full detail is read');
 for(const film of films)assert.equal(rows(w.file,`SELECT observed_at>'${new Date(Date.parse(T)+90*DAY).toISOString()}' AS fresh FROM film_release WHERE film_id='${film}'`)[0].fresh,1,film);
 assert.equal(cursor(w,F.DAY_PROJECTION).reopened,undefined);

 // ---- a feed entry: the changed part alone is reopened, marked, and the producer applies it ----
 facts[1]=translation('Новое описание');
 changed.ids=[1,777777];
 offset+=2*DAY;
 const epoch=rows(w.file,"SELECT plan_epoch FROM catalog_enrichment_state WHERE film_id='film:tmdb:1' AND part='film'")[0].plan_epoch;
 const again=await run(w);
 assert.ok(again.up.feed().length>=1);
 assert.equal(again.counts.refreshReopened,1);
 assert.equal(synopsis(w,'film:tmdb:1').synopsis,'Новое описание');
 const after=parts(w,'film:tmdb:1');
 assert.equal(after.find(row=>row.part==='core').status,'complete');
 assert.equal(after.find(row=>row.part==='core').refresh,null,'the mark goes when the part settles');
 assert.equal(after.find(row=>row.part==='credits').refresh_epoch,before[0].find(([part])=>part==='credits')[1],'unchanged credits are not planned again');
 assert.equal(after.find(row=>row.part==='film').plan_epoch,epoch+1);
 assert.equal(cursor(w,F.DAY_PROJECTION).reopened,1);
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM film WHERE id LIKE '%777777%'")[0].n,0,'nothing is admitted from the feed');
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM enrichment_signal WHERE kind='source_changed'")[0].n,0,'no signal');
 delete facts[1];changed.ids=[];

 // ---- an original title that changed reopens core; a missing digest is only recorded ----
 exec(w.file,"UPDATE catalog_enrichment_state SET film_json=json_remove(film_json,'$.originalTitleDigest') WHERE film_id='film:tmdb:1' AND part='core'");
 facts[1]={...translation('Новое описание'),original_title:'Changed'};
 changed.ids=[1];offset+=2*DAY;
 assert.equal((await run(w)).counts.refreshReopened,0,'recorded only');
 assert.ok(rows(w.file,"SELECT json_extract(film_json,'$.originalTitleDigest') AS d FROM catalog_enrichment_state WHERE film_id='film:tmdb:1' AND part='core' AND source='tmdb'")[0].d);
 facts[1]={...translation('Новое описание'),original_title:'Changed again'};
 offset+=2*DAY;
 assert.equal((await run(w)).counts.refreshReopened,1);
 offset+=2*DAY;
 assert.equal((await run(w)).counts.refreshReopened,0,'no loop');
 // an alternative title the Film lacks reopens localization
 facts[1]={...facts[1],alternative_titles:{titles:[{iso_3166_1:'RU',title:'Другое название'}]}};
 offset+=2*DAY;
 assert.equal((await run(w)).counts.refreshReopened,1);
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM film_alias WHERE film_id='film:tmdb:1' AND value='Другое название'")[0].n,1);
 offset+=2*DAY;
 assert.equal((await run(w)).counts.refreshReopened,0);
 delete facts[1];changed.ids=[];

 // ---- a locked core is not reopened ----
 exec(w.file,"INSERT INTO film_dimension (film_id,dimension,status,authority,updated_at) VALUES ('film:tmdb:1','metadata','reviewed','owner','"+T+"') ON CONFLICT(film_id,dimension) DO UPDATE SET status='reviewed',authority='owner'");
 facts[1]={...translation('Ещё новее'),original_title:'Changed again',alternative_titles:{titles:[{iso_3166_1:'RU',title:'Другое название'}]}};
 changed.ids=[1];offset+=2*DAY;
 const locked=epochs(w,'film:tmdb:1');
 await run(w);
 assert.deepEqual(epochs(w,'film:tmdb:1'),locked);
 delete facts[1];changed.ids=[];

 // ---- the first `not found` reopens the completed TMDB core once ----
 fail.detail[22]=404;changed.ids=[22];offset+=2*DAY;
 const core=()=>rows(w.file,"SELECT status,json_extract(film_json,'$.refresh') AS refresh,json_extract(film_json,'$.notFound') AS gone,refresh_epoch FROM catalog_enrichment_state WHERE film_id='film:tmdb:2' AND part='core' AND source='tmdb'")[0];
 const was=core().refresh_epoch;
 await run(w);
 assert.deepEqual([core().gone,core().refresh,core().refresh_epoch],['22',1,was+1]);
 assert.equal(release(w,'film:tmdb:2').failures,1);
 // a backing-off row keeps its time when the feed names the Film again
 const backoff=release(w,'film:tmdb:2').recheck_at;
 offset+=3600000;
 exec(w.file,"UPDATE projection_run SET summary_json=json_set(summary_json,'$.day','2026-11-20') WHERE projection='"+F.FEED_PROJECTION+"'");
 await run(w);
 assert.equal(release(w,'film:tmdb:2').recheck_at,backoff);
 delete fail.detail[22];changed.ids=[];
}

// ---- observe: its own cursor and counts, nothing else ----
{
 const w=world([1],{flag:'observe'});
 await run(w);
 const snapshot=()=>JSON.stringify([rows(w.file,'SELECT * FROM catalog_enrichment_state ORDER BY film_id,part,source,slot').map(({updated_at:_u,...row})=>row),rows(w.file,'SELECT * FROM film_release')]);
 const before=snapshot();
 facts[1]=translation('Другое');changed.ids=[1,5];offset+=2*DAY;
 const out=await run(w);
 assert.equal(snapshot(),before,'observe marks, observes and records nothing');
 const observed=cursor(w,F.OBSERVE_PROJECTION);
 assert.equal(observed.first,'2026-11-25');
 assert.ok(observed.counts.matched>=1&&observed.counts.sampled>=1&&observed.counts.core>=1);
 assert.equal(cursor(w),undefined,'the cursor of on is untouched');
 assert.equal(out.counts.refresh.mode,'observe');
 // `on` starts at the first day observe read
 w.env.FILM_SOURCE_REFRESH='on';
 const on=await run(w);
 assert.ok(on.up.feed()[0].includes('start_date=2026-11-25&end_date=2026-11-25'));
 delete facts[1];changed.ids=[];
}

// ---- a failing page keeps the cursor, is skipped after a few runs and counted ----
{
 const w=world([1]);
 await run(w);
 offset+=2*DAY;
 fail.feed='malformed';
 const days=[];
 for(let attempt=0;attempt<F.FEED_PAGE_TRIES;attempt++){await run(w);days.push(cursor(w).day);offset+=3600000;}
 assert.equal(days[0],days[1]);
 assert.notEqual(days[2],days[1],'the refused day is left to the safety pass');
 assert.equal(cursor(w).skipped,1);
 // a rate limit costs no try
 fail.feed=429;offset+=2*3600000;
 const tries=cursor(w).tries||0,day=cursor(w).day;
 await run(w);
 assert.deepEqual([cursor(w).tries||0,cursor(w).day],[tries,day]);
 fail.feed=null;
 // days older than 90 are skipped
 offset+=200*DAY;
 const out=await run(w);
 assert.ok(out.up.feed()[0].includes('start_date='+new Date(Date.parse(clock())-90*DAY).toISOString().slice(0,10)));
 assert.equal(out.up.feed().length,F.FEED_PAGES_PER_RUN*1,'a bounded number of pages per run');
}

// ---- the daily cap stops the lane; due rows stay due; the parked wake is the next day ----
{
 const w=world([1]);
 await run(w);
 const now=clock();
 exec(w.file,`INSERT INTO projection_run (projection,summary_json) VALUES ('${F.DAY_PROJECTION}','{"day":"${now.slice(0,10)}","reopened":${F.REOPEN_CAP},"passDay":"${now.slice(0,10)}"}') ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json; UPDATE catalog_enrichment_state SET recheck_at='2026-01-01T00:00:00.000Z' WHERE part='release'`);
 const out=await run(w);
 assert.equal(out.counts.releaseChecks,0);
 assert.equal((await R.dueReleaseRows(w.env,{now:clock()})).length,1);
 assert.equal(out.stop,'parked');
 assert.equal(out.scheduled,true,'a park for the refresh alone is not deferred work');
 assert.equal(await D.earliestWake(w.env,{now:clock()}),null);
}

// ---- a refresh-reopened core is an earned core: not "lacks core", still ready ----
{
 const w=world([1]);
 await run(w);
 exec(w.file,"UPDATE catalog_enrichment_state SET status='due',film_json=json_set(film_json,'$.refresh',1) WHERE film_id='film:tmdb:1' AND part='core' AND source='tmdb'");
 const due=await D.dueFilms(w.env,{now:clock()});
 const all=[...due.live,...due.background];
 assert.deepEqual(all.map(item=>[item.filmId,!!item.core]),[['film:tmdb:1',false]]);
 assert.deepEqual([...due.core.live,...due.core.background],[]);
 exec(w.file,"UPDATE catalog_enrichment_state SET film_json=json_remove(film_json,'$.refresh') WHERE film_id='film:tmdb:1' AND part='core'");
 const unmarked=await D.dueFilms(w.env,{now:clock()});
 assert.deepEqual([...unmarked.live,...unmarked.background].map(item=>!!item.core),[true],'an unmarked due core lacks core');
}
// ---- only refresh work under an EPG publication hold: a yield until the hold ends, never a park with runnable work ----
{
 const w=world([1]);
 await run(w);
 offset+=2*DAY; // a feed day and a safety pass are due; no release row is
 const until=new Date(Date.parse(clock())+3600000).toISOString(),up=upstream();
 for(let i=0;i<2;i++){
  const out=await D.drain(w.env,{runId:'held-'+i,clock,tools:{},fetchImpl:up,shouldYield:async()=>({until:Date.parse(until),evidence:'epg_publication'})});
  assert.deepEqual([out.stop,out.wakeAt],['yield',until]);
 }
 assert.equal(up.calls.length,0);
 // the Workflow: one wait per drain while held, and the instance moves on when the hold is over
 w.env.CATALOG_ENRICHMENT_WORKFLOW={create:async()=>{},get:async()=>({sendEvent:async()=>{}})};
 const log=[];let held=2,waits=0;
 const step={do:async(name,fn)=>{log.push(name);return fn();},sleep:async()=>{},waitForEvent:async()=>{
  log.push('wait');
  // after the hold and the parked wait for the next refresh time, the owner's pause ends the instance
  if(++waits===3)exec(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
  throw new Error('timeout');
 }};
 await W.run(w.env,{instance:'ce-00000001'},step,{tools:{},fetchImpl:up,clock,shouldYield:async()=>held-->0?{until:Date.parse(until)}:null});
 const drains=log.filter(name=>name.startsWith('drain-')).length;
 assert.equal(waits,3);
 assert.ok(drains<=5,'no drain loop: '+log.join(' '));
 assert.ok(up.feed().length>=1,'the feed is read after the hold');
}

// ---- a failing detail answer pauses the whole lane; no back to back retries over the backlog ----
{
 const ids=[100,101,102,103,104],w=world(ids);
 await run(w);
 exec(w.file,"UPDATE catalog_enrichment_state SET recheck_at='2026-01-01T00:00:00.000Z' WHERE part='release'");
 for(const id of ids)fail.detail[id]=500;
 const up=upstream();
 const out=await run(w,up);
 assert.equal(up.detail().length,1,'one request, then the lane waits');
 assert.equal(await D.hasRunnableWork(w.env,{now:clock()}),false);
 assert.equal(out.stop,'parked');
 assert.ok(Date.parse(out.wakeAt)-Date.parse(clock())<=5*60000);
 await run(w,up);
 assert.equal(up.detail().length,1,'still paused');
 offset+=6*60000;
 await run(w,up);
 assert.equal(up.detail().length,2,'the next row, after the pause');
 assert.equal(cursor(w,F.PAUSE_PROJECTION).lane.streak,2);
 for(const id of ids)delete fail.detail[id];
 offset+=16*60000;
 await run(w,up);
 assert.equal(cursor(w,F.PAUSE_PROJECTION).lane,undefined,'a success ends the pause');
}

// ---- an exception in the feed or in the safety pass leaves a wait, so it is not repeated at once ----
for(const [key,projection] of [['feed',F.FEED_PROJECTION],['pass',F.DAY_PROJECTION]]){
 const w=world([1]);
 await run(w);
 offset+=2*DAY;
 if(key==='feed')exec(w.file,`CREATE TRIGGER broken BEFORE UPDATE ON projection_run WHEN OLD.projection='${projection}' BEGIN SELECT RAISE(ABORT,'broken'); END`);
 else exec(w.file,`CREATE TRIGGER broken BEFORE UPDATE ON projection_run WHEN OLD.projection='${projection}' BEGIN SELECT RAISE(ABORT,'broken'); END`);
 const up=upstream();
 await run(w,up);
 const calls=up.feed().length;
 assert.ok(cursor(w,F.PAUSE_PROJECTION)[key].until,key);
 assert.equal(await D.hasRunnableWork(w.env,{now:clock()}),false,key);
 await run(w,up);
 assert.equal(up.feed().length,calls,key+': not retried at once');
}

// ---- transport failures and a refused credential never drop a feed day; a malformed page does ----
{
 const w=world([1]);
 await run(w);
 offset+=2*DAY;
 await run(w);
 offset+=DAY;
 for(const status of [500,401,403,503,500,500]){
  fail.feed=status;
  await run(w);
  offset+=7*3600000;
 }
 assert.equal(cursor(w).skipped,undefined);
 assert.equal(cursor(w).stalls,6);
 fail.feed=null;
}

// ---- a difference found after a producer step at the cap asks the Film again the next day ----
{
 const w=world([1]);
 await run(w);
 const now=clock();
 exec(w.file,`INSERT INTO projection_run (projection,summary_json) VALUES ('${F.DAY_PROJECTION}','{"day":"${now.slice(0,10)}","reopened":${F.REOPEN_CAP},"passDay":"${now.slice(0,10)}"}') ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json`);
 const lease=await import('../src/catalog-enrichment-store.js');
 const leaseId='lease-cap-test',generation=(await lease.readControl(w.env)).generation;
 assert.equal((await lease.acquireLease(w.env,{leaseId,now:clock()})).acquired,true);
 const {parseTmdb}=await import('../src/catalog-enrichment-sources.js');
 const answer=parseTmdb({id:1,runtime:100,original_title:'O1',genres:[{id:18,name:'G'}],credits:{cast:[],crew:[]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{overview:'Новое',title:'Название'}}]},images:{posters:[]}},'1');
 const found=await F.compareFilm(w.env,{filmId:'film:tmdb:1',token:'1',answer,leaseId,generation,now:clock()});
 assert.deepEqual([found.capped,found.reopened],[true,false]);
 assert.equal(release(w,'film:tmdb:1').recheck_at,new Date(Date.parse(now.slice(0,10))+DAY).toISOString());
}

// ---- a refresh offers no TMDB runtime over a stored one that is Letterboxd's, attributed or not ----
for(const attributed of [false,true]){
 const {tools,lbPage,movie,res:page}=await import('./catalog-enrichment-fixtures.mjs');
 const w=world([603]);
 exec(w.file,"INSERT INTO film_external_id VALUES ('film:tmdb:603','letterboxd','abc',1,0,NULL)");
 let runtime=136;const feedIds=[];
 const impl=async url=>{
  url=String(url);
  if(url.startsWith('https://boxd.it/'))return page(301,'',{location:'https://letterboxd.com/film/the-matrix/'});
  if(url.startsWith('https://letterboxd.com/film/'))return page(200,lbPage());
  if(url.includes('/movie/changes'))return res(200,{results:feedIds.map(id=>({id})),page:1,total_pages:1});
  if(url.startsWith('https://api.themoviedb.org/'))return res(200,movie({runtime}));
  return res(200,{results:{bindings:[]}});
 };
 const go=async()=>{let out,stops=0;do{out=await D.drain(w.env,{runId:'lb-'+(tick++),clock,tools,fetchImpl:impl});}while(out.stop!=='parked'&&out.stop!=='idle'&&++stops<10);return out;};
 await go();offset+=3600000;await go();
 assert.equal(synopsis(w,'film:tmdb:603').runtime,136);
 if(!attributed)exec(w.file,"DELETE FROM film_metadata_field WHERE film_id='film:tmdb:603' AND field='runtime'");
 runtime=150;feedIds.push(603);offset+=2*DAY;
 await go();
 assert.equal(cursor(w,F.DAY_PROJECTION).reopened,1,'the TMDB core version changed');
 assert.equal(synopsis(w,'film:tmdb:603').runtime,136,attributed?'attributed':'unattributed with a Letterboxd anchor');
}
console.log('film-source-refresh: ok');
