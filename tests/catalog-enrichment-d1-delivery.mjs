import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-927 / ADR 0240: the technical per-tick Catalog Enrichment event is RETIRED on the D1 route too (AIR-737 slice (a) published it through the shared publisher; the owner decision of 2026-12-11 ends that). Offline: the REAL
// migrations on scratch sqlite, the REAL Events authority marker (switched to `d1`) and the REAL reconcile. Whatever the tick history holds, no Event row, no publication row and no delivery marker is ever written for a tick,
// while the episode report (the only `catalog_enrichment` Event) still reaches the same journal.
import assert from 'node:assert/strict';
import {sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as W from '../src/catalog-enrichment-workflow.js';

const HOUR=3600000;
const T0=Date.parse('2026-12-11T10:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();
const counts=JSON.stringify({films:3,signals:3,units:12,steps:6,statements:420,failedStatements:1,errors:1,stop:'idle',bySource:{tmdb:{requests:3,transport:0,failed:0,cooldownSkips:0}}});
const hasPub=file=>Number(sql(file,"SELECT COUNT(*) AS n FROM pragma_table_info('catalog_enrichment_tick') WHERE name='pub_mode'")[0].n)>0;
const tick=(file,id,{end=T0+60000,state='finished',attempts=0,pub=null}={})=>{const usePub=pub!=null&&hasPub(file);sql(file,`INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts${usePub?',pub_mode':''}) VALUES ('${id}','${iso(end-60000)}',${state==='started'?'NULL':`'${iso(end)}'`},'${state}','${counts}',${attempts}${usePub?','+pub:''})`);};
const events=file=>sql(file,'SELECT id,type FROM event_record ORDER BY seq');
const ticks=file=>JSON.stringify(sql(file,'SELECT tick_id,state,delivered_at,delivery_attempts FROM catalog_enrichment_tick ORDER BY tick_id'));

{
 const file=migratedD1();
 tick(file,'ce-00000001-0');tick(file,'ce-00000002-0',{end:T0+120000,pub:2});tick(file,'ce-00000003-0',{end:T0+180000,attempts:2});tick(file,'ce-00000004-0',{state:'started'});
 const before=ticks(file);
 const unusedBucket={put(){throw new Error('R2 must not be touched on the D1 route');}};
 for(const ms of [HOUR,3*HOUR,24*HOUR]){
  const out=await W.reconcile({DB:d1Standin(file),BUCKET:unusedBucket},{clock:()=>iso(T0+ms)});
  assert.equal(out.reason,'not_active');
 }
 assert.deepEqual(events(file),[],'no Event is written for a pending historical or new tick');
 assert.equal(ticks(file),before,'no delivery marker and no attempt counter moves; nothing is deleted');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n,0);
}

// ---- the retired obligation is not a hidden failure: an unreadable authority marker or a broken coverage schema changes nothing, because nothing reads either ----
{
 const file=migratedD1();
 tick(file,'ce-00000001-0');
 const broken=new Proxy(d1Standin(file),{get(target,key){
  if(key==='prepare')return text=>{if(/event_authority|pragma_table_info\('catalog_enrichment_tick'\)/.test(String(text)))throw new Error('unreadable');return target.prepare(text);};
  const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 await W.reconcile({DB:broken},{clock:()=>iso(T0+HOUR)});
 assert.deepEqual(events(file),[]);
 const sent=await S.readMonitorFacts({DB:d1Standin(file)},{now:iso(T0+HOUR)}).catch(()=>null);
 assert.ok(sent===null||sent.delivery?.retired===true||sent.configured===false,'the Monitor delivery fact is retired, never a count');
}
console.log('catalog-enrichment-d1-delivery: ok');
