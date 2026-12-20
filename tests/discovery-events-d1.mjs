// AIR-410 (ADR 0111): every scheduled hourly firing of the Discovery reconcile writes exactly one immutable `discovery` Events Log report for its UTC hour,
// with the deltas since the previous report, whatever the Workflow is doing. Chunk counters are attributed by commit time and counted once (replay-safe),
// delivery goes through a capped durable outbox with a create-only put, an unknown reading is `null` and never a 0, and a read writes nothing.
// No production binding is read or written.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import * as Publication from '../src/event-publication.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const records=new Map(),etags=new Map();let revision=0,puts=[];
const bucket={
 async get(key){return records.has(key)?{etag:etags.get(key),json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value,options={}){
  const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&records.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;
  records.set(key,JSON.parse(value));etags.set(key,String(++revision));puts.push(key);return {etag:etags.get(key)};
 },
 async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key})),truncated:false};}
};
const set=(key,value)=>{records.set(key,structuredClone(value));etags.set(key,String(++revision));};
const creates=[];
const binding={
 async create(request){creates.push(request);const prior=creates.filter(item=>item.id===request.id).length;if(prior>1){const error=new Error('Instance already exists');throw error;}return {id:request.id};},
 async get(){return {status:'running'};}
};
const env={BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0,LETTERBOXD_USERNAME:'tester',DISCOVERY_WORKFLOW:binding};
const warnings=[];
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,setTimeout,console:{log(){},error(){},warn(line){try{warnings.push(JSON.parse(line));}catch{warnings.push({unparsed:true});}}},ASSETS:{},fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/continuation.js','src/discovery-workflow.js','src/worker.js']){
 vm.runInContext(fs.readFileSync(file,'utf8').replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
}
const worker=context.worker,call=code=>vm.runInContext(code,context),realAdvance=context.advanceDiscovery;
const execution={waitUntil(){}};
const origin='https://iptv.example',headers={'Content-Type':'application/json'};
const post=async(path,body,environment=env)=>{const response=await worker.fetch(new Request(origin+path,{method:'POST',headers,body:JSON.stringify(body)}),environment,execution);return {status:response.status,data:await response.json()};};
const status=async(environment=env)=>(await worker.fetch(new Request(origin+'/api/enrichment/pipeline/status'),environment,execution)).json();
const now=Date.now(),iso=new Date(now).toISOString();
const GENERATION='a30f67e9-3a11-4f65-b9ec-ccdadfcedbfe',OTHER='b2699929-1111-4222-8333-444444444444';
const INSTANCE=`discovery_${GENERATION.replace(/-/g,'')}_0`;

// AIR-773 (ADR 0239) on the REAL D1 workflow authority (local sqlite stand-in, nothing calls Cloudflare): the quiet-hour fence, the episode start and the generation-bump
// refusals go through `Authority.writeWorkflow`, with the Events Log in its legacy R2 mode and in the `pub:2` D1 index mode.
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-discovery-events-d1-'));
const chain=['0001_schema_v1', '0002_generation_stage', '0003_candidate_show_identity', '0004_projection_state', '0005_film_sync_state', '0006_metadata_cache', '0007_prediction_authority', '0008_published_epg_authority', '0009_owner_review_authority', '0010_ratings_authority', '0011_discovery_authority', '0012_discovery_seal', '0013_film_person_authority', '0014_localization_source', '0015_film_admission', '0016_tmdb_retirement_decision', '0017_epg_orchestration', '0018_projector_window'];
const BASE=Date.UTC(2026,10,11,10),HOUR=3600000;
let databases=0;
const migrate=(publication=false)=>{
 const file=path.join(root,'d1-'+(databases++)+'.sqlite');
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 const db=d1Standin(file);if(publication)for(const statement of [Publication.PUBLICATION_TABLE_SQL,Publication.PUBLICATION_INDEX_SQL])db.sql(statement);db.sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");return db;
};
const withDb=(db,options={})=>({...env,DB:db,...options});
vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,''),context);
context.DiscoveryAuthority=Authority;
context.PublishedEpg={currentGeneration:async()=>({authority:'d1',programmeRunId:GENERATION,phase:'published',generation:1,fence:'d1:1:'+GENERATION}),readAuthority:async()=>({ready:true,mode:'d1',cutover:'open',programmeRunId:GENERATION}),repairMirrors:async()=>{},readDocumentAt:async()=>null,saveWatchlist:async()=>null,publishGeneration:async()=>({ok:true}),writeMirrors:async()=>true};
// the queue proof is the one thing this test does not exercise: a proven-empty queue, unless a case says otherwise
let queueProof={remaining:0,cheapRemaining:0,error:null,empty:true,incomplete:false,unconfirmed:false,reason:null};
context.discoveryReportQueue=async()=>({...queueProof});
const eventKeys=()=>[...records.keys()].filter(key=>key.startsWith('events/items/')||key.startsWith('events/pub/'));
const events=()=>eventKeys().map(key=>records.get(key)).filter(event=>event?.type==='discovery');
const reports=()=>events().filter(event=>event.kind==='hour').sort((a,b)=>a.at<b.at?-1:1);
const starts=()=>events().filter(event=>event.kind==='resumed');
const notices=()=>events().filter(event=>event.kind==='report_failed');
const stoppedOf={started:false,reason:'stopped',programmeRunId:GENERATION};
const cron=n=>({scheduled:true,now:BASE+n*HOUR+1000});
const readRecord=async environment=>(await Authority.readWorkflow(environment)).record;
const generationOf=db=>Number(db.sql('SELECT generation FROM discovery_authority WHERE id=1')[0].generation);
const outboxOf=async environment=>(await readRecord(environment))?.outbox||[];
const closed=(environment,n,outcome=stoppedOf)=>call('closeHourlyDiscoveryReport')(environment,outcome,cron(n));

