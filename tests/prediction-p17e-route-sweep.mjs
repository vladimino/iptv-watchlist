// AIR-921 (ADR 0245 P17e): no ordinary reader of the OLD Predictions authority under the new route. Every GET read route and every MCP read tool of the REAL built Worker (the inventory of the
// ADR 0107 audit, tests/get-write-baseline.mjs) is requested with the ONE route seam replaced by a test seam answering `film_id`, in the D1 scenario and in the canonical Film world. A statement that
// names a legacy per-Film, queue, lineage or recovery table, or an R2 read of a legacy per-Film prediction object or of the queue mirror, is a bypass unless the reader is listed below with the reason
// it is not an ordinary Predictions reader. The same sweep on the dormant bundle shows the legacy route still reads its authority (the sweep is not blind).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {loadBundle,buildScenario,buildFilmWorld,Probe,effectsOf,AUD,OWNER} from './get-write-audit-lib.mjs';
import {PREFIX_ROUTES,QUERY,SAMPLES,MCP_READ_TOOLS,MCP_PUBLICATION_ARGUMENTS} from './get-write-baseline.mjs';
import {PREDICTION_WIRING_LINE} from '../scripts/bundle-scope.mjs';
import {LEGACY_TABLES,SEAM_LINE} from './prediction-p17e-bundle-lib.mjs';

const bundle=await loadBundle(),source=bundle.source;
assert.equal(source.split(PREDICTION_WIRING_LINE).length-1,1,'the route seam is one line of the bundle');
assert.ok(!source.includes('__P17E_SEAM__'),'the production bundle never names the test seam');
// The seam variant: the same bundle text with only the seam line replaced, imported as its own module.
const seamFile=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p17e-sweep-')),'index.p17e-seam.js');
process.on('exit',()=>{try{fs.rmSync(path.dirname(seamFile),{recursive:true,force:true});}catch{}});
fs.writeFileSync(seamFile,source.replace(PREDICTION_WIRING_LINE,SEAM_LINE));
let seamRoute={route:'film_id',token:'sweep'};
globalThis.__P17E_SEAM__={route:async()=>seamRoute};
const seamWorker=(await import(pathToFileURL(seamFile).href)).default;
const seamBundle={worker:seamWorker,seeded:{worker:seamWorker},source};

