// AIR-1287 (ADR 0323): TMDB credits of a Film follow a fresh, complete TMDB list. Real migrated schema, the production drain, injected fetches, synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import * as P from '../src/catalog-enrichment-producer.js';
import * as S from '../src/catalog-enrichment-store.js';
import {publishGeneration} from '../src/published-epg.js';
import {CODE_VERSION} from '../src/catalog-enrichment-producer.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-follow-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-26T10:12:00.000Z'; // after the census window (minutes 08-12)
let tick=0;
const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;
function world(films=6,{active=true}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 const ids=Array.from({length:films},(_,i)=>100+i);
 assert.equal(sqlite(file,ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);`).join('')+'DELETE FROM enrichment_signal;').status,0);
 if(active)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`+ids.map(id=>`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join('')).status,0);
 return {file,env:{DB:d1Standin(file)},ids};
}
import {upstream as fixtureUpstream,tools as fixtureTools,movie} from './catalog-enrichment-fixtures.mjs';
import {migratedCopy} from './schema-template.mjs';

const flagOn=file=>assert.equal(sqlite(file,'UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1').status,0);
// a Film with the given external ids and credits per namespace; every person of a namespace is one actor
const addFilm=(file,id,{lid=null,tmdb=null,lb=0,tm=0}={})=>{
 const parts=[`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'T-${id}','${T}')`];
 if(lid)parts.push(`INSERT INTO film_external_id VALUES ('${id}','letterboxd','${lid}',1,0,NULL)`);
 if(tmdb)parts.push(`INSERT INTO film_external_id VALUES ('${id}','tmdb','${tmdb}',1,0,NULL)`);
 const person=(roleId)=>`INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES ('person:${roleId}','${roleId}',2,'${T}')`;
 for(let i=0;i<lb;i++){parts.push(person(`actor/${id.replace(/\W/g,'')}-${i}`),`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${id}','person:actor/${id.replace(/\W/g,'')}-${i}','actor',${i})`);}
 for(let i=0;i<tm;i++){parts.push(person(`tmdb_actor/${id.replace(/\W/g,'')}${i}`),`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${id}','person:tmdb_actor/${id.replace(/\W/g,'')}${i}','actor',${100+i})`);}
 parts.push(`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,due_since,updated_at,plan_epoch) VALUES ('${id}','film','*',0,'active','check_anchors','live','${T}','${T}',0)`);
 assert.equal(sqlite(file,parts.join(';')).status,0);
};
// one upstream for every Film: a TMDB movie per requested id, the fixture Letterboxd page (it names TMDB 603), no Wikidata labels
function upstream(){
 const fx=fixtureUpstream();
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  const m=/api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
  if(m)return res(200,JSON.stringify(movie({id:Number(m[1])})));
  return fx(url);
 };
 impl.calls=calls;return impl;
}
const res=(status,body='',headers={})=>({status,ok:status>=200&&status<300,headers:{get:name=>headers[String(name).toLowerCase()]??null},text:async()=>body,body:null});
const drain=(w,fetchImpl,over={})=>D.drain(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,tools:fixtureTools,fetchImpl,...over});
const state=(file,id)=>rows(file,`SELECT part,source,slot,status,COALESCE(reason,'') AS reason,retry_at FROM catalog_enrichment_state WHERE film_id='${id}' ORDER BY part,source,slot`);
const credit=(file,id,source)=>state(file,id).filter(row=>row.part==='credits'&&row.source===source);
const tmdbRequests=up=>up.calls.filter(url=>url.includes('api.themoviedb.org')).length;
const settle=async(w,up,rounds=6)=>{const out=[];for(let i=0;i<rounds;i++){const before=up.calls.length;const r=await drain(w,up);if(process.env.DBG)console.log(JSON.stringify({stop:r.stop,reason:r.reason,c:r.counts}));out.push({stop:r.stop,units:r.counts.units,requests:up.calls.length-before,gapSettled:r.counts.gapSettled||0,steps:r.counts.stepStates||null});if(i>=1&&(r.stop==='idle'||r.stop==='parked'))break;}return out;};

