// AIR-720: the D1 HTTP stand-in of the Events staging operators, against a fake Cloudflare endpoint backed by scratch SQLite (no network). Real bound parameters, a hard budget enforced BEFORE a request is
// sent, no retry of a write of unknown outcome, and the real publisher and reaper running through it unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migratedD1,switchEventsToD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import * as Store from '../src/event-record-store.js';
import {createHttpD1Env,BudgetExceeded,WriteUncertain} from '../scripts/events-d1-http-env.mjs';
import {fakeEndpoint} from '../scripts/events-staging-offline-world.mjs';

const CARRIER=fs.readFileSync(new URL('../migrations/0074_event_generation_staging.sql',import.meta.url),'utf8');
export {fakeEndpoint};
const world=()=>{const file=migratedD1(73);assert.equal(sqliteSync(['-bail',file],{input:CARRIER,encoding:'utf8'}).status,0);switchEventsToD1(file);return file;};
const connect=(file,budget={})=>{const fake=fakeEndpoint(file);return {...createHttpD1Env({endpoint:'https://api.example.test/client/v4',accountId:'a'.repeat(32),apiToken:'token',databaseId:'b'.repeat(36),fetchImpl:fake.fetchImpl,budget}),fake};};
const AT='2026-12-05T10:00:00.000Z';
const refs=(n,tag)=>Array.from({length:n},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`${tag}-${i}`,title:`Фильм ${i}`,year:2000+(i%25),tmdb:String(100000+i)}));
const META={uuid:'d'.repeat(8)+'-dddd-dddd-dddd-'+'d'.repeat(12),name:'iptv-scratch-events'};
const SCHEMA=Number(sqliteSync(['-json',migratedD1(74),'SELECT version FROM schema_contract WHERE id=1'],{encoding:'utf8'}).stdout.match(/"version":\s*(\d+)/)[1]);
const code=async p=>{try{await p;return null;}catch(error){return error.code||error.name||error.message;}};

// the hard budget is enforced BEFORE a request: nothing is sent past it
{
 const file=world();
 const {env,stats,fake}=connect(file,{requests:2});
 await env.DB.prepare('SELECT 1 AS n').first();await env.DB.prepare('SELECT 2 AS n').first();
 {
  try{await env.DB.prepare('SELECT 3 AS n').first();assert.fail('expected budget');}
  catch(error){assert.equal(error.name,'BudgetExceeded');assert.equal(error.code,'budget_exceeded');assert.equal(error.what,'requests');}
 }
 assert.equal(fake.log.requests,2,'the refused request was never sent');assert.equal(stats.requests,2);
 const e2=connect(file,{statements:2}).env;
 {
  try{await e2.DB.batch([e2.DB.prepare('SELECT 1').bind(),e2.DB.prepare('SELECT 2').bind(),e2.DB.prepare('SELECT 3').bind()]);assert.fail('expected budget');}
  catch(error){assert.equal(error.code,'budget_exceeded');assert.equal(error.what,'statements');}
 }
 const e3=connect(file,{boundValues:3});
 {
  try{await e3.env.DB.prepare('SELECT ?,?,?,?').bind(1,2,3,4).first();assert.fail('expected budget');}
  catch(error){assert.equal(error.code,'budget_exceeded');assert.equal(error.what,'boundValues');}
 }
 assert.equal(e3.fake.log.requests,0);
}
// a write of unknown outcome is never retried
{
 const file=world();
 const {env,fake}=connect(file);
 fake.log.failWrites=1;
 assert.equal(await code(env.DB.batch([env.DB.prepare("CREATE TABLE t (a)").bind()])),'write_uncertain');
 assert.equal(fake.log.requests,1,'one attempt, no retry');
}
// the real publisher and reaper run through it unchanged, with REAL bound parameters
{
 const file=world();
 const {env,stats,fake}=connect(file,{requests:400,statements:4000});
 const ev={id:'slot-http',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'h'),sources:[]};
 const first=await Store.publishEvent(env,ev,{stageBudget:60});
 assert.equal(first.outcome,'published');
 assert.equal(Number(sql(file,"SELECT COUNT(*) AS n FROM event_ref")[0].n),1100);
 assert.equal((await Store.publishEvent(env,ev)).outcome,'replayed');
 assert.ok(stats.maxBoundValuesInStatement<=98,`a statement bound ${stats.maxBoundValuesInStatement} values (limit 100)`);
 assert.ok(fake.log.bodies.every(body=>(body.batch??[body]).every(item=>Array.isArray(item.params))),'every statement carries a params array');
 assert.ok(stats.providerRowsWritten>0&&stats.providerRequests===stats.requests);
 // an abandoned set is reaped in bounded calls through the same stand-in
 await Store.stageEvent(env,{...ev,id:'slot-http-ab'},{budget:7}).catch(()=>null);
 sqliteSync(['-bail',file],{input:`DROP TRIGGER event_stage_update_guard; UPDATE event_stage SET touched_at='2020-01-01T00:00:00.000Z' WHERE event_id='slot-http-ab';\n${CARRIER.match(/CREATE TRIGGER event_stage_update_guard[\s\S]*?\nEND;/)[0]}`});
 let step,steps=0;do{step=await Store.reapAbandonedStage(env,{olderThan:'2021-01-01T00:00:00.000Z'});steps++;}while(!step.done&&steps<50);
 assert.equal(step.done,true);assert.equal(Number(sql(file,"SELECT COUNT(*) AS n FROM event_stage WHERE event_id='slot-http-ab'")[0].n),0);
}

// the bounded maintenance entrypoint: read-only status, gated reap, no scheduler
{
 const {main}=await import('../scripts/events-staging-maintenance.mjs');
 const file=world();
 const fake=fakeEndpoint(file);
 const environment={EVENTS_STAGING_ACCOUNT_ID:'a'.repeat(32),EVENTS_STAGING_API_TOKEN:'t',EVENTS_STAGING_DATABASE_ID:'b'.repeat(36),EVENTS_STAGING_DATABASE_NAME:'scratch-events'};
 const run=args=>main(args,environment,{fetchImpl:fake.fetchImpl,endpoint:'https://api.example.test/client/v4'});
 assert.equal((await run(['--status'])).mode,'status');
 for(const bad of [[],['--status','--reap'],['--reap'],['--reap','--older-than','2030-01-01T00:00:00Z','--max-steps','3'],['--reap','--older-than','x','--max-steps','3','--confirm-database','scratch-events'],['--reap','--older-than','2030-01-01T00:00:00Z','--max-steps','3','--confirm-database','other']])
  assert.ok(await code(run(bad)),'refused: '+bad.join(' '));
 const before=fake.log.requests;
 const out=await run(['--reap','--older-than','2030-01-01T00:00:00Z','--max-steps','3','--confirm-database','scratch-events']);
 assert.equal(out.mode,'reap');assert.ok(out.steps<=3);assert.ok(fake.log.requests>before);
}

// provider preflight and typed errors through the real publisher
{
 const {main}=await import('../scripts/events-staging-measure.mjs');
 const file=world();
 const fake=fakeEndpoint(file,{metadata:META});
 const scratch={EVENTS_STAGING_SCRATCH_ACCOUNT_ID:'c'.repeat(32),EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:'d'.repeat(8)+'-dddd-dddd-dddd-'+'d'.repeat(12),EVENTS_STAGING_SCRATCH_DATABASE_NAME:'iptv-scratch-events'};
 const flags=['--provider','--confirm-scratch','iptv-scratch-events','--approved-account','c'.repeat(32),'--approved-database-id','d'.repeat(8)+'-dddd-dddd-dddd-'+'d'.repeat(12),'--expect-schema',String(SCHEMA),'--max-requests','5000','--max-statements','50000','--max-bound-values','5000000','--max-request-bytes','200000000','--max-seconds','600','--refs','1001','--fills','5'];
 const out=await main(flags,scratch,{fetchImpl:fake.fetchImpl});
 assert.equal(out.mode,'provider');assert.ok(out.report.every(item=>typeof item.complete==='boolean'));assert.ok(out.report.some(item=>/reaper/.test(item.case)),'provider mode runs the reaper case');
 // a second run against the same database is refused: the namespace is not fresh
 assert.match(String(await code(main(flags,scratch,{fetchImpl:fake.fetchImpl}).catch(error=>Promise.reject(error)))),/./);
 const again=await main(flags,scratch,{fetchImpl:fake.fetchImpl}).catch(error=>error);
 assert.equal(again.status,'refused');assert.match(String(again.reason),/not empty/);
 // production identity is refused before any request
 const before=fake.log.requests;
 const prod=await main(flags,{...scratch,EVENTS_STAGING_SCRATCH_DATABASE_ID:'3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb'},{fetchImpl:fake.fetchImpl}).catch(error=>error);
 assert.match(String(prod.message),/production/);assert.equal(fake.log.requests,before);
 // typed uncertain-write and budget errors survive the publisher unchanged
 const w2=world();const f2=fakeEndpoint(w2);
 const {env:e2}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:f2.fetchImpl,budget:{requests:3}});
 assert.equal(await code(Store.publishEvent(e2,{id:'slot-b',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'b'),sources:[]},{stageBudget:60})),'budget_exceeded');
 const w3=world();const f3=fakeEndpoint(w3);
 const {env:e3}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:f3.fetchImpl});
 await e3.DB.prepare('SELECT 1').first();f3.log.failWrites=1;
 assert.equal(await code(Store.publishEvent(e3,{id:'slot-u',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:refs(1100,'u'),sources:[]},{stageBudget:60})),'write_uncertain');
}

