import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-697 branch 2, already-known canonical Film (read model). The Film and the trusted Letterboxd link exist before the snapshot; publishSnapshot is membership, not the identity admission.
// The fresh-addition order (verified target and a terminal owner first, then a Sync slot) is tests/letterboxd-sync-bundle-open-authority.mjs section F.
// Before assignment the member is unknown. A terminal Discovery reconcile does not assign it. The real chunk's replay rest leaves it unknown; the next due lap assigns it and the same route shows the slot.
// A runnable fast tick through the built Worker is the contrast: the harness can start work, and that start is not what assigns the slot. Offline. Not a latency or SLA measurement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {loadBundle,buildScenario,root,SITE} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Authority from '../src/discovery-authority.js';
import {admissionBounds} from '../src/domain/epg-priority-pause.js';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';
import {workerBundle} from './worker-bundle.mjs';

const bundle=await loadBundle(),scenario=await buildScenario('d1');
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const NOW=Date.parse('2026-11-29T20:00:00Z'),PAST=new Date(NOW-3600000).toISOString();
const RUN='33333333-3333-4333-8333-333333333333';
const w1={id:'w1',tmdbId:'42',title:'Hot Film',original:'Hot Film',year:2020,runtime:100,genres:[],directors:[],actors:[],shows:[]};
const member=(lid,title)=>({id:lid,title,year:2026,url:'https://letterboxd.com/film/'+lid+'/'});
class Bucket extends MemoryBucket{
 constructor(){super();this.writes=[];}
 async put(key,body,options){this.writes.push('put:'+key);return super.put(key,body,options);}
 async delete(key){this.writes.push('delete:'+key);return super.delete(key);}
}
const file=root+'/branch2-route.sqlite';fs.copyFileSync(scenario.dbFile,file);
const db=d1Standin(file);db.sql(OPEN);db.sql(POST_G1_CAPTURE_SQL); // production after G1: the numbered file's batch also inserts the capture row
{const lines=fs.readFileSync('migrations/0010_ratings_authority.sql','utf8').split('\n');db.sql([...lines.slice(53,84),...lines.slice(92,95)].join('\n'));}
db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open'");
const bucket=new Bucket();
const programme={runId:RUN,updatedAt:PAST,watchlistCount:1,films:[w1],catalogFilms:[],stats:{}};
const published=await PublishedEpg.publishGeneration({DB:db,BUCKET:bucket},{programmeRunId:RUN,phase:'published',expectedProgrammeRunId:'22222222-2222-4222-8222-222222222222',programme,watchlist:{updatedAt:PAST,films:[w1]}},{now:NOW});
assert.ok(published.pointed,'the generation is published');
db.sql("INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:90',1,'"+PAST+"')");
db.sql("INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:90','tmdb','90',1,0,NULL),('film:tmdb:90','letterboxd','new1',1,0,NULL)");
db.sql("UPDATE watchlist_authority SET mode='d1',generation=1,writes='open' WHERE id=1");
const admitted=await Watchlist.publishSnapshot(db,[member('w1','Hot Film'),member('new1','New Film')],{scanId:'s1',observedAt:PAST,completedAt:PAST},{now:NOW-1000});
assert.equal(admitted.ok,true,'the Watchlist admission is the real snapshot writer: '+JSON.stringify(admitted));
db.sql("UPDATE watchlist_authority SET mode='d1',generation=1,writes='open' WHERE id=1");

