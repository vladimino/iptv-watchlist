import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-374 S4-4 (ADR 0128): the DORMANT durable driver of the producer pass (src/canonical-producer-driver.js) on the sqlite3-CLI D1 stand-in with the real migration chain (tables, CHECKs and triggers of 0020) and the real store. The unit appliers are
// scripted (they stand in for the `apply*Units` layers, whose own tests live with them), so each scenario of the ADR failure-mode table is exercised against REAL durable state. No Worker, R2, D1 or Cloudflare access.
// Covered: the required parameters and the lease bound, dormancy (one marker read, nothing written), the happy pass and its slices, a pass killed before or after a slice commit, an injected batch failure and a lost answer, a database outage over repeated steps,
// poison units (strike 1, 2, third), a systemic failure at count 1, the immediate re-plan, permanent and recoverable refusals, planner refusals (a malformed unit, more than 50 credits), a plan change, a concurrent step, a moved marker, an unresolved receipt,
// the slice statement cap, the partial pass, exception isolation, the retry pass (due, not due, left plan, source changed, abandoned, recoverable unchanged and changed, still failing, systemic), the dictionary pass (resolver, owner-review cases, resume),
// freshness at the consumer boundary, and the static dormancy. DRIVER_SRC points the file at a mutant copy of src/; DRIVER_TEMPLATE at a prebuilt template database.
import {holdNames,holdRead} from './on-hold-chain.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const SRC=process.env.DRIVER_SRC?path.resolve(process.env.DRIVER_SRC):path.resolve('src');
const load=name=>import(pathToFileURL(path.join(SRC,name)).href);
const D=await load('canonical-producer-driver.js');
const S=await load('canonical-producer-store.js');
const {writerRoute}=await load('canonical-writer-route.js');
const {RETRY_POLICY}=await load('canonical-receipts.js');
const {applyEpgUnits}=await load('canonical-epg-producer.js');
const {runEpgProducerPass,retryEpgProducerResults,runDictionaryProducerPass,readCanonicalFreshness,readerDecision,MAX_DEADLINE_MS}=D;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-producer-driver-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
if(process.env.DRIVER_TEMPLATE)fs.copyFileSync(process.env.DRIVER_TEMPLATE,template);
else{
 const chain=holdNames();
 assert.equal(sqlite(template,chain.map(name=>holdRead(name)).join('\n')).status,0);
}
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
let n=0;
function database(stage='open'){
 const file=path.join(root,'s-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 if(['r2','prepared','open','held'].includes(stage))assert.equal(sqlite(file,VERIFY).status,0);
 if(['prepared','open','held'].includes(stage))assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 if(stage==='open'||stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 if(stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").status,0);
 return file;
}
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const T='2026-11-13T10:00:00.000Z';
const LATER='2026-11-13T13:00:00.000Z';
const GEN='gen-285';
const hex=c=>c.repeat(64);
const ID=i=>'film:tmdb:'+(100+i);
const films=count=>Array.from({length:count},(_,i)=>({id:ID(i),facts:{film:{contractVersion:1,originalTitle:'T'+i}}}));
const mkNow=(start=T)=>{let tick=0;return ()=>new Date(Date.parse(start)+(tick++)*1000).toISOString();};
const TABLES=['canonical_producer_run','canonical_producer_unit_result'];
const dump=file=>JSON.stringify(TABLES.map(table=>[table,rows(file,'SELECT * FROM '+table+' ORDER BY 1,2,3,4,5')]));
const runRow=file=>rows(file,"SELECT * FROM canonical_producer_run WHERE origin='epg'")[0]||null;
const results=file=>rows(file,'SELECT * FROM canonical_producer_unit_result ORDER BY pass_no,kind,unit_id,created_at');
const count=(file,table)=>Number(Object.values(rows(file,'SELECT COUNT(*) FROM '+table)[0])[0]);

// ---- scripted appliers: the return value of an `apply*Units` call over a ONE-unit plan ----
const ZERO={applied:0,noop:0,already:0,unknown:0,failed:0,absent:0,pending:0};
const OK=(kind='applied')=>({skipped:false,cursor:1,done:true,counts:{...ZERO,[kind]:1},failures:[],stoppedBy:null});
const FAIL=code=>({skipped:false,cursor:1,done:true,counts:{...ZERO,failed:1},failures:[{id:'x',code}],stoppedBy:null});
const HELD=code=>({skipped:false,cursor:0,done:false,counts:{...ZERO},failures:[],stoppedBy:code});
const SKIPPED={skipped:true,reason:'film_person_route_not_open',cursor:0,done:false,counts:{...ZERO},failures:[]};
function scripted(behaviour={}){
 const log=[],calls={};
 const apply=async(env,{plan})=>{
  const unit=plan.units[0];
  log.push(unit.id);calls[unit.id]=(calls[unit.id]||0)+1;
  const step=behaviour[unit.id];
  return step?step(calls[unit.id],{env,plan,unit}):OK();
 };
 return {apply,log,calls};
}
const STAMP_SNAPSHOT={no_identity_row:{film:{id:ID(1),revision:1},identity:null},film_person_reference:{film:{id:ID(1),revision:1},persons:[]}};
const prerequisites=async({code})=>{if(!STAMP_SNAPSHOT[code])throw Object.assign(new Error('x'),{code:'film_person_unavailable'});return STAMP_SNAPSHOT[code];};
const params=(over={})=>{
 const film=over.film||scripted();
 return {runId:'R1',sourceGeneration:GEN,at:T,films:films(5),sliceSize:2,maxSlicesPerRun:10,sliceDeadlineMs:60000,prerequisites,now:mkNow(),generationOrder:(a,b)=>a<b?-1:a>b?1:0,appliers:{film:film.apply},...over};
};

// 1. Required parameters, no default; the deadline sits inside the step lease with its margin. Nothing is read.
{
 const lease=fs.readFileSync('src/epg-orchestration.js','utf8');
 assert.ok(lease.includes('LEASE_MS=5*60000')&&lease.includes('BOUNDARY_MARGIN_MS=15000'),'the lease numbers the driver pins');
 assert.equal(MAX_DEADLINE_MS,5*60000-15000);
 const file=database('open'),env=envOf(file);
 for(const [field,value] of [['sliceSize',undefined],['sliceSize',0],['sliceSize',51],['sliceSize',1.5],['maxSlicesPerRun',undefined],['maxSlicesPerRun',0],['sliceDeadlineMs',undefined],['sliceDeadlineMs',MAX_DEADLINE_MS+1],['sliceDeadlineMs',0],['prerequisites',undefined]]){
  const result=await runEpgProducerPass(env,params({[field]:value}));
  assert.deepEqual(result,{state:'invalid_parameters',field},field+'='+value);
 }
 assert.equal((await runEpgProducerPass(env,params({sliceDeadlineMs:MAX_DEADLINE_MS}))).state,'complete','the largest legal deadline');
 assert.equal((await runEpgProducerPass(envOf(database('open')),undefined)).state,'invalid_parameters');
 const fresh=envOf(database('open'));
 assert.deepEqual(await retryEpgProducerResults(fresh,{...params(),limit:undefined}),{state:'invalid_parameters',field:'limit'});
 assert.deepEqual(await retryEpgProducerResults(fresh,{...params(),limit:51}),{state:'invalid_parameters',field:'limit'});
 assert.deepEqual(await retryEpgProducerResults(fresh,{...params(),limit:5,sliceDeadlineMs:MAX_DEADLINE_MS+1}),{state:'invalid_parameters',field:'sliceDeadlineMs'});
 assert.equal(fresh.DB.calls.queries,0,'a refused call reads nothing');
 assert.deepEqual(await runDictionaryProducerPass(fresh,{...params(),version:'v1',entries:[],at:T}),{state:'invalid_parameters',field:'dictionary'});
}

// 2. Below open: refused with film_person_unavailable, no applier call, nothing written; held is a named error, never a fallback.
for(const stage of ['legacy','r2','prepared']){
 const file=database(stage),before=dump(file),film=scripted();
 const spy={resolved:0,reviewed:0};
 const probe=envOf(file);await writerRoute(probe).catch(()=>{});
 for(const call of [env=>runEpgProducerPass(env,params({film,departed:[ID(7)]})),env=>retryEpgProducerResults(env,{...params({film,departed:[ID(7)]}),limit:5}),env=>runDictionaryProducerPass(env,{...params({film}),version:'v1',entries:[{id:'d1',original:'O',title:'T',status:'verified'}],at:T,resolveFilm:async()=>{spy.resolved++;return {filmId:ID(1)};},readOwnerReview:async()=>{spy.reviewed++;return {read:'ok',entry:'absent'};}})]){
  const env=envOf(file);
  assert.deepEqual(await call(env),{state:'error',code:'film_person_unavailable'},stage);
  assert.equal(env.DB.calls.queries,probe.DB.calls.queries,'exactly the marker read ('+stage+')');
  assert.equal(env.DB.calls.batches,0);
 }
 assert.equal(film.log.length,0);assert.equal(dump(file),before,'nothing written at '+stage);
 assert.deepEqual(spy,{resolved:0,reviewed:0},'the resolver and the owner-review read are not called below open ('+stage+')');
}
{
 const file=database('held'),film=scripted(),before=dump(file);
 const result=await runEpgProducerPass(envOf(file),params({film}));
 assert.deepEqual([result.state,result.code],['error','film_person_held']);
 assert.equal(film.log.length,0);assert.equal(dump(file),before);
}

// 3. The happy pass: slices of 2, the claim only at completion, a second call is a no-op.
{
 const file=database('open'),film=scripted(),env=envOf(file);
 const result=await runEpgProducerPass(env,params({film}));
 assert.deepEqual([result.state,result.slices,result.counts,result.openAtCompletion,result.appliedGeneration],['complete',3,{applied:5,noop:0,kept:0,failed:0},0,GEN]);
 const row=runRow(file);
 assert.deepEqual([row.pass_state,row.applied_generation,row.cursor_id,row.n_applied,row.pass_no,row.run_key],['passed',GEN,ID(4),5,1,'epg:R1']);
 assert.equal(count(file,'canonical_producer_unit_result'),0,'a succeeded unit leaves no row');
 assert.deepEqual(film.log,[0,1,2,3,4].map(ID));
 const again=await runEpgProducerPass(env,params({film}));
 assert.equal(again.state,'already_complete');assert.equal(film.log.length,5,'no unit is applied again');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:GEN})).freshness,'current');
 // mixed outcomes are counted by kind
 const mixed=database('open'),m=scripted({[ID(1)]:()=>OK('noop'),[ID(2)]:()=>OK('already'),[ID(3)]:()=>OK('absent')});
 const out=await runEpgProducerPass(envOf(mixed),params({film:m}));
 assert.deepEqual(out.counts,{applied:3,noop:1,kept:1,failed:0});
}

// 4. A pass killed after units were applied and before the slice commit, an injected batch failure and a lost answer.
{
 const file=database('open'),film=scripted();
 let armed=true;
 const env=envOf(file,{onBatch:async statements=>{if(armed&&statements.some(item=>/n_applied=n_applied\+/.test(item.text))){armed=false;throw new Error('D1_ERROR: network connection lost');}}});
 const first=await runEpgProducerPass(env,params({film}));
 assert.deepEqual([first.state,first.code],['stopped','producer_transport'],'the failed slice batch is a systemic stop');
 let row=runRow(file);
 assert.deepEqual([row.cursor_id,row.n_applied,row.strike_count,row.pass_state,row.stopped_by],[null,0,0,'stopped','producer_transport'],'the cursor, the counts and the strike are as before');
 const second=await runEpgProducerPass(envOf(file),params({film}));
 assert.equal(second.state,'complete');
 assert.deepEqual(film.log,[0,1,0,1,2,3,4].map(i=>ID(i)),'the unacknowledged slice is revisited, nothing is lost');
 row=runRow(file);assert.deepEqual([row.n_applied,row.pass_state,row.applied_generation],[5,'passed',GEN]);
}
{
 // the answer of the slice commit is lost AFTER it committed: the next step resumes after that cursor and revisits nothing
 const file=database('open'),film=scripted(),real=d1Standin(file);
 let batches=0;
 const lossy={DB:{...real,calls:real.calls,prepare:real.prepare.bind(real),batch:async statements=>{batches++;const answer=await real.batch(statements);if(statements.some(item=>/n_applied=n_applied\+/.test(item.text))&&batches<=2)throw new Error('D1_ERROR: network lost after commit');return answer;}}};
 const first=await runEpgProducerPass(lossy,params({film}));
 assert.deepEqual([first.state,first.code],['stopped','producer_transport']);
 assert.equal(runRow(file).cursor_id,ID(1),'the committed slice stays committed');
 const second=await runEpgProducerPass(envOf(file),params({film}));
 assert.equal(second.state,'complete');
 assert.deepEqual(film.log,[0,1,2,3,4].map(ID),'no committed unit is applied again');
}
{
 // killed after the slice commit: resume after the cursor (a fresh call over the same database is exactly that)
 const file=database('open'),film=scripted();
 const partial=await runEpgProducerPass(envOf(file),params({film,maxSlicesPerRun:1}));
 assert.deepEqual([partial.state,partial.reason,partial.slices],['partial','max_slices',1]);
 let row=runRow(file);assert.deepEqual([row.cursor_id,row.pass_state,row.applied_generation],[ID(1),'passing',null]);
 assert.equal((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN})).freshness,'lagging','a partial pass is never current');
 const rest=await runEpgProducerPass(envOf(file),params({film}));
 assert.equal(rest.state,'complete');assert.deepEqual(film.log,[0,1,2,3,4].map(ID));
}

// 5. A database outage over repeated steps never reclassifies a unit: cursor and strike count stay, no result row appears.
{
 const file=database('open'),film=scripted({[ID(2)]:()=>FAIL('film_person_unavailable')});
 for(let step=0;step<5;step++){
  const out=await runEpgProducerPass(envOf(file),params({film}));
  assert.deepEqual([out.state,out.code],['stopped','film_person_unavailable'],'step '+step);
  const row=runRow(file);
  assert.deepEqual([row.cursor_id,row.strike_count,row.strike_id,row.stopped_by],[ID(1),0,null,'film_person_unavailable']);
  assert.equal(count(file,'canonical_producer_unit_result'),0);
 }
 // the unit succeeds when the database returns
 film.calls[ID(2)]=0;
 const healthy=scripted();
 assert.equal((await runEpgProducerPass(envOf(file),params({film:healthy}))).state,'complete');
}
{
 // a real outage of the store itself (every statement fails after the run is open): a named stop, nothing changed, nothing thrown
 const file=database('open'),film=scripted();
 let down=false;
 const env=envOf(file,{onQuery:async()=>{if(down)throw new Error('D1_ERROR: network connection lost');},onBatch:async()=>{if(down)throw new Error('D1_ERROR: network connection lost');}});
 film.apply.bind(null);
 const probe=params({film:{apply:async(e,a)=>{down=true;return scripted().apply(e,a);}}});
 const out=await runEpgProducerPass(env,probe);
 assert.equal(out.state,'stopped');assert.equal(out.recorded,false,'the stop itself could not be written');
 down=false;
 const row=runRow(file);assert.deepEqual([row.cursor_id,row.strike_count,row.n_applied],[null,0,0]);
 assert.equal((await runEpgProducerPass(envOf(file),params({film}))).state,'complete');
}

{
 // a stop inside a slice keeps the durable prefix of that slice (the units before the stopping one are committed first)
 const file=database('open');
 const out=await runEpgProducerPass(envOf(file),params({film:scripted({[ID(3)]:()=>FAIL('film_person_unavailable')}),sliceSize:5}));
 assert.equal(out.state,'stopped');assert.deepEqual([runRow(file).cursor_id,runRow(file).n_applied],[ID(2),3]);
 for(const stopper of [()=>HELD('film_person_held'),()=>SKIPPED,()=>({skipped:false,cursor:1,done:true,counts:{...ZERO,unknown:1},failures:[],stoppedBy:null})]){
  const held=database('open');
  const h=await runEpgProducerPass(envOf(held),params({film:scripted({[ID(3)]:stopper}),sliceSize:5}));
  assert.equal(h.state,'stopped');assert.deepEqual([runRow(held).cursor_id,runRow(held).n_applied],[ID(2),3],'the prefix before the stopping unit is committed');
 }
 // a named kept outcome thrown by a layer is counted and leaves no row
 const kept=database('open');
 const k=await runEpgProducerPass(envOf(kept),params({film:scripted({[ID(2)]:()=>FAIL('owner_kept')})}));
 assert.deepEqual([k.state,k.counts,count(kept,'canonical_producer_unit_result')],['complete',{applied:4,noop:0,kept:1,failed:0},0]);
 // a release of a Film that is not stored has nothing to release: it is left out of the plan, no result, no applier call
 const absent=database('open'),film=scripted();
 const a=await runEpgProducerPass(envOf(absent),params({film,departed:[ID(7)]}));
 assert.deepEqual([a.state,film.log.includes(ID(7)),count(absent,'canonical_producer_unit_result'),rows(absent,"SELECT unit_count FROM canonical_producer_run")[0].unit_count],['complete',false,0,5]);
}

