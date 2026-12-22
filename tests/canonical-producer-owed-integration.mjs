import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-975 / ADR 0241 decision 9, S8c live. Offline proof on the real migration chain that the S8a owed-admission handoff works INSIDE the Producer pass:
// every scenario drives runEpgProducerPass (the production-shaped entrypoint) with composeOwedPass (drain then the owed gate). Live `runProducerWorkflow`
// imports the stage; the last assertions pin that wiring and the Worker/Discovery/driver still do not. AIR-975 ordinary-plan-to-owed: a listed missing-owner plan unit, with applyOptions.requireExisting, becomes the durable owed unit. AIR-956: default applyEpgUnits also refuses a missing Film (the mint branch is retired); the live pass still stamps requireExisting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const D=await load('canonical-producer-driver.js');
const G=await load('canonical-producer-owed-stage.js');
const H=await load('canonical-producer-admission-handoff.js');
const {generationOrder}=await load('canonical-producer-fence.js');
const {runEpgProducerPass,readCanonicalFreshness,buildEpgPlan}=D;
const {drainEpgReceipts,retryEpgProducerResultsFenced,watchlistSourceIds}=await load('canonical-producer-workflow.js');
const {owedAdmissionGate,composeOwedPass,owedRetryBindings}=G;
const {retryEpgProducerResults}=D;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air953-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||r.stdout);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr||r.stdout);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const n=(file,text)=>Number(Object.values(rows(file,text)[0])[0]);
const q=value=>"'"+String(value).replaceAll("'","''")+"'";
const template=path.join(root,'template.sqlite');
sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const AT=new Date(Date.now()).toISOString();
sqlite(template,[
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1",
 "UPDATE film_person_baseline SET state='verified' WHERE id=1",
 "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1",
 "UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+AT+"')",
 "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+AT+"')",
 "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1",
 "UPDATE letterboxd_admission_authority SET mode='closed',generation=1",
 "UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+AT+"'",
 "UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='p1',generation=1,watchlist_generation=1 WHERE id=1",
].join(';\n'));
let copies=0;
const fresh=()=>{const file=path.join(root,'c-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const store=(file,tmdb,{state='current',kind='movie',year=1999}={})=>{
 const payload=JSON.stringify({id:'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:(kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb,title:'Title '+tmdb,...(year===null?{}:{year})});
 sqlite(file,'INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,programme_run_id,generation,state,payload_json) VALUES ('+[q('tmdb_'+tmdb),q(String(tmdb)),q(kind),q((kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb),q('run-1'),'1',q(state),q(payload)].join(',')+')');
};
const real=()=>new Date().toISOString();
const GEN1='p1:1',GEN2='p1:2';
const STAGE=Symbol('stage');
// The pass exactly as the live workflow wires it: composeOwedPass (ordinary receipt drain first, then the stage) plus retainOwn.
function pass(file,{env=envOf(file),runId=GEN1,generation=GEN1,listed=[],films=[],gate=true,stage={},extra={}}={}){
 const at=new Date(Date.now()).toISOString();
 const params={runId,sourceGeneration:generation,at,films,departed:[],persons:[],credits:[],personRows:[]};
 const composed=composeOwedPass(env,{listed,now:real,order:generationOrder,buildPlan:()=>buildEpgPlan(env,params),fence:env.producerFence,...stage});
 return runEpgProducerPass(env,{
  ...params,sliceSize:5,maxSlicesPerRun:4,sliceDeadlineMs:60000,now:real,prerequisites:async()=>({}),generationOrder,
  inputProvenance:{complete:true,committed:true,sealed:true,publishedGeneration:generation},
  ...(gate?{beforePassComplete:composed.beforePassComplete,retainOwn:composed.retainOwn}:{}),...extra,
 });
}
const unit=(file,id)=>rows(file,"SELECT state,settled_by,attempts FROM canonical_producer_unit_result WHERE unit_id="+q(id)+" ORDER BY pass_no DESC");
const noReceipts=file=>assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_admission' AND state IN ('pending','failed','unknown')"),0,'no owed receipt for the ordinary drain to block on');
// Repeat a pass of the SAME run until it stops answering partial; every non-final answer must be partial, never complete.
async function untilDone(run,{max=12,progress}={}){
 for(let i=0;i<max;i++){
  const result=await run(i);
  if(progress)progress(result,i);
  if(result.state!=='partial')return {result,attempts:i+1};
 }
 throw new Error('AIR-953: the stage did not finish within '+max+' continuations');
}
// A fenced ordinary plan unit is strike-eligible (`film_person_precondition`). The first two strikes end the step with no result row; the third writes the durable open unit. Continue through `struck` so the gate can see it.
async function untilPlanDone(file,options,{max=16}={}){
 for(let i=0;i<max;i++){
  const result=await pass(file,options);
  if(result.state!=='partial'&&result.state!=='struck')return result;
 }
 throw new Error('AIR-975: the fenced plan did not finish within '+max+' continuations');
}

// 1. Missing owner, Discovery source: durable owed -> unified admission -> original facts -> settled once, composed with the ordinary receipt drain.
{
 const file=fresh();
 store(file,'44',{year:1944});
 sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:22',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:22','tmdb','22',1,0);");
 store(file,'22');store(file,'55',{kind:'tv'});store(file,'66',{state:'pending'});
 const result=await pass(file,{listed:['tmdb_22','unresolved-lid']});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,0);
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1944);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied' AND target_id='film:tmdb:44'"),1);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_admission' AND (operation_key IS NULL)"),0);
 noReceipts(file);
 assert.deepEqual(unit(file,'film:tmdb:44').map(r=>r.state+':'+r.settled_by),['settled:applied']);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE unit_id IN ('film:tmdb:22','film:tmdb:55','film:tmdb:66')"),0);
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id IN ('film:tmdb:55','film:tmdb:66')"),0);
 assert.equal((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN1})).freshness,'current');
 assert.equal((await pass(file,{listed:['tmdb_22']})).state,'already_complete');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),1);
 // timestamps are real: nothing written by the stage is dated after now.
 const future=n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE updated_at>'"+new Date(Date.now()+1000).toISOString()+"'")+n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE updated_at>'"+new Date(Date.now()+1000).toISOString()+"'");
 assert.equal(future,0);
 // owed provenance is exact: a plain plan unit with the same code is not an owed unit.
 assert.equal(await H.isOwedUnit(envOf(file),{kind:'film_facts',code:'film_person_precondition',retry_owner:'unit',unit_id:'film:tmdb:900',unit_digest:'a'.repeat(64)}),false);
}

