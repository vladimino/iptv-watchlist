// AIR-816 (ADR 0244 node D8a). The `catalog_posters` stream of the production Monitor is the canonical poster coverage from D1: numbers when it was read, one issue when it was
// not, never zero for unknown. The weekly writer's checkpoint is not read, its write-once markers stay for the footer, and its retired issues close without a false recovery.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {attachMonitor} from './monitor-d1.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain,g} from './ratings-harness.mjs';
import {evaluateCatalogPosters,LEGACY_CATALOG_POSTER_KEYS} from '../src/domain/monitor-policy.js';
import {unknownPosterCoverage} from '../src/canonical-poster-read.js';

const H=3600000,at=ms=>new Date(ms).toISOString();
const T0=Date.parse('2026-12-22T10:00:00Z'),KEY='monitor/state.json',CP='epg/catalog-poster-weekly.json';
const read={contract:'canonical-poster-coverage/v1',complete:true,problems:[],films:100,withPoster:90,withoutPoster:10,awaitingCore:7,noPosterAtSource:2,unproved:1,reasons:{},sample:{}};

// The pure rule.
assert.deepEqual(evaluateCatalogPosters(read),{stream:'catalog_posters',state:'healthy',issues:[],facts:{state:'read',films:100,withPoster:90,awaitingCore:7,noPosterAtSource:2,unproved:1}});
assert.equal(evaluateCatalogPosters({...read,films:0,withPoster:0,awaitingCore:0,noPosterAtSource:0,unproved:0}).state,'healthy','an empty catalogue that was read is a real zero');
for(const [label,facts,detail] of [['unreadable',unknownPosterCoverage('facts_unreadable'),'facts_unreadable'],['marker',unknownPosterCoverage('film_person_not_open'),'film_person_not_open'],['absent',null,null],['failed read',{error:'x'},null],['a number is missing',{...read,unproved:null},null]]){
 const result=evaluateCatalogPosters(facts);
 assert.equal(result.state,'degraded',label);assert.deepEqual(result.issues.map(item=>item.key),['catalog_posters_unreadable'],label);assert.notEqual(result.issues[0].critical,true,label);
 assert.deepEqual([result.facts.detail,result.facts.films,result.facts.withPoster,result.facts.awaitingCore,result.facts.noPosterAtSource,result.facts.unproved],[detail,null,null,null,null,null],label+': unknown is not zero');
}

function setup(answer){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+fs.readFileSync('src/monitor.js','utf8'),ctx);
 const sent=[];
 ctx.fetch=async(url,init)=>{sent.push(String(init?.body||''));return new Response('',{status:200});};
 ctx.RatingsOrchestration={async readModel(){return {mode:'cloudflare',health:'healthy',failure:null};}};
 const world={answer};
 if(answer!==undefined)ctx.CanonicalPosterRead={canonicalPosterCoverage:async()=>{if(world.answer instanceof Error)throw world.answer;return {coverage:world.answer,gaps:null};}};
 bucket.set('sync.json',{runId:'run-a',stage:'complete',updatedAt:at(T0-3*H),failures:[]});
 bucket.set('epg/published-generation.json',{programmeRunId:'run-a',phase:'published'});
 bucket.set('enrichment/prediction-queue.json',{pending:[],refreshedAt:at(T0-3*H),lastBatch:null});
 const env=baseEnv(bucket,{MONITOR:'on',MONITOR_WEBHOOK_URL:'https://hooks.example/alert'}),reads=[];
 const get=env.BUCKET.get.bind(env.BUCKET);env.BUCKET.get=async(key,...rest)=>{reads.push(key);return get(key,...rest);};
 const store=attachMonitor({ctx,env,bucket});
 return {store,bucket,env,world,sent,reads,M:g(ctx,'Monitor')};
}
const state=bucket=>bucket.value(KEY),posters=doc=>doc.streams.find(item=>item.stream==='catalog_posters');

