// AIR-909 / ADR 0246 B G5. After a recorded Stage B flip the Diary history, cursor and removal-queue keys have no
// ratings_document read or write, also where the Stage B route is not wired; an untouched relational queue reads as an
// empty version 2 queue; and the ratings pipeline's document version guard is replaced by the I4 schema. Scratch D1
// and an in-memory harness only. Physical deletion of the documents is a separate owner GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {world,sql,one,rows} from './personal-control-support.mjs';
import * as PersonalStageB from '../src/personal-stage-b-route.js';
import {putOwned,readOwned,observeOwned,casOwned} from '../src/ratings-d1.js';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,SEPARATE,plain,g} from './ratings-harness.mjs';

const HISTORY_KEY='letterboxd/diary/history.json';
const STATE_KEY='letterboxd/diary/state.json';
const QUEUE_KEY='enrichment/removal-rating-lookups.json';
const RUN_KEY='letterboxd/ratings/run.json';
const T='2026-12-21T08:00:00.000Z';
const FROZEN='{"schemaVersion":1,"entries":{"viewing:frozen":{"key":"viewing:frozen"}}}';

function openB(file,{state='open',generation=1,flip=1}={}){
 sql(file,`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','${state}',${generation},${flip===null?'NULL':flip},'${T}')`);
}
const etagOf=text=>createHash('sha256').update(text).digest('hex');
function frozen(file,key,body=FROZEN){
 sql(file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('${key}',0,'${body}','${etagOf(body)}','${T}')`);
}
function documentBody(file,key){
 const parts=rows(file,"SELECT body FROM ratings_document WHERE key='"+key+"' ORDER BY part");
 return parts.length?parts.map(row=>row.body).join(''):null;
}
async function code(run){try{await run();return null;}catch(error){return error?.code??String(error);}}

// The retirement is a predicate in the existing paths, not a deletion: the route and the slice fence stay.
{
 const ratings=fs.readFileSync('src/ratings-d1.js','utf8');
 assert.match(ratings,/async function bDocumentsRetired\(env\)/);
 assert.equal(/DROP TABLE|DELETE FROM ratings_document WHERE key IN/.test(ratings),false,'no physical deletion here');
 assert.ok(ratings.includes("'letterboxd/diary/history.json':'B'"),'the B slice fence stays');
 assert.equal(fs.readFileSync('src/personal-stage-b-route.js','utf8').includes('COMPAT_BUMP'),false,'AIR-915 retired the Stage B route compat bump');
}

// Before any B flip and without the route the document writer still owns the B keys (pre-flip legacy branch kept).
{
 const w=world({stageC:false});
 delete globalThis.PersonalStageB;
 const saved=await putOwned(w.env,HISTORY_KEY,null,{schemaVersion:1,entries:{}});
 assert.ok(saved.saved,JSON.stringify(saved));
 assert.deepEqual((await readOwned(w.env,HISTORY_KEY)).value,{schemaVersion:1,entries:{}});
}

// A recorded B flip without the route wired: every B key refuses, the frozen documents are neither read nor written.
for(const marker of [{state:'open',generation:1,flip:1},{state:'held',generation:2,flip:1},{state:'closed',generation:3,flip:1}]){
 const w=world({stageC:false});
 openB(w.file,marker);
 delete globalThis.PersonalStageB;
 for(const key of [HISTORY_KEY,STATE_KEY,QUEUE_KEY])frozen(w.file,key);
 for(const key of [HISTORY_KEY,STATE_KEY,QUEUE_KEY]){
  assert.equal(await code(()=>readOwned(w.env,key)),'ratings_domain_unavailable',key+' read '+marker.state);
  assert.equal(await code(()=>observeOwned(w.env,key)),'ratings_domain_unavailable',key+' observe '+marker.state);
  const put=await putOwned(w.env,key,etagOf(FROZEN),{schemaVersion:1,entries:{}});
  assert.deepEqual(put,{owned:true,saved:null,refused:true},key+' put '+marker.state);
  assert.equal(await code(()=>casOwned(w.env,key,{schemaVersion:1,entries:{}},async()=>({schemaVersion:1,entries:{x:1}}))),'ratings_domain_unavailable',key+' cas '+marker.state);
  assert.equal(documentBody(w.file,key),FROZEN,key+' untouched');
 }
 // Stage C, not flipped here, is not refused by the B flip.
 const run=await putOwned(w.env,RUN_KEY,null,{schemaVersion:1});
 assert.ok(run.saved,'a Stage C key still writes');
}

// With the route wired and B open the frozen documents stay unread, as before (route regression guard).
{
 const w=world();
 openB(w.file);
 globalThis.PersonalStageB=PersonalStageB;
 frozen(w.file,HISTORY_KEY);
 const read=await readOwned(w.env,HISTORY_KEY);
 assert.deepEqual(read.value,{schemaVersion:1,entries:{}});
 assert.equal(documentBody(w.file,HISTORY_KEY),FROZEN);
}

// An untouched relational queue is an empty version 2 queue with no etag; an enqueue onto it keeps its event reference.
{
 const w=world();
 openB(w.file);
 globalThis.PersonalStageB=PersonalStageB;
 const control=one(w.file,'SELECT rev,dropped_refs FROM personal_removal_control WHERE id=1');
 assert.deepEqual([Number(control.rev),Number(control.dropped_refs)],[1,0],'the seed control row');
 const seed=await readOwned(w.env,QUEUE_KEY);
 assert.deepEqual(seed.value,{schemaVersion:2,films:{},droppedRefs:0});
 assert.equal(seed.etag,null);
 const ref={eventKey:'events/pub/removal-1.json',sourceRunId:'run-1',at:T,resolved:false};
 const result=await casOwned(w.env,QUEUE_KEY,{schemaVersion:1,films:{}},async queue=>{
  assert.equal(queue.schemaVersion,2,'the base is version 2, not the empty version 1 queue');
  queue.films.lidA={url:'https://letterboxd.com/film/a/',state:'pending',attempts:0,enqueuedAt:T,nextAttemptAt:T,lastAttemptAt:null,lastResult:null,claim:null,refs:[ref]};
  return queue;
 });
 assert.equal(result.result.changed,true);
 assert.equal(Number(one(w.file,"SELECT legacy FROM personal_removal_lookup WHERE lid='lidA'").legacy),0);
 assert.equal(one(w.file,"SELECT event_key FROM personal_removal_ref WHERE lid='lidA'").event_key,ref.eventKey);
 const after=await readOwned(w.env,QUEUE_KEY);
 assert.ok(after.etag);
 assert.deepEqual(after.value.films.lidA.refs.map(item=>item.eventKey),[ref.eventKey]);
 assert.equal(documentBody(w.file,QUEUE_KEY),null);
 // An unchanged apply on the seed writes nothing.
 const w2=world();
 openB(w2.file);
 const unchanged=await casOwned(w2.env,QUEUE_KEY,{schemaVersion:1,films:{}},async()=>null);
 assert.equal(unchanged.result.changed,false);
 assert.equal(Number(one(w2.file,'SELECT rev FROM personal_removal_control WHERE id=1').rev),1);
}

// The ratings pipeline: without Stage B rows an absent queue and cursor stay unsupported (ADR 0161); with Stage B open the
// I4 schema replaces the document version guard; a recorded flip that is not open is not treated as rows.
{
 const T0=Date.parse('2026-12-21T08:00:00.000Z');
 const load=marker=>{
  const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
  const extra=marker===undefined?{}:{PersonalStageB:{stageBMarker:async()=>marker}};
  const ctx=loadContext({net,clock,FakeDate,crypto,extra});
  return {R:g(ctx,'LetterboxdRatings'),env:baseEnv(bucket,{...SEPARATE}),bucket,net};
 };
 const legacy=load(undefined);
 assert.deepEqual(plain((await legacy.R.storageState(legacy.env))),{supported:false,authority:'open',queueV2:false,cursorV2:false,queue:null,cursor:null});
 const notOpen=load({authority:'legacy'});
 assert.equal(plain(await notOpen.R.storageState(notOpen.env)).supported,false);
 const open=load({authority:'d1',generation:1});
 const state=plain(await open.R.storageState(open.env));
 assert.deepEqual([state.supported,state.queueV2,state.cursorV2],[true,true,true]);
 const status=plain(await open.R.status(open.env));
 assert.notEqual(status.pipeline,'blocked');
 assert.equal(open.bucket.writes().length,0,'storage state and status write nothing');
 assert.equal(open.net.fetches.length,0);
}

console.log('personal-stage-b-retirement: B documents retired after a recorded flip; seed queue is version 2; pipeline guard replaced by I4 rows');
