import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-814: the ORCHESTRATION FAILURE BOUNDARY of the Catalog Enrichment Workflow body (src/catalog-enrichment-workflow.js `run`; ADR 0219 decision 2, ADR 0244, ADR 0247). Production evidence: six instances ended `errored` with
// "D1 DB is overloaded" 100-240 ms after their last successful `drain-N` step, i.e. the error escaped from an orchestration call outside the step callback. These cases inject that error on the real migrated schema, on EACH
// orchestration phase and in both shapes (before the statement ran, and AFTER it committed with the reply lost), and assert: the instance ENDS with a typed phase error (no wait or extra step after the failure),
// a leftover `started` tick is never rewritten (ADR 0247), no compare-and-swap / create / drain step is repeated blindly, nothing already committed is replayed, an unknown outcome never seals, and kick / reconcileFast name a successor.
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
const templateV87=path.join(root,'template-v87.sqlite');
// Ordinary cases run on the full current chain (0088). Lost-batch acquireLease cases pin complete v87 (no attempt_gen: the legacy batch path). Episode cases keep the explicit v67 base.
const numbered=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.equal(sqlite(template,numbered.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
assert.equal(sqlite(templateV67,numbered.filter(name=>Number(name.slice(0,4))<=67).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(templateV67,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
assert.equal(sqlite(templateV87,numbered.filter(name=>Number(name.slice(0,4))<=87).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(templateV87,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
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
  if(rule?.hook)await rule.hook();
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
const runRecordWrite=(sql,params)=>params.includes(RUN_RECORD)&&(/UPDATE projection_run SET summary_json=/.test(sql)||/INSERT INTO projection_run \(projection,summary_json\)/.test(sql));
const runRecordRead=(sql,params)=>params.includes(RUN_RECORD)&&/^SELECT/i.test(sql.trim())&&/summary_json FROM projection_run/.test(sql);
const controlRead=sql=>/^SELECT .* FROM catalog_enrichment_control WHERE id=1/.test(sql.trim());
async function logged(fn){
 const events=[];const original=console.warn;
 console.warn=message=>{try{const parsed=JSON.parse(message);if(parsed?.event==='catalog_enrichment_orchestration_failed')events.push(parsed);}catch{/* not ours */}};
 try{let out;try{out=await fn();}catch(error){if(!/^catalog_enrichment_orchestration_failed:/.test(String(error?.message)))throw error;out={stop:'orchestration_failed',phase:error.phase,thrown:true};}return {out,events};}finally{console.warn=original;}
}
const holds=step=>step.log.filter(entry=>entry[0]==='wait'&&String(entry[1]).startsWith('hold-')).map(entry=>[entry[1],entry[2].timeout]);
const MIN=60000;

const later=()=>new Date(Date.parse(T)+86400000).toISOString();
const small={...BUDGET,statements:420,handoverAt:300,reserve:60,stepEstimate:40};
const newer=file=>sqlite(file,`UPDATE projection_run SET summary_json='{"phase":"running","instance":"ce-00000007","seq":7,"wakeAt":null,"successor":null,"at":"${T}"}' WHERE projection='${RUN_RECORD}'`);
// the standing recovery: once the record's grace and the lease have passed, kick (the reconcile calls it) names and creates a fresh instance
const recovers=async(w,expected)=>{const kicked=await W.kick(w.env,{clock:later});assert.deepEqual([kicked.kicked,kicked.mode,kicked.instance],[true,'created',expected]);};

// ---- normal path: the guard adds no hold, no log and no extra call ----
{
 const w=world({films:2});const up=upstream();const step=mockStep();
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(up)));
 assert.equal(out.stop,'idle');assert.equal(metaCount(w.file),2);
 assert.deepEqual(events,[],'a healthy instance logs no orchestration failure');
 assert.deepEqual(holds(step),[],'and holds nowhere');
 assert.deepEqual(step.log.filter(e=>e[0]==='do').map(e=>e[1]).filter(n=>!/^drain-/.test(n)),[],'no step is added to the healthy path');
}

// ---- reads at the start of the body and of a round: the instance logs by phase, ENDS, writes nothing; the standing recovery takes over ----
for(const item of [{phase:'control',rule:{when:controlRead,mode:'before',times:1}},{phase:'run_record_read',rule:{when:runRecordRead,mode:'before',times:1}}]){
 const w=world({films:2});await W.kick(w.env,{clock});const up=upstream();const step=mockStep();
 const stats=inject(w,[item.rule]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(up)));
 assert.equal(stats.fired,1);
 assert.deepEqual([out.stop,out.phase],['orchestration_failed',item.phase]);
 assert.deepEqual(events.map(e=>[e.phase,e.class,e.instance,e.round]),[[item.phase,'d1_overloaded','ce-00000001',0]]);
 assert.ok(!JSON.stringify(events).includes('10 second')&&!JSON.stringify(events).includes('D1_ERROR'),'the log carries a class, never the message');
 assert.deepEqual(holds(step),[],'no wait and no extra step after the failure');assert.equal(up.calls.length,0);assert.equal(metaCount(w.file),0);
 assert.equal(stats.executed.filter(e=>runRecordWrite(e.sql,e.params)).length,0,'nothing was written by the ending');
 await recovers(w,'ce-00000002');
}

// ---- the idle exit: a retire that cannot be written, before and after the commit, is neither a seal nor an answer ----
for(const mode of ['before','after']){
 const w=world({films:2});await W.kick(w.env,{clock});
 const stats=inject(w,[{when:(sql,params)=>runRecordWrite(sql,params),mode,times:1}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream())));
 assert.equal(stats.fired,1);assert.deepEqual([out.stop,out.phase],['orchestration_failed','idle_retire'],mode);
 assert.equal(metaCount(w.file),2);assert.deepEqual(events.map(e=>e.phase),['idle_retire']);
 await recovers(w,'ce-00000002');
}

// ---- ADR 0259 decision 3: ATOMIC ADMISSION. The lease statement itself asserts that the run record names the caller and that control is active at the generation read: a barrier between the read and the mutation, both orders ----
// the lease statement runs through db.batch on the legacy schema (not interceptable), so the barrier sits on the schema probe that immediately precedes it inside acquireLease: after every earlier read, before the mutation
const leaseStatement=sql=>/pragma_table_info\('projection_run'\) WHERE name='attempt_gen'/.test(sql);
{
 // the record is claimed by a newer instance AFTER the old instance's last read and BEFORE its lease statement commits
 const w=world({films:2});await W.kick(w.env,{clock});const up=upstream();
 const stats=inject(w,[{when:leaseStatement,mode:'hook',times:1,hook:async()=>newer(w.file)}]);
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(up)));
 assert.equal(stats.fired,1);assert.equal(out.stop,'superseded','the obsolete instance acquired nothing');
 assert.equal(up.calls.length,0);assert.equal(metaCount(w.file),0);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM projection_run WHERE projection='catalog_enrichment' AND lease_id IS NOT NULL")[0].n,0,'no lease row was taken');
 assert.equal(record(w.file).instance,'ce-00000007','and the record is untouched');
 // the successor then takes the lease normally
 const next=await W.run(w.env,{instance:'ce-00000007'},mockStep(),deps(upstream()));
 assert.equal(next.stop,'idle');assert.equal(metaCount(w.file),2);
}
{
 // the control moves (pause then resume: active with a newer generation) between the read and the lease statement
 const w=world({films:2});await W.kick(w.env,{clock});const up=upstream();
 inject(w,[{when:leaseStatement,mode:'hook',times:1,hook:async()=>sqlite(w.file,"UPDATE catalog_enrichment_control SET generation=generation+1,revision=revision+1")}]);
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(up)));
 assert.equal(up.calls.length>=0,true);assert.notEqual(out.stop,'superseded','a moved generation is not an ownership refusal; the round is re-read from fresh control');
}
{
 // the lease commits first (the old instance legitimately owns the record), the claim comes later: the old instance keeps working and a successor's acquire is a held lease
 const w=world({films:2});await W.kick(w.env,{clock});
 const Store=await import('../src/catalog-enrichment-store.js');
 const got=await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:T,owner:{instance:'ce-00000001',generation:(await Store.readControl(w.env)).generation}});
 assert.equal(got.acquired,true);
 newer(w.file);
 const refused=await Store.acquireLease(w.env,{leaseId:'lease-ce-00000007-0',now:T,owner:{instance:'ce-00000007',generation:(await Store.readControl(w.env)).generation}});
 assert.deepEqual(refused,{acquired:false},'a live lease is an ordinary refusal for the successor');
}
{
 // an overload on the schema probe right before the lease statement: nothing committed, the round is retried by the normal path (a lost reply AFTER a commit is covered by the lease-id readback tests in catalog-enrichment-episode-d1)
 const w=world({films:2});await W.kick(w.env,{clock});
 const stats=inject(w,[{when:leaseStatement,mode:'after',times:1}]);
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream())));
 assert.equal(stats.fired,1);assert.notEqual(out.stop,'superseded');assert.equal(metaCount(w.file),2,'the committed lease was used');
 // an absent record names no other owner (offline and legacy runs); a malformed or nameless record refuses
 const a=world({films:1});assert.equal((await W.run(a.env,{instance:'ce-00000001'},mockStep(),deps(upstream()))).stop,'idle');
 for(const text of ['{not json','{"phase":"retired","instance":null,"seq":3}']){
  const m=world({films:1});sqlite(m.file,`INSERT INTO projection_run (projection,summary_json) VALUES ('${RUN_RECORD}','${text}')`);
  const up=upstream();const r=await W.run(m.env,{instance:'ce-00000001'},mockStep(),deps(up));
  assert.equal(r.stop,'superseded',text);assert.equal(up.calls.length,0);
 }
 // a caller without an owner keeps today's semantics
 const Store=await import('../src/catalog-enrichment-store.js');const n=world({films:0});newer(n.file);
 assert.equal((await Store.acquireLease(n.env,{leaseId:'lease-offline-0001',now:T})).acquired,true);
}

