// The ONE-OFF clear of «Начал просмотр» marks that a viewing or rating after the mark has already finished (the hourly tick only handles newly arrived facts).
// Dry run unless --apply --confirm apply. Never run by a deploy or a schedule; a production run is a separate owner operation approval.
//   node scripts/started-finished-backfill.mjs                          lists the films, writes nothing
//   node scripts/started-finished-backfill.mjs --apply --confirm apply  removes each listed mark through POST /api/started with `finished` (no Event, no toast)
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (reads); for --apply also CF_ACCESS_TOKEN (an owner Access token, never printed).
import {pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';
import {finishedStartedMarks} from '../src/started-finished-d1.js';

export const WORKER_URL='https://iptv.vladimino.workers.dev';
const reader=adapter=>({prepare:sql=>({bind:(...params)=>({all:async()=>({results:await adapter.all(sql,params)}),first:async()=>(await adapter.all(sql,params))[0]??null})})});

// `adapter` answers all(sql,params). `unmark(id)` performs the ordinary `started:false` write and throws when it is refused.
export async function backfill(adapter,{apply=false,unmark=null}={}){
 const env={DB:reader(adapter)};
 const found=await finishedStartedMarks(env);
 if(!found.ok)throw new Error('facts_unreadable');
 const report={apply,films:found.marks};
 if(!apply)return report;
 const cleared=[],failed=[];
 for(const mark of found.marks){
  // Read again right before the write: a mark pressed anew since the listing is not touched.
  const now=await finishedStartedMarks(env);
  if(!now.ok)throw new Error('facts_unreadable');
  if(!now.marks.some(item=>item.id===mark.id&&item.startedAt===mark.startedAt))continue;
  try{await unmark(mark.id);cleared.push(mark.id);}catch(error){failed.push({id:mark.id,error:error.message});}
 }
 return {...report,cleared,failed};
}

export function parseArgs(argv){
 if(!argv.length)return {apply:false};
 if(argv.join(' ')==='--apply --confirm apply')return {apply:true};
 throw new Error('usage');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 const token=String(process.env.CF_ACCESS_TOKEN||'');
 if(options.apply&&!token)throw new Error('CF_ACCESS_TOKEN is required for --apply');
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID,retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 const unmark=async id=>{
  const response=await fetch(WORKER_URL+'/api/started',{method:'POST',redirect:'error',headers:{'Content-Type':'application/json','cf-access-token':token},body:JSON.stringify({id,started:false,finished:true})});
  if(!response.ok)throw new Error('http_'+response.status);
 };
 const report=await backfill(adapter,{...options,unmark});
 console.log(JSON.stringify(report,null,1));
 if(report.failed?.length)process.exitCode=1;
}
