// AIR-951: the Monitor as the Worker runs it (collect -> evaluate -> plan -> outbox -> delivery) under the Letterboxd Sync authority: the retired daily Ratings incident and its queued messages are dropped
// without delivery, the authoritative source incident is carried through every non-affirmative snapshot and recovers once, only on newer validated success of its own source.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {attachMonitor} from './monitor-d1.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,plain,g} from './ratings-harness.mjs';

const H=3600000,at=ms=>new Date(ms).toISOString(),T0=Date.parse('2026-12-15T22:00:00Z'),KEY='monitor/state.json';
function setup(){
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto});
 vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+scoped('src/domain/monitor-message.js','MonitorMessage')+'\n'+fs.readFileSync('src/monitor.js','utf8'),ctx);
 const calls=[];
 ctx.fetch=async(url,options={})=>{calls.push({url:String(url),method:options.method||'GET',body:options.body?JSON.parse(options.body):null});return new Response('',{status:200});};
 ctx.RatingsOrchestration={async readModel(){return ctx.legacy;}};ctx.legacy={mode:'external',health:'healthy',failure:null};
 ctx.LetterboxdSync={async readModel(){if(ctx.lbThrows)throw new Error('boom');return ctx.lb;}};
 const env={...baseEnv(bucket,{MONITOR:'on',MONITOR_WEBHOOK_URL:'https://hooks.example/alert'}),DB:{}};
 // healthy EPG/Discovery/predictions records
 const publishedAt=at(T0-3*H),runId='run-a';
 bucket.set('sync.json',{runId,stage:'complete',updatedAt:publishedAt,failures:[]});
 bucket.set('epg/published-generation.json',{programmeRunId:runId,phase:'published'});
 bucket.set('epg/resolver-continuation.json',{stage:'complete',reason:null,at:publishedAt,hopId:'hop-a',remainingChunks:0,nextCatchUpAt:null,retryAt:null,programmeRunId:runId});
 bucket.set('epg/discovery-status.json',{stage:'complete',programmeRunId:runId,hopId:'hop-a',finishedAt:publishedAt,remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0,error:null});
 bucket.set('enrichment/prediction-queue.json',{pending:[],refreshedAt:publishedAt,lastBatch:null});
 const store=attachMonitor({ctx,env,bucket});
 return {store,bucket,ctx,env,calls,M:g(ctx,'Monitor')};
}
const model=(over={})=>({mode:'cloudflare',health:'degraded',slot:{key:'2026-12-15T2230'},eventsPending:0,sources:{ratings:{lastSuccessAt:'2026-12-14T21:31:07.890Z',lastOutcome:'blocked'},watchlist:{lastSuccessAt:'2026-12-14T21:31:53.940Z',lastOutcome:'rate_limited',stale:false}},...over});
const bodies=calls=>calls.filter(item=>item.method==='POST').map(item=>item.body);

// 1. A persisted SENT legacy incident AND a queued obsolete legacy recovery, with an authoritative blocked slot: nothing legacy is delivered, the unrelated queued message is kept, the authoritative incident alerts once.
{
 const {bucket,ctx,env,calls,M}=setup();ctx.lb=model();
 await M.run(env,{now:T0});
 const doc=bucket.value(KEY),sent={severity:'degraded',critical:false,firstSeenAt:at(T0-4*H),seen:3,lastSentAt:at(T0-4*H),sendCount:1,sendDay:'2026-12-15',sendsToday:1,stream:'ratings'};
 bucket.set(KEY,{...doc,alerts:{issues:{...doc.alerts.issues,ratings_stalled:sent}},outbox:[
  {id:'ratings_stalled|recovery|2026-12-15T22:00:23.000Z',key:'ratings_stalled',kind:'recovery',severity:'healthy',stream:'ratings',message:'Recovered',firstSeenAt:at(T0-4*H),queuedAt:at(T0)},
  {id:'ratings_quarantined|alert|x',key:'ratings_quarantined',kind:'alert',severity:'degraded',critical:true,stream:'ratings',message:'q',firstSeenAt:at(T0-4*H),queuedAt:at(T0)},
  {id:'discovery_stalled|recovery|y',key:'discovery_stalled',kind:'recovery',severity:'healthy',stream:'discovery',message:'Recovered',firstSeenAt:at(T0-5*H),queuedAt:at(T0)}]});
 await M.run(env,{now:T0+H});
 const sentBodies=bodies(calls);
 assert.ok(!sentBodies.some(body=>String(body.key).startsWith('ratings_')),'no legacy alert or recovery is delivered: '+JSON.stringify(sentBodies.map(b=>b.key+'/'+b.kind)));
 assert.ok(sentBodies.some(body=>body.key==='discovery_stalled'&&body.kind==='recovery'),'the unrelated queued message is retained and delivered');
 const state=bucket.value(KEY);
 assert.equal(state.alerts.issues.ratings_stalled,undefined);
 assert.ok(state.alerts.issues.letterboxd_ratings_failed,'the authoritative incident stays open');
 assert.ok(sentBodies.some(body=>body.key==='letterboxd_ratings_failed'&&body.kind==='alert'),'the authoritative failure alerts after confirmation');
 assert.equal(state.streams.some(stream=>stream.stream==='ratings'),false,'the retired daily evaluator is not a current health stream');
 assert.deepEqual([state.legacy.ratings.authoritative,state.legacy.ratings.supersededBy],[false,'letterboxd_sync']);
}