// ---- the RECOVERY CLAIM of kick/reconcile is atomic too (record text, no live lease, control active at the generation), exercised through the real claim statement in both commit orders ----
const claimStatement=sql=>/^UPDATE projection_run SET summary_json=\? WHERE projection=\? AND summary_json IS \?/.test(sql.trim())&&/NOT EXISTS/.test(sql);
const liveLease=(file,id,until)=>sqlite(file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${id}','${until}','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`);
const Store=await import('../src/catalog-enrichment-store.js');
{
 // order A: an old Workflow takes the lease AFTER kick read the lease as free and BEFORE its claim commits: the claim refuses and the record is untouched
 const w=world({films:2});await W.kick(w.env,{clock});
 const old=record(w.file);const far=()=>new Date(Date.parse(T)+3600000).toISOString();
 const stats=inject(w,[{when:claimStatement,mode:'hook',times:1,hook:async()=>liveLease(w.file,'lease-ce-00000001-0',new Date(Date.parse(T)+7200000).toISOString())}]);
 const out=await W.kick(w.env,{clock:far});
 assert.equal(stats.fired,1);assert.notEqual(out.mode,'created');assert.deepEqual(record(w.file),old,'the takeover did not overwrite the run record');assert.equal(w.created.length,1,'no second instance');
}
{
 // order A2: the control generation moves between the read and the claim
 const w=world({films:2});await W.kick(w.env,{clock});const old=record(w.file);const far=()=>new Date(Date.parse(T)+3600000).toISOString();
 inject(w,[{when:claimStatement,mode:'hook',times:1,hook:async()=>sqlite(w.file,'UPDATE catalog_enrichment_control SET generation=generation+1,revision=revision+1')}]);
 const out=await W.kick(w.env,{clock:far});
 assert.notEqual(out.mode,'created');assert.deepEqual(record(w.file),old);
}
{
 // order B: the claim commits first; the old instance's lease acquisition (owner-aware) is then refused and takes nothing
 const w=world({films:2});await W.kick(w.env,{clock});const far=()=>new Date(Date.parse(T)+3600000).toISOString();
 const out=await W.kick(w.env,{clock:far});assert.equal(out.mode,'created');assert.equal(out.instance,'ce-00000002');
 const g=(await Store.readControl(w.env)).generation;
 const refused=await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:far(),owner:{instance:'ce-00000001',generation:g}});
 assert.deepEqual(refused,{acquired:false,reason:'not_owner'});
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM projection_run WHERE projection='catalog_enrichment' AND lease_id IS NOT NULL")[0].n,0);
}
{
 // ordinary handover/park/wake swaps and an owner-less claim are unchanged (no claim guard): the unguarded swap succeeds over a live lease
 const w=world({films:1});await W.kick(w.env,{clock});const run=await W.readRunRecord(w.env);
 liveLease(w.file,'lease-x-00000001',new Date(Date.parse(T)+7200000).toISOString());
 assert.equal(await W.casRunRecord(w.env,run,{...run.record,at:'2026-11-26T10:30:00.000Z'}),true);
}
{
 // a STALE deterministic lease id (expired, left by an earlier acquisition) is never taken for a refused admission, even at expiry
 const w=world({films:1});await W.kick(w.env,{clock});newer(w.file);
 const g=(await Store.readControl(w.env)).generation;
 liveLease(w.file,'lease-ce-00000001-0',new Date(Date.parse(T)-1000).toISOString());
 const r=await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:T,owner:{instance:'ce-00000001',generation:g}});
 assert.equal(r.acquired,false,'the stale row with the same id is not our acquisition');
 // and the same id with a LIVE stale row of another until
 liveLease(w.file,'lease-ce-00000001-0',new Date(Date.parse(T)+5).toISOString());
 assert.equal((await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:T,owner:{instance:'ce-00000001',generation:g}})).acquired,false);
}
{
 // complete v87 (no attempt_gen): a committed batch whose reply is lost makes acquireLease THROW (safe refusal: the caller does nothing; the unused lease expires), never a silent acquisition on a guess
 const w=world({films:1,from:templateV87});await W.kick(w.env,{clock});const g=(await Store.readControl(w.env)).generation;
 const db=w.env.DB;w.env.DB=new Proxy(db,{get(t,prop){if(prop==='batch')return async(...a)=>{await t.batch(...a);throw new Error(OVERLOAD);};const v=t[prop];return typeof v==='function'?v.bind(t):v;}});
 await assert.rejects(()=>Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:T,owner:{instance:'ce-00000001',generation:g}}),/film_person_unavailable/);
}

// ---- review of e31056f: legacy chain exact-match refusal, unknown lease expiry is not a free lease ----
{
 const w=world({films:1});await W.kick(w.env,{clock});const g=(await Store.readControl(w.env)).generation;
 const own={instance:'ce-00000001',generation:g};
 const a=await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:T,owner:own});assert.equal(a.acquired,true);
 const b=await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:T,owner:own});
 assert.equal(b.acquired,false,'frozen clock: the same id and expiry hit the live-lease predicate, zero rows changed, readback matches but is not evidence');
}
for(const [label,expiry] of [['NULL','NULL'],['malformed',"'not-a-date'"],['non-text',"12345"],['impossible month',"'2020-99-99T99:99:99.000Z'"],['impossible day',"'2020-02-30T12:00:00.000Z'"]]){
 const w=world({films:2});await W.kick(w.env,{clock});const old=record(w.file);const far=()=>new Date(Date.parse(T)+3600000).toISOString();
 sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-x-00000001',${expiry},'${T}') ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`);
 const out=await W.kick(w.env,{clock:far});
 assert.notEqual(out.mode,'created',label);assert.deepEqual(record(w.file),old,label+': unknown expiry is not a proven free lease; the record is untouched');assert.equal(w.created.length,1,label);
}
{
 // a proven expired and a released lease still admit the claim
 for(const lease of ["'lease-x-00000001','2020-01-01T00:00:00.000Z'","NULL,NULL"]){
  const w=world({films:2});await W.kick(w.env,{clock});
  sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment',${lease},'${T}') ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`);
  const out=await W.kick(w.env,{clock:()=>new Date(Date.parse(T)+3600000).toISOString()});assert.equal(out.mode,'created',lease);
 }
}
// the v87 lost-batch test above must have COMMITTED its lease, not merely thrown
{
 const w=world({films:1,from:templateV87});await W.kick(w.env,{clock});const g=(await Store.readControl(w.env)).generation;
 const db=w.env.DB;w.env.DB=new Proxy(db,{get(t,prop){if(prop==='batch')return async(...a)=>{await t.batch(...a);throw new Error(OVERLOAD);};const v=t[prop];return typeof v==='function'?v.bind(t):v;}});
 await assert.rejects(()=>Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:T,owner:{instance:'ce-00000001',generation:g}}),/film_person_unavailable/);
 assert.equal(rows(w.file,"SELECT lease_id AS l FROM projection_run WHERE projection='catalog_enrichment'")[0]?.l,'lease-ce-00000001-0','the batch committed its lease before the reply was lost; the caller took nothing and it expires');
}
{
 // owner-aware lease acquisition holds the same known-expired rule: a lexically earlier but invalid expiry text is not a free lease
 for(const expiry of ["'not-a-date'","'2020-99-99T99:99:99.000Z'","'2020-02-30T12:00:00.000Z'"]){
  const w=world({films:1});await W.kick(w.env,{clock});const g=(await Store.readControl(w.env)).generation;
  sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-x-00000001',${expiry},'${T}') ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`);
  const r=await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:'2026-11-26T11:00:00.000Z',owner:{instance:'ce-00000001',generation:g}});
  assert.equal(r.acquired,false,expiry);
  assert.equal(rows(w.file,"SELECT lease_id AS l FROM projection_run WHERE projection='catalog_enrichment'")[0].l,'lease-x-00000001',expiry+': untouched');
 }
 // a canonical expired lease is taken
 const w=world({films:1});await W.kick(w.env,{clock});const g=(await Store.readControl(w.env)).generation;
 sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-x-00000001','2020-02-29T12:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`);
 assert.equal((await Store.acquireLease(w.env,{leaseId:'lease-ce-00000001-0',now:'2026-11-26T11:00:00.000Z',owner:{instance:'ce-00000001',generation:g}})).acquired,true);
}
// the park_resume phase is in the logged vocabulary
assert.ok(W.ORCHESTRATION_PHASES.includes('park_resume'));
// ---- required retire/resume writes end the instance with the typed phase error, in both fault orders ----
const retireWrite=(sql,params)=>runRecordWrite(sql,params);
for(const mode of ['before','after']){
 // paused control, then the retire write fails
 const w=world({films:1});await W.kick(w.env,{clock});sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
 const stats=inject(w,[{when:retireWrite,mode,times:1}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream())));
 assert.equal(stats.fired,1,mode);assert.deepEqual([out.stop,out.phase],['orchestration_failed','retire'],mode);assert.equal(events[0]?.phase,'retire',mode);
}
for(const mode of ['before','after']){
 // the idle re-check proves runnable work (a Film arrives after the retire), then the resume write fails: no durable running intent, the instance ends with the typed phase error
 const w=world({films:1});await W.kick(w.env,{clock});let retired=false;
 const body=params=>String(params?.[0]||'');
 const stats=inject(w,[
  {when:(sql,params)=>!retired&&runRecordWrite(sql,params)&&/"phase":"retired"/.test(body(params)),hook:async()=>{retired=true;w.addFilms([900]);},times:1},
  {when:(sql,params)=>retired&&runRecordWrite(sql,params)&&/"phase":"running"/.test(body(params)),mode,times:1},
 ]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream())));
 assert.equal(stats.fired,2,mode);assert.deepEqual([out.stop,out.phase],['orchestration_failed','idle_resume'],mode);assert.equal(events[0]?.phase,'idle_resume',mode);
}
// ---- ADR 0259: reconcileFast, the addressed two-minute recovery path ----
const fastSetup=(films=2)=>{const w=world({films});return w;};
const setStatus=(w,answer)=>{w.statusCalls=0;w.env.CATALOG_ENRICHMENT_WORKFLOW.get=async id=>{w.statusCalls++;if(answer==='not_found')throw new Error('instance.not_found');if(answer==='throws')throw new Error('network down');if(answer==='generic_missing')throw new Error('workflow binding does not exist');if(answer==='status_throws')return {sendEvent:async()=>{},status:async()=>{throw new Error('instance.not_found');}};return {sendEvent:async()=>{},status:async()=>({status:answer})};};};
const putRecord=(file,value)=>sqlite(file,`UPDATE projection_run SET summary_json='${typeof value==='string'?value.replace(/'/g,"''"):JSON.stringify(value)}' WHERE projection='${RUN_RECORD}'`);
const atOf=file=>Date.parse(record(file).at);
const GRACE=W.OWNER_GRACE_MS;
const quiet=async fn=>{const original=console.warn;const lines=[];console.warn=m=>{try{lines.push(JSON.parse(m));}catch{/* */}};try{return {out:await fn(),lines};}finally{console.warn=original;}};
const fast=(w,at)=>quiet(()=>W.reconcileFast(w.env,{clock:()=>at}));
{
 // idle and held outcomes write NOTHING and never reach the platform status read
 const cases=[
  ['control_not_active',w=>sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1"),w=>w.at0+GRACE+1000,'held'],
  ['grace',()=>{},w=>w.at0+GRACE-1,'held'],
  ['retired',w=>putRecord(w.file,{...record(w.file),phase:'retired',instance:null}),w=>w.at0+GRACE+9999,'held'],
  ['grace',w=>putRecord(w.file,{...record(w.file),phase:'parked'}),w=>w.at0+GRACE-1,'held'],
  ['lease_live',w=>liveLease(w.file,'lease-ce-00000001-0',new Date(Date.parse(T)+7200000).toISOString()),w=>w.at0+GRACE+1000,'held'],
  ['record_malformed',w=>putRecord(w.file,'{not json'),w=>w.at0+GRACE+1000,'refused'],
  ['record_phase_unsupported',w=>putRecord(w.file,{...record(w.file),phase:'weird'}),w=>w.at0+GRACE+1000,'refused'],
  ['record_successor_set',w=>putRecord(w.file,{...record(w.file),successor:'ce-00000009'}),w=>w.at0+GRACE+1000,'refused'],
  ['record_identity_invalid',w=>putRecord(w.file,{...record(w.file),instance:'ce-00000077'}),w=>w.at0+GRACE+1000,'refused'],
  ['record_identity_invalid',w=>putRecord(w.file,{...record(w.file),seq:Number.MAX_SAFE_INTEGER,instance:'ce-'+String(Number.MAX_SAFE_INTEGER).padStart(8,'0')}),w=>w.at0+GRACE+1000,'refused'],
  ['record_identity_invalid',w=>putRecord(w.file,{...record(w.file),seq:1.5}),w=>w.at0+GRACE+1000,'refused'],
  ['record_time_invalid',w=>putRecord(w.file,{...record(w.file),at:'yesterday'}),w=>Date.parse(T)+9e9,'refused'],
  ['lease_unknown',w=>sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','lease-x-00000001','2020-02-30T12:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`),w=>w.at0+GRACE+1000,'refused'],
 ];
 for(const [reason,setup,when,result] of cases){
  const w=fastSetup();await W.kick(w.env,{clock});w.at0=atOf(w.file);setStatus(w,'errored');setup(w);
  const before=rows(w.file,"SELECT projection,summary_json,lease_id,lease_until FROM projection_run ORDER BY projection");
  const stats=inject(w,[]);
  const {out,lines}=await fast(w,when(w));
  assert.equal(out.result,result,reason);assert.equal(out.reason,reason,reason);assert.equal(w.statusCalls,0,reason+': no status read');
  assert.equal(stats.executed.filter(e=>!/^\s*SELECT/i.test(e.sql)).length,0,reason+': zero writes');assert.equal(w.created.length,1,reason);
  assert.deepEqual(rows(w.file,"SELECT projection,summary_json,lease_id,lease_until FROM projection_run ORDER BY projection"),before,reason);
  assert.equal(lines.filter(l=>l.event==='catalog_enrichment_fast_tick').length,1,reason);
 }
 // no record at all
 const w=fastSetup();sqlite(w.file,`DELETE FROM projection_run WHERE projection='${RUN_RECORD}'`);setStatus(w,'errored');
 assert.deepEqual([(await fast(w,Date.parse(T)+1e8)).out.result,w.statusCalls],['held',0]);
 // unreadable control and unreadable record/lease are refused, never a healthy idle
 for(const [reason,when] of [['control_unreadable',sql=>/catalog_enrichment_control/.test(sql)],['record_unreadable',sql=>/SELECT summary_json FROM projection_run/.test(sql)],['lease_unreadable',sql=>/SELECT lease_id,lease_until FROM projection_run/.test(sql)]]){
  const x=fastSetup();await W.kick(x.env,{clock});setStatus(x,'errored');inject(x,[{when,mode:'before',times:1}]);
  const {out}=await fast(x,atOf(x.file)+GRACE+1000);assert.deepEqual([out.result,out.reason],['refused',reason]);assert.equal(x.statusCalls,0);
 }
}
{
 // the platform classification, positively: live is held, unknown/failed is refused, terminal and not-found are eligible
 for(const [answer,result,reason] of [['queued','held','platform_live'],['running','held','platform_live'],['paused','held','platform_live'],['waiting','held','platform_live'],['waitingForPause','held','platform_live'],['mystery','refused','platform_unknown'],['throws','refused','platform_unknown'],['unknown','refused','platform_unknown'],['not_found','refused','platform_unknown'],['generic_missing','refused','platform_unknown'],['status_throws','refused','platform_unknown']]){
  const w=fastSetup();await W.kick(w.env,{clock});setStatus(w,answer);const old=record(w.file);
  const {out}=await fast(w,atOf(w.file)+GRACE+1000);
  assert.deepEqual([out.result,out.reason,w.statusCalls],[result,reason,1],answer);assert.deepEqual(record(w.file),old,answer);assert.equal(w.created.length,1,answer);assert.ok(Number.isFinite(out.graceAgeMs)&&out.eligibleToCreateMs===null,answer+': timing facts: grace age known, eligibility never fabricated');
 }
 for(const answer of ['errored','terminated','complete']){
  const w=fastSetup();await W.kick(w.env,{clock});putRecord(w.file,{...record(w.file),occAfter:'cursor-7'});setStatus(w,answer);
  const {out,lines}=await fast(w,atOf(w.file)+GRACE+1000);
  assert.deepEqual([out.result,out.instance],['recovered','ce-00000002'],answer);
  assert.equal(record(w.file).instance,'ce-00000002');assert.equal(record(w.file).seq,2);assert.equal(record(w.file).occAfter,'cursor-7','the occurrence cursor is carried exactly as a handover does');assert.deepEqual(w.created,['ce-00000001','ce-00000002'],answer);
  assert.equal(lines.at(-1).result,'recovered');
 }
 // a dead parked owner is recovered the same way; a live parked wait stays held (platform_live)
 {
  const w=fastSetup();await W.kick(w.env,{clock});putRecord(w.file,{...record(w.file),phase:'parked',occAfter:'cursor-park'});setStatus(w,'errored');
  sqlite(w.file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('leftover-started','${T}','started','{}')`);
  const {out}=await fast(w,atOf(w.file)+GRACE+1000);
  assert.deepEqual([out.result,out.instance],['recovered','ce-00000002']);
  assert.equal(record(w.file).instance,'ce-00000002');assert.equal(record(w.file).phase,'running');assert.equal(record(w.file).occAfter,'cursor-park');
  assert.equal(rows(w.file,"SELECT state FROM catalog_enrichment_tick WHERE tick_id='leftover-started'")[0].state,'started','fast recovery does not close a leftover started tick');
 }
 {
  const w=fastSetup();await W.kick(w.env,{clock});putRecord(w.file,{...record(w.file),phase:'parked'});setStatus(w,'waiting');
  const old=record(w.file);
  const {out}=await fast(w,atOf(w.file)+GRACE+1000);
  assert.deepEqual([out.result,out.reason,w.statusCalls],['held','platform_live',1]);
  assert.deepEqual(record(w.file),old);
 }
 // the eligibility instant is NEVER known: an expired lease does not say when the status changed, and a delayed create completes later
 {
  const w=fastSetup();await W.kick(w.env,{clock});setStatus(w,'errored');
  liveLease(w.file,'lease-ce-00000001-0','2020-01-01T00:00:00.000Z');
  const create=w.env.CATALOG_ENRICHMENT_WORKFLOW.create;w.env.CATALOG_ENRICHMENT_WORKFLOW.create=async a=>{await new Promise(res=>setTimeout(res,30));return create(a);};
  const decided=atOf(w.file)+GRACE+5000;
  const {out}=await fast(w,decided);assert.equal(out.result,'recovered');
  assert.equal(out.eligibleToCreateMs,null,'a status transition observed only at this read and a delayed create: no eligibility latency is claimed');
  assert.equal(out.leaseExpiredAgeMs,decided-Date.parse('2020-01-01T00:00:00.000Z'),'the explicitly named lease-relative age is not eligibility latency');
 }
}
{
 // races: the lease is taken by the old instance AFTER the fast tick read it free and BEFORE its claim; and the record moves under a stale read
 const w=fastSetup();await W.kick(w.env,{clock});setStatus(w,'errored');const old=record(w.file);
 inject(w,[{when:claimStatement,mode:'hook',times:1,hook:async()=>liveLease(w.file,'lease-ce-00000001-0',new Date(Date.parse(T)+7200000).toISOString())}]);
 const {out}=await fast(w,atOf(w.file)+GRACE+1000);assert.deepEqual([out.result,out.reason],['held','claim_lost']);assert.deepEqual(record(w.file),old);assert.equal(w.created.length,1);
 const v=fastSetup();await W.kick(v.env,{clock});setStatus(v,'errored');
 inject(v,[{when:claimStatement,mode:'hook',times:1,hook:async()=>newer(v.file)}]);
 const r2=await fast(v,atOf(v.file)+GRACE+1000);assert.deepEqual([r2.out.result,r2.out.reason],['held','claim_lost']);assert.equal(record(v.file).instance,'ce-00000007','a stale observation only loses the CAS');assert.equal(v.created.length,1);
 // the converse: the fast claim commits first; the old instance is refused at its lease statement
 const x=fastSetup();await W.kick(x.env,{clock});setStatus(x,'errored');
 assert.equal((await fast(x,atOf(x.file)+GRACE+1000)).out.result,'recovered');
 const g=(await Store.readControl(x.env)).generation;
 assert.deepEqual(await Store.acquireLease(x.env,{leaseId:'lease-ce-00000001-0',now:new Date(atOf(x.file)+GRACE+2000).toISOString(),owner:{instance:'ce-00000001',generation:g}}),{acquired:false,reason:'not_owner'});
 // unknown CAS outcome (committed, reply lost): uncertain, no create on a guess; the next tick reads the record again by the same rules and burns the unstarted seq
 const y=fastSetup();await W.kick(y.env,{clock});setStatus(y,'errored');
 inject(y,[{when:claimStatement,mode:'after',times:1}]);
 const t0=atOf(y.file)+GRACE+1000;const u=await fast(y,t0);assert.deepEqual([u.out.result,u.out.reason],['uncertain','claim_unknown']);assert.equal(y.created.length,1);assert.equal(record(y.file).instance,'ce-00000002');
 setStatus(y,'errored');const held=await fast(y,t0+1000);assert.equal(held.out.reason,'grace','the new record is inside its own grace');
 const later=await fast(y,t0+GRACE+5000);assert.deepEqual([later.out.result,later.out.instance],['recovered','ce-00000003']);
 // unknown create: the record names a running instance with no lease; the next tick recovers it
 const z=fastSetup();await W.kick(z.env,{clock});setStatus(z,'errored');
 z.env.CATALOG_ENRICHMENT_WORKFLOW.create=async({id})=>{throw new Error('instance already exists');};
 const c=await fast(z,atOf(z.file)+GRACE+1000);assert.deepEqual([c.out.result],['uncertain']);assert.equal(record(z.file).instance,'ce-00000002');
 z.env.CATALOG_ENRICHMENT_WORKFLOW.create=async({id})=>{z.created.push(id);};
 const d=await fast(z,atOf(z.file)+GRACE+1000);assert.deepEqual([d.out.result,d.out.instance],['recovered','ce-00000003']);
 // a delayed create after supersession: the created id is the deterministic successor, and the stale instance ends without a write
 const up=upstream();const stale=await W.run(z.env,{instance:'ce-00000002'},mockStep(),deps(up));assert.equal(stale.stop,'superseded');assert.equal(up.calls.length,0);
}
{
 // pause and resume: a fast tick at a paused control holds; after the resume the generation moved and the claim carries the new generation
 const w=fastSetup();await W.kick(w.env,{clock});setStatus(w,'errored');
 sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1");
 assert.equal((await fast(w,atOf(w.file)+GRACE+1000)).out.reason,'control_not_active');
 sqlite(w.file,"UPDATE catalog_enrichment_control SET state='active',generation=generation+1,revision=revision+1");
 assert.equal((await fast(w,atOf(w.file)+GRACE+1000)).out.result,'recovered');
}
{
 // the dispatch is registered on the SAME firing as an independent promise with its own catch, and the periodic reconcile is unchanged
 const src=fs.readFileSync('src/worker.js','utf8');
 assert.match(src,/CatalogEnrichmentRunner\.reconcileFast\(env,\{\}\):undefined\)\.catch\(\(\)=>\{\}\)/);
 assert.match(src,/controller\.cron===CatalogEnrichmentRunner\.CRON\)\{execution\.waitUntil\(Promise\.resolve\(\)\.then\(\(\)=>CatalogEnrichmentRunner\.reconcile\(env,\{\}\)\)/);
 assert.equal(W.CRON,'11-59/15 * * * *');
}

{
 // ADR 0259 decision 4: the PHYSICAL statements of one dispatch on the real migrated schema (the instance work of an admitted instance is not counted here)
 const measure=async(setup,answer,when)=>{const w=fastSetup();await W.kick(w.env,{clock});w.at0=atOf(w.file);setStatus(w,answer);setup(w);const stats=inject(w,[]);await fast(w,when(w));return stats.executed.map(e=>e.sql.trim().split(/\s+/).slice(0,4).join(' '));};
 const idleControl=await measure(w=>sqlite(w.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1"),'errored',w=>w.at0+GRACE+1000);
 const idleGrace=await measure(()=>{},'errored',w=>w.at0+1000);
 const idleLease=await measure(w=>liveLease(w.file,'lease-x-00000001',new Date(Date.parse(T)+7200000).toISOString()),'errored',w=>w.at0+GRACE+1000);
 const liveOwner=await measure(()=>{},'running',w=>w.at0+GRACE+1000);
 const eligible=await measure(()=>{},'errored',w=>w.at0+GRACE+1000);
 console.log('fast dispatch physical statements: idle(control)',idleControl.length,'idle(grace)',idleGrace.length,'idle(live lease)',idleLease.length,'live owner (no claim)',liveOwner.length,'eligible (claim)',eligible.length);
 assert.ok(idleControl.length<=1&&idleGrace.length<=2&&idleLease.length<=3&&liveOwner.length<=3,'an idle or held dispatch is at most the control, the record and the lease reads');
 assert.ok(eligible.length<=5,'an eligible dispatch adds only the claim and its readback');
 assert.equal(idleGrace.filter(sql=>!/^SELECT/i.test(sql)).length+eligible.filter(sql=>/^(INSERT|DELETE)/i.test(sql)).length,0);
}
// ---- review P1.2: an UNKNOWN verdict is neither idle nor a seal (swallowed capability failure, and a FAILED attempt-generation read) ----
{
 const afterRetire=/^UPDATE projection_run SET summary_json/;
 const cases=[
  {name:'unreadable capability',rule:{when:sql=>/SELECT state,universal_enabled FROM catalog_enrichment_control/.test(sql),mode:'before',times:1,armOn:afterRetire}},
  {name:'failed generation read',rule:{when:sql=>/attempt_gen/.test(sql)&&/^SELECT/i.test(sql.trim()),mode:'before',times:1,armOn:afterRetire}},
 ];
 for(const item of cases){
  const w=world({films:2});await W.kick(w.env,{clock});
  const stats=inject(w,[item.rule]);
  const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream())));
  assert.equal(stats.fired,1,item.name);
  assert.deepEqual([out.stop,out.phase],['orchestration_failed','idle_recheck'],item.name+': the unknown verdict never answered idle');
 }
 // an unused generation (inert 0088: empty episode table, no open row) still answers a proven idle; the seal reports no_open and writes nothing
 const w=world({films:2});const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream())));
 assert.equal(out.stop,'idle');
}

