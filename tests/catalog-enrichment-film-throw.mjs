// AIR-816: the throws that deferred Films on their first attempt, and what a throw leaves behind. The BUILT Worker bundle on the real migrated schema, synthetic ids, injected fetches; nothing is applied anywhere.
//  A  the bundled fetchers answer a cooldown skip, a timeout and a network error as transport (they threw a TypeError: `UpstreamCooldownSkip` was undefined in the bundle);
//  B  a run of the bundled drain under an active Wikidata cooldown: the Film gets its core, only the Wikidata row waits, until the cooldown ends, and the skip is counted;
//  C  a throw is one structured log line and a `lastError` that names the error and the stage, never the message;  D  a throwing fetcher is logged and stays a transport outcome.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {acquireLease} from '../src/catalog-enrichment-store.js';
import {drain as sourceDrain} from '../src/catalog-enrichment-drain.js';
import {filmFailure,processFilm} from '../src/catalog-enrichment-producer.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-film-throw-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const NOW='2026-12-22T14:40:00.000Z',UNTIL=Date.parse(NOW)+45*60000;
for(const text of ["UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;",
 "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');",
 `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${NOW}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;`,
 `INSERT INTO upstream_coordination (id,mode,revision,updated_at) SELECT 1,'enforce',1,1 WHERE NOT EXISTS (SELECT 1 FROM upstream_coordination);UPDATE upstream_coordination SET mode='enforce',revision=revision+1;`])sqlite(template,text);
let n=0;
const id=number=>'film:tmdb:'+number;
function world(numbers,extra='',options={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 sqlite(file,'BEGIN;'+numbers.map(number=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id(number)}',2,NULL,NULL,'${NOW}');INSERT INTO film_external_id VALUES ('${id(number)}','tmdb','${number}',1,0,NULL);INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,retry_at,updated_at,plan_epoch) VALUES ('${id(number)}','film','*',0,'active','check_anchors','live',0,'${NOW}',NULL,'${NOW}',0);`).join('')+extra+'DELETE FROM enrichment_signal;COMMIT;');
 return {file,env:{DB:d1Standin(file,options)}};
}
const movie=number=>({id:number,original_title:'O'+number,release_date:'1999-03-30',runtime:100,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:number*10+1,name:'A',order:0}],crew:[{id:number*10+2,name:'D',job:'Director'}]},translations:{translations:[]},images:{posters:[]}});
const res=(status,body='')=>({status,ok:status===200,headers:{get:()=>null},text:async()=>body,body:null});
const isWikidata=url=>String(url).startsWith('https://query.wikidata.org/');
const upstream=wikidata=>async url=>isWikidata(url)?wikidata():res(200,JSON.stringify(movie(Number(/movie\/(\d+)/.exec(String(url))[1]))));
const abort=()=>{throw Object.assign(new Error('aborted'),{name:'AbortError'});};
const ticker=()=>{const time={ms:Date.parse(NOW)};return {now:()=>time.ms,clock:()=>new Date(time.ms+=100).toISOString()};};
// every console.warn line of one call, parsed
async function warned(call){
 const lines=[],real=console.warn;console.warn=text=>{lines.push(String(text));};
 try{return {result:await call(),lines};}finally{console.warn=real;}
}

const bundle=workerBundle(),file=path.join(root,'index.js');
fs.copyFileSync(bundle.workflow,path.join(root,'workflow-entry.js'));
fs.writeFileSync(file,fs.readFileSync(bundle.index,'utf8')+'\nexport {CatalogEnrichmentDrain,CatalogEnrichmentSources,UpstreamCooldown};\n');
const {CatalogEnrichmentDrain,CatalogEnrichmentSources,UpstreamCooldown}=await import(pathToFileURL(file).href);

// ---- A. the bundled fetchers ----
{
 const skip=()=>{throw new UpstreamCooldown.UpstreamCooldownSkip('wikidata',UNTIL,'rate_limited');};
 for(const [label,impl,expected] of [['cooldown skip',skip,{reason:'upstream_cooldown',cooldownUntil:new Date(UNTIL).toISOString()}],['timeout',abort,{reason:'timeout'}],['network error',()=>{throw new TypeError('fetch failed');},{reason:'network_error'}]]){
  for(const call of [()=>CatalogEnrichmentSources.fetchWikidata({},{tmdbId:'603',fetchImpl:async()=>impl()}),()=>CatalogEnrichmentSources.fetchTmdb({},{id:'603',fetchImpl:async()=>impl()}),()=>CatalogEnrichmentSources.fetchLetterboxd({},{lid:'abcd',fetchImpl:async()=>impl(),tools:{parseFilm:()=>null}})]){
   const answer=await call();
   assert.equal(answer.status,'transport',label);
   for(const [key,value] of Object.entries(expected))assert.equal(answer[key],value,label);
  }
 }
}