// 2. blocked -> unreadable / switching / both-failed / rate_limited / stale success -> genuine success: no recovery before the success, exactly one after, and no duplicate.
{
 const {bucket,ctx,env,calls,M}=setup();ctx.lb=model();
 let now=T0;await M.run(env,{now});await M.run(env,{now:now+=H});
 assert.equal(bodies(calls).filter(b=>b.key==='letterboxd_ratings_failed'&&b.kind==='alert').length,1);
 const steps=[
  ['unreadable',()=>{ctx.lbThrows=true;}],
  ['switching',()=>{ctx.lbThrows=false;ctx.lb=model({mode:'switching',health:'switching'});}],
  ['both failed',()=>{ctx.lb=model({health:'failed',sources:{ratings:{lastSuccessAt:'2026-12-14T21:31:07.890Z',lastOutcome:'blocked'},watchlist:{lastSuccessAt:null,lastOutcome:'error'}}});}],
  ['rate limited',()=>{ctx.lb=model({sources:{ratings:{lastSuccessAt:'2026-12-14T21:31:07.890Z',lastOutcome:'rate_limited'},watchlist:{lastSuccessAt:null,lastOutcome:'rate_limited'}}});}],
  ['unknown',()=>{ctx.lb=model({sources:{ratings:{lastSuccessAt:null,lastOutcome:'unknown'},watchlist:{lastSuccessAt:null,lastOutcome:null}}});}],
  ['stale success',()=>{ctx.lb=model({health:'healthy',sources:{ratings:{lastSuccessAt:at(T0-30*H),lastOutcome:'finished'},watchlist:{lastSuccessAt:at(T0-30*H),lastOutcome:'committed'}}});}],
  ['other source success',()=>{ctx.lb=model({health:'healthy',sources:{ratings:{lastSuccessAt:at(T0-30*H),lastOutcome:'blocked'},watchlist:{lastSuccessAt:at(now+60000),lastOutcome:'committed'}}});}],
 ];
 for(const [name,arrange] of steps){
  arrange();await M.run(env,{now:now+=H});
  assert.ok(!bodies(calls).some(b=>b.key==='letterboxd_ratings_failed'&&b.kind==='recovery'),'no recovery on '+name);
  assert.ok(bucket.value(KEY).alerts.issues.letterboxd_ratings_failed,'the Ratings incident is carried through '+name);
 }
 ctx.lb=model({health:'healthy',sources:{ratings:{lastSuccessAt:at(now+60000),lastOutcome:'noop'},watchlist:{lastSuccessAt:at(now+60000),lastOutcome:'no_change',stale:false,evidence:'snapshot'}}});
 await M.run(env,{now:now+=H});await M.run(env,{now:now+=H});
 assert.equal(bodies(calls).filter(b=>b.key==='letterboxd_ratings_failed'&&b.kind==='recovery').length,1,'one recovery on validated newer success, no duplicate');
 assert.equal(bucket.value(KEY).alerts.issues.letterboxd_ratings_failed,undefined);
}

