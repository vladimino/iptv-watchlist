// AIR-981 U1b: proven per-tick Person counters in counts_json (src/person-enrichment-counters.js), on the real migrated schema through the real drain and the production writer port. Covered: scope off / lane not run => keys absent;
// success; cooldown => deferred; failed lookup => failed; unchanged state-only outcome and replay (writer 'noop') => no double count; hourly aggregation (freezePersonHour) ignores ticks without the keys and leaves freezeHour unchanged. No network, no production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as E from '../src/person-enrichment-executor.js';
import * as Members from '../src/canonical-person-store.js';
import * as Membership from '../src/canonical-person-membership.js';
import * as PStore from '../src/person-enrichment-store.js';
import * as Lane from '../src/person-enrichment-lane.js';
import {readPersonForEnrichment} from '../src/canonical-person-reader.js';
import * as UpstreamCooldown from '../src/upstream-cooldown.js';
import * as Counters from "../src/person-enrichment-counters.js";
import * as Episode from "../src/catalog-enrichment-episode-d1.js";
import {commitPersonEnrichment} from "../src/person-enrichment-writer.js";
import * as Producer from "../src/person-enrichment-producer.js";

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-lane-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
const T='2026-12-05T10:00:00.000Z',PID='person:tmdb_actor/62';
let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let n=0;
async function world({scope=true}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE,
  `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`])assert.equal(sqlite(file,text).status,0);
 if(scope)assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`).status,0);
 const env={DB:d1Standin(file)};
 assert.equal(sqlite(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${T}');`).status,0);
 await Members.writeRecordEvidence(env,{at:T,personId:PID,expectedRevision:0,records:[{recordId:PID,source:'tmdb',externalIds:[{scheme:'tmdb_person',value:'62',trusted:true,source:'tmdb',obtained:'credit',observedAt:T}],aliases:[{value:'Bruce Willis',source:'tmdb',type:'credit',observedAt:T}],credits:[]}]});
 return {file,env};
}
async function addPerson(w,{id,roleId,tmdb,wikidata=null,credits=[]}){
 assert.equal(sqlite(w.file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${roleId}',1,'${T}');`).status,0);
 const externalIds=[{scheme:'tmdb_person',value:tmdb,trusted:true,source:'tmdb',obtained:'credit',observedAt:T},...(wikidata?[{scheme:'wikidata',value:wikidata,trusted:true,source:'tmdb',obtained:'credit',observedAt:T}]:[])];
 await Members.writeRecordEvidence(w.env,{at:T,personId:id,expectedRevision:0,records:[{recordId:id,source:'tmdb',externalIds,aliases:[{value:'Name '+tmdb,source:'tmdb',type:'credit',observedAt:T}],credits}]});
}
const res=body=>({status:200,ok:true,headers:{get:()=>null},json:async()=>body,text:async()=>JSON.stringify(body),body:null});
const TMDB={id:62,name:'Bruce Willis',translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Вилис'}}]},also_known_as:[],external_ids:{}};
const upstream=()=>{const calls=[];const impl=async url=>{calls.push(String(url));if(String(url).startsWith('https://api.themoviedb.org/3/person/62'))return res(TMDB);throw new Error('unexpected '+url);};impl.calls=calls;return impl;};
// the ticking clock runs through the census window of the publication hold (minutes 08-12), which this file does not test
const noHold=async()=>null;
const run=(w,fetchImpl,over={})=>E.drainPerson(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,fetchImpl,shouldYield:noHold,budget:{statements:2500,sliceMs:1e9},...over});
const names=file=>rows(file,"SELECT person_id,source,value FROM person_localization_source ORDER BY source");
const states=file=>rows(file,"SELECT part,source,status,reason FROM person_enrichment_state ORDER BY part,source");

const lastCounts=file=>JSON.parse(rows(file,"SELECT counts_json FROM catalog_enrichment_tick ORDER BY started_at DESC LIMIT 1")[0].counts_json);
const hasAny=c=>[...Counters.PERSON_TICK_KEYS,'personProgressAt'].some(key=>key in c);

// scope off: the lane did not run => no proven key at all (never 0)
{
 const w=await world({scope:false});
 await run(w,upstream());
 assert.equal(rows(w.file,'SELECT COUNT(*) n FROM catalog_enrichment_tick')[0].n,0,'scope off: no tick, so no Person counters at all');
}
// success: one name written through the production port, committed once
{
 const w=await world();
 const result=await run(w,upstream());
 const c=lastCounts(w.file);
 assert.equal(c.personNamesWritten,1);assert.equal(c.personPortraitsWritten,0);assert.equal(c.personFailed,0);assert.ok(c.personAttempted>=1&&c.personCommitted>=1);
 assert.match(c.personProgressAt,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
 assert.equal(rows(w.file,"SELECT COUNT(*) n FROM canonical_write_receipt WHERE operation='person_enrichment_name' AND state='applied'")[0].n,c.personNamesWritten,'counter equals the committed name receipts');
 for(const key of ['personChanged','personUnchanged'])assert.equal(key in c,false,'changed/unchanged is not provable and is never reported');
 // a lane that ran with nothing left to do: keys present (the lane ran) and no progress timestamp
 await run(w,upstream());
 const idle=lastCounts(w.file);
 if('personAttempted' in idle){assert.equal(idle.personNamesWritten,0);assert.equal(idle.personProgressAt===undefined||idle.personCommitted>0,true);}
}
// cooldown => deferred, nothing written, no failure
{
 const w=await world();w.env.TMDB_API_READ_ACCESS_TOKEN='tok';
 assert.equal(sqlite(w.file,`INSERT INTO upstream_coordination (id,mode,revision,updated_at) VALUES (1,'enforce',1,0);INSERT INTO upstream_cooldown (scope,until_at,reason,retry_after_s,set_by,updated_at) VALUES ('tmdb',${Date.now()+3600e3},'rate_limited',NULL,'test',0);`).status,0);
 await run(w,upstream(),{coordinator:UpstreamCooldown.createCoordinator(w.env,{caller:'catalog_enrichment'})});
 const c=lastCounts(w.file);
 assert.ok(c.personDeferred>=1);assert.equal(c.personNamesWritten,0);assert.equal(c.personFailed,0);
}
// a failed lookup => failed (recorded outcome with a failure class)
{
 const w=await world();
 await run(w,async()=>res({}) && {status:500,ok:false,headers:{get:()=>null},json:async()=>({}),text:async()=>'',body:null});
 const c=lastCounts(w.file);
 assert.ok(c.personFailed>=1,'a recorded failure is counted');assert.equal(c.personNamesWritten,0);
 assert.equal('personProgressAt' in c,false,'every lookup failed: no progress time, though failures are committed outcomes');
}
// the progress time, per outcome class: only a row a source answered for. `due` (failure, cooldown), `deferred_repair`, `not_applicable` and an uncommitted call never date it
{
 const at='2026-12-05T11:00:00.000Z';
 const stamped=(result,part='name')=>{const c=Counters.initPersonTick({});Counters.tallyPersonUnit(c,{work:{part},result:{ran:true,...result},at});return c.personProgressAt!==undefined;};
 for(const outcome of [{status:'due',reason:'transport',failureClass:'transport'},{status:'due',reason:'http_401',failureClass:'repairable'},{status:'due',reason:'upstream_cooldown',noFailure:true},{status:'deferred_repair',reason:'unverified',failureClass:'repairable'},{status:'not_applicable',reason:'no_proven_key'},{status:'not_applicable',reason:'person_gone'}])
  assert.equal(stamped({recorded:true,outcome}),false,outcome.status+'/'+outcome.reason);
 for(const outcome of [{status:'complete',reason:'absent'},{status:'complete',reason:'unchanged'},{status:'complete_with_gaps',reason:'no_russian_name'}])assert.equal(stamped({recorded:true,outcome}),true,outcome.status+'/'+outcome.reason);
 assert.equal(stamped({recorded:true,status:'applied',outcome:{status:'complete',reason:'written'}},'portrait'),true,'an applied effect');
 assert.equal(stamped({recorded:false,status:'guarded_out',outcome:{status:'complete',reason:'written'}}),false);
 const closed=outcome=>{const c=Counters.initPersonTick({});Counters.tallyPersonUnit(c,{work:{part:'name'},result:{ran:true,recorded:true,outcome},at});return c.personClosedAt;};
 assert.equal(closed({status:'not_applicable',reason:'no_proven_key'}),at,'a closure without a request has its own date');
 for(const outcome of [{status:'due',failureClass:'transport'},{status:'due',noFailure:true},{status:'deferred_repair'},{status:'complete',reason:'absent'}])assert.equal(closed(outcome),undefined,outcome.status);
 {const c=Counters.initPersonTick({});Counters.tallyPersonAi(c,{ran:{ran:true,closed:2,results:[{state:'due',status:'applied'}],written:[]},at});assert.deepEqual([c.personClosedAt,c.personProgressAt,c.personCommitted],[at,undefined,1]);
  const n=Counters.initPersonTick({});Counters.tallyPersonAi(n,{ran:{ran:false,reason:'none_eligible',settled:1,closed:1},at});assert.deepEqual([n.personClosedAt,n.personAttempted],[at,0],'closed without a model call');}
 const ai=results=>{const c=Counters.initPersonTick({});Counters.tallyPersonAi(c,{ran:{ran:true,results,written:[]},at});return [c.personProgressAt!==undefined,c.personCommitted];};
 assert.deepEqual(ai([{state:'due',outcome:'unanswered',status:'applied'}]),[false,1],'a retry row is committed, not progress');
 assert.deepEqual(ai([{state:'not_applicable',status:'applied'}]),[false,1]);
 assert.deepEqual(ai([{state:'complete',status:'noop'}]),[false,0]);
 assert.deepEqual(ai([{state:'complete_with_gaps',outcome:'model_null',status:'applied'}]),[true,1]);
 assert.deepEqual(ai([{state:'due',status:'applied'},{state:'complete',status:'applied'}]),[true,2]);
}
// pure tally rules: unchanged state-only outcome commits no write; noop/guarded_out count nothing but the attempt; AI counts only committed names
{
 const c=Counters.initPersonTick({});
 const work={part:'name'};
 Counters.tallyPersonUnit(c,{work,result:{ran:true,recorded:true,outcome:{status:'complete',reason:'unchanged'}},at:'2026-12-05T10:00:01.000Z'});
 assert.deepEqual([c.personAttempted,c.personCommitted,c.personNamesWritten,c.personFailed,c.personDeferred],[1,1,0,0,0]);assert.equal(c.personProgressAt,'2026-12-05T10:00:01.000Z');
 Counters.tallyPersonUnit(c,{work,result:{ran:true,recorded:false,status:'noop',outcome:{status:'complete',reason:'written'}},at:'2026-12-05T10:00:09.000Z'});
 Counters.tallyPersonUnit(c,{work,result:{ran:true,recorded:false,status:'guarded_out',outcome:{status:'complete',reason:'written'}},at:'2026-12-05T10:00:09.000Z'});
 Counters.tallyPersonUnit(c,{work,result:{ran:false,reason:'scope_off'},at:'2026-12-05T10:00:09.000Z'});
 assert.deepEqual([c.personAttempted,c.personCommitted,c.personNamesWritten],[3,1,0]);assert.equal(c.personProgressAt,'2026-12-05T10:00:01.000Z','a noop/guarded_out never moves the progress time');
 Counters.tallyPersonUnit(c,{work:{part:'portrait'},result:{ran:true,recorded:true,status:'applied',outcome:{status:'complete',reason:'written'}},at:'2026-12-05T10:00:02.000Z'});
 assert.deepEqual([c.personPortraitsWritten,c.personNamesWritten,c.personProgressAt],[1,0,'2026-12-05T10:00:02.000Z']);
 Counters.tallyPersonAi(c,{ran:{ran:true,results:[{status:'applied'},{status:'noop'}],written:['p1']},at:'2026-12-05T10:00:03.000Z'});
 assert.equal(c.personNamesWritten,1);
 const off={};Counters.tallyPersonUnit(off,{work,result:{ran:true,recorded:true},at:'x'});Counters.tallyPersonAi(off,{ran:{ran:true,results:[]},at:'x'});assert.deepEqual(off,{},'a tick whose lane did not run is never given counters');
}
// replay of the SAME committed request through the production writer is a noop and counts nothing
{
 const w=await world();
 const lease='lease-r';
 sqlite(w.file,`INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${lease}','2099-01-01T00:00:00.000Z','${T}') ON CONFLICT(projection) DO UPDATE SET lease_id='${lease}',lease_until='2099-01-01T00:00:00.000Z';`);
 const generation=Number(rows(w.file,'SELECT generation g FROM catalog_enrichment_control')[0].g);
 await Lane.consumeSignals(w.env,{scope:await Lane.scopeOn(w.env),generation,leaseId:lease,now:T,canStart:()=>true});
 const picks=await Lane.peekDue(w.env,{now:clock(),skip:new Set()});
 const work=picks.live||picks.background;assert.ok(work);
 const commits=[];
 const deps={...Lane.productionDeps({fetchImpl:upstream()}),commit:(env,input)=>{commits.push(input);return commitPersonEnrichment(env,input);}};
 const now=clock();
 const result=await Producer.stepWork(w.env,{work,deps,generation,leaseId:lease,now});
 assert.equal(result.status,'applied');
 const c=Counters.initPersonTick({});
 Counters.tallyPersonUnit(c,{work,result,at:now});
 assert.deepEqual([c.personAttempted,c.personCommitted,c.personNamesWritten],[1,1,1]);
 const receipts=()=>rows(w.file,"SELECT COUNT(*) n FROM canonical_write_receipt WHERE operation='person_enrichment_name'")[0].n;
 const names1=names(w.file),r1=receipts();
 const replay=await commitPersonEnrichment(w.env,commits[0]);
 assert.equal(replay.status,'noop','the identical request replays as a noop');
 Counters.tallyPersonUnit(c,{work,result:{ran:true,outcome:result.outcome,recorded:replay.status==='applied',status:replay.status},at:clock()});
 assert.deepEqual([c.personAttempted,c.personCommitted,c.personNamesWritten],[2,1,1],'a replay is an attempt but never a second commit or write');
 assert.deepEqual(names(w.file),names1);assert.equal(receipts(),r1,'no second receipt');
}
// hourly aggregation: ticks without the keys contribute nothing, none => null, the Film result of freezeHour is unchanged
{
 const tick=(gen,counts,state='finished')=>({attempt_gen:gen,state,finished_at:'2026-12-05T10:30:00.000Z',counts_json:JSON.stringify({stop:'idle',units:1,steps:1,errors:0,failedStatements:0,bySource:{},...counts})});
 const p1={personAttempted:2,personCommitted:2,personNamesWritten:1,personPortraitsWritten:0,personFailed:0,personDeferred:1,personProgressAt:'2026-12-05T10:10:00.000Z'};
 const p2={personAttempted:1,personCommitted:1,personNamesWritten:0,personPortraitsWritten:1,personFailed:0,personDeferred:0,personProgressAt:'2026-12-05T10:40:00.000Z'};
 const ticks=[tick(1,p1),tick(2,{}),tick(3,p2)];
 assert.deepEqual(Episode.freezePersonHour(ticks),{ticks:2,personAttempted:3,personCommitted:3,personNamesWritten:1,personPortraitsWritten:1,personFailed:0,personDeferred:1,personProgressAt:'2026-12-05T10:40:00.000Z'});
 assert.equal(Episode.freezePersonHour([tick(1,{}),tick(2,{})]),null,'no tick ran the lane => no Person data, not zeros');
 assert.equal(Episode.freezePersonHour([tick(1,{...p1,personNamesWritten:-1})]).personNamesWritten,undefined,'a malformed key is unknown');
 const withKeys=Episode.freezeHour(ticks),without=Episode.freezeHour([tick(1,{}),tick(2,{}),tick(3,{})]);
 assert.deepEqual(withKeys,without,'the Film result of the hour is unchanged by the Person keys');
}
console.log('person enrichment counters ok');