// 2. No false completion: a Watchlist movie whose Watchlist writer has not produced an owner stays owed and open; the next generation's pass still runs through the drain.
{
 const file=fresh();
 const result=await pass(file,{listed:['tmdb_10750']});
 assert.equal(result.state,'complete');
 assert.equal(result.openAtCompletion,1);
 assert.equal(unit(file,'film:tmdb:10750')[0].state,'open');
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:10750'"),0);
 assert.notEqual((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN1})).freshness,'current');
 noReceipts(file);
 sqlite(file,"UPDATE published_epg_authority SET generation=2 WHERE id=1");
 const next=await pass(file,{runId:GEN2,generation:GEN2,listed:['tmdb_10750']});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(next.openAtCompletion,1,'the movie is still owed under the new generation: its own unit, the old one superseded');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE run_key='epg:p1:1' AND state='superseded'"),1);
}

// 3. Crash after the durable handoff and the admission, before the facts: the stop is DURABLE (acknowledged run adopted), and the next pass resumes the open unit once.
{
 const file=fresh();
 store(file,'44',{year:1933});
 const env=envOf(file);
 const picked=await H.selectOwedAdmission(env,{listed:[],limit:5});
 let crashed=false;
 const result=await pass(file,{extra:{beforePassComplete:async ({run})=>{
  const handed=await H.handoffOwed(env,{run,fingerprint:run.fingerprint,items:picked.items,at:real()});
  assert.equal((await H.recoverOwedAdmission(env,picked.items[0],{now:real()})).outcome,'admitted');
  crashed=true;
  return {stop:true,code:'producer_storage',run:handed.run};
 }}});
 assert.equal(crashed,true);
 assert.equal(result.state,'stopped');
 assert.equal(result.recorded,true,'the stop was committed on the acknowledged revision');
 assert.equal(rows(file,"SELECT pass_state,stopped_by FROM canonical_producer_run")[0].pass_state,'stopped');
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),0);
 assert.equal(unit(file,'film:tmdb:44')[0].state,'open');
 const next=await pass(file,{});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(next.openAtCompletion,0);
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1933);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),1);
 noReceipts(file);
}

// 3b. Lost reply on the settlement commit: the unit is read back settled, once.
{
 const file=fresh();
 store(file,'44',{year:1966});
 let lost=false;
 const env={DB:d1Standin(file,{onBatch:async statements=>{const hit=statements.some(item=>/canonical_producer_unit_result/.test(item.text)&&/settled_by/.test(item.text)&&/SET state=/.test(item.text));if(hit&&!lost){lost=true;sqlite(file,statements.map(item=>item.text).join(';\n'));throw new Error('reply lost after the settle');}}})};
 const result=await pass(file,{env});
 assert.equal(lost,true);
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,0);
 assert.deepEqual(unit(file,'film:tmdb:44').map(r=>r.state+':'+r.settled_by),['settled:applied']);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),1);
}

// 3c. Lost reply on the HANDOFF slice after it committed: the stage reads the run back, the stop is committed on the live revision, the next pass finishes.
{
 const file=fresh();
 store(file,'44',{year:1977});
 let lost=false;
 const env={DB:d1Standin(file,{onBatch:async statements=>{const hit=statements.some(item=>/INSERT INTO canonical_producer_unit_result/.test(item.text))&&statements.some(item=>/UPDATE canonical_producer_run SET cursor_kind/.test(item.text));if(hit&&!lost&&!statements.some(item=>/canonical_producer_run \(/.test(item.text))){lost=true;sqlite(file,statements.map(item=>item.text).join(';\n'));throw new Error('reply lost after the handoff');}}})};
 const result=await pass(file,{env});
 assert.equal(lost,true);
 assert.equal(result.state,'stopped',JSON.stringify(result));
 assert.equal(result.recorded,true);
 assert.equal(rows(file,"SELECT pass_state FROM canonical_producer_run")[0].pass_state,'stopped');
 assert.equal(unit(file,'film:tmdb:44')[0].state,'open');
 const next=await pass(file,{stage:{}});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1977);
 assert.equal(unit(file,'film:tmdb:44').length,1,'one unit, never two');
}

// 4. Stale generation: the published generation moves before the stage. Nothing is written, nothing passes, the stop is recorded.
{
 const file=fresh();
 store(file,'44');
 const env=envOf(file);
 const result=await pass(file,{extra:{beforePassComplete:async args=>{
  sqlite(file,"UPDATE published_epg_authority SET generation=2 WHERE id=1");
  return owedAdmissionGate(env,{listed:[],now:real,order:generationOrder})(args);
 }}});
 assert.notEqual(result.state,'complete');
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata"),0);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_run WHERE pass_state='passed'"),0);
}

// 5. Rollover: an earlier generation left an owed unit open; an owner appears but no verified facts source exists. The unit is TRANSFERRED to the new generation (never `left_plan` from owner existence alone) and keeps the pass off `current`.
{
 const file=fresh();
 const first=await pass(file,{listed:['tmdb_10750']});
 assert.equal(first.openAtCompletion,1);
 sqlite(file,"UPDATE published_epg_authority SET generation=2 WHERE id=1");
 sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:10750',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:10750','tmdb','10750',1,0);");
 const second=await pass(file,{runId:GEN2,generation:GEN2,listed:['tmdb_10750']});
 assert.equal(second.state,'complete',JSON.stringify(second));
 assert.equal(second.openAtCompletion,1);
 assert.deepEqual(unit(file,'film:tmdb:10750').map(r=>r.state+':'+r.settled_by).sort(),['open:null','superseded:transferred']);
 assert.notEqual((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN2})).freshness,'current');
}