// ---- handover: the swap is made only over this instance's record; an unknown outcome ends the instance and creates nothing ----
for(const item of [{mode:'before',next:'ce-00000002'},{mode:'after',next:'ce-00000003'}]){
 const w=world({films:6});await W.kick(w.env,{clock});
 const stats=inject(w,[{when:runRecordWrite,mode:item.mode,times:1}]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream(),{budget:small})));
 assert.equal(stats.fired,1);assert.deepEqual([out.stop,out.phase],['orchestration_failed','handover_cas'],item.mode);
 assert.deepEqual(w.created,['ce-00000001'],item.mode+': no successor is created on an unknown swap');
 assert.deepEqual(events.map(e=>e.phase),['handover_cas']);
 assert.equal(stats.executed.filter(e=>runRecordWrite(e.sql,e.params)&&/ce-00000002/.test(e.params.map(String).join(' '))).length,item.mode==='after'?1:0,'the swap is never repeated');
 await recovers(w,item.next);
}
{
 // the handover read fails: nothing is written
 const w=world({films:6});await W.kick(w.env,{clock});
 inject(w,[{when:runRecordRead,mode:'before',times:1,armOn:/^UPDATE projection_run SET summary_json/}]);
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream(),{budget:small})));
 assert.equal(out.stop,'orchestration_failed');assert.deepEqual(w.created,['ce-00000001']);
}
{
 // review P1.1: a newer owner's record is never taken over as the swap predecessor
 const w=world({films:6});await W.kick(w.env,{clock});
 const step=mockStep({after:async name=>{if(name==='drain-0')newer(w.file);}});
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{budget:small})));
 assert.equal(out.stop,'superseded');assert.equal(record(w.file).instance,'ce-00000007');assert.equal(record(w.file).seq,7);assert.deepEqual(w.created,['ce-00000001']);
}

