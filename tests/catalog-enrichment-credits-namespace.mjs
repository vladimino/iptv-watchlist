// AIR-817 occupancy resolution (ADR 0269 Decision 4): mixed-namespace extras no longer freeze C1 writes. Source choice uses applicable anchors and any published C1 expected set; extras of the other namespace stay.
// The adjacent AIR-814 case (one namespace whose source is not applicable) still settles locally as not_applicable. Real migrated schema, injected fetches, synthetic ids only.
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

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-drain-'));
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
// ---- A. credits of both namespaces, Letterboxd and TMDB anchored: C1 writes the TMDB expected set; Letterboxd extras stay; the other source is other_credit_source ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:2,tm:2});
 const lbBefore=rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:actor/%'")[0].n;
 const up=upstream();
 const runs=await settle(w,up);
 const credits=state(w.file,'film:lid:abc').filter(row=>row.part==='credits');
 const lb=credits.find(row=>row.source==='letterboxd'),tm=credits.find(row=>row.source==='tmdb');
 assert.ok(tm&&['complete','complete_with_gaps'].includes(tm.status)&&tm.reason!=='credits_other_namespace','TMDB is the chosen source: '+JSON.stringify({credits,runs}));
 assert.deepEqual([lb.status,lb.reason],['not_applicable','other_credit_source'],'the other source is not a freeze: '+JSON.stringify(credits));
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:actor/%'")[0].n,lbBefore,'Letterboxd extras are preserved');
 // ADR 0323 (AIR-1287): the two stored TMDB pairs the answer does not list are removed; the two listed ones are written
 assert.equal(tmdbWritten(w.file,'film:lid:abc'),2,'TMDB expected pairs are upserted, unlisted TMDB pairs are removed');
 assert.ok(state(w.file,'film:lid:abc').filter(row=>row.part!=='credits'&&row.part!=='film').every(row=>['complete','not_applicable','complete_with_gaps'].includes(row.status)),'core and localization are served normally');
 const last=runs.at(-1);
 assert.equal(last.requests,0,'the settled Film is not fetched again: '+JSON.stringify(runs));
 assert.ok(['idle','parked'].includes(last.stop),'nothing is runnable at the end: '+JSON.stringify(runs));
 const snapshot=JSON.stringify(state(w.file,'film:lid:abc'));
 const calls=up.calls.length;
 await drain(w,up);
 assert.equal(up.calls.length,calls);
 assert.equal(JSON.stringify(state(w.file,'film:lid:abc')),snapshot);
}

// ---- B. credits-only pending (core and localization already settled): the pass settles it WITHOUT any upstream request; the next ordinary Film still gets service in the same run (no starvation) ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:2,tm:2});
 const up=upstream();
 // pass one only plans and fetches (the unfixed code also stops at the typed gap here); take the state to "core and localization settled, credits due on both sources"
 await settle(w,up);
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',reason=NULL,gaps_json=NULL,retry_at=NULL WHERE film_id='film:lid:abc' AND part='credits'").status,0);
 addFilm(w.file,'film:tmdb:700',{tmdb:'700'});
 const callsBefore=up.calls.length;
 const run=await drain(w,up);
 if(process.env.DBG)console.log(JSON.stringify({stop:run.stop,counts:run.counts,state:state(w.file,'film:lid:abc')}));
 const urls=up.calls.slice(callsBefore);
 assert.equal(urls.some(url=>url.includes('/movie/603')),false,'the credits-only Film asks nothing: '+urls.join(' '));
 assert.ok(run.counts.units>0,'the next ordinary Film gets service: '+JSON.stringify(run.counts));
 assert.ok(credit(w.file,'film:lid:abc','tmdb').every(row=>['complete','complete_with_gaps'].includes(row.status)&&row.reason!=='credits_other_namespace'),'TMDB resumes from the published plan: '+JSON.stringify(credit(w.file,'film:lid:abc','tmdb')));
 assert.deepEqual(credit(w.file,'film:lid:abc','letterboxd').map(row=>[row.status,row.reason]),[['not_applicable','other_credit_source']]);
}

