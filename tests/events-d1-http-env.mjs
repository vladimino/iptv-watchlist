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

const CARRIER=fs.readFileSync(new URL('../migrations/staged/event-generation-staging.sql',import.meta.url),'utf8');
export {fakeEndpoint};
const world=()=>{const file=migratedD1();assert.equal(sqliteSync(['-bail',file],{input:CARRIER,encoding:'utf8'}).status,0);switchEventsToD1(file);return file;};
const connect=(file,budget={})=>{const fake=fakeEndpoint(file);return {...createHttpD1Env({endpoint:'https://api.example.test/client/v4',accountId:'a'.repeat(32),apiToken:'token',databaseId:'b'.repeat(36),fetchImpl:fake.fetchImpl,budget}),fake};};
const AT='2026-12-05T10:00:00.000Z';
const refs=(n,tag)=>Array.from({length:n},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`${tag}-${i}`,title:`Фильм ${i}`,year:2000+(i%25),tmdb:String(100000+i)}));
const code=async p=>{try{await p;return null;}catch(error){return error.code||error.name||error.message;}};

// the hard budget is enforced BEFORE a request: nothing is sent past it
{
 const file=world();
 const {env,stats,fake}=connect(file,{requests:2});
 await env.DB.prepare('SELECT 1 AS n').first();await env.DB.prepare('SELECT 2 AS n').first();
 assert.equal(await code(env.DB.prepare('SELECT 3 AS n').first()),'BudgetExceeded');
 assert.equal(fake.log.requests,2,'the refused request was never sent');assert.equal(stats.requests,2);
 const e2=connect(file,{statements:2}).env;
 assert.equal(await code(e2.DB.batch([e2.DB.prepare('SELECT 1').bind(),e2.DB.prepare('SELECT 2').bind(),e2.DB.prepare('SELECT 3').bind()])),'BudgetExceeded');
 const e3=connect(file,{boundValues:3});
 assert.equal(await code(e3.env.DB.prepare('SELECT ?,?,?,?').bind(1,2,3,4).first()),'BudgetExceeded');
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
console.log('events-d1-http-env: ok');