// the measurement harness: a hard budget exhausted mid-case stops the sequence, keeps the partial accounting and reports incomplete; an uncertain write is not "complete"
{
 const {main}=await import('../scripts/events-staging-measure.mjs');
 const out=await main(['--refs','1001','--fills','5','--max-requests','12','--max-statements','5000'],{}, {});
 assert.equal(out.status,'incomplete');assert.ok(out.stoppedAt);
 const last=out.report[out.report.length-1];
 assert.equal(last.complete,false);assert.ok(last.stoppedByBudget,'the exhausted case names its budget');
 assert.ok(out.report.filter(item=>item.complete).length<out.report.length);
 assert.ok(!out.report.some(item=>item.case!==last.case&&/replay|reader|mutation/.test(item.case)&&out.report.indexOf(item)>out.report.indexOf(last)),'no dependent case ran after the stop');
 const full=await main(['--refs','1001','--fills','5'],{},{});
 assert.equal(full.status,'complete');
 assert.ok(full.report.every(item=>item.complete));
 assert.ok(full.report.some(item=>item.intentionalInterruption),'the interruption case is intentional, not an uncompleted measurement');
}
// partial accounting and STOP categories outside and inside a measured case, ambiguous commit, unmet expectations
{
 const {runCases,main}=await import('../scripts/events-staging-measure.mjs');
 const sized=(budget,fake)=>{const file=world();const f=fake?fakeEndpoint(file):fakeEndpoint(file);return {...createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:f.fetchImpl,budget}),f};};
 // hard exhaustion in SETUP (outside a measured case): typed reason kept, status incomplete, nothing dependent ran
 {
  const {env,stats}=sized({requests:1});
  const out=await runCases({env,stats,sizes:[1001],fillCounts:[5],mode:'offline'});
  assert.equal(out.status,'incomplete');assert.equal(out.stoppedAt,'setup');assert.ok(out.report.at(-1).stoppedByBudget);assert.equal(out.report.length,1);
 }
 // a response LOST AFTER a committed write, inside a measured case: the write executed (state persisted), the harness reports uncertainWrite, stops, never retries, runs no dependent case
 const lostAfter=(fake,nth)=>{let writes=0;const real=fake.fetchImpl;fake.writes=()=>writes;return async(url,init)=>{const body=JSON.parse(init.body);const items=body.batch??[{sql:body.sql}];const isWrite=items.some(item=>!/^\s*select\b/i.test(item.sql));const response=await real(url,init);if(isWrite){writes++;if(writes===nth)throw new Error('response lost after commit');}return response;};};
 {
  const file=world();const fake=fakeEndpoint(file);
  const wrapped=lostAfter(fake,3); // writes 1 and 2 are the harness setup; write 3 is the first write of the first measured case
  const {env,stats}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:wrapped,budget:{}});
  const out=await runCases({env,stats,sizes:[1001],fillCounts:[5],mode:'offline'});
  assert.equal(out.status,'incomplete');
  const last=out.report.at(-1);
  assert.equal(last.uncertainWrite,true);assert.equal(last.complete,false);assert.notEqual(out.stoppedAt,'setup');assert.ok(/refs/.test(last.case),'inside a measured case');
  assert.equal(out.report.length,1,'no dependent case ran');
  assert.equal(fake.writes(),3,'the lost write was not retried and nothing was written after it');
  assert.ok(Number(sql(file,"SELECT COUNT(*) AS n FROM event_stage")[0].n)>=1,'the lost write really committed');
 }
 // the same loss in SETUP (write 1) is a different, distinct disposition
 {
  const file=world();const fake=fakeEndpoint(file);
  const {env,stats}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:lostAfter(fake,1),budget:{}});
  const out=await runCases({env,stats,sizes:[1001],fillCounts:[5],mode:'offline'});
  assert.equal(out.status,'incomplete');assert.equal(out.stoppedAt,'setup');
 }
 // a committed finalization whose READ-BACK is lost: the publisher intentionally returns committed + readbackUnconfirmed; the harness reports committedUnconfirmed, stops incomplete, keeps the flag
 {
  const file=world();const fake=fakeEndpoint(file);
  const real=fake.fetchImpl;
  let readbackSeen=0;
  const wrapped=async(url,init)=>{const body=JSON.parse(init.body);if(body.sql&&/^SELECT seq,id,type,origin/.test(body.sql)){readbackSeen++;throw new Error('read-back lost');}return real(url,init);};
  const {env,stats}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:wrapped,budget:{}});
  const out=await runCases({env,stats,sizes:[1001],fillCounts:[5],mode:'offline'});
  assert.equal(out.status,'incomplete');
  const last=out.report.at(-1);
  assert.equal(last.committedUnconfirmed,true);assert.equal(last.complete,false);assert.equal(last.value.readbackUnconfirmed,true);assert.ok(readbackSeen>=1);
  assert.equal(Number(sql(file,"SELECT COUNT(*) AS n FROM event_record")[0].n),1,'the finalization really committed');
  assert.ok(!out.report.some(item=>/visible replay|reader|mutation/.test(item.case)),'no dependent case after the stop');
 }
  // a committed SETUP seed (the mutation's own seed publication) whose read-back is lost stops with the same typed committed-but-unconfirmed result; the mutation is never measured on an unconfirmed seed
 {
  const file=world();const fake=fakeEndpoint(file);
  const real=fake.fetchImpl;
  let lost=0;
  const wrapped=async(url,init)=>{const body=JSON.parse(init.body);if(body.sql&&/^SELECT seq,id,type,origin/.test(body.sql)&&JSON.stringify(body).includes('fill-5-watchlist')){lost++;throw new Error('seed read-back lost');}return real(url,init);};
  const {env,stats}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:wrapped,budget:{}});
  const out=await runCases({env,stats,sizes:[1001],fillCounts:[5],mode:'offline'});
  assert.equal(out.status,'incomplete');assert.ok(lost>=1);
  const last=out.report.at(-1);
  assert.equal(last.committedUnconfirmed,true);assert.equal(last.complete,false);assert.match(last.case,/setup seed/);
  assert.ok(!out.report.some(item=>/atomic mutation/.test(item.case)),'the mutation is not measured on an unconfirmed seed');
 }
 // the NEGATIVE interruption predicate: an inline-sized Event cannot be interrupted, so the intentional-interruption case is an unmet expectation, not a completed measurement
 {
  const {env,stats}=sized({});
  const out=await runCases({env,stats,sizes:[500],fillCounts:[5],mode:'offline'});
  assert.equal(out.status,'incomplete');assert.equal(out.report[0].expectationUnmet,true);assert.equal(out.report[0].complete,false);assert.equal(out.report.length,1);
 }
 // an incomplete reaper
 {
  const hooks={reaper:async run=>run('stuck reaper',async()=>({steps:1000,done:false}),{expect:value=>value.done===true})};
  const w=sized({});
  const stuck=await runCases({env:w.env,stats:w.stats,sizes:[1001],fillCounts:[5],mode:'offline',hooks});
  assert.equal(stuck.status,'incomplete');assert.equal(stuck.report.at(-1).expectationUnmet,true);
 }
 // the provider PREFLIGHT: a hard budget of one request is incomplete (exit category 2), never a schema refusal, and nothing was written
 {
  const file=world();const fake=fakeEndpoint(file,{metadata:META});
  const scratch={EVENTS_STAGING_SCRATCH_ACCOUNT_ID:'c'.repeat(32),EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:'d'.repeat(8)+'-dddd-dddd-dddd-'+'d'.repeat(12),EVENTS_STAGING_SCRATCH_DATABASE_NAME:'iptv-scratch-events'};
  const flags=['--provider','--confirm-scratch','iptv-scratch-events','--approved-account','c'.repeat(32),'--approved-database-id','d'.repeat(8)+'-dddd-dddd-dddd-'+'d'.repeat(12),'--expect-schema',String(SCHEMA),'--max-requests','1','--max-statements','50','--max-bound-values','500','--max-request-bytes','100000','--max-seconds','60','--refs','1001','--fills','5'];
  const out=await main(flags,scratch,{fetchImpl:fake.fetchImpl});
  assert.equal(out.status,'incomplete');assert.equal(out.stoppedAt,'preflight');assert.equal(out.stats.requests,1);
  assert.ok(fake.log.bodies.every(body=>/^\s*select\b/i.test(body.sql??body.batch?.[0]?.sql??'')),'the preflight wrote nothing');
 }
}
// the scratch preflight pins: identity repeated on the command line, provider metadata, schema version; each refusal happens before any measured request
{
 const {main}=await import('../scripts/events-staging-measure.mjs');
 const file=world();
 const scratch={EVENTS_STAGING_SCRATCH_ACCOUNT_ID:'c'.repeat(32),EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:META.uuid,EVENTS_STAGING_SCRATCH_DATABASE_NAME:META.name};
 const base=['--provider','--confirm-scratch',META.name,'--max-requests','5000','--max-statements','50000','--max-bound-values','5000000','--max-request-bytes','200000000','--max-seconds','600','--refs','1001','--fills','5'];
 const good=['--approved-account','c'.repeat(32),'--approved-database-id',META.uuid,'--expect-schema',String(SCHEMA)];
 const refuse=async(flags,environment,metadata,pattern,label,reads=0)=>{
  const fake=fakeEndpoint(file,{metadata});
  const out=await main([...base,...flags],environment,{fetchImpl:fake.fetchImpl}).catch(error=>({status:'threw',reason:error.message}));
  assert.ok(out.status==='refused'||out.status==='threw',label+': refused');assert.match(String(out.reason),pattern,label);
  assert.equal(fake.log.requests,reads,label+': only the pinned read was sent');assert.ok(fake.log.bodies.every(body=>/^\s*select\b/i.test(body.sql??'')),label+': nothing was written');
 };
 await refuse([],scratch,META,/approved/,'no pins');
 await refuse(['--approved-account','e'.repeat(32),...good.slice(2)],scratch,META,/approved/,'other approved account');
 await refuse(good.slice(0,2).concat(['--approved-database-id','f'.repeat(8)+'-ffff-ffff-ffff-'+'f'.repeat(12)],good.slice(4)),scratch,META,/approved/,'other approved database');
 await refuse(good.slice(0,4),scratch,META,/expect-schema/,'no schema pin');
 await refuse(good,scratch,{...META,name:'iptv-scratch-other'},/different database/,'provider reports another name');
 await refuse(good,scratch,{...META,uuid:'f'.repeat(8)+'-ffff-ffff-ffff-'+'f'.repeat(12)},/different database/,'provider reports another uuid');
 await refuse(good,scratch,null,/metadata/,'provider metadata unreadable');
 await refuse(good.slice(0,4).concat(['--expect-schema',String(SCHEMA+1)]),scratch,META,/schema_contract version/,'wrong schema pin',1);
 const fake=fakeEndpoint(file,{metadata:META});
 const ok=await main([...base,...good],scratch,{fetchImpl:fake.fetchImpl});
 assert.equal(ok.mode,'provider');assert.equal(ok.status,'complete',String(ok.reason??ok.stoppedAt??''));assert.ok(ok.report.length>0&&ok.report.every(item=>item.complete===true));assert.equal(fake.log.metadataReads,1,'exactly one metadata read');assert.ok(fake.log.bodies.some(b=>!/^\s*select\b/i.test(b.sql??'')),'real write activity');
}
// AIR-720 same-account scratch opt-in (owner decision B): the production ACCOUNT needs an explicit opt-in naming the exact scratch; the production database uuid/name are refused even with a matching opt-in
{
 const {main}=await import('../scripts/events-staging-measure.mjs');
 const {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME}=await import('../scripts/discovery-production.mjs');
 const file=world();
 const envFor=(over={})=>({EVENTS_STAGING_SCRATCH_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:META.uuid,EVENTS_STAGING_SCRATCH_DATABASE_NAME:META.name,...over});
 // every pin repeats the environment identity, so a refusal below comes from the guard under test and not from a mismatched pin
 const argsFor=({uuid=META.uuid,name=META.name,account=PRODUCTION_ACCOUNT_ID,optIn=name}={})=>['--provider','--confirm-scratch',name,'--approved-account',account,'--approved-database-id',uuid,'--expect-schema',String(SCHEMA),'--max-requests','5000','--max-statements','50000','--max-bound-values','5000000','--max-request-bytes','200000000','--max-seconds','600','--refs','1001','--fills','5',...(optIn===null?[]:optIn===true?['--same-account-scratch']:['--same-account-scratch',optIn])];
 const refuse=async(args,environment,pattern,label)=>{const fake=fakeEndpoint(file,{metadata:META});const out=await main(args,environment,{fetchImpl:fake.fetchImpl}).catch(error=>({status:'threw',reason:error.message}));
  assert.ok(out.status==='refused'||out.status==='threw',label);assert.match(String(out.reason),pattern,label);assert.equal(fake.log.requests,0,label+': no request');};
 await refuse(argsFor({optIn:null}),envFor(),/same-account-scratch/,'production account without opt-in');
 await refuse(argsFor({optIn:true}),envFor(),/same-account-scratch/,'bare opt-in');
 await refuse(argsFor({optIn:'iptv-scratch-other'}),envFor(),/same-account-scratch/,'opt-in for another name');
 // the unconditional guard: a matching uuid pin, matching name, matching confirmation and a matching opt-in still refuse the production database
 await refuse(argsFor({uuid:PRODUCTION_DATABASE_ID}),envFor({EVENTS_STAGING_SCRATCH_DATABASE_ID:PRODUCTION_DATABASE_ID}),/production or its name/,'production uuid with a matching opt-in');
 await refuse(argsFor({name:PRODUCTION_DATABASE_NAME}),envFor({EVENTS_STAGING_SCRATCH_DATABASE_NAME:PRODUCTION_DATABASE_NAME}),/production or its name/,'production name with a matching opt-in');
 // an independently non-scratch name (not the production name) is refused with a matching opt-in
 await refuse(argsFor({name:'iptv-events-measure'}),envFor({EVENTS_STAGING_SCRATCH_DATABASE_NAME:'iptv-events-measure'}),/does not say scratch/,'non-scratch name with a matching opt-in');
 // the opt-in does not replace the approved identity pin or the provider's own record
 await refuse(argsFor({account:'e'.repeat(32)}),envFor(),/approved/,'opt-in with another approved account');
 {const fk=fakeEndpoint(file,{metadata:{...META,name:'iptv-scratch-other'}});
  const out=await main(argsFor(),envFor(),{fetchImpl:fk.fetchImpl});
  assert.equal(out.status,'refused');assert.match(String(out.reason),/different database/);assert.ok(fk.log.bodies.every(b=>/^\s*select\b/i.test(b.sql??'')),'nothing written');}
 // exact approved same-account scratch: the whole measurement completes on an isolated fixture and really wrote through the fake endpoint
 {const world2=world();const fk=fakeEndpoint(world2,{metadata:META});
  const out=await main(argsFor(),envFor(),{fetchImpl:fk.fetchImpl});
  assert.equal(out.mode,'provider');assert.equal(out.status,'complete',String(out.reason??out.stoppedAt??''));assert.ok(out.report.length>0&&out.report.every(item=>item.complete===true),'every measured case complete');
  assert.equal(fk.log.metadataReads,1);assert.ok(fk.log.bodies.some(b=>!/^\s*select\b/i.test(b.sql??'')),'real write activity reached the fake endpoint');assert.ok(out.stats.requests>1&&out.stats.statements>0);}
}
// P1.1 / P1.2 of the Controller review: the metadata read is inside the operation-wide request and deadline fence, the authority pin is d1/generation 1, numeric flags are strict
{
 const {main}=await import('../scripts/events-staging-measure.mjs');
 const scratch={EVENTS_STAGING_SCRATCH_ACCOUNT_ID:'c'.repeat(32),EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:META.uuid,EVENTS_STAGING_SCRATCH_DATABASE_NAME:META.name};
 const limits=(over={})=>{const l={'max-requests':'5000','max-statements':'50000','max-bound-values':'5000000','max-request-bytes':'200000000','max-seconds':'600',...over};return Object.entries(l).flatMap(([k,v])=>v===undefined?[]:v===true?['--'+k]:['--'+k,v]);};
 const args=(over,extra=[])=>['--provider','--confirm-scratch',META.name,'--approved-account','c'.repeat(32),'--approved-database-id',META.uuid,...extra,...limits(over),'--refs','1001','--fills','5'];
 const schema=['--expect-schema',String(SCHEMA)];
 // a single-request budget permits the metadata GET and nothing else: typed incomplete BEFORE any SQL call
 {const file=world();const fake=fakeEndpoint(file,{metadata:META});
  const out=await main(args({'max-requests':'1'},schema),scratch,{fetchImpl:fake.fetchImpl});
  assert.equal(out.status,'incomplete');assert.equal(out.stoppedAt,'preflight');assert.equal(out.stats.requests,1);assert.equal(out.stats.metadataRequests,1);assert.equal(fake.log.metadataReads,1);assert.equal(fake.log.requests,0,'no SQL call was made');
  assert.equal(out.stats.statements,0);assert.equal(out.stats.boundValues,0);assert.equal(out.stats.requestBytes,0);}
 // exact fit: two requests are the metadata GET plus exactly one SQL SELECT, then the budget stops the preflight
 {const file=world();const fake=fakeEndpoint(file,{metadata:META});
  const out=await main(args({'max-requests':'2'},schema),scratch,{fetchImpl:fake.fetchImpl});
  assert.equal(out.status,'incomplete');assert.equal(out.stats.requests,2);assert.equal(fake.log.requests,1);assert.equal(fake.log.metadataReads,1);}
 // an exhausted or tiny deadline caps the metadata timeout; a hanging provider is aborted, counted as attempted, never retried
 {const file=world();const fake=fakeEndpoint(file,{metadata:META,hangMetadata:true});
  const timeouts=[];const realTimeout=AbortSignal.timeout.bind(AbortSignal);AbortSignal.timeout=ms=>{timeouts.push(ms);return realTimeout(ms);};const keep=setInterval(()=>{},100);
  const out=await main(args({'max-seconds':'1'},schema),scratch,{fetchImpl:fake.fetchImpl});
  clearInterval(keep);AbortSignal.timeout=realTimeout;
  assert.ok(timeouts.length>=1&&timeouts.every(ms=>ms<=1000),'the metadata timeout is capped to the remaining 1 second deadline, not 30 or 60 seconds');
  assert.equal(out.status,'refused');assert.match(String(out.reason),/metadata/);assert.equal(out.stats.metadataRequests,1,'the failed attempt is accounted');assert.equal(fake.log.metadataReads,1,'no retry');assert.equal(fake.log.requests,0);}
 // a provider envelope without success===true is refused
 {const file=world();const fake=fakeEndpoint(file,{metadata:META,metadataSuccess:null});
  const out=await main(args({},schema),scratch,{fetchImpl:fake.fetchImpl});
  assert.equal(out.status,'refused');assert.match(String(out.reason),/metadata/);assert.equal(fake.log.requests,0);}
 // wrong, missing or malformed authority (mode/generation) is refused before any setup write. The schema CHECKs make these pairs unreachable in SQL, so the marker ANSWER is replaced on the wire.
 for(const [row,label] of [[{mode:'d1',generation:2},'generation 2'],[{mode:'d1',generation:0},'generation 0'],[{mode:'d1',generation:'1'},'string generation'],[{mode:'d1',generation:null},'null generation'],[{mode:'d1'},'missing generation'],[{mode:'r2',generation:0},'mode r2'],[null,'no marker row']]){
  const file=world();const fake=fakeEndpoint(file,{metadata:META});
  const writes=[];
  const fetchImpl=async(url,init)=>{
   if(init.method!=='GET'&&/SELECT mode,generation FROM event_authority/.test(init.body)){fake.log.requests++;return {ok:true,status:200,json:async()=>({success:true,result:[{success:true,results:row?[row]:[],meta:{rows_read:1,rows_written:0}}]})};}
   if(init.method!=='GET'&&!/^\s*select\b/i.test(JSON.parse(init.body).sql??'x'))writes.push(init.body);
   return fake.fetchImpl(url,init);
  };
  const out=await main(args({},schema),scratch,{fetchImpl});
  assert.equal(out.status,'refused',label);assert.match(String(out.reason),/generation 1|authority/,label);assert.equal(writes.length,0,label+': nothing written');
 }
 // bare / malformed numeric flags are refusals, never a pin or a limit
 for(const [over,extra,label] of [[{}, ['--expect-schema'],'bare expect-schema'],[{},['--expect-schema','72x'],'malformed expect-schema'],[{},['--expect-schema','0'],'zero expect-schema'],[{'max-requests':true},schema,'bare max-requests'],[{'max-seconds':'1.5'},schema,'fractional max-seconds'],[{'max-statements':undefined},schema,'missing max-statements']]){
  const file=world();const fake=fakeEndpoint(file,{metadata:META});
  const out=await main(args(over,extra),scratch,{fetchImpl:fake.fetchImpl}).catch(error=>({status:'threw',reason:error.message}));
  assert.ok(out.status==='refused'||out.status==='threw',label);assert.equal(fake.log.requests,0,label);assert.equal(fake.log.metadataReads||0,0,label+': refused before the metadata read');
 }
}
// AIR-720 failed-dispatch diagnostics: sanitized and bounded (no raw message/SQL/params/ids/URL/credential), attempted vs acknowledged maxima, unknown provider accounting, no extra dispatch
{
 const {runCases}=await import('../scripts/events-staging-measure.mjs');
 const SECRET='SECRET-IDENT-9f3a';
 const mk=(handler,budget={})=>{let n=0;const sent=[];const fetchImpl=async(url,init)=>{n++;sent.push(init.body?JSON.parse(init.body):null);return handler(n,init);};return {...createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'Bearer-'+SECRET,databaseId:'b'.repeat(36),fetchImpl,budget}),sent};};
 const resp=(status,payload)=>({ok:status>=200&&status<300,status,json:async()=>{if(payload===undefined)throw new Error('not json');return payload;}});
 const good=results=>resp(200,{success:true,result:results});
 const noLeak=value=>{const text=JSON.stringify(value);for(const word of [SECRET,'SELECT','INSERT','UPDATE ','https://','Bearer','raw provider text'])assert.ok(!text.includes(word),'diagnostic leaks '+word);};
 const attempt=async fn=>{try{await fn();return null;}catch(error){return error;}};
 // read 429 / 5xx
 for(const [status,category] of [[429,'rate_limited'],[502,'server_error']]){
  const h=mk(()=>resp(status,{success:false,errors:[{code:7001,message:'raw provider text '+SECRET}]}));
  assert.ok(await attempt(()=>h.env.DB.prepare('SELECT ? AS a').bind(SECRET).first()));
  const d=h.diagnostics.last;
  assert.deepEqual([d.ordinal,d.kind,d.access,d.httpStatus,d.providerCode,d.category,d.outcome,d.providerAccounting],[1,'sql','read',status,7001,category,'read_no_effect','unknown']);
  assert.equal(h.sent.length,1,'no extra dispatch');assert.equal(h.diagnostics.unknownAccountingAttempts,1);assert.equal(h.stats.providerRowsRead,0);noLeak(d);
  assert.equal(h.diagnostics.acknowledged.maxStatementsInRequest,0,'a failed attempt acknowledges nothing');assert.equal(h.stats.maxStatementsInRequest,1,'the attempted maximum is separate');
 }
 // write uncertain: transient status, transport failure, partial envelope
 for(const [label,handler,check] of [
  ['transient 503',()=>resp(503,{success:false,errors:[{code:7500,message:'raw provider text'}]}),d=>assert.deepEqual([d.httpStatus,d.category],[503,'server_error'])],
  ['429 write',()=>resp(429,{success:false,errors:[{code:971,message:'raw provider text'}]}),d=>assert.deepEqual([d.httpStatus,d.category,d.providerCode],[429,'rate_limited',971])],
  ['transport reset',()=>{const e=new TypeError('fetch failed '+SECRET);e.cause={code:'ECONNRESET',message:SECRET};throw e;},d=>assert.deepEqual([d.httpStatus,d.category,d.transport],[null,'transport','ECONNRESET'])],
  ['timeout',()=>{const e=new Error('x');e.name='TimeoutError';throw e;},d=>assert.deepEqual([d.category,d.transport],['timeout','timeout'])],
  ['partial envelope',()=>good([{success:true,results:[],meta:{rows_read:5,rows_written:5}}]),d=>assert.deepEqual([d.httpStatus,d.category],[200,'partial_envelope'])],
  ['malformed envelope',()=>resp(200,undefined),d=>assert.deepEqual([d.httpStatus,d.category],[200,'malformed_envelope'])]]){
  const h=mk(handler);
  const error=await attempt(()=>h.env.DB.batch([h.env.DB.prepare('INSERT INTO t (a) VALUES (?)').bind(SECRET),h.env.DB.prepare('INSERT INTO t (a) VALUES (?)').bind(2)]));
  assert.equal(error?.code,'write_uncertain',label);
  const d=h.diagnostics.last;check(d);assert.deepEqual([d.access,d.outcome,d.statements,d.boundValues],['write','unknown',2,2],label);
  assert.equal(h.sent.length,1,label+': never retried');noLeak(d);assert.equal(h.stats.providerRowsWritten,0,label+': unknown meta is not summed');assert.equal(h.diagnostics.unknownAccountingAttempts,1,label);
 }
 // provider SQL refusal: classified into a fixed token, the raw message never kept; the write is provider-rejected (transaction rolled back)
 for(const [message,token] of [['UNIQUE constraint failed: event_record.id raw provider text '+SECRET,'sql_unique_constraint'],['too many SQL variables','sql_variable_limit'],['too many terms in compound SELECT at offset 12','sql_compound_limit'],['event_record is immutable raw provider text','sql_guard_abort'],['something unrecognized '+SECRET,'sql_other']]){
  const h=mk(()=>resp(400,{success:false,errors:[{code:7500,message}]}));
  assert.ok(await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (?)').bind(SECRET).run()));
  const d=h.diagnostics.last;assert.deepEqual([d.httpStatus,d.providerCode,d.category,d.outcome],[400,7500,token,'rejected']);noLeak(d);
 }
 {
  const h=mk(()=>good([{success:false,error:'UNIQUE constraint failed raw provider text '+SECRET}]));
  assert.ok(await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run()));
  assert.equal(h.diagnostics.last.category,'statement_failed:sql_unique_constraint');noLeak(h.diagnostics.last);
 }
 // a non-numeric provider code is dropped, a bounded list is kept
 {
  const h=mk(()=>resp(400,{success:false,errors:[{code:'oops '+SECRET,message:'x'}]}));
  for(let i=0;i<25;i++)await attempt(()=>h.env.DB.prepare('SELECT 1').first());
  assert.equal(h.diagnostics.last.providerCode,null);assert.equal(h.diagnostics.failures.length,20,'the list is bounded');assert.equal(h.diagnostics.failureCount,25);
 }
 // acknowledged maxima follow only proven responses; attempted maxima include the failed one
 {
  const h=mk(n=>n===1?good([{success:true,results:[],meta:{rows_read:3,rows_written:1}},{success:true,results:[],meta:{rows_read:2,rows_written:0}}]):resp(400,{success:false,errors:[{code:7500,message:'too many SQL variables'}]}));
  await h.env.DB.batch([h.env.DB.prepare('SELECT 1').bind(),h.env.DB.prepare('SELECT ?').bind(1)]);
  await attempt(()=>h.env.DB.batch(Array.from({length:5},()=>h.env.DB.prepare('SELECT ?,?,?').bind(1,2,3))));
  assert.equal(h.stats.maxStatementsInRequest,5,'attempted');assert.equal(h.diagnostics.acknowledged.maxStatementsInRequest,2,'acknowledged');
  assert.equal(h.stats.maxBoundValuesInStatement,3);assert.equal(h.diagnostics.acknowledged.maxBoundValuesInStatement,1);
  assert.equal(h.stats.providerRowsRead,5,'only the proven response is summed');assert.equal(h.diagnostics.unknownAccountingAttempts,1);
 }
 // metadata failure is recorded too
 {
  const h=mk(()=>resp(429,{success:false,errors:[{code:971,message:'x'}]}));
  assert.ok(await attempt(()=>h.metadata()));
  assert.deepEqual([h.diagnostics.last.kind,h.diagnostics.last.httpStatus,h.diagnostics.last.category,h.diagnostics.last.statements],['metadata',429,'rate_limited',0]);
 }
 // the harness: a failure OUTSIDE a measured case after completed cases (setup seed), the shared Store normalizing the error; one sanitized entry, correct stop, exactly one failed dispatch, no dispatch afterwards
 {
  const file=world();const fake=fakeEndpoint(file);
  let writes=0,failed=0,afterFailure=0;
  const fetchImpl=async(url,init)=>{
   if(failed)afterFailure++;
   const body=JSON.parse(init.body);const items=body.batch??[{sql:body.sql}];
   const isWrite=items.some(item=>!/^\s*select\b/i.test(item.sql));
   if(isWrite)writes++;
   // the first fill-seed publication (setup, outside every measured case) is refused by the provider with an unrecognized error
   if(isWrite&&JSON.stringify(body).includes('fill-1-watchlist')&&!failed){failed=1;return resp(400,{success:false,errors:[{code:7500,message:'raw provider text '+SECRET}]});}
   return fake.fetchImpl(url,init);
  };
  const {env,stats,diagnostics}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{}});
  const out=await runCases({env,stats,diagnostics,sizes:[1001],fillCounts:[1,5],mode:'offline'});
  assert.equal(out.status,'failed');
  const entry=out.report.at(-1);
  assert.equal(entry.case,'harness failure');assert.equal(entry.dispatchCorrelation,'candidate','the Store normalized the causal identity away: a candidate, not a cause');assert.equal(entry.dispatch,null);assert.equal(entry.candidateDispatch.category,'sql_other');assert.equal(entry.candidateDispatch.outcome,'rejected');assert.equal(entry.candidateDispatch.httpStatus,400);
  assert.equal(entry.phase.phase,'setup');assert.ok(entry.measuredCasesComplete>=1,'failure after completed cases');assert.equal(out.diagnostics.failedDispatches,1);assert.match(entry.error,/^(event_record_unavailable|unclassified:Error)$/);
  assert.ok(out.diagnostics.attemptedMaxima.statementsInRequest>=out.diagnostics.acknowledgedMaxima.statementsInRequest);
  assert.equal(afterFailure,0,'no dispatch after the failing one');noLeak(out);
 }
 // a failed dispatch is reported without a diagnostic source: stated, never guessed
 {
  const file=world();const {env,stats}=connect(file);
  const out=await runCases({env,stats,sizes:[1001],fillCounts:[5],mode:'offline'});assert.equal(out.status,'complete');
 }
}
// Controller review P1.1/P1.2/P1.3 of #1554: terminal summaries everywhere, positive acknowledgement, sanitized and correctly attributed end to end
{
 const {runCases,main}=await import('../scripts/events-staging-measure.mjs');
 const SENTINEL='SENTINEL-raw-7c1e';
 const resp=(status,payload)=>({ok:status>=200&&status<300,status,json:async()=>{if(payload===undefined)throw new Error('not json');return payload;}});
 const attempt=async fn=>{try{await fn();return null;}catch(error){return error;}};
 const clean=value=>{const text=JSON.stringify(value);assert.ok(!text.includes(SENTINEL),'a sentinel leaked into the report');assert.ok(!/raw provider/i.test(text));};
 const mk=(handler,budget={})=>{const sent=[];const fetchImpl=async(url,init)=>{sent.push(init.body?JSON.parse(init.body):null);return handler(sent.length,init);};return {...createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget}),sent};};
 // P1.2: an envelope that does not POSITIVELY acknowledge every statement is never an accepted bound
 for(const [label,payload] of [['empty item',{success:true,result:[{}]}],['null item',{success:true,result:[null]}],['missing top-level success',{result:[{success:true,meta:{rows_read:1,rows_written:1}}]}],['non-boolean item success',{success:true,result:[{success:'yes',meta:{rows_read:1,rows_written:1}}]}]]){
  const h=mk(()=>resp(200,payload));
  const error=await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run());
  assert.equal(error?.code,'write_uncertain',label);assert.equal(h.sent.length,1,label+': no new dispatch');
  assert.equal(h.diagnostics.acknowledged.requests,0,label+': not acknowledged');assert.equal(h.diagnostics.acknowledged.maxStatementsInRequest,0,label);assert.equal(h.diagnostics.last.category,'malformed_envelope',label);
  const read=mk(()=>resp(200,payload));
  const readError=await attempt(()=>read.env.DB.prepare('SELECT 1').first());
  assert.ok(readError&&readError.code!=='write_uncertain',label+': a read fails as a read');assert.equal(read.diagnostics.acknowledged.requests,0);
 }
 // any 5xx on a write is uncertain, not only the listed ones; an explicit 4xx provider refusal stays a rejection
 {
  const h=mk(()=>resp(520,{success:false,errors:[{code:1,message:'x'}]}));
  assert.equal((await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run()))?.code,'write_uncertain');assert.equal(h.diagnostics.last.outcome,'unknown');
  const r=mk(()=>resp(422,{success:false,errors:[{code:7500,message:'too many SQL variables'}]}));
  assert.notEqual((await attempt(()=>r.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run()))?.code,'write_uncertain');assert.equal(r.diagnostics.last.outcome,'rejected');
 }
 // accepted statement vs completeness of billing accounting: missing or invalid meta is counted separately, never summed as zero
 {
  const h=mk(()=>resp(200,{success:true,result:[{success:true,results:[]},{success:true,results:[],meta:{rows_read:'3',rows_written:-1}},{success:true,results:[],meta:{rows_read:4,rows_written:2}}]}));
  await h.env.DB.batch([h.env.DB.prepare('SELECT 1').bind(),h.env.DB.prepare('SELECT 2').bind(),h.env.DB.prepare('SELECT 3').bind()]);
  assert.equal(h.diagnostics.acknowledged.statements,3);assert.equal(h.diagnostics.confirmedAccountingItems,1);assert.equal(h.diagnostics.unconfirmedAccountingItems,2);
  assert.deepEqual([h.stats.providerRowsRead,h.stats.providerRowsWritten],[4,2]);
  assert.equal(h.diagnostics.summary().unconfirmedAccountingItems,2);
 }
 // the undici code list is finite: an unknown code falls back to `network`
 {
  const h=mk(()=>{const e=new TypeError('fetch failed');e.cause={code:'UND_ERR_MADE_UP_'+SENTINEL};throw e;});
  await attempt(()=>h.env.DB.prepare('SELECT 1').first());assert.equal(h.diagnostics.last.transport,'network');clean(h.diagnostics.summary());
  const k=mk(()=>{const e=new TypeError('fetch failed');e.cause={code:'UND_ERR_SOCKET'};throw e;});
  await attempt(()=>k.env.DB.prepare('SELECT 1').first());assert.equal(k.diagnostics.last.transport,'UND_ERR_SOCKET');
 }
 // P1.1: a COMPLETE run carries the operation-wide summary and per-case acknowledged maxima derived from that case's own dispatches
 {
  const full=await main(['--refs','1001','--fills','5'],{},{});
  assert.equal(full.status,'complete');assert.ok(full.diagnostics,'the summary is on every terminal result');
  assert.equal(full.diagnostics.failedDispatches,0);assert.equal(full.diagnostics.unconfirmedAccountingItems,0);
  assert.ok(full.report.every(item=>item.acknowledged&&item.acknowledged.requests>0&&item.acknowledged.statements>=item.acknowledged.requests),'every case carries its own acknowledged accounting');
  assert.ok(full.report.some(item=>item.acknowledged.maxStatementsInRequest<full.diagnostics.acknowledgedMaxima.statementsInRequest),'per-case maxima are not the cumulative global ones');
  assert.equal(Math.max(...full.report.map(item=>item.acknowledged.maxStatementsInRequest)),full.diagnostics.acknowledgedMaxima.statementsInRequest);
 }
 // P1.1: budget STOP and uncertain STOP keep the summary; the uncertain write names its correlated dispatch
 {
  const file=world();const fake=fakeEndpoint(file);
  const {env,stats,diagnostics}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:fake.fetchImpl,budget:{requests:12}});
  const out=await runCases({env,stats,diagnostics,sizes:[1001],fillCounts:[5],mode:'offline'});
  assert.equal(out.status,'incomplete');assert.ok(out.diagnostics);assert.ok(out.diagnostics.acknowledgedMaxima.statementsInRequest>=1);
 }
 {
  const file=world();const fake=fakeEndpoint(file);let writes=0;
  const fetchImpl=async(url,init)=>{const body=JSON.parse(init.body);const items=body.batch??[{sql:body.sql}];if(items.some(item=>!/^\s*select\b/i.test(item.sql))&&++writes===4){const e=new TypeError('fetch failed '+SENTINEL);e.cause={code:'ECONNRESET'};throw e;}return fake.fetchImpl(url,init);};
  const {env,stats,diagnostics}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{}});
  const out=await runCases({env,stats,diagnostics,sizes:[1001],fillCounts:[5],mode:'offline'});
  const last=out.report.at(-1);
  assert.equal(out.status,'incomplete');assert.equal(last.uncertainWrite,true);assert.ok(['proven','candidate'].includes(last.dispatchCorrelation));assert.equal((last.dispatch??last.candidateDispatch).transport,'ECONNRESET');assert.equal((last.dispatch??last.candidateDispatch).access,'write');assert.equal(out.diagnostics.failedDispatches,1);clean(out);
 }
 // P1.1/P1.3: the preflight keeps its diagnostics (metadata refusal) and never prints a raw provider message
 {
  const file=world();const fake=fakeEndpoint(file,{metadata:META,metadataSuccess:null});
  const scratch={EVENTS_STAGING_SCRATCH_ACCOUNT_ID:'c'.repeat(32),EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:META.uuid,EVENTS_STAGING_SCRATCH_DATABASE_NAME:META.name};
  const flags=['--provider','--confirm-scratch',META.name,'--approved-account','c'.repeat(32),'--approved-database-id',META.uuid,'--expect-schema',String(SCHEMA),'--max-requests','5000','--max-statements','50000','--max-bound-values','5000000','--max-request-bytes','200000000','--max-seconds','600','--refs','1001','--fills','5'];
  const out=await main(flags,scratch,{fetchImpl:fake.fetchImpl});
  assert.equal(out.status,'refused');assert.ok(out.diagnostics);assert.equal(out.diagnostics.failedDispatches,1);assert.equal(out.dispatch,null);assert.equal(out.dispatchCorrelation,'candidate');assert.equal(out.candidateDispatch.kind,'metadata');assert.deepEqual(out.phase,{phase:'preflight',step:'identity'});
  // a schema read refused by the provider with raw text: the refusal is our own controlled one, the raw text is nowhere
  const good=fakeEndpoint(world(),{metadata:META});
  const wrapped=async(url,init)=>{if(init.body&&/schema_contract/.test(init.body))return resp(400,{success:false,errors:[{code:7500,message:'raw provider '+SENTINEL}]});return good.fetchImpl(url,init);};
  const second=await main(flags,scratch,{fetchImpl:wrapped});
  assert.equal(second.status,'refused');assert.equal(second.diagnostics.failedDispatches,1);assert.equal(second.candidateDispatch.category,'sql_other');assert.deepEqual(second.phase,{phase:'preflight',step:'schema'});clean(second);
 }
 // P1.3: a provider refusal of a direct setup statement that the Store does NOT normalize: its raw message is never serialized; only a controlled token is
 {
  const file=world();const fake=fakeEndpoint(file);
  const fetchImpl=async(url,init)=>{if(init.body&&/CREATE TABLE IF NOT EXISTS measure_checkpoint/.test(init.body))return resp(400,{success:false,errors:[{code:7500,message:'raw provider '+SENTINEL}]});return fake.fetchImpl(url,init);};
  const {env,stats,diagnostics}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{}});
  const out=await runCases({env,stats,diagnostics,sizes:[1001],fillCounts:[5],mode:'offline'});
  const entry=out.report.at(-1);
  assert.equal(out.status,'failed');assert.equal(entry.error,'unclassified:Error');assert.equal(entry.dispatchCorrelation,'proven','the very error a dispatch threw reached the harness');assert.equal(entry.dispatch.category,'sql_other');assert.deepEqual(entry.phase,{phase:'setup',step:'checkpoint-table'});clean(out);
 }
 // P1.3: an EARLIER recovered failed dispatch followed by an unrelated local failure is NOT attributed to it; the earlier record stays in the bounded history; reaper setup has its own context
 {
  const file=world();const fake=fakeEndpoint(file);
  const fetchImpl=async(url,init)=>{if(init.body&&init.body.includes('"SELECT 1"'))return resp(400,{success:false,errors:[{code:7500,message:'raw provider '+SENTINEL}]});return fake.fetchImpl(url,init);};
  const {env,stats,diagnostics}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{}});
  const hooks={reaper:async(run,at)=>{at({phase:'setup',step:'reaper-seed'});await attempt(()=>env.DB.prepare('SELECT 1').first());at({phase:'setup',step:'after-recovery'});const e=new Error('local '+SENTINEL);e.code='RAW CODE '+SENTINEL;throw e;}};
  const out=await runCases({env,stats,diagnostics,sizes:[1001],fillCounts:[5],mode:'offline',hooks});
  const entry=out.report.at(-1);
  assert.equal(out.status,'failed');assert.equal(entry.dispatch,null);assert.equal(entry.dispatchCorrelation,'none');assert.equal(entry.error,'unclassified:Error');assert.deepEqual(entry.phase,{phase:'setup',step:'after-recovery'});
  assert.equal(out.diagnostics.history.length,1);assert.equal(out.diagnostics.history[0].context.step,'reaper-seed');clean(out);
 }
}
// Controller re-review P1.3a / P1.2a of #1554: a real allow-list (not a shape regex), the outer CLI boundary, proven vs candidate attribution, ambiguous non-2xx writes
{
 const M=await import('../scripts/events-staging-measure.mjs');
 const {runCases,main,errorToken,safeMessage,Refusal}=M;
 const resp=(status,payload)=>({ok:status>=200&&status<300,status,json:async()=>{if(payload===undefined)throw new Error('not json');return payload;}});
 const attempt=async fn=>{try{await fn();return null;}catch(error){return error;}};
 const LOWER='private_token_fixture_7c1e';
 const clean=value=>{const text=JSON.stringify(value);assert.ok(!text.includes(LOWER),'a lower-snake sentinel leaked');};
 // the allow-list: a shape that merely LOOKS owned is not owned
 {
  const foreignCode=Object.assign(new Error('x'),{code:LOWER});assert.equal(errorToken(foreignCode),'unclassified:Error');
  assert.equal(errorToken(Object.assign(new Error('x'),{code:'event_record_unavailable'})),'event_record_unavailable');
  assert.equal(errorToken(Object.assign(new Error('x'),{code:'write_uncertain'})),'write_uncertain');
  const foreignRefusal=new Error('refused: '+LOWER);assert.equal(safeMessage(foreignRefusal,'preflight failed'),'preflight failed: unclassified:Error');
  assert.equal(safeMessage(new Refusal('refused: the scratch Events namespace is not empty (use a fresh database)'),'x'),'refused: the scratch Events namespace is not empty (use a fresh database)');
  assert.equal(safeMessage(new BudgetExceeded('requests',5,5),'x'),'events staging budget exceeded: requests 5/5');
  assert.equal(safeMessage(Object.assign(new Error('m '+LOWER),{name:'MadeUpError'}),'measurement failed'),'measurement failed: unclassified:Error');
 }
 // a foreign `refused:` message and a lower-snake code thrown through a preflight read and through the outer CLI path are never printed
 {
  const file=world();const good=fakeEndpoint(file,{metadata:META});
  const scratch={EVENTS_STAGING_SCRATCH_ACCOUNT_ID:'c'.repeat(32),EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:META.uuid,EVENTS_STAGING_SCRATCH_DATABASE_NAME:META.name};
  const flags=['--provider','--confirm-scratch',META.name,'--approved-account','c'.repeat(32),'--approved-database-id',META.uuid,'--expect-schema',String(SCHEMA),'--max-requests','5000','--max-statements','50000','--max-bound-values','5000000','--max-request-bytes','200000000','--max-seconds','600','--refs','1001','--fills','5'];
  const throwing=async(url,init)=>{if(init.method==='GET'){const e=new Error('refused: '+LOWER);e.code=LOWER;throw e;}return good.fetchImpl(url,init);};
  const out=await main(flags,scratch,{fetchImpl:throwing});
  assert.equal(out.status,'refused');clean(out);
  // the real CLI entry: exit status stays typed, stderr/stdout carry no raw text
  const {spawnSync}=await import('node:child_process');
  const run=spawnSync(process.execPath,['scripts/events-staging-measure.mjs','--provider','--confirm-scratch',LOWER],{encoding:'utf8',env:{...process.env,EVENTS_STAGING_SCRATCH_ACCOUNT_ID:'c'.repeat(32),EVENTS_STAGING_SCRATCH_API_TOKEN:'t',EVENTS_STAGING_SCRATCH_DATABASE_ID:META.uuid,EVENTS_STAGING_SCRATCH_DATABASE_NAME:'iptv-scratch-events'}});
  assert.equal(run.status,1);assert.ok(!(run.stdout+run.stderr).includes(LOWER),'the CLI refusal never echoes the raw flag value');
  assert.match(run.stderr,/^refused: /);
 }
 // same-step recovered dispatch followed by an unrelated local error: a CANDIDATE, never a proven cause; history kept
 {
  const file=world();const fake=fakeEndpoint(file);
  const fetchImpl=async(url,init)=>{if(init.body&&init.body.includes('"SELECT 1"'))return resp(400,{success:false,errors:[{code:7500,message:'raw '+LOWER}]});return fake.fetchImpl(url,init);};
  const {env,stats,diagnostics}=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{}});
  const hooks={reaper:async(run,at)=>{at({phase:'setup',step:'same-step'});await attempt(()=>env.DB.prepare('SELECT 1').first());throw Object.assign(new Error('local '+LOWER),{code:LOWER});}};
  const out=await runCases({env,stats,diagnostics,sizes:[1001],fillCounts:[5],mode:'offline',hooks});
  const entry=out.report.at(-1);
  assert.equal(out.status,'failed');assert.equal(entry.dispatch,null,'not named a cause');assert.equal(entry.dispatchCorrelation,'candidate');assert.equal(entry.candidateDispatch.category,'sql_other');assert.equal(entry.error,'unclassified:Error');
  assert.equal(out.diagnostics.history.length,1);clean(out);
  // the SAME error object a dispatch threw is proven
  const g=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{}});
  const thrown=await attempt(()=>g.env.DB.prepare('SELECT 1').first());
  assert.equal(g.diagnostics.attribute(thrown).correlation,'proven');assert.equal(g.diagnostics.attribute(new Error('other')).correlation,'candidate');
 }
 // P1.2a: ambiguous non-2xx writes are typed uncertainty with no redispatch; explicit rejection stays a rejection
 for(const [label,handler,category] of [['408',()=>resp(408,{success:false,errors:[{code:1,message:'x'}]}),'timeout'],['unparseable 4xx',()=>resp(400,undefined),'malformed_envelope'],['4xx without errors',()=>resp(400,{success:false}),'ambiguous_response'],['4xx non-envelope',()=>resp(404,{message:'x'}),'ambiguous_response'],['200 success false without errors',()=>resp(200,{success:false}),'ambiguous_response']]){
  let sent=0;const h=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:async(...args)=>{sent++;return handler(...args);},budget:{}});
  const error=await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run());
  assert.equal(error?.code,'write_uncertain',label);assert.equal(sent,1,label+': no redispatch');assert.deepEqual([h.diagnostics.last.outcome,h.diagnostics.last.category],['unknown',category],label);
  const read=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:async(...args)=>handler(...args),budget:{}});
  const readError=await attempt(()=>read.env.DB.prepare('SELECT 1').first());assert.ok(readError&&readError.code!=='write_uncertain',label+': a read stays an ordinary failure');assert.equal(read.diagnostics.last.outcome,'read_no_effect');
 }
 {
  const h=createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:async()=>resp(422,{success:false,errors:[{code:7500,message:'UNIQUE constraint failed'}]}),budget:{}});
  assert.notEqual((await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run()))?.code,'write_uncertain');assert.deepEqual([h.diagnostics.last.outcome,h.diagnostics.last.category],['rejected','sql_unique_constraint']);
 }
}
// bounded SQL-read retries: transient refusals recover; writes, credentials and ordinary SQL rejections never retry
{
 const resp=(status,payload,headers)=>({ok:status>=200&&status<300,status,headers:headers&&{get:name=>{const key=String(name).toLowerCase();for(const [k,v] of Object.entries(headers))if(String(k).toLowerCase()===key)return v;return null;}},json:async()=>{if(payload===undefined)throw new Error('not json');return payload;}});
 const good=()=>resp(200,{success:true,result:[{success:true,results:[{n:1}],meta:{rows_read:1,rows_written:0}}]});
 const mk=(handler,{retries=4}={})=>{let n=0;const sent=[];const sleeps=[];const fetchImpl=async(url,init)=>{n++;sent.push(init.body?JSON.parse(init.body):null);return handler(n,init);};return {...createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{},retries,sleep:async ms=>sleeps.push(ms)}),sent,sleeps};};
 const attempt=async fn=>{try{return await fn();}catch(error){return error;}};
 {
  const h=mk(n=>n===1?resp(429,{success:false,errors:[{code:971,message:'rate limited'}]},{'Retry-After':'7'}):good());
  const row=await h.env.DB.prepare('SELECT 1 AS n').first();
  assert.deepEqual(row,{n:1});assert.equal(h.sent.length,2);assert.equal(h.stats.retries,1);assert.deepEqual(h.sleeps,[7000]);
 }
 {
  const h=mk(n=>n===1?resp(503,{success:false,errors:[{code:7500,message:'D1 DB is overloaded'}]}):good());
  assert.deepEqual(await h.env.DB.prepare('SELECT 1 AS n').first(),{n:1});assert.equal(h.sent.length,2);assert.equal(h.stats.retries,1);assert.equal(h.sleeps[0],2000);
 }
 {
  const h=mk(n=>n===1?resp(200,{success:false,errors:[{code:7500,message:'too many resources in a 10 second window: overloaded'}]}):good());
  assert.deepEqual(await h.env.DB.prepare('SELECT 1 AS n').first(),{n:1});assert.equal(h.sent.length,2);assert.equal(h.diagnostics.last.category,'sql_busy_or_timeout');
 }
 {
  let resets=0;const h=mk(n=>{if(n===1){resets++;const e=new TypeError('fetch failed');e.cause={code:'ECONNRESET'};throw e;}return good();});
  assert.deepEqual(await h.env.DB.prepare('SELECT 1 AS n').first(),{n:1});assert.equal(h.sent.length,2);assert.equal(resets,1);assert.equal(h.sleeps[0],100);
 }
 {
  const h=mk(()=>resp(429,{success:false,errors:[{code:971,message:'still limited'}]}));
  const error=await attempt(()=>h.env.DB.prepare('SELECT 1').first());
  assert.ok(error);assert.equal(error.retryable,true);assert.equal(h.sent.length,5);assert.equal(h.stats.retries,4);assert.equal(h.diagnostics.failureCount,5);
 }
 {
  const h=mk(()=>resp(503,{success:false,errors:[{code:1,message:'x'}]}));
  const error=await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run());
  assert.equal(error?.code,'write_uncertain');assert.equal(h.sent.length,1,'a write is never retried');assert.equal(h.stats.retries,0);
 }
 {
  const h=mk(()=>resp(401,{success:false,errors:[{code:10000,message:'unauthorized'}]}));
  const error=await attempt(()=>h.env.DB.prepare('SELECT 1').first());
  assert.ok(error);assert.equal(error.retryable,false);assert.equal(h.sent.length,1,'a credential refusal is not retried');
 }
 {
  const h=mk(()=>resp(400,{success:false,errors:[{code:7500,message:'UNIQUE constraint failed'}]}));
  const error=await attempt(()=>h.env.DB.prepare('SELECT 1').first());
  assert.ok(error);assert.equal(error.retryable,false);assert.equal(h.sent.length,1,'an ordinary SQL rejection is not retried');
 }
 {
  const h=mk(n=>n===1?resp(429,{success:false,errors:[{code:971,message:'x'}]}):good(),{retries:0});
  const error=await attempt(()=>h.env.DB.prepare('SELECT 1').first());
  assert.ok(error);assert.equal(h.sent.length,1,'default Events path redispatches nothing');assert.equal(h.stats.retries,0);
 }
}