const tmdbWritten=(file,id)=>rows(file,`SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='${id}' AND person_id LIKE 'person:tmdb\\_%' ESCAPE '\\'`)[0].n;

// The cast and directors TMDB answers now; `answer.status` other than 200 is an outage.
const answer={cast:[],crew:[],status:200};
const people=(cast,directors=[900],extra={})=>Object.assign(answer,{status:200,cast:cast.map((id,order)=>({id,name:'P'+id,order})),crew:directors.map(id=>({id,name:'D'+id,job:'Director'}))},extra);
function source(){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  const m=/api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
  if(m)return answer.status===200?res(200,JSON.stringify(movie({id:Number(m[1]),credits:{cast:answer.cast,crew:answer.crew}}))):res(answer.status);
  if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
  return fixtureUpstream()(url);
 };
 impl.calls=calls;return impl;
}
const F='film:tmdb:800';
const credits=(w,id=F)=>rows(w.file,`SELECT person_id,role,ordinal FROM film_person_credit WHERE film_id='${id}' ORDER BY role,person_id`);
const names=(w,id=F)=>credits(w,id).map(row=>row.person_id.replace('person:','')).sort();
const sorted=list=>[...list].sort();
const actors=ids=>ids.map(id=>'tmdb_actor/'+id);
const range=(from,count)=>Array.from({length:count},(_,i)=>from+i);
// what a verified source change does to the credits rows: due again, the persisted plan cleared
const reread=w=>assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',reason=NULL,retry_at=NULL,expected_json=NULL WHERE part='credits' AND source='tmdb' AND status<>'not_applicable'").status,0);
const step=async(w,up)=>{reread(w);return settle(w,up);};
async function start(cast,directors=[900]){
 const w=world(0);flagOn(w.file);
 addFilm(w.file,F,{tmdb:'800'});
 people(cast,directors);
 const up=source();
 await settle(w,up);
 return {w,up};
}

// ---- 1. a person TMDB no longer lists leaves the Film; a Letterboxd credit and the Person rows stay; the next reads change nothing ----
{
 const {w,up}=await start([11,13,14]);
 assert.equal(sqlite(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/lb-only','actor/lb-only',2,'${T}');INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${F}','person:actor/lb-only','actor',50)`).status,0);
 people([11,15],[901]);
 await step(w,up);
 const after=sorted(['actor/lb-only',...actors([11,15]),'tmdb_director/901']);
 assert.deepEqual(names(w),after,'13, 14 and director 900 are no longer listed');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM person WHERE id IN ('person:tmdb_actor/13','person:tmdb_director/900')")[0].n,2,'Persons stay');
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_person_credit_record WHERE film_id='${F}' AND record_id IN ('person:tmdb_actor/13','person:tmdb_actor/14','person:tmdb_director/900')`)[0].n,0,'the mirrored record credits go too');
 assert.ok(rows(w.file,`SELECT COUNT(*) AS n FROM film_person_credit_record WHERE film_id='${F}'`)[0].n>=3,'the mirror of the kept credits stays');
 assert.ok(credit(w.file,F,'tmdb').every(row=>row.status==='complete'),JSON.stringify(credit(w.file,F,'tmdb')));
 const stored=JSON.stringify(credits(w));
 await step(w,up);
 assert.equal(JSON.stringify(credits(w)),stored,'no add/remove oscillation');
}

// ---- 2. several chunks: stale pairs are judged against the whole expected set, never per chunk ----
{
 const {w,up}=await start(range(1000,120));
 assert.equal(credits(w).length,121);
 const kept=[...range(1000,70),...range(1080,40),2000];
 people([...kept].reverse());
 await step(w,up);
 assert.deepEqual(names(w),sorted([...actors(kept),'tmdb_director/900']));
 assert.ok(credit(w.file,F,'tmdb').filter(row=>row.status!=='not_applicable').every(row=>row.status==='complete'),JSON.stringify(credit(w.file,F,'tmdb')));
}

