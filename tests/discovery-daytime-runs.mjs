// AIR-1187 (owner decision, 28 Dec 2026): a drained series is opened again for the same programme when a pass would take a row now. Real bundle, a local
// sqlite stand-in of D1 and a stubbed TMDB; nothing here calls Cloudflare, TMDB or production D1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {loadBundle,buildScenario,root} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import * as Authority from '../src/discovery-authority.js';
import {candidateOwedDay} from '../src/domain/epg-priority-pause.js';

const scenario=await buildScenario('d1',{hold:true});
const file=root+'/daytime.sqlite';
fs.copyFileSync(scenario.dbFile,file);
const db=d1Standin(file);
const NOW=Date.now(),HOUR=3600000,PAST=new Date(NOW-6*HOUR).toISOString();
const RUN='33333333-3333-4333-8333-333333333333';
const bucket=new MemoryBucket();
const programme={runId:RUN,updatedAt:PAST,watchlistCount:0,films:[],catalogFilms:[],stats:{}};
const published=await PublishedEpg.publishGeneration({DB:db,BUCKET:bucket},{programmeRunId:RUN,phase:'published',expectedProgrammeRunId:'22222222-2222-4222-8222-222222222222',programme,watchlist:{updatedAt:PAST,films:[]}},{now:NOW});
assert.ok(published.pointed,JSON.stringify(published));
db.sql("UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+RUN+"', published_programme_run_id='"+RUN+"' WHERE id=1");
db.sql("UPDATE discovery_lease SET lease_id=NULL, expires_at=0, programme_run_id='"+RUN+"' WHERE id=1");
db.sql("UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+RUN+"', madrid_run_key='"+candidateOwedDay(NOW)+"', finalized_run_id='"+RUN+"' WHERE id=1");
db.sql("UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL, override_day_key=NULL WHERE id=1");

const bundle=await loadBundle();
const created=[],searched=[];
let tmdb=()=>({total_pages:1,results:[]});
const binding={async create(request){if(created.some(item=>item.id===request.id))throw new Error('already exists');created.push(request);return {id:request.id};},async get(){return {status:'running'};}};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(){},error(){},warn(){}},ASSETS:{},
 fetch:async url=>{searched.push(String(url));return new Response(JSON.stringify(tmdb(String(url))),{headers:{'Content-Type':'application/json'}});}});
