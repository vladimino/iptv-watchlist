#!/usr/bin/env node
// AIR-720 (ADR 0240 decision 7): the bounded operator entrypoint of the abandoned-staging reaper. DORMANT: nothing schedules it and importing it runs nothing; a person invokes it explicitly, only inside an
// owner-approved operation. It is NOT a scheduler, a hold system or a new ownership subsystem: it calls the shared `reapAbandonedStage` in bounded steps and stops.
//
//   --status                      read-only: counts of open / claimed sets and the oldest touch (3 SELECTs).
//   --reap --older-than <ISO> --max-steps N --confirm-database <name> [--max-requests N ...]
//                                 reaps abandoned open sets (untouched since the cutoff) for at most N steps, then stops and reports. Refuses without every flag.
// Target (both modes): EVENTS_STAGING_ACCOUNT_ID, EVENTS_STAGING_API_TOKEN, EVENTS_STAGING_DATABASE_ID, EVENTS_STAGING_DATABASE_NAME. The Worker-side Events authority fence still applies inside every
// reap statement. Which database may be targeted (including production) is decided by the operation approval, never by this script; `--reap` additionally demands the exact name to be repeated.
import {pathToFileURL} from 'node:url';
import {createHttpD1Env,BudgetExceeded} from './events-d1-http-env.mjs';
import * as Store from '../src/event-record-store.js';

export const STATUS_SQL="SELECT state,COUNT(*) AS n,MIN(touched_at) AS oldest FROM event_stage GROUP BY state";
const parse=args=>{const flags={};for(let i=0;i<args.length;i++)if(args[i].startsWith('--')){const k=args[i].slice(2);flags[k]=args[i+1]&&!args[i+1].startsWith('--')?args[++i]:true;}return flags;};
export async function main(args,environment=process.env,{fetchImpl=fetch,endpoint='https://api.cloudflare.com/client/v4'}={}){
 const flags=parse(args);
 const target={accountId:String(environment.EVENTS_STAGING_ACCOUNT_ID||''),apiToken:String(environment.EVENTS_STAGING_API_TOKEN||''),databaseId:String(environment.EVENTS_STAGING_DATABASE_ID||''),name:String(environment.EVENTS_STAGING_DATABASE_NAME||'')};
 if(!target.accountId||!target.apiToken||!target.databaseId||!target.name)throw new Error('needs EVENTS_STAGING_ACCOUNT_ID, _API_TOKEN, _DATABASE_ID and _DATABASE_NAME');
 if(!flags.status===!flags.reap)throw new Error('give exactly one of --status or --reap');
 const budget={requests:Number(flags['max-requests']??(flags.reap?Number(flags['max-steps'])*4+8:6)),statements:Number(flags['max-statements']??1000),boundValues:Number(flags['max-bound-values']??100000),requestBytes:Number(flags['max-request-bytes']??8e6),seconds:Number(flags['max-seconds']??120)};
 if(flags.reap){
  const steps=Number(flags['max-steps']);
  if(!Number.isInteger(steps)||steps<1||steps>1000)throw new Error('--max-steps must be 1..1000');
  if(!Number.isFinite(Date.parse(String(flags['older-than']))))throw new Error('--older-than must be an ISO timestamp');
  if(flags['confirm-database']!==target.name)throw new Error('--confirm-database must repeat the target database name');
 }
 const {env,stats}=createHttpD1Env({endpoint,accountId:target.accountId,apiToken:target.apiToken,databaseId:target.databaseId,fetchImpl,budget});
 if(!await Store.stagingSchemaInstalled(env))throw new Error('the staged carrier is not installed in the target database');
 if(flags.status)return {mode:'status',sets:(await env.DB.prepare(STATUS_SQL).all()).results,stats:{...stats}};
 let steps=0,last={claimed:0,deleted:0,done:false},deleted=0;
 while(steps<Number(flags['max-steps'])&&!last.done){last=await Store.reapAbandonedStage(env,{olderThan:new Date(flags['older-than']).toISOString()});steps++;deleted+=Number(last.deleted||0);}
 return {mode:'reap',steps,deleted,done:Boolean(last.done),stats:{...stats}};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main(process.argv.slice(2)).then(r=>console.log(JSON.stringify(r,null,1)),e=>{console.error(String(e.message??e));process.exit(e instanceof BudgetExceeded?2:1);});
}
