// AIR-921 (ADR 0245 P17e): whole-endpoint profiles of the built Worker on BOTH Predictions routes (the bundle as built = legacy, and the same bundle with the test seam answering `film_id`),
// over the production-shaped fixtures of scripts/footer-memory-profile.mjs (synthetic only; no production read).
//  1. GET /api/enrichment/footer/status at ~11,000 and ~21,000 candidates (9,300 and 18,800 Discovery rows), cold (first request) and warm (second request in the same isolate): statements, rows,
//     serialized bytes, wall, CPU, sampled and deterministic live heap. The fixtures carry the same current predictions on both authorities (RELATIONAL=1), and the `film_id` seam has synthetic
//     P11 providers (X1 admission, selection context, canonical recovery), so both routes compute the WHOLE footer: no degraded block, the same collection, coverage from each route's own
//     authority, no legacy prediction table read under `film_id`, within the 128 MB Worker heap. D1 invocations (a batch = one) are recorded: under `film_id` they exceed
//     D1's 1,000 per invocation, an open P11 prerequisite (evidence), not asserted away. 21,000 Discovery rows: only `catalog` is degraded, the same on both routes (existing Discovery bound).
//  2. The owner Limbo scenario (/api/admin/limbo then /api/admin/identity-work, sequential): legacy at --max-old-space-size=70, `film_id` (computed queue on the real P5 planner) at 128,
//     because it does not fit 70 MB yet (open P11 prerequisite); both 200/200, `film_id` reads no legacy prediction table.
// Recorded in docs/evidence/prediction/air-921-p17e-bundle-integration-2026-12-13.md.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {nodeSqliteOrSkip,nonFunctional} from './suite-gate.mjs';
import {PREDICTION_WIRING_LINE} from '../scripts/bundle-scope.mjs';