vm.runInContext(bundle.source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace(/^export /gm,''),context);
context.__env={DB:db,BUCKET:bucket,DISCOVERY_WORKFLOW:binding,TMDB_API_READ_ACCESS_TOKEN:'t',TMDB_REQUEST_INTERVAL_MS:0,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
const run=code=>vm.runInContext(code,context);
const json=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const call=async code=>json(await run(code));
const read=name=>call('DiscoveryAuthority.read'+name+'(__env)');
async function persist(name,record){
 const current=await read(name);
 const saved=await call('DiscoveryAuthority.write'+name+'(__env,'+JSON.stringify(record)+','+JSON.stringify(current.etag)+')');
 assert.equal(saved.saved,true,name+' '+JSON.stringify(saved));
}
const compact=RUN.replace(/-/g,'');
const text=value=>"'"+String(value).replace(/'/g,"''")+"'";
async function observe(key,{title='Film '+key,start=NOW+HOUR,decision=null}={}){
 db.sql("DELETE FROM discovery_decision; DELETE FROM discovery_observation_show; DELETE FROM discovery_observation");
 const item={key,title,normalizedTitle:title.toLowerCase(),year:2001,durations:[100],shows:[{channelId:'c',channel:'C',start,end:start+HOUR}],seenInLatestSnapshot:true,lastAiring:start};
 const evidence=Authority.evidenceKey(item);
 db.sql("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) VALUES ('active',"+text(key)+",'active',"+text(RUN)+","+text(item.normalizedTitle)+","+text(title)+",2001,"+text(evidence)+",1,"+NOW+","+start+",NULL,"+text(JSON.stringify(item))+")");
 db.sql("INSERT INTO discovery_observation_show (source_key, observation_key, ordinal, channel_id, channel, start_ms, end_ms) VALUES ('active',"+text(key)+",0,'c','C',"+start+","+(start+HOUR)+")");
 if(decision){
  const stored={evidenceKey:evidence,checkedAt:PAST,...decision};
  db.sql("INSERT INTO discovery_decision (observation_key, generation, status, evidence_key, terminal_reason, retry_at, decision_hash, payload_json) VALUES ("+text(key)+",1,"+text(stored.status)+","+text(stored.evidenceKey)+","+(stored.terminalReason?text(stored.terminalReason):'NULL')+","+(stored.retryAt?text(stored.retryAt):'NULL')+","+text(await Authority.decisionHash(stored))+","+text(JSON.stringify(stored))+")");
 }
}
const waiting=retryAt=>({status:'no_confident_match',attempts:1,retryAt});
const report={chunks:4,since:PAST};
async function drained(reason='complete',{series=2}={}){
 await persist('Continuation',reason==='complete'?{stage:'complete',reason:null,at:PAST,hopId:'hop-drain',remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN}:{stage:'paused',reason:'chunk_budget',at:PAST,hopId:'hop-drain',remainingChunks:0,nextCatchUpAt:PAST,retryAt:null,programmeRunId:RUN});
 await persist('Workflow',{schemaVersion:1,programmeRunId:RUN,series,instanceId:'discovery_'+compact+'_'+series,phase:'stopped',reason,updatedAt:PAST,waitingUntil:null,chunksThisInstance:3,lastProgress:null,recovery:null,lastUsefulProgressAt:PAST,usefulProgressTrackedSince:PAST,report});
 created.splice(0);
}
const hourly=()=>call('reconcileDiscoveryWorkflow(__env,{scheduled:true,now:Date.now()})');
async function rests(label){
 const before=[(await read('Continuation')).etag];
 const outcome=await hourly();
 assert.notEqual(outcome.started,true,label+' '+JSON.stringify(outcome));
 assert.equal(created.length,0,label);
 assert.deepEqual([(await read('Continuation')).etag],before,label+': the drained series is untouched');
}

// 1. Nothing a pass would take: the series rests. A retry not due yet, a given-up row, a screened row already stored as excluded, a showing beyond 24 h.
await drained();
await observe('later',{decision:waiting(new Date(NOW+24*HOUR).toISOString())});await rests('retry not due');
await observe('gone',{decision:{status:'no_confident_match',attempts:5,terminalReason:'repeated_uncertain_match',retryAt:null}});await rests('given up');
await observe('serial',{title:'Film 3 серия',decision:{status:'excluded_nonfilm',reason:'series_part',evidenceKey:'other'}});await rests('a stored exclusion the screen reproduces is selected by SQL and left alone by the pass');
await observe('far',{start:NOW+48*HOUR});await rests('outside the window');

// 2. Due work and only the hourly firing: an unscheduled reconcile and the two-minute tick open nothing.
await observe('due',{decision:waiting(PAST)});
assert.notEqual((await call('reconcileDiscoveryWorkflow(__env,{})')).started,true);
assert.notEqual((await call('reconcileDiscoveryRecovery(__env,{now:Date.now()})')).started,true);
assert.equal(created.length,0);

// 3. The EPG-priority pause holds it.
db.sql("UPDATE published_epg_authority SET finalized_run_id=NULL, madrid_run_key='2000-01-01' WHERE id=1");
db.sql("UPDATE discovery_epg_priority SET state='paused', owed_day_key='"+candidateOwedDay(NOW)+"' WHERE id=1");
assert.equal((await call('DiscoveryAuthority.readDiscoveryGates(__env,Date.now())')).priority.paused,true);
await rests('EPG pause');
db.sql("UPDATE published_epg_authority SET finalized_run_id='"+RUN+"', madrid_run_key='"+candidateOwedDay(NOW)+"' WHERE id=1");
db.sql("UPDATE discovery_epg_priority SET state='clear', owed_day_key=NULL WHERE id=1");

// 4. A retry that came due opens one successor of the same generation, for both drained shapes; the old useful-work clock is not carried.
for(const reason of ['complete','backlog_empty']){
 await drained(reason,{series:reason==='complete'?2:3});
 const next=reason==='complete'?3:4;
 const outcome=await hourly();
 assert.equal(outcome.started,true,reason+' '+JSON.stringify(outcome));
 assert.deepEqual(created.map(item=>item.id),['discovery_'+compact+'_'+next]);
 assert.deepEqual(json(created[0].params),{programmeRunId:RUN,series:next,quietMs:180000},'a series the hourly tick opens for due work waits before its first chunk');
 const continuation=(await read('Continuation')).record,workflow=(await read('Workflow')).record;
 assert.deepEqual([continuation.stage,continuation.reason,continuation.programmeRunId,continuation.remainingChunks],['paused','due_work',RUN,12]);
 assert.equal(workflow.phase,'running');
 assert.equal(workflow.usefulProgressTrackedSince,undefined);
 assert.equal(workflow.lastUsefulProgressAt,undefined);
 assert.ok(workflow.report,'the period accumulator is carried');
 await hourly();
 assert.equal(created.length,1,'a live successor is not doubled');
}

// 4a. A due row behind more than a page of rows the pass leaves alone is still found.
await observe('zz-due',{decision:waiting(PAST)});
const skippedEvidence=JSON.stringify({status:'excluded_nonfilm',reason:'series_part',evidenceKey:'other',checkedAt:PAST});
for(let i=0;i<85;i++){
 const key='a'+String(i).padStart(3,'0'),title='Film '+i+' серия',item={key,title,normalizedTitle:title.toLowerCase(),year:2001,durations:[100],seenInLatestSnapshot:true,lastAiring:NOW+HOUR};
 db.sql("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) VALUES ('active',"+text(key)+",'active',"+text(RUN)+","+text(item.normalizedTitle)+","+text(title)+",2001,'now',1,"+NOW+","+(NOW+HOUR)+",NULL,"+text(JSON.stringify(item))+");INSERT INTO discovery_observation_show (source_key, observation_key, ordinal, channel_id, channel, start_ms, end_ms) VALUES ('active',"+text(key)+",0,'c','C',"+(NOW+HOUR)+","+(NOW+2*HOUR)+");INSERT INTO discovery_decision (observation_key, generation, status, evidence_key, decision_hash, payload_json) VALUES ("+text(key)+",1,'excluded_nonfilm','other','h',"+text(skippedEvidence)+")");
}
assert.equal((await call('DiscoveryAuthority.selectDueObservations(__env,{})')).items.some(row=>row.candidate.key==='zz-due'),false);
assert.equal(await call('discoveryDueWork(__env,Date.now())'),true);

// 5. An owner «проверить заново», a showing that slid into the window and a row never looked at are all due.
for(const [key,options] of [['recheck',{decision:{status:'needs_verification',attempts:1,retryAt:null}}],['slid',{start:NOW+23*HOUR}]]){
 await observe(key,options);await drained();
 assert.equal((await hourly()).started,true,key);
}

// 6. A firing that wrote the continuation and died before the successor existed is finished by the next one, without asking again.
await drained();
await persist('Continuation',{stage:'paused',reason:'due_work',at:PAST,hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
await observe('nothing',{start:NOW+48*HOUR});
assert.equal((await hourly()).started,true);
assert.deepEqual(created.map(item=>item.id),['discovery_'+compact+'_3']);

// 7. The pass of that series takes the due row, does not lap again what the run has finished, and leaves the queue drained: the next hour rests.
await observe('due',{decision:waiting(PAST)});
const finishedLap=new Date(NOW-6*HOUR).toISOString();
db.sql("UPDATE discovery_status SET payload_json="+text(JSON.stringify({programmeRunId:RUN,hopId:'hop-drain',replayAfter:'',replayLapAt:finishedLap,legacyAfter:'',legacyLapAt:finishedLap,bindAfter:'',bindLapAt:finishedLap,remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0}))+" WHERE id=1");
await drained();
assert.equal((await hourly()).started,true);
await bucket.put('programme.json',JSON.stringify(programme));
// AIR-1323: the instance of that series sleeps before its first chunk, while the hourly tick reads D1; the search starts only after the sleep.
const workflowSteps=async params=>{
 const names=[];
 const step={async do(name,fn){names.push(name);return fn();},async sleep(name,ms){names.push(name+':'+ms+':'+searched.length);},async sleepUntil(name){names.push(name);}};
 context.__step=step;
 const result=await call('runDiscoveryWorkflow(__env,'+JSON.stringify(params)+',__step)');
 return {names,result};
};
const searchedBefore=searched.length;
const firstRun=await workflowSteps(created[0].params);
assert.equal(firstRun.names[0],'tick-quiet:180000:'+searchedBefore,JSON.stringify(firstRun.names));
assert.equal(firstRun.names.filter(name=>name.startsWith('tick-quiet')).length,1);
assert.ok(firstRun.names.some(name=>name.startsWith('chunk-')));
assert.deepEqual([firstRun.result.reason,firstRun.result.chunks],['complete',1],JSON.stringify(firstRun));
// Without the payload field (every other start) there is no sleep and the numbered step names are the same.
await persist('Workflow',{...(await read('Workflow')).record,phase:'running',reason:'started'});
const otherRun=await workflowSteps({programmeRunId:RUN,series:created[0].params.series});
assert.deepEqual(otherRun.names,['owner-0','recovery-bound-1','plan-2','stop-3'],JSON.stringify(otherRun));
const status=json(await run("loadJSON(__env,'epg/discovery-status.json')"));
assert.equal(status.checked,1,JSON.stringify(status));
assert.ok(searched.length>0);
assert.equal(status.dayPass,true);
assert.equal(status.replayLapAt,finishedLap,'no second replay lap');
assert.equal(status.assignment.bulkResting,true);
assert.equal(status.legacyLapAt,finishedLap);
assert.equal(status.legacyRevalidation.resting,true);
assert.equal((await read('Continuation')).record.stage,'complete',JSON.stringify(status));
await persist('Workflow',{...(await read('Workflow')).record,phase:'stopped',reason:'complete'});
created.splice(0);
await rests('the pass left nothing due');
// 8. The queue the status shows is what a pass would take, and a row the pass leaves alone does not keep its series open.
const rows=[
 ['taken-new',null,1],
 ['taken-ambiguous-due',{status:'ambiguous',retryAt:PAST},1],
 ['taken-month-old',{status:'no_confident_match',attempts:5,terminalReason:'repeated_uncertain_match',retryAt:null,checkedAt:new Date(NOW-31*24*HOUR).toISOString()},1],
 ['waiting',waiting(new Date(NOW+24*HOUR).toISOString()),0],
 ['excluded-same-evidence',{status:'excluded_nonfilm',reason:'series_part'},0],
];
for(const [key,decision,takes] of rows){
 const item={key,title:'Film '+key,normalizedTitle:'film '+key,year:2001,durations:[100],shows:[{channelId:'c',channel:'C',start:NOW+HOUR,end:NOW+2*HOUR}],seenInLatestSnapshot:true,lastAiring:NOW+HOUR};
 const stored=decision&&{evidenceKey:Authority.evidenceKey(item),checkedAt:PAST,...decision};
 assert.equal(await call('discoveryCounts(['+JSON.stringify(item)+'],'+JSON.stringify({[key]:stored})+','+NOW+').readyNow'),takes,key);
}
await observe('serial',{title:'Film 3 серия',decision:{status:'excluded_nonfilm',reason:'series_part',evidenceKey:'other'}});
await persist('Continuation',{stage:'paused',reason:'due_work',at:PAST,hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
const skipped=await call("advanceDiscovery(__env,{caller:'internal',chunkBudgetMs:300000})");
assert.deepEqual([skipped.checked,skipped.remaining],[0,0],JSON.stringify(skipped));
assert.equal((await read('Continuation')).record.stage,'complete');
// 9. The mark is the series', not the run's: its own checkpoints carry it, an ordinary series of the same run laps again.
assert.equal((await call("continuationAfterChunk({stage:'partial',dayPass:true,remaining:1},5,'hop',new Date().toISOString(),'"+RUN+"')")).dayPass,true);
assert.equal((await call("continuationAfterChunk({stage:'partial',remaining:1},5,'hop',new Date().toISOString(),'"+RUN+"')")).dayPass,undefined);
db.sql("UPDATE discovery_status SET payload_json="+text(JSON.stringify({programmeRunId:RUN,hopId:'hop-day',dayPass:true,replayAfter:'',replayLapAt:finishedLap,remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0}))+" WHERE id=1");
await persist('Continuation',{stage:'paused',reason:'epg_committed',at:PAST,hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
const ordinary=await call("advanceDiscovery(__env,{caller:'internal',chunkBudgetMs:300000})");
assert.equal(ordinary.dayPass,undefined);
assert.notEqual(ordinary.replayLapAt,finishedLap,'an ordinary series laps the replay again');

// 9a. A daytime chunk that ends after its cheap-pass status and before its final one (here a typed refusal on the score preview) hands the next chunk the
// same run: the finished laps, the sweep count, the replay statistics and the daytime mark. Production, 30 Dec: new laps during the day and whole chunk budgets
// spent on a series with almost nothing to do.
const verified={status:'verified',filmId:'tmdb_5',tmdbId:'5'};
const seeded={programmeRunId:RUN,hopId:'hop-before',replayAfter:'',replayLapAt:finishedLap,legacyAfter:'',legacyLapAt:finishedLap,bindAfter:'',bindLapAt:finishedLap,
 legacyRevalidation:{totals:{sweepChunks:7}},replayStats:{programmeRunId:RUN,chunks:9,firstReplayChunkAt:finishedLap},remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0};
const seed=()=>db.sql("UPDATE discovery_status SET payload_json="+text(JSON.stringify(seeded))+" WHERE id=1");
const dayRecord={stage:'paused',reason:'due_work',at:PAST,hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN};
const advance=()=>call("advanceDiscovery(__env,{caller:'internal',chunkBudgetMs:300000})");
const stored=async()=>json(await run("loadJSON(__env,'epg/discovery-status.json')"));
const unfinishedChunk=async()=>{
 run("globalThis.__preview=saveScorePreview;saveScorePreview=async()=>{throw Object.assign(new Error('discovery_unavailable'),{code:'discovery_unavailable'});}");
 try{return await advance();}finally{run('saveScorePreview=globalThis.__preview');}
};
const due=async()=>persist('Continuation',{...(await read('Continuation')).record,retryAt:PAST,nextCatchUpAt:PAST});

await observe('seen',{decision:verified});
seed();await persist('Continuation',dayRecord);
assert.equal((await unfinishedChunk()).availabilityRevalidation,true);
let left=await stored();
assert.equal(left.checkpoint,'cheap_pass','the chunk left its interim status');
assert.deepEqual([left.replayLapAt,left.bindLapAt,left.legacyLapAt,left.legacyRevalidation.totals.sweepChunks],[finishedLap,finishedLap,finishedLap,7]);
assert.equal((await read('Continuation')).record.dayPass,true,'a refused hop keeps the daytime mark');
await due();
const after=await advance();
assert.equal(after.dayPass,true);
assert.deepEqual([after.replayLapAt,after.bindLapAt,after.legacyLapAt],[finishedLap,finishedLap,finishedLap],'no new lap');
assert.equal(after.assignment.bulkResting,true);
assert.equal(after.legacyRevalidation.totals.sweepChunks,7,'the sweep allowance is not reset');
assert.deepEqual([after.replayStats.firstReplayChunkAt,after.replayStats.chunks,after.replayStats.unfinishedChunks],[finishedLap,9,1]);
assert.equal((await read('Continuation')).record.stage,'complete','nothing to do ends the series: '+JSON.stringify(after));

// 9b. The same with a name the unfinished chunk could have verified: the replay laps once more (decision 5 is the repair), from the first key.
await observe('due',{decision:waiting(PAST)});
seed();await persist('Continuation',dayRecord);
await unfinishedChunk();
left=await stored();
assert.deepEqual([left.replayLapAt,left.replayAfter,left.bindLapAt,left.legacyLapAt],[null,'',finishedLap,finishedLap]);
await due();
const repaired=await advance();
assert.equal(repaired.assignment.bulkResting,false);
assert.equal(repaired.legacyRevalidation.resting,true);

// 9c. A hop that never reached its checkpoint: the running record, the resumed chunk and the fail-closed record all keep the mark.
await observe('seen',{decision:verified});
for(const interruptions of [0,1]){
 seed();await persist('Continuation',{...dayRecord,stage:'running',reason:null,hopId:'hop-killed',dayPass:true,...(interruptions?{interruptions}:{})});
 const resumed=await advance();
 const record=(await read('Continuation')).record;
 if(interruptions){assert.equal(record.reason,'interrupted');assert.equal(record.dayPass,true);}
 else{assert.equal(resumed.dayPass,true,JSON.stringify(resumed));assert.equal(resumed.assignment.bulkResting,true);}
}

// 10. A daytime chunk that verified a name but could not write its showings asks for the replay again and does not complete.
const found={id:901,title:'Film missed',original_title:'Film missed',release_date:'2001-06-01',runtime:100,overview:'x',genres:[{id:18,name:'Drama'}],credits:{cast:[],crew:[]},translations:{translations:[]},alternative_titles:{titles:[]}};
tmdb=url=>url.includes('/search/')?{total_pages:1,results:[found]}:found;
await observe('missed',{decision:waiting(PAST)});
db.sql("UPDATE discovery_status SET payload_json="+text(JSON.stringify({programmeRunId:RUN,hopId:'hop-day',replayAfter:'',replayLapAt:finishedLap,remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0}))+" WHERE id=1");
await persist('Continuation',{stage:'paused',reason:'due_work',at:PAST,hopId:null,remainingChunks:12,nextCatchUpAt:null,retryAt:null,programmeRunId:RUN});
run("DiscoveryAuthority.assignObservationSlots=async()=>({assigned:[],skipped:[],outcomes:{statement_deferred:1},reason:null})");
const missed=await call("advanceDiscovery(__env,{caller:'internal',chunkBudgetMs:300000})");
assert.equal(missed.stage,'partial',JSON.stringify(missed));
assert.equal(missed.replayLapAt,null);
assert.equal((await read('Continuation')).record.dayPass,true);
const repair=await call("advanceDiscovery(__env,{caller:'internal',chunkBudgetMs:300000})");
assert.equal(repair.assignment.bulkResting,false,'the daytime series laps once more: '+JSON.stringify(repair));
console.log('discovery daytime runs: ok');
