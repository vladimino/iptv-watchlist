// (world fixture of discovery-busy-live-lease.mjs) AIR-534: a discovery_fence that is only a CAS collision on discovery_authority.generation must not end the series as programme_changed.
// The pure plan first, then the real chunk against a sqlite stand-in with a recording TMDB stub. Nothing here calls Cloudflare, TMDB or production D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const verified=extra=>({status:'verified',filmId:'member-1',tmdbId:'101',identitySource:'tmdb_detail',anchor:[90],evidenceKey:'film r|2001|90|c:1',...extra});

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-revalidation-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
let databases=0;
const migrated=()=>{
 const file=path.join(root,'r-'+(databases++)+'.sqlite');
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 return file;
};
const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const RUN='run-reval',MIN=60000,START=Date.now()+3600000;
// A controllable clock for the chunk's own code: the stub below can move it forward when TMDB answers, to cross the persist limit between the read and the writes.
const published={run:'run-reval'};
const clock={offset:0},advance={ms:0};
const realNow=Date.now.bind(Date);
class SteppedDate extends Date{constructor(...args){if(args.length===0)super(realNow()+clock.offset);else super(...args);}static now(){return realNow()+clock.offset;}}

async function world({durations,decision,movieRuntime=96,failFetch=false,fillers=0,cachedRuntime=90,observed={title:'Film R',normalized:'film r'},catalog=null,movieTitles={translations:[],alternatives:[]},authority=Authority}){
 clock.offset=0;advance.ms=0;
 const file=migrated();
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 const setup={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
 const taken=await Authority.acquireLease(setup,{programmeRunId:null});
 setup.discoveryLease=taken.lease;
 const item={key:observed.normalized+'|2001',title:observed.title,normalizedTitle:observed.normalized,year:2001,durations:[...durations],duration:durations[0],shows:durations.map((minutes,index)=>({channelId:'c'+index,channel:'C'+index,start:START+index*4*3600000,end:START+index*4*3600000+minutes*MIN})),seenInLatestSnapshot:true,lastAiring:START};
 await Authority.ingestLedger(setup,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;for(let index=0;index<fillers;index++)yield {key:'filler '+index+'|2005',title:'Filler '+index,normalizedTitle:'filler '+index,year:2005,durations:[100],duration:100,shows:[{channelId:'f',channel:'F',start:START+index*1000,end:START+index*1000+100*MIN}],seenInLatestSnapshot:true,lastAiring:START+index*1000+1};})()});
 sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','2026-11-15T10:00:00Z','x','2026-11-15T10:00:00Z')`);
 sql(file,`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'member-1')`);
 sql(file,`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId:RUN,films:[{id:'member-1',tmdbId:'101',shows:[]}]})}')`);
 sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
 if(decision){const stored={...decision,evidenceKey:sql(file,`SELECT evidence_key FROM discovery_observation WHERE observation_key='${item.key}'`)[0].evidence_key};
 const wrote=await Authority.writeDecisionDelta(setup,{[item.key]:{previous:null,next:stored}},{lease:taken.lease});
 assert.deepEqual(wrote.written,[item.key],JSON.stringify(wrote));}
 if(catalog){const seeded=await Authority.upsertAdmissions(setup,{[catalog.id]:catalog},{lease:taken.lease});assert.deepEqual(seeded.written,[catalog.id],JSON.stringify(seeded));}
 await Authority.releaseLease(setup,taken.lease);
 const hook={fn:null};
 const env={DB:d1Standin(file,{onBatch:statements=>hook.fn?.(statements,file)}),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 const fetched=[];
 const movie={id:101,title:'Film R',original_title:'Film R',release_date:'2001-05-01',runtime:movieRuntime,genres:[{id:18,name:'Drama'}],credits:{crew:[],cast:[]},translations:{translations:movieTitles.translations},alternative_titles:{titles:movieTitles.alternatives}};
 const context=vm.createContext({console,Date:SteppedDate,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url);fetched.push(parsed.pathname);if(parsed.pathname.includes('/movie/'))clock.offset+=advance.ms;if(failFetch.value)return Promise.resolve(new Response('{}',{status:429,headers:{'Retry-After':'30'}}));return Promise.resolve(new Response(JSON.stringify(parsed.pathname.includes('/movie/')?movie:{results:[]}),{status:200,headers:{'Content-Type':'application/json'}}));},
  nextCatchUpAt:()=>new Date(Math.floor(Date.now()/3600000+1)*3600000).toISOString(),DiscoveryAuthority:authority,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
  loadJSON:async(target,key)=>{if(key==='programme.json')return {runId:RUN,films:report.films};if(key==='epg/published-generation.json')return published.phase===null?null:{phase:published.phase??'published',programmeRunId:published.run};const routed=await Authority.routeRead(target,key);return routed.handled?routed.value:null;},
  saveJSON:async(target,key,value)=>{const routed=await Authority.routeWrite(target,key,value);if(!routed.handled)await target.BUCKET.put(key,JSON.stringify(value));}});
 for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
 vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,'').replace(/^export (async function|function|const)/gm,'$1'),context);
 const report={films:catalog?[]:[{id:'member-1',tmdbId:'101',title:'Film R',original:'Film R',year:2001,runtime:cachedRuntime,canonicalIdentity:'tmdb:101',shows:[]}]};
 const chunk=async()=>{
  const lease=await Authority.acquireLease(env,{programmeRunId:RUN});env.discoveryLease=lease.lease;
  try{
   sql(file,"DELETE FROM discovery_status");
   return await context.resolveDiscoveryChunk(env,report,24,lease.lease);
  }finally{await Authority.releaseLease(env,lease.lease);}
 };
 await setPointer(env,'published');
 const advanceChunk=()=>context.advanceDiscovery(env,{caller:'internal',chunkBudgetMs:60000});
 return {file,env,chunk,advance:advanceChunk,hook,context,fetched,item};
}
async function setPointer(env,phase){if(phase===null)await env.BUCKET.delete('epg/published-generation.json');else await env.BUCKET.put('epg/published-generation.json',JSON.stringify({phase,programmeRunId:RUN}));}
const decisionOf=(file,key='film r|2001')=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_decision WHERE observation_key='${key}'`)[0].payload_json);
const admissionOf=(file,id)=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_admission WHERE film_id='${id}'`)[0].payload_json);
const rowsOf=file=>sql(file,"SELECT channel_id, start_ms, end_ms, basis FROM published_epg_show ORDER BY start_ms");