// ---- park: an unwritable park is not an intent, an unreadable re-check is not "nothing runnable" ----
for(const phase of ['park','park_recheck']){
 const w=world({films:2});await W.kick(w.env,{clock});
 const real=upstream();
 const flip=async url=>String(url).startsWith('https://api.themoviedb.org/')?res(503):real(url);
 const rule=phase==='park'
  ?{when:(sql,params)=>runRecordWrite(sql,params)&&/"phase":"parked"/.test(params.map(String).join(' ')),mode:'before',times:1}
  :{when:sql=>/^SELECT/i.test(sql.trim())&&/FROM enrichment_signal/.test(sql),mode:'before',times:1,armOn:/^UPDATE projection_run SET summary_json/};
 const stats=inject(w,[rule]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(flip)));
 assert.ok(stats.fired>=1,phase);
 assert.deepEqual([out.stop,out.phase],['orchestration_failed',phase]);assert.ok(events.some(event=>event.phase===phase));
 if(phase==='park_recheck')assert.equal(record(w.file).phase,'retired','the park intent was withdrawn');
}

// ---- yield / error backoff hold: a hold_park that cannot be written ENDS the instance; leftover started ticks stay started (ADR 0247) ----
{
 const leftover=(file)=>sqlite(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('leftover-started','${T}','started','{}')`);
 for(const mode of ['before','after']){
  const w=world({films:2});await W.kick(w.env,{clock});leftover(w.file);
  const step=mockStep();let yields=0;
  const until=Date.parse(T)+600000;
  const stats=inject(w,[{when:(sql,params)=>runRecordWrite(sql,params)&&/"phase":"parked"/.test(params.map(String).join(' ')),mode,times:1}]);
  const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{shouldYield:async()=>yields++<1?{until}:null})));
  assert.equal(stats.fired,1,mode);
  assert.deepEqual([out.stop,out.phase],['orchestration_failed','hold_park'],mode);
  assert.deepEqual(events.map(event=>event.phase),['hold_park'],mode);
  assert.equal(holds(step).length,0,mode+': no wait after a failed hold_park');
  assert.equal(rows(w.file,"SELECT state FROM catalog_enrichment_tick WHERE tick_id='leftover-started'")[0].state,'started',mode+': leftover started is not rewritten');
  if(mode==='before'){
   assert.equal(record(w.file).phase,'running',mode);
   await recovers(w,'ce-00000002');
  }
  if(mode==='after'){
   assert.equal(record(w.file).phase,'parked',mode);
   setStatus(w,'errored');
   const {out:fastOut}=await fast(w,Date.parse(record(w.file).at)+GRACE+1000);
   assert.deepEqual([fastOut.result,fastOut.reason,fastOut.instance],['recovered','started','ce-00000002'],mode);
   assert.equal(rows(w.file,"SELECT state FROM catalog_enrichment_tick WHERE tick_id='leftover-started'")[0].state,'started',mode+': recovery does not close the leftover tick');
  }
 }
}
{
 // hold_resume is required: a failed resume ends the instance; leftover started stays started
 const w=world({films:2});await W.kick(w.env,{clock});
 sqlite(w.file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,state,counts_json) VALUES ('leftover-started','${T}','started','{}')`);
 const step=mockStep();let yields=0,parked=false;
 const until=Date.parse(T)+600000;
 const body=params=>params.map(String).join(' ');
 inject(w,[
  {when:(sql,params)=>runRecordWrite(sql,params)&&/"phase":"parked"/.test(body(params)),hook:()=>{parked=true;},times:1},
  {when:(sql,params)=>parked&&runRecordWrite(sql,params)&&/"phase":"running"/.test(body(params)),mode:'before',times:1},
 ]);
 const {out,events}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(upstream(),{shouldYield:async()=>yields++<1?{until}:null})));
 assert.deepEqual([out.stop,out.phase],['orchestration_failed','hold_resume']);
 assert.deepEqual(events.map(event=>event.phase),['hold_resume']);
 assert.ok(step.log.some(entry=>entry[0]==='wait'&&String(entry[1]).startsWith('hold-')));
 assert.equal(rows(w.file,"SELECT state FROM catalog_enrichment_tick WHERE tick_id='leftover-started'")[0].state,'started');
 assert.equal(record(w.file).phase,'parked');
}

