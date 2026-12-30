// AIR-1295: the census statement over all admitted Films runs as sums over `film_id` ranges. The reference is the same planner with providers that offer no `keys`, `members` or `noInputClock`, which is the single
// statement as it was. Equal answers on a world with every category; on the real providers and the migration chain (workerd D1 meter, deterministic) no statement grows with the catalog and the total does not rise.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import * as S from '../src/film-prediction-selection.js';
import * as P0 from './prediction-p0/index.mjs';
import {PROVIDERS,world} from './film-prediction-selection-lib.mjs';

// ---- equivalence on every category ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const rows=P0.productionCatalog({films:700,seed:1295});
 // active recovery intents on current versions: ready ones wait in recovery, outside the categories
 for(const r of rows.filter(r=>r.pointer?.state==='present').slice(0,40))r.recovery={active:true,expired:false,cohortMatches:true,cohortAt:P0.T0-3600000,deniedVersionId:r.pointer.versionId??'v-'+r.filmId};
 const single=world(rows),reference=await single.planner.diagnostics(single.context);
 assert.ok(S.CATEGORIES.every(name=>reference.categories[name].possibly>0),'every category has waiting work');
 assert.ok(reference.recoveryWaiting>0,'recovery is waiting');
 const keys={sql:'SELECT film_id FROM fx_admission'};
 const members={sql:'SELECT film_id FROM fx_hot WHERE rank IN (0,1,2)'};
 for(const [censusSlice,hot] of [[1,PROVIDERS.hot],[97,PROVIDERS.hot],[97,{...PROVIDERS.hot,members}],[700,{...PROVIDERS.hot,members}],[5000,PROVIDERS.hot]]){
  const sliced=S.createSelectionPlanner(single.db,{providers:{...PROVIDERS,admission:{...PROVIDERS.admission,keys},hot},verdictOf:async()=>new Map(),censusSlice});
  const out=await sliced.diagnostics(single.context);
  assert.deepEqual([out.categories,out.recoveryWaiting],[reference.categories,reference.recoveryWaiting],'slice '+censusSlice);
 }
 // a relation that repeats a Film is still refused
 for(const providers of [{membership:{sql:'SELECT film_id FROM fx_member UNION ALL SELECT film_id FROM fx_member'}},{hot:{sql:PROVIDERS.hot.sql+' UNION ALL '+PROVIDERS.hot.sql}}]){
  const dup=S.createSelectionPlanner(single.db,{providers:{...PROVIDERS,admission:{...PROVIDERS.admission,keys},...providers},verdictOf:async()=>new Map(),censusSlice:97});
  await assert.rejects(dup.diagnostics(single.context),/provider_not_unique/);
 }
}

// ---- the real providers on the migrated schema, D1's own rows_read ----------------------------------------------------------------------------------------------------------------------------------------------
{
 const root=path.join(path.dirname(fileURLToPath(import.meta.url)),'..'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'air1295-')),probe=path.join(dir,'probe.mjs'),out=path.join(dir,'out.json');
 const from=file=>JSON.stringify('file://'+path.join(root,file));
 fs.writeFileSync(probe,`import fs from 'node:fs';
import {buildPlanner} from ${from('src/film-prediction-runtime.js')};
import {createSelectionPlanner} from ${from('src/film-prediction-selection.js')};
import {admissionProvider,canonicalPolicyRelation} from ${from('src/film-prediction-admission-provider.js')};
import {readAvailabilityPriority} from ${from('src/film-prediction-availability-provider.js')};
import {membershipProvider,watchedProvider,recoveryProvider,basisProvider,needProvider} from ${from('src/film-prediction-work-providers.js')};
import {DISCOVERY_ORDER_EXPR} from ${from('src/film-discovery-order.js')};
export default async ({DB,NOW,context,rule,take})=>{
 const priority=(await readAvailabilityPriority(DB,{nowMs:NOW})).providers;
 const {keys,noInputClock,...admission}=admissionProvider({orderExpr:DISCOVERY_ORDER_EXPR,policy:canonicalPolicyRelation()}),{members,...hot}=priority.hot;
 const before=createSelectionPlanner(DB,{verdictOf:async()=>new Map(),providers:{admission,hot,start:priority.start,membership:membershipProvider(),watched:watchedProvider(),recovery:recoveryProvider({nowMs:NOW}),basis:basisProvider(),need:needProvider({nowMs:NOW,context})}});
 const after=await buildPlanner(DB,{context,rule,censusSlice:500});
 const run=async planner=>{take();const d=await planner.diagnostics(context);return {categories:d.categories,recoveryWaiting:d.recoveryWaiting,rows:take().map(m=>m.rows_read)};};
 fs.writeFileSync(process.env.AIR1295_OUT,JSON.stringify({before:await run(before),after:await run(after)}));
};
`);
 try{
  execFileSync(process.execPath,[path.join(root,'scripts/air-891-selection-scale.mjs')],{cwd:root,env:{...process.env,AIR891_SCALE:'0.2',AIR891_PROBE:probe,AIR1295_OUT:out},stdio:['ignore','ignore','inherit']});
  const {before,after}=JSON.parse(fs.readFileSync(out,'utf8'));
  assert.deepEqual([after.categories,after.recoveryWaiting],[before.categories,before.recoveryWaiting],'the real providers give the same census');
  const total=list=>list.reduce((a,b)=>a+b,0),most=list=>Math.max(...list);
  // 3,080 Films in ranges of 500: the Hot pass (about 33,000) is the largest statement, a range about 17,000; the one statement read about 180,000
  assert.ok(most(before.rows)>150_000,'the fixture reproduces the dominant statement: '+most(before.rows));
  assert.ok(most(after.rows)<=45_000,'largest statement: '+most(after.rows));
  assert.ok(total(after.rows)<=total(before.rows),`total ${total(after.rows)} <= ${total(before.rows)}`);
  console.log(`film prediction census slices: ok (largest ${most(before.rows)} -> ${most(after.rows)}, total ${total(before.rows)} -> ${total(after.rows)})`);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
}