const GEN=RUN,ownId='discovery_'+RUN.replace(/[^0-9A-Za-z]/g,'').slice(0,32)+'_0';
const iso=ms=>new Date(ms).toISOString();
async function seedSeries(w){
 const at=iso(Date.now());
 const cont={stage:'paused',reason:null,at,hopId:'hop-0',remainingChunks:5,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN};
 const saved=await Authority.writeContinuation(w.env,cont,null);assert.equal(saved.saved??saved,true,JSON.stringify(saved));
 const wf={schemaVersion:1,programmeRunId:RUN,series:0,instanceId:ownId,phase:'running',updatedAt:at,waitingUntil:null,reason:null,chunksThisInstance:0,lastProgress:null,recovery:null};
 const wrote=await Authority.writeWorkflow(w.env,wf,null);assert.equal(wrote.saved,true,JSON.stringify(wrote));
}
class Stop extends Error{}
const textOf=statements=>(statements||[]).map(item=>String(item?.text??item?.sql??item)).join('\n');
const FIRST=new Error('D1_ERROR: Worker exceeded CPU time running "INSERT INTO discovery_decision VALUES (\'secret-id-77\')"');
const SECOND=new Error('D1_ERROR: database is busy, secret-key-91');
// AIR-952 (review of PR 1635, P1.1a): the real Workflow loop over the real chunk (`advanceDiscovery`). A decision commit fails with the FIRST exception. The original failure must be logged ONCE at the
// caught chunk failure whether or not the checkpoint then succeeds; a failing checkpoint adds a separate secondary line and does not duplicate the original. No raw text, SQL or identifier reaches a line.
async function run({checkpointFails}){
 published.run=RUN;
 const w=await world({durations:[90],decision:null});
 await seedSeries(w);
 let armed=true,checkpointArmed=false;
 w.hook.fn=statements=>{
  const text=textOf(statements);
  if(armed&&/INSERT INTO discovery_decision \(/.test(text)){armed=false;checkpointArmed=checkpointFails;throw FIRST;}
  if(checkpointArmed&&/discovery_continuation/.test(text)){checkpointArmed=false;throw SECOND;}
 };
 const lines=[],realError=console.error;
 console.error=text=>{try{const line=JSON.parse(text);if(line?.event==='discovery_workflow_step_failed')lines.push(line);}catch{}};
 let result;
 try{
  const step={async do(name,fn){return fn();},async sleepUntil(){throw new Stop();}};
  result=await w.context.runDiscoveryWorkflow(w.env,{programmeRunId:RUN,series:0,chunkLimit:1},step).catch(e=>e);
 }finally{console.error=realError;}
 return {w,lines,result,armed};
}
const flat=line=>line.tokens.flat();
const clean=lines=>assert.ok(!/secret|INSERT|CPU time|busy/.test(JSON.stringify(lines)),'no raw message, SQL or identifier in a log line: '+JSON.stringify(lines));
{
 // The checkpoint succeeds: the failure is recovered into a typed result and no exception reaches the Workflow step. The original is still logged, once.
 const r=await run({checkpointFails:false});
 assert.equal(r.armed,false,'the injected decision-commit failure fired');
 const chunk=r.lines.filter(line=>line.step==='chunk');
 assert.equal(chunk.length,1,'one original line, none duplicated: '+JSON.stringify(r.lines));
 assert.ok(flat(chunk[0]).includes('cpu')&&flat(chunk[0]).includes('exceeded'),'the line fingerprints the original exception: '+JSON.stringify(chunk[0]));
 assert.equal(chunk[0].first,null,'no first-exception object: the original is the logged error itself (first is null, not absent)');
 clean(r.lines);
}
{
 // The checkpoint fails too: the original line is still written once, and the secondary exception has its own line.
 const r=await run({checkpointFails:true});
 const chunk=r.lines.filter(line=>line.step==='chunk');
 const original=chunk.filter(line=>flat(line).includes('cpu'));
 const secondary=chunk.filter(line=>!flat(line).includes('cpu')&&flat(line).includes('database'));
 assert.equal(original.length,1,'the original is logged once, not duplicated: '+JSON.stringify(r.lines));
 assert.equal(secondary.length,1,'the secondary checkpoint failure has its own line: '+JSON.stringify(r.lines));
 clean(r.lines);
}
published.run=RUN;
console.log('AIR-952: the original Discovery chunk failure is logged once at the caught failure, with and without a failing checkpoint (real Workflow loop and chunk)');
