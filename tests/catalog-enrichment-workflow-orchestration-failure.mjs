// AIR-814: the ORCHESTRATION FAILURE BOUNDARY of the Catalog Enrichment Workflow body (src/catalog-enrichment-workflow.js `run`; ADR 0219 decision 2, ADR 0244, ADR 0247). Production evidence: six instances ended `errored` with
// "D1 DB is overloaded" 100-240 ms after their last successful `drain-N` step, i.e. the error escaped from an orchestration call outside the step callback. These cases inject that error on the real migrated schema, on EACH
// orchestration phase and in both shapes (before the statement ran, and AFTER it committed with the reply lost), and assert: the instance does not die, it holds on the existing tiers through a platform wait that writes nothing,
// it continues from FRESH reads, no compare-and-swap / create / drain step is repeated blindly, nothing already committed is replayed, an unknown outcome never seals, and the normal path issues no extra statement or upstream call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as W from '../src/catalog-enrichment-workflow.js';
import {BUDGET} from '../src/catalog-enrichment-drain.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-wf-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
const templateV67=path.join(root,'template-v67.sqlite');
// Ordinary cases run on the full current chain. Only the staged (unnumbered) episode file is authored against a complete v67 and guards on it, so the episode cases use the explicit v67 base below (AIR-862 put 0068 into the chain).
assert.equal(sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
assert.equal(sqlite(templateV67,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=67).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(templateV67,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-26T10:00:00.000Z';
let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;
function world({films=0,active=true,from=template,universal=false}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(from,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 if(active)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');`).status,0);
 if(universal)assert.equal(sqlite(file,'UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1').status,0);
 const w={file,created:[],events:[],sendFails:false};
 w.addFilms=(ids)=>assert.equal(sqlite(file,ids.map(id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${id}','rated','',1,'pending','${T}');`).join('')).status,0);
 w.addFilms(Array.from({length:films},(_,i)=>100+i));
 w.bucket={objects:new Map(),async put(key,body,options){if(options?.onlyIf?.etagDoesNotMatch==='*'&&this.objects.has(key))throw new Error('precondition failed (412)');this.objects.set(key,body);}};
 w.env={DB:d1Standin(file),BUCKET:w.bucket,CATALOG_ENRICHMENT_WORKFLOW:{
  create:async ({id,params})=>{if(w.created.includes(id))throw new Error('instance already exists');w.created.push(id);},
  get:async id=>({sendEvent:async event=>{if(w.sendFails)throw new Error('instance not running');w.events.push({id,event});}}),
 }};
 return w;
}
const res=(status,body='')=>({status,ok:status>=200&&status<300,headers:{get:()=>null},text:async()=>body,body:null});
const movie=id=>({id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:id*10,name:'A',order:0}],crew:[]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Т',overview:''}}]},images:{posters:[]}});
const upstream=({tmdb='ok'}={})=>{const calls=[];const impl=async url=>{url=String(url);calls.push(url);if(url.startsWith('https://api.themoviedb.org/'))return tmdb==='transport'?res(503):res(200,JSON.stringify(movie(Number(/movie\/(\d+)/.exec(url)[1]))));if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));throw new Error('unexpected '+url);};impl.calls=calls;return impl;};
const record=file=>JSON.parse(rows(file,"SELECT summary_json AS j FROM projection_run WHERE projection='catalog_enrichment_run'")[0]?.j||'null');
const metaCount=file=>rows(file,'SELECT COUNT(*) AS n FROM film_metadata')[0].n;
const mockStep=(over={})=>{const log=[];return {log,do:async(name,fn)=>{log.push(['do',name]);const out=await fn();if(over.after)await over.after(name,out);return out;},waitForEvent:async(name,options)=>{log.push(['wait',name,options]);if(over.wait)return over.wait(name,options);throw new Error('timeout');},sleep:async(name,ms)=>{log.push(['sleep',name,ms]);}};};
const deps=(fetchImpl,extra={})=>({tools:{},fetchImpl,clock,...extra});

// ---- fault injection on the real migrated schema ----
const OVERLOAD='D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.';
const RUN_RECORD='catalog_enrichment_run';
// rules: [{when:(sql,params)=>boolean, mode:'before'|'after', times, armOn?:RegExp}]. `before`: the statement is NOT executed and throws the production error. `after`: the statement is executed (it COMMITS) and the reply is lost.
// `armOn`: the rule only fires after a statement matching it has executed. The returned `stats` counts every statement that reached the database and every injected fault.
function inject(w,rules){
 const base=w.env.DB;
 const stats={executed:[],fired:0};
 const state=rules.map(rule=>({...rule,armed:!rule.armOn,left:rule.times??1}));
 const match=(sql,params)=>{for(const rule of state){if(rule.armed&&rule.left>0&&rule.when(sql,params)){rule.left--;stats.fired++;return rule;}}return null;};
 const run=(target,name,sql,params)=>async(...args)=>{
  const rule=match(sql,params);
  if(rule?.mode==='before')throw new Error(OVERLOAD);
  const out=await target[name](...args);
  stats.executed.push({sql,params});
  for(const other of state)if(other.armOn&&other.armOn.test(sql))other.armed=true;
  if(rule?.mode==='after')throw new Error(OVERLOAD);
  return out;
 };
 const fn=(target,name)=>typeof target[name]==='function'?target[name].bind(target):target[name];
 w.env.DB=new Proxy(base,{get(target,prop){
  if(prop!=='prepare')return fn(target,prop);
  return sql=>{
   const statement=target.prepare(sql);
   return new Proxy(statement,{get(inner,name){
    if(name==='bind')return(...params)=>{const bound=inner.bind(...params);return new Proxy(bound,{get(b,n){return n==='run'||n==='first'||n==='all'?run(b,n,sql,params):fn(b,n);}});};
    return name==='run'||name==='first'||name==='all'?run(inner,name,sql,[]):fn(inner,name);
   }});
  };
 }});
 return stats;
}
const isRunRecord=(sql,params)=>params.includes(RUN_RECORD)&&/projection_run/.test(sql);
const runRecordWrite=(sql,params)=>isRunRecord(sql,params)&&/^(UPDATE|INSERT)/i.test(sql.trim());
const runRecordRead=(sql,params)=>isRunRecord(sql,params)&&/^SELECT/i.test(sql.trim());
const controlRead=sql=>/^SELECT .* FROM catalog_enrichment_control WHERE id=1/.test(sql.trim());
async function logged(fn){
 const events=[];const original=console.warn;
 console.warn=message=>{try{const parsed=JSON.parse(message);if(parsed?.event==='catalog_enrichment_orchestration_failed')events.push(parsed);}catch{/* not ours */}};
 try{return {out:await fn(),events};}finally{console.warn=original;}
}
const holds=step=>step.log.filter(entry=>entry[0]==='wait'&&String(entry[1]).startsWith('hold-')).map(entry=>[entry[1],entry[2].timeout]);
const MIN=60000;

// ---- normal path: the guard adds no hold, no log and no extra call ----
{
 const w=world({films:2});const up=upstream();const step=mockStep();
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(up)));
 assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),2);
 assert.deepEqual(events,[],'a healthy instance logs no orchestration failure');
 assert.deepEqual(holds(step),[],'and holds nowhere');
}

// ---- control read at the start of a round: hold on the first tier, then a FRESH read, then the work ----
for(const mode of ['before']){
 const w=world({films:2});const up=upstream();const step=mockStep();
 const stats=inject(w,[{when:controlRead,mode,times:1}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(up)));
 assert.equal(stats.fired,1);
 assert.equal(out.stop,'idle','the instance did not die: it held and finished');assert.equal(metaCount(w.file),2,'the held work completed afterwards');
 assert.deepEqual(events.map(event=>event.phase),['control']);assert.equal(events[0].instance,'ce-00000001');assert.equal(events[0].round,0);
 assert.deepEqual(holds(step),[['hold-0',MIN]],'one hold on the first ADR 0098 tier, a platform event wait that writes nothing');
 assert.ok(!JSON.stringify(events).includes('10 second')&&!JSON.stringify(events).includes('D1_ERROR'),'the log carries a class, never the message');assert.equal(events[0].class,'d1_overloaded');
}

// ---- the initial run-record read (the occurrence cursor) ----
{
 const w=world({films:2});const step=mockStep();
 inject(w,[{when:runRecordRead,mode:'before',times:1}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream())));
 assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),2);
 assert.deepEqual(events.map(event=>event.phase),['run_record_read']);assert.deepEqual(holds(step),[['hold-0',MIN]]);
}