// ---- C. no phantom Letterboxd row: a TMDB-only Film with mixed extras writes the TMDB expected set and keeps Letterboxd extras ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:tmdb:710',{tmdb:'710',lb:1,tm:1});
 const lbBefore=rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:tmdb:710' AND person_id LIKE 'person:actor/%'")[0].n;
 const up=upstream();
 await settle(w,up);
 const credits=state(w.file,'film:tmdb:710').filter(row=>row.part==='credits');
 assert.equal(credits.length,1,'no phantom Letterboxd credits row: '+JSON.stringify(credits));
 assert.equal(credits[0].source,'tmdb');
 assert.ok(['complete','complete_with_gaps'].includes(credits[0].status)&&credits[0].reason!=='credits_other_namespace','TMDB is the chosen applicable source: '+JSON.stringify(credits));
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:tmdb:710' AND person_id LIKE 'person:actor/%'")[0].n,lbBefore,'Letterboxd extras are preserved');
}

// ---- D. completed, held and needs-attention evidence is never rewritten; a non-credit part of the same source keeps its request ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:1,tm:1});
 const up=upstream();
 await settle(w,up);
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='needs_attention',reason='superseded_credits' WHERE film_id='film:lid:abc' AND part='credits' AND source='tmdb';UPDATE catalog_enrichment_state SET status='due',reason=NULL WHERE film_id='film:lid:abc' AND part='credits' AND source='letterboxd';UPDATE catalog_enrichment_state SET status='due' WHERE film_id='film:lid:abc' AND part='localization' AND source='tmdb'").status,0);
 const calls=up.calls.length;
 await drain(w,up);
 assert.deepEqual(credit(w.file,'film:lid:abc','tmdb').map(row=>[row.status,row.reason]),[['needs_attention','superseded_credits']],'needs_attention evidence stays');
 assert.deepEqual(credit(w.file,'film:lid:abc','letterboxd').map(row=>[row.status,row.reason]),[['not_applicable','other_credit_source']]);
 assert.ok(tmdbRequests({calls:up.calls.slice(calls)})>=1,'the due TMDB localization part still needs its request');
}

// ---- E. a single namespace with an applicable source is unchanged: the missing credits are written ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:tmdb:720',{tmdb:'720',tm:1});
 const up=upstream();
 await settle(w,up);
 const status=credit(w.file,'film:tmdb:720','tmdb')[0];
 assert.ok(['complete','complete_with_gaps'].includes(status.status)&&status.reason!=='credits_other_namespace','single namespace keeps writing credits: '+JSON.stringify(status));
 assert.ok(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:tmdb:720' AND person_id LIKE 'person:tmdb\\_%' ESCAPE '\\'")[0].n>=1);
}

// ---- F. stored Letterboxd credits, TMDB-only anchor: TMDB is primary and adds its cast; the mirror case (stored TMDB credits, Letterboxd-only anchor) still writes nothing and is not fetched forever ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:tmdb:730',{tmdb:'730',lb:2});
 const up=upstream();
 const runs=await settle(w,up);
 assert.equal(runs.at(-1).requests,0,'no repeated credits-only request: '+JSON.stringify(runs));
 assert.ok(['complete','complete_with_gaps'].includes(credit(w.file,'film:tmdb:730','tmdb')[0].status));
 assert.ok(tmdbWritten(w.file,'film:tmdb:730')>=1);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:tmdb:730' AND person_id LIKE 'person:actor/%'")[0].n,2);
}
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tm:2});
 const up=upstream();
 const runs=await settle(w,up);
 assert.equal(runs.at(-1).requests,0,'no repeated credits-only request: '+JSON.stringify(runs));
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:actor/%'")[0].n,0,'no credits written under the other namespace');
}

// ---- G. mixed occupancy with a chosen source never writes the occupancy freeze, even if extras move mid-step ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:1,tm:1});
 const up=upstream();
 await settle(w,up);
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',reason=NULL,gaps_json=NULL WHERE film_id='film:lid:abc' AND part='credits'").status,0);
 let freeze=false;
 const base=w.env.DB;
 const hooked={DB:new Proxy(base,{get(target,prop){
  if(prop==='prepare')return text=>{
   const statement=target.prepare(text);
   if(/^INSERT INTO catalog_enrichment_state/.test(text))return new Proxy(statement,{get(inner,name){if(name==='bind')return(...args)=>{if(args.includes('complete_with_gaps')&&args.includes('credits_other_namespace'))freeze=true;return inner.bind(...args);};return typeof inner[name]==='function'?inner[name].bind(inner):inner[name];}});
   return statement;
  };
  const value=target[prop];return typeof value==='function'?value.bind(target):value;
 }})};
 await D.drain(hooked,{runId:'run-moved',clock,tools:fixtureTools,fetchImpl:up});
 assert.equal(freeze,false,'mixed occupancy does not settle complete_with_gaps/credits_other_namespace');
 assert.ok(state(w.file,'film:lid:abc').filter(row=>row.part==='credits').every(row=>row.reason!=='credits_other_namespace'),'no occupancy freeze: '+JSON.stringify(credit(w.file,'film:lid:abc','tmdb')));
}