// 3. While the authority cannot be established, an open legacy incident is held (not inferred healthy); a confirmed external mode lets the legacy contract judge as before.
{
 const {bucket,ctx,env,calls,M}=setup();ctx.legacy={mode:'cloudflare',health:'stalled'};ctx.lb={error:true};
 await M.run(env,{now:T0});await M.run(env,{now:T0+H});
 assert.ok(bodies(calls).some(b=>b.key==='ratings_stalled'&&b.kind==='alert'));
 ctx.legacy={mode:'cloudflare',health:'healthy'};await M.run(env,{now:T0+2*H});
 assert.ok(!bodies(calls).some(b=>b.key==='ratings_stalled'&&b.kind==='recovery'),'a healthy legacy read does not recover while the authority is unreadable');
 ctx.lb={mode:'external'};await M.run(env,{now:T0+3*H});
 assert.ok(bodies(calls).some(b=>b.key==='ratings_stalled'&&b.kind==='recovery'),'external (no Letterboxd stream) keeps the proven legacy recovery');
}
// 3b. After a CONFIRMED cloudflare tick the retired daily evaluator is not reactivated while its replacement cannot be read: absent reader, throw, error, switching.
{
 for(const [name,arrange] of [['missing reader',t=>{t.ctx.LetterboxdSync=undefined;}],['throw',t=>{t.ctx.lbThrows=true;}],['switching',t=>{t.ctx.lb=model({mode:'switching',health:'switching'});}]]){
  const t=setup();t.ctx.lb=model({health:'healthy',sources:{ratings:{lastSuccessAt:at(T0-H),lastOutcome:'finished'},watchlist:{lastSuccessAt:at(T0-H),lastOutcome:'committed',stale:false,evidence:'snapshot'}}});
  await t.M.run(t.env,{now:T0});assert.equal(t.bucket.value(KEY).legacy.ratings.supersededBy,'letterboxd_sync');
  t.ctx.legacy={mode:'external',health:'stalled'};arrange(t);
  await t.M.run(t.env,{now:T0+H});await t.M.run(t.env,{now:T0+2*H});
  const state=t.bucket.value(KEY);
  assert.ok(!state.streams.some(stream=>stream.stream==='ratings'),name+': the legacy evaluator is not the active stream');
  assert.equal(state.legacy.ratings.retained,'authority_unconfirmed',name);
  assert.ok(!bodies(t.calls).some(b=>String(b.key).startsWith('ratings_')),name+': no new legacy alert');
 }
}

// 4. The collect boundary: confirmed external retires the Letterboxd incidents (state and queue) without a recovery; a missing fact reader or database carries them; a stale Watchlist incident clears only on a proven fresh success.
{
 const open=async(extra={})=>{const t=setup();t.ctx.lb=model();await t.M.run(t.env,{now:T0});await t.M.run(t.env,{now:T0+H});
  const doc=t.bucket.value(KEY);assert.ok(doc.alerts.issues.letterboxd_ratings_failed);return {...t,doc};};
 // blocked cloudflare -> switching -> external: no recovery, the incident and its queued message are retired.
 {
  const t=await open();t.ctx.lb=model({mode:'switching',health:'switching'});await t.M.run(t.env,{now:T0+2*H});
  assert.ok(t.bucket.value(KEY).alerts.issues.letterboxd_ratings_failed,'carried through switching');
  const doc=t.bucket.value(KEY);t.bucket.set(KEY,{...doc,outbox:[{id:'letterboxd_slots_failed|recovery|q',key:'letterboxd_slots_failed',kind:'recovery',severity:'healthy',stream:'letterboxd',message:'Recovered',firstSeenAt:at(T0),queuedAt:at(T0)},{id:'discovery_stalled|recovery|u',key:'discovery_stalled',kind:'recovery',severity:'healthy',stream:'discovery',message:'Recovered',firstSeenAt:at(T0),queuedAt:at(T0)},{id:'letterboxd_ratings_failed|reminder|z',key:'letterboxd_ratings_failed',kind:'reminder',severity:'degraded',stream:'letterboxd',message:'x',firstSeenAt:at(T0),queuedAt:at(T0)}]});
  t.ctx.lb={mode:'external'};await t.M.run(t.env,{now:T0+3*H});
  assert.ok(!bodies(t.calls).some(b=>b.key==='letterboxd_ratings_failed'&&b.kind==='recovery'),'no recovery on a confirmed authority change');
  assert.ok(!bodies(t.calls).slice(1).some(b=>b.key==='letterboxd_ratings_failed'&&b.kind==='reminder'),'the queued message is not delivered');
  assert.ok(!bodies(t.calls).slice(1).some(b=>b.key==='letterboxd_slots_failed'),'a queued recovery of a non-carried Letterboxd key without an open entry is retired too');
  assert.ok(bodies(t.calls).some(b=>b.key==='discovery_stalled'&&b.kind==='recovery'),'the unrelated queued message is kept');
  assert.equal(t.bucket.value(KEY).alerts.issues.letterboxd_ratings_failed,undefined);assert.deepEqual(t.bucket.value(KEY).outbox,[]);
 }
 // missing reader/database (facts absent): carried, no recovery.
 {
  const t=await open();t.ctx.LetterboxdSync=undefined;await t.M.run(t.env,{now:T0+2*H});await t.M.run(t.env,{now:T0+3*H});
  assert.ok(t.bucket.value(KEY).alerts.issues.letterboxd_ratings_failed,'carried without a fact reader');
  assert.ok(!bodies(t.calls).some(b=>b.kind==='recovery'),'no recovery from missing facts');
 }
 // stale Watchlist: unreadable evidence (stale:false with evidence) does not clear it; a proven fresh success does, once.
 {
  const t=setup();const stale={health:'degraded',sources:{ratings:{lastSuccessAt:at(T0-H),lastOutcome:'finished'},watchlist:{lastSuccessAt:at(T0-30*H),lastOutcome:'rate_limited',stale:true,warning:'watchlist_stale'}}};
  t.ctx.lb=model(stale);await t.M.run(t.env,{now:T0});await t.M.run(t.env,{now:T0+H});
  assert.ok(bodies(t.calls).some(b=>b.key==='letterboxd_watchlist_stale'&&b.kind==='alert'));
  t.ctx.lb=model({health:'degraded',sources:{ratings:{lastSuccessAt:at(T0-H),lastOutcome:'finished'},watchlist:{lastSuccessAt:null,lastOutcome:null,stale:false,evidence:'unreadable'}}});
  await t.M.run(t.env,{now:T0+2*H});
  assert.ok(t.bucket.value(KEY).alerts.issues.letterboxd_watchlist_stale,'unreadable evidence keeps the stale incident');assert.ok(!bodies(t.calls).some(b=>b.key==='letterboxd_watchlist_stale'&&b.kind==='recovery'));
  t.ctx.lb=model({health:'healthy',sources:{ratings:{lastSuccessAt:at(T0-H),lastOutcome:'finished'},watchlist:{lastSuccessAt:at(T0+2*H+60000),lastOutcome:'committed',stale:false,evidence:'snapshot'}}});
  await t.M.run(t.env,{now:T0+3*H});await t.M.run(t.env,{now:T0+4*H});
  assert.equal(bodies(t.calls).filter(b=>b.key==='letterboxd_watchlist_stale'&&b.kind==='recovery').length,1);
 }
}