// Core: the profiler's `--route` option finds the seam by the same line the bundle is built with (it reads it from the source text so the import does not weigh on the measured heap).
{
 const text=fs.readFileSync('scripts/bundle-scope.mjs','utf8'),profiler=fs.readFileSync('scripts/footer-memory-profile.mjs','utf8');
 const literal=text.match(/export const PREDICTION_WIRING_LINE=('[^']*');/);
 assert.ok(literal,'bundle-scope declares the seam line as one literal the profiler can read');
 assert.equal(JSON.parse(literal[1].replace(/^'|'$/g,'"')),PREDICTION_WIRING_LINE);
 assert.ok(profiler.includes("match(/export const PREDICTION_WIRING_LINE=('[^']*');/)"),'the profiler reads the same literal');
}

nonFunctional('prediction-p17e-production-size',()=>{
 if(!nodeSqliteOrSkip('prediction-p17e-production-size'))return;
 const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});
 assert.equal(built.status,0,built.stderr);
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p17e-profile-'));
 const script=path.resolve('scripts/footer-memory-profile.mjs');
 const fixtures=catalog=>{
  const dir=path.join(root,'fx-'+catalog);
  const out=spawnSync(process.execPath,['--no-warnings',script,'--build','--fixtures',dir],{encoding:'utf8',maxBuffer:1<<24,env:{...process.env,CATALOG:String(catalog),RELATIONAL:'1'}});
  assert.equal(out.status,0,out.stderr);return dir;
 };
 const run=(dir,args,{heap=128,gc=false}={})=>{
  const out=spawnSync(process.execPath,['--no-warnings',...(gc?['--expose-gc']:[]),'--max-semi-space-size=1','--max-old-space-size='+heap,script,'--fixtures',dir,'--freeze',...args],{encoding:'utf8',maxBuffer:1<<24,timeout:240000});
  assert.equal(out.status,0,out.stderr);
  return JSON.parse(out.stdout.trim().split('\n').at(-1));
 };
 const report={};
 // Footer candidates = the Discovery catalog + 1,100 Watchlist films + 1,500 Personal lids: 9,300 rows give ~11,000 candidates and 18,800 rows ~21,000, inside Discovery's
 // READ_CAP and the canonical title read's TITLE_READ_MAX_FILMS (20,000 each), which bound the catalog on either route (checked below at 21,000 rows).
 for(const catalog of [9300,18800]){
  const dir=fixtures(catalog);
  for(const route of ['legacy','film_id']){
   const cold=run(dir,['--route',route,'--requests','1']),warm=run(dir,['--route',route,'--requests','2']),live=run(dir,['--route',route,'--requests','1','--phases'],{gc:true});
   report[catalog+' '+route]={cold:{statements:cold.d1Queries,invocations:cold.d1Invocations,rows:cold.d1Rows,bytes:cold.bodyBytes[0],wallMs:cold.wallMs,cpuMs:cold.cpuMs,peakMB:cold.sampledPeakHeapMB},
    warm:{statements:warm.d1Queries-cold.d1Queries,rows:warm.d1Rows-cold.d1Rows,bytes:warm.bodyBytes[1],wallMs:warm.wallMs-cold.wallMs},livePeakMB:live.livePeakHeapMB,degraded:cold.degraded,legacy:cold.legacyPredictionQueries,
    collection:cold.collection,coverage:cold.coverage,newUnseen:cold.newUnseen};
   assert.deepEqual(cold.degraded,[],catalog+' '+route+': every footer block is computed');
   assert.ok(Number.isInteger(cold.coverage.current)&&cold.coverage.current>0,catalog+' '+route+': current predictions are counted, not unknown or zero');
   assert.deepEqual(warm.statuses,[200,200],catalog+' '+route);assert.equal(warm.writes,0);
   assert.equal(warm.bodyBytes[0],warm.bodyBytes[1],'cold and warm serialize the same body');
   if(route==='film_id')assert.equal(warm.legacyPredictionQueries,0,catalog+': the film_id footer reads no legacy prediction table');
   else assert.ok(warm.legacyPredictionQueries>0,catalog+': the legacy footer reads its authority (the probe is not blind)');
  }
  assert.deepEqual(report[catalog+' film_id'].collection,report[catalog+' legacy'].collection,catalog+': the collection is Personal and catalog only, the same on both routes');
  assert.equal(report[catalog+' film_id'].coverage.confirmed,report[catalog+' legacy'].coverage.confirmed);
  assert.ok(report[catalog+' film_id'].livePeakMB<128,catalog+': the film_id footer stays within the Worker heap: '+JSON.stringify(report));
 }
 {
  const dir=fixtures(21000);
  for(const route of ['legacy','film_id']){
   const cold=run(dir,['--route',route,'--requests','1']);
   report['21000 rows '+route]={degraded:cold.degraded,statuses:cold.statuses,legacy:cold.legacyPredictionQueries};
   assert.deepEqual(cold.statuses,[200]);
   assert.deepEqual(cold.degraded,['catalog'],'21,000 Discovery rows exceed the Discovery READ_CAP: only the catalog block is unknown, the same on both routes, never a prediction block');
   if(route==='film_id')assert.equal(cold.legacyPredictionQueries,0);
  }
 }
 const limboDir=path.join(root,'fx-9300');
 const paths='/api/admin/limbo?limit=25&attention=now,/api/admin/identity-work?limit=25';
 for(const route of ['legacy','film_id']){
  // The 70 MB owner cap holds for the legacy route only. Under `film_id` the pair answers but needs ~93 MB live heap and ~11k D1 queries at this size (identity proof per key): measured at
  // 128 MB and recorded, an open P11 prerequisite in the AIR-921 evidence, never asserted as met.
  const result=run(limboDir,['--paths',paths,'--sequential','--route',route],{heap:route==='legacy'?70:128});
  report['limbo '+route]={statuses:result.statuses,statements:result.d1Queries,invocations:result.d1Invocations,rows:result.d1Rows,bytes:result.bodyBytes,wallMs:result.wallMs,peakMB:result.sampledPeakHeapMB,legacy:result.legacyPredictionQueries};
  assert.equal(result.writes,0);
  if(route==='legacy'){assert.deepEqual(result.statuses,[200,200]);assert.ok(result.d1Queries<=400);}
  else{assert.deepEqual(result.statuses,[200,200],'the film_id Limbo answers from the computed queue (128 MB, see above)');assert.equal(result.legacyPredictionQueries,0);}
 }
 fs.rmSync(root,{recursive:true,force:true});
 console.log(JSON.stringify(report));
 console.log('prediction P17e profile: footer at ~11,000 and ~21,000 candidates, the 21,000-row Discovery bound and the Limbo pair on both routes, no legacy read under film_id, no write');
});
console.log('prediction P17e profile: the profiler seam option reads the bundle seam line');