const env={DB:db,BUCKET:bucket,discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
let taken=await Authority.acquireLease(env,{programmeRunId:RUN});
if(!taken.lease&&taken.busy?.kind==='epg_priority'){
 db.sql("UPDATE published_epg_authority SET madrid_run_key='"+taken.busy.owedDayKey+"', finalized_run_id='"+RUN+"' WHERE id=1");
 db.sql("UPDATE discovery_authority SET published_programme_run_id='"+RUN+"' WHERE id=1");
 taken=await Authority.acquireLease(env,{programmeRunId:RUN});
}
assert.ok(taken.lease,'lease '+JSON.stringify(taken));
const nativeDay=db.sql('SELECT madrid_run_key AS day FROM published_epg_authority WHERE id=1')[0].day;
env.discoveryLease=taken.lease;
const show={channelId:'c',channel:'Channel c',start:NOW+3600000,end:NOW+3600000+100*60000};
const item={key:'new film',title:'New Film',normalizedTitle:'new film',year:2026,durations:[100],shows:[show],seenInLatestSnapshot:true,lastAiring:show.start};
await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;})()});
await Authority.upsertAdmissions(env,{tmdb_90:{id:'tmdb_90',tmdbId:'90',canonicalIdentity:'tmdb:90',title:'New Film'}},{lease:env.discoveryLease});
await Authority.writeDecisionDelta(env,{[item.key]:{previous:null,next:{status:'verified',filmId:'tmdb_90',tmdbId:'90',canonicalIdentity:'tmdb:90',identitySource:'tmdb_detail',anchor:[100],evidenceKey:Authority.evidenceKey(item)}}});
await Authority.releaseLease(env,env.discoveryLease);
env.discoveryLease=null;

async function watchlist(){
 let mutations=0;
 const mark=bucket.writes.length;
 const routed=d1Standin(file,{onBatch(statements){for(const item of statements)if(/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(item.text))mutations++;}});
 const response=await bundle.worker.fetch(new Request(SITE+'/api/watchlist'),{...env,DB:routed},{waitUntil(){}});
 const body=await response.json();
 const delta=bucket.writes.slice(mark);
 return {status:response.status,body,mutations,puts:delta.filter(key=>key.startsWith('put:')).length,deletes:delta.filter(key=>key.startsWith('delete:')).length};
}
const before=await watchlist();
assert.equal(before.status,200,JSON.stringify(before.body).slice(0,400));
const fresh=before.body.films.find(film=>film.id==='new1');
assert.ok(fresh,'members '+JSON.stringify((before.body.films||[]).map(film=>film.id)));
assert.equal(String(fresh.tmdbId),'90','the real route identifies the admitted member: '+JSON.stringify({tmdbId:fresh.tmdbId,link:fresh.tmdbLink,known:fresh.scheduleKnown,shows:fresh.shows}));
assert.deepEqual(fresh.shows,[],'verified is not assigned: no show');
assert.equal(fresh.scheduleKnown,false,'unknown, not an empty availability fact');
assert.equal(before.mutations,0,'D1 batch mutations on the route: '+before.mutations);
assert.equal(before.puts+before.deletes,0,'R2 put/delete on the route: '+before.puts+'/'+before.deletes);