// 6. Sibling isolation: a Discovery movie with no verified year is recorded as owed (open coverage), and never blocks its sibling.
{
 const file=fresh();
 store(file,'44',{year:null});store(file,'88',{year:2001});
 const result=await pass(file,{});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,1);
 assert.deepEqual(unit(file,'film:tmdb:44').map(r=>r.state),['open']);
 assert.deepEqual(unit(file,'film:tmdb:88').map(r=>r.state),['settled']);
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:88'")[0].year,2001);
 assert.notEqual((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN1})).freshness,'current');
}

// 7. Systemic failure: a storage outage on the second Film stops the pass (durably, not passed); the first stays settled, the second open; the next pass finishes.
{
 const file=fresh();
 store(file,'44',{year:1944});store(file,'88',{year:2001});
 const base=d1Standin(file);
 let broken=true;
 const env={DB:new Proxy(base,{get(target,prop){
  if(prop!=='prepare')return target[prop];
  return sql=>{
   const prepared=target.prepare(sql);
   return new Proxy(prepared,{get(statement,key){
    if(key!=='bind')return statement[key];
    return (...params)=>{
     if(broken&&params.includes('film:tmdb:88')&&String(sql).includes('film_metadata')){const error=new Error('unavailable');error.code='film_person_unavailable';throw error;}
     return statement.bind(...params);
    };
   }});
  };
 }})};
 const result=await pass(file,{env});
 assert.equal(result.state,'stopped',JSON.stringify(result));
 assert.equal(result.recorded,true);
 assert.equal(rows(file,"SELECT pass_state FROM canonical_producer_run")[0].pass_state,'stopped');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_run WHERE pass_state='passed'"),0);
 assert.deepEqual(unit(file,'film:tmdb:44').map(r=>r.state),['settled']);
 assert.deepEqual(unit(file,'film:tmdb:88').map(r=>r.state),['open']);
 broken=false;
 const next=await pass(file,{env});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(next.openAtCompletion,0);
 assert.deepEqual(unit(file,'film:tmdb:88').map(r=>r.state),['settled']);
}

// 8. A pending owed unit behind more than one full page of ANOTHER run is still settled, and the other run's units are never read or changed.
{
 const file=fresh();
 store(file,'44',{year:1944});
 const env=envOf(file);
 const S=await load('canonical-producer-store.js');
 const R=await load('canonical-producer-run.js');
 const receipts=await load('canonical-receipts.js');
 const old=[];
 for(let i=0;i<260;i++){const movie=String(9000+i);old.push({source:'watchlist',raw:'tmdb_'+movie,movie,target:'film:tmdb:'+movie,sources:['watchlist']});}
 const units=[];
 for(const item of old)units.push({kind:'film_facts',id:item.target,unitDigest:await receipts.digestOf({kind:'film_facts',id:item.target,movie:item.movie})});
 units.sort((a,b)=>a.id<b.id?-1:1);
 const fingerprint=await R.planFingerprint({origin:'epg',event:'old-run',units});
 const opened=await S.openEpgRun(env,{runKey:'old-run',sourceGeneration:GEN1,fingerprint,units,at:AT});
 let run=opened.run;
 for(let i=0;i<old.length;i+=10){const handed=await H.handoffOwed(env,{run,fingerprint,items:old.slice(i,i+10),at:real()});run=handed.run;}
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE run_key='old-run' AND state='open'"),260);
 const result=await pass(file,{});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.deepEqual(unit(file,'film:tmdb:44').map(r=>r.state),['settled']);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE run_key='old-run' AND state='open'"),260);
 assert.equal(result.openAtCompletion,260);
}

// 9. The plan's own cursor survives the handoff.
{
 const file=fresh();
 store(file,'44',{year:1944});
 sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:900',1,'"+AT+"')");
 const result=await pass(file,{films:[{id:'film:tmdb:900',facts:{film:{contractVersion:1,originalTitle:'Plan film'}}}]});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(rows(file,"SELECT cursor_id FROM canonical_producer_run")[0].cursor_id,'film:tmdb:900');
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:900'"),1);
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),1);
}

// 10. P1.1: the page cap is NOT completion. Five eligible movies, two per page, one page per call: every call but the last answers partial, never complete, and the unscanned tail is reached by the continuations.
{
 const file=fresh();
 for(let i=0;i<5;i++)store(file,String(300+i),{year:1990+i});
 const seen=[];
 const {result,attempts}=await untilDone(()=>pass(file,{stage:{limit:2,maxPages:1}}),{progress:r=>seen.push(r.state)});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.ok(attempts>1,'one page per call cannot cover five movies');
 assert.ok(seen.slice(0,-1).every(state=>state==='partial'),JSON.stringify(seen));
 assert.equal(result.openAtCompletion,0);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE state='settled' AND settled_by='applied'"),5);
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata"),5);
}

// 10b. An unresolved prefix cannot starve the tail: three Watchlist movies that never get an owner come first in the order, three Discovery movies follow; two per page, one page per call.
{
 const file=fresh();
 for(const id of ['301','302','303'])store(file,'5'+id,{year:2000});
 const listed=['tmdb_1','tmdb_2','tmdb_3'];
 const {result}=await untilDone(()=>pass(file,{listed,stage:{limit:2,maxPages:1}}),{max:16});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,3);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE state='settled'"),3);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE state='open'"),3);
 assert.notEqual((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN1})).freshness,'current');
}

// 10c. Budget loss inside a chunk and inside the resume: the meter admits only a few operations per call. No call completes while work is unfinished; the continuations finish it.
{
 const file=fresh();
 for(let i=0;i<4;i++)store(file,String(400+i),{year:1970+i});
 let calls=0;
 const states=[];
 const {result}=await untilDone(()=>{let spent=0;return pass(file,{stage:{admit:op=>{calls++;spent++;return spent<=12;}}});},{max:20,progress:r=>states.push(r.state)});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.ok(states.length>1&&states.slice(0,-1).every(state=>state==='partial'),JSON.stringify(states));
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE state='settled' AND settled_by='applied'"),4);
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata"),4);
}