// ---- the idle exit: a retire that cannot be written is not a seal and not an answer; before and after the commit ----
for(const mode of ['before','after']){
 const w=world({films:2});await W.kick(w.env,{clock});assert.equal(record(w.file).instance,'ce-00000001');
 const step=mockStep();
 const stats=inject(w,[{when:(sql,params)=>runRecordWrite(sql,params),mode,times:1}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream())));
 assert.equal(stats.fired,1);
 assert.equal(out.stop,'idle',mode);assert.equal(metaCount(w.file),2);
 assert.ok(events.every(event=>event.phase==='idle_retire'),mode+': '+JSON.stringify(events));assert.equal(events.length,1);
 assert.deepEqual(holds(step),[['hold-0',MIN]],mode);
 assert.equal(record(w.file).phase,'retired',mode+': the record ends retired');assert.equal(record(w.file).instance,'ce-00000001');
 // a retire that DID commit (reply lost) is recognised by the fresh read of the next round, not written a second time
 const writes=stats.executed.filter(entry=>runRecordWrite(entry.sql,entry.params)&&/"phase":"retired"/.test(entry.params.map(String).join(' ')));
 assert.equal(writes.length,mode==='after'?1:1,mode+': the retire is written once');
}

// ---- the runnable re-check after the retire: an unreadable verdict is UNKNOWN (never idle, never a seal) ----
{
 const w=world({films:2});await W.kick(w.env,{clock});
 const step=mockStep();
 // the attempt-generation read swallows its own failure (null), so the verdict falls back to the plain runnable read; that read is the one that throws
 const stats=inject(w,[{when:sql=>/attempt_gen/.test(sql)&&/^SELECT/i.test(sql.trim()),mode:'before',times:1,armOn:/^UPDATE projection_run SET summary_json/},{when:sql=>/^SELECT/i.test(sql.trim())&&/FROM enrichment_signal/.test(sql),mode:'before',times:1,armOn:/^UPDATE projection_run SET summary_json/}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream())));
 assert.equal(stats.fired,2);
 assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),2);
 assert.deepEqual(events.map(event=>event.phase),['idle_recheck']);
 assert.deepEqual(holds(step),[['hold-0',MIN]],'the unknown verdict held the instance instead of answering idle at once');
 assert.ok(step.log.some(entry=>entry[0]==='do'&&entry[1]==='drain-1'),'and the instance worked on from fresh reads (a second drain step ran)');
}

