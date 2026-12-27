// D1 pacing of the enrichment loops (src/d1-pacing.js): no delay while healthy, 2 s doubling to 30 s under overload or clearly slow statements, halving after clean items, one log line per change; and its wiring into the Film drain
// on the real migrated schema (the wait is a timer, carried delay is returned, a long wait ends the step).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {createPacer,PACE_STEP_WAIT_MS} from '../src/d1-pacing.js';
import {countingEnv,drain} from '../src/catalog-enrichment-drain.js';
import {run} from '../src/catalog-enrichment-workflow.js';

const lines=[];const warn=console.warn;
console.warn=message=>{try{const parsed=JSON.parse(message);if(parsed?.event==='d1_pacing')lines.push(parsed);}catch{/* not ours */}};

// ---- the ladder ----
{
 const counter={calls:0,ms:0,overloaded:0},waits=[];
 const pace=createPacer({lane:'film',counter,sleep:async ms=>{waits.push(ms);}});
 const item=(calls,msPerCall=20,overloaded=0)=>{counter.calls+=calls;counter.ms+=calls*msPerCall;counter.overloaded+=overloaded;pace.observe();return pace.delayMs;};
 assert.equal(item(10),0);assert.equal(await pace.wait(),0);assert.deepEqual([waits.length,lines.length],[0,0],'healthy work is never delayed');
 assert.deepEqual([1,2,3,4,5,6].map(()=>item(10,20,1)),[2000,4000,8000,16000,30000,30000]);
 assert.equal(lines.length,5,'one line per change, none at the cap');
 assert.equal(await pace.wait(),30000);assert.deepEqual(waits,[30000]);
 assert.equal(item(0),30000,'no statements is not an item');
 assert.deepEqual([1,2,3,4].map(()=>item(10)),[15000,7500,3750,0]);
 assert.equal(item(10,600),2000,'clearly slow statements');assert.equal(lines.at(-1).cause,'slow');
 assert.equal(item(2,600),0,'too few round trips to call them slow');
}
{ // without a timer the pacer is off
 const counter={calls:9,ms:9,overloaded:3},pace=createPacer({lane:'film',counter,delayMs:8000});
 pace.observe();assert.equal(pace.delayMs,0);assert.equal(await pace.wait(),0);
}
{ // the counter of a run sees an `overloaded` answer even when the caller swallows it
 const {env,counter}=countingEnv({DB:{prepare:()=>({bind(){return this;},first:async()=>{throw new Error('D1_ERROR: D1 DB is overloaded.');}}),batch:async()=>[]}});
 await env.DB.prepare('SELECT 1').first().catch(()=>{});
 assert.equal(counter.overloaded,1);
}

// ---- the Film drain ----
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-d1-pacing-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const file=path.join(root,'w.sqlite');
migratedCopy(file);
const T='2026-11-26T10:00:00.000Z';
assert.equal(sqliteSync(['-bail',file],{input:`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`,encoding:'utf8'}).status,0);
let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
const env={DB:d1Standin(file)};
{
 const waits=[];
 const out=await drain(env,{runId:'healthy',clock,tools:{},paceSleep:async ms=>{waits.push(ms);}});
 assert.equal(out.stop,'idle');assert.equal(out.paceMs,undefined);assert.deepEqual(waits,[]);
}
{
 const waits=[];
 const out=await drain(env,{runId:'carried',clock,tools:{},paceMs:8000,paceSleep:async ms=>{waits.push(ms);}});
 assert.equal(out.stop,'idle');assert.deepEqual(waits,[8000],'a carried delay is waited before the first item');assert.equal(out.paceMs,4000,'a clean item halves it');
}
// ---- the Film Workflow: a step that D1 refused raises the delay, and the next step of the instance starts with it ----
{
 let refused=false;
 const real=env.DB;
 const DB=new Proxy(real,{get(target,prop){
  if(prop==='prepare')return sql=>{if(!refused&&/INSERT INTO projection_run \(projection,lease_id/.test(sql)){refused=true;return {bind(){return this;},run:async()=>{throw new Error('D1_ERROR: D1 DB is overloaded.');},first:async()=>{throw new Error('D1_ERROR: D1 DB is overloaded.');},all:async()=>{throw new Error('D1_ERROR: D1 DB is overloaded.');}};}return target.prepare(sql);};
  const value=target[prop];return typeof value==='function'?value.bind(target):value;}});
 const results=[],waits=[];
 const step={do:async(name,fn)=>{const out=await fn();results.push(out);return out;},waitForEvent:async()=>{}};
 const out=await run({DB,CATALOG_ENRICHMENT_WORKFLOW:{create:async()=>{},get:async()=>({sendEvent:async()=>{}})}},{instance:'ce-00000001'},step,{clock,tools:{},paceSleep:async ms=>{waits.push(ms);}});
 assert.equal(out.stop,'idle');assert.deepEqual([results[0].stop,results[0].paceMs],['error_backoff',2000]);assert.deepEqual(waits,[2000]);
}
assert.ok(PACE_STEP_WAIT_MS<600000,'a step ends well before the platform step timeout');
console.warn=warn;
console.log('d1 pacing: ok');