const WB=workerBundle();
const source=fs.readFileSync(WB.index,'utf8');
let clock=Date.parse('2026-11-29T20:02:00Z');
const ClockDate=class extends Date{constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}};
const created=[];
const binding={async create(request){created.push(request);return {id:request.id};},async get(){return {status:async()=>({status:'complete'})};}};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date:ClockDate,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(){},error(){},warn(){}},ASSETS:{},fetch:async()=>new Response('x',{status:404})});
vm.runInContext(source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
context.__env={DB:db,BUCKET:bucket,DISCOVERY_WORKFLOW:binding,TMDB_API_READ_ACCESS_TOKEN:'t',LETTERBOXD_USERNAME:'tester',EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
const run=code=>vm.runInContext(code,context);
const json=value=>JSON.parse(JSON.stringify(value));
const instance='discovery_'+RUN+'_0';
const persist=async(name,record)=>{const current=json(await run('DiscoveryAuthority.read'+name+'(__env)'));const saved=json(await run('DiscoveryAuthority.write'+name+'(__env,'+JSON.stringify(record)+','+JSON.stringify(current.etag)+')'));assert.equal(saved.saved,true,JSON.stringify(saved));};
function publishFor(at){
 const bounds=admissionBounds(at);
 const day=Date.now()>=bounds.armAt?bounds.today:bounds.previous;
 db.sql("UPDATE published_epg_authority SET madrid_run_key='"+day+"', finalized_run_id='"+RUN+"' WHERE id=1");
 db.sql("UPDATE discovery_authority SET published_programme_run_id='"+RUN+"' WHERE id=1");
 db.sql("UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL WHERE id=1");
 return day;
}
const arm=admissionBounds(clock).armAt;
for(const at of [arm-60000,arm+60000]){
 clock=at;
 const day=publishFor(at);
 await persist('Continuation',{stage:'complete',reason:'complete',at:PAST,hopId:null,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
 assert.equal(db.sql('SELECT madrid_run_key AS day FROM published_epg_authority WHERE id=1')[0].day,day);
}
clock=Date.parse('2026-11-29T20:02:00Z');
publishFor(clock);
await persist('Continuation',{stage:'complete',reason:'complete',at:PAST,hopId:null,remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series:0,instanceId:instance,phase:'stopped',reason:'complete',updatedAt:PAST,waitingUntil:null,chunksThisInstance:3,lastProgress:null,recovery:null});
const stopped=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.equal(stopped.started,false);assert.equal(stopped.reason,'stopped',JSON.stringify(stopped));
assert.deepEqual(created,[]);
const still=await watchlist();
assert.equal(still.body.films.find(film=>film.id==='new1').scheduleKnown,false,'a terminal tick does not assign the slot');
assert.equal(still.mutations,0);assert.equal(still.puts+still.deletes,0);

await persist('Continuation',{stage:'paused',reason:'epg_committed',at:PAST,hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series:0,instanceId:instance,phase:'stopped',reason:'step_failure',updatedAt:PAST,waitingUntil:null,chunksThisInstance:3,lastProgress:null,recovery:{attempts:1,reason:'step_failure',at:new Date(clock-20*60000).toISOString(),dueAt:new Date(clock-15*60000).toISOString(),quarantined:false}});
const started=json(await run('reconcileDiscoveryRecovery(__env,{now:'+clock+'})'));
assert.equal(started.started,true,'the same fast tick starts a runnable recovery: '+JSON.stringify(started));
assert.equal(created.length,1);
const unassigned=await watchlist();
assert.equal(unassigned.body.films.find(film=>film.id==='new1').scheduleKnown,false,'starting the workflow is not the assignment');

db.sql("UPDATE published_epg_authority SET madrid_run_key='"+nativeDay+"', finalized_run_id='"+RUN+"' WHERE id=1");
const prior={schemaVersion:2,programmeRunId:RUN,replayAfter:'',replayLapAt:new Date(clock).toISOString()};
db.sql("UPDATE discovery_status SET programme_run_id='"+RUN+"', payload_json='"+JSON.stringify(prior).replace(/'/g,"''")+"' WHERE id=1");
async function chunk(){
 const held=await Authority.acquireLease(env,{programmeRunId:RUN});
 assert.ok(held.lease,'chunk lease '+JSON.stringify(held));
 context.__env.discoveryLease=held.lease;
 try{return json(await run('resolveDiscoveryChunk(__env,{films:[]},24,__env.discoveryLease)'));}
 finally{await Authority.releaseLease(env,held.lease);context.__env.discoveryLease=null;}
}
const resting=await chunk();
assert.equal(resting.assignment.bulkResting,true,'a just-completed lap rests inside the chunk: '+JSON.stringify(resting.assignment));
assert.equal(resting.assignment.bulkObservations,0);
const rested=await watchlist();
assert.equal(rested.body.films.find(film=>film.id==='new1').scheduleKnown,false,'the resting lap does not assign the slot');
assert.equal(rested.mutations,0);assert.equal(rested.puts+rested.deletes,0);
db.sql("UPDATE discovery_status SET payload_json=json_set(payload_json,'$.replayLapAt','"+new Date(clock-31*60*1000).toISOString()+"')");
const due=await chunk();
assert.equal(due.assignment.bulkResting,false,'the lap is due');
assert.ok(due.assignment.assigned>=1,'the due lap assigns the slot: '+JSON.stringify(due.assignment));
const after=await watchlist();
const shown=after.body.films.find(film=>film.id==='new1');
assert.equal(shown.shows.length,1,'the same route shows the slot after the due lap');
assert.equal(shown.shows[0].channel,'Channel c');
assert.equal(shown.shows[0].start,show.start);
assert.equal(after.mutations,0,'the route still writes nothing');
assert.equal(after.puts+after.deletes,0);

console.log('discovery-air697-branch2-route ok');