// 6. Poison unit: strike 1, strike 2, then the durable result and the cursor in ONE batch; the pass continues.
{
 const file=database('open'),film=scripted({[ID(1)]:()=>FAIL('identity_collision')});
 let out=await runEpgProducerPass(envOf(file),params({film}));
 assert.deepEqual([out.state,out.code,out.strikes,out.unit],['struck','identity_collision',1,{kind:'film_facts',id:ID(1)}]);
 let row=runRow(file);
 assert.deepEqual([row.cursor_id,row.strike_count,row.strike_id,row.strike_class,row.n_applied],[ID(0),1,ID(1),'identity_collision',1],'the unit before it is committed, the strike is recorded, the cursor did not move for it');
 out=await runEpgProducerPass(envOf(file),params({film}));
 assert.deepEqual([out.state,out.strikes],['struck',2]);
 assert.equal(runRow(file).strike_count,2);
 assert.equal(count(file,'canonical_producer_unit_result'),0,'no result before the third proven failure');
 out=await runEpgProducerPass(envOf(file),params({film}));
 assert.deepEqual([out.state,out.counts.failed,out.openAtCompletion],['complete',1,1]);
 row=runRow(file);assert.deepEqual([row.strike_count,row.strike_id,row.n_failed,row.pass_state,row.open_at_completion],[0,null,1,'passed',1]);
 const [result]=results(file);
 assert.deepEqual([result.state,result.code,result.attempts,result.retry_owner,result.kind,result.unit_id,result.pass_no],['open','identity_collision',3,'unit','film_facts',ID(1),1]);
 assert.ok(result.next_attempt_at>T&&result.prereq_stamp===null);
 assert.equal((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN})).freshness,'partial','passed with a live membership result');
 assert.deepEqual(film.log.filter(id=>id===ID(1)).length,3,'attempted once per step');
}
{
 // the unit succeeds mid-count: the strike is cleared by that outcome
 const file=database('open'),film=scripted({[ID(1)]:calls=>calls===1?FAIL('identity_collision'):OK()});
 assert.equal((await runEpgProducerPass(envOf(file),params({film}))).state,'struck');
 assert.equal(runRow(file).strike_count,1);
 assert.equal((await runEpgProducerPass(envOf(file),params({film}))).state,'complete');
 assert.deepEqual([runRow(file).strike_count,runRow(file).strike_id,count(file,'canonical_producer_unit_result')],[0,null,0]);
}
{
 // a systemic failure while the count is 1 touches no strike column; another class restarts at 1; the same unit with another class is a new identity
 const file=database('open');
 let step=0;
 const film=scripted({[ID(1)]:()=>{step++;return step===1?FAIL('identity_collision'):step===2?FAIL('film_person_unavailable'):step===3?FAIL('identity_collision'):FAIL('person_role_collision');}});
 assert.equal((await runEpgProducerPass(envOf(file),params({film}))).state,'struck');
 const stopped=await runEpgProducerPass(envOf(file),params({film}));
 assert.deepEqual([stopped.state,stopped.code],['stopped','film_person_unavailable']);
 let row=runRow(file);assert.deepEqual([row.strike_count,row.strike_class,row.pass_state],[1,'identity_collision','stopped']);
 assert.equal((await runEpgProducerPass(envOf(file),params({film}))).strikes,2,'the count survived the stop');
 assert.equal((await runEpgProducerPass(envOf(file),params({film}))).strikes,1,'another class is a new identity starting at 1');
 row=runRow(file);assert.deepEqual([row.strike_count,row.strike_class],[1,'person_role_collision']);
}

// 7. The immediate re-plan: the first two codes are applied once more before they count.
{
 const file=database('open'),film=scripted({[ID(1)]:calls=>calls===1?FAIL('film_person_revision_conflict'):OK()});
 assert.equal((await runEpgProducerPass(envOf(file),params({film}))).state,'complete');
 assert.equal(film.calls[ID(1)],2);assert.equal(runRow(file).strike_count,0);
 const other=database('open'),both=scripted({[ID(1)]:()=>FAIL('film_person_precondition')});
 const out=await runEpgProducerPass(envOf(other),params({film:both}));
 assert.deepEqual([out.state,out.strikes,both.calls[ID(1)]],['struck',1,2]);
}

// 8. Named refusals are durable at first observation, no strike; a recoverable one carries its stamp; a prerequisite read that fails or is malformed stops the pass.
{
 const file=database('open');
 const film=scripted({[ID(1)]:()=>FAIL('film_person_bounded'),[ID(3)]:()=>FAIL('no_identity_row')});
 const out=await runEpgProducerPass(envOf(file),params({film}));
 assert.deepEqual([out.state,out.counts],['complete',{applied:3,noop:0,kept:0,failed:2}]);
 const list=results(file);
 assert.deepEqual(list.map(row=>[row.unit_id,row.state,row.code,row.attempts]),[[ID(1),'refused_permanent','film_person_bounded',1],[ID(3),'refused_recoverable','no_identity_row',1]]);
 assert.deepEqual([list[0].next_attempt_at,list[0].prereq_stamp],[null,null]);
 assert.ok(list[1].prereq_stamp&&list[1].next_attempt_at);
 assert.equal(runRow(file).strike_count,0);
 assert.equal(out.openAtCompletion,2,'both are membership-affecting live results');
 for(const bad of [async()=>{throw Object.assign(new Error('x'),{code:'film_person_unavailable'});},async()=>({film:{id:ID(3)}})]){
  const stopFile=database('open');
  const refused=await runEpgProducerPass(envOf(stopFile),params({film:scripted({[ID(3)]:()=>FAIL('no_identity_row')}),prerequisites:bad}));
  assert.equal(refused.state,'stopped');assert.equal(runRow(stopFile).cursor_id,ID(2),'the cursor stops before the unit that could not be recorded, the prefix is kept');assert.equal(count(stopFile,'canonical_producer_unit_result'),0);
 }
 // an unclassified code stops the pass (fail closed)
 const unknownFile=database('open');
 const unknown=await runEpgProducerPass(envOf(unknownFile),params({film:scripted({[ID(2)]:()=>FAIL('totally_new_code')})}));
 assert.deepEqual([unknown.state,unknown.code],['stopped','unclassified']);
}
// 8b. Planner refusals: a malformed Film unit is a per-unit result (a long list is not refused, ADR 0249). After ADR 0269 Recovery step 2, duplicated credits are not an EPG film_credits unit.
{
 const file=database('open'),film=scripted(),person=scripted();
 const credits=[{filmId:ID(2),credits:[...Array.from({length:3},(_,i)=>({personId:'person:tmdb:'+i,role:'actor'})),{personId:'person:tmdb:0',role:'actor'}]},{filmId:ID(3),credits:[{personId:'person:tmdb:1',role:'director'}]}];
 const input=films(4);input[1]={id:ID(1),facts:'not an object'};
 const out=await runEpgProducerPass(envOf(file),params({film,films:input,credits,appliers:{film:film.apply,person:person.apply}}));
 assert.equal(out.state,'complete');
 const list=results(file);
 assert.deepEqual(list.map(row=>[row.kind,row.unit_id,row.state,row.code]),[['film_facts',ID(1),'refused_permanent','film_person_invalid']]);
 assert.equal(film.log.includes(ID(1)),false,'a refused unit is never applied');
 assert.equal(list.some(row=>row.kind==='film_credits'),false,'EPG film_credits is not emitted');
 assert.deepEqual(person.log,[],'no EPG credit unit is applied');
 assert.equal(out.counts.failed,1);
 assert.equal(await S.liveMembershipCount(envOf(file)),1,'only the film_facts result affects membership');
}
// 8c. Person units remain on the EPG pass; credits in the source do not emit film_credits.
{
 const file=database('open'),film=scripted(),person=scripted();
 const pid='person:tmdb:1';
 const personRows=[{id:pid,roleId:'director/tmdb:1',contractVersion:1}];
 const credits=[{filmId:ID(0),credits:[{personId:pid,role:'director'}]}];
 const out=await runEpgProducerPass(envOf(file),params({film,films:films(1),personRows,credits,appliers:{film:film.apply,person:person.apply}}));
 assert.equal(out.state,'complete');
 assert.equal(results(file).some(row=>row.kind==='film_credits'),false,'EPG film_credits is not emitted');
 assert.deepEqual(person.log,[pid],'Person units still apply');
}