// ---- B. the bundled drain under an active cooldown, and with a timeout ----
{
 const w=world([701,702,703,704],`INSERT INTO upstream_cooldown (scope,until_at,reason,retry_after_s,set_by,updated_at) VALUES ('wikidata',${UNTIL},'rate_limited',120,'t',1);`);
 const time=ticker();let asked=0;
 const {result,lines}=await warned(()=>CatalogEnrichmentDrain.drain(w.env,{runId:'cooldown',clock:time.clock,tools:{},handoff:async()=>({ok:true,present:false}),fetchImpl:upstream(()=>{asked++;return res(200,'{}');}),coordinator:UpstreamCooldown.createCoordinator(w.env,{caller:'test',now:time.now})}));
 assert.deepEqual([result.stop,result.counts.errors,result.counts.lastError],['parked',0,undefined]);
 assert.deepEqual(result.counts.bySource.wikidata,{requests:0,transport:4,failed:0,cooldownSkips:4},'a skip is counted as a skip');
 assert.equal(asked,0);assert.equal(lines.filter(line=>line.includes('catalog_enrichment_film_failed')).length,0);
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata')[0].n,4,'every Film has its core, more Films than the three-error stop allows');
 assert.deepEqual(rows(w.file,"SELECT DISTINCT part,source,failure_class,retry_at FROM catalog_enrichment_state WHERE status='due'"),[{part:'localization',source:'wikidata',failure_class:'transport',retry_at:new Date(UNTIL).toISOString()}],'only the Wikidata title waits, and exactly until the cooldown ends');
}
{
 const w=world([711]);
 const {result}=await warned(()=>CatalogEnrichmentDrain.drain(w.env,{runId:'timeout',clock:ticker().clock,tools:{},handoff:async()=>({ok:true,present:false}),fetchImpl:upstream(abort)}));
 assert.deepEqual([result.stop,result.counts.errors,result.counts.bySource.wikidata.transport],['parked',0,1]);
 assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM film_metadata')[0].n,1);
}

// ---- B2. a Watchlist first core during a Letterboxd cooldown (AIR-815 with AIR-816): the skip is transport, so TMDB still fills at once, and Letterboxd waits for the cooldown ----
{
 const w=world([751],`INSERT INTO film_external_id VALUES ('${id(751)}','letterboxd','snm0',1,0,NULL);INSERT INTO upstream_cooldown (scope,until_at,reason,retry_after_s,set_by,updated_at) VALUES ('letterboxd',${UNTIL},'rate_limited',120,'t',1);`);
 const time=ticker();let asked=0;
 const impl=upstream(()=>res(200,'{"results":{"bindings":[]}}'));
 const {result,lines}=await warned(()=>CatalogEnrichmentDrain.drain(w.env,{runId:'first-core',clock:time.clock,tools:{parseFilm:()=>{throw new Error('no page is read during a cooldown');}},handoff:async()=>({ok:true,present:true,films:[{filmId:id(751),dueAt:NOW}],complete:true,unresolved:0}),fetchImpl:async url=>{if(/boxd\.it|letterboxd\.com/.test(String(url)))asked++;return impl(url);},coordinator:UpstreamCooldown.createCoordinator(w.env,{caller:'test',now:time.now})}));
 assert.deepEqual([result.counts.errors,asked,lines.filter(line=>line.includes('catalog_enrichment_film_failed')).length],[0,0,0]);
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_metadata WHERE film_id='${id(751)}'`)[0].n,1,'the first core is filled from TMDB');
 assert.deepEqual(rows(w.file,`SELECT status,failure_class,retry_at FROM catalog_enrichment_state WHERE film_id='${id(751)}' AND part='core' AND source='letterboxd'`),[{status:'due',failure_class:'transport',retry_at:new Date(UNTIL).toISOString()}]);
}

// ---- C. what a throw leaves behind ----
{
 const secret='SECRET payload of '+id(721);
 const thrown=(error,number)=>text=>{if(/^SELECT year,runtime,synopsis/.test(text)&&text.includes("'"+id(number)+"'"))throw error;};
 for(const [error,lastError,expected] of [
  [new TypeError(secret),'TypeError@read',{name:'TypeError',code:null,class:'program_error'}],
  [new Error('D1_ERROR: '+secret),'Error@read',{name:'Error',code:null,class:'d1_error'}],
  [new Error('D1 DB is overloaded. '+secret),'Error@read',{name:'Error',code:null,class:'d1_overloaded'}],
  [Object.assign(new Error(secret),{code:'film_person_unavailable'}),'film_person_unavailable@read',{name:'Error',code:'film_person_unavailable',class:'other'}],
  [Object.assign(new Error(secret),{name:secret,code:secret}),'error@read',{name:null,code:null,class:'other'}]]){
  const w=world([721,722],'',{onQuery:thrown(error,721)});
  const {result,lines}=await warned(()=>sourceDrain(w.env,{runId:'throw',clock:ticker().clock,tools:{},handoff:async()=>({ok:true,present:false}),fetchImpl:upstream(()=>res(200,'{"results":{"bindings":[]}}'))}));
  assert.deepEqual([result.counts.errors,result.counts.deferred,result.counts.lastError],[1,1,lastError]);
  assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_metadata WHERE film_id='${id(722)}'`)[0].n,1,'the other Film is worked');
  const events=lines.filter(line=>line.includes('catalog_enrichment_film_failed'));
  assert.equal(events.length,1,'one line per throw');
  assert.ok(!events[0].includes('SECRET'),'never the message, nor a name or code that is not an identifier');
  const {tick,...event}=JSON.parse(events[0]);
  assert.deepEqual(event,{event:'catalog_enrichment_film_failed',filmId:id(721),stage:'read',...expected});
  assert.match(tick,/^throw/);
 }
 // stages past the plan
 const late=world([731],'',{onQuery:text=>{if(text.startsWith('SELECT f.original_title AS original_title'))throw new RangeError('x');}});
 const {result}=await warned(()=>sourceDrain(late.env,{runId:'late',clock:ticker().clock,tools:{},handoff:async()=>({ok:true,present:false}),fetchImpl:upstream(()=>res(200,'{"results":{"bindings":[]}}'))}));
 assert.equal(result.counts.lastError,'RangeError@core');
 for(const value of [undefined,null,'text',{get message(){throw new Error('trap');}}])assert.deepEqual(filmFailure(value,'elsewhere'),{stage:'unknown',name:null,code:null,class:'other'});
}

