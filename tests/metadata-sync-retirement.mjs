// AIR-820 and AIR-821 (ADR 0244 D8d2 and D8d3): the `metadata_sync` stage and the three R2 mirror objects are gone. The real src/worker.js runs in a vm over a recording bucket.
import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';

const MIRRORS=['metadata.json','titles.json','people.json'];
const source=fs.readFileSync('src/worker.js','utf8');
for(const gone of ['METADATA_SYNC_RETIRED','metadataSync(','/api/sync/metadata','MetadataCache',...MIRRORS.map(key=>"'"+key+"'")])assert.ok(!source.includes(gone),gone);

function worker(){
 const records=new Map(),gets=[],puts=[];
 const bucket={
  get:async key=>{gets.push(key);return records.has(key)?{etag:'e',json:async()=>JSON.parse(records.get(key))}:null;},
  put:async(key,value)=>{puts.push(key);records.set(key,value);return {etag:'e'};},
  delete:async key=>{records.delete(key);},list:async()=>({objects:[],truncated:false}),
 };
 const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,WeakMap,JSON,TextEncoder,TextDecoder,Uint8Array,atob,encodeURIComponent,decodeURIComponent,crypto:webcrypto,console:{...console,log:()=>{}},setTimeout});
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);vm.runInContext(fs.readFileSync('src/sources.js','utf8'),context);
 vm.runInContext(source.replace('export default','globalThis.worker='),context);
 context.diagnosticCode=(list,value)=>value;context.DIAGNOSTIC_VOCABULARY={};
 context.getHTML=async url=>{return '<html></html>';};
 context.parseWatchlist=()=>({total:1,films:[{id:'film-a',title:'A',url:'https://letterboxd.com/film/a/'}],next:null});
 context.sourceConfig=()=>({watchlist:'https://letterboxd.example/u/watchlist/',letterboxdUsername:'u'});
 context.requirePausePresence=async()=>false;context.sealedPublishAvailable=async()=>false;context.ratingsGate=async()=>({active:false});
 const env={BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 return {env,records,gets,puts,run:name=>vm.runInContext(name,context)};
}

// A run starts at `epg`, its members come from canonical D1 (none in the stand-in), and no former mirror object is read or written.
{
 const made=worker();
 made.records.set('metadata.json',JSON.stringify({'film-a':{id:'film-a',tmdbId:'603'}}));
 const started=await made.run('beginSync')(made.env);
 assert.equal(started.stage,'epg');assert.equal(started.remaining,0);
 const run=JSON.parse(made.records.get('sync.json'));
 assert.deepEqual(run.pending,[]);assert.equal(run.watchlist[0].tmdbId,undefined,'the old object is not an identity or a fact source');
 assert.deepEqual(run.watchlist[0].aliases,['A']);
 assert.deepEqual([...made.gets,...made.puts].filter(key=>MIRRORS.includes(key)),[]);
}
// The retired route is not a step any more: nothing is written.
{
 const made=worker();
 made.records.set('sync.json',JSON.stringify({runId:'r1',stage:'epg',watchlist:[],pending:[],failures:[]}));
 const response=await made.run('syncStep')(made.env,'/api/sync/metadata',{runId:'r1'},{});
 assert.equal(response.status,404);assert.deepEqual(made.puts,[]);
}
console.log('metadata-sync-retirement: runs start at epg, no mirror object is read or written, /api/sync/metadata is gone');
