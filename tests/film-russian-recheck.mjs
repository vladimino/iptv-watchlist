// AIR-1292: Films without a Russian title or synopsis are asked again on the recheck lane, on the real migrated schema with injected fetches. Synthetic ids only.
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
import * as L from '../src/film-russian-recheck.js';

// ---- on the real schema ----
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-russian-'));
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

const ru=(title,overview)=>({translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title,overview}},{iso_639_1:'en',iso_3166_1:'US',data:{title:'K',overview:'English'}}]}});
const DAY=86400000;
const later=days=>()=>new Date(Date.parse(clock())+days*DAY).toISOString();
const state=(w,id,part)=>rows(w.file,`SELECT source,status,reason,recheck_at FROM catalog_enrichment_state WHERE film_id='film:tmdb:${id}' AND part='${part}' AND source IN ('tmdb','wikidata') ORDER BY source`);
const synopsis=(w,id)=>rows(w.file,`SELECT synopsis FROM film_metadata WHERE film_id='film:tmdb:${id}'`)[0].synopsis;
const title=(w,id)=>rows(w.file,`SELECT value FROM film_dimension WHERE film_id='film:tmdb:${id}' AND dimension='localization'`)[0]?.value??null;
const scheduled=w=>rows(w.file,"SELECT film_id,part,source,recheck_at FROM catalog_enrichment_state WHERE recheck_at IS NOT NULL AND part IN ('core','localization') ORDER BY film_id,part,source");

// a new Film without Russian data is scheduled when it settles; the data that appears later arrives by itself; a Film with Russian data is never asked again
{
 facts[1]={release_date:'2000-01-01',status:'Released',...ru('','')};
 facts[2]={release_date:'2000-01-01',status:'Released',...ru('Название','Описание')};
 const w=world([1,2]);
 exec(w.file,"UPDATE film_metadata_provenance_control SET mode='enforce',revision=revision+1,updated_at='"+T+"',updated_by='test' WHERE id=1");
 await run(w,upstream());
 assert.equal(synopsis(w,1),'English');
 assert.deepEqual(state(w,1,'localization').map(row=>row.reason),['no_russian_title','no_russian_title']);
 assert.ok(state(w,1,'localization').every(row=>row.recheck_at>T));
 assert.ok(state(w,1,'core')[0].recheck_at>T);
 assert.deepEqual(scheduled(w).filter(row=>row.film_id==='film:tmdb:2'),[],'nothing missing, nothing scheduled');
 assert.equal(await D.hasRunnableWork(w.env,{now:clock()}),false,'not before its time');

 // still missing: asked once, and the next question is scheduled again
 assert.equal(await D.hasRunnableWork(w.env,{now:later(100)()}),true);
 const empty=upstream();
 const first=await run(w,empty,later(100));
 assert.equal(first.counts.russianRechecks,1);
 assert.equal(new Set(empty.tmdb()).size,1,'title and synopsis come from one and the same TMDB request');
 assert.ok(state(w,1,'localization').every(row=>row.status==='complete_with_gaps'&&row.recheck_at>later(100)()));
 assert.ok(state(w,1,'core')[0].recheck_at>later(100)());
 assert.equal((await run(w,upstream(),later(101))).counts.russianRechecks,0,'no loop');

 // the data appeared
 facts[1]={release_date:'2000-01-01',status:'Released',...ru('Позднее название','Позднее описание')};
 await run(w,upstream(),later(250));
 assert.equal(synopsis(w,1),'Позднее описание');
 assert.equal(title(w,1),'Позднее название');
 const last=upstream();
 await run(w,last,later(500));
 assert.equal(last.tmdb().filter(url=>url.includes('append_to_response')).length,0,'a Film with Russian data leaves the schedule');
 assert.deepEqual(scheduled(w),[]);
}

// an owner-locked synopsis is never reopened, and a Russian synopsis that stands is not a gap
{
 facts[3]={release_date:'2000-01-01',status:'Released',...ru('Есть название','')};
 const w=world([3]);
 await run(w,upstream());
 assert.equal(state(w,3,'core')[0].source,'tmdb');
 exec(w.file,"UPDATE catalog_enrichment_state SET recheck_at='2026-01-01T00:00:00.000Z' WHERE part='core';INSERT OR REPLACE INTO film_dimension (film_id,dimension,status,authority,updated_at) VALUES ('film:tmdb:3','metadata','reviewed','owner','"+T+"')");
 const up=upstream();
 await run(w,up);
 assert.equal(up.tmdb().length,0);
assert.ok(['complete','complete_with_gaps'].includes(state(w,3,'core')[0].status),'the locked part is not reopened');
 assert.equal(state(w,3,'core')[0].recheck_at,null);
}

// rows settled before this lane: a catch-up page schedules them, the Watchlist at once and the others spread
{
 facts[4]=facts[5]={release_date:'2000-01-01',status:'Released',...ru('','')};
 const w=world([4,5]);
 await run(w,upstream());
 exec(w.file,"UPDATE catalog_enrichment_state SET recheck_at=NULL WHERE part IN ('core','localization')");
 exec(w.file,"INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:5','"+T+"')");
 exec(w.file,"UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1 WHERE id=1");
 assert.equal((await S.openCatchup(w.env,{now:clock()})).outcome,'opened');
 exec(w.file,"DELETE FROM projection_run WHERE projection='catalog_enrichment';INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-seed','2099-01-01T00:00:00.000Z','2026-11-26T00:00:00.000Z')");
 const generation=(await S.readControl(w.env)).generation,now=clock();
 assert.equal((await S.catchupStep(w.env,{generation,leaseId:'lease-seed',now})).progress,true);
 const by=id=>scheduled(w).filter(row=>row.film_id==='film:tmdb:'+id);
 assert.equal(by(4).length,3);
 assert.ok(by(5).every(row=>row.recheck_at===now),'Watchlist at once');
 assert.ok(by(4).every(row=>row.recheck_at>now&&Date.parse(row.recheck_at)-Date.parse(now)<=S.SEED_SPREAD_HOURS*3600000));
 assert.deepEqual((await L.dueRussianFilms(w.env,{now})).map(row=>row.film_id),['film:tmdb:5']);
 exec(w.file,"UPDATE catalog_enrichment_state SET recheck_at='2026-01-01T00:00:00.000Z' WHERE film_id='film:tmdb:4' AND recheck_at IS NOT NULL");
 assert.deepEqual((await L.dueRussianFilms(w.env,{now})).map(row=>row.film_id),['film:tmdb:5','film:tmdb:4'],'Watchlist first, whatever the due time');
}

// a Film whose original title is already Russian (a Russian Film) needs no Russian title
{
 const w=world(['901','902']);
 exec(w.file,"UPDATE film SET original_title='Похожий человек' WHERE id='film:tmdb:902';"
  +['901','902'].map(id=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES ('film:tmdb:${id}','localization','tmdb',0,'complete','no_russian_title','${T}','${T}');`).join(''));
 assert.deepEqual(rows(w.file,`SELECT s.film_id FROM catalog_enrichment_state s WHERE s.part='localization' AND ${S.MISSING}`).map(row=>row.film_id),['film:tmdb:901']);
}
console.log('film-russian-recheck: ok');