// ---- D. a fetcher that throws is a defect: logged, and still a transport outcome ----
{
 const w=world([741]),leaseId='lease-film-throw',generation=rows(w.file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 assert.equal((await acquireLease(w.env,{leaseId,now:NOW})).acquired,true);
 const broken={fetchLetterboxd:async()=>null,fetchTmdb:async()=>{throw new TypeError('defect');},fetchWikidata:async()=>({status:'ok',fields:{},credits:{status:'ok',items:[]},title:{status:'absent'},hints:[]})};
 const progress={};
 const step=()=>processFilm(w.env,{filmId:id(741),leaseId,generation,now:NOW,tools:{},sources:broken,universal:true,progress});
 assert.equal((await step()).state,'replan');
 const {result,lines}=await warned(step);
 assert.deepEqual([result.state,result.report.transport,progress.stage],['done',[{source:'tmdb',reason:'network_error',cooldown:false}],'credits']);
 assert.deepEqual(lines.map(line=>JSON.parse(line)),[{event:'catalog_enrichment_film_failed',filmId:id(741),stage:'fetch',name:'TypeError',code:null,class:'program_error',source:'tmdb'}]);
}
// ---- E. AIR-1290: the storage that fails the Film also refuses its backoff ----
{
 // `refused` statements of the deferral are answered overloaded before the storage recovers
 const overloaded=(number,refused)=>{const state={left:refused};return text=>{
  if(/^SELECT year,runtime,synopsis/.test(text)&&text.includes("'"+id(number)+"'"))throw new Error('D1 DB is overloaded.');
  if((text.startsWith('SELECT MAX(transport_streak)')||text.startsWith('UPDATE catalog_enrichment_state SET transport_streak='))&&state.left>0){state.left--;throw new Error('D1 DB is overloaded.');}
 };};
 const run=async(w,runId,waits)=>warned(()=>sourceDrain(w.env,{runId,clock:ticker().clock,tools:{},handoff:async()=>({ok:true,present:false}),paceSleep:async ms=>{waits.push(ms);},fetchImpl:upstream(()=>res(200,'{"results":{"bindings":[]}}'))}));
 const backoff=(w,number)=>rows(w.file,`SELECT retry_at,transport_streak FROM catalog_enrichment_state WHERE film_id='${id(number)}' AND part='film'`)[0];
 {
  const w=world([761,762],'',{onQuery:overloaded(761,2)}),waits=[];
  const {result,lines}=await run(w,'defer-retry',waits);
  assert.deepEqual([result.counts.errors,result.counts.deferred],[1,1]);
  assert.ok(waits.includes(2000)&&waits.includes(8000)&&!waits.includes(20000),'two delayed retries');
  assert.equal(backoff(w,761).transport_streak,1,'one failure, counted once');
  assert.ok(backoff(w,761).retry_at>NOW,'the backoff is durable');
  assert.equal(lines.filter(line=>line.includes('catalog_enrichment_defer_failed')).length,0);
  assert.equal((await run(w,'defer-next',[])).result.counts.errors,0,'a fresh instance does not pick the Film again');
 }
 {
  const w=world([771,772],'',{onQuery:overloaded(771,Infinity)}),waits=[];
  const {result,lines}=await run(w,'defer-refused',waits);
  assert.deepEqual([result.counts.errors,result.counts.deferred],[1,0]);
  assert.ok(waits.includes(20000));
  assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM film_metadata WHERE film_id='${id(772)}'`)[0].n,1,'the other Film is worked');
  assert.equal(backoff(w,772).transport_streak,0,'a healthy Film is not counted');
  const failed=lines.filter(line=>line.includes('catalog_enrichment_defer_failed')).map(line=>JSON.parse(line));
  assert.deepEqual(failed.map(({tick,...rest})=>rest),[{event:'catalog_enrichment_defer_failed',filmId:id(771),class:'d1_overloaded',attempts:4}]);
 }
}
console.log('catalog enrichment film throw: ok');