// ---- 3. an empty, partial, unreadable or missing answer removes nothing it does not speak about ----
{
 const {w,up}=await start([11,13]);
 const full=names(w);
 people([],[]);await step(w,up);
 assert.deepEqual(names(w),full,'an empty list removes nothing');
 people([11],[],{crew:[{id:5,name:'W',job:'Writer'}]});await step(w,up);
 assert.deepEqual(names(w),sorted([...actors([11]),'tmdb_director/900']),'no recognised director: the directors stay');
 people([],[901]);await step(w,up);
 assert.deepEqual(names(w),sorted([...actors([11]),'tmdb_director/901']),'no cast: the actors stay');
 const now=names(w);
 people([12],[902],{cast:[{name:'no id'}]});await step(w,up);
 assert.deepEqual(names(w),now,'an unreadable list removes nothing');
 people([12],[902],{status:503});await step(w,up);
 assert.deepEqual(names(w),now,'an outage removes nothing');
}

// ---- 4. a plan resumed from D1 removes nothing (no fresh answer) ----
{
 const {w,up}=await start([11,13]);
 const full=names(w);
 people([11]);
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',reason=NULL,retry_at=NULL WHERE part='credits'").status,0);
 const calls=up.calls.length;
 await settle(w,up);
 assert.equal(tmdbRequests({calls:up.calls.slice(calls)}),0);
 assert.deepEqual(names(w),full);
}

// ---- 5. a step cut after the plan is published reads TMDB again instead of resuming without the removal ----
{
 const {w,up}=await start(range(1000,60));
 people([...range(1000,55),3000]);
 reread(w);
 let cut=true;
 const real=w.env.DB;
 w.env.DB=new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(cut&&/^DELETE FROM film_person_credit WHERE/.test(text)){cut=false;throw new Error('injected cut');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;
 }});
 await drain(w,up);
 assert.equal(cut,false,'the removal was reached');
 assert.equal(credits(w).length,62,'the new pair is stored before anything is removed');
 w.env.DB=real;
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET retry_at=NULL").status,0);
 const calls=up.calls.length;
 await settle(w,up);
 assert.ok(tmdbRequests({calls:up.calls.slice(calls)})>=1,'fetched again');
 assert.deepEqual(names(w),sorted([...actors([...range(1000,55),3000]),'tmdb_director/900']));
}

// ---- 6. a Person TMDB still lists under another record id of the same holder keeps the stored credit ----
{
 const {w,up}=await start([500,501,13]);
 const merged=sqlite(w.file,"UPDATE person_record SET person_id='person:tmdb_actor/500' WHERE record_id='person:tmdb_actor/501';INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:tmdb_actor/501','person:tmdb_actor/500','"+T+"')");
 assert.equal(merged.status,0,merged.stderr);
 people([501]);
 await step(w,up);
 assert.deepEqual(names(w),sorted([...actors([500,501]),'tmdb_director/900']));
}
// ---- 7. a cut multi-chunk removal survives a failed next read: no chunk of the plan is completed from D1 alone ----
for(const [kind,failure] of [['outage',{status:503}],['not found',{status:404}],['unreadable',{cast:[{name:'no id'}]}]]){
 const {w,up}=await start(range(1000,120));
 const listed=[3000,...range(1000,105)];
 people(listed);
 reread(w);
 let cut=true;
 const real=w.env.DB;
 w.env.DB=new Proxy(real,{get(target,prop){
  if(prop==='prepare')return text=>{if(cut&&/^INSERT INTO film_person_credit \(/.test(text)){cut=false;throw new Error('injected cut');}return target.prepare(text);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;
 }});
 await drain(w,up);
 assert.equal(cut,false,kind+': the credit write was reached');
 w.env.DB=real;
 const again=()=>assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET retry_at=NULL").status,0);
 people(listed,[900],failure);again();
 await settle(w,up);
 assert.equal(names(w).filter(name=>name.startsWith('tmdb_actor/')).length>=120,true,kind+': nothing is removed by a failed read');
 people(listed);again();
 await settle(w,up);
 assert.deepEqual(names(w),sorted([...actors(listed),'tmdb_director/900']),kind+': the removal is not lost');
 assert.ok(credit(w.file,F,'tmdb').filter(row=>row.status!=='not_applicable').every(row=>row.status==='complete'),kind+': '+JSON.stringify(credit(w.file,F,'tmdb')));
}
console.log('catalog-enrichment-credits-follow-source: ok');