// 10d. A deadline inside the stage: the call yields at a durable boundary, never completes, and a later call finishes.
{
 const file=fresh();
 for(let i=0;i<4;i++)store(file,String(450+i),{year:1960+i});
 const states=[];
 const {result}=await untilDone(()=>{const base=Date.now();let ticks=0;return pass(file,{stage:{clock:()=>base+(ticks++),deadlineAt:base+7}});},{max:20,progress:r=>states.push(r.state)});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.ok(states.length>1&&states.slice(0,-1).every(state=>state==='partial'),JSON.stringify(states));
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata"),4);
}

// 10e. P1.1a: a non-owed Watchlist prefix spanning the whole page allowance (two already-owned keys, limit 2, one productive page) cannot starve the eligible key behind it.
{
 const file=fresh();
 for(const movie of ['1','2'])sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:"+movie+"',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:"+movie+"','tmdb','"+movie+"',1,0);");
 const listed=['tmdb_1','tmdb_2','tmdb_3','unresolved-lid'];
 const result=await pass(file,{listed,stage:{limit:2,maxPages:1}});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(unit(file,'film:tmdb:3')[0].state,'open','the eligible key behind the non-owed prefix is recorded in the first call');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE unit_id IN ('film:tmdb:1','film:tmdb:2')"),0);
}

// 10f. P1.1b: every effect is admitted first. A refusal between the durable handoff and the recovery writes no admission; a refusal during resume writes none either; later calls finish.
{
 const file=fresh();
 store(file,'44',{year:1944});
 let units=0;
 const refusedRecovery=await pass(file,{stage:{admit:op=>op!=='unit'||++units<2}});
 assert.equal(refusedRecovery.state,'partial',JSON.stringify(refusedRecovery));
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:44'"),0,'no admission write after the refusal');
 assert.equal(unit(file,'film:tmdb:44')[0].state,'open');
 const refusedResume=await pass(file,{stage:{admit:op=>op!=='unit'}});
 assert.equal(refusedResume.state,'partial',JSON.stringify(refusedResume));
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:44'"),0,'resume refusal writes no admission and no facts');
 const expiredLease=await pass(file,{stage:{leaseGate:()=>false}});
 assert.equal(expiredLease.state,'partial',JSON.stringify(expiredLease));
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:44'"),0);
 const done=await pass(file,{});
 assert.equal(done.state,'complete',JSON.stringify(done));
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1944);
}

// 10g. P1.2a: committed admission, then the source year changes or the source vanishes before the facts. The same-run restart (with the destructive left_plan sweep) keeps the obligation:
// no left_plan, no wrong facts, never current; restoring the source finishes it with the ORIGINAL year; no synthetic receipt.
for(const mutation of ['changed','missing']){
 const file=fresh();
 store(file,'44',{year:1986});
 const env=envOf(file);
 const picked=await H.selectOwedAdmission(env,{listed:[],limit:5});
 await pass(file,{extra:{beforePassComplete:async ({run})=>{
  const handed=await H.handoffOwed(env,{run,fingerprint:run.fingerprint,items:picked.items,at:real()});
  assert.equal((await H.recoverOwedAdmission(env,picked.items[0],{now:real()})).outcome,'admitted');
  return {stop:true,code:'producer_storage',run:handed.run};
 }}});
 const original=rows(file,"SELECT payload_json FROM discovery_admission WHERE tmdb_id='44'")[0].payload_json;
 if(mutation==='changed')sqlite(file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.year',2002) WHERE tmdb_id='44'");
 else sqlite(file,"DELETE FROM discovery_admission WHERE tmdb_id='44'");
 // Same-run restart with the destructive left_plan sweep, the pass not yet complete: the obligation is retained.
 const held=await pass(file,{stage:{admit:op=>op!=='unit'}});
 assert.equal(held.state,'partial',JSON.stringify(held));
 assert.equal(unit(file,'film:tmdb:44')[0].state,'open',mutation+': not superseded left_plan');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE state='superseded'"),0);
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),0,mutation+': no facts from a source that no longer matches');
 if(mutation==='missing'){
  sqlite(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,programme_run_id,generation,state,payload_json) VALUES ('tmdb_44','44','movie','tmdb:44','run-1',1,'current','"+original.replace(/'/g,"''")+"')");
  const healed=await pass(file,{});
  assert.equal(healed.state,'complete',JSON.stringify(healed));
  assert.equal(healed.openAtCompletion,0);
  assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1986);
  assert.equal((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN1})).freshness,'current');
 }else{
  const restart=await pass(file,{});
  assert.equal(restart.state,'complete',JSON.stringify(restart));
  assert.equal(restart.openAtCompletion,1,'a changed source stays owed: complete with open coverage, never current');
  assert.equal(unit(file,'film:tmdb:44')[0].state,'open');
  assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),0);
  assert.notEqual((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN1})).freshness,'current');
 }
 noReceipts(file);
}

// 11. More movies than one slice holds: handed off in chunks within the store's statement cap, and every unit settles once.
{
 const file=fresh();
 for(let i=0;i<25;i++)store(file,String(200+i),{year:1980+i});
 const result=await pass(file,{});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,0);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE state='settled' AND settled_by='applied'"),25);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),25);
 noReceipts(file);
}