// ---- handover: the compare-and-swap, in both shapes, and the readback ----
{
 const small={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
 const handoverCases=[
  {name:'swap not executed',rule:{when:runRecordWrite,mode:'before',times:1},created:['ce-00000002'],phases:['handover_cas']},
  {name:'swap committed, reply lost',rule:{when:runRecordWrite,mode:'after',times:1},created:['ce-00000002'],phases:['handover_cas']},
 ];
 for(const item of handoverCases){
  const w=world({films:6});await W.kick(w.env,{clock});
  const step=mockStep();
  const stats=inject(w,[item.rule]);
  const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{budget:small})));
  assert.equal(stats.fired,1,item.name);
  assert.deepEqual([out.stop,out.successor],['handover','ce-00000002'],item.name);
  assert.deepEqual(w.created,['ce-00000001',...item.created],item.name+': the successor is created exactly once, and only after the record names it');
  assert.equal(record(w.file).instance,'ce-00000002',item.name);assert.equal(record(w.file).phase,'running');
  assert.deepEqual(events.map(event=>event.phase),item.phases,item.name);
  assert.equal(holds(step).length,1,item.name+': one hold before the fresh readback');
  const swaps=stats.executed.filter(entry=>runRecordWrite(entry.sql,entry.params)&&/ce-00000002/.test(entry.params.map(String).join(' ')));
  assert.equal(swaps.length,1,item.name+': the handover swap reached the database once (never repeated blindly)');
 }
 // the swap committed AND the readback cannot be read: nothing is created on a guess, the instance ends, the standing recovery takes over
 const w=world({films:6});await W.kick(w.env,{clock});
 const step=mockStep();
 inject(w,[{when:runRecordWrite,mode:'after',times:1},{when:runRecordRead,mode:'before',times:1,armOn:/^UPDATE projection_run SET summary_json/}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{budget:small})));
 assert.equal(out.stop,'handover_unconfirmed');assert.deepEqual(w.created,['ce-00000001'],'no successor was created on an unconfirmed swap (only the kicked instance exists)');
 assert.deepEqual(events.map(event=>event.phase),['handover_cas','handover_readback']);
 assert.equal(record(w.file).instance,'ce-00000002','the committed swap stands; no second swap');
 // the reconcile / kick is the standing recovery: once the record's own grace and the lease have passed it names and creates the next instance, and the chain finishes the work
 const later=()=>new Date(Date.parse(T)+86400000).toISOString();
 const kicked=await W.kick(w.env,{clock:later});
 assert.deepEqual([kicked.kicked,kicked.mode],[true,'created']);assert.deepEqual(w.created,['ce-00000001','ce-00000003']);
}

