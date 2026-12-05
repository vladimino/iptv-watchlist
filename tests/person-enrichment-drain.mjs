// AIR-756 (Person seam of the drain, harness derived from tests/catalog-enrichment-drain.mjs): the optional `persons` argument. Absent it changes nothing; present it consumes Person signals, shares the live/background lanes with Films and never starves a Film. Synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import * as S from '../src/catalog-enrichment-store.js';
import {publishGeneration} from '../src/published-epg.js';
import {CODE_VERSION} from '../src/catalog-enrichment-producer.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-drain-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-26T10:00:00.000Z';
let tick=0;
const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;
function world(films=6,{active=true}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 const ids=Array.from({length:films},(_,i)=>100+i);
 assert.equal(sqlite(file,ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);`).join('')+'DELETE FROM enrichment_signal;').status,0);
 if(active)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`+ids.map(id=>`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join('')).status,0);
 return {file,env:{DB:d1Standin(file)},ids};
}
const res=(status,body='',headers={})=>({status,ok:status>=200&&status<300,headers:{get:name=>headers[String(name).toLowerCase()]??null},text:async()=>body,body:null});
const movie=(id,cast=1)=>({id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:Array.from({length:cast},(_,i)=>({id:id*1000+i,name:'A'+i,order:i})),crew:[{id:id*10+1,name:'D',job:'Director'}]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Т'+id,overview:''}}]},images:{posters:[]}});
function upstream({tmdb='ok',onCall=null,cast=1}={}){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  if(onCall)await onCall(url,calls.length);
  if(url.startsWith('https://api.themoviedb.org/')){const id=Number(/movie\/(\d+)/.exec(url)[1]);return tmdb==='transport'?res(503):res(200,JSON.stringify(movie(id,cast)));}
  if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
  throw new Error('unexpected '+url);
 };
 impl.calls=calls;return impl;
}
const run=(w,fetchImpl,over={})=>D.drain(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,tools:{},fetchImpl,...over});
const respond=body=>res(200,JSON.stringify(body));
const seam=(plan)=>{
 const log={consume:0,steps:[],due:0};
 let live=plan.live??0,background=plan.background??0;
 return {log,seam:{
  consume:async()=>{log.consume++;return 0;},
  due:async()=>{log.due++;return {live:live>0,background:background>0};},
  step:async({klass})=>{log.steps.push(klass);if(klass==='live')live--;else background--;return {units:1,progress:true};},
 }};
};
// no seam: the counts keep their shape
{
 const w=world(1);const r=await run(w,upstream());
 assert.equal(r.counts.personUnits,undefined);assert.equal(r.counts.personSignals,undefined);
}
// a Person-only backlog: the seam runs to exhaustion and the run ends idle
{
 const w=world(0);const {log,seam:persons}=seam({background:3,live:2});
 const r=await run(w,upstream(),{persons});
 assert.equal(log.steps.length,5);assert.equal(r.counts.personUnits,5);assert.equal(r.stop,'idle');
 assert.equal(log.steps.filter(k=>k==='live').length,2);assert.equal(log.steps.filter(k=>k==='background').length,3);
 assert.ok(r.counts.committedBackground>=3&&r.counts.committedLive>=2);
}
// Films and Persons together: every Film is still enriched (no starvation) while Person history work proceeds
{
 const w=world(6);const {log,seam:persons}=seam({background:40});
 const call=upstream();
 const r=await run(w,call,{persons});
 assert.equal(r.counts.films>=6,true,'all six Films were enriched: '+r.counts.films);
 assert.ok(log.steps.length>0,'Person work ran too');
}
// a Person step that does nothing must not spin the run
{
 const w=world(0);let calls=0;
 const persons={consume:async()=>0,due:async()=>({live:false,background:true}),step:async()=>{calls++;return {units:0,progress:false};}};
 const r=await run(w,upstream(),{persons});
 assert.equal(r.stop,'idle');assert.ok(calls<=2,'a no-op Person step is not retried forever: '+calls);
}
// a failing Person step is counted and the run backs off after three, never crashes
{
 const w=world(0);let calls=0;
 const persons={consume:async()=>0,due:async()=>({live:true,background:false}),step:async()=>{calls++;throw Object.assign(new Error('x'),{code:'person_step_failed'});}};
 const r=await run(w,upstream(),{persons});
 assert.equal(r.stop,'error_backoff');assert.equal(calls,3);assert.equal(r.counts.lastError,'person_step_failed');
}
// a throwing consume or due is contained
{
 const w=world(0);
 const persons={consume:async()=>{throw new Error('boom');},due:async()=>{throw new Error('boom');},step:async()=>({units:0})};
 const r=await run(w,upstream(),{persons});
 assert.equal(r.stop,'idle');assert.ok(r.counts.errors>=1);
}
console.log('person enrichment drain seam: ok');