// 9. A plan change under the same run: replay from the start (pass_no + 1), the full plan revisited.
{
 const file=database('open'),film=scripted();
 assert.equal((await runEpgProducerPass(envOf(file),params({film,maxSlicesPerRun:1}))).state,'partial');
 const changed=films(5);changed[3]={id:ID(3),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 const out=await runEpgProducerPass(envOf(file),params({film,films:changed}));
 assert.equal(out.state,'complete');assert.equal(out.passNo,2);
 assert.deepEqual(film.log,[0,1,0,1,2,3,4].map(ID),'the replay starts at the first unit');
}

{
 // Scenario A: the same unit is refused in pass 1 and again in pass 2. The same source digest keeps the live row (one live row per unit); a changed digest supersedes it first and inserts the new one.
 const file=database('open');
 const refuse=()=>scripted({[ID(1)]:()=>FAIL('film_person_bounded')});
 await runEpgProducerPass(envOf(file),params({film:refuse(),maxSlicesPerRun:1}));
 const changed=films(5);changed[3]={id:ID(3),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 const same=await runEpgProducerPass(envOf(file),params({film:refuse(),films:changed,maxSlicesPerRun:1}));
 assert.deepEqual([same.state,same.passNo],['partial',2]);
 let list=results(file);
 assert.deepEqual(list.map(row=>[row.pass_no,row.state]),[[1,'refused_permanent']],'the same digest keeps its one live row');
 const moved=films(5);moved[1]={id:ID(1),facts:{film:{contractVersion:1,originalTitle:'moved'}}};moved[3]=changed[3];
 const third=await runEpgProducerPass(envOf(file),params({film:refuse(),films:moved}));
 assert.deepEqual([third.state,third.passNo],['complete',3]);
 list=results(file);
 assert.deepEqual(list.map(row=>[row.pass_no,row.state,row.settled_by]),[[1,'superseded','source_changed'],[3,'refused_permanent',null]],'both durable, the terminal row never reopens, one live row');
}

// 10. Duplicate or concurrent delivery: the compare-and-set loser stops and writes nothing partial; a moved marker and an unresolved receipt stop the pass.
{
 const file=database('open');
 const film=scripted({[ID(1)]:()=>{assert.equal(sqlite(file,"UPDATE canonical_producer_run SET revision=revision+1 WHERE origin='epg'").status,0);return OK();}});
 const out=await runEpgProducerPass(envOf(file),params({film}));
 assert.deepEqual([out.state,out.code],['stopped','producer_cas_lost']);
 const row=runRow(file);assert.deepEqual([row.cursor_id,row.n_applied],[null,0]);
 assert.equal((await runEpgProducerPass(envOf(file),params({film:scripted()}))).state,'complete','the next step takes over');
}
{
 const file=database('open');
 const film=scripted({[ID(2)]:()=>{assert.equal(sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").status,0);return OK();}});
 const out=await runEpgProducerPass(envOf(file),params({film}));
 assert.equal(out.state,'stopped');assert.equal(out.recorded,false);
 assert.equal(runRow(file).cursor_id,ID(1),'the first slice committed before the marker moved; the second was refused whole');
 assert.equal(runRow(file).applied_generation,null);
 const skipped=database('open'),moved=scripted({[ID(1)]:()=>SKIPPED});
 const s=await runEpgProducerPass(envOf(skipped),params({film:moved}));
 assert.deepEqual([s.state,s.code],['stopped','film_person_not_open']);
}
{
 for(const kind of ['unknown','pending','failed']){
  const file=database('open');
  const film=scripted({[ID(2)]:()=>({skipped:false,cursor:1,done:true,counts:{...ZERO,[kind]:1},failures:[],stoppedBy:null})});
  const out=await runEpgProducerPass(envOf(file),params({film}));
  assert.deepEqual([out.state,out.code],['stopped','receipt_state_conflict'],kind);
  assert.equal(runRow(file).cursor_id,ID(1),'the cursor does not pass an unresolved receipt');
 }
 const held=database('open');
 const out=await runEpgProducerPass(envOf(held),params({film:scripted({[ID(2)]:()=>HELD('film_person_held')})}));
 assert.deepEqual([out.state,out.code],['stopped','film_person_held']);
}

// 11. The slice statement cap: fifty refused units do not fit one batch and are split; the deadline ends the pass with the durable prefix.
{
 const file=database('open');
 const sizes=[];
 const env=envOf(file,{onBatch:async statements=>{sizes.push(statements.length);}});
 const behaviour=Object.fromEntries(Array.from({length:50},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')]));
 const out=await runEpgProducerPass(env,params({film:scripted(behaviour),films:films(50),sliceSize:50}));
 assert.equal(out.state,'complete');assert.equal(count(file,'canonical_producer_unit_result'),50);
 assert.ok(sizes.every(size=>size<=S.SLICE_STATEMENT_CAP),'every batch fits the cap: '+sizes);
 assert.ok(sizes.length>=3,'the slice was split');
 const timed=database('open');
 let ms=0;
 const clock=()=>{ms+=1000;return ms;};
 const cut=await runEpgProducerPass(envOf(timed),params({clock,sliceDeadlineMs:3500}));
 assert.deepEqual([cut.state,cut.reason],['partial','deadline']);
 assert.equal(runRow(timed).cursor_id,ID(2),'the units visited before the deadline are committed (the clock is read once for t0 and once at each unit gate; the setup phase gates read it only when a phase or unit deadline is configured, so with none they consume no tick: three units fit 3500 ms)');
}

// 12. Exception isolation: nothing thrown reaches the caller, whatever fails and wherever.
{
 const file=database('open');
 const boom=()=>{throw new Error('secret detail that must not leak');};
 for(const over of [{films:'nope'},{films:[{id:'x',facts:{}}]},{persons:[{id:'bad'}]},{prerequisites:boom,film:scripted({[ID(1)]:()=>FAIL('no_identity_row')})},{now:boom},{clock:boom},{appliers:{film:boom}},{appliers:{film:async()=>{throw undefined;}}},{appliers:{film:async()=>null}},{appliers:{film:async()=>({skipped:false,counts:null,failures:'x',stoppedBy:null})}}]){
  let result;
  await assert.doesNotReject(async()=>{result=await runEpgProducerPass(envOf(database('open')),params(over));});
  assert.ok(['error','stopped','struck','complete','partial'].includes(result.state),JSON.stringify(Object.keys(over))+' -> '+result.state);
  assert.ok(!JSON.stringify(result).includes('secret detail'),'no message leaks');
 }
 await assert.doesNotReject(()=>retryEpgProducerResults({DB:null},{...params(),limit:5}));
 for(const over of [{now:boom},{clock:boom}]){
  const out=await retryEpgProducerResults(envOf(database('open')),{...params(),limit:5,reconcile:false,...over});
  assert.equal(out.state,'error',JSON.stringify(Object.keys(over)));assert.ok(!JSON.stringify(out).includes('secret detail'));
 }
 await assert.doesNotReject(()=>runDictionaryProducerPass({},{...params(),version:'v1',entries:[],at:T,resolveFilm:async()=>({}),readOwnerReview:async()=>({})}));
 const missing=database('open');
 assert.equal(sqlite(missing,'PRAGMA foreign_keys=OFF;DROP TABLE canonical_producer_unit_result;DROP TABLE canonical_producer_run;').status,0);
 const out=await runEpgProducerPass(envOf(missing),params());
 assert.deepEqual([out.state,out.code],['error','producer_store_missing'],'a missing table is named before any unit');
 assert.equal(file.length>0,true);
}

// 13. The retry pass: one owner per result, revalidated against the current plan, settled only after write proof.
const poisoned=async(over={})=>{
 const file=database('open'),film=scripted({[ID(1)]:()=>FAIL('identity_collision')});
 for(let i=0;i<3;i++)await runEpgProducerPass(envOf(file),params({film,...over}));
 assert.equal(results(file).length,1);
 return file;
};
const retry=(file,over={})=>retryEpgProducerResults(envOf(file),{...params(over),at:T,limit:10,reconcile:false,now:mkNow(LATER),...over});
{
 // not due: nothing is applied
 const file=await poisoned(),film=scripted();
 const early=await retryEpgProducerResults(envOf(file),{...params({film}),limit:10,reconcile:false,now:mkNow(T)});
 assert.deepEqual([early.state,early.counts.taken],['done',0]);assert.equal(film.log.length,0);
 // due and now applies: settled `applied` after the unit's own proof
 const ok=await retry(file,{film});
 assert.deepEqual([ok.state,ok.counts.taken,ok.counts.settled],['done',1,1]);
 const [row]=results(file);assert.deepEqual([row.state,row.settled_by,row.next_attempt_at],['settled','applied',null]);
 assert.deepEqual(film.log,[ID(1)]);
 assert.equal((await retry(file,{film})).counts.taken,0,'a terminal row is never taken again');
}
{
 // a noop is also proof; an outcome that is not proven settles nothing
 const file=await poisoned();
 assert.equal((await retry(file,{film:scripted({[ID(1)]:()=>OK('noop')})})).counts.settled,1);
 const other=await poisoned();
 const out=await retry(other,{film:scripted({[ID(1)]:()=>OK('absent')})});
 assert.deepEqual([out.counts.settled,out.counts.not_proven,results(other)[0].state],[0,1,'open']);
}
{
 // still failing: attempts + 1 and the next step of the policy, same row
 const file=await poisoned();
 const before=results(file)[0];
 const out=await retry(file,{film:scripted({[ID(1)]:()=>FAIL('identity_collision')})});
 assert.equal(out.counts.updated,1);
 const after=results(file)[0];assert.deepEqual([after.attempts,after.state,after.code],[before.attempts+1,'open','identity_collision']);assert.ok(after.next_attempt_at>before.next_attempt_at);
 // a failure that is now a named refusal reclassifies the same row in one move
 const refused=await retry(file,{now:mkNow('2026-11-14T10:00:00.000Z'),film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')})});
 assert.equal(refused.counts.updated,1);assert.equal(results(file)[0].state,'refused_permanent');
 assert.equal((await retry(file,{now:mkNow('2026-11-15T10:00:00.000Z'),film:scripted()})).counts.taken,0,'a permanent refusal is never retried');
}
{
 // the source of the unit changed, the unit left the plan, the attempts are used up: terminal rows with their reasons
 const changedFile=await poisoned();
 const changed=films(5);changed[1]={id:ID(1),facts:{film:{contractVersion:1,originalTitle:'moved'}}};
 assert.equal((await retry(changedFile,{films:changed,film:scripted()})).counts.superseded,1);
 assert.equal(results(changedFile)[0].settled_by,'source_changed');
 const goneFile=await poisoned();
 assert.equal((await retry(goneFile,{films:films(5).filter((_,i)=>i!==1),film:scripted()})).counts.superseded,1);
 assert.equal(results(goneFile)[0].settled_by,'left_plan');
 const exhausted=await poisoned();
 for(let attempts=4;attempts<=RETRY_POLICY.maxAttempts;attempts++)assert.equal(sqlite(exhausted,'UPDATE canonical_producer_unit_result SET attempts='+attempts).status,0,'the trigger allows one attempt per update');
 const film=scripted();
 assert.equal((await retry(exhausted,{film})).counts.abandoned,1);
 assert.deepEqual([results(exhausted)[0].state,results(exhausted)[0].settled_by,film.log.length],['abandoned','retry_exhausted',0]);
}
{
 // a recoverable refusal: an unchanged prerequisite costs one read and no attempt; a changed one is planned and applied through the same writers, with no source change
 const file=database('open');
 const first=scripted({[ID(3)]:()=>FAIL('no_identity_row')});
 await runEpgProducerPass(envOf(file),params({film:first}));
 const stored=results(file)[0];assert.equal(stored.state,'refused_recoverable');
 const film=scripted({[ID(3)]:()=>FAIL('no_identity_row')});
 const unchanged=await retry(file,{film});
 assert.deepEqual([unchanged.counts.deferred,film.log.length,results(file)[0].attempts],[1,0,1],'unchanged stamp: no apply, no attempt');
 assert.ok(results(file)[0].next_attempt_at>stored.next_attempt_at,'the schedule moved by the last step of the policy');
 STAMP_SNAPSHOT.no_identity_row={film:{id:ID(1),revision:1},identity:{id:'identity:1',revision:1}};
 try{
  const still=await retry(file,{now:mkNow('2026-11-14T10:00:00.000Z'),film});
  assert.deepEqual([still.counts.updated,film.log.length],[1,1],'changed stamp: the unit is applied, refused again, and takes the new stamp');
  assert.notEqual(results(file)[0].prereq_stamp,stored.prereq_stamp);assert.equal(results(file)[0].state,'refused_recoverable');
  STAMP_SNAPSHOT.no_identity_row={film:{id:ID(1),revision:1},identity:{id:'identity:1',revision:2}};
  const applied=await retry(file,{now:mkNow('2026-11-16T10:00:00.000Z'),film:scripted()});
  assert.equal(applied.counts.settled,1);
  const [row]=results(file);assert.deepEqual([row.state,row.settled_by],['settled','prerequisite_resolved']);
 }finally{STAMP_SNAPSHOT.no_identity_row={film:{id:ID(1),revision:1},identity:null};}
}
{
 // a systemic failure in the retry stops it and settles nothing; the receipt reconcile runs by default and is isolated
 const file=await poisoned();
 const out=await retry(file,{film:scripted({[ID(1)]:()=>HELD('film_person_held')})});
 assert.deepEqual([out.state,out.code,results(file)[0].state],['stopped','film_person_held','open']);
 const quiet=await retry(file,{reconcile:true,film:scripted({[ID(1)]:()=>FAIL('identity_collision')})});
 assert.ok(['done','failed'].includes(quiet.reconcile.state));
 const early=await retryEpgProducerResults(envOf(file),{...params(),limit:10,reconcile:false,now:mkNow(LATER),clock:(()=>{let t=0;return ()=>(t+=60000);})(),sliceDeadlineMs:1000});
 assert.equal(early.counts.taken,0,'the deadline ends the pass before a row is taken');
}

// 14. The dictionary pass: the resolver and the owner-review check run BEFORE the planner and the version mint.
{
 const entries=[1,2,3,4].map(i=>({id:'d'+i,original:'Orig '+i,title:'Title '+i,status:'verified'}));
 const resolve=async entry=>entry.id==='d1'?{filmId:ID(1)}:entry.id==='d2'?{refusal:'dictionary_source_ambiguous',source:{ids:[ID(2),ID(9)]}}:entry.id==='d3'?{refusal:'dictionary_identity_ambiguous',filmId:ID(3),source:entry}:{filmId:ID(4)};
 const owner={[ID(1)]:{read:'ok',entry:'absent'},[ID(4)]:{read:'ok',entry:'present',materialised:'yes'}};
 const dictionary=scripted();
 const base=over=>({...params(),version:'v1',entries,at:T,resolveFilm:resolve,readOwnerReview:async id=>owner[id]||{read:'ok',entry:'absent'},appliers:{dictionary:dictionary.apply},...over});
 STAMP_SNAPSHOT.dictionary_identity_ambiguous={film:{id:ID(3),revision:1},claims:[],identities:[]};
 try{
  const file=database('open');
  const out=await runDictionaryProducerPass(envOf(file),base());
  assert.equal(out.state,'complete');
  assert.deepEqual(dictionary.log,[ID(1),ID(4)],'only resolved, owner-safe entries reach the writer');
  const list=results(file);
  assert.deepEqual(list.map(row=>[row.origin,row.unit_id,row.state,row.code]),[['dictionary','d2','refused_permanent','dictionary_source_ambiguous'],[ 'dictionary',ID(3),'refused_recoverable','dictionary_identity_ambiguous']].sort((a,b)=>a[1]<b[1]?-1:1));
  assert.equal(rows(file,"SELECT run_key FROM canonical_producer_run WHERE origin='dictionary'").length,1);
  const again=await runDictionaryProducerPass(envOf(file),base());
  assert.equal(again.state,'complete');assert.equal(dictionary.log.length,2,'a resume revisits nothing: the cursor is past every unit');
  // an owner entry that is present but not materialised (or unreadable) is a recoverable refusal and the writer never sees that Film
  const inconsistent=database('open'),seen=scripted();
  STAMP_SNAPSHOT.owner_review_inconsistent={film:{id:ID(1),revision:1},entry:{id:'owner:1',revision:1},materialised:[]};
  const result=await runDictionaryProducerPass(envOf(inconsistent),base({appliers:{dictionary:seen.apply},resolveFilm:async entry=>({filmId:entry.id==='d1'?ID(1):ID(4)}),entries:entries.filter(entry=>['d1','d4'].includes(entry.id)),readOwnerReview:async id=>id===ID(1)?{read:'ok',entry:'present',materialised:'no'}:{read:'ok',entry:'unreadable'}}));
  assert.equal(result.state,'complete');assert.equal(seen.log.length,0,'an owner-reviewed Film is never handed to the writer when it cannot be verified');
  assert.deepEqual(results(inconsistent).map(row=>[row.state,row.code]),[['refused_recoverable','owner_review_inconsistent'],['refused_recoverable','owner_review_inconsistent']]);
  // the check cannot run: the pass stops BEFORE anything is minted
  const failing=database('open'),untouched=scripted(),before=dump(failing);
  for(const reader of [async()=>{throw new Error('x');},async()=>({read:'failed'}),async()=>({read:'ok',entry:'surprise'})]){
   const stopped=await runDictionaryProducerPass(envOf(failing),base({appliers:{dictionary:untouched.apply},readOwnerReview:reader}));
   assert.deepEqual([stopped.state,stopped.code,stopped.minted],['stopped','owner_review_check_failed',false]);
  }
  assert.equal(untouched.log.length,0);assert.equal(dump(failing),before,'no run, no result');
  // a reused version whose stored plan is not this plan is never resumed (it needs a new version)
  const tampered=database('open');
  assert.equal((await runDictionaryProducerPass(envOf(tampered),base({appliers:{dictionary:scripted().apply}}))).state,'complete');
  assert.equal(sqlite(tampered,"DROP TRIGGER canonical_producer_run_replay;UPDATE canonical_producer_run SET fingerprint='"+hex('e')+"',revision=revision+1 WHERE origin='dictionary'").status,0);
  const mismatch=await runDictionaryProducerPass(envOf(tampered),base({appliers:{dictionary:scripted().apply}}));
  assert.deepEqual([mismatch.state,mismatch.code],['stopped','producer_cas_lost']);
  // an unresolvable resolver answer fails the build, named
  const bad=await runDictionaryProducerPass(envOf(database('open')),base({resolveFilm:async()=>({filmId:'not-a-film'})}));
  assert.deepEqual([bad.state,bad.code],['error','film_person_invalid']);
  // kept outcomes and a redirected Film
  const kept=database('open');
  const mixed=scripted({[ID(1)]:()=>({skipped:false,cursor:1,done:true,counts:{...ZERO,kept:1},failures:[],stoppedBy:null}),[ID(4)]:()=>({skipped:false,cursor:1,done:true,counts:{...ZERO,redirected:1},failures:[],stoppedBy:null})});
  STAMP_SNAPSHOT.film_person_redirect={film:{id:ID(4),revision:1},redirect:null};
  const k=await runDictionaryProducerPass(envOf(kept),base({appliers:{dictionary:mixed.apply},entries:entries.filter(entry=>['d1','d4'].includes(entry.id)),resolveFilm:async entry=>({filmId:entry.id==='d1'?ID(1):ID(4)})}));
  assert.deepEqual([k.state,k.counts],['complete',{applied:0,noop:0,kept:1,failed:1}]);
  assert.deepEqual(results(kept).map(row=>[row.state,row.code]),[['refused_recoverable','film_person_redirect']]);
 }finally{delete STAMP_SNAPSHOT.dictionary_identity_ambiguous;delete STAMP_SNAPSHOT.owner_review_inconsistent;delete STAMP_SNAPSHOT.film_person_redirect;}
}

// 15. Freshness at the consumer boundary: only a completed pass at the published generation is current; a membership reader fails closed, a display reader returns the state.
{
 const file=database('open'),env=envOf(file);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:GEN})).freshness,'lagging','no run');
 assert.equal((await readCanonicalFreshness(env,{})).freshness,'unknown','no published generation');
 await runEpgProducerPass(env,params({film:scripted(),maxSlicesPerRun:1}));
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:GEN})).freshness,'lagging','passing');
 await runEpgProducerPass(env,params({film:scripted()}));
 const state=await readCanonicalFreshness(env,{publishedGeneration:GEN});
 assert.deepEqual([state.freshness,state.appliedGeneration,state.passState],['current',GEN,'passed']);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'lagging','a newer publication');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-284'})).freshness,'lagging','a backwards publication is never current');
 const failed=database('open');
 await runEpgProducerPass(envOf(failed),params({film:scripted({[ID(2)]:()=>FAIL('film_person_unavailable')})}));
 assert.equal((await readCanonicalFreshness(envOf(failed),{publishedGeneration:GEN})).freshness,'lagging','a failed pass is never current');
 const partial=database('open');
 for(let i=0;i<3;i++)await runEpgProducerPass(envOf(partial),params({film:scripted({[ID(1)]:()=>FAIL('identity_collision')})}));
 assert.equal((await readCanonicalFreshness(envOf(partial),{publishedGeneration:GEN})).freshness,'partial');
 const missing=database('open');
 assert.equal(sqlite(missing,'PRAGMA foreign_keys=OFF;DROP TABLE canonical_producer_unit_result;DROP TABLE canonical_producer_run;').status,0);
 const unknown=await readCanonicalFreshness(envOf(missing),{publishedGeneration:GEN});
 assert.deepEqual([unknown.freshness,unknown.code],['unknown','producer_store_missing']);
 for(const freshness of ['lagging','partial','unknown'])assert.deepEqual(readerDecision({freshness},'membership'),{ok:false,code:'canonical_not_current',freshness});
 assert.deepEqual(readerDecision(state,'membership'),{ok:true,freshness:'current'});
 assert.deepEqual(readerDecision({freshness:'lagging',publishedGeneration:GEN,appliedGeneration:null},'display'),{ok:true,freshness:'lagging',publishedGeneration:GEN,appliedGeneration:null});
 assert.equal(readerDecision(undefined,'membership').ok,false);
 assert.throws(()=>readerDecision(state,'other'),error=>error.code==='film_person_invalid');
}

// 16. The store additions of S4-4: the in-place result update, the latest epg run and the live membership count.
{
 const file=await poisoned(),env=envOf(file);
 const [row]=results(file);
 const patch={state:'open',code:'identity_collision',attempts:row.attempts+1,prereq_stamp:null,next_attempt_at:LATER,updated_at:LATER};
 assert.deepEqual(await S.updateResult(env,{row,patch,at:LATER}),{state:'committed'});
 assert.equal(results(file)[0].attempts,row.attempts+1);
 await assert.rejects(()=>S.updateResult(env,{row,patch,at:LATER}),error=>error.code==='producer_cas_lost');
 await assert.rejects(()=>S.updateResult(env,{row:{...row,attempts:row.attempts+1},patch:{state:'settled',updated_at:LATER},at:LATER}),error=>error.code==='film_person_invalid');
 await assert.rejects(()=>S.updateResult(env,{row:{...row,attempts:row.attempts+1},patch:{attempts:1,updated_at:LATER},at:LATER}),error=>error.code==='film_person_invalid');
 await assert.rejects(()=>S.updateResult(env,{row:{...row,attempts:row.attempts+1},patch:{unit_id:'x'},at:LATER}),error=>error.code==='film_person_invalid');
 assert.equal(await S.liveMembershipCount(env),1);
 // a run that is not stopped is never resumed
 await assert.rejects(()=>S.commitResume(env,{run:runRow(file),at:LATER}),error=>error.code==='film_person_invalid');
 await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',film:scripted(),now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.equal((await S.epgRunForGeneration(env,{sourceGeneration:'gen-286'})).run_key,'epg:R2');
 assert.equal(await S.epgRunForGeneration(env,{sourceGeneration:'gen-999'}),null);
 await assert.rejects(()=>S.epgRunForGeneration(env,{}),error=>error.code==='film_person_invalid');
 const prepared=database('prepared'),probe=envOf(prepared);
 await assert.rejects(()=>S.updateResult(probe,{row,patch,at:LATER}),error=>error.code==='film_person_unavailable');
 assert.equal(await S.epgRunForGeneration(envOf(database('open')),{sourceGeneration:GEN}),null);
}

// 16b. The reply of a layer is evidence: a malformed, empty, contradictory or unknown reply is a fail-closed stop that cannot advance the cursor, the claim or freshness; the explicit kept outcomes stay legitimate.
{
 const reply=counts=>({skipped:false,cursor:1,done:true,counts,failures:[],stoppedBy:null});
 const malformed=[{},{skipped:false},{...reply({}),counts:null},reply({}),reply({...ZERO}),{...reply({applied:1}),failures:'x'},{...reply({applied:1}),failures:[{code:'identity_collision'}]},reply({applied:2}),reply({applied:1,noop:1}),reply({surprise:1}),reply({applied:-1}),reply({applied:1,noop:-1}),reply({applied:1,noop:'x'}),reply({applied:1.5}),reply({applied:'1'}),
  {...reply({applied:1}),cursor:0},{...reply({applied:1}),done:false},{...reply({applied:1}),cursor:2},{...reply({applied:1}),skipped:undefined},{...reply({applied:1}),skipped:'no'},{...reply({failed:1}),failures:[{code:''}]},{...reply({failed:1}),failures:[{code:'identity_collision'},{code:'identity_collision'}]},
  {...reply({applied:1}),stoppedBy:''},{...reply({applied:1}),stoppedBy:7},null,'applied',7,[]];
 for(const bad of malformed){
  const file=database('open');
  const out=await runEpgProducerPass(envOf(file),params({film:scripted({[ID(0)]:()=>bad})}));
  assert.deepEqual([out.state,out.code],['stopped','canonical_producer_invalid'],JSON.stringify(bad));
  const row=runRow(file);
  assert.deepEqual([row.cursor_id,row.n_applied,row.n_noop,row.n_kept,row.applied_generation,row.pass_state],[null,0,0,0,null,'stopped'],'nothing advanced or claimed: '+JSON.stringify(bad));
  assert.equal((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN})).freshness,'lagging',JSON.stringify(bad));
 }
 // a malformed reply late in the plan holds the cursor at the unit before it and never completes the pass
 const late=database('open');
 const stuck=await runEpgProducerPass(envOf(late),params({film:scripted({[ID(3)]:()=>reply({})})}));
 assert.deepEqual([stuck.state,stuck.code,runRow(late).cursor_id,runRow(late).applied_generation],['stopped','canonical_producer_invalid',ID(2),null]);
 // the explicit kept outcomes and the unit-level refusals are still legitimate
 for(const kind of ['absent','kept','identity_mismatch']){
  const file=database('open');
  const out=await runEpgProducerPass(envOf(file),params({film:scripted({[ID(1)]:()=>reply({...ZERO,[kind]:1})})}));
  assert.deepEqual([out.state,out.counts.kept,runRow(file).applied_generation],['complete',1,GEN],kind);
 }
}

