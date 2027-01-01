// ADR 0315, first slice: the stored catalogue counts, over the real Worker bundle, the real migration chain (no Cloudflare, no network).
// Inert without the table; one writer; `part=index` reads the row; unknown is never zero; a failed computation keeps the previous row.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {displayPercent,readCatalogueCounts,writeCatalogueCounts,CATALOGUE_COUNTS} from '../src/display-counts.js';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain} from './ratings-harness.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

assert.equal(displayPercent(1,3),33.3);assert.equal(displayPercent(3,3),100);assert.equal(displayPercent(9999,10000),99.9);
for(const [current,total] of [[0,0],[null,3],[1,null],[undefined,undefined]])assert.equal(displayPercent(current,total),null);

const T0=Date.parse('2026-12-26T12:00:00.000Z');
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
function world(table){
 const file=migrated(table?115:114);
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/display-counts.js','DisplayCounts'),ctx);
 const statements=[];
 const env=baseEnv(bucket,{DB:d1Standin(file,{onQuery:async text=>{statements.push(text);}})});
 const index=async()=>{const response=await ctx.worker.fetch(new Request('https://site.example/api/enrichment/footer/status?part=index'),env);assert.equal(response.status,200);return plain(await response.json());};
 const pauses=[],refresh=()=>vm.runInContext('refreshDisplayCounts',ctx)(env,{now:T0,pause:async ms=>{pauses.push(ms);}});
 return {file,env,index,refresh,pauses,statements,ctx,bucket};
}

// Without the table: the computation on read answers as before and the writer does nothing.
{
 const {index,refresh,statements}=world(false);
 const before=await index();
 assert.equal(Object.hasOwn(before,'summary'),false);
 assert.deepEqual({...(await refresh())},{written:false,reason:'table_absent'});
 assert.ok(!statements.some(text=>/INTO display_count_summary|FROM display_count_summary/.test(text)));
}