// 12. Inside the Producer chain: the chain fence travels with env, is asserted in every batch of the stage, and the pass completes the chain in the same commit.
{
 const file=fresh();
 store(file,'44',{year:1944});
 const Chain=await load('canonical-producer-chain.js');
 const env=envOf(file);
 const launched=await Chain.launchChain(env,{programmeRunId:'p1',generation:1,at:AT,nowMs:Date.parse(AT)});
 const nonce='66666666-6666-6666-6666-666666666666';
 await Chain.claimChain(env,{programmeRunId:'p1',epoch:1,instanceId:launched.instanceId,nonce,generation:1,revision:1,at:AT,nowMs:Date.parse(AT)});
 env.producerFence={kind:'chain',programmeRunId:'p1',epoch:1,nonce,inputGeneration:1,revision:2};
 const result=await pass(file,{env});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,0);
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1944);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_chain WHERE owner_state='complete'"),1);
 const file2=fresh();
 store(file2,'44',{year:1944});
 const env2=envOf(file2);
 const launched2=await Chain.launchChain(env2,{programmeRunId:'p1',generation:1,at:AT,nowMs:Date.parse(AT)});
 await Chain.claimChain(env2,{programmeRunId:'p1',epoch:1,instanceId:launched2.instanceId,nonce,generation:1,revision:1,at:AT,nowMs:Date.parse(AT)});
 env2.producerFence={kind:'chain',programmeRunId:'p1',epoch:1,nonce:'77777777-7777-7777-7777-777777777777',inputGeneration:1,revision:2};
 const stale=await pass(file2,{env:env2});
 assert.notEqual(stale.state,'complete');
 assert.equal(n(file2,"SELECT COUNT(*) FROM film_metadata"),0);
 assert.equal(n(file2,"SELECT COUNT(*) FROM film"),0);
}

// 13. Stage disabled after owed units were recorded: nothing is stranded. The ordinary pass (no gate, no retainOwn) and the ordinary drain run; the unit of the earlier run is
// superseded `left_plan` by the existing cross-run sweep and the owed movie is, as before the switch, simply not covered.
{
 const file=fresh();
 const first=await pass(file,{listed:['tmdb_10750']});
 assert.equal(first.openAtCompletion,1);
 sqlite(file,"UPDATE published_epg_authority SET generation=2 WHERE id=1");
 const off=await pass(file,{runId:GEN2,generation:GEN2,gate:false,extra:{beforePassComplete:async()=>{const plan=await buildEpgPlan(envOf(file),{runId:GEN2,at:AT,films:[],departed:[],persons:[],credits:[],personRows:[]});const drained=await drainEpgReceipts(envOf(file),plan,undefined,()=>true);return drained?.yield?{yield:true}:undefined;}}});
 assert.equal(off.state,'complete',JSON.stringify(off));
 assert.equal(off.openAtCompletion,0);
 assert.equal(unit(file,'film:tmdb:10750')[0].state,'superseded');
 noReceipts(file);
}

// The documented real meter: recognised operations only (an unknown one costs Infinity and is never admitted), spent cost accumulated per instance.
const {operationCost,admitOperation}=await load('canonical-producer-fence.js');
const realMeter=({base=0}={})=>{let spent=base;const asked=new Set();return {asked,admit:(op,detail)=>{asked.add(op);const cost=operationCost(op,detail);assert.ok(Number.isFinite(cost),'the stage asked the real meter for an unrecognised operation: '+op);const ok=admitOperation({spentCalls:spent,spentStatements:spent,cost});if(ok)spent+=cost;return ok;}};};

// 15. P1.1b: the real meter. A long owned prefix costs one read, and every operation the stage asks for is recognised; repeated instances with a finite allowance make bounded progress.
{
 const file=fresh();
 const listed=[];
 for(let i=1;i<=60;i++){const movie=String(7000+i);listed.push('tmdb_'+movie);sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:"+movie+"',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:"+movie+"','tmdb','"+movie+"',1,0);");}
 listed.push('tmdb_9001','tmdb_9002');
 const asked=new Set();
 const {result,attempts}=await untilDone(()=>{const meter=realMeter({base:3500});const r=pass(file,{listed,stage:{limit:2,maxPages:1,admit:meter.admit}});return r.then(x=>{for(const op of meter.asked)asked.add(op);return x;});},{max:12});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,2,'the two eligible Watchlist keys behind 60 owned keys are recorded');
 assert.ok(attempts<=6,'bounded progress, got '+attempts);
 assert.ok([...asked].every(op=>Number.isFinite(operationCost(op,{kind:'film_facts',credits:0}))));
}
{
 const file=fresh();
 for(let i=0;i<4;i++)store(file,String(600+i),{year:1950+i});
 const {result}=await untilDone(()=>{const meter=realMeter({base:3500});return pass(file,{stage:{admit:meter.admit}});},{max:30});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata"),4);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE state='settled' AND settled_by='applied'"),4);
}