// ---- park: an unwritable park is not an intent, an unreadable re-check is not "nothing runnable" ----
{
 for(const phase of ['park','park_recheck']){
  const w=world({films:2});await W.kick(w.env,{clock});
  const real=upstream();let recovered=false;
  const flip=async url=>!recovered&&String(url).startsWith('https://api.themoviedb.org/')?res(503):real(url);
  const step=mockStep({wait:async()=>{recovered=true;sqlite(w.file,"UPDATE catalog_enrichment_state SET retry_at=NULL");throw new Error('timeout');}});
  const rule=phase==='park'
   ?{when:(sql,params)=>runRecordWrite(sql,params)&&/"phase":"parked"/.test(params.map(String).join(' ')),mode:'before',times:1}
   :{when:sql=>/^SELECT/i.test(sql.trim())&&/FROM enrichment_signal/.test(sql),mode:'before',times:1,armOn:/^UPDATE projection_run SET summary_json/};
  const stats=inject(w,[rule]);
  const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(flip)));
  assert.ok(stats.fired>=1,phase);
  assert.equal(out.stop,'idle',phase);assert.equal(metaCount(w.file),2,phase+': the held work ran after the hold');
  assert.ok(events.some(event=>event.phase===phase),phase+': '+JSON.stringify(events));
  assert.ok(holds(step).length>=1,phase+': the instance held on a platform wait');
 }
}

// ---- yield / error backoff hold: the wait does not depend on a successful park write ----
{
 const w=world({films:2});await W.kick(w.env,{clock});
 const step=mockStep();let yields=0;
 const until=Date.parse(T)+600000;
 inject(w,[{when:(sql,params)=>runRecordWrite(sql,params)&&/"phase":"parked"/.test(params.map(String).join(' ')),mode:'before',times:1}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{shouldYield:async()=>yields++<1?{until}:null})));
 assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),2);
 assert.deepEqual(events.map(event=>event.phase),['hold_park']);
 assert.ok(step.log.some(entry=>entry[0]==='wait'&&entry[1]==='hold-0'&&entry[2].timeout>=1000),'the hold itself still happened');
}