// The row: replaced as a whole, never by an older computation, served with its time; a bad row is unknown.
const counts=Object.fromEntries(CATALOGUE_COUNTS.map((name,i)=>[name,100-i]));
{
 const {env,index,file,statements,refresh,pauses}=world(true);
 assert.equal((await readCatalogueCounts(env,T0)).state,'empty');
 assert.equal(Object.hasOwn(await index(),'summary'),false,'no row yet: the computation on read');
 const at=new Date(T0-60000).toISOString();
 await writeCatalogueCounts(env,{counts,computedAt:at,profileVersion:7});
 await writeCatalogueCounts(env,{counts:{...counts,total:1},computedAt:new Date(T0-120000).toISOString()});
 await assert.rejects(()=>writeCatalogueCounts(env,{counts:{...counts,total:null},computedAt:at}),/display_counts_incomplete/);
 statements.length=0;
 const body=await index();
 assert.ok(statements.every(text=>/^\s*SELECT/i.test(text)),'a GET writes nothing: '+statements.join('\n'));
 assert.equal(body.collection.total,counts.total);assert.equal(body.collection.watchlist,counts.watchlist);
 assert.equal(body.coverage.currentPredictionsTotal,counts.currentPredictions);
 assert.equal(body.coverage.windowCurrentPredictions,counts.windowTotal-counts.windowWithoutPrediction);
 assert.equal(body.coverage.localPercent,displayPercent(counts.currentPredictions,counts.confirmedFilms));
 assert.equal(body.summary.computedAt,at);assert.equal(body.summary.stale,false);
 assert.equal((await readCatalogueCounts(env,T0+4*3600000)).stale,true);
 // An unreadable computation (no programme, no catalog in this world) keeps the previous row and its time.
 assert.equal((await refresh()).written,false);
 assert.deepEqual(pauses,[15000,30000],'AIR-1315: the D1 window after the census first, then one more attempt after a pause, not a loop');
 assert.equal((await readCatalogueCounts(env,T0)).computedAt,at);
 exec(file,"UPDATE display_count_summary SET counts_json='{}'");
 const bad=await index();
 assert.equal(bad.collection.state,'unknown');assert.equal(bad.collection.total,null);assert.equal(bad.coverage.localPercent,null);assert.deepEqual(bad.degraded,['summary']);
}
// The writer waits longer for a source than a visitor's read does: under the hourly tick the view index passes 10 s.
{
 const {ctx}=world(true),guard=vm.runInContext('footerGuard',ctx),slow=()=>new Promise(resolve=>setTimeout(()=>resolve('read'),40));
 assert.ok(vm.runInContext('DISPLAY_SOURCE_TIMEOUT_MS',ctx)>vm.runInContext('FOOTER_SOURCE_TIMEOUT_MS',ctx));
 if(vm.runInContext('typeof setTimeout',ctx)==='function'){
  assert.equal(await guard({FOOTER_SOURCE_TIMEOUT_MS:5},[])('index',slow),null);
  assert.equal(await guard({FOOTER_SOURCE_TIMEOUT_MS:5},[],{},1000)('index',slow),'read');
 }
}
// The writer counts with the footer's own computation: the stored row then answers the same numbers, with stale-only and no-prediction split out.
{
 const {env,index,refresh,bucket,ctx}=world(true);
 const version=vm.runInContext('profileKey',ctx),film=n=>({id:'tmdb_'+n,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,title:'F'+n,shows:[]});
 const report={runId:'g1',updatedAt:new Date(T0).toISOString(),films:[film(1)]};
 bucket.set(version,{version:3,profileHash:'p3',updatedAt:new Date(T0).toISOString()});
 bucket.set('programme.json',report);bucket.set('watchlist.json',{films:[film(1)]});
 bucket.set('epg/discovered-films.json',{tmdb_1:film(1),tmdb_2:film(2),tmdb_3:film(3)});
 bucket.set('enrichment/view-index.json',{tmdb_2:{watched:true,prediction:{rating:4,profileVersion:2,profileHash:'p2'}}});
 const live=await index();
 assert.equal(live.degraded,undefined,JSON.stringify(live));
 assert.deepEqual({...(await refresh())},{written:true});
 const stored=await readCatalogueCounts(env,T0);
 assert.equal(stored.profileVersion,3);assert.equal(stored.counts.confirmedFilms,3);
 assert.equal(stored.counts.stalePredictions,1);assert.equal(stored.counts.noPrediction,2);
 const body=await index();
 assert.deepEqual(body.collection,live.collection);
 assert.equal(body.coverage.confirmedFilmsTotal,live.coverage.confirmedFilmsTotal);
 assert.equal(body.coverage.pendingOffWindowTotal,live.coverage.pendingOffWindowTotal);
 assert.equal(body.summary.previousProfile,false);
}
console.log('display counts: inert without the table, one row per group, GET reads it, unknown is never zero');
// AIR-1315: a first attempt that could not read is followed by one that writes.
{
 const {ctx,env,refresh,pauses}=world(true),real=ctx.footerStatus;let calls=0;
 ctx.footerStatus=async()=>(calls+=1)===1?{degraded:['catalog']}:{collection:{state:'ok',total:4,watched:1,rated:1,watchlist:1},coverage:{confirmedFilmsTotal:3,currentPredictionsTotal:1,windowFilmsTotal:2,windowCurrentPredictions:1,cacheOffWindowTotal:1,pendingOffWindowTotal:1}};
 const first=ctx.footerStatus;ctx.footerStatus=async(e,part,capped,compute)=>{const answer=await first();if(compute)Object.assign(compute.tally,{profileVersion:7,stalePredictions:1});return answer;};
 assert.equal((await refresh()).written,true);assert.equal(calls,2);assert.deepEqual(pauses,[15000,30000]);
 assert.equal((await readCatalogueCounts(env,T0)).state,'ok');
 ctx.footerStatus=real;
}
console.log('display-counts retry: ok');