// 5. The Telegram transport and renderer: no legacy recovery text, one authoritative recovery.
{
 const t=setup();const texts=[];const base=t.ctx.fetch;
 t.ctx.fetch=async(url,options={})=>{if(String(url).startsWith('https://api.telegram.org/')){texts.push(JSON.parse(options.body).text);return new Response(JSON.stringify({ok:true}),{status:200});}return base(url,options);};
 const env={...t.env,MONITOR_TRANSPORT:'telegram',MONITOR_TELEGRAM_BOT_TOKEN:'123456789:'+'A'.repeat(35),MONITOR_TELEGRAM_CHAT_ID:'-100123'};
 t.ctx.lb=model();await t.M.run(env,{now:T0});
 const doc=t.bucket.value(KEY);t.bucket.set(KEY,{...doc,alerts:{issues:{...doc.alerts.issues,ratings_stalled:{severity:'degraded',critical:false,firstSeenAt:at(T0-4*H),seen:3,lastSentAt:at(T0-4*H),sendCount:1,sendDay:'2026-12-15',sendsToday:1,stream:'ratings'}}}});
 await t.M.run(env,{now:T0+H});
 assert.ok(texts.length>=1&&!texts.some(text=>/Проблема снята/.test(text)&&/ratings_stalled/.test(text)),'no legacy recovery is rendered: '+texts.join(' | ').slice(0,200));
 t.ctx.lb=model({health:'healthy',sources:{ratings:{lastSuccessAt:at(T0+2*H+60000),lastOutcome:'finished'},watchlist:{lastSuccessAt:at(T0+2*H+60000),lastOutcome:'committed',stale:false,evidence:'snapshot'}}});
 await t.M.run(env,{now:T0+2*H});
 assert.equal(texts.filter(text=>/Проблема снята/.test(text)&&/letterboxd_ratings_failed/.test(text)).length,1,'one authoritative recovery in Telegram');
}
console.log('Monitor under Letterboxd authority (AIR-951): retired legacy Ratings incident and queue, carried source incident, one recovery on newer validated success');