// ---- a permanent outage is bounded: every attempt ends at once, no work, no upstream call, no error out of the instance ----
{
 const w=world({films:2});const up=upstream();const step=mockStep();
 inject(w,[{when:controlRead,mode:'before',times:1000}]);
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},step,deps(up)));
 assert.equal(out.stop,'orchestration_failed');assert.equal(up.calls.length,0);assert.equal(metaCount(w.file),0);assert.equal(step.log.length,0);
}

// ---- body re-entry (review P1.3): with cached steps a failure can only END the instance, never start a drain the original path skipped ----
function cachingStep({abortAfter=null,cache=new Map()}={}){
 const ran=[];
 return {cache,ran,do:async(name,fn)=>{if(cache.has(name))return cache.get(name);ran.push(name);const out=await fn();cache.set(name,out);if(name===abortAfter)throw new Error('evicted');return out;},waitForEvent:async()=>{throw new Error('timeout');}};
}
{
 const w=world({films:4});await W.kick(w.env,{clock});
 const first=cachingStep({abortAfter:'drain-0'});
 await assert.rejects(logged(()=>W.run(w.env,{instance:'ce-00000001'},first,deps(upstream()))),/evicted/);
 const done=metaCount(w.file);
 // re-entry on a failing control read: the cached drain-0 is not run again and nothing new starts
 const stats=inject(w,[{when:controlRead,mode:'before',times:1}]);
 const second=cachingStep({cache:first.cache});
 const up=upstream();
 const {out}=await logged(()=>W.run(w.env,{instance:'ce-00000001'},second,deps(up)));
 assert.equal(stats.fired,1);assert.equal(out.stop,'orchestration_failed');assert.deepEqual(second.ran,[],'no step was run on the re-entry');assert.equal(up.calls.length,0);assert.equal(metaCount(w.file),done);
}