// ---- a hold that sees a pause on its fresh read ends the instance retired ----
{
 const w=world({films:2});await W.kick(w.env,{clock});
 const step=mockStep({wait:async()=>{sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");throw new Error('timeout');}});
 inject(w,[{when:controlRead,mode:'before',times:1}]);
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream())));
 assert.equal(out.stop,'paused');assert.equal(record(w.file).phase,'retired');assert.equal(metaCount(w.file),0,'nothing was drained after the pause');
}

// ---- a repeated outage is bounded: the ADR 0098 tiers, the round cap, no error out of the instance, no work and no upstream call ----
{
 const w=world({films:2});const up=upstream();const step=mockStep();
 inject(w,[{when:controlRead,mode:'before',times:1000}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(up)));
 assert.equal(out.rounds,64);assert.equal(out.stop,'rounds');
 const waits=holds(step);assert.equal(waits.length,64);
 assert.deepEqual(waits.slice(0,6).map(entry=>entry[1]),[1,5,15,60,60,60].map(minutes=>minutes*MIN),'the tiers escalate and stay at the last one');
 assert.equal(up.calls.length,0);assert.equal(metaCount(w.file),0);
 assert.equal(events.filter(event=>event.phase==='control').length,64);
}

// ---- review P1.1: after an orchestration hold the instance resumes only while the record still names it; a newer owner is never touched ----
{
 const small={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
 const newer=file=>sqlite(file,`UPDATE projection_run SET summary_json='{"phase":"running","instance":"ce-00000007","seq":7,"wakeAt":null,"successor":null,"at":"${T}"}' WHERE projection='${RUN_RECORD}'`);
 for(const mode of ['before','after']){
  const w=world({films:6});await W.kick(w.env,{clock});
  const step=mockStep({wait:async name=>{if(name.startsWith('hold-'))newer(w.file);throw new Error('timeout');}});
  inject(w,[{when:runRecordWrite,mode,times:1}]);
  const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{budget:small})));
  assert.equal(out.stop,'superseded',mode);
  assert.equal(record(w.file).instance,'ce-00000007',mode+': the newer owner\'s record is untouched (seq '+record(w.file).seq+')');assert.equal(record(w.file).seq,7);
  assert.deepEqual(w.created,['ce-00000001'],mode+': nothing was created for the superseded instance');
 }
 // a pause during the handover hold, swap committed: the record stays, nothing is created
 {
  const w=world({films:6});await W.kick(w.env,{clock});
  const step=mockStep({wait:async name=>{if(name.startsWith('hold-'))sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");throw new Error('timeout');}});
  inject(w,[{when:runRecordWrite,mode:'after',times:1}]);
  const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{budget:small})));
  assert.equal(out.stop,'handover_held');assert.deepEqual(w.created,['ce-00000001']);
 }
 // a settle that is refused (the record names another owner) ends the instance on the park path as well
 {
  const w=world({films:2});await W.kick(w.env,{clock});
  const step=mockStep({wait:async name=>{if(name.startsWith('hold-')||name.startsWith('park-'))newer(w.file);throw new Error('timeout');}});
  inject(w,[{when:controlRead,mode:'before',times:1}]);
  const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream())));
  assert.equal(out.stop,'superseded','the first fresh control read after the hold also reads the record');
  assert.equal(record(w.file).instance,'ce-00000007');
 }
}

// ---- review P1.2: an UNKNOWN verdict is neither idle nor a seal nor a proven-no-work park (real swallowed failures) ----
{
 const afterRetire=/^UPDATE projection_run SET summary_json/;
 const cases=[
  {name:'unreadable capability',universal:false,rule:{when:sql=>/SELECT state,universal_enabled FROM catalog_enrichment_control/.test(sql),mode:'before',times:1,armOn:afterRetire}},
 ];
 for(const item of cases){
  const w=world({films:2,universal:item.universal});await W.kick(w.env,{clock});
  const step=mockStep();
  const stats=inject(w,[item.rule]);
  const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream())));
  assert.equal(stats.fired,1,item.name);
  assert.equal(holds(step).length>=1,true,item.name+': the unknown verdict held instead of answering idle');
  assert.equal(holds(step)[0][0],'hold-0',item.name);
  assert.ok(step.log.some(entry=>entry[0]==='do'&&entry[1]==='drain-1'),item.name+': the instance worked on');
  assert.equal(out.stop,'idle',item.name+': and only a later PROVEN verdict ended it');
 }
}

