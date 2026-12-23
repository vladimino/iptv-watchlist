// AIR-1030 (ADR 0273 section 7): GET /api/admin/limbo and /api/admin/identity-work?type=film of two built bundles over the SAME production facts, READ-ONLY: every statement that is not a SELECT or a WITH…SELECT is
// refused before it is sent and no R2 object is read (every object is absent). It prints counts only (no ids, names or values): statements, the provider's `rows_read`, item counts.
//   node build.mjs && NODE_USE_ENV_PROXY=1 D1_DATABASE_ID=… node scripts/air-1030-limbo-compare.mjs <baseline dist/server/index.js>
// Credentials: D1_BACKFILL_ACCOUNT_ID and D1_BACKFILL_API_TOKEN (see the iptv-credentials skill). Time over the HTTP API is not Worker time and is not printed.
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readOnly} from './admin-live-conflict-count.mjs';

const BUCKET={get:async()=>null,head:async()=>null,list:async()=>({objects:[],delimitedPrefixes:[],truncated:false})};
async function run(file,pathname){
 const http=createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:process.env.D1_BACKFILL_ACCOUNT_ID,apiToken:process.env.D1_BACKFILL_API_TOKEN,databaseId:process.env.D1_DATABASE_ID,retries:2,
  budget:{requests:5000,statements:5000,seconds:900}});
 const context=vm.createContext({console,crypto:webcrypto,TextEncoder,TextDecoder,URL,URLSearchParams,Response,Request,Headers,ReadableStream,fetch:async()=>{throw new Error('no network');},setTimeout,clearTimeout,AbortController,AbortSignal,atob,btoa,structuredClone});
 const built=fs.readFileSync(file,'utf8').replace(/^export default /m,'globalThis.__default=').replace(/^export\s*\{[^}]*\};?/gm,'').replace(/^export\s+/gm,'');
 vm.runInContext(built+'\nglobalThis.__limbo=adminLimboRoute;globalThis.__identity=adminIdentityWorkRoute;',context,{filename:file});
 const env={...readOnly(http.env),BUCKET,PREDICTION_DB_REQUIRED:'on',RATINGS_DB_REQUIRED:'on'};
 const url=new URL('https://admin.test'+pathname);
 const response=await (url.pathname==='/api/admin/limbo'?context.__limbo:context.__identity)(new context.Request(url),env,url);
 const body=await response.json();
 const cost={statements:http.stats.statements,rows_read:http.stats.providerRowsRead,rows_written:http.stats.providerRowsWritten};
 if(response.status!==200)return {status:response.status,error:body,...cost};
 if(body.rows)return {status:200,...cost,rows:body.rows.length,coverage:Object.fromEntries(Object.entries(body.coverage).map(([name,item])=>[name,[item.state,item.reason,item.observed].filter(value=>value!==undefined).join('/')]))};
 return {status:200,...cost,total:body.total,counts:body.counts,filmsObserved:body.coverage.filmsObserved,observations:body.coverage.observations.reason??body.coverage.observations.state};
}
const out={measuredAt:new Date().toISOString()};
for(const pathname of ['/api/admin/limbo','/api/admin/identity-work?type=film','/api/admin/identity-work'])out[pathname]={baseline:await run(process.argv[2],pathname),current:await run('dist/server/index.js',pathname)};
console.log(JSON.stringify(out,null,1));