// WITH RECURSIVE lineage key seeks are SQL reads: a transient HTTP outcome retries. WITH … INSERT/UPDATE never retry.
{
 const resp=(status,payload)=>({ok:status>=200&&status<300,status,json:async()=>{if(payload===undefined)throw new Error('not json');return payload;}});
 const good=()=>resp(200,{success:true,result:[{success:true,results:[{n:1}],meta:{rows_read:1,rows_written:0}}]});
 const mk=(handler,{retries=4}={})=>{let n=0;const sent=[];const fetchImpl=async(url,init)=>{n++;sent.push(init.body?JSON.parse(init.body):null);return handler(n,init);};return {...createHttpD1Env({endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl,budget:{},retries,sleep:async()=>{}}),sent};};
 const attempt=async fn=>{try{return await fn();}catch(error){return error;}};
 const LINEAGE='WITH RECURSIVE k(key) AS (SELECT min(film_id) FROM prediction_lineage WHERE film_id>? UNION ALL SELECT (SELECT min(film_id) FROM prediction_lineage WHERE film_id>k.key) FROM k WHERE k.key IS NOT NULL LIMIT ?) SELECT key FROM k WHERE key IS NOT NULL';
 {
  const h=mk(n=>n===1?resp(503,{success:false,errors:[{code:7500,message:'D1 DB is overloaded'}]}):good());
  assert.deepEqual(await h.env.DB.prepare(LINEAGE).bind('',50).first(),{n:1});
  assert.equal(h.sent.length,2,'a WITH RECURSIVE SELECT retries');assert.equal(h.stats.retries,1);
  assert.equal(h.diagnostics.last.access,'read');assert.notEqual(h.diagnostics.last.outcome,'unknown');
 }
 {
  const h=mk(n=>n===1?resp(429,{success:false,errors:[{code:971,message:'rate limited'}]}):good());
  assert.deepEqual(await h.env.DB.prepare(LINEAGE).bind('',50).all(),{results:[{n:1}],meta:{rows_read:1,rows_written:0}});
  assert.equal(h.sent.length,2);assert.equal(h.stats.retries,1);
 }
 {
  let resets=0;const h=mk(n=>{if(n===1){resets++;const e=new TypeError('fetch failed');e.cause={code:'ECONNRESET'};throw e;}return good();});
  assert.deepEqual(await h.env.DB.prepare(LINEAGE).bind('',50).first(),{n:1});
  assert.equal(h.sent.length,2);assert.equal(resets,1);
 }
 {
  const h=mk(n=>n===1?resp(503,{success:false,errors:[{code:1,message:'x'}]}):good());
  const out=await h.env.DB.batch([h.env.DB.prepare(LINEAGE).bind('',50)]);
  assert.equal(out[0].success,true);assert.equal(h.sent.length,2);assert.equal(h.stats.retries,1);
 }
 {
  const h=mk(()=>resp(503,{success:false,errors:[{code:1,message:'x'}]}));
  const error=await attempt(()=>h.env.DB.prepare('WITH RECURSIVE n(i) AS (SELECT 1) INSERT INTO t (a) VALUES (1)').run());
  assert.equal(error?.code,'write_uncertain');assert.equal(h.sent.length,1,'WITH … INSERT is never retried');assert.equal(h.stats.retries,0);
  assert.equal(h.diagnostics.last.access,'write');assert.equal(h.diagnostics.last.outcome,'unknown');
 }
 {
  const h=mk(()=>resp(503,{success:false,errors:[{code:1,message:'x'}]}));
  const error=await attempt(()=>h.env.DB.prepare('UPDATE t SET a=1').run());
  assert.equal(error?.code,'write_uncertain');assert.equal(h.sent.length,1,'UPDATE is never retried');assert.equal(h.stats.retries,0);
 }
 {
  const h=mk(()=>resp(503,{success:false,errors:[{code:1,message:'x'}]}));
  const error=await attempt(()=>h.env.DB.prepare('INSERT INTO t (a) VALUES (1)').run());
  assert.equal(error?.code,'write_uncertain');assert.equal(h.sent.length,1,'INSERT is never retried');
 }
 {
  const h=mk(()=>resp(408,{success:false,errors:[{code:1,message:'x'}]}));
  const error=await attempt(()=>h.env.DB.prepare(LINEAGE).bind('',50).first());
  assert.ok(error);assert.notEqual(error.code,'write_uncertain');assert.equal(h.diagnostics.last.access,'read');assert.equal(h.diagnostics.last.outcome,'read_no_effect');
 }
}

