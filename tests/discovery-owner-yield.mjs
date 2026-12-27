// ADR 0317: a paged D1 chunk gives the lease up to a waiting owner answer: it keeps its first unit of work, ends as an ordinary partial chunk, spends no chunk of the
// series and honours one request once. Real Discovery source over a migrated schema, TMDB stubbed. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {addRefColumns,useStandInBinding} from './typed-refs-fixture.mjs';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf} from './schema-template.mjs';
useStandInBinding();

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-owner-yield-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const RUN='run-yield',start=Date.now()+3600000,KEYS=['a','b','c','d'];
const item=(key,index)=>({key,title:'Film '+key,normalizedTitle:'film '+key,year:2001,durations:[100],shows:[{channelId:'c',channel:'C',start:start+index*1000,end:start+index*1000+500}],seenInLatestSnapshot:true,lastAiring:start-index*1000});

async function fixture(envExtra={}){
 const file=path.join(root,Math.random().toString(36).slice(2)+'.sqlite');
 migratedCopyOf(file,chain);addRefColumns(file);
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 let requestReads=0;
 const env={DB:d1Standin(file,{onQuery:text=>{if(/SELECT expires_at FROM discovery_intent/.test(String(text)))requestReads++;}}),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0,...envExtra};
 const lease=(await Authority.acquireLease(env,{programmeRunId:null})).lease;
 env.discoveryLease=lease;
 await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease,items:(async function*(){for(const [index,key] of KEYS.entries())yield item(key,index);})()});
 await Authority.releaseLease(env,lease);
 const searched=[];
 const context=vm.createContext({console,Date,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){searched.push(new URL(url).searchParams.get('query'));return Promise.resolve(Response.json({results:[]}));},
  DiscoveryAuthority:Authority,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
  loadJSON:async(target,key)=>{if(key==='sync.json')return null;if(key==='programme.json')return {runId:RUN,films:[]};if(key==='epg/published-generation.json')return {phase:'published',programmeRunId:RUN};const routed=await Authority.routeRead(target,key);return routed.handled?routed.value:null;},
  saveJSON:async(target,key,value)=>{const routed=await Authority.routeWrite(target,key,value);if(!routed.handled)throw new Error('not stored');}});
 for(const source of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(source,'utf8'),context);
 const chunk=async()=>{
  const taken=(await Authority.acquireLease(env,{programmeRunId:RUN})).lease;
  env.discoveryLease=taken;
  const summary=await context.resolveDiscoveryChunk(env,{films:[]},24,taken,null,null,300000);
  await Authority.releaseLease(env,taken);
  return summary;
 };
 return {file,env,context,chunk,searched,requestReads:()=>requestReads};
}
const decisions=file=>sql(file,'SELECT observation_key, status FROM discovery_decision ORDER BY 1');

// A fresh request: the chunk finishes the first candidate and gives way. The others are not deferred, charged or marked; the series keeps its chunk.
{
 const {file,env,context,chunk,requestReads}=await fixture({DISCOVERY_OWNER_CHECK_MS:0});
 await Authority.requestOwnerLease(env);
 const summary=await chunk();
 assert.equal(summary.ownerYielded,true,JSON.stringify(summary));
 assert.equal(summary.checked,1);
 assert.equal(summary.stage,'partial');
 assert.equal(summary.error,null);assert.equal(summary.retryAt,null);assert.equal(summary.deferred,0);
 assert.equal(summary.remaining,KEYS.length-1);
 assert.equal(decisions(file).length,1);
 assert.equal(requestReads(),1,'one read found it; nothing is asked again');
 const record=context.continuationAfterChunk(summary,6,RUN,'hop');
 assert.equal(record.remainingChunks,6);assert.equal(record.stage,'paused');assert.equal(record.reason,null);assert.equal(record.nextCatchUpAt,null);
 // The same request still standing (the answer was abandoned): the next chunk works through the rest, so it cannot be cut again and again.
 const next=await chunk();
 assert.equal(next.ownerYielded,undefined);
 assert.equal(next.checked,KEYS.length-1,JSON.stringify(next));
 assert.equal(next.stage,'complete');
 assert.equal(next.ownerSeen,summary.ownerSeen);
}
// No request, and a lapsed one: an ordinary chunk.
for(const lapsed of [false,true]){
 const {env,chunk}=await fixture({DISCOVERY_OWNER_CHECK_MS:0});
 if(lapsed){await Authority.requestOwnerLease(env);await Authority.requestOwnerLease(env,0);}
 const summary=await chunk();
 assert.equal(summary.ownerYielded,undefined);assert.equal(summary.checked,KEYS.length);
}
// The default interval: a chunk shorter than ten seconds reads nothing.
{
 const {env,chunk,requestReads}=await fixture();
 await Authority.requestOwnerLease(env);
 assert.equal((await chunk()).checked,KEYS.length);
 assert.equal(requestReads(),0);
}
console.log('discovery owner yield ok');