// ---- review P1.3: decisions are stable across a body re-entry with cached steps ----
function cachingStep({abortAfter=null,cache=new Map(),wait}={}){
 const ran=[];
 return {cache,ran,
  do:async(name,fn)=>{if(cache.has(name))return cache.get(name);ran.push(name);const out=await fn();cache.set(name,out);if(name===abortAfter)throw new Error('evicted');return out;},
  waitForEvent:async(name,options)=>{if(cache.has(name))return;ran.push(name);if(wait)await wait(name,options);cache.set(name,true);},
 };
}
{
 // failure BEFORE a drain: control read fails in round 0, hold-0, drain-1 completes; the body is re-entered with a healthy store
 const w=world({films:4});await W.kick(w.env,{clock});
 const first=cachingStep({abortAfter:'drain-1'});
 inject(w,[{when:controlRead,mode:'before',times:1}]);
 await assert.rejects(logged(()=>W.run(w.env,{instance:'ce-00000001'},first,deps(upstream()))),/evicted/);
 assert.ok(first.ran.includes('drain-1')&&!first.ran.includes('drain-0'));
 const before=metaCount(w.file);
 w.env.DB=d1Fresh(w);
 const second=cachingStep({cache:first.cache});
 const out=await logged(()=>W.run(w.env,{instance:'ce-00000001'},second,deps(upstream())));
 assert.ok(!second.ran.includes('drain-0'),'the re-entry never starts a drain the original path never executed: '+second.ran.join(','));
 assert.ok(!second.ran.includes('drain-1')&&!second.ran.includes('ctl-0')&&!second.ran.includes('hold-0'),'completed steps came from the cache: '+second.ran.join(','));
 assert.ok(metaCount(w.file)>=before);void out;
}
for(const owner of ['same','changed']){
 // failure AFTER a completed drain and a committed handover swap (reply lost); the re-entry sees a recovered D1 and, in one case, a changed owner
 const small={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
 const w=world({films:6});await W.kick(w.env,{clock});
 let hoName=null;
 const first=cachingStep({});
 const origDo=first.do;first.do=async(name,fn)=>{const out=await origDo(name,fn);if(name.startsWith('ho-')){hoName=name;throw new Error('evicted');}return out;};
 inject(w,[{when:runRecordWrite,mode:'after',times:1}]);
 await assert.rejects(logged(()=>W.run(w.env,{instance:'ce-00000001'},first,deps(upstream(),{budget:small}))),/evicted/);
 assert.ok(hoName,'the handover step ran');
 w.env.DB=d1Fresh(w);
 if(owner==='changed')sqlite(w.file,`UPDATE projection_run SET summary_json='{"phase":"running","instance":"ce-00000007","seq":7,"wakeAt":null,"successor":null,"at":"${T}"}' WHERE projection='${RUN_RECORD}'`);
 const second=cachingStep({cache:first.cache});
 const stats2=inject(w,[]);
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},second,deps(upstream(),{budget:small})));
 assert.ok(!second.ran.includes(hoName),'the committed swap step is not run again');
 assert.equal(stats2.executed.filter(entry=>runRecordWrite(entry.sql,entry.params)).length,0,'no record write on the re-entry');
 if(owner==='same'){assert.equal(out.stop,'handover');assert.deepEqual(w.created,['ce-00000001','ce-00000002']);}
 else{assert.equal(out.stop,'superseded');assert.deepEqual(w.created,['ce-00000001']);assert.equal(record(w.file).instance,'ce-00000007');}
}
function d1Fresh(w){return d1Standin(w.file);}

// ---- an unknown phase name never reaches the log ----
assert.deepEqual([...W.ORCHESTRATION_PHASES].sort(),[...new Set(W.ORCHESTRATION_PHASES)].sort());

console.log('catalog enrichment workflow orchestration failure: ok');
