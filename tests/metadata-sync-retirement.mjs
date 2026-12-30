// AIR-820 / ADR 0244 D8d2: the retirement of the `metadata_sync` stage and the R2 mirror writes. The real src/worker.js and
// src/metadata-cache.js (stand-in mode) run in a vm over a recording bucket, once with the shipped value (retired) and once with it reverted (the rollback).
import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';

const MIRRORS=['metadata.json','titles.json','people.json'];
const source=fs.readFileSync('src/worker.js','utf8');
assert.equal(source.split('const METADATA_SYNC_RETIRED=true;').length,2,'the retirement ships on');

function worker(retired){
 const records=new Map(),puts=[],calls=[],fetches=[];
 const bucket={
  get:async key=>records.has(key)?{etag:'e',json:async()=>JSON.parse(records.get(key))}:null,
  put:async(key,value)=>{puts.push(key);records.set(key,value);return {etag:'e'};},
  delete:async key=>{records.delete(key);},list:async()=>({objects:[],truncated:false}),
 };
 const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,WeakMap,JSON,TextEncoder,TextDecoder,Uint8Array,atob,encodeURIComponent,decodeURIComponent,crypto:webcrypto,console:{...console,log:()=>{}},setTimeout});
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);vm.runInContext(fs.readFileSync('src/sources.js','utf8'),context);
 vm.runInContext(scoped('src/metadata-cache.js','RealMetadataCache'),context);
 const code=source.replace('export default','globalThis.worker=');
 vm.runInContext(retired?code:code.replace('const METADATA_SYNC_RETIRED=true;','const METADATA_SYNC_RETIRED=false;'),context);
 const real=vm.runInContext('RealMetadataCache',context);
 context.MetadataCache={...real,...Object.fromEntries(['loadMetadataWorkingSet','saveMetadataWorkingSet'].map(name=>[name,(...args)=>{calls.push(name);return real[name](...args);}]))};
 context.diagnosticCode=(list,value)=>value;context.DIAGNOSTIC_VOCABULARY={};
 context.getHTML=async url=>{fetches.push(url);return '<html></html>';};
 context.parseWatchlist=()=>({total:1,films:[{id:'film-a',title:'A',url:'https://letterboxd.com/film/a/'}],next:null});
 context.sourceConfig=()=>({watchlist:'https://letterboxd.example/u/watchlist/',letterboxdUsername:'u'});
 context.requirePausePresence=async()=>false;context.sealedPublishAvailable=async()=>false;context.ratingsGate=async()=>({active:false});
 const env={BUCKET:bucket,METADATA_CACHE_DB_OPTIONAL:'standin',EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 return {context,env,records,puts,calls,fetches,run:name=>vm.runInContext(name,context)};
}

// Rollback value: a new member waits in the `metadata` stage, as before.
{
 const made=worker(false);
 const started=await made.run('beginSync')(made.env);
 assert.equal(started.stage,'metadata');assert.equal(started.remaining,1);
 assert.deepEqual(made.calls,['loadMetadataWorkingSet']);
 assert.equal(await made.run('saveCanonicalMirror')(made.env,'titles.json',{}),true,'the mirror writers are live');
}
// Retired: the run starts at `epg`, its members come from canonical D1 (none in the stand-in), and the cache is neither read nor written.
{
 const made=worker(true);
 made.records.set('metadata.json',JSON.stringify({'film-a':{id:'film-a',tmdbId:'603'}}));
 const started=await made.run('beginSync')(made.env);
 assert.equal(started.stage,'epg');assert.equal(started.remaining,0);
 const run=JSON.parse(made.records.get('sync.json'));
 assert.deepEqual(run.pending,[]);assert.equal(run.watchlist[0].tmdbId,undefined,'the cache is not an identity or a fact source');
 assert.deepEqual(run.watchlist[0].aliases,['A']);
 assert.deepEqual(made.calls,[]);
 for(const key of ['titles.json','people.json'])assert.equal(await made.run('saveCanonicalMirror')(made.env,key,{}),false,key);
 assert.equal((await made.run('putStoredJson')(made.env,'people.json','{}')).skipped,'canonical_mirror_frozen');
 assert.deepEqual(made.puts.filter(key=>MIRRORS.includes(key)),[]);
}
// Retired: a run created before the flip and left at `metadata` advances without fetching or writing anything but its checkpoint.
{
 const made=worker(true);
 made.records.set('sync.json',JSON.stringify({runId:'r1',stage:'metadata',watchlist:[{id:'film-a'}],pending:['film-a'],cursor:0,remaining:1,failures:[],metadataSyncIntent:[{}],updatedAt:new Date().toISOString()}));
 const response=await made.run('syncStep')(made.env,'/api/sync/metadata',{runId:'r1'},{});
 assert.deepEqual(await response.json(),{runId:'r1',stage:'epg',remaining:0,failedMetadata:0});
 const run=JSON.parse(made.records.get('sync.json'));
 assert.equal(run.stage,'epg');assert.equal(run.metadataSyncIntent,undefined);
 assert.deepEqual(made.calls,[]);assert.deepEqual(made.fetches,[]);assert.deepEqual(made.puts,['sync.json']);
 const again=await made.run('syncStep')(made.env,'/api/sync/metadata',{runId:'r1'},{});
 assert.equal((await again.json()).stage,'epg');assert.deepEqual(made.puts,['sync.json']);
}
console.log('metadata-sync-retirement: shipped on: no metadata stage, cache write or R2 mirror write is reachable, an unfinished run advances; reverted, the stage resumes');