// ---- an unknown phase name never reaches the log ----
assert.deepEqual([...W.ORCHESTRATION_PHASES].sort(),[...new Set(W.ORCHESTRATION_PHASES)].sort());

// identical-claim race: two fast dispatches observe the SAME record and status under the SAME fixed clock, so both compute a byte-identical claim body. Only the statement that changes the row may win.
{
 const w=fastSetup();await W.kick(w.env,{clock});setStatus(w,'errored');
 const at=atOf(w.file)+GRACE+1000;let arrived=0;let release;const gate=new Promise(res=>{release=res;});
 inject(w,[{when:claimStatement,mode:'hook',times:2,hook:async()=>{arrived++;if(arrived===2)release();await gate;}}]);
 const before=w.created.length;
 const [a,b]=await Promise.all([fast(w,at),fast(w,at)]);
 const results=[a.out,b.out].map(o=>o.result).sort();
 assert.deepEqual(results,['held','recovered'],'exactly one of two identical claims wins; the loser is held');
 assert.equal([a.out,b.out].find(o=>o.result==='held').reason,'claim_lost');
 assert.equal(w.created.length-before,1,'one create attempt only');
 assert.equal(record(w.file).seq,2);
}
const overlapReport=[];
// overlap through the REAL claim paths (no row substitutions): the fast tick, the causal kick and the periodic reconcile racing for one dead owner: exactly one claim wins and exactly one successor exists
for(const [name,other] of [['kick',(w,at)=>W.kick(w.env,{clock:()=>new Date(at).toISOString()})],['reconcile',(w,at)=>W.reconcile(w.env,{clock:()=>new Date(at).toISOString()})]]){
 for(const order of ['fast-first','other-first']){
  const w=fastSetup();await W.kick(w.env,{clock});
  // realistic platform: only the first instance is dead (its sendEvent throws, status errored); any successor is running
  w.env.CATALOG_ENRICHMENT_WORKFLOW.get=async id=>({sendEvent:async()=>{if(id==='ce-00000001')throw new Error('instance not running');},status:async()=>({status:id==='ce-00000001'?'errored':'running'})});
  const at=atOf(w.file)+GRACE+1000;
  const meter=inject(w,[]);const calls={get:0,sendEvent:0,status:0,create:0};
  {const g=w.env.CATALOG_ENRICHMENT_WORKFLOW.get;w.env.CATALOG_ENRICHMENT_WORKFLOW.get=async id=>{calls.get++;const inst=await g(id);return {sendEvent:async(...x)=>{calls.sendEvent++;return inst.sendEvent(...x);},status:async()=>{calls.status++;return inst.status();}};};const c=w.env.CATALOG_ENRICHMENT_WORKFLOW.create;if(c)w.env.CATALOG_ENRICHMENT_WORKFLOW.create=async x=>{calls.create++;return c(x);};}
  const jobs=order==='fast-first'?[fast(w,at),Promise.resolve().then(()=>other(w,at))]:[Promise.resolve().then(()=>other(w,at)),fast(w,at)];
  const res=await Promise.all(jobs);
  overlapReport.push({pair:name+' '+order,d1Statements:meter.executed.length,rowsWritten:'not exposed by the stand-in',bindingCalls:calls,providerSubrequestMetrics:'unsupported by the offline stand-in (statement and binding-call counts are exact)'});assert.ok(meter.executed.length>0&&calls.create===1,name+' '+order+': metered, exactly one create call');
  const rec=record(w.file);
  assert.equal(rec.seq,2,name+' '+order+': exactly one claim advanced the record (one successor, never two)');
  assert.equal(new Set(w.created).size,w.created.length,name+' '+order+': no instance id was created twice');
  assert.deepEqual(w.created.filter(id=>id!=='ce-00000001'),['ce-00000002'],name+' '+order+': exactly one successor create');
 }
}
console.log('overlap metering: '+JSON.stringify(overlapReport));
// the admitted instance's own first normal drain (idle fixture) is a separate, unchanged cost from the dispatch above
{
 const w=world({films:0});let n=0;inject(w,[{when:()=>{n++;return false;}}]);
 await W.run(w.env,{instance:'ce-00000001'},mockStep(),deps(upstream()));
 console.log('admitted instance first drain (idle fixture, no films) physical statements: '+n);
}
console.log('catalog enrichment workflow orchestration failure: ok');