// ---- H. an ADDRESSED step restricted to other parts never settles the credits rows ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:1,tm:1});
 const control=rows(w.file,'SELECT generation FROM catalog_enrichment_control WHERE id=1')[0];
 const lease=await S.acquireLease(w.env,{leaseId:'lease-ns-1',now:clock()});assert.equal(lease.acquired,true);
 const up=upstream();
 const step=async parts=>P.processFilm(w.env,{filmId:'film:lid:abc',leaseId:'lease-ns-1',generation:Number(control.generation),now:clock(),tools:fixtureTools,fetchImpl:up,universal:true,parts});
 let out=await step(['core']);while(out.state==='replan')out=await step(['core']);
 assert.deepEqual(state(w.file,'film:lid:abc').filter(row=>row.part==='credits').map(row=>row.status),['due','due'],'an addressed core step leaves both credits rows due');
}

// ---- I. observability in the existing counts: bounded per-step states and the local settlement count, plus every old key ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:1,tm:1});
 const up=upstream();
 let total={};let gap=0;
 for(let i=0;i<4;i++){const r=await drain(w,up);for(const [k,v] of Object.entries(r.counts.stepStates||{}))total[k]=(total[k]||0)+v;gap+=r.counts.gapSettled||0;if(['idle','parked'].includes(r.stop))break;}
 assert.ok(Object.keys(total).length<=8&&Object.keys(total).every(k=>/^[a-z_]+$/.test(k)),'bounded state names: '+JSON.stringify(total));
 assert.ok((total.done||0)+(total.idle||0)>=1,'the mixed Film is served: '+JSON.stringify(total));
 const r=await drain(w,up);
 for(const key of ['films','units','steps','requests','statements','bySource','provenance'])assert.ok(key in r.counts,'old key kept: '+key);
}

