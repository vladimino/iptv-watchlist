// AIR-881 diagnostic (b), LEGACY BASELINE: prepared statements (executed reads + statements inside batches, the quantity the Workflow `meterD1` calls `statements`) of ONE replay page on a new generation, offline.
// Migrations 0001-0011 only, no source-ref setting or binding, replay alone: this is NOT the deployed AIR-848 active replay+binder and is not a production cost attribution (see tests/discovery-active-replay-cost.mjs).
// A prepare count is not a D1 request count: Cloudflare counts a `batch()` as one query. Counts only, never milliseconds. Nothing here calls Cloudflare, TMDB or production D1.
import {addRefColumns,useStandInBinding} from './typed-refs-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
useStandInBinding();

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-replay-timeline-'));
const chain=fs.readdirSync('migrations').filter(name=>/^00(0[1-9]|1[01])_.*\.sql$/.test(name)).sort();
const NEW='run-new',MIN=60000,DAY=86400000,START=Date.parse('2026-11-18T12:00:00Z');
// 18 Nov 2026 read-only measurements: about 2.9 s per page of 40 observations (5 752 ms for 2 pages), about 10 round trips a page.
const MODEL_RT_MS=300,REPLAY_SLICE_MS=10000,CHUNK_CADENCE_MS=30000;
const OBSERVATIONS=1200;
// AIR-881 production meter (`meterD1`): every `prepare` counts, i.e. each read query and each statement inside a batch.

const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const obs=(n)=>{
 const key='k'+String(n).padStart(5,'0'),slots=n%3===0?3:2;
 const shows=Array.from({length:slots},(_,index)=>({channelId:'c'+n+'_'+index,channel:'Channel '+n,start:START+DAY+((n+index*7)%40)*3600000,end:START+DAY+((n+index*7)%40)*3600000+90*MIN}));
 return {key,title:'Film '+key,normalizedTitle:'film '+key,year:2001,durations:[90],shows,seenInLatestSnapshot:true,lastAiring:shows[0].start};
};

async function fixture(){
 const file=path.join(root,'a-'+Math.random().toString(36).slice(2)+'.sqlite');
 const made=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'),encoding:'utf8'});
 if(made.status!==0)throw new Error(made.stderr);
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 addRefColumns(file);
 const standin=d1Standin(file,{});
 const env={DB:standin,BUCKET:new MemoryBucket(),discoveryLease:null};
 const taken=await Authority.acquireLease(env,{programmeRunId:null});env.discoveryLease=taken.lease;
 const items=Array.from({length:OBSERVATIONS},(_,n)=>obs(n));
 await Authority.ingestLedger(env,{programmeRunId:NEW,handoff:true,lease:taken.lease,items:(async function*(){for(const item of items)yield item;})()});
 sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${NEW}','published','2026-11-18T17:35:09Z','x','2026-11-18T17:35:09Z')`);
 sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${NEW}', generation=7`);
 // Catalog admissions in groups, decisions in groups: setup only.
 for(let at=0;at<items.length;at+=30){
  const group=items.slice(at,at+30),films={};
  group.forEach((item,index)=>{const tmdb=String(10000+at+index);films['tmdb_'+tmdb]={id:'tmdb_'+tmdb,tmdbId:tmdb,canonicalIdentity:'tmdb:'+tmdb,title:'Catalog '+tmdb,shows:[]};});
  await Authority.upsertAdmissions(env,films,{lease:taken.lease});
  const delta={};
  group.forEach((item,index)=>{const tmdb=String(10000+at+index);delta[item.key]={previous:null,next:{status:'verified',filmId:'tmdb_'+tmdb,tmdbId:tmdb,canonicalIdentity:'tmdb:'+tmdb,identitySource:'tmdb_detail',anchor:[90],evidenceKey:Authority.evidenceKey(item)}};});
  const wrote=await Authority.writeDecisionDelta(env,delta,{lease:taken.lease});
  assert.equal(wrote.written.length,group.length);
 }
 return {file,env,standin,items};
}
const shownRows=file=>Number(sql(file,`SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='${NEW}' AND basis='discovery'`)[0].n);
const eligibleRows=items=>items.reduce((sum,item)=>sum+item.shows.length,0);

// The production meter counts `prepare`: one per read and one per statement of a batch.
const metered=standin=>standin.calls.queries+standin.calls.statements;

async function measure(page){
 const {file,env,standin,items}=await fixture();
 const total=eligibleRows(items);
 const pages=[];
 let cursor='',done=false;
 while(!done){
  const m0=metered(standin),b0=standin.calls.batches,rows0=shownRows(file);
  // ONE page per call: shouldStop turns true after the first page, as the production slice does once its time is spent.
  let started=0;
  const result=await Authority.replayUnassignedSlots(env,{programmeRunId:NEW,after:cursor,limit:page,beforePage:()=>{started++;},shouldStop:()=>started>=2});
  cursor=result.after;done=result.complete;
  pages.push({statements:metered(standin)-m0,batches:standin.calls.batches-b0,rows:shownRows(file)-rows0});
  assert.ok(pages.length<400,'the lap terminates');
 }
 const written=pages.reduce((s,p)=>s+p.rows,0);
 return {page,total,written,pages:pages.length,statements:pages.reduce((s,p)=>s+p.statements,0),perPage:pages[0].statements,batchesPerPage:pages[0].batches,rowsPerPage:pages[0].rows};
}

const run=await measure(Authority.REPLAY_PAGE);
const perRow=run.statements/run.written;
// 8 Dec 2026 production read (AIR-881): 17 990 verified slots, 9 203 verified observations, 582 assigned on the new generation.
const PROD_SLOTS=17990;
// HYPOTHETICAL arithmetic on prepares, not provider limits: 512 and 1 000 are illustrative divisors, and a D1 batch counts as one query whatever it holds.
const projected={prepareEstimateForLap:Math.round(PROD_SLOTS*perRow),illustrativeChunksAt512Prepares:Math.ceil(PROD_SLOTS*perRow/512),illustrativeChunksAt1000Prepares:Math.ceil(PROD_SLOTS*perRow/1000)};
console.log(JSON.stringify({replayPage:Authority.REPLAY_PAGE,slotBatch:Authority.STATEMENT_CAP-2,fixture:run,preparesPerWrittenRow:Number(perRow.toFixed(3)),hypotheticalProjection:projected}));
// One replay page alone costs a bounded number of statements; the cost of a chunk is pages-in-slice x this, and the replay slice is limited by TIME only.
assert.ok(run.perPage>0&&run.written===run.total,'every eligible slot is restored');
console.log('discovery-replay-statement-cost ok');