// 16. P1.2b: cross-generation no-loss. An admission already committed, no facts, a Discovery-only source: the new generation transfers the unit (old `transferred`), writes the facts
// under the current fence once, and completes current. A changed year binds the CURRENT year (never the stale one); a departed source is retired `source_exit`; a plan that covers the
// movie takes over (`newer_run`) with no duplicate facts; a lost reply on the transfer commit recovers.
async function rolled({year=1986,mutate=null,films=[],hook=null}={}){
 const file=fresh();
 store(file,'44',{year});
 const env=envOf(file);
 const picked=await H.selectOwedAdmission(env,{listed:[],limit:5});
 await pass(file,{extra:{beforePassComplete:async ({run})=>{
  const handed=await H.handoffOwed(env,{run,fingerprint:run.fingerprint,items:picked.items,at:real()});
  assert.equal((await H.recoverOwedAdmission(env,picked.items[0],{now:real()})).outcome,'admitted');
  return {stop:true,code:'producer_storage',run:handed.run};
 }}});
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),0);
 if(mutate)sqlite(file,mutate);
 sqlite(file,"UPDATE published_epg_authority SET generation=2 WHERE id=1");
 return {file,env};
}
{
 const {file}=await rolled();
 const next=await pass(file,{runId:GEN2,generation:GEN2});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(next.openAtCompletion,0);
 assert.deepEqual(rows(file,"SELECT state,settled_by FROM canonical_producer_unit_result WHERE run_key='epg:p1:1'").map(r=>r.state+':'+r.settled_by),['superseded:transferred']);
 assert.deepEqual(rows(file,"SELECT state,settled_by FROM canonical_producer_unit_result WHERE run_key='epg:p1:2'").map(r=>r.state+':'+r.settled_by),['settled:applied']);
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1986);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),1);
 assert.equal((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN2})).freshness,'current');
 noReceipts(file);
}
{
 const {file}=await rolled({mutate:"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.year',2002) WHERE tmdb_id='44'"});
 const next=await pass(file,{runId:GEN2,generation:GEN2});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,2002,'the successor binds the current verified year, never a stale one');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),1);
}
{
 // No authoritative departure witness exists: a vanished source never retires the obligation. It is carried into the current run as visible open coverage, writes nothing,
 // and keeps the pass off `current`; a source that REAPPEARS (a race, a temporary absence) then finishes the original work.
 const {file}=await rolled({mutate:"DELETE FROM discovery_admission WHERE tmdb_id='44'"});
 const original=JSON.stringify({id:'tmdb_44',tmdbId:'44',canonicalIdentity:'tmdb:44',title:'Title 44',year:1986});
 const next=await pass(file,{runId:GEN2,generation:GEN2});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(next.openAtCompletion,1);
 assert.equal(rows(file,"SELECT settled_by FROM canonical_producer_unit_result WHERE run_key='epg:p1:1'")[0].settled_by,'transferred');
 assert.equal(unit(file,'film:tmdb:44').filter(r=>r.state==='open').length,1);
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),0,'nothing is written for a vanished source');
 assert.notEqual((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN2})).freshness,'current');
 sqlite(file,"UPDATE published_epg_authority SET generation=3 WHERE id=1");
 sqlite(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,programme_run_id,generation,state,payload_json) VALUES ('tmdb_44','44','movie','tmdb:44','run-1',1,'current','"+original+"')");
 const again=await pass(file,{runId:'p1:3',generation:'p1:3'});
 assert.equal(again.state,'complete',JSON.stringify(again));
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1986);
 assert.equal(again.openAtCompletion,0);
}
{
 const {file}=await rolled();
 const next=await pass(file,{runId:GEN2,generation:GEN2,films:[{id:'film:tmdb:44',facts:{film:{contractVersion:1,originalTitle:'Plan film'}}}]});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(rows(file,"SELECT settled_by FROM canonical_producer_unit_result WHERE run_key='epg:p1:1'")[0].settled_by,'newer_run');
 assert.deepEqual(rows(file,"SELECT state,settled_by FROM canonical_producer_unit_result WHERE run_key='epg:p1:2'").map(r=>r.state),[],'the ordinary plan unit applied; no owed successor remains');
 assert.equal(next.openAtCompletion,0);
 assert.equal(next.counts.applied+next.counts.noop,1,'the plan unit covers the movie exactly once');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),0,'no duplicate facts write from an owed successor');
}
{
 const {file}=await rolled();
 let lost=false;
 const env={DB:d1Standin(file,{onBatch:async statements=>{const hit=statements.some(item=>/INSERT INTO canonical_producer_unit_result/.test(item.text))&&statements.some(item=>/UPDATE canonical_producer_run SET cursor_kind/.test(item.text));if(hit&&!lost&&!statements.some(item=>/canonical_producer_run \(/.test(item.text))){lost=true;sqlite(file,statements.map(item=>item.text).join(';\n'));throw new Error('reply lost after the transfer');}}})};
 const first=await pass(file,{env,runId:GEN2,generation:GEN2});
 assert.equal(lost,true);
 assert.notEqual(first.state,'complete',JSON.stringify(first));
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE run_key='epg:p1:1' AND state='open'"),1,'the old unit is not retired before the transfer is acknowledged');
 const next=await pass(file,{runId:GEN2,generation:GEN2});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE run_key='epg:p1:2'"),1,'one successor unit');
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied'"),1);
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1986);
}
{
 // stale fence: the generation moves again before the stage; nothing is transferred or written.
 const {file,env}=await rolled();
 const result=await pass(file,{runId:GEN2,generation:GEN2,extra:{beforePassComplete:async args=>{
  sqlite(file,"UPDATE published_epg_authority SET generation=3 WHERE id=1");
  return owedAdmissionGate(env,{listed:[],now:real,order:generationOrder})(args);
 }}});
 assert.notEqual(result.state,'complete');
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),0);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE run_key='epg:p1:1' AND state='open'"),1);
}
// A refused classification never disposes of a unit: with the meter refusing, the sweep keeps the earlier unit live.
{
 const {file}=await rolled();
 const refused=await pass(file,{runId:GEN2,generation:GEN2,stage:{admit:()=>false}});
 assert.notEqual(refused.state,'complete',JSON.stringify(refused));
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE run_key='epg:p1:1' AND state='open'"),1);
}

// 17. P1.1c: a refused movie-shaped prefix (untrusted claims, redirects) longer than the finite read allowance cannot starve an eligible Watchlist key behind it.
{
 const file=fresh();
 const listed=[];
 for(let i=1;i<=60;i++){
  const movie=String(8000+i);listed.push('tmdb_'+movie);
  sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:other-"+movie+"',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:other-"+movie+"','tmdb','"+movie+"',0,0);");
 }
 for(let i=61;i<=80;i++){
  const movie=String(8000+i);listed.push('tmdb_'+movie);
  sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:redir-"+movie+"',1,'"+AT+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:"+movie+"','film:redir-"+movie+"','"+AT+"');");
 }
 listed.push('tmdb_9101','tmdb_9102');
 const {result}=await untilDone(()=>{const meter=realMeter({base:3500});return pass(file,{listed,stage:{limit:2,maxPages:1,admit:meter.admit}});},{max:8});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,2);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE unit_id IN ('film:tmdb:9101','film:tmdb:9102')"),2);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE unit_id LIKE 'film:tmdb:80%'"),0,'a refused identity is isolated, never a bogus owed unit');
}