// ---- J. a stored occupancy freeze is runnable and reopens to the chosen source; extras stay ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:1,tm:1});
 const lbBefore=rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:actor/%'")[0].n;
 assert.equal(sqlite(w.file,`UPDATE catalog_enrichment_state SET status='complete',reason=NULL WHERE film_id='film:lid:abc' AND part IN ('core','localization');
INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,due_since,updated_at,plan_epoch,gaps_json) VALUES
 ('film:lid:abc','credits','letterboxd',0,'complete_with_gaps','credits_other_namespace','live','${T}','${T}',0,'["credits_other_namespace"]'),
 ('film:lid:abc','credits','tmdb',0,'complete_with_gaps','credits_other_namespace','live','${T}','${T}',0,'["credits_other_namespace"]');
UPDATE catalog_enrichment_state SET status='active',reason=NULL WHERE film_id='film:lid:abc' AND part='film';`).status,0);
 const due=await D.dueFilms(w.env,{now:clock(),universal:true});
 assert.ok([...due.live,...due.background,...due.addressed].some(item=>item.filmId==='film:lid:abc'),'occupancy terminals are on the due head: '+JSON.stringify(due));
 const up=upstream();
 const runs=await settle(w,up);
 const credits=state(w.file,'film:lid:abc').filter(row=>row.part==='credits');
 assert.ok(credits.some(row=>row.source==='tmdb'&&row.status!=='complete_with_gaps'),'occupancy terminal reopened: '+JSON.stringify({credits,runs}));
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:actor/%'")[0].n,lbBefore,'extras preserved after reopen');
}
// ---- K. ADR 0269 amendment 2026-12-24 (the Dune case): TMDB is chosen for a Film with a TMDB id although Letterboxd is anchored and fails; a row the earlier preference typed other_credit_source reopens in ordinary service ----
const lbDown=up=>{const impl=async url=>{if(String(url).includes('letterboxd.com')){impl.calls.push(String(url));throw new Error('network');}const out=await up(url);impl.calls.push(String(url));return out;};impl.calls=[];return impl;};
const insertState=(file,id,source,status,reason,retry=null)=>assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,due_since,updated_at,plan_epoch,retry_at,failure_class) VALUES ('${id}','credits','${source}',0,'${status}',${reason?`'${reason}'`:'NULL'},'live','${T}','${T}',0,${retry?`'${retry}'`:'NULL'},${retry?"'transport'":'NULL'})`).status,0);
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:2});
 const up=lbDown(upstream());
 await settle(w,up);
 const credits=state(w.file,'film:lid:abc').filter(row=>row.part==='credits');
 assert.ok(['complete','complete_with_gaps'].includes(credits.find(row=>row.source==='tmdb')?.status),'TMDB credits do not wait for Letterboxd: '+JSON.stringify(credits));
 assert.equal(credits.find(row=>row.source==='letterboxd').status,'not_applicable');
 assert.ok(tmdbWritten(w.file,'film:lid:abc')>=1);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:actor/%'")[0].n,2,'legacy entries stay (add-only)');
}
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:2});
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='active',reason=NULL WHERE film_id='film:lid:abc' AND part='film'").status,0);
 // the stored shape of the ~680: the earlier preference left TMDB not_applicable and Letterboxd due
 const up=lbDown(upstream());
 await settle(w,up);
 assert.equal(sqlite(w.file,"DELETE FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:tmdb\\_%' ESCAPE '\\';DELETE FROM catalog_enrichment_state WHERE film_id='film:lid:abc' AND part='credits'").status,0);
 insertState(w.file,'film:lid:abc','letterboxd','due',null,T);
 insertState(w.file,'film:lid:abc','tmdb','not_applicable','other_credit_source');
 // as the production example: core and titles are settled, only the Letterboxd credits are still due
 assert.equal(sqlite(w.file,"UPDATE catalog_enrichment_state SET status='complete',reason=NULL,retry_at=NULL,failure_class=NULL WHERE film_id='film:lid:abc' AND part IN ('core','localization')").status,0);
 const before=up.calls.length;
 await settle(w,up);
 const credits=state(w.file,'film:lid:abc').filter(row=>row.part==='credits');
 assert.ok(['complete','complete_with_gaps'].includes(credits.find(row=>row.source==='tmdb').status),'the typed row reopens without any manual write: '+JSON.stringify(credits));
 assert.deepEqual(credits.filter(row=>row.source==='letterboxd').map(row=>[row.status,row.reason]),[['not_applicable','other_credit_source']]);
 assert.ok(tmdbWritten(w.file,'film:lid:abc')>=1);
 assert.equal(up.calls.slice(before).filter(url=>url.includes('api.themoviedb.org/3/movie/603')).length,1,'one TMDB request');
 const snapshot=JSON.stringify(state(w.file,'film:lid:abc')),calls=up.calls.length;
 await drain(w,up);await drain(w,up);
 assert.equal(up.calls.length,calls,'no flapping');
 assert.equal(JSON.stringify(state(w.file,'film:lid:abc')),snapshot);
}
// ---- L. a complete Letterboxd plan is kept: no TMDB credits refetch and the typed TMDB row stays ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:2});
 insertState(w.file,'film:lid:abc','letterboxd','complete',null);
 insertState(w.file,'film:lid:abc','tmdb','not_applicable','other_credit_source');
 const up=upstream();
 await settle(w,up);
 assert.deepEqual(credit(w.file,'film:lid:abc','tmdb').map(row=>[row.status,row.reason]),[['not_applicable','other_credit_source']]);
 assert.equal(tmdbWritten(w.file,'film:lid:abc'),0);
}
// ---- M. a verified empty TMDB list hands the credits to Letterboxd; an unreadable one stays repairable on TMDB ----
for(const [label,creditsAnswer] of [['empty',{cast:[],crew:[]}],['unreadable',{cast:'x'}]]){
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603'});
 const base=upstream();
 const up=async url=>/api\.themoviedb\.org\/3\/movie\/603/.test(String(url))?res(200,JSON.stringify({...movie({id:603}),credits:creditsAnswer})):base(url);
 up.calls=base.calls;
 await settle(w,up);
 const tm=credit(w.file,'film:lid:abc','tmdb')[0],lb=credit(w.file,'film:lid:abc','letterboxd');
 if(label==='empty'){
  assert.deepEqual([tm.status,tm.reason],['complete_with_gaps','tmdb_no_credits'],JSON.stringify({tm,lb}));
  assert.ok(lb.every(row=>['complete','complete_with_gaps'].includes(row.status)),'Letterboxd takes over: '+JSON.stringify(lb));
  assert.ok(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:actor/%'")[0].n>=1);
 }else{
  assert.equal(tm.reason,'unreadable_credits',JSON.stringify(tm));
  assert.ok(lb.every(row=>row.status==='not_applicable'),JSON.stringify(lb));
 }
}
// ---- M2. ADR 0219 amendment 2026-12-26: a TMDB crew without a director is a readable list: the cast is written, the director is a typed gap, a stored director stays and a row left `unreadable_credits` settles itself ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:tmdb:710',{tmdb:'710'});
 assert.equal(sqlite(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_director/9','tmdb_director/9',2,'${T}');INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:710','person:tmdb_director/9','director',0);INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,anchor,failures,failure_class,failure_signature,retry_at,code_version,due_since,updated_at,plan_epoch) VALUES ('film:tmdb:710','credits','tmdb',0,'deferred_repair','unreadable_credits','live','710',8,'repairable','unreadable_credits','${T}','${CODE_VERSION}','${T}','${T}',0)`).status,0);
 const base=upstream();
 const bare={cast:[{id:1,name:'A',order:0}],crew:[{id:5,name:'W',job:'Writer'}]};
 const up=async url=>/api\.themoviedb\.org\/3\/movie\/710/.test(String(url))?res(200,JSON.stringify({...movie({id:710}),credits:bare})):base(url);
 up.calls=base.calls;
 const runs=await settle(w,up);
 const row=rows(w.file,"SELECT status,failures,failure_class,retry_at,gaps_json FROM catalog_enrichment_state WHERE film_id='film:tmdb:710' AND part='credits' AND source='tmdb'");
 assert.deepEqual(row.map(item=>[item.status,item.failures,item.failure_class,item.retry_at,item.gaps_json]),[['complete',0,null,null,'[{"gap":"directors_not_recognized"}]']],JSON.stringify({row,runs}));
 assert.deepEqual(rows(w.file,"SELECT person_id,role FROM film_person_credit WHERE film_id='film:tmdb:710' ORDER BY role,ordinal"),[{person_id:'person:tmdb_actor/1',role:'actor'},{person_id:'person:tmdb_director/9',role:'director'}],'the cast is added and the stored director stays');
 assert.equal(runs.at(-1).requests,0,'nothing is retried');
}
// a list with neither a cast nor a director is a verified empty TMDB list: Letterboxd supplies the credits
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603'});
 const base=upstream();
 const up=async url=>/api\.themoviedb\.org\/3\/movie\/603/.test(String(url))?res(200,JSON.stringify({...movie({id:603}),credits:{cast:[],crew:[{id:5,job:'Writer'}]}})):base(url);
 up.calls=base.calls;
 await settle(w,up);
 assert.deepEqual(credit(w.file,'film:lid:abc','tmdb').map(row=>[row.status,row.reason]),[['complete_with_gaps','tmdb_no_credits']]);
 assert.ok(rows(w.file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:lid:abc' AND person_id LIKE 'person:director/%'")[0].n>=1,'the Letterboxd director is written');
}
// ---- N. Letterboxd 503 for a long time: the TMDB core waits with it instead of being asked on every pick ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603'});
 const base=upstream();
 const up=async url=>{if(String(url).includes('letterboxd.com')){up.calls.push(String(url));return res(503);}return base(url);};
 up.calls=base.calls;
 for(let i=0;i<5;i++)await drain(w,up);
 assert.ok(tmdbRequests(up)<=5,'TMDB requests across five drains: '+tmdbRequests(up));
 assert.ok(tmdbWritten(w.file,'film:lid:abc')>=1,'the credits are written meanwhile');
}
// ---- O. a row typed credits_namespace_not_applicable reopens once TMDB is the chosen source ----
{
 const w=world(0);flagOn(w.file);
 addFilm(w.file,'film:lid:abc',{lid:'abc',tmdb:'603',lb:1});
 insertState(w.file,'film:lid:abc','letterboxd','due',null,T);
 insertState(w.file,'film:lid:abc','tmdb','not_applicable','credits_namespace_not_applicable');
 await settle(w,upstream());
 assert.ok(['complete','complete_with_gaps','due'].includes(credit(w.file,'film:lid:abc','tmdb')[0].status),JSON.stringify(credit(w.file,'film:lid:abc','tmdb')));
 assert.ok(tmdbWritten(w.file,'film:lid:abc')>=1);
}
console.log('catalog-enrichment-credits-namespace: ok');