// wall-clock opt-out: seconds may be Infinity; quantity budgets and invalid seconds stay refused
{
 const file=world();
 const dummy={endpoint:'https://x.test/c',accountId:'a'.repeat(32),apiToken:'t',databaseId:'b'.repeat(36),fetchImpl:async()=>({ok:true,status:200,json:async()=>({success:true,result:[]})})};
 assert.throws(()=>createHttpD1Env({...dummy,budget:{seconds:0}}),/budget seconds must be a positive number/);
 assert.throws(()=>createHttpD1Env({...dummy,budget:{seconds:NaN}}),/budget seconds must be a positive number/);
 assert.throws(()=>createHttpD1Env({...dummy,budget:{seconds:-1}}),/budget seconds must be a positive number/);
 assert.throws(()=>createHttpD1Env({...dummy,budget:{requests:Infinity}}),/budget requests must be a positive number/);
 assert.throws(()=>createHttpD1Env({...dummy,budget:{statements:Infinity}}),/budget statements must be a positive number/);
 const open=createHttpD1Env({...dummy,budget:{seconds:Infinity}});
 assert.equal(open.limit.seconds,Infinity);
 const typed=new BudgetExceeded('seconds',7200,8414);
 assert.equal(typed.code,'budget_exceeded');assert.equal(typed.name,'BudgetExceeded');assert.equal(typed.what,'seconds');
 const realNow=Date.now;
 {
  const {env,fake}=connect(file,{seconds:Infinity,requests:5});
  Date.now=()=>realNow()+8*3600*1000;
  try{await env.DB.prepare('SELECT 1 AS n').first();}finally{Date.now=realNow;}
  assert.equal(fake.log.requests,1,'an eight-hour wall does not kill when seconds is Infinity');
 }
 {
  const {env,fake}=connect(file,{seconds:1,requests:5});
  Date.now=()=>realNow()+2000;
  try{
   try{await env.DB.prepare('SELECT 1 AS n').first();assert.fail('expected seconds budget');}
   catch(error){assert.equal(error.code,'budget_exceeded');assert.equal(error.what,'seconds');assert.equal(error.name,'BudgetExceeded');}
  }finally{Date.now=realNow;}
  assert.equal(fake.log.requests,0,'the refused request was never sent');
 }
}

