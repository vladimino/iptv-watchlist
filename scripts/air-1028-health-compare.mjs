// AIR-1028 (ADR 0273 section 7): programme Health of two built bundles over the SAME production facts, READ-ONLY: every statement that is not a SELECT or a WITH…SELECT is refused before it is sent and no R2 object is
// read. It prints counts only (no ids, names or values): statements, the provider's `rows_read`, subsystem states and grouped issue counts.
//   node build.mjs && NODE_USE_ENV_PROXY=1 D1_DATABASE_ID=… node scripts/air-1028-health-compare.mjs <baseline dist/server/index.js>
// Credentials: D1_BACKFILL_ACCOUNT_ID and D1_BACKFILL_API_TOKEN (see the iptv-credentials skill). Time over the HTTP API is not Worker time and is not printed.
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readOnly} from './admin-live-conflict-count.mjs';

// No R2 is read: every object is absent, and the profile (whose body lives in R2) is replaced by one SYNTHETIC object for both builds, so that the fingerprint and prediction dimensions are derived and can be
// compared. Their verdicts are therefore not production verdicts: only the difference between the two builds means anything.
const PROFILE={version:1,updatedAt:'2026-01-01T00:00:00.000Z',weights:{}};
const BUCKET={get:async()=>null,head:async()=>null};
async function run(file){
 const http=createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:process.env.D1_BACKFILL_ACCOUNT_ID,apiToken:process.env.D1_BACKFILL_API_TOKEN,databaseId:process.env.D1_DATABASE_ID,retries:2,
  budget:{requests:5000,statements:5000,seconds:900}});
 const context=vm.createContext({console,crypto:webcrypto,TextEncoder,TextDecoder,URL,URLSearchParams,Response,Request,Headers,ReadableStream,fetch:async()=>{throw new Error('no network');},setTimeout,clearTimeout,AbortController,AbortSignal,atob,btoa,structuredClone});
 const built=fs.readFileSync(file,'utf8').replace(/^export default /m,'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm,'').replace(/^export\s+/gm,'');
 vm.runInContext(built+'\nglobalThis.__route=adminHealthRoute;',context,{filename:file});
 context.__profile=PROFILE;
 vm.runInContext('{const read=PredictionD1.routeRead;PredictionD1.routeRead=async(env,key)=>key===profileKey?{handled:true,value:__profile}:read.call(PredictionD1,env,key);}',context);
 const env={...readOnly(http.env),BUCKET,PREDICTION_DB_REQUIRED:'on',RATINGS_DB_REQUIRED:'on'};
 const url=new URL('https://admin.test/api/admin/health');
 const response=await context.__route(new context.Request(url),env,url);
 const body=await response.json();
 if(response.status!==200)return {status:response.status,error:body,statements:http.stats.statements,rows_read:http.stats.providerRowsRead};
 const health=body.health;
 return {status:200,statements:http.stats.statements,rows_read:http.stats.providerRowsRead,rows_written:http.stats.providerRowsWritten,
  subjects:health.scope.subjects,subsystems:Object.fromEntries(Object.entries(health.subsystems).map(([name,item])=>[name,item.status+'/'+item.evidence])),
  groups:Object.fromEntries(health.groups.map(group=>[[group.subsystem,group.category,group.reason,group.severity].join('|'),group.issues+'/'+group.affected])),
  sources:Object.fromEntries(Object.entries(body.sources).map(([name,item])=>[name,item.evidence])),publishedAt:health.published?.publishedAt??null};
}
const baseline=await run(process.argv[2]),current=await run('dist/server/index.js');
console.log(JSON.stringify({measuredAt:new Date().toISOString(),baseline,current},null,1));
