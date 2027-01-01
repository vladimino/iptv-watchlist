// AIR-1267 (ADR 0321 decision 5): release facts of a Film and the release part of Catalog Enrichment, on the real migrated schema with injected fetches. Synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import * as S from '../src/catalog-enrichment-store.js';
import * as R from '../src/film-release.js';
import {releaseOf} from '../src/catalog-enrichment-sources.js';

// ---- typed facts: date, status, provenance ----
assert.deepEqual(releaseOf({release_date:'1999-03-30',status:'Released'},'release_date'),{date:'1999-03-30',status:'Released'});
for(const date of ['','1999',"1999-03",'2027-02-30','1999-03-30T00:00:00Z',null,1999])assert.equal(releaseOf({release_date:date},'release_date').date,null,String(date));
assert.equal(releaseOf({status:''},'release_date').status,null);
assert.equal(releaseOf({status:'x'.repeat(41)},'release_date').status,null);
const movie=(date,status)=>({date,status,source:'tmdb_movie'}),tv=(date,status)=>({date,status,source:'tmdb_tv'});
const TODAY='2026-12-30';
assert.equal(R.releaseState(movie('2026-12-30',null),TODAY),'released','today is released');
assert.equal(R.releaseState(movie('2026-12-31','Released'),TODAY),'unreleased','the date decides over the status');
assert.equal(R.releaseState(movie('2020-01-01','Planned'),TODAY),'released');
assert.equal(R.releaseState(movie(null,'Released'),TODAY),'released');
for(const status of ['Rumored','Planned','In Production','Post Production'])assert.equal(R.releaseState(movie(null,status),TODAY),'unreleased',status);
for(const status of ['Canceled',null,'Something'])assert.equal(R.releaseState(movie(null,status),TODAY),'unknown',String(status));
assert.equal(R.releaseState(tv(null,'Returning Series'),TODAY),'released');
assert.equal(R.releaseState(tv(null,'Ended'),TODAY),'released');
assert.equal(R.releaseState(null,TODAY),'unknown');
assert.equal(R.madridToday(Date.parse('2026-12-30T23:30:00.000Z')),'2026-12-31','the Europe/Madrid day');

const AT='2026-12-30T10:12:00.000Z';
const at=(facts,year=null)=>R.releaseRecheckAt(facts,{now:AT,year});
assert.equal(at(movie('1999-03-30','Released')),null,'confirmed released is not asked again');
assert.equal(at(tv('1999-03-30','Canceled')),null);
assert.equal(at(movie('2027-01-01','Planned')),'2027-01-02T01:00:00.000Z','the day after the date');
assert.equal(at(movie('2027-09-01','Planned')),'2027-01-06T11:00:00.000Z','a far date is asked weekly, so a postponement is seen');
assert.equal(at(movie('2026-12-01','Post Production')),'2027-01-06T11:00:00.000Z');
assert.equal(at(movie(null,'Planned')),'2027-01-29T11:00:00.000Z');
assert.equal(at(movie('2000-01-01','Planned')),'2027-06-28T11:00:00.000Z','a stale record is asked rarely');
assert.equal(at(movie(null,null),2001),'2027-06-28T11:00:00.000Z');