console.log('events-d1-http-env: ok');

{
 // Optional pacing spaces request starts; without it nothing sleeps.
 const waits=[];
 const fake=fakeEndpoint(world());
 const paced=createHttpD1Env({endpoint:'https://api.example.test/client/v4',accountId:'a'.repeat(32),apiToken:'token',databaseId:'b'.repeat(36),fetchImpl:fake.fetchImpl,minIntervalMs:60000,sleep:async ms=>{waits.push(ms);}});
 await paced.env.DB.prepare('SELECT 1').all();
 await paced.env.DB.prepare('SELECT 1').all();
 await paced.env.DB.prepare('SELECT 1').all();
 assert.equal(waits.length,2);
 assert.ok(waits[0]>50000&&waits[0]<=60000&&waits[1]>110000&&waits[1]<=120000,JSON.stringify(waits));
}

{
 // Opt-in: a 429 (not executed) is waited out and sent again, writes included; a 500 on a write is never retried.
 const fake=fakeEndpoint(world());
 let answers=[429,429];
 const fetchImpl=async(...a)=>{const status=answers.shift();return status?new Response(JSON.stringify({success:false,errors:[{message:'limited'}]}),{status}):fake.fetchImpl(...a);};
 const waits=[];
 const make=extra=>createHttpD1Env({endpoint:'https://api.example.test/client/v4',accountId:'a'.repeat(32),apiToken:'token',databaseId:'b'.repeat(36),fetchImpl,sleep:async ms=>{waits.push(ms);},...extra});
 const write=env=>env.env.DB.prepare('DELETE FROM schema_contract WHERE id=999').run();
 await write(make({rateLimitWaitsMs:[10,20]}));
 assert.deepEqual(waits,[10,20]);
 answers=[429];
 await assert.rejects(()=>write(make({})),WriteUncertain);
 answers=[429,429];
 await assert.rejects(()=>write(make({rateLimitWaitsMs:[10]})),WriteUncertain);
 answers=[500];
 await assert.rejects(()=>write(make({rateLimitWaitsMs:[10]})),WriteUncertain);
}
