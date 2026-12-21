// After Stage B is open, Diary history, cursor and removal-queue writes go through the I4 rows.
// The fenced letterboxd/diary documents are not written. Scratch D1 only. Deploy does not flip.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {world,sql,one,rows} from './personal-control-support.mjs';
import * as PersonalStageB from '../src/personal-stage-b-route.js';
import {putOwned,readOwned,casOwned} from '../src/ratings-d1.js';
import {createFilmHistorySources,HISTORY_SOURCE_KEYS} from '../src/film-history-sources.js';
import {HISTORY_SOURCE_LIMITS} from '../src/film-history-aggregate.js';
import {createStatementBudget} from '../src/film-aggregate-resolver.js';

const HISTORY_KEY='letterboxd/diary/history.json';
const STATE_KEY='letterboxd/diary/state.json';
const QUEUE_KEY='enrichment/removal-rating-lookups.json';
const T='2026-12-21T08:00:00.000Z';

function documentBody(file,key){
 const parts=rows(file,"SELECT body FROM ratings_document WHERE key='"+key+"' ORDER BY part");
 return parts.length?parts.map(row=>row.body).join(''):null;
}
function openB(file,{state='open',generation=1,flip=1}={}){
 sql(file,`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','${state}',${generation},${flip===null?'NULL':flip},'${T}')`);
}
function claim(file,film,lid,{trusted=1,conflicting=0}={}){
 sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${film}','letterboxd','${lid}',${trusted},${conflicting},NULL)`);
}
function viewing(over={}){
 return {key:'viewing:111',keyBasis:'viewing_id',viewingId:'111',identity:{type:'letterboxd_lid',value:'lidA'},aliases:[],watchedDate:'2026-11-02',viewings:1,viewingsCertain:true,ratingAtEntry:4,ratingsAtEntry:[4],rewatch:false,firstObservedAt:T,observedAt:T,page:1,changes:[],...over};
}
function historyDoc(entries){return {schemaVersion:1,entries};}
function cursorDoc(over={}){
 return {schemaVersion:2,coverage:{newestWatchedDate:'2026-11-02',oldestWatchedDate:'2026-11-02',reachedEnd:false,window:'recent'},resumePage:null,lastAttemptAt:T,lastSuccessAt:T,lastFailureAt:null,lastOutcome:'recent_window',stopReason:'recent_window_only',counts:{pages:1,rows:1},writer:{runId:'run-b',step:'diary'},...over};
}
function queueDoc(over={}){
 return {schemaVersion:2,films:{lidA:{url:'https://letterboxd.com/film/a/',state:'pending',attempts:0,enqueuedAt:T,nextAttemptAt:T,lastAttemptAt:null,lastResult:null,claim:null,refs:[]}},droppedRefs:0,...over};
}
const budget=()=>createStatementBudget(80);

{
 const built=fs.readFileSync('build.mjs','utf8');
 assert.match(built,/personal-diary\.js/);
 assert.match(built,/personal-stage-b-route\.js/);
 assert.equal(/personal-diary-cutover/.test(built),false);
 assert.equal(/personal-diary-import|personal-diary-freeze/.test(built),false);
 assert.equal(/personal-diary-cutover|flipStageB/.test(fs.readFileSync('src/worker.js','utf8')),false);
}

// Before the flip the route stays out of the way and the document writer still owns the Diary keys.
{
 const w=world({stageC:false});
 globalThis.PersonalStageB=PersonalStageB;
 const marker=await PersonalStageB.stageBMarker(w.env);
 assert.equal(marker.authority,'legacy');
 const saved=await putOwned(w.env,HISTORY_KEY,null,historyDoc({'viewing:111':viewing()}));
 assert.ok(saved.saved);
 assert.ok(documentBody(w.file,HISTORY_KEY));
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_viewing').n,0);
 const read=await readOwned(w.env,HISTORY_KEY);
 assert.equal(read.value.entries['viewing:111'].viewingId,'111');
}