const exact=new Set();
for(const match of source.matchAll(/(?:url\.pathname|path)==='(\/api\/[^']+)'&&request\.method==='GET'/g))exact.add(match[1]);
for(const match of source.matchAll(/\[((?:'\/api\/[^']+',?)+)\]\.includes\((?:url\.pathname|path)\)&&request\.method==='GET'/g))for(const item of match[1].split(','))exact.add(item.slice(1,-1));
const readRoutes=[...new Set([...exact].sort().map(route=>route+(QUERY[route]||'')).concat(Object.values(PREFIX_ROUTES).flat().filter(Boolean),SAMPLES))];
assert.ok(readRoutes.length>=25,'the sweep sees '+readRoutes.length+' read routes');

const LEGACY_R2=/^(get|head):enrichment\/(films\/[^/]+\/(predictions|fingerprint)\.json|prediction-queue\.json|view-index\.json)$/;
const legacyReadsOf=result=>[
 ...result.texts.filter(text=>LEGACY_TABLES.test(text)&&!/sqlite_master/.test(text)).map(text=>'d1:'+text.replace(/\s+/g,' ').slice(0,140)),
 ...result.r2Reads.filter(read=>LEGACY_R2.test(read)).map(read=>'r2:'+read),
];

// One probe for the whole run: a Worker module caches the Access signing keys of the first probe.
const probe=Probe(bundle);
async function sweep(target,scenario){
 probe.target=target;
 const out={};
 for(const route of readRoutes){
  const result=await probe.run(scenario,[route,{method:'GET'}]);
  const reads=legacyReadsOf(result),effects=effectsOf(result);
  if(reads.length)out['GET '+route]=reads;
  if(effects.length)out['GET '+route+' effects']=effects;
 }
 const listing=await probe.run(scenario,null,{mcp:{method:'tools/list'}});if(!JSON.parse(listing.body||'{}').result)throw new Error('tools/list '+listing.status+' '+String(listing.body||listing.error).slice(0,300));
 for(const tool of JSON.parse(listing.body).result.tools){
  const read=MCP_READ_TOOLS[tool.name];
  if(!read)continue;
  const result=await probe.run(scenario,null,{mcp:{name:tool.name,arguments:read.arguments||{}}});
  const reads=legacyReadsOf(result),effects=effectsOf(result);
  if(reads.length)out['MCP '+tool.name]=reads;
  if(effects.length)out['MCP '+tool.name+' effects']=effects;
 }
 // AIR-1093: the diagnostics moved to /mcp/ops and stay in the sweep.
 const env={MCP_OPS_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
 const ops=await probe.run(scenario,null,{env,mcp:{path:'/mcp/ops',method:'tools/list'}});
 for(const tool of JSON.parse(ops.body).result.tools){
  if(tool.annotations?.readOnlyHint!==true||tool.name==='probe_read')continue;
  const result=await probe.run(scenario,null,{env,mcp:{path:'/mcp/ops',name:tool.name,arguments:MCP_PUBLICATION_ARGUMENTS['/mcp/ops '+tool.name]||{}}});
  const reads=legacyReadsOf(result),effects=effectsOf(result);
  if(reads.length)out['MCP '+tool.name]=reads;
  if(effects.length)out['MCP '+tool.name+' effects']=effects;
 }
 return out;
}

// Legacy-only operator paths (inventory: docs/evidence/prediction/air-921-p17e-bundle-integration-2026-12-13.md). Each reads a control record of an operator procedure by its own id, never Film
// prediction state; it stays on the old authority until P12 retires it.
const LEGACY_ONLY_OPERATOR=new Map([
 ['GET /api/admin/prediction-recovery-intent/cohort?id=pr_000000000000000000000000','the receipt of an owner-confirmed recovery cohort, read by cohort id (prediction_recovery_cohort); no Film prediction fact'],
]);
// An effect a request has on the dormant bundle is the ADR 0107 baseline (tests/get-write-audit.mjs owns it); a non-legacy route may add none.
let baselineEffects={};
const bypassesOf=found=>Object.keys(found).filter(entry=>entry.endsWith(' effects')?JSON.stringify(found[entry])!==JSON.stringify(baselineEffects[entry]):!LEGACY_ONLY_OPERATOR.has(entry));

const scenarios=[await buildScenario('d1'),await buildFilmWorld()];
const failures=[];
for(const scenario of scenarios){
 const dormant=await sweep(bundle,scenario);
 baselineEffects=Object.fromEntries(Object.entries(dormant).filter(([entry])=>entry.endsWith(' effects')));
 // Not blind: the legacy route of the same bundle reads its authority through the queue, footer, view and diagnostics readers.
 for(const entry of ['GET /api/enrichment/queue/status','MCP prediction_queue_overview','MCP prediction_film_diagnostics'])if(!dormant[entry])failures.push(scenario.name+': the dormant bundle does not read the legacy authority for '+entry+'; the sweep would be blind');
 for(const route of [{route:'film_id',token:'sweep'},{route:'mystery',token:'sweep'}]){
  seamRoute=route;
  const found=await sweep(seamBundle,scenario);
  for(const entry of bypassesOf(found))failures.push(scenario.name+' route '+route.route+' '+entry+': '+found[entry].join(' | '));
 }
 // A route the seam cannot read at all is closed as well.
 globalThis.__P17E_SEAM__.route=async()=>{throw new Error('unreadable');};
 const unreadable=await sweep(seamBundle,scenario);
 for(const entry of bypassesOf(unreadable))failures.push(scenario.name+' unreadable route '+entry+': '+unreadable[entry].join(' | '));
 globalThis.__P17E_SEAM__.route=async()=>seamRoute;
}
probe.restore();
for(const [entry] of LEGACY_ONLY_OPERATOR)assert.ok(readRoutes.some(route=>entry==='GET '+route),'the operator allowlist names a route the sweep no longer requests: '+entry);
assert.deepEqual(failures,[],'ordinary readers of the old Predictions authority under a non-legacy route:\n'+failures.join('\n'));
console.log('prediction P17e route sweep: '+readRoutes.length+' GET routes and the MCP read tools, '+scenarios.length+' scenarios, film_id / unknown / unreadable route: no ordinary legacy read, no effect beyond the dormant baseline');