// 1. The numbers reach the Monitor document and the read-only status; no legacy poster object is read, only the Monitor's own document is written.
{
 const {bucket,env,M,reads}=setup(read);
 bucket.set(CP,{schemaVersion:1,status:'failed'});
 await M.run(env,{now:T0});
 assert.deepEqual(plain(posters(state(bucket))),{stream:'catalog_posters',state:'healthy',facts:{state:'read',films:100,withPoster:90,awaitingCore:7,noPosterAtSource:2,unproved:1},issues:[]},'a failed weekly writer is not a poster coverage fault');
 const writes=bucket.writes().length,status=plain(await M.status(env,T0));
 assert.equal(posters(status).state,'healthy');assert.equal(bucket.writes().length,writes,'the status read writes nothing');
 assert.equal(reads.some(key=>/catalog-poster/.test(key)),false);
 assert.ok(bucket.writes().map(item=>item.key).every(key=>key===KEY));
}
// 2. Unreadable: one degraded issue, the other streams keep their own state, and a later read recovers it.
{
 const {bucket,env,M,world}=setup(unknownPosterCoverage('storage_unavailable'));
 await M.run(env,{now:T0});
 let doc=state(bucket);
 assert.deepEqual([posters(doc).state,posters(doc).issues.map(item=>item.key)],['degraded',['catalog_posters_unreadable']]);
 assert.equal(doc.streams.find(item=>item.stream==='epg').state,'healthy');
 world.answer=new Error('d1');await M.run(env,{now:T0+H});assert.equal(posters(state(bucket)).state,'degraded','a thrown read is isolated');
 world.answer=read;await M.run(env,{now:T0+2*H});assert.equal(posters(state(bucket)).state,'healthy');
}
{
 const {bucket,env,M}=setup(undefined);await M.run(env,{now:T0});
 assert.equal(posters(state(bucket)),undefined,'without the reader in the bundle there is no poster stream, as for the other optional modules; never a healthy one');
}
// 3. The import mark keeps the two poster markers of the document it replaced, for a rolled-back Worker (ADR 0272 decision 6); an open or queued alert of the retired checkpoint states leaves without a message.
{
 const {bucket,env,M}=setup(read);await M.run(env,{now:T0});
 const mark=bucket.snapshot()[KEY];assert.deepEqual([mark.catalogPostersBaselineAt,mark.catalogPostersSeenAt],[null,null]);
}
{
 const {bucket,env,M,sent}=setup(read);await M.run(env,{now:T0});
 const key='catalog_posters_failed',doc=structuredClone(state(bucket));
 bucket.set(KEY,{...doc,catalogPostersBaselineAt:at(T0-9*H),catalogPostersSeenAt:at(T0-8*H),
  alerts:{...doc.alerts,issues:{...doc.alerts.issues,[key]:{key,stream:'catalog_posters',severity:'degraded',critical:true,firstSeenAt:at(T0-5*H),lastSeenAt:at(T0-H),lastSentAt:at(T0-4*H),sendCount:1,sendDay:'2026-12-22',sendsToday:1,seen:3}}},
  outbox:[{key,kind:'reminder',severity:'degraded',stream:'catalog_posters',message:'old',id:key+'|reminder|x',queuedAt:at(T0-H)}]});
 sent.length=0;await M.run(env,{now:T0+H});
 const next=state(bucket);
 const mark=bucket.snapshot()[KEY];assert.deepEqual([mark.catalogPostersBaselineAt,mark.catalogPostersSeenAt],[at(T0-9*H),at(T0-8*H)]);
 assert.equal(next.alerts.issues[key],undefined);assert.equal(next.outbox.some(item=>item.key===key),false);
 assert.equal(sent.some(body=>body.includes(key)||/Постеры/.test(body)),false,'neither the old alert nor a recovery is sent');
}
assert.deepEqual(LEGACY_CATALOG_POSTER_KEYS,['unknown','lost','failed','stalled','overdue'].map(name=>'catalog_posters_'+name));
console.log('catalog-poster-monitor: canonical coverage as facts, unreadable is one degraded issue and never zero, isolation, no legacy poster object read, footer markers carried, retired issues close silently');