// B open at its flip generation: rows are the authority, the frozen document is not written or read.
{
 const w=world();
 openB(w.file);
 claim(w.file,'film:a','lidA');
 globalThis.PersonalStageB=PersonalStageB;
 sql(w.file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('${HISTORY_KEY}',0,'{"schemaVersion":1,"entries":{"viewing:frozen":{"key":"viewing:frozen"}}}','frozen-etag','${T}')`);
 const first=historyDoc({'viewing:111':viewing()});
 const saved=await putOwned(w.env,HISTORY_KEY, (await readOwned(w.env,HISTORY_KEY)).etag, first);
 assert.ok(saved.saved,JSON.stringify(saved));
 assert.equal(documentBody(w.file,HISTORY_KEY),'{"schemaVersion":1,"entries":{"viewing:frozen":{"key":"viewing:frozen"}}}');
 const stored=one(w.file,"SELECT film_id,viewing_key,viewing_id,rating_at_entry FROM personal_viewing WHERE viewing_key='viewing:111'");
 assert.equal(stored.film_id,'film:a');
 assert.equal(stored.viewing_id,'111');
 const read=await readOwned(w.env,HISTORY_KEY);
 assert.equal(read.value.entries['viewing:111'].ratingAtEntry,4);
 assert.equal(read.value.entries['viewing:frozen'],undefined);
 assert.equal(read.etag,saved.saved.etag);

 const cursor=await putOwned(w.env,STATE_KEY,(await readOwned(w.env,STATE_KEY)).etag,cursorDoc());
 assert.ok(cursor.saved,JSON.stringify(cursor));
 assert.equal(one(w.file,'SELECT newest_watched_date FROM personal_diary_cursor WHERE id=1').newest_watched_date,'2026-11-02');
 assert.equal(documentBody(w.file,STATE_KEY),null);

 const queue=await putOwned(w.env,QUEUE_KEY,(await readOwned(w.env,QUEUE_KEY)).etag,queueDoc());
 assert.ok(queue.saved,JSON.stringify(queue));
 assert.equal(one(w.file,"SELECT state,film_id FROM personal_removal_lookup WHERE lid='lidA'").state,'pending');
 assert.equal(one(w.file,"SELECT film_id FROM personal_removal_lookup WHERE lid='lidA'").film_id,'film:a');
 const queueRead=await readOwned(w.env,QUEUE_KEY);
 assert.equal(queueRead.value.schemaVersion,2);
 assert.equal(queueRead.value.films.lidA.state,'pending');
 assert.equal(documentBody(w.file,QUEUE_KEY),null);
}

// Unattributed and conflicting viewings stay pending and are not stored.
{
 const w=world();
 openB(w.file);
 claim(w.file,'film:a','lidA');
 claim(w.file,'film:b','lidB',{trusted:0,conflicting:1});
 globalThis.PersonalStageB=PersonalStageB;
 const empty=await readOwned(w.env,HISTORY_KEY);
 const saved=await putOwned(w.env,HISTORY_KEY,empty.etag,historyDoc({
  'viewing:111':viewing(),
  'viewing:999':viewing({key:'viewing:999',viewingId:'999',identity:{type:'letterboxd_lid',value:'unknownLid'}}),
  'viewing:888':viewing({key:'viewing:888',viewingId:'888',identity:{type:'letterboxd_lid',value:'lidB'}})
 }));
 assert.ok(saved.saved,JSON.stringify(saved));
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_viewing').n,1);
 const read=await readOwned(w.env,HISTORY_KEY);
 assert.deepEqual(Object.keys(read.value.entries),['viewing:111']);
}

// A recorded flip that is not open fails closed and does not fall back to the fenced document.
{
 const w=world();
 openB(w.file,{state:'held',generation:2,flip:1});
 globalThis.PersonalStageB=PersonalStageB;
 sql(w.file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('${HISTORY_KEY}',0,'{"schemaVersion":1,"entries":{}}','held-etag','${T}')`);
 let failed=null;
 try{await readOwned(w.env,HISTORY_KEY);}catch(error){failed=error;}
 assert.equal(failed?.code,'ratings_domain_unavailable');
 failed=null;
 try{await putOwned(w.env,HISTORY_KEY,null,historyDoc({}));}catch(error){failed=error;}
 assert.equal(failed?.code,'ratings_domain_unavailable');
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_viewing').n,0);
 assert.equal(documentBody(w.file,HISTORY_KEY),'{"schemaVersion":1,"entries":{}}');
}

// History GET after the flip reconstructs I4 rows and does not serve the frozen document.
{
 const w=world();
 openB(w.file);
 claim(w.file,'film:a','lidA');
 globalThis.PersonalStageB=PersonalStageB;
 sql(w.file,`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:a','viewing:111','viewing_id','111','2026-11-02',1,1,4,'[4]','false',NULL,NULL,'lidA','[]','[]','${T}','${T}',1,1,'${T}')`);
 sql(w.file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('${HISTORY_KEY}',0,'{"schemaVersion":1,"entries":{"viewing:frozen":{"identity":{"type":"letterboxd_lid","value":"lidA"}}}}','frozen-etag','${T}')`);
 const sources=createFilmHistorySources({DB:w.env.DB,BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}});
 const read=await sources.diaryHistory({lids:['lidA']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
 assert.equal(read.status,'recorded');
 assert.ok(read.value.entries['viewing:111']);
 assert.equal(read.value.entries['viewing:frozen'],undefined);
}

// CAS of a cursor after the flip uses the reconstructed etag.
{
 const w=world();
 openB(w.file);
 globalThis.PersonalStageB=PersonalStageB;
 const first=await casOwned(w.env,STATE_KEY,{schemaVersion:1,coverage:{newestWatchedDate:null,oldestWatchedDate:null,reachedEnd:false},resumePage:null},async()=>cursorDoc());
 assert.equal(first.result.changed,true);
 const again=await readOwned(w.env,STATE_KEY);
 assert.equal(again.value.writer.runId,'run-b');
}

// Stages A and C markers are not moved by a Stage B route write. Deploy does not flip Stage B.
{
 const w=world();
 openB(w.file);
 claim(w.file,'film:a','lidA');
 globalThis.PersonalStageB=PersonalStageB;
 const before=rows(w.file,"SELECT stage,state,generation,flip_generation FROM personal_stage ORDER BY stage");
 await putOwned(w.env,HISTORY_KEY,(await readOwned(w.env,HISTORY_KEY)).etag,historyDoc({'viewing:111':viewing()}));
 assert.deepEqual(rows(w.file,"SELECT stage,state,generation,flip_generation FROM personal_stage ORDER BY stage"),before);
 const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});
 assert.equal(built.status,0,built.stderr);
 const bundle=fs.readFileSync('dist/server/index.js','utf8');
 assert.ok(bundle.includes('PersonalStageB'));
 assert.ok(!bundle.includes('flipStageB'));
 assert.ok(!bundle.includes('personal-diary-cutover'));
}

console.log('personal-stage-b-route: ok');