// 16c. The retry selection is made per origin BEFORE the limit: older dictionary rows beyond the budget never starve an EPG result.
{
 const file=await poisoned(),env=envOf(file);
 const minted=await S.mintDictionaryRun(env,{snapshotDigest:hex('a'),fingerprint:hex('b'),unitCount:0,at:T});
 assert.equal(minted.state,'minted');
 const insert=Array.from({length:12},(_,i)=>"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('dictionary','d1',1,'film_facts','film:dict:"+i+"','"+hex('b')+"','"+hex('c')+"','open','unit',NULL,'identity_collision',3,NULL,'2026-11-13T09:00:0"+(i%10)+".000Z',NULL,'"+T+"','"+T+"',NULL);").join('');
 assert.equal(sqlite(file,insert).status,0);
 assert.equal((await S.dueResults(env,{now:LATER,limit:10})).filter(row=>row.origin==='epg').length,0,'the unfiltered selection is filled by the older dictionary rows (the starvation)');
 assert.deepEqual((await S.dueResults(env,{now:LATER,limit:10,origin:'epg'})).map(row=>row.origin),['epg']);
 assert.equal((await S.dueResults(env,{now:LATER,limit:10,origin:'dictionary'})).length,10);
 await assert.rejects(()=>S.dueResults(env,{now:LATER,origin:'other'}),error=>error.code==='film_person_invalid');
 const film=scripted();
 const out=await retryEpgProducerResults(env,{...params({film}),limit:10,reconcile:false,now:mkNow(LATER)});
 assert.deepEqual([out.counts.taken,out.counts.settled,out.counts.other_origin],[1,1,0],'the EPG result progresses within the budget');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE origin='dictionary' AND state='open'")[0].n,12,'the dictionary rows are untouched');
}