for(const mode of ['legacy','pub2']){
 records.clear();etags.clear();puts.length=0;
 const db=migrate(mode==='pub2');
 const environment=withDb(db,mode==='pub2'?{EVENTS_PUBLICATION:'off:20261111T00-'}:{});
 const first=await Authority.writeWorkflow(environment,{schemaVersion:1,programmeRunId:GENERATION,series:0,instanceId:INSTANCE,phase:'stopped',reason:'complete',updatedAt:iso,waitingUntil:null,recovery:null},null);
 assert.equal(first.saved,true,mode+': the workflow record lives in D1');
 const listed=()=>mode==='pub2'?[...records.keys()].filter(key=>key.startsWith('events/pub/')).map(key=>records.get(key)).filter(event=>event?.type==='discovery'):events();
 void listed;
 // one confirmation, then silence: every quiet hour advances lastClosedHour by a real compare-and-swap and costs no event
 assert.equal((await closed(environment,0)).closed,true);
 const afterFirst=await readRecord(environment);assert.deepEqual([afterFirst.report.lastStatus,afterFirst.report.episodeOpen],['empty',false]);
 const published=[...records.keys()].filter(key=>key.startsWith('events/')).length;
 let generation=generationOf(db);
 for(let n=1;n<=6;n++){
  const quiet=await closed(environment,n);assert.equal(quiet.reason,'idle_unchanged',mode+' hour '+n);
  const record=await readRecord(environment);assert.equal(record.report.lastClosedHour,call('discoveryHourStamp')(BASE+n*HOUR),'the fence is durable in D1');
  assert.equal(generationOf(db),generation+1,'a quiet CAS is one fenced D1 write');generation=generationOf(db);
 }
 assert.equal([...records.keys()].filter(key=>key.startsWith('events/')).length,published,mode+': six quiet hours write no event object');
 for(const n of [2,6]){const replay=await closed(environment,n);assert.match(replay.reason,/^(already_closed|stale_hour)$/);}
 assert.equal(generationOf(db),generation,'a replay writes nothing');

 // work: the checkpoint swap opens the episode and appends the start; delivery puts it in the mode's store under its own id
 let started=false;
 const outcome={summary:{checked:8,added:2,reused:0,screenedOut:0,touched:0,tmdbCalls:1,remaining:5,cheapRemaining:0,error:null,usefulProgress:true,discoveryReason:null},usefulProgress:true,continuation:null};
 const saved=await call('settleWorkflowIfOwner')(environment,INSTANCE,record=>{const episode=call('discoveryEpisodePatch')(record,call('workflowProgressPatch')(record,{outcome,pinned:GENERATION,series:0,chunks:1,meter:{statements:0,batches:0},tally:{total:0},chunkKey:INSTANCE+':1',ownVersion:{}}),outcome,GENERATION,BASE+7*HOUR+5000);started=episode.started;return episode.patch;});
 assert.equal(saved.saved,true);assert.equal(started,true);
 const pending=await outboxOf(environment);assert.deepEqual(pending.map(event=>event.kind),['resumed']);
 await call('deliverDiscoveryOutbox')(environment);
 assert.deepEqual(await outboxOf(environment),[],mode+': delivered');
 const all=[...records.entries()].filter(([key])=>key.includes(pending[0].id));
 assert.equal(all.length>=1,true,mode+': the start is stored under its own identity: '+pending[0].id);
 assert.equal(records.has('events/pub/'+pending[0].id+'.json'),false,mode+': AIR-799 leftover intervals admit no pub');
 assert.equal(eventKeys().some(key=>key.startsWith('events/items/')&&key.endsWith(pending[0].id+'.json')),true,mode+': the start is on the items key');
 // the next hour reports the work with its deltas, in the same mode; then the proven-empty hour that ends it, then silence
 queueProof={...queueProof,remaining:5,empty:false};
 assert.equal((await closed(environment,8)).closed,true);
 queueProof={remaining:0,cheapRemaining:0,error:null,empty:true,incomplete:false,unconfirmed:false,reason:null};
 assert.equal((await closed(environment,9)).closed,true);
 assert.equal((await closed(environment,10)).reason,'idle_unchanged');
 const record=await readRecord(environment);assert.deepEqual([record.report.episodeOpen,record.report.lastStatus],[false,'empty']);

 // a held projector window refuses the quiet write inside the SAME statement: it is the typed notice (the existing failure contract), nothing is handled, and the next firing handles the hour
 const lastClosed=async()=>(await readRecord(environment)).report.lastClosedHour;
 const handled=await lastClosed();
 db.sql("INSERT OR REPLACE INTO projector_window (id,state,owner,requested_at,expires_at) VALUES (1,'held','test',"+Date.now()+","+(Date.now()+60000)+")");
 const refused=await call('closeHourlyDiscoveryReport')(environment,stoppedOf,{...cron(11),wait:async()=>{}});
 assert.equal(refused.closed,false,mode+': a held window');assert.deepEqual(notices().filter(event=>event.at===new Date(BASE+11*HOUR).toISOString()).map(event=>event.reason),['projector_window'],'the typed notice');assert.equal(await lastClosed(),handled,'nothing handled while refused');
 db.sql("UPDATE projector_window SET state='idle',owner=NULL,requested_at=NULL,expires_at=0 WHERE id=1");
 assert.equal((await closed(environment,12)).reason,'idle_unchanged');assert.equal(await lastClosed(),call('discoveryHourStamp')(BASE+12*HOUR),'handled on the next firing');
}

console.log('Discovery events on D1 authority: quiet-hour fence, episode start and typed window refusal in legacy and pub:2 modes passed');
