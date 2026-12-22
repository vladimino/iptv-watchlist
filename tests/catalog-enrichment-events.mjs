import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-927 (owner decision 2026-12-11 on the card; narrows ADR 0211 decision 5 as amended by ADR 0233 and ADR 0247): the technical per-tick Catalog Enrichment event is RETIRED on the LEGACY (R2) route.
// A terminal tick is internal diagnostics only: nothing publishes it, nothing retries it, an undelivered or never-covered tick is not owed, and the tick rows are never rewritten or deleted.
// Offline: the REAL migrations on scratch sqlite, the REAL reconcile (the safety net that used to deliver owed ticks) and a fake R2 that records every put. Synthetic ids; nothing leaves the process.
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as W from '../src/catalog-enrichment-workflow.js';

const HOUR=3600000;
const T='2026-12-11T10:00:00.000Z',Tms=Date.parse(T);
const iso=ms=>new Date(ms).toISOString();
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const bucket=()=>({objects:new Map(),puts:0,async put(key,body){this.puts++;this.objects.set(key,body);}});
const COUNTS=JSON.stringify({films:3,signals:3,units:12,steps:6,statements:420,failedStatements:1,errors:1,stop:'idle',bySource:{tmdb:{requests:3,transport:0,failed:0,cooldownSkips:0}}});
const hasPub=file=>Number(rows(file,"SELECT COUNT(*) AS n FROM pragma_table_info('catalog_enrichment_tick') WHERE name='pub_mode'")[0].n)>0;
const put=(file,id,{end=Tms+60000,state='finished',attempts=0,pub=null}={})=>{const usePub=pub!=null&&hasPub(file);sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts${usePub?',pub_mode':''}) VALUES ('${id}','${iso(end-60000)}',${state==='started'?'NULL':`'${iso(end)}'`},'${state}','${COUNTS}',${attempts}${usePub?','+pub:''})`);};
const snapshot=file=>JSON.stringify(rows(file,'SELECT tick_id,state,finished_at,counts_json,delivered_at,delivery_attempts FROM catalog_enrichment_tick ORDER BY tick_id'));

// ---- the retired delivery surface is gone ----
for(const name of ['deliverTicks','tickEvent','tickEventKey','tickEventInput','dueQuery','DUE_QUERY','owedWhere','DELIVERY_MAX','DELIVERY_RETRY_MS'])assert.equal(S[name],undefined,name+' is retired with the per-tick obligation');

// ---- legacy route: new, old-undelivered, backed-off and frozen-mode ticks publish nothing, ever ----
{
 const file=migrated();
 put(file,'ce-00000001-0');put(file,'ce-00000002-0',{end:Tms+120000,pub:2});put(file,'ce-00000003-0',{end:Tms+180000,attempts:3});put(file,'ce-00000004-0',{state:'started'});
 const before=snapshot(file);
 const r2=bucket();
 const env=()=>({DB:d1Standin(file),BUCKET:r2});
 for(const ms of [HOUR,2*HOUR,9*HOUR,48*HOUR]){
  const out=await W.reconcile(env(),{clock:()=>iso(Tms+ms)});
  assert.equal(out.reason,'not_active','the safety net runs unchanged and starts no producer');
 }
 assert.equal(r2.puts,0,'no R2 object is written for any tick');
 assert.equal(r2.objects.size,0);
 assert.equal(snapshot(file),before,'tick rows are untouched: no delivered_at, no attempt counter, nothing deleted');
 assert.equal(rows(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_tick')[0].n,4);
}

// ---- the Monitor reads the retired obligation truthfully: not pending, not unknown, diagnostics unchanged ----
{
 const file=migrated();
 put(file,'ce-00000001-0');put(file,'ce-00000002-0',{end:Tms+120000,pub:2});
 sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner')`);
 const facts=await S.readMonitorFacts({DB:d1Standin(file)},{now:iso(Tms+HOUR)});
 assert.deepEqual(facts.delivery,{pending:null,retired:true,oldestAt:null,publication:{retired:true}},'a retired obligation: no number at all, so never a zero that reads as delivered, never an unknown and never a count of old ticks');
 assert.deepEqual(facts.lastTick,{state:'finished',startedAt:iso(Tms+60000),finishedAt:iso(Tms+120000)},'the tick diagnostics stay readable');
}

console.log('catalog enrichment events: ok');