// 16d. Earlier generations: a live result of an older run for a unit the newer plan covers is superseded `newer_run` when the newer pass completes (history stays), so a corrected generation becomes current; the newer run's own live failure still blocks; an uncovered earlier result is never discarded.
{
 const G1=params({runId:'R1',sourceGeneration:'gen-285',film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')})});
 const file=database('open'),env=envOf(file);
 const first=await runEpgProducerPass(env,G1);
 assert.equal(first.state,'complete');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-285'})).freshness,'partial','generation 1 has its own live refusal');
 const corrected=await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',film:scripted(),now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([corrected.state,corrected.openAtCompletion,corrected.supersededEarlier],['complete',0,1]);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'current','a corrected later generation becomes current');
 const list=results(file);
 assert.deepEqual(list.map(row=>[row.run_key,row.state,row.settled_by,row.code]),[['epg:R1','superseded','newer_run','film_person_bounded']],'the historical evidence stays');
 assert.equal(runRow(file)!==null,true);
}
{
 // generation 2 still fails the unit: its own live result keeps it partial, the older one is superseded and both rows are durable
 const file=database('open'),env=envOf(file);
 await runEpgProducerPass(env,params({runId:'R1',sourceGeneration:'gen-285',film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')})}));
 const again=await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')}),now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([again.state,again.openAtCompletion,again.supersededEarlier],['complete',1,1]);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'partial');
 assert.deepEqual(results(file).map(row=>[row.run_key,row.state]),[['epg:R1','superseded'],['epg:R2','refused_permanent']]);
}
{
 // an earlier result of a unit the newer plan does not cover stays live and blocks; an earlier run is never superseded by a pass that did not complete
 const file=database('open'),env=envOf(file);
 await runEpgProducerPass(env,params({runId:'R1',sourceGeneration:'gen-285',film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')})}));
 const narrower=films(5).filter((_,i)=>i!==1);
 const out=await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',films:narrower,film:scripted(),now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([out.state,out.openAtCompletion,out.supersededEarlier],['complete',1,0]);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'partial');
 assert.equal(results(file)[0].state,'refused_permanent');
 const partialFile=database('open'),penv=envOf(partialFile);
 await runEpgProducerPass(penv,params({runId:'R1',sourceGeneration:'gen-285',film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')})}));
 const half=await runEpgProducerPass(penv,params({runId:'R2',sourceGeneration:'gen-286',film:scripted(),maxSlicesPerRun:1,now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.equal(half.state,'partial');assert.equal(results(partialFile)[0].state,'refused_permanent','nothing is superseded before the newer pass completes');
 // the earlier-results page is keyset ordered and bounded; a receipt-owned row and the run itself are never offered
 assert.equal(sqlite(partialFile,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('epg','epg:R1',1,'film_facts','"+ID(2)+"','"+hex('b')+"','"+hex('c')+"','open','receipt','req-1','receipt_conflict',1,NULL,NULL,NULL,'"+T+"','"+T+"',NULL);").status,0);
 assert.equal((await S.earlierLiveResults(penv,{runKey:'epg:R2'})).length,1,'a receipt-owned result is not offered: the receipt owns its settlement');
 const page=await S.earlierLiveResults(penv,{runKey:'epg:R2',limit:1});
 assert.equal(page.length,1);assert.deepEqual(await S.earlierLiveResults(penv,{runKey:'epg:R2',after:{run_key:page[0].run_key,pass_no:page[0].pass_no,kind:page[0].kind,unit_id:page[0].unit_id}}),[]);
 assert.equal((await S.earlierLiveResults(penv,{runKey:'epg:R1'})).length,0,'the run itself is excluded');
 await assert.rejects(()=>S.earlierLiveResults(penv,{runKey:'epg:R2',limit:101}),error=>error.code==='film_person_invalid');
}
{
 // more covered rows than one page: every page is swept; more than the bound does not claim
 const file=database('open'),env=envOf(file);
 const fail=scripted(Object.fromEntries(Array.from({length:60},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')])));
 await runEpgProducerPass(env,params({runId:'R1',sourceGeneration:'gen-285',films:films(60),sliceSize:50,film:fail}));
 assert.equal(count(file,'canonical_producer_unit_result'),60);
 const out=await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',films:films(60),sliceSize:50,film:scripted(),now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([out.state,out.supersededEarlier,out.openAtCompletion],['complete',60,0],'two pages are swept');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'current');
 // a sweep that cannot finish within its bound does not claim, and finishes on the next step
 const bounded=database('open'),benv=envOf(bounded);
 await runEpgProducerPass(benv,params({runId:'R1',sourceGeneration:'gen-285',films:films(60),sliceSize:50,film:fail}));
 const stalled=await runEpgProducerPass(benv,params({runId:'R2',sourceGeneration:'gen-286',films:films(60),sliceSize:50,film:scripted(),supersedeMaxPages:1,now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([stalled.state,stalled.reason,rows(bounded,"SELECT applied_generation FROM canonical_producer_run WHERE run_key='epg:R2'")[0].applied_generation],['partial','supersession_pending',null]);
 assert.equal((await readCanonicalFreshness(benv,{publishedGeneration:'gen-286'})).freshness,'lagging');
 const done=await runEpgProducerPass(benv,params({runId:'R2',sourceGeneration:'gen-286',films:films(60),sliceSize:50,film:scripted(),now:mkNow('2026-11-14T11:00:00.000Z')}));
 assert.deepEqual([done.state,done.openAtCompletion],['complete',0]);
}

// 16e. Provenance: only a run PROVEN earlier is superseded. A delayed older pass that completes after a newer run recorded a refusal leaves that refusal live; an order that cannot be proven fails the sweep closed.
{
 const refuse=()=>scripted({[ID(1)]:()=>FAIL('film_person_bounded')});
 const file=database('open'),env=envOf(file);
 // generation 286 runs first and records a live refusal; the delayed generation 285 pass then completes
 await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',film:refuse()}));
 const delayed=await runEpgProducerPass(env,params({runId:'R1',sourceGeneration:'gen-285',film:scripted(),now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([delayed.state,delayed.supersededEarlier],['complete',0],'a later run is never superseded by an earlier one');
 assert.deepEqual(results(file).map(row=>[row.run_key,row.state,row.settled_by]),[['epg:R2','refused_permanent',null]],'the newer result stays LIVE');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'partial','generation 286 answers with its own run (a live refusal), whatever delayed run was created after it');
 // the positive direction, with the same ordering function, still supersedes
 const forward=database('open'),fenv=envOf(forward);
 await runEpgProducerPass(fenv,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
 assert.equal((await runEpgProducerPass(fenv,params({runId:'R2',sourceGeneration:'gen-286',film:scripted(),now:mkNow('2026-11-14T10:00:00.000Z')}))).supersededEarlier,1);
 // an order that cannot be proven (none, a throw, equal, unordered) never supersedes and never claims
 for(const order of [undefined,()=>{throw new Error('x');},()=>0,()=>null,()=>'earlier']){
  const f=database('open'),e=envOf(f);
  await runEpgProducerPass(e,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
  const out=await runEpgProducerPass(e,params({runId:'R2',sourceGeneration:'gen-286',film:scripted(),generationOrder:order,now:mkNow('2026-11-14T10:00:00.000Z')}));
  assert.deepEqual([out.state,out.reason,out.detail],['partial','supersession_pending','order_unproven'],String(order));
  assert.equal(results(f)[0].state,'refused_permanent');
  assert.equal(rows(f,"SELECT applied_generation FROM canonical_producer_run WHERE run_key='epg:R2'")[0].applied_generation,null);
 }
 // an uncovered row never needs an order
 const free=database('open'),genv=envOf(free);
 await runEpgProducerPass(genv,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
 const narrow=await runEpgProducerPass(genv,params({runId:'R2',sourceGeneration:'gen-286',films:films(5).filter((_,i)=>i!==1),film:scripted(),generationOrder:undefined,now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.equal(narrow.state,'complete');
}

// 16f. The remaining deadline holds through the whole supersession and before the claim: no write and no claim after it, and the next step resumes.
{
 const fail60=scripted(Object.fromEntries(Array.from({length:60},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')])));
 const file=database('open');
 await runEpgProducerPass(envOf(file),params({runId:'R1',sourceGeneration:'gen-285',films:films(60),sliceSize:50,film:fail60}));
 let time=0;
 const slow=envOf(file,{onBatch:async statements=>{if(statements.some(item=>/'newer_run'/.test(item.text)))time=1e9;}});
 const out=await runEpgProducerPass(slow,params({runId:'R2',sourceGeneration:'gen-286',films:films(60),sliceSize:50,film:scripted(),clock:()=>time,now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([out.state,out.reason,out.detail,out.supersededEarlier],['partial','supersession_pending','deadline',1],'one settlement, then nothing');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE settled_by='newer_run'")[0].n,1,'no write after the deadline');
 assert.equal(rows(file,"SELECT applied_generation FROM canonical_producer_run WHERE run_key='epg:R2'")[0].applied_generation,null,'no claim after the deadline');
 const next=await runEpgProducerPass(envOf(file),params({runId:'R2',sourceGeneration:'gen-286',films:films(60),sliceSize:50,film:scripted(),now:mkNow('2026-11-14T11:00:00.000Z')}));
 assert.deepEqual([next.state,next.openAtCompletion,next.supersededEarlier],['complete',0,59],'the next step resumes and finishes');
 // the deadline reached when the last unit is committed: no sweep, no claim
 const late=database('open');
 let clock2=0;
 const env2=envOf(late,{onBatch:async statements=>{if(statements.some(item=>/n_applied=n_applied\+/.test(item.text)))clock2=1e9;}});
 const cut=await runEpgProducerPass(env2,params({film:scripted(),clock:()=>clock2,films:films(3),sliceSize:5}));
 assert.deepEqual([cut.state,cut.reason],['partial','deadline']);
 assert.equal(runRow(late).applied_generation,null);
 assert.equal((await runEpgProducerPass(envOf(late),params({film:scripted(),films:films(3),sliceSize:5}))).state,'complete');
 // ADR 0238 2.1: the deadline passes DURING the caller's completion gate (the final receipt drain): the claim is a NEW operation and is refused, with the typed beforeClaim answer
 const gated=database('open');
 let clock3=0;
 const claimCut=await runEpgProducerPass(envOf(gated),params({film:scripted(),clock:()=>clock3,deadlineAt:5e8,films:films(3),sliceSize:5,beforePassComplete:async()=>{clock3=1e9;}}));
 assert.deepEqual([claimCut.state,claimCut.reason,claimCut.beforeClaim],['partial','deadline',true]);
 assert.equal(runRow(gated).applied_generation,null,'no completion claim after the deadline passed in the gate');
 assert.equal((await runEpgProducerPass(envOf(gated),params({film:scripted(),films:films(3),sliceSize:5}))).state,'complete','the next step resumes and completes');
 // ADR 0238 2.1: the deadline passes while the run is being opened: the slices are never set up (no unit evaluated, no held read), and the next step resumes from the open run
 const opening=database('open');
 let clock4=0,opened4=false;
 const opened=await runEpgProducerPass(envOf(opening,{onBatch:async statements=>{if(!opened4&&statements.some(item=>/canonical_producer_run/.test(item.text)&&/INSERT|UPDATE/.test(item.text))){opened4=true;clock4=1e9;}}}),params({film:scripted(),clock:()=>clock4,deadlineAt:5e8,films:films(3),sliceSize:5}));
 assert.deepEqual([opened.state,opened.reason],['partial','deadline']);
 assert.equal(runRow(opening).n_applied||0,0,'no unit was evaluated after the run open consumed the allowance');
 assert.equal((await runEpgProducerPass(envOf(opening),params({film:scripted(),films:films(3),sliceSize:5}))).state,'complete');
 // ADR 0238 2.1: the deadline passes DURING the resume of a stopped run: no held-results read and no unit after it; the next step completes
 const stoppedFile=database('open'),resFilm=scripted();
 let failOnce=true;
 await runEpgProducerPass(envOf(stoppedFile,{onBatch:async statements=>{if(failOnce&&statements.some(item=>/n_applied=n_applied\+/.test(item.text))){failOnce=false;throw new Error('D1_ERROR: network connection lost');}}}),params({film:resFilm}));
 assert.equal(runRow(stoppedFile).pass_state,'stopped');
 const before=resFilm.log.length;
 let clock5=0,resumed5=false,heldReads=0;
 const resumeCut=await runEpgProducerPass(envOf(stoppedFile,{onBatch:async statements=>{if(!resumed5&&statements.some(item=>/pass_state\s*=\s*'passing'/.test(item.text))){resumed5=true;clock5=1e9;}},onQuery:async text=>{if(resumed5&&/canonical_producer_unit_result/.test(text))heldReads++;}}),params({film:resFilm,clock:()=>clock5,deadlineAt:5e8}));
 assert.ok(resumed5,'the resume write happened');
 assert.deepEqual([resumeCut.state,resumeCut.reason],['partial','deadline']);
 assert.equal(resFilm.log.length,before,'no unit evaluated after the resume consumed the allowance');
 assert.equal(heldReads,0,'no held-results read after the resume');
 assert.equal((await runEpgProducerPass(envOf(stoppedFile),params({film:resFilm}))).state,'complete');
 // ADR 0238 2.1: expiry and a budget refusal at the same sweep boundary: the answer is the deadline, never a budget stop
 const swp=database('open');
 const failSwp=scripted(Object.fromEntries(Array.from({length:3},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')])));
 await runEpgProducerPass(envOf(swp),params({runId:'R1',sourceGeneration:'gen-285',films:films(3),sliceSize:5,film:failSwp}));
 let tS=0,sweepAdmits=0;
 // the first sweep read is admitted and takes the rest of the allowance; every later sweep operation is both out of time and refused by the budget
 const swept=await runEpgProducerPass(envOf(swp,{onQuery:async()=>{if(sweepAdmits===1)tS=1e9;}}),params({runId:'R2',sourceGeneration:'gen-286',films:films(3),sliceSize:5,film:scripted(),clock:()=>tS,deadlineAt:5e8,now:mkNow('2026-11-14T10:00:00.000Z'),admit:op=>{if(op==='sweep_read'||op==='sweep_settle')return ++sweepAdmits===1;return true;}}));
 assert.equal(sweepAdmits,1,'the budget was not even asked after the time boundary');
 assert.deepEqual([swept.state,swept.reason,swept.detail],['partial','supersession_pending','deadline'],'time wins over a coincident budget refusal at the sweep');
 // the bound of the sweep is a reviewed constant: a larger override cannot raise it, a smaller one lowers it
 const pages=database('open'),penv=envOf(pages);
 await runEpgProducerPass(penv,params({runId:'R1',sourceGeneration:'gen-285',films:films(60),sliceSize:50,film:fail60}));
 const capped=await runEpgProducerPass(penv,params({runId:'R2',sourceGeneration:'gen-286',films:films(60),sliceSize:50,film:scripted(),supersedeMaxPages:1e9,now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.equal(capped.state,'complete');
  assert.deepEqual([D.supersedeBound(1e9),D.supersedeBound(3),D.supersedeBound(undefined),D.supersedeBound(0),D.supersedeBound(1.5)],[20,3,20,20,20]);
 assert.deepEqual([D.sameRunBound(1e9),D.sameRunBound(10),D.sameRunBound(undefined),D.sameRunBound(-1)],[200,10,200,200]);
 assert.ok(D.SUPERSEDE_MAX_PAGES===20&&D.SUPERSEDE_PAGE===50&&D.SAME_RUN_LIVE_LIMIT===200,'the reviewed constants');
 // the deadline reached on the LAST settlement of a sweep: no keyset read after it, no claim; and reached on the 50th of two pages: no read of the second page
 const three=database('open');
 const fail3=scripted(Object.fromEntries(Array.from({length:3},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')])));
 await runEpgProducerPass(envOf(three),params({runId:'R1',sourceGeneration:'gen-285',films:films(3),sliceSize:5,film:fail3}));
 let t3=0,settled=0;
 const env3=envOf(three,{onBatch:async statements=>{if(statements.some(item=>/'newer_run'/.test(item.text))&&++settled===3)t3=1e9;}});
 const last=await runEpgProducerPass(env3,params({runId:'R2',sourceGeneration:'gen-286',films:films(3),sliceSize:5,film:scripted(),clock:()=>t3,now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([last.state,last.reason],['partial','deadline'],'the deadline after the last settlement blocks the claim');
 assert.equal(rows(three,"SELECT applied_generation FROM canonical_producer_run WHERE run_key='epg:R2'")[0].applied_generation,null);
 const paged=database('open');
 await runEpgProducerPass(envOf(paged),params({runId:'R1',sourceGeneration:'gen-285',films:films(60),sliceSize:50,film:fail60}));
 let t4=0,n4=0;const reads=[];
 const env4=envOf(paged,{onBatch:async statements=>{if(statements.some(item=>/'newer_run'/.test(item.text))&&++n4===50)t4=1e9;},onQuery:async text=>{if(/\)>\(/.test(text))reads.push(text);}});
 const out4=await runEpgProducerPass(env4,params({runId:'R2',sourceGeneration:'gen-286',films:films(60),sliceSize:50,film:scripted(),clock:()=>t4,now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.deepEqual([out4.detail,out4.supersededEarlier,reads.length],['deadline',50,0],'no read after the deadline');
}

// 16g. The obsolete live result of the SAME run (an earlier pass) is settled in the batch that passes the unit, when the unit succeeds; history stays, a receipt-owned row is never settled, a refusal that persists keeps its row.
{
 // pass 1 records a refusal and stops partway; the fingerprint changes; pass 2 applies the unit (same digest: settled `applied`)
 const file=database('open'),env=envOf(file);
 const p1=await runEpgProducerPass(env,params({film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')}),maxSlicesPerRun:1}));
 assert.equal(p1.state,'partial');assert.equal(results(file)[0].state,'refused_permanent');
 const changed=films(5);changed[3]={id:ID(3),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 const p2=await runEpgProducerPass(env,params({film:scripted(),films:changed}));
 assert.deepEqual([p2.state,p2.passNo,p2.openAtCompletion],['complete',2,0]);
 assert.deepEqual(results(file).map(row=>[row.pass_no,row.state,row.settled_by]),[[1,'settled','applied']],'the old row is terminal history');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:GEN})).freshness,'current');
 // the unit's source changed too: superseded `source_changed`; a recoverable row is `prerequisite_resolved`; a kept outcome is `kept_outcome`
 const kept=database('open'),kenv=envOf(kept);
 await runEpgProducerPass(kenv,params({film:scripted({[ID(1)]:()=>FAIL('film_person_bounded'),[ID(2)]:()=>FAIL('no_identity_row')}),maxSlicesPerRun:1,sliceSize:3}));
 const next=films(5);next[4]={id:ID(4),facts:{film:{contractVersion:1,originalTitle:'changed'}}};next[1]={id:ID(1),facts:{film:{contractVersion:1,originalTitle:'moved'}}};
 const fin=await runEpgProducerPass(kenv,params({film:scripted({[ID(2)]:()=>({skipped:false,cursor:1,done:true,counts:{...ZERO,kept:1},failures:[],stoppedBy:null})}),films:next,sliceSize:3}));
 assert.equal(fin.state,'complete');
 assert.deepEqual(results(kept).map(row=>[row.unit_id,row.state,row.settled_by]),[[ID(1),'superseded','source_changed'],[ID(2),'settled','kept_outcome']]);
 // a named kept code thrown by a layer takes the same path
 const thrown=database('open'),tenv=envOf(thrown);
 await runEpgProducerPass(tenv,params({film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')}),maxSlicesPerRun:1}));
 const t5=films(5);t5[4]={id:ID(4),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 assert.equal((await runEpgProducerPass(tenv,params({film:scripted({[ID(1)]:()=>FAIL('owner_kept')}),films:t5}))).state,'complete');
 assert.deepEqual(results(thrown).map(row=>[row.state,row.settled_by]),[['settled','kept_outcome']]);
 // a recoverable row whose prerequisite is repaired is `prerequisite_resolved`
 const rec=database('open'),renv=envOf(rec);
 await runEpgProducerPass(renv,params({film:scripted({[ID(2)]:()=>FAIL('no_identity_row')}),maxSlicesPerRun:1,sliceSize:3}));
 const next2=films(5);next2[4]={id:ID(4),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 assert.equal((await runEpgProducerPass(renv,params({film:scripted(),films:next2,sliceSize:3}))).state,'complete');
 assert.deepEqual(results(rec).map(row=>[row.state,row.settled_by]),[['settled','prerequisite_resolved']]);
 // a refusal that persists keeps its one live row; a receipt-owned row is preserved
 const keep=database('open'),keenv=envOf(keep);
 await runEpgProducerPass(keenv,params({film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')}),maxSlicesPerRun:1}));
 assert.equal(sqlite(keep,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('epg','epg:R1',1,'film_facts','"+ID(2)+"','"+hex('b')+"','"+hex('c')+"','open','receipt','req-1','receipt_conflict',1,NULL,NULL,NULL,'"+T+"','"+T+"',NULL);").status,0);
 const changed2=films(5);changed2[4]={id:ID(4),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 const again=await runEpgProducerPass(keenv,params({film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')}),films:changed2}));
 assert.deepEqual([again.state,again.openAtCompletion],['complete',2]);
 assert.deepEqual(results(keep).map(row=>[row.unit_id,row.retry_owner,row.state]),[[ID(1),'unit','refused_permanent'],[ID(2),'receipt','open']],'the refusal that persists and the receipt-owned row stay live');
 assert.equal((await readCanonicalFreshness(keenv,{publishedGeneration:GEN})).freshness,'partial');
}
{
 // more live rows than the one read holds: every success is looked up exactly
 const file=database('open'),env=envOf(file);
 const fail=scripted(Object.fromEntries(Array.from({length:60},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')])));
 await runEpgProducerPass(env,params({films:films(60),sliceSize:50,maxSlicesPerRun:1,film:fail}));
 assert.equal(count(file,'canonical_producer_unit_result'),50);
 const changed=films(60);changed[59]={id:ID(59),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 const limits=[];
 const counted=envOf(file,{onQuery:async text=>{const match=/ORDER BY pass_no,kind,unit_id LIMIT (\d+)/.exec(text);if(match)limits.push(Number(match[1]));}});
 const out=await runEpgProducerPass(counted,params({films:changed,sliceSize:50,sameRunLiveLimit:10,film:scripted()}));
 assert.deepEqual([out.state,out.openAtCompletion,limits],['complete',0,[11]],'the one read of the held rows is bounded by the cap plus one');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE state IN ('settled','superseded')")[0].n,50,'every obsolete row is terminal history');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:GEN})).freshness,'current');
 // the one-read bound can only be lowered
 const wide=database('open'),wenv=envOf(wide);
 await runEpgProducerPass(wenv,params({film:scripted({[ID(1)]:()=>FAIL('film_person_bounded')}),maxSlicesPerRun:1}));
 const c3=films(5);c3[4]={id:ID(4),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 assert.equal((await runEpgProducerPass(wenv,params({film:scripted(),films:c3,sameRunLiveLimit:1e9}))).state,'complete');
 assert.equal(results(wide)[0].state,'settled');
 assert.equal((await S.liveRunResults(wenv,{origin:'epg',runKey:'epg:R1'})).length,0);
 await assert.rejects(()=>S.liveRunResults(wenv,{origin:'epg',runKey:'epg:R1',limit:501}),error=>error.code==='film_person_invalid');
}

// 16h. Owner policy option C (PR #601 decision record): the COMPLETE, COMMITTED, SEALED input of a newer generation that no longer holds a unit settles its older live result `superseded` / `left_plan` (history kept); no provenance, no settlement; a later return is a new attempt.
{
 const PROV=generation=>({complete:true,committed:true,sealed:true,publishedGeneration:generation});
 const refuse=()=>scripted({[ID(1)]:()=>FAIL('film_person_bounded')});
 const without=films(5).filter((_,i)=>i!==1);
 const t2='2026-11-14T10:00:00.000Z';
 // (1) the completed full input of generation 286 excludes the failing unit: left_plan, and generation 286 is current
 const file=database('open'),env=envOf(file);
 await runEpgProducerPass(env,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
 const before=results(file)[0];
 const g2=await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',films:without,film:scripted(),inputProvenance:PROV('gen-286'),now:mkNow(t2)}));
 assert.deepEqual([g2.state,g2.leftPlan,g2.supersededEarlier,g2.openAtCompletion],['complete',1,0,0]);
 const [row]=results(file);
 assert.deepEqual([row.state,row.settled_by,row.code,row.unit_id,row.run_key,row.created_at,row.unit_digest,row.pass_no],['superseded','left_plan',before.code,before.unit_id,before.run_key,before.created_at,before.unit_digest,before.pass_no],'history, code and provenance are kept');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'current');
 // (3) the unit returns in generation 287 and gets a NEW attempt: its own result, the obsolete terminal row never comes back
 const g3=await runEpgProducerPass(env,params({runId:'R3',sourceGeneration:'gen-287',film:refuse(),inputProvenance:PROV('gen-287'),now:mkNow('2026-11-15T10:00:00.000Z')}));
 assert.equal(g3.state,'complete');
 assert.deepEqual(results(file).map(r=>[r.run_key,r.state,r.settled_by]),[['epg:R1','superseded','left_plan'],['epg:R3','refused_permanent',null]],'a new row for the new attempt, the old one stays terminal');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-287'})).freshness,'partial');
 const back=database('open'),benv=envOf(back);
 await runEpgProducerPass(benv,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
 await runEpgProducerPass(benv,params({runId:'R2',sourceGeneration:'gen-286',films:without,film:scripted(),inputProvenance:PROV('gen-286'),now:mkNow(t2)}));
 const ok3=await runEpgProducerPass(benv,params({runId:'R3',sourceGeneration:'gen-287',film:scripted(),inputProvenance:PROV('gen-287'),now:mkNow('2026-11-15T10:00:00.000Z')}));
 assert.deepEqual([ok3.state,ok3.openAtCompletion],['complete',0]);
 assert.equal((await readCanonicalFreshness(benv,{publishedGeneration:'gen-287'})).freshness,'current');
 // (2) an incomplete, partial, unsealed, uncommitted, mismatched or absent provenance closes nothing
 const weak=[undefined,null,{},{...PROV('gen-286'),complete:false},{...PROV('gen-286'),sealed:false},{...PROV('gen-286'),committed:false},{...PROV('gen-286'),publishedGeneration:'gen-285'},{...PROV('gen-286'),complete:1},{...PROV('gen-286'),sealed:'yes'},{complete:true,committed:true,sealed:true},'complete'];
 for(const inputProvenance of weak){
  const f=database('open'),e=envOf(f);
  await runEpgProducerPass(e,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
  const out=await runEpgProducerPass(e,params({runId:'R2',sourceGeneration:'gen-286',films:without,film:scripted(),inputProvenance,now:mkNow(t2)}));
  assert.deepEqual([out.state,out.leftPlan,out.openAtCompletion],['complete',0,1],JSON.stringify(inputProvenance));
  assert.equal(results(f)[0].state,'refused_permanent');
  assert.equal((await readCanonicalFreshness(e,{publishedGeneration:'gen-286'})).freshness,'partial');
 }
 // (4) a delayed older pass with full provenance cannot settle a newer run's result, and an unproven order settles no absent unit
 const late=database('open'),lenv=envOf(late);
 await runEpgProducerPass(lenv,params({runId:'R2',sourceGeneration:'gen-286',film:refuse()}));
 const delayed=await runEpgProducerPass(lenv,params({runId:'R1',sourceGeneration:'gen-285',films:without,film:scripted(),inputProvenance:PROV('gen-285'),now:mkNow(t2)}));
 assert.deepEqual([delayed.state,delayed.leftPlan],['complete',0]);
 assert.deepEqual(results(late).map(r=>[r.run_key,r.state]),[['epg:R2','refused_permanent']],'the newer result stays live');
 for(const order of [undefined,()=>{throw new Error('x');},()=>0]){
  const f=database('open'),e=envOf(f);
  await runEpgProducerPass(e,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
  const out=await runEpgProducerPass(e,params({runId:'R2',sourceGeneration:'gen-286',films:without,film:scripted(),inputProvenance:PROV('gen-286'),generationOrder:order,now:mkNow(t2)}));
  assert.deepEqual([out.state,out.leftPlan],['complete',0],String(order));
  assert.equal(results(f)[0].state,'refused_permanent','no settlement without a proven order');
 }
 // an earlier result owned by a receipt is never settled by the cleanup
 const rcpt=database('open'),renv=envOf(rcpt);
 await runEpgProducerPass(renv,params({runId:'R1',sourceGeneration:'gen-285',film:refuse()}));
 assert.equal(sqlite(rcpt,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('epg','epg:R1',1,'film_facts','"+ID(2)+"','"+hex('b')+"','"+hex('c')+"','open','receipt','req-1','receipt_conflict',1,NULL,NULL,NULL,'"+T+"','"+T+"',NULL);").status,0);
 const rr=await runEpgProducerPass(renv,params({runId:'R2',sourceGeneration:'gen-286',films:films(5).filter((_,i)=>i!==2),film:scripted(),inputProvenance:PROV('gen-286'),now:mkNow(t2)}));
 assert.equal(rr.leftPlan,0);assert.equal(results(rcpt).find(r=>r.retry_owner==='receipt').state,'open');
 // the same run: a unit an earlier pass of THIS run recorded and the new plan no longer holds
 const same=database('open'),senv=envOf(same);
 await runEpgProducerPass(senv,params({film:refuse(),maxSlicesPerRun:1}));
 const sp=await runEpgProducerPass(senv,params({film:scripted(),films:without,inputProvenance:PROV(GEN)}));
 assert.deepEqual([sp.state,sp.passNo,sp.leftPlan,sp.openAtCompletion],['complete',2,1,0]);
 assert.deepEqual(results(same).map(r=>[r.state,r.settled_by]),[['superseded','left_plan']]);
 // a receipt-owned row of the same run and a refusal that persists are never settled by the cleanup
 const own=database('open'),oenv=envOf(own);
 await runEpgProducerPass(oenv,params({film:refuse(),maxSlicesPerRun:1}));
 assert.equal(sqlite(own,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('epg','epg:R1',1,'film_facts','"+ID(9)+"','"+hex('b')+"','"+hex('c')+"','open','receipt','req-9','receipt_conflict',1,NULL,NULL,NULL,'"+T+"','"+T+"',NULL);").status,0);
 const keepPlan=films(5);keepPlan[4]={id:ID(4),facts:{film:{contractVersion:1,originalTitle:'changed'}}};
 const kp=await runEpgProducerPass(oenv,params({film:refuse(),films:keepPlan,inputProvenance:PROV(GEN)}));
 assert.deepEqual([kp.state,kp.leftPlan,kp.openAtCompletion],['complete',0,2]);
 assert.deepEqual(results(own).map(r=>[r.unit_id,r.retry_owner,r.state]),[[ID(1),'unit','refused_permanent'],[ID(9),'receipt','open']],'the persisting refusal and the receipt-owned row stay live');
 const sameNo=database('open'),snenv=envOf(sameNo);
 await runEpgProducerPass(snenv,params({film:refuse(),maxSlicesPerRun:1}));
 const sn=await runEpgProducerPass(snenv,params({film:scripted(),films:without}));
 assert.deepEqual([sn.leftPlan,sn.openAtCompletion],[0,1],'no provenance, no settlement');
 // (5) bounded under the deadline and idempotent: 60 absent units, time runs out on the first settlement, the next step finishes the rest, a repeat changes nothing
 const fail60=scripted(Object.fromEntries(Array.from({length:60},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')])));
 const big=database('open');
 await runEpgProducerPass(envOf(big),params({runId:'R1',sourceGeneration:'gen-285',films:films(60),sliceSize:50,film:fail60}));
 let time=0;
 const slow=envOf(big,{onBatch:async statements=>{if(statements.some(item=>/'left_plan'/.test(item.text)))time=1e9;}});
 const cut=await runEpgProducerPass(slow,params({runId:'R2',sourceGeneration:'gen-286',films:films(3),film:scripted(),inputProvenance:PROV('gen-286'),clock:()=>time,now:mkNow(t2)}));
 assert.deepEqual([cut.state,cut.detail,cut.leftPlan],['partial','deadline',1],'one settlement, then nothing');
 assert.equal(rows(big,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE settled_by='left_plan'")[0].n,1);
 assert.equal(rows(big,"SELECT applied_generation FROM canonical_producer_run WHERE run_key='epg:R2'")[0].applied_generation,null,'no claim after the deadline');
 const rest=await runEpgProducerPass(envOf(big),params({runId:'R2',sourceGeneration:'gen-286',films:films(3),film:scripted(),inputProvenance:PROV('gen-286'),now:mkNow('2026-11-14T11:00:00.000Z')}));
 assert.equal(rest.state,'complete');
 const snapshot=dump(big);
 assert.equal((await runEpgProducerPass(envOf(big),params({runId:'R2',sourceGeneration:'gen-286',films:films(3),film:scripted(),inputProvenance:PROV('gen-286'),now:mkNow('2026-11-14T12:00:00.000Z')}))).state,'already_complete');
 assert.equal(dump(big),snapshot,'a repeat writes nothing');
 assert.equal(rows(big,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE state='superseded' AND settled_by='left_plan'")[0].n,57,'the 57 absent units (the three covered ones are newer_run)');
 assert.equal(rows(big,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE settled_by='newer_run'")[0].n,3);
 assert.equal((await readCanonicalFreshness(envOf(big),{publishedGeneration:'gen-286'})).freshness,'current');
 assert.equal(D.inputProvenanceOk(PROV('g'),'g'),true);assert.equal(D.inputProvenanceOk(PROV('g'),undefined),false);
}

// 16i. The same-run cleanup is keyset paged and bounded: a page budget that runs out is a resumable partial, never a completion; receipt-owned and still-covered rows neither starve the scan nor get settled. (The page and the budget are lowered through the test seams.)
{
 const PROV={complete:true,committed:true,sealed:true,publishedGeneration:GEN};
 const file=database('open'),env=envOf(file);
 const fail12=scripted(Object.fromEntries(Array.from({length:12},(_,i)=>[ID(i),()=>FAIL('film_person_bounded')])));
 const first=await runEpgProducerPass(env,params({films:films(14),sliceSize:12,maxSlicesPerRun:1,film:fail12}));
 assert.equal(first.state,'partial');assert.equal(count(file,'canonical_producer_unit_result'),12);
 // two receipt-owned rows of a non-membership kind sort ahead of every film_facts row
 for(const unit of ['person:tmdb:1','person:tmdb:2'])assert.equal(sqlite(file,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('epg','epg:R1',1,'film_credits','"+unit+"','"+hex('b')+"','"+hex('c')+"','open','receipt','req-"+unit+"','receipt_conflict',1,NULL,NULL,NULL,'"+T+"','"+T+"',NULL);").status,0);
 // a smaller sealed plan replays; two film units are covered and applied, ten live rows are left to the cleanup, two pages of two rows per call
 const small=films(2);
 // time that runs out on the first same-run settlement leaves exactly one: no write after the deadline, no claim
 let tj=0;
 const slow=envOf(file,{onBatch:async statements=>{if(statements.some(item=>/'left_plan'/.test(item.text)))tj=1e9;}});
 const cut=await runEpgProducerPass(slow,params({films:small,film:scripted(),inputProvenance:PROV,sameRunPage:2,supersedeMaxPages:50,clock:()=>tj,now:mkNow('2026-11-14T09:00:00.000Z')}));
 assert.deepEqual([cut.state,cut.detail,cut.leftPlan],['partial','deadline',1]);
 // ADR 0238 2.1: time that runs out on the LAST settlement of an own page: the next page is never read
 let tk=0,nk=0,readsAfter=0;
 const paging=envOf(file,{onBatch:async statements=>{if(statements.some(item=>/'left_plan'/.test(item.text))&&++nk===2)tk=1e9;},onQuery:async text=>{if(tk>0&&/canonical_producer_unit_result/.test(text))readsAfter++;}});
 const cut2=await runEpgProducerPass(paging,params({films:small,film:scripted(),inputProvenance:PROV,sameRunPage:2,supersedeMaxPages:50,clock:()=>tk,now:mkNow('2026-11-14T09:30:00.000Z')}));
 assert.deepEqual([cut2.state,cut2.detail,readsAfter],['partial','deadline',0],'no own-page read after the deadline');
 let last=null,calls=0;
 const seen=[];
 do{
  last=await runEpgProducerPass(env,params({films:small,film:scripted(),inputProvenance:PROV,sameRunPage:2,supersedeMaxPages:2,now:mkNow('2026-11-14T1'+calls+':00:00.000Z')}));
  seen.push(last.state+(last.reason?':'+last.reason+':'+last.detail:''));calls++;
 }while(last.state==='partial'&&calls<12);
 assert.equal(last.state,'complete',seen.join(' '));
 assert.ok(calls>=3&&seen.slice(0,-1).every(item=>item==='partial:supersession_pending:max_pages'),'bounded continuations, each a resumable partial: '+seen.join(' '));
 assert.equal(rows(file,"SELECT applied_generation FROM canonical_producer_run WHERE run_key='epg:R1'")[0].applied_generation,GEN);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE state='superseded' AND settled_by='left_plan'")[0].n,10,'every uncovered unit-owned row is left_plan');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM canonical_producer_unit_result WHERE retry_owner='receipt' AND state='open'")[0].n,2,'receipt-owned rows are never settled');
 assert.equal(await S.liveMembershipCount(env),0);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:GEN})).freshness,'current');
 assert.equal((await runEpgProducerPass(env,params({films:small,film:scripted(),inputProvenance:PROV}))).state,'already_complete');
 assert.deepEqual([D.sameRunPageBound(1e9),D.sameRunPageBound(2),D.sameRunPageBound(undefined),D.sameRunPageBound(0)],[100,2,100,100]);
 // the keyset page: a continuation key never repeats a row
 const page1=await S.liveRunResults(env,{origin:'epg',runKey:'epg:R1',limit:1});
 assert.equal(page1.length,1);
 await assert.rejects(()=>S.liveRunResults(env,{origin:'epg',runKey:'epg:R1',after:{pass_no:'x'}}),error=>error.code==='film_person_invalid');
}

// 16j. Freshness is read for the authoritative published generation, never for "the newest run": a delayed older run created later does not hide a current generation.
{
 const file=database('open'),env=envOf(file);
 await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',films:films(2),film:scripted()}));
 await runEpgProducerPass(env,params({runId:'R1',sourceGeneration:'gen-285',films:films(2),film:scripted({[ID(1)]:()=>FAIL('film_person_unavailable')}),now:mkNow('2026-11-15T10:00:00.000Z')}));
 assert.equal(runRow(file)!==null,true);
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'current','the delayed older run created later does not hide generation 286');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-285'})).freshness,'lagging','generation 285 has a stopped pass');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-290'})).freshness,'lagging','no run for the published generation');
 // first the older generation, then the newer one: each answers for its own
 const order=database('open'),oenv=envOf(order);
 await runEpgProducerPass(oenv,params({runId:'R1',sourceGeneration:'gen-285',films:films(2),film:scripted()}));
 await runEpgProducerPass(oenv,params({runId:'R2',sourceGeneration:'gen-286',films:films(2),film:scripted(),now:mkNow('2026-11-15T10:00:00.000Z')}));
 assert.deepEqual([(await readCanonicalFreshness(oenv,{publishedGeneration:'gen-285'})).freshness,(await readCanonicalFreshness(oenv,{publishedGeneration:'gen-286'})).freshness],['current','current']);
 // several runs for one generation: the one that holds the claim answers, whatever its name or creation time
 const many=database('open'),menv=envOf(many);
 await runEpgProducerPass(menv,params({runId:'Ra',sourceGeneration:'gen-286',films:films(2),film:scripted({[ID(1)]:()=>FAIL('film_person_unavailable')})}));
 assert.equal((await readCanonicalFreshness(menv,{publishedGeneration:'gen-286'})).freshness,'lagging');
 await runEpgProducerPass(menv,params({runId:'Rb',sourceGeneration:'gen-286',films:films(2),film:scripted(),now:mkNow('2026-11-15T10:00:00.000Z')}));
 assert.equal((await S.epgRunForGeneration(menv,{sourceGeneration:'gen-286'})).run_key,'epg:Rb','the run with the claim wins');
 await runEpgProducerPass(menv,params({runId:'Rc',sourceGeneration:'gen-286',films:films(2),film:scripted({[ID(1)]:()=>FAIL('film_person_unavailable')}),now:mkNow('2026-11-16T10:00:00.000Z')}));
 assert.equal((await S.epgRunForGeneration(menv,{sourceGeneration:'gen-286'})).run_key,'epg:Rb','a later, stopped run does not displace it');
 assert.equal((await readCanonicalFreshness(menv,{publishedGeneration:'gen-286'})).freshness,'current');
 // without a claim the more advanced state answers: a pass in progress beats a stopped one
 await runEpgProducerPass(menv,params({runId:'Rx',sourceGeneration:'gen-300',films:films(2),film:scripted({[ID(1)]:()=>FAIL('film_person_unavailable')})}));
 await runEpgProducerPass(menv,params({runId:'Ry',sourceGeneration:'gen-300',films:films(2),sliceSize:1,maxSlicesPerRun:1,film:scripted(),now:mkNow('2026-11-17T10:00:00.000Z')}));
 assert.equal((await S.epgRunForGeneration(menv,{sourceGeneration:'gen-300'})).run_key,'epg:Ry');
 assert.deepEqual([(await readCanonicalFreshness(menv,{publishedGeneration:''})).freshness,(await readCanonicalFreshness(menv,{})).freshness],['unknown','unknown']);
}

// 17. Static: dormant. Nothing imports the driver; it is not bundled; it does not import the Worker; no network, timer, cron, R2 or flag; it writes no table itself.
{
 const text=fs.readFileSync(path.join(SRC,'canonical-producer-driver.js'),'utf8');
 const code_=text.replace(/\/\/.*$/gm,'');
 assert.ok(!/\b(fetch|setTimeout|setInterval|BUCKET|R2|crypto\.subtle|Cron|process\.env|env\.[A-Z_]{4,})\b/.test(code_),'no network, timer, cron, R2 or flag');
 assert.ok(!/\b(INSERT INTO|UPDATE|DELETE FROM)\b/.test(code_),'the driver writes through the store only');
 assert.ok(!/worker\.js/.test(code_),'no import from worker.js');
 const imports=[...text.matchAll(/from '(\.\/[^']+)'/g)].map(match=>match[1]).sort();
 assert.deepEqual(imports,['./canonical-dictionary-producer.js','./canonical-epg-person-producer.js','./canonical-epg-producer.js','./canonical-person-adapters.js','./canonical-person-mutation-producer.js','./canonical-producer-adapters.js','./canonical-producer-required-children.js','./canonical-producer-run.js','./canonical-producer-store.js']);
 const importers=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const full=path.join(dir,entry.name);if(entry.isDirectory())walk(full);else if(/\.(js|mjs)$/.test(entry.name)&&entry.name!=='canonical-producer-driver.js'&&fs.readFileSync(full,'utf8').includes('canonical-producer-driver'))importers.push(full.replace(/\\/g,'/'));}};
 walk('src');
 assert.deepEqual(importers,['src/canonical-producer-workflow.js'],'only the Producer Workflow imports the driver');
 assert.ok(fs.readFileSync('build.mjs','utf8').includes('canonical-producer-driver'),'the Workflow bundle scopes the driver');
 assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('canonical-producer-driver'),'the Worker does not name it');
}
// 8c. AIR-701: counts.provenance (ADR 0214 D13) is structured metrics, not an outcome count (scripted shape tests, supplemental to 8d).
{
 const prov=over=>({fills:2,refusals:{hold:1,owner_kept:0},...over});
 const withProv=(kind,p)=>({skipped:false,cursor:1,done:true,counts:{...ZERO,[kind]:1,provenance:p},failures:[],stoppedBy:null});
 for(const [kind,outcome] of [['applied','applied'],['noop','noop'],['absent','kept']]){
  assert.deepEqual(D.interpretApply(withProv(kind,prov())),{type:'done',outcome});
 }
 const INVALID={type:'stop',code:'canonical_producer_invalid'};
 for(const bad of [null,'x',[],{fills:-1},{fills:1.5},{fills:'1'},{surprise:1},{refusals:[]},{refusals:{hold:-1}},{refusals:{hold:'1'}},{refusals:{constructor:1}},{refusals:JSON.parse('{"__proto__":1}')},{refusals:{unknown_reason:1}},{fills:Number.MAX_SAFE_INTEGER+2}])assert.deepEqual(D.interpretApply(withProv('applied',bad)),INVALID,JSON.stringify(bad));
 assert.deepEqual(D.interpretApply(withProv('already',prov())),INVALID,'an already-applied replay never carries measurements');
 assert.deepEqual(D.interpretApply(withProv('already',{refusals:{}})),INVALID);
 assert.deepEqual(D.interpretApply({...OK('applied'),counts:{...ZERO,provenance:prov()}}),INVALID,'provenance alone is not an outcome');
 assert.deepEqual(D.interpretApply(withProv('failed',prov())),{type:'stop',code:'receipt_state_conflict'},'failed without a failure is still a receipt conflict');
 const file=database('open');
 const film=scripted({[ID(1)]:()=>withProv('applied',prov()),[ID(2)]:()=>withProv('noop',prov({fills:0,agreed:3}))});
 const out=await runEpgProducerPass(envOf(file),params({film,films:films(4),sliceSize:2}));
 assert.equal(out.state,'complete');
 assert.equal(out.provenance,undefined,'the driver does not aggregate D13 metrics (durable accounting is a separate design)');
}
// 8d. AIR-701: the REAL default applier (applyEpgUnits) through runEpgProducerPass under actual provenance modes.
{
 const EMPTY8='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
 const BASELINE8="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY8+"','"+EMPTY8+"','2026-11-11T09:00:01.000Z');";
 const META=(over={})=>({schemaVersion:1,year:1999,runtime:136,synopsis:'S',poster:'/p.jpg',url:'https://example.test/m',genres:['g'],peopleVersion:2,payload:{k:'v'},r2Key:null,contentSha256:null,updatedAt:T,...over});
 const real=(runtime,id=ID(40))=>[{id,facts:{film:{contractVersion:1,originalTitle:'Title A',source:'tmdb'},metadata:META({runtime}),sync:{metadataAt:T,synopsisFetchedAt:T,peopleNamesVersion:2,peopleLocalizedAt:T},watchlist:true}}];
 const control=(file,mode,revision)=>assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='"+mode+"',revision="+revision+",updated_at='"+T+"',updated_by='test'").status,0);
 const at=ms=>new Date(Date.parse(T)+ms).toISOString();
 const pass=(file,gen,runtime,ms,over={})=>runEpgProducerPass(envOf(file),{...params({films:real(runtime),sliceSize:2,sourceGeneration:gen,runId:'R-'+gen,at:at(ms),now:mkNow(at(ms))}),appliers:{},...over});
 const receipts=file=>rows(file,'SELECT request_id,operation,target_id,state,applied_revision FROM canonical_write_receipt ORDER BY request_id');
 const revisions=file=>rows(file,"SELECT id,revision FROM canonical_revision WHERE kind='film' ORDER BY id");
 const fresh=(file,gen)=>readCanonicalFreshness(envOf(file),{publishedGeneration:gen});
 const file=database('open');
 assert.equal(sqlite(file,BASELINE8).status,0);
 assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('"+ID(40)+"',1,'"+T+"'),('"+ID(50)+"',1,'"+T+"'),('"+ID(51)+"',1,'"+T+"')").status,0);
 const seen=[];
 const spy=async(env,args)=>{const reply=await applyEpgUnits(env,args);seen.push(reply);return reply;};
 const off=await pass(file,'gen-1',100,0);
 assert.equal(off.state,'complete','mode off');
 control(file,'enforce',2);
 const enforced=await pass(file,'gen-2',101,60000,{appliers:{film:spy}});
 assert.equal(enforced.state,'complete','a valid nested provenance reply is not canonical_producer_invalid');
 assert.equal(enforced.counts.applied,1);
 // the original defect: the real reply holds a nested provenance object that the old integer-only rule rejected
 const reply=seen.at(-1);
 assert.equal(reply.counts.provenance.replacements,1);assert.equal(reply.counts.provenance.history,1);
 assert.ok(!Object.values(reply.counts).every(Number.isInteger),'the real reply is not integer-only');
 assert.deepEqual(rows(file,"SELECT pass_state,source_generation,applied_generation FROM canonical_producer_run WHERE run_key='epg:R-gen-2'").map(row=>[row.pass_state,row.source_generation,row.applied_generation]),[['passed','gen-2','gen-2']],'exact source = applied generation');
 assert.equal((await fresh(file,'gen-2')).freshness,'current','the enforced pass itself is current');
 // the SAME run and generation again: already complete, nothing moves
 const receiptsBefore=receipts(file),revisionsBefore=revisions(file),seenBefore=seen.length;
 const again=await pass(file,'gen-2',101,60000,{appliers:{film:spy}});
 assert.equal(again.state,'already_complete');
 assert.equal(seen.length,seenBefore,'the applier is not called again');
 assert.deepEqual(receipts(file),receiptsBefore,'identical receipt identities, states and count');
 assert.deepEqual(revisions(file),revisionsBefore,'no revision moves');
 assert.equal((await fresh(file,'gen-2')).freshness,'current');
 // resume at a durable boundary: a pass killed after its first slice continues with the same run and applies the rest once
 const two=[...real(110,ID(50)),...real(111,ID(51))];
 let killed=false;
 const killing=async(env,args)=>{if(args.plan.units[0].id===ID(51)&&!killed){killed=true;throw Object.assign(new Error('x'),{code:'film_person_held'});}return applyEpgUnits(env,args);};
 const partial=await pass(file,'gen-3',0,120000,{films:two,sliceSize:1,appliers:{film:killing}});
 assert.notEqual(partial.state,'complete','the first run stops at a durable boundary');
 const resumed=await pass(file,'gen-3',0,120000,{films:two,sliceSize:1,appliers:{film:spy}});
 assert.equal(resumed.state,'complete','resumed with the same pass');
 assert.deepEqual(receipts(file).filter(row=>row.target_id===ID(50)).length,1,'the unit before the boundary is not applied twice');
 // hold (the other real D11 mode there is; there is no observe mode)
 control(file,'hold',3);
 const held=await pass(file,'gen-4',102,180000,{appliers:{film:spy}});
 assert.equal(held.state,'complete','hold');
 // refusal-only verified noop through the driver: a declared write attributes the runtime, the undeclared EPG value that differs is refused in a no-op pre-plan
 const nf=database('open');
 assert.equal(sqlite(nf,BASELINE8).status,0);
 assert.equal(sqlite(nf,"INSERT INTO film (id,contract_version,updated_at) VALUES ('"+ID(60)+"',1,'"+T+"')").status,0);
 const first=await pass(nf,'gen-5',100,0,{films:real(100,ID(60)),appliers:{film:spy}});
 assert.equal(first.state,'complete');
 control(nf,'enforce',2);
 sqlite(nf,"INSERT INTO film_external_id VALUES ('"+ID(60)+"','tmdb','60',1,0,NULL)");
 const {writeFilmFacts,readFilmSnapshot}=await import(pathToFileURL(path.join(SRC,'canonical-film-writers.js')).href);
 const env8=envOf(nf);
 await writeFilmFacts(env8,{id:ID(60),at:at(70000),requestId:'declared-1',expectedRevision:(await readFilmSnapshot(env8,ID(60))).revision,film:{contractVersion:1},metadata:{updatedAt:at(70000),runtime:99,declared:{runtime:{source:'tmdb',anchor:{scheme:'tmdb',value:'60'},observedAt:at(70000),agreedAnchorDigest:null}}},requireExisting:true});
 const noopReceipts=receipts(nf),noopRevisions=revisions(nf);
 const refused=await pass(nf,'gen-6',123,360000,{films:real(123,ID(60)),appliers:{film:spy}});
 assert.equal(refused.state,'complete');
 const noopReply=seen.at(-1);
 assert.deepEqual([noopReply.counts.noop,noopReply.counts.applied],[1,0],'a refusal-only unit is a no-op');
 assert.ok(noopReply.counts.provenance.refusals.attributed_kept>=1,'the real refusal metric: '+JSON.stringify(noopReply.counts.provenance));
 assert.deepEqual(receipts(nf).filter(row=>row.target_id===ID(60)).length,noopReceipts.filter(row=>row.target_id===ID(60)).length,'no receipt for the no-op');
 assert.deepEqual(revisions(nf),noopRevisions,'no mutation');
 assert.equal((await fresh(nf,'gen-6')).freshness,'current');
 // fault injection (NOT a naturally malformed real reply): provenance the driver must not believe
 const bad=await pass(file,'gen-7',104,420000,{films:real(104),appliers:{film:async(env,args)=>{const result=await applyEpgUnits(env,args);return {...result,counts:{...result.counts,provenance:{surprise:1}}};}}});
 assert.deepEqual([bad.state,bad.code],['stopped','canonical_producer_invalid'],'malformed provenance fails closed (fault injection)');
}
// AIR-708 / ADR 0228 Stage 0: film_identity counts in coverage, is invisible to the general retry, and is not left_plan by the sweep.
{
 const file=database('open'),env=envOf(file);
 const done=await runEpgProducerPass(env,params({film:scripted()}));
 assert.equal(done.state,'complete');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:GEN})).freshness,'current');
 const identity="INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,revision,created_at,updated_at) SELECT 'epg','epg:OLD','gen-old',1,plan_version,fingerprint,0,'passing',marker_generation,1,created_at,updated_at FROM canonical_producer_run LIMIT 1;"
  +"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('epg','epg:OLD',1,'film_identity','src-1','"+hex('b')+"','"+hex('c')+"','open','unit',NULL,'producer_identity_unresolved',1,NULL,'"+T+"',NULL,'"+T+"','"+T+"',NULL);";
 assert.equal(sqlite(file,identity).status,0,identity);
 const fresh=await readCanonicalFreshness(env,{publishedGeneration:GEN});
 assert.equal(fresh.freshness,'partial');
 assert.equal(fresh.liveCoverageObligations,1);
 assert.equal(await S.liveMembershipCount(env),0,'film_facts membership is unchanged');
 assert.equal((await S.dueResults(env,{now:LATER,limit:10,origin:'epg'})).some(row=>row.kind==='film_identity'),false);
 const next=await runEpgProducerPass(env,params({runId:'R2',sourceGeneration:'gen-286',film:scripted(),now:mkNow('2026-11-14T10:00:00.000Z')}));
 assert.equal(next.state,'complete');
 assert.equal(rows(file,"SELECT state FROM canonical_producer_unit_result WHERE kind='film_identity'")[0].state,'open','the sweep does not settle film_identity');
 assert.equal((await readCanonicalFreshness(env,{publishedGeneration:'gen-286'})).freshness,'partial');
 const covered=await S.epgRunForGeneration(env,{sourceGeneration:'gen-286',coverage:true});
 assert.equal(covered.liveCoverage,1);
 assert.equal(covered.repairOpen,0,'the identity row belongs to another generation');
 assert.equal(covered.recoveredSources,0);
 assert.equal(covered.recoveredFilms,null);
 const {canonicalFreshness}=await import('../src/canonical-producer-run.js');
 const passedRun=rows(file,"SELECT * FROM canonical_producer_run WHERE source_generation='"+GEN+"' AND pass_state='passed'")[0];
 assert.equal(canonicalFreshness({publishedGeneration:GEN,run:passedRun,liveCoverageObligations:null}),'unknown');
 assert.equal(canonicalFreshness({publishedGeneration:GEN,run:passedRun,liveCoverageObligations:0}),'current');
 assert.equal(canonicalFreshness({publishedGeneration:GEN,run:passedRun,liveCoverageObligations:1}),'partial');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM pragma_table_info('canonical_producer_unit_result') WHERE name='repair_outcome_id'")[0].n,1,'0060 supplies the columns');
 assert.equal(sqlite(file,"INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,revision,created_at,updated_at) SELECT 'epg','epg:run-p:10','run-p:10',1,plan_version,fingerprint,0,'passing',marker_generation,1,created_at,updated_at FROM canonical_producer_run LIMIT 1;").status,0);
 const inserted=sqlite(file,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at,resolved_target) VALUES ('epg','epg:run-p:10',1,'film_identity','src-a','"+hex('e')+"','"+hex('f')+"','open','unit',NULL,'producer_identity_unresolved',1,NULL,'"+T+"',NULL,'"+T+"','"+T+"',NULL,'film:tmdb:9'),('epg','epg:run-p:10',1,'film_identity','src-b','"+hex('3')+"','"+hex('4')+"','open','unit',NULL,'producer_identity_ambiguous',1,NULL,'"+T+"',NULL,'"+T+"','"+T+"',NULL,'film:tmdb:9'),('epg','epg:OLD',1,'film_identity','src-old','"+hex('1')+"','"+hex('2')+"','open','unit',NULL,'producer_identity_redirect_chain',1,NULL,'"+T+"',NULL,'"+T+"','"+T+"',NULL,'film:tmdb:8');");
 assert.equal(inserted.status,0,inserted.stderr);
 const settled=sqlite(file,"UPDATE canonical_producer_unit_result SET state='settled',settled_by='prerequisite_resolved',settled_at='"+T+"',updated_at='"+T+"',next_attempt_at=NULL WHERE unit_id IN ('src-a','src-b','src-old');");
 assert.equal(settled.status,0,settled.stderr);
 assert.equal(sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at,n_recovered_sources,n_recovered_films,n_remaining_sources,n_remaining_child_blocked,n_coverage_open) VALUES ('canonical_producer-src-b-e1-repaired','run-p',10,'repaired',1,'"+T+"',0,'pending',0,'"+T+"','"+T+"',1,1,0,0,0); UPDATE canonical_producer_unit_result SET repair_outcome_id='canonical_producer-src-b-e1-repaired' WHERE unit_id='src-b';").status,0);
 const migrated=await S.epgRunForGeneration(env,{sourceGeneration:'run-p:10',coverage:true,columns:{target:true,outcome:true}});
 assert.equal(migrated.recoveredSources,2,'two settled sources of this generation');
 assert.equal(migrated.recoveredFilms,1,'those two sources name one film');
 assert.equal(migrated.unannounced,1,'one of them has no outcome id');
 assert.equal(migrated.unannouncedOlder,1,'the older generation rolls over as unannounced');
}
// ADR 0266 D11-lite: with a sealed listed-id witness, an absent id is left_plan; a listed id that is now a Film unit stays live for repair-lite. Without the witness Stage 0 still leaves film_identity live (AIR-708 above).
{
 const file=database('open'),env=envOf(file);
 const done=await runEpgProducerPass(env,params({film:scripted()}));
 assert.equal(done.state,'complete');
 const older="INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,revision,created_at,updated_at) SELECT 'epg','epg:AAA','Aaa',1,plan_version,fingerprint,0,'passing',marker_generation,1,created_at,updated_at FROM canonical_producer_run LIMIT 1;"
  +"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,request_id,code,attempts,prereq_stamp,next_attempt_at,settled_by,created_at,updated_at,settled_at) VALUES ('epg','epg:AAA',1,'film_identity','src-gone','"+hex('7')+"','"+hex('8')+"','open','unit',NULL,'producer_identity_unresolved',1,NULL,'"+T+"',NULL,'"+T+"','"+T+"',NULL),('epg','epg:AAA',1,'film_identity','src-kept','"+hex('9')+"','"+hex('a')+"','open','unit',NULL,'producer_identity_unresolved',1,NULL,'"+T+"',NULL,'"+T+"','"+T+"',NULL);";
 assert.equal(sqlite(file,older).status,0);
 const lite=await runEpgProducerPass(env,params({
  runId:'R-lite',sourceGeneration:'Bbb',film:scripted(),now:mkNow('2026-11-15T10:00:00.000Z'),
  identityWitness:['src-kept'],
  inputProvenance:{complete:true,committed:true,sealed:true,publishedGeneration:'Bbb'},
 }));
 assert.equal(lite.state,'complete',JSON.stringify(lite));
 const gone=rows(file,"SELECT state,settled_by FROM canonical_producer_unit_result WHERE unit_id='src-gone'")[0];
 assert.deepEqual([gone.state,gone.settled_by],['superseded','left_plan'],'an unlisted identity obligation is left_plan once the witness is present');
 assert.equal(rows(file,"SELECT state FROM canonical_producer_unit_result WHERE unit_id='src-kept'")[0].state,'open','a listed id that is now a Film unit stays live for repair-lite');
}
// 13. ADR 0238 2.6: the two lease gates are distinct. The PASS phases (second plan, fingerprint, run open, slice setup) ask the PHASE gate; only the units ask the UNIT gate. 45-59 s of lease left fits a
// unit (45 s bound) but not a phase (60 s bound), so the phase gate is what keeps a new phase from being admitted; the unit gate alone never blocks the setup, and an observer never changes the pass.
{
 const gatedPhase=database('open');
 const phaseOut=await runEpgProducerPass(envOf(gatedPhase),params({film:scripted(),films:films(3),leasePhaseGate:()=>false,leaseGate:()=>true}));
 assert.deepEqual([phaseOut.state,phaseOut.reason],['partial','deadline'],'a short phase gate ends the pass before any phase');
 assert.equal(runRow(gatedPhase),null,'the run was not opened');assert.equal(count(gatedPhase,'canonical_producer_unit_result'),0);
 const gatedUnit=database('open');
 const unitOut=await runEpgProducerPass(envOf(gatedUnit),params({film:scripted(),films:films(3),leasePhaseGate:()=>true,leaseGate:()=>false}));
 assert.deepEqual([unitOut.state,unitOut.reason],['partial','deadline'],'a short unit gate ends the slice at a durable boundary');
 assert.ok(runRow(gatedUnit),'the phases ran (the run is open): the unit gate does not stop the pass phases');
 assert.equal(count(gatedUnit,'canonical_producer_unit_result'),0,'no unit was admitted');
 const open=database('open');
 const timings=[];
 const okOut=await runEpgProducerPass(envOf(open),params({film:scripted(),films:films(3),leasePhaseGate:()=>true,leaseGate:()=>true,onTiming:(kind,ms)=>{timings.push(kind);if(kind==='unit')throw new Error('an observer must not change the pass');}}));
 assert.equal(okOut.state,'complete','gates that fit change nothing; a throwing observer is ignored');
 assert.ok(timings.includes('unit')&&timings.includes('flush'),'unit evaluations and slice flushes are reported: '+timings);
}
// 14. ADR 0238 2.6, the PHASE rule at EVERY phase entry of the pass, wall time and lease asked independently, with real awaited phases advancing the clock. D is the attempt deadline; the unit deadline is
// D-45 s, the phase deadline D-60 s. A preceding await that leaves 45-59 s admits a unit but NOT a new phase.
{
 const D=2e9,PHASE=60000,UNIT=45000;
 const seenKinds=[];
 const run=async(over,hook)=>{
  const file=database('open');let c=D-PHASE-20000;seenKinds.length=0;
  const out=await runEpgProducerPass(envOf(file),params({film:scripted(),films:films(3),sliceSize:5,clock:()=>c,deadlineAt:D-UNIT,phaseDeadlineAt:D-PHASE,onTiming:(kind,ms,ok)=>{seenKinds.push(kind+':'+ok);hook?.(kind,v=>{c=v;},()=>c);},...over}));
  return {out,file,seen:[...seenKinds]};
 };
 // (a) WALL TIME. The second plan consumed the allowance: 50 s are left, over the 45 s unit deadline but under the 60 s phase floor. The pass ends BEFORE the fingerprint and the run open.
 {
  const {out,file,seen}=await run({},(kind,set)=>{if(kind==='plan2')set(D-50000);});
  assert.deepEqual([out.state,out.reason],['partial','deadline']);
  assert.deepEqual(seen,['plan2:true'],'no fingerprint and no open after the plan consumed the phase allowance: '+seen);
  assert.equal(runRow(file),null,'the run was not opened');
  // control: with only the UNIT deadline (the former behaviour) the same 50 s admit the next phases
  const old=await run({phaseDeadlineAt:undefined},(kind,set)=>{if(kind==='plan2')set(D-50000);});
  assert.ok(old.seen.includes('fingerprint:true')&&old.seen.includes('open:true'),'the unit deadline alone would have admitted them: '+old.seen);
 }
 // (b) the same after the FINGERPRINT (before the run open) and after the OPEN (before the slice setup).
 {
  const {out,seen,file}=await run({},(kind,set)=>{if(kind==='fingerprint')set(D-50000);});
  assert.deepEqual([out.state,out.reason,seen.includes('open:true')],['partial','deadline',false]);assert.equal(runRow(file),null);
  const afterOpen=await run({},(kind,set)=>{if(kind==='open')set(D-50000);});
  assert.deepEqual([afterOpen.out.state,afterOpen.out.reason],['partial','deadline']);
  assert.ok(runRow(afterOpen.file),'the run was opened');assert.ok(!afterOpen.seen.some(item=>item.startsWith('unit')||item.startsWith('held_read')),'no setup read and no unit after the open consumed the phase allowance: '+afterOpen.seen);
 }
 // (c) LEASE, independently of the wall time (the clock never moves, the deadlines are far): the phase gate answers false after the second plan, and again after the fingerprint; the unit gate stays true.
 for(const stage of ['plan2','fingerprint']){
  let leaseShort=false;
  const {out,seen,file}=await run({phaseDeadlineAt:undefined,deadlineAt:undefined,leasePhaseGate:()=>!leaseShort,leaseGate:()=>true},kind=>{if(kind===stage)leaseShort=true;});
  assert.deepEqual([out.state,out.reason],['partial','deadline'],stage);
  assert.equal(runRow(file),null,stage+': the run was not opened');
  assert.ok(!seen.some(item=>item.startsWith('open')),stage+': '+seen);
 }
 // (d) SETUP of a resumed (stopped) run: the resume consumed the phase allowance, so the held-results read and every unit are skipped; wall time and lease are each sufficient.
 for(const kindOfLate of ['wall','lease']){
  const stoppedFile=database('open'),film=scripted();
  let failOnce=true;
  await runEpgProducerPass(envOf(stoppedFile,{onBatch:async statements=>{if(failOnce&&statements.some(item=>/n_applied=n_applied\+/.test(item.text))){failOnce=false;throw new Error('D1_ERROR: network connection lost');}}}),params({film}));
  assert.equal(runRow(stoppedFile).pass_state,'stopped');
  const before=film.log.length;let c=D-PHASE-20000,short=false;const kinds=[];
  const out=await runEpgProducerPass(envOf(stoppedFile),params({film,clock:()=>c,deadlineAt:D-UNIT,phaseDeadlineAt:D-PHASE,leasePhaseGate:()=>!short,leaseGate:()=>true,onTiming:kind=>{kinds.push(kind);if(kind==='setup'){if(kindOfLate==='wall')c=D-50000;else short=true;}}}));
  assert.deepEqual([out.state,out.reason],['partial','deadline'],kindOfLate);
  assert.ok(kinds.includes('setup')&&!kinds.includes('held_read')&&!kinds.includes('unit'),kindOfLate+': '+kinds);
  assert.equal(film.log.length,before,'no unit evaluated');
  assert.equal((await runEpgProducerPass(envOf(stoppedFile),params({film}))).state,'complete','the next step resumes and completes');
 }
}

// 15. ADR 0238 2.6 observation: every ACTUAL awaited operation is a timed scope, also when it throws or is slow AFTER the evaluation, so a violation cannot hide in a neighbouring bucket.
{
 // (a) a slow post-evaluate operation of a unit: the live-result lookup of a refused unit takes 40 s; the evaluation itself is instant. The COMPLETE unit is the scope.
 {
  const file=database('open');let c=0,armed=false;const rec=[];
  const behaviour={[ID(0)]:()=>FAIL('film_person_bounded')};
  const out=await runEpgProducerPass(envOf(file,{onQuery:async text=>{if(armed&&/canonical_producer_unit_result/.test(text)){armed=false;c+=40000;}}}),params({film:scripted(behaviour),films:films(1),sliceSize:5,clock:()=>c,onTiming:(kind,ms,ok)=>{rec.push([kind,ms,ok]);if(kind==='held_read')armed=true;}}));
  assert.equal(out.state,'complete');
  const unit=rec.filter(item=>item[0]==='unit');
  assert.equal(unit.length,1);assert.ok(unit[0][1]>=40000&&unit[0][2]===true,'the unit scope includes its late lookup: '+JSON.stringify(rec));
  assert.ok(rec.filter(item=>item[0]==='flush').every(item=>item[1]<40000),'the neighbouring flush bucket is not charged');
 }
 // (b) the awaited scopes of a whole healthy pass, in order, each reported once with ok=true; a pass that never reaches a scope reports nothing for it.
 {
  const file=database('open');const rec=[];
  const out=await runEpgProducerPass(envOf(file),params({film:scripted(),films:films(3),sliceSize:5,onTiming:(kind,ms,ok)=>rec.push(kind+':'+ok)}));
  assert.equal(out.state,'complete');
  assert.deepEqual([...new Set(rec)],['plan2:true','fingerprint:true','open:true','held_read:true','unit:true','flush:true','sweep:true','coverage:true','complete:true']);
  const partial=database('open');const some=[];
  await runEpgProducerPass(envOf(partial),params({film:scripted(),films:films(3),sliceSize:5,deadlineAt:-1,onTiming:kind=>some.push(kind)}));
  assert.ok(!some.includes('unit')&&!some.includes('complete'),'unreached scopes are not reported');
 }
 // (c) a FAILING awaited operation (the run open throws) is reported with ok=false and the pass still never throws.
 {
  const file=database('open');const rec=[];let boom=true;
  const out=await runEpgProducerPass(envOf(file,{onBatch:async statements=>{if(boom&&statements.some(item=>/INSERT/.test(item.text)&&/canonical_producer_run/.test(item.text))){boom=false;throw new Error('D1_ERROR: network connection lost');}}}),params({film:scripted(),films:films(2),onTiming:(kind,ms,ok)=>rec.push(kind+':'+ok)}));
  assert.equal(out.state,'error');
  assert.ok(rec.includes('open:false'),'the failed scope is recorded: '+rec);
 }
 // (c2) a unit whose late lookup THROWS is reported with ok=false (the scope is closed by the finally) and the pass stops through the existing path.
 {
  const file=database('open');let armed=false;const rec=[];
  const out=await runEpgProducerPass(envOf(file,{onQuery:async text=>{if(armed&&/canonical_producer_unit_result/.test(text)){armed=false;throw new Error('D1_ERROR: network connection lost');}}}),params({film:scripted({[ID(0)]:()=>FAIL('film_person_bounded')}),films:films(1),sliceSize:5,onTiming:(kind,ms,ok)=>{rec.push(kind+':'+ok);if(kind==='held_read')armed=true;}}));
  assert.notEqual(out.state,'complete');
  assert.ok(rec.includes('unit:false'),'the failed unit scope is recorded: '+rec);
 }
 // (d) an observer that throws never changes the pass (now also on the new scopes).
 {
  const file=database('open');
  const out=await runEpgProducerPass(envOf(file),params({film:scripted(),films:films(3),sliceSize:5,onTiming:()=>{throw new Error('observer');}}));
  assert.equal(out.state,'complete');
 }
}
// 16. ADR 0238 2.7 (slice 7): the FIRST CAUSE at the unit boundary. A unit failure that ends the pass or the step is logged once, where the raw error is still known; a unit that is merely recorded as a refusal is not a cause.
{
 const {createCauseRecorder,diagnoseFailure,MAX_CAUSE_LINES}=await import('../src/canonical-producer-driver.js');
 const capture=async fn=>{const log=console.log;const lines=[];console.log=line=>lines.push(String(line));try{return {out:await fn(),lines};}finally{console.log=log;}};
 const causes=lines=>lines.filter(line=>line.includes('canonical_producer_failure_cause')).map(line=>JSON.parse(line));
 const INSTANCE='pw_0123abcd_3';
 const ALLOWED=['event','phase','name','d1','kind','passNo','mapped','epoch','instance','first','firstMapped','firstPhase'];
 // (a) a real THROW of the applier: one line, phase `unit`, the raw error's name and D1 category, the unit kind, pass, epoch and instance; nothing from the message, id or SQL.
 {
  const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});
  const boom=()=>{throw Object.assign(new TypeError('D1_ERROR: secret SELECT film:tmdb:100 Bearer abc'),{code:'producer_transport'});};
  const {out,lines}=await capture(()=>runEpgProducerPass(envOf(file),params({film:scripted({[ID(0)]:boom}),films:films(2),sliceSize:5,cause:rec})));
  assert.equal(out.state,'stopped');assert.equal(out.code,'producer_transport','the stopped_by mapping is unchanged');
  const found=causes(lines);
  assert.equal(found.length,1,'exactly one first-cause line: '+lines.join('|').slice(0,400));
  assert.deepEqual({phase:found[0].phase,name:found[0].name,d1:found[0].d1,kind:found[0].kind,passNo:found[0].passNo,mapped:found[0].mapped,epoch:found[0].epoch,instance:found[0].instance,first:found[0].first},{phase:'unit',name:'TypeError',d1:'D1_ERROR',kind:'film_facts',passNo:1,mapped:'producer_transport',epoch:3,instance:INSTANCE,first:true});
  assert.ok(Object.keys(found[0]).every(key=>ALLOWED.includes(key)),'allowlisted keys only');
  const text=lines.join('');assert.ok(!/secret|film:tmdb|SELECT|Bearer/.test(text),'no message, id or SQL text');
  assert.deepEqual(rec.first,{mapped:'producer_transport',phase:'unit'});
 }
 // (b) a CLASSIFIED failure code (no throw) that ends the step: a known class keeps its code, a code outside the classification is reported as the class marker `unclassified` (the stop itself keeps the existing transient mapping); each is one line.
 for(const [code,expected] of [['film_person_held','film_person_held'],['film_person_unavailable','film_person_unavailable'],['totally_unknown_code','unclassified']]){
  const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});
  const {out,lines}=await capture(()=>runEpgProducerPass(envOf(file),params({film:scripted({[ID(0)]:()=>FAIL(code)}),films:films(2),sliceSize:5,cause:rec})));
  const found=causes(lines);
  assert.equal(found.length,1,code);assert.equal(found[0].mapped,expected,code);assert.equal(found[0].phase,'unit');
  assert.ok(!lines.join('').includes('totally_unknown_code'),'a raw code outside the classification is never copied');
  assert.equal(out.state,'stopped',code);
 }
 // (c) a unit that is only RECORDED as a refusal (bounded, invalid) is not a first cause: no line, so a later real failure still is the first one.
 for(const code of ['film_person_bounded','film_person_invalid']){
  const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});
  const {out,lines}=await capture(()=>runEpgProducerPass(envOf(file),params({film:scripted({[ID(0)]:()=>FAIL(code)}),films:films(2),sliceSize:5,cause:rec})));
  assert.equal(out.state,'complete',code);assert.equal(causes(lines).length,0,code+' is a recorded refusal, not a cause');assert.equal(rec.first,null);
 }
 // (d) the second apply of a replan-first unit does not duplicate the line (one throw, two attempts, one first cause).
 {
  const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});let n=0;
  const {lines}=await capture(()=>runEpgProducerPass(envOf(file),params({film:scripted({[ID(0)]:()=>{n++;throw Object.assign(new Error('x'),{code:'producer_transport'});}}),films:films(1),sliceSize:5,cause:rec})));
  assert.equal(causes(lines).length,1,'attempts '+n);
 }
 // (d2) the REAL applier seam (ADR 0238 2.7, review of slice 7): the one-unit appliers catch a writer error and return only `{id,code}` or `stoppedBy`; the private `onError` seam hands the raw error to the driver, which logs it ONCE
 // after the disposition is known. Stand-in appliers here follow the real appliers' catch exactly (call `onError`, return the unchanged result shape); the REAL Film and Person writers are covered with D1 fault injection in
 // canonical-producer-first-cause.mjs.
 {
  const rawError=()=>Object.assign(new TypeError('D1_ERROR: secret SELECT film:tmdb:100 Bearer abc'),{code:'film_person_revision_conflict'});
  const failing=(counter,code)=>async(env,{plan,onError})=>{counter.n++;try{throw rawError();}catch(error){onError?.(error);}return {skipped:false,cursor:1,done:true,counts:{failed:1},failures:[{id:plan.units[0].id,code}],stoppedBy:null};};
  // true REPLAN_FIRST: two actual attempts of the same unit, one first cause (the raw error of the LAST attempt), the stopped_by mapping unchanged.
  {
   const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});const counter={n:0};
   const {out,lines}=await capture(()=>runEpgProducerPass(envOf(file),params({appliers:{film:failing(counter,'film_person_revision_conflict')},films:films(1),sliceSize:5,cause:rec})));
   assert.equal(counter.n,2,'the replan-first unit is attempted twice');
   const found=causes(lines);
   for(const line of found.slice(0,1))assert.deepEqual([line.phase,line.name,line.d1,line.kind,line.first],['unit','TypeError','D1_ERROR','film_facts',true]);
   assert.ok(!/secret|film:tmdb|SELECT|Bearer/.test(lines.join('')));
   assert.equal(out.state,'struck');assert.equal(out.code,'film_person_revision_conflict');
   assert.equal(found.length,1,'exactly one diagnostic for the two attempts');
   const stored=runRow(file);
   assert.deepEqual([stored.strike_kind,stored.strike_id,stored.strike_class,stored.strike_count,stored.cursor_kind,stored.cursor_id],['film_facts','film:tmdb:100','film_person_revision_conflict',1,null,null],'the strike is recorded on the unit and the cursor did not move');
   // a LATER distinct terminal failure of the SAME execution (same recorder) after the earlier strike is still diagnosed, as a follow-up naming the original
   const held=async(env,{onError})=>{try{throw Object.assign(new RangeError('D1_ERROR: later'),{code:'film_person_held'});}catch(error){onError?.(error);}return {skipped:false,cursor:0,done:false,counts:{},failures:[],stoppedBy:'film_person_held'};};
   const second=await capture(()=>runEpgProducerPass(envOf(file),params({appliers:{film:held},films:films(1),sliceSize:5,cause:rec})));
   assert.equal(second.out.state,'stopped');
   const later=causes(second.lines);
   assert.equal(later.length,1);assert.deepEqual([later[0].first,later[0].phase,later[0].name,later[0].firstPhase],[false,'unit','RangeError','unit']);
   assert.ok(rec.lines<=MAX_CAUSE_LINES);
  }
  // the SECONDARY recovery-flush failure: unit 0 is done (a pending slice), unit 1's durable-result lookup throws (first cause, phase `pass`), and the recovery flush of the pending slice then fails too; the swallowed
  // flush error is a bounded follow-up (`slice`) naming the original, never the first cause. The stop mapping is unchanged.
  {
   const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});
   const env=envOf(file);const inner=env.DB;let lookupFailed=false,flushFailed=0;
   env.DB=new Proxy(inner,{get(d,p){
    if(p==='prepare')return sql=>{
     if(!lookupFailed&&/FROM canonical_producer_unit_result WHERE origin=\? AND run_key=\? AND kind=\? AND unit_id=\?/.test(sql)){lookupFailed=true;throw new TypeError('D1_ERROR: lookup secret');}
     if(lookupFailed&&flushFailed<1&&/UPDATE canonical_producer_run SET/.test(sql)){flushFailed++;throw new TypeError('D1_ERROR: flush secret');}
     return d.prepare(sql);
    };
    const v=d[p];return typeof v==='function'?v.bind(d):v;
   }});
   const {out,lines}=await capture(()=>runEpgProducerPass(env,params({film:scripted({[ID(1)]:()=>FAIL('film_person_invalid')}),films:films(3),sliceSize:5,cause:rec})));
   const found=causes(lines);
   assert.ok(lookupFailed&&flushFailed===1,'both faults fired: '+[lookupFailed,flushFailed]);
   assert.equal(out.state,'stopped');
   assert.deepEqual([found[0].first,found[0].phase,found[0].name,found[0].d1],[true,'pass','TypeError','D1_ERROR'],JSON.stringify(found));
   const follow=found.find(line=>line.first===false&&line.phase==='slice');
   assert.ok(follow,'the swallowed recovery-flush error is a follow-up: '+JSON.stringify(found));
   assert.deepEqual([follow.firstPhase],['pass']);
   assert.ok(!lines.join('').includes('secret'));
  }
  // a typed `stoppedBy` (a held code the writer threw) keeps the raw name and D1 category and is logged BEFORE the stop; the stop code is unchanged.
  {
   const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});
   const held=async(env,{onError})=>{try{throw Object.assign(new TypeError('D1_ERROR: x'),{code:'film_person_held'});}catch(error){onError?.(error);}return {skipped:false,cursor:0,done:false,counts:{},failures:[],stoppedBy:'film_person_held'};};
   const {out,lines}=await capture(()=>runEpgProducerPass(envOf(file),params({appliers:{film:held},films:films(1),sliceSize:5,cause:rec})));
   const found=causes(lines);
   assert.equal(out.state,'stopped');assert.equal(out.code,'film_person_held');
   assert.equal(found.length,1);assert.deepEqual([found[0].phase,found[0].name,found[0].d1,found[0].mapped,found[0].first],['unit','TypeError','D1_ERROR','film_person_held',true]);
  }
  // a typed stop without any raw error (skipped writer, unresolved or malformed answer) is still a first cause, from the classified code.
  for(const [label,result,code] of [['skipped',{skipped:true},'film_person_not_open'],['unresolved',{skipped:false,cursor:1,done:true,counts:{unknown:1},failures:[],stoppedBy:null},'receipt_state_conflict'],['malformed',{nonsense:true},null]]){
   const file=database('open');const rec=createCauseRecorder({epoch:3,instance:INSTANCE});
   const {out,lines}=await capture(()=>runEpgProducerPass(envOf(file),params({appliers:{film:async()=>result},films:films(1),sliceSize:5,cause:rec})));
   const found=causes(lines);
   assert.equal(out.state,'stopped',label);if(code)assert.equal(out.code,code,label);
   assert.equal(found.length,1,label+': '+lines.join('|').slice(0,300));assert.equal(found[0].phase,'unit',label);assert.equal(found[0].first,true,label);
  }
 }
 // (e) the recorder: the first failure is the first cause, a later failure is a bounded follow-up that NAMES the original, a unit failure is never a follow-up, and the lines are capped.
 {
  const rec=createCauseRecorder({epoch:7,instance:INSTANCE});
  const {lines}=await capture(async()=>{
   diagnoseFailure(Object.assign(new Error('a'),{code:'producer_transport'}),{phase:'step',recorder:rec});
   diagnoseFailure({code:'film_person_held'},{phase:'unit',kind:'film_facts',recorder:rec,followup:false});
   for(let i=0;i<10;i++)diagnoseFailure({code:'producer_cas_lost'},{phase:'stop',recorder:rec});
  });
  const found=causes(lines);
  assert.equal(found.length,MAX_CAUSE_LINES,'capped');
  assert.deepEqual([found[0].first,found[0].mapped,found[0].phase],[true,'producer_transport','step']);
  for(const follow of found.slice(1))assert.deepEqual([follow.first,follow.firstMapped,follow.firstPhase],[false,'producer_transport','step'],'the original cause is named, never replaced');
  assert.equal(rec.first.mapped,'producer_transport');
  // every actual EPG unit kind is allowlisted, an arbitrary kind is never copied
  for(const kind of ['film_facts','person_mutation','person_state','film_credits']){
   const {lines:kl}=await capture(async()=>diagnoseFailure({code:'film_person_held'},{phase:'unit',kind,recorder:createCauseRecorder({epoch:1,instance:INSTANCE})}));
   assert.equal(causes(kl)[0].kind,kind,kind);
  }
  {const {lines:kl}=await capture(async()=>diagnoseFailure({code:'film_person_held'},{phase:'unit',kind:'film:tmdb:100; DROP',recorder:createCauseRecorder({epoch:1,instance:INSTANCE})}));assert.ok(!('kind' in causes(kl)[0]));assert.ok(!kl.join('').includes('DROP'));}
  // deduplication belongs to the recorder: the SAME error object logs once per execution, and an independent execution (a new recorder) still logs its own first cause; a suppressed object is never marked
  {
   const shared=new Error('x');const a=createCauseRecorder({epoch:1,instance:INSTANCE}),b=createCauseRecorder({epoch:2,instance:INSTANCE});
   const {lines:dl}=await capture(async()=>{diagnoseFailure(shared,{phase:'step',recorder:a});diagnoseFailure(shared,{phase:'stop',recorder:a});diagnoseFailure(shared,{phase:'step',recorder:b});});
   const found=causes(dl);
   assert.deepEqual(found.map(line=>[line.epoch,line.first]),[[1,true],[2,true]],'once per execution, never suppressing another execution');
  }
  // an invalid instance or epoch never reaches the line
  const bad=createCauseRecorder({epoch:-1,instance:'pw_x; DROP TABLE'});
  const {lines:badLines}=await capture(async()=>diagnoseFailure(new Error('x'),{phase:'step',recorder:bad}));
  const [one]=causes(badLines);assert.ok(!('epoch' in one)&&!('instance' in one)&&one.first===true);
 }
}

console.log('canonical-producer-driver: ok');
