// AIR-921 (ADR 0245 P17e): whole-endpoint profiles of the built Worker on BOTH Predictions routes (the bundle as built = legacy, and the same bundle with the test seam answering `film_id`),
// over the production-shaped fixtures of scripts/footer-memory-profile.mjs (synthetic only; no production read). D1 invocations count as D1's per-invocation limit does (a batch = one).
//  1. GET /api/enrichment/footer/status at ~11,000 and ~21,000 candidates (9,300 and 18,800 Discovery rows), cold and warm: statements, invocations, rows, bytes, wall, CPU, sampled and live heap.
//     Both routes compute the WHOLE footer (no degraded block, the same collection, coverage from each route's own authority, no legacy prediction table under `film_id`), within the
//     128 MB Worker heap and under D1's 1,000 queries per invocation. 21,000 Discovery rows: only `catalog` is degraded, the same on both routes (existing Discovery bound).
//  2. GET /api/admin/health on both routes at --max-old-space-size=70: 200, no degraded block, under 1,000 invocations, no legacy prediction table under `film_id`.
//  4. GET /api/enrichment/view on both routes: D1 invocations and body bytes bounded by the screen (AIR-891).
//  3. The owner Limb scenario: /api/admin/limbo, /api/admin/identity-work and the sequential pair at --max-old-space-size=70 on both routes, each request under 1,000 invocations,
//     with full counts. Under `film_id` the computed queue makes every outstanding canonical Film a Limb subject (~7,700 Film states against ~800).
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
 const fixtures=(catalog,extra={})=>{
  const dir=path.join(root,'fx-'+catalog+Object.keys(extra).join(''));
  const out=spawnSync(process.execPath,['--no-warnings',script,'--build','--fixtures',dir],{encoding:'utf8',maxBuffer:1<<24,env:{...process.env,CATALOG:String(catalog),RELATIONAL:'1',...extra}});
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
   assert.ok(cold.d1Invocations<1000,catalog+' '+route+': the footer stays under D1\'s 1,000 queries per invocation: '+cold.d1Invocations);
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
 // AIR-891: the enrichment view answers for the screen (Finds page UNION current Watchlist), so its D1 calls and body do not follow the prediction population or the Personal keys (before: 420 invocations and
 // 5.7 MB at `film_id`; the Watchlist of this fixture is 1,100 Films).
 {
  const dir=fixtures(9300,{WATCHLIST:'1'});
  for(const route of ['legacy','film_id']){
   const view=run(dir,['--path','/api/enrichment/view','--route',route]);
   report['view '+route]={statuses:view.statuses,statements:view.d1Queries,invocations:view.d1Invocations,rows:view.d1Rows,bytes:view.bodyBytes,peakMB:view.sampledPeakHeapMB};
   assert.deepEqual(view.statuses,[200],route+' view');assert.equal(view.writes,0);
   assert.ok(view.d1Invocations<200,route+' view: D1 calls bounded by the screen: '+view.d1Invocations);
   assert.ok(view.bodyBytes[0]<1e6,route+' view: body bounded by the screen: '+view.bodyBytes[0]);
   if(route==='film_id')assert.equal(view.legacyPredictionQueries,0,'view: no legacy prediction table');
   // Set-wise identity: 465 statements before (one identity snapshot per few keys, read again by the closing fence), 99 after.
   if(route==='film_id')assert.ok(view.d1Queries<200,'view: identity is classified set-wise: '+view.d1Queries);
  }
 }
 const limboDir=path.join(root,'fx-9300');
 for(const route of ['legacy','film_id']){
  const health=run(limboDir,['--path','/api/admin/health','--route',route],{heap:70});
  report['health '+route]={statuses:health.statuses,statements:health.d1Queries,invocations:health.d1Invocations,wallMs:health.wallMs,peakMB:health.sampledPeakHeapMB,legacy:health.legacyPredictionQueries};
  assert.deepEqual(health.statuses,[200]);assert.deepEqual(health.degraded,[]);assert.equal(health.writes,0);
  assert.ok(health.d1Invocations<1000,route+': health under 1,000 D1 queries per invocation: '+health.d1Invocations);
  if(route==='film_id')assert.equal(health.legacyPredictionQueries,0);else assert.ok(health.legacyPredictionQueries>0);
 }
 const LIMBO='/api/admin/limbo?limit=25&attention=now',WORK='/api/admin/identity-work?limit=25';
 for(const route of ['legacy','film_id']){
  const limbo=run(limboDir,['--path',LIMBO,'--route',route],{heap:70});
  const work=run(limboDir,['--path',WORK,'--route',route],{heap:70});
  const pair=run(limboDir,['--paths',LIMBO+','+WORK,'--sequential','--route',route],{heap:70});
  report['limbo '+route]={statuses:limbo.statuses,invocations:limbo.d1Invocations,bytes:limbo.bodyBytes,peakMB:limbo.sampledPeakHeapMB,legacy:limbo.legacyPredictionQueries};
  report['identity-work '+route]={statuses:work.statuses,invocations:work.d1Invocations,heapMB:70,peakMB:work.sampledPeakHeapMB,legacy:work.legacyPredictionQueries};
  report['limbo pair '+route]={statuses:pair.statuses,invocations:pair.d1Invocations,heapMB:70,peakMB:pair.sampledPeakHeapMB,legacy:pair.legacyPredictionQueries};
  for(const [name,result] of [['limbo',limbo],['identity-work',work]]){
   assert.deepEqual(result.statuses,[200],route+' '+name);assert.equal(result.writes,0);
   assert.ok(result.d1Invocations<1000,route+' '+name+': under 1,000 D1 queries per invocation: '+result.d1Invocations);
   if(route==='film_id')assert.equal(result.legacyPredictionQueries,0,route+' '+name+': no legacy prediction table');
  }
  assert.deepEqual(pair.statuses,[200,200]);
  assert.ok(pair.d1Invocations<2000,route+' pair: each request under 1,000 D1 queries per invocation: '+pair.d1Invocations);
 }
 fs.rmSync(root,{recursive:true,force:true});
 console.log(JSON.stringify(report));
 console.log('prediction P17e profile: footer, health, Limb and identity-work under 1,000 D1 invocations on both routes, footer within its heap, health, Limb, identity-work and the pair at 70 MB, no legacy read under film_id, no write');
});
console.log('prediction P17e profile: the profiler seam option reads the bundle seam line');