// 18. Observed spend. The stage's real D1 statements per call (counted at the stand-in) stay below the cost the real meter admitted for it; this is the ceiling the stand-in measures,
// not a production measurement.
{
 const file=fresh();
 for(let i=0;i<6;i++)store(file,String(700+i),{year:1960+i});
 const base=d1Standin(file);
 let statements=0;
 const counted={DB:new Proxy(base,{get(target,prop){
  if(prop==='prepare')return sql=>{statements++;return target.prepare(sql);};
  return target[prop];
 }})};
 const meter=realMeter({base:3500});
 let admittedCost=0;
 const admit=(op,detail)=>{const ok=meter.admit(op,detail);if(ok)admittedCost+=operationCost(op,detail);return ok;};
 let measured=null;
 await pass(file,{env:counted,stage:{admit},extra:{beforePassComplete:async args=>{
  const before=statements;
  const answer=await owedAdmissionGate(counted,{listed:[],now:real,order:generationOrder,admit})(args);
  measured={statements:statements-before,admittedCost};
  return answer;
 }}});
 assert.ok(measured&&measured.statements>0);
 assert.ok(measured.statements<=measured.admittedCost,'observed statements '+measured.statements+' exceed the admitted cost '+measured.admittedCost);
}

// 19. The retirement of a transferred unit asserts the durable successor in the same CAS batch: without it the old unit stays live.
{
 const {file,env}=await rolled();
 const S=await load('canonical-producer-store.js');
 const old=rows(file,"SELECT * FROM canonical_producer_unit_result WHERE run_key='epg:p1:1'")[0];
 let refused=false;
 try{await S.settleResult(env,{row:old,state:'superseded',settledBy:'transferred',at:real(),asserts:[S.successorCoverageGuard('epg:p1:2','film:tmdb:44')]});}catch{refused=true;}
 assert.equal(refused,true,'no successor held: the retirement batch is refused');
 assert.equal(rows(file,"SELECT state FROM canonical_producer_unit_result WHERE run_key='epg:p1:1'")[0].state,'open');
}

// 20. P1.2d: a transferred obligation keeps its ORIGINAL source kind. (a) Discovery vanishes and a matching persisted Ratings admission exists, but the movie is not listed: no alternate
// source is accepted, no facts, still owed. (b) The Discovery row reappears inside the SAME successor generation: the obligation finishes without another rollover.
{
 const {file}=await rolled({mutate:"DELETE FROM discovery_admission WHERE tmdb_id='44'; INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:44','44','lb','"+'a'.repeat(64)+"','Title 44',1999,'rk44','tmdb_44','"+AT+"','rq44','"+AT+"')"});
 const next=await pass(file,{runId:GEN2,generation:GEN2});
 assert.equal(next.state,'complete',JSON.stringify(next));
 assert.equal(next.openAtCompletion,1,'a persisted Ratings admission is not the original source');
 assert.equal(n(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='film:tmdb:44'"),0);
 assert.notEqual((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN2})).freshness,'current');
}
{
 const {file}=await rolled({mutate:"DELETE FROM discovery_admission WHERE tmdb_id='44'"});
 const original=JSON.stringify({id:'tmdb_44',tmdbId:'44',canonicalIdentity:'tmdb:44',title:'Title 44',year:1986});
 let units=0;
 // the successor generation's first pass transfers (one admitted unit) and then runs out of budget: the run stays open, in the SAME generation.
 const held=await pass(file,{runId:GEN2,generation:GEN2,stage:{admit:op=>op!=='unit'||++units<2}});
 assert.equal(held.state,'partial',JSON.stringify(held));
 assert.equal(unit(file,'film:tmdb:44').filter(r=>r.state==='open').length,1);
 sqlite(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,programme_run_id,generation,state,payload_json) VALUES ('tmdb_44','44','movie','tmdb:44','run-1',1,'current','"+original+"')");
 const done=await pass(file,{runId:GEN2,generation:GEN2});
 assert.equal(done.state,'complete',JSON.stringify(done));
 assert.equal(done.openAtCompletion,0);
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1986);
 assert.equal((await readCanonicalFreshness(envOf(file),{publishedGeneration:GEN2})).freshness,'current');
}

// 21. AIR-975 ordinary-plan-to-owed through the real applyEpgUnits requireExisting option (not a test-only applier). Listed missing-owner: ordinary refusal, durable owed, original facts, settle once. Sibling with a Film stays ordinary. Unresolved raw lid is not a unit.
{
 const file=fresh();
 store(file,'44',{year:1944});
 sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:22',1,'"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:22','tmdb','22',1,0);");
 const facts=title=>({film:{contractVersion:1,originalTitle:title}});
 const options={
  listed:['tmdb_44','tmdb_22','unresolved-lid'],
  films:[{id:'film:tmdb:22',facts:facts('Plan 22')},{id:'film:tmdb:44',facts:facts('Plan 44')}],
  extra:{applyOptions:{requireExisting:true}},
 };
 const result=await untilPlanDone(file,options);
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(rows(file,"SELECT year FROM film_metadata WHERE film_id='film:tmdb:44'")[0].year,1944);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE operation='film_facts' AND state='applied' AND target_id='film:tmdb:44'"),1);
 const owed=rows(file,"SELECT * FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:44' AND state='settled'")[0];
 assert.equal(await H.isOwedUnit(envOf(file),owed),true);
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:22'"),1);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:22' AND code='film_person_precondition'"),0);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result WHERE unit_id='unresolved-lid'"),0);
 noReceipts(file);
}
{
 const file=fresh();
 const result=await untilPlanDone(file,{films:[{id:'film:tmdb:900',facts:{film:{contractVersion:1,originalTitle:'EPG only'}}}],extra:{applyOptions:{requireExisting:true}}});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:900'"),0);
 const epgOnly=rows(file,"SELECT * FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:900' ORDER BY pass_no DESC")[0];
 assert.equal(epgOnly.code,'film_person_precondition');
 assert.equal(await H.isOwedUnit(envOf(file),epgOnly),false,'EPG-only ownerless stays an ordinary refusal');
}
{
 const file=fresh();
 const result=await untilPlanDone(file,{listed:['tmdb_10750'],films:[{id:'film:tmdb:10750',facts:{film:{contractVersion:1,originalTitle:'Listed'}}}],extra:{applyOptions:{requireExisting:true}}});
 assert.equal(result.state,'complete',JSON.stringify(result));
 assert.equal(result.openAtCompletion,1);
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:10750'"),0);
 const row=rows(file,"SELECT * FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:10750' AND state='open'")[0];
 assert.equal(await H.isOwedUnit(envOf(file),row),true,'listed missing-owner ordinary refusal becomes the owed unit');
 noReceipts(file);
}