// ---- on the real schema ----
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-release-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
exec(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-26T10:12:00.000Z';
let tick=0,worldNo=0;
const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
function world(ids){
 const file=path.join(root,'w'+(worldNo++)+'.sqlite');
 fs.copyFileSync(template,file);
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +`INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'${EMPTY}','${EMPTY}','2026-11-11T09:00:01.000Z');`
  +ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);`).join('')
  +`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`
  +"DELETE FROM enrichment_signal WHERE kind='anchor_changed';"
  +ids.map(id=>`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('present','film:tmdb:${id}','','',1,'pending','${T}') ON CONFLICT DO NOTHING;`).join(''));
 return {file,env:{DB:d1Standin(file)}};
}
const res=(status,body)=>({status,ok:status<300,headers:{get:()=>null},text:async()=>JSON.stringify(body),body:null});
const facts={};
function upstream({down=false}={}){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  if(url.startsWith('https://query.wikidata.org/'))return res(200,{results:{bindings:[]}});
  const match=/\/3\/(movie|tv)\/(\d+)/.exec(url);
  if(down)return res(503,{});
  const id=Number(match[2]),fact=facts[id]||{};
  return res(200,{id,runtime:100,overview:'s',poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[],crew:[]},translations:{translations:[]},images:{posters:[]},...fact});
 };
 impl.calls=calls;impl.tmdb=()=>calls.filter(url=>url.includes('themoviedb'));
 return impl;
}
const run=(w,fetchImpl,now=clock)=>D.drain(w.env,{runId:'run-'+(tick++),clock:now,tools:{},fetchImpl});
const releases=file=>rows(file,'SELECT film_id,source,source_id,release_date,release_status FROM film_release ORDER BY film_id');
const parts=file=>rows(file,"SELECT film_id,status,anchor,recheck_at FROM catalog_enrichment_state WHERE part='release' ORDER BY film_id");

// a new Film: the facts come from the detail the producer already fetched, with no extra TMDB request; settled rows are in no queue
{
 facts[1]={release_date:'1999-03-30',status:'Released'};
 facts[2]={release_date:'',status:'Planned'};
 facts[3]={release_date:'2027-05-01',status:'Post Production'};
 const w=world([1,2,3]),up=upstream();
 await run(w,up);
 // release facts come from the same detail request: one distinct URL per Film (a live Film's passes repeat it, with or without the release part)
 assert.deepEqual([new Set(up.tmdb()).size,up.tmdb().length],[3,6],'no request of its own for the release facts');
 assert.deepEqual(releases(w.file),[
  {film_id:'film:tmdb:1',source:'tmdb_movie',source_id:'1',release_date:'1999-03-30',release_status:'Released'},
  {film_id:'film:tmdb:2',source:'tmdb_movie',source_id:'2',release_date:null,release_status:'Planned'},
  {film_id:'film:tmdb:3',source:'tmdb_movie',source_id:'3',release_date:'2027-05-01',release_status:'Post Production'},
 ]);
 const state=parts(w.file);
 assert.deepEqual(state.map(row=>row.status),['complete','complete','complete']);
 assert.equal(state[0].recheck_at,null);
 assert.ok(state[1].recheck_at&&state[2].recheck_at);
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM catalog_enrichment_state WHERE part='release' AND status IN ('due','deferred_repair','needs_attention')")[0].n,0);
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM catalog_enrichment_state WHERE part='core' AND status IN ('complete','complete_with_gaps')")[0].n,3,'the other parts settle as before');

 // the read contract: every id answered, unknown for no row
 const read=await R.readFilmReleaseStates(w.env,['film:tmdb:1','film:tmdb:2','film:tmdb:3','film:tmdb:999'],{now:T});
 assert.deepEqual([...read.values()].map(item=>item.state),['released','unreleased','unreleased','unknown']);
 assert.equal(read.get('film:tmdb:999').observedAt,null);

 // nothing is runnable until the recheck is due; a postponement replaces the date, a released answer ends the rechecks
 assert.equal(await D.hasRunnableWork(w.env,{now:clock()}),false);
 const later=()=>new Date(Date.parse(clock())+40*86400000).toISOString();
 assert.equal(await D.hasRunnableWork(w.env,{now:later()}),true);
 facts[2]={release_date:'2026-12-01',status:'Released'};
 facts[3]={release_date:'2027-09-01',status:'Post Production'};
 const again=upstream();
 const out=await run(w,again,later);
 assert.equal(out.counts.releaseChecks,2);
 // (these Films have no Russian data, so the AIR-1292 recheck may ask for their full detail after the release lane: `tests/film-russian-recheck.mjs`)
 assert.deepEqual(again.tmdb().filter(url=>!url.includes('append_to_response')).map(url=>new URL(url).pathname+new URL(url).search).sort(),['/3/movie/2','/3/movie/3'],'the recheck asks for the movie alone; a confirmed Film is not asked');
 assert.deepEqual(releases(w.file).map(row=>row.release_date),['1999-03-30','2026-12-01','2027-09-01']);
 assert.equal(parts(w.file)[1].recheck_at,null);
 assert.ok(parts(w.file)[2].recheck_at);
 // (hasRunnableWork may still be true here: these Films carry no Russian data, so the AIR-1292 recheck is owed; no release row is due again)
 assert.deepEqual(await R.dueReleaseRows(w.env,{now:later()}),[],'no loop');

 // a held row is not picked
 exec(w.file,"UPDATE catalog_enrichment_state SET held=1,recheck_at='2026-01-01T00:00:00.000Z' WHERE part='release' AND film_id='film:tmdb:3'");
 assert.deepEqual(await R.dueReleaseRows(w.env,{now:clock()}),[]);
 // an outage postpones every due row and ends the lane after one request
 exec(w.file,"UPDATE catalog_enrichment_state SET held=0,recheck_at='2026-01-01T00:00:00.000Z' WHERE part='release'");
 const down=upstream({down:true});
 await run(w,down);
 assert.equal(down.tmdb().filter(url=>!url.includes('append_to_response')).length,1);
 assert.equal((await R.dueReleaseRows(w.env,{now:clock()})).length,0);
 assert.equal(releases(w.file).length,3,'stored facts survive an outage');
 // a Film that lost its id keeps no facts of it
 exec(w.file,"UPDATE film_external_id SET trusted=0 WHERE film_id='film:tmdb:3'; UPDATE catalog_enrichment_state SET recheck_at='2026-01-01T00:00:00.000Z' WHERE part='release' AND film_id='film:tmdb:3'");
 const lost=upstream();
 await run(w,lost,()=>new Date(Date.parse(clock())+3*3600000).toISOString());
 assert.equal(releases(w.file).filter(row=>row.film_id==='film:tmdb:3').length,0);
 assert.ok(parts(w.file)[2].recheck_at>clock(),'kept on the lane for a returning id');
 // the id returns: the closed row reopens and the facts are asked again
 exec(w.file,"UPDATE film_external_id SET trusted=1 WHERE film_id='film:tmdb:3'");
 await run(w,upstream(),()=>new Date(Date.parse(clock())+6*3600000).toISOString());
 assert.equal(releases(w.file).filter(row=>row.film_id==='film:tmdb:3').length,1,'a returning movie id is observed again');
 assert.ok(parts(w.file)[2].recheck_at,'and rechecked until released');
 // a corrected id TMDB does not know: the old id's facts are not readable
 exec(w.file,"UPDATE film_external_id SET value='404404' WHERE film_id='film:tmdb:1'");
 assert.equal((await R.readFilmReleaseStates(w.env,['film:tmdb:1'],{now:T})).get('film:tmdb:1').state,'unknown');
}

// an existing Film: only a catch-up pass seeds it (Watchlist at once, the rest spread), and a TV-backed Film is asked by its TV id
{
 facts[11]={release_date:'2001-01-01',status:'Released'};
 facts[12]={first_air_date:'2015-04-01',status:'Ended'};
 const w=world([]);
 exec(w.file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:11',2,NULL,'a','${T}'),('film:lb:tv',2,NULL,'b','${T}'),('film:lb:none',2,NULL,'c','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:11','tmdb','11',1,0,NULL);INSERT INTO film_external_id VALUES ('film:lb:tv','tmdb_tv','12',1,0,NULL);`);
 assert.deepEqual(parts(w.file),[],'nothing is seeded by the delivery itself');
 exec(w.file,"UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1 WHERE id=1");
 assert.equal((await S.openCatchup(w.env,{now:clock()})).outcome,'opened');
 exec(w.file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-seed','2099-01-01T00:00:00.000Z','2026-11-26T00:00:00.000Z')");
 const generation=(await S.readControl(w.env)).generation;
 assert.equal((await S.catchupStep(w.env,{generation,leaseId:'lease-seed',now:T})).progress,true);
 const seeded=parts(w.file);
 assert.deepEqual(seeded.map(row=>row.film_id),['film:lb:tv','film:tmdb:11'],'no id, no row');
 assert.ok(seeded.every(row=>row.recheck_at>T&&Date.parse(row.recheck_at)-Date.parse(T)<=S.RELEASE_SPREAD_HOURS*3600000));
 exec(w.file,"DELETE FROM projection_run WHERE projection='catalog_enrichment'; UPDATE catalog_enrichment_state SET recheck_at='2026-01-01T00:00:00.000Z' WHERE part='release'");
 const up=upstream();
 await run(w,up);
 assert.deepEqual(releases(w.file),[
  {film_id:'film:lb:tv',source:'tmdb_tv',source_id:'12',release_date:'2015-04-01',release_status:'Ended'},
  {film_id:'film:tmdb:11',source:'tmdb_movie',source_id:'11',release_date:'2001-01-01',release_status:'Released'},
 ]);
 assert.ok(up.tmdb().some(url=>url.includes('/3/tv/12?')));
 assert.equal((await R.readFilmReleaseStates(w.env,['film:lb:tv'],{now:T})).get('film:lb:tv').state,'released');
 // a TV-backed Film that loses its id and gets it back
 const dueNow="UPDATE catalog_enrichment_state SET recheck_at='2026-01-01T00:00:00.000Z' WHERE part='release' AND film_id='film:lb:tv'";
 const tvRow=()=>parts(w.file).find(row=>row.film_id==='film:lb:tv');
 exec(w.file,"UPDATE film_external_id SET trusted=0 WHERE film_id='film:lb:tv' AND scheme='tmdb_tv';"+dueNow);
 await run(w,upstream());
 assert.equal(releases(w.file).some(row=>row.film_id==='film:lb:tv'),false);
 assert.ok(tvRow().recheck_at>clock());
 exec(w.file,"UPDATE film_external_id SET trusted=1 WHERE film_id='film:lb:tv' AND scheme='tmdb_tv'");
 await run(w,upstream(),()=>new Date(Date.parse(clock())+8*86400000).toISOString());
 assert.equal((await R.readFilmReleaseStates(w.env,['film:lb:tv'],{now:T})).get('film:lb:tv').date,'2015-04-01','a returning TV id is observed again');
 // a merge deletes the retired Film row and its facts
 exec(w.file,"DELETE FROM catalog_enrichment_state WHERE film_id='film:lb:tv';DELETE FROM film_external_id WHERE film_id='film:lb:tv';DELETE FROM film_metadata WHERE film_id='film:lb:tv';DELETE FROM film_search_term WHERE film_id='film:lb:tv';DELETE FROM film_search_sort WHERE film_id='film:lb:tv';DELETE FROM film WHERE id='film:lb:tv'");
 assert.equal(releases(w.file).length,1);
}

// before schema 120 everything is inert and every read is unknown
{
 const file=path.join(root,'old.sqlite');
 exec(file,"CREATE TABLE x (y)");
 const env={DB:d1Standin(file)};
 assert.equal(await R.releaseReady(env),false);
 assert.deepEqual(await R.dueReleaseRows(env,{now:T}),[]);
 assert.equal((await R.readFilmReleaseStates(env,['film:a'],{now:T})).get('film:a').state,'unknown');
}
console.log('film-release: ok');
