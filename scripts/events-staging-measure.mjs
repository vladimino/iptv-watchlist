#!/usr/bin/env node
// AIR-720 (ADR 0240 decision 7): the OFFLINE measurement harness of the exceptional Events staging, over scratch SQLite (the real migrations plus the staged carrier). It reads and
// writes NOTHING else: no network, no R2, no production, no provider database. It runs the real composed paths (stageEvent, planStagedFinalization, the visible replay, a wide fill-once
// mutation, the reaper) with a recording D1 stand-in and prints ONE JSON document: calls, batches, statements, bound parameters, rendered bytes per statement, sqlite rows read/written
// (index writes are NOT counted here: only the provider reports `rows_written` with indexes) and wall time. It is the fixture and accounting a later, separately approved provider
// measurement on an isolated scratch database must reproduce; this script never opens a provider connection and refuses any attempt to (there is no such option).
//
//   node scripts/events-staging-measure.mjs [--refs 1001,5000,20000] [--title-length 28]
//
// Hard budget: the harness stops (exit 2) when a single case exceeds --max-statements-per-case (default 40000 child statements) or --max-seconds-per-case (default 240).
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {migratedD1,switchEventsToD1} from '../tests/event-authority-lib.mjs';
import {d1Standin} from '../tests/d1-standin.mjs';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';

const CARRIER=fs.readFileSync(fileURLToPath(new URL('../migrations/staged/event-generation-staging.sql',import.meta.url)),'utf8');
const args=process.argv.slice(2);
const option=(name,fallback)=>{const at=args.indexOf('--'+name);return at>=0?args[at+1]:fallback;};
if(args.some(arg=>/^--(scratch|database|account|token|production)/.test(arg)))throw new Error('this harness is offline only: there is no provider option');
const SIZES=String(option('refs','1001,5000,20000')).split(',').map(Number).filter(n=>Number.isInteger(n)&&n>0);
const TITLE=Number(option('title-length',28));
const MAX_STATEMENTS=Number(option('max-statements-per-case',40000)),MAX_SECONDS=Number(option('max-seconds-per-case',240));
const AT='2026-12-05T10:00:00.000Z';
const pad=(text,length)=>(text+'х'.repeat(length)).slice(0,length);
const refs=(n,fills=0)=>[...Array.from({length:Math.max(n-2,0)},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`https://letterboxd.com/film/${pad('slug-'+i,22)}/`,title:pad('Фильм '+i,TITLE),year:1950+(i%75),tmdb:String(100000+i)})),
 ...[0,1].slice(0,Math.min(2,n)).map(i=>({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:`https://letterboxd.com/film/gone-${i}/`,title:pad('Ушёл '+i,TITLE),year:1990+i,...(i<fills?{rating:4,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}:{})}))];
const event=(n,fills=0)=>({id:`slot-measure-${n}`,type:'watchlist',occurredAt:AT,details:{outcome:'ok',added:n-2,removed:2},refs:refs(n,fills),sources:[]});

function world(){
 const file=migratedD1();
 const apply=sqliteSync(['-bail',file],{input:CARRIER,encoding:'utf8',maxBuffer:1<<28});
 if(apply.status!==0)throw new Error('carrier did not apply: '+apply.stderr);
 switchEventsToD1(file);
 const stats={batches:0,statements:0,maxStatementsInBatch:0,maxBinds:0,maxBytes:0,calls:0};
 const rowStats={read:0,written:0};
 const base=d1Standin(file,{rowStats});
 const note=item=>{const binds=(item.text.match(/'(?:[^']|'')*'|\b\d+(?:\.\d+)?\b/g)??[]).length;stats.maxBinds=Math.max(stats.maxBinds,binds);stats.maxBytes=Math.max(stats.maxBytes,Buffer.byteLength(item.text));};
 const DB=new Proxy(base,{get(target,key){
  if(key==='batch')return async list=>{stats.batches++;stats.calls++;stats.statements+=list.length;stats.maxStatementsInBatch=Math.max(stats.maxStatementsInBatch,list.length);list.forEach(note);return target.batch(list);};
  if(key==='prepare')return sql=>({bind:(...params)=>{const statement=target.prepare(sql).bind(...params);return statement;},first:()=>{stats.calls++;return target.prepare(sql).first();},all:()=>{stats.calls++;return target.prepare(sql).all();},run:()=>{stats.calls++;return target.prepare(sql).run();}});
  const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 return {file,env:{DB},stats,rowStats};
}
const timed=async(label,work,w)=>{
 const before={...w.stats},rows={...w.rowStats},start=process.hrtime.bigint();
 const value=await work();
 const seconds=Number(process.hrtime.bigint()-start)/1e9;
 if(seconds>MAX_SECONDS||w.stats.statements-before.statements>MAX_STATEMENTS){console.error(JSON.stringify({stopped:label,seconds,statements:w.stats.statements-before.statements}));process.exit(2);}
 return {case:label,seconds:Number(seconds.toFixed(3)),batches:w.stats.batches-before.batches,statements:w.stats.statements-before.statements,calls:w.stats.calls-before.calls,
  sqliteRowsRead:w.rowStats.read-rows.read,sqliteRowsWritten:w.rowStats.written-rows.written,maxStatementsInBatch:w.stats.maxStatementsInBatch,maxBoundValuesInStatement:w.stats.maxBinds,maxRenderedStatementBytes:w.stats.maxBytes,value};
};
const report=[];
for(const n of SIZES){
 const w=world();
 const first=await timed(`publish ${n} refs (open, append chunks, finalize)`,()=>Store.publishEvent(w.env,event(n),{stageBudget:Number.MAX_SAFE_INTEGER}),w);
 first.value={outcome:first.value.outcome,seq:first.value.seq};report.push(first);
 const replay=await timed(`visible replay of ${n} refs`,()=>Store.publishEvent(w.env,event(n),{stageBudget:Number.MAX_SAFE_INTEGER}),w);
 replay.value={outcome:replay.value.outcome};report.push(replay);
 const fill=await timed(`one fill-once mutation of ${n} refs`,()=>Store.publishEvent(w.env,event(n,1),{stageBudget:Number.MAX_SAFE_INTEGER}),w);
 fill.value={outcome:fill.value.outcome,rev:fill.value.rev};report.push(fill);
 const reap=await timed(`reaper over an abandoned set of ${n} refs`,async()=>{
  const e={...event(n),id:`slot-abandoned-${n}`};
  await Store.stageEvent(w.env,e,{budget:Store.makeStageBudget(Number.MAX_SAFE_INTEGER)}).catch(()=>null);
  sqliteSync(['-bail',w.file],{input:`DROP TRIGGER event_stage_update_guard; UPDATE event_stage SET touched_at='2020-01-01T00:00:00.000Z' WHERE event_id='${e.id}';\n${CARRIER.match(/CREATE TRIGGER event_stage_update_guard[\s\S]*?\nEND;/)[0]}`});
  let steps=0,step;do{step=await Store.reapAbandonedStage(w.env,{olderThan:'2021-01-01T00:00:00.000Z'});steps++;}while(!step.done&&steps<10000);
  return {steps,perCallDeleteCap:Store.REAP_RANGE};
 },w);
 report.push(reap);
}
console.log(JSON.stringify({harness:'events-staging-measure',offline:true,provider:false,staging:{STAGE_BATCH_STATEMENTS:Store.STAGE_BATCH_STATEMENTS,REFS_PER_STATEMENT:Store.REFS_PER_STATEMENT,STAGE_DEFAULT_CALLS:Store.STAGE_DEFAULT_CALLS},report},null,1));