// 22. Retry: owed units are dispatched (beforeDue) before ordinary due, and retainOwn prevents supersede of an owed unit that is outside the current plan. Live retryEpgProducerResultsFenced passes these.
{
 const file=fresh();
 const first=await untilPlanDone(file,{listed:['tmdb_10750'],films:[{id:'film:tmdb:10750',facts:{film:{contractVersion:1,originalTitle:'Listed'}}}],extra:{applyOptions:{requireExisting:true}}});
 assert.equal(first.openAtCompletion,1);
 sqlite(file,"UPDATE canonical_producer_unit_result SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE unit_id='film:tmdb:10750' AND state='open'");
 const env=envOf(file);
 const retryParams={runId:GEN1,at:real(),films:[],departed:[],persons:[],credits:[],personRows:[],limit:10,sliceDeadlineMs:60000,prerequisites:async()=>({}),reconcile:false,now:real,sourceGeneration:GEN1};
 const bare=await retryEpgProducerResults(env,retryParams);
 assert.equal(bare.counts.superseded,1,'without retainOwn an owed unit outside the plan is left_plan');
 const dropped=rows(file,"SELECT state,settled_by FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:10750' ORDER BY pass_no DESC")[0];
 assert.equal(dropped.state,'superseded');
 assert.equal(dropped.settled_by,'left_plan');
}
{
 const file=fresh();
 await untilPlanDone(file,{listed:['tmdb_10750'],films:[{id:'film:tmdb:10750',facts:{film:{contractVersion:1,originalTitle:'Listed'}}}],extra:{applyOptions:{requireExisting:true}}});
 sqlite(file,"UPDATE canonical_producer_unit_result SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE unit_id='film:tmdb:10750' AND state='open'");
 const env=envOf(file);
 const order=[];
 const bindings=owedRetryBindings(env,{listed:['tmdb_10750'],now:real,order:generationOrder});
 const beforeDue=async args=>{order.push('stage');return bindings.beforeDue(args);};
 const retainOwn=async row=>{order.push('retain');return bindings.retainOwn(row);};
 const kept=await retryEpgProducerResults(env,{runId:GEN1,at:real(),films:[],departed:[],persons:[],credits:[],personRows:[],limit:10,sliceDeadlineMs:60000,prerequisites:async()=>({}),reconcile:false,now:real,sourceGeneration:GEN1,beforeDue,retainOwn});
 assert.equal(order[0],'stage','owed stage runs before ordinary due');
 assert.equal(kept.counts.superseded,0,'retry does not supersede an owed unit outside its plan');
 const live=rows(file,"SELECT * FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:10750' AND state='open'")[0];
 assert.equal(live.state,'open');
 assert.equal(await H.isOwedUnit(env,live),true);
}
{
 const file=fresh();
 await untilPlanDone(file,{listed:['tmdb_10750'],films:[{id:'film:tmdb:10750',facts:{film:{contractVersion:1,originalTitle:'Listed'}}}],extra:{applyOptions:{requireExisting:true}}});
 sqlite(file,"UPDATE canonical_producer_unit_result SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE unit_id='film:tmdb:10750' AND state='open'");
 const kept=await retryEpgProducerResultsFenced(envOf(file),{runId:GEN1,at:real(),films:[],departed:[],persons:[],credits:[],personRows:[],limit:10,sliceDeadlineMs:60000,prerequisites:async()=>({}),reconcile:false,now:real});
 assert.equal(kept.state,'done',JSON.stringify(kept));
 assert.equal(kept.counts.superseded,0,'live fenced retry does not supersede an owed unit outside its plan');
 const live=rows(file,"SELECT * FROM canonical_producer_unit_result WHERE unit_id='film:tmdb:10750' AND state='open'")[0];
 assert.equal(await H.isOwedUnit(envOf(file),live),true);
}

// 14. Live: the Worker, Discovery sweep and driver still do not import the stage or the handoff; the workflow does, and fenced retry stamps the owed bindings. The pass without the gate is unchanged.
for(const name of ['worker.js','canonical-discovery-admission-producer.js','canonical-producer-driver.js']){
 const text=fs.readFileSync('src/'+name,'utf8');
 assert.equal(text.includes('canonical-producer-owed-stage'),false,name);
 assert.equal(text.includes('canonical-producer-admission-handoff'),false,name);
}
{
 const text=fs.readFileSync('src/canonical-producer-workflow.js','utf8');
 assert.equal(text.includes("from './canonical-producer-owed-stage.js'"),true);
 assert.equal(text.includes('composeOwedPass(scoped'),true);
 assert.equal(text.includes('owedRetryBindings'),true);
 assert.equal(text.includes('applyOptions:{requireExisting:true}'),true);
 assert.equal(text.includes('canonical-producer-admission-handoff'),false,'workflow imports the stage, not the handoff');
}
{
 const fenced=retryEpgProducerResultsFenced.toString();
 assert.equal(fenced.includes('beforeDue'),true);
 assert.equal(fenced.includes('retainOwn'),true);
 assert.equal(fenced.includes('requireExisting'),true);
}
{
 const build=fs.readFileSync('build.mjs','utf8');
 assert.equal(build.includes("scopedImports('src/canonical-producer-owed-stage.js','CanonicalProducerOwedStage'"),true);
 assert.equal(build.includes("scopedImports('src/canonical-producer-admission-handoff.js','CanonicalProducerAdmissionHandoff'"),true);
 assert.equal(build.includes('CanonicalProducerOwedStage.composeOwedPass'),true);
}
{
 assert.deepEqual(watchlistSourceIds({films:[{id:'tmdb_1'},{id:'lid-x'}]},[]),['tmdb_1','lid-x']);
}
{
 const file=fresh();
 store(file,'44');
 const result=await pass(file,{gate:false});
 assert.equal(result.state,'complete');
 assert.equal(n(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:44'"),0);
 assert.equal(n(file,"SELECT COUNT(*) FROM canonical_producer_unit_result"),0);
}
console.log('canonical-producer-owed-integration: ok');
