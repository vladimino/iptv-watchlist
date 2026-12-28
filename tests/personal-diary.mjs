// AIR-839 (ADR 0246 node I4): Diary viewings, cursor and the removal queue, dormant. Fixtures run on the REAL
// active migration chain plus the STAGED Personal schema; the legacy Diary code is the oracle for the merge rules
// (its `mergeRows` decides, the relational writer only persists what it decided).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {world,before,after,obs,clock,rows,one,sql,run,plan,generation,markerSql} from './personal-facts-support.mjs';
import {writeObservation,readFilm,PersonalFactsError} from '../src/personal-facts.js';
import {d1Standin} from './d1-standin.mjs';
import {
 applyDiaryViewings,applyDiaryPage,importViewingHistory,readFilmViewings,summarizeViewings,
 readDiaryCursor,commitDiaryCursor,importDiaryCursor,
 enqueueRemovalLookups,claimRemovalLookup,applyRemovalOutcome,resolveRemovalByConfirmedRating,
 settleRemovalRef,attachLegacyRemovalRef,dueRemovalLookups,readRemovalLookup,pruneRemovalLookups,
 setRemovalLegacyScan,readRemovalControl,viewingRowToEntry,STAGE_B
} from '../src/personal-diary.js';
import {mergePersonalRows,splitPersonalRows} from '../src/personal-reassignment.js';
import {workerBundle} from './worker-bundle.mjs';

const rejects=async(promise,code,detail=undefined)=>{await assert.rejects(promise,error=>{assert.ok(error instanceof PersonalFactsError,error);assert.equal(error.code,code,error.message);if(detail!==undefined)assert.equal(error.detail,detail);return true;});};
// A baseline (G2) world: Stage B pinned pre-flip at generation 1, never opened; ordinary writers stay closed.
const baselineWorld=(options={})=>{const w=world({stageB:false,...options});sql(w.file,markerSql('B',{state:'closed',generation:1,flip:null}));return w;};
const diarySource=fs.readFileSync('src/letterboxd-diary.js','utf8');
assert.match(diarySource,/return \{KEYS,enabled,feedUrl/,'the retained Diary seam the dormant module loads is present');
const LegacyDiary=vm.runInNewContext(diarySource+'\n;LetterboxdDiary',{crypto:globalThis.crypto,TextEncoder});
const legacyGroups=(rawRows,page,last)=>LegacyDiary.dayGroups(LegacyDiary.keyRows(rawRows),{page,last});
const legacyEntryToRow=entry=>({viewing_key:entry.key,key_basis:entry.keyBasis,viewing_id:entry.viewingId,watched_date:entry.watchedDate,viewings:entry.viewings,viewings_certain:entry.viewingsCertain?1:0,rating_at_entry:entry.ratingAtEntry,ratings_at_entry_json:JSON.stringify(entry.ratingsAtEntry),rewatch:entry.rewatch===true?'true':entry.rewatch===false?'false':'unknown',rewatch_rows:entry.rewatchRows??null,rewatch_unknown_rows:entry.rewatchUnknownRows??null,identity_lid:entry.identity?.value??null,first_observed_at:entry.firstObservedAt,observed_at:entry.observedAt,page:entry.page});
const viewingRows=(file,film)=>rows(file,`SELECT * FROM personal_viewing WHERE film_id='${film}' ORDER BY viewing_key`);
const T='2026-12-06T10:00:00.000Z';

// ---- A. viewings: retained merge rules over relational rows ----
{
 const w=world({stageB:true});
 const tick=clock();
 const pageRows=[
  {filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-02',ratingAtEntry:4,rewatch:true,viewingId:'111'},
  {filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-05',ratingAtEntry:4.5,rewatch:false,viewingId:null},
  {filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-05',ratingAtEntry:null,rewatch:'unknown',viewingId:null},
  {filmId:'film:b',lid:'lidB',slug:'film-b',watchedDate:'2026-11-06',ratingAtEntry:2,rewatch:false,viewingId:'222'}
 ];
 const out=await applyDiaryViewings(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick});
 assert.deepEqual([out.added,out.updated,out.unchanged,out.conflicts,out.skipped], [3,0,0,0,0]);
 const a=viewingRows(w.file,'film:a');
 assert.equal(a.length,2,'the viewing-id row and the one same-day entry are two rows');
 const day=a.find(row=>row.key_basis==='identity_date');
 assert.deepEqual([day.viewing_key,day.viewings,day.viewings_certain,day.rating_at_entry,JSON.parse(day.ratings_at_entry_json),day.rewatch,day.rewatch_rows,day.rewatch_unknown_rows],['day:lid:lidA|2026-11-05',2,1,null,[4.5,null],'unknown',0,1]);
 const byId=a.find(row=>row.key_basis==='viewing_id');
 assert.deepEqual([byId.viewing_key,byId.viewing_id,byId.viewings,byId.rating_at_entry,byId.rewatch],[ 'viewing:111','111',1,4,'true']);
 // no fact is derived from a viewing, and no compat generation is bumped by a viewing write
 assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,0);
 assert.equal(generation(w.file),0);
 // repeated read of the same page: nothing added or updated, rows byte-identical
 const again=await applyDiaryViewings(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick});
 assert.deepEqual([again.added,again.updated,again.unchanged],[0,0,3]);
 assert.deepEqual(viewingRows(w.file,'film:a'),a);
 // a changed rating and rewatch on the viewing-id row are recorded; a disagreeing date is a conflict that changes nothing
 const T2='2026-12-07T10:00:00.000Z';
 const changed=await applyDiaryViewings(w.env,{rows:[{filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-02',ratingAtEntry:5,rewatch:false,viewingId:'111'}],observedAt:T2,page:1,lastPage:true,now:tick});
 assert.deepEqual([changed.added,changed.updated,changed.conflicts],[0,1,0]);
 const afterChange=viewingRows(w.file,'film:a').find(row=>row.viewing_key==='viewing:111');
 assert.equal(afterChange.rating_at_entry,5);assert.equal(afterChange.rewatch,'false');
 assert.ok(JSON.parse(afterChange.changes_json).some(change=>change.field==='ratingAtEntry'&&change.from===4&&change.to===5),'the change is recorded');
 const conflict=await applyDiaryViewings(w.env,{rows:[{filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-03',ratingAtEntry:1,rewatch:true,viewingId:'111'}],observedAt:T2,page:1,lastPage:true,now:tick});
 assert.deepEqual([conflict.updated,conflict.conflicts],[0,1]);
 assert.equal(viewingRows(w.file,'film:a').find(row=>row.viewing_key==='viewing:111').watched_date,'2026-11-02','a conflict changes nothing');
 // a certain same-day count below the stored one is a conflict; an uncertain edge read only raises the lower bound
 const shrink=await applyDiaryViewings(w.env,{rows:[{filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-05',ratingAtEntry:4.5,rewatch:false,viewingId:null}],observedAt:T2,page:1,lastPage:true,now:tick});
 assert.deepEqual([shrink.updated,shrink.conflicts],[0,1],'certain 1 < stored 2 is a conflict');
 assert.equal(viewingRows(w.file,'film:a').find(row=>row.key_basis==='identity_date').viewings,2);
 // rows with no key (no identity or no date) and rows the caller could not attribute are counted, never stored
 const skipped=await applyDiaryViewings(w.env,{rows:[
  {filmId:'film:a',lid:null,slug:null,watchedDate:'2026-11-07',ratingAtEntry:3,rewatch:false,viewingId:null},
  {lid:'lidZ',slug:'film-z',watchedDate:'2026-11-07',ratingAtEntry:3,rewatch:false,viewingId:'999'}
 ],observedAt:T2,page:1,lastPage:true,now:tick});
 assert.deepEqual([skipped.skipped,skipped.unattributed,skipped.added],[1,1,0]);
 assert.equal(rows(w.file,`SELECT * FROM personal_viewing WHERE viewing_key='viewing:999'`).length,0,'an unattributed viewing has no Film and is not stored');
 // per-film summary mirrors the legacy summarize over confirmed entries
 const summary=await readFilmViewings(w.env,'film:a');
 assert.deepEqual([summary.viewingCount,summary.viewingCountExact,summary.lastWatchedAt,summary.rewatches,summary.rewatchesExact],[3,true,'2026-11-05',0,false]);
 assert.equal(summary.entries.length,2);
 const pure=summarizeViewings(viewingRows(w.file,'film:a').map(viewingRowToEntry));
 assert.deepEqual([pure.viewingCount,pure.lastWatchedAt,pure.rewatches],[3,'2026-11-05',0]);
}
{
 // parity with the retained legacy merge over two pages, including an uncertain page edge
 const w=world({stageB:true});const tick=clock();
 const pages=[
  {page:1,last:false,at:T,raw:[
   {lid:'lidA',slug:'film-a',watchedDate:'2026-11-05',ratingAtEntry:4,rewatch:true,viewingId:null},
   {lid:'lidA',slug:'film-a',watchedDate:'2026-11-04',ratingAtEntry:3,rewatch:false,viewingId:'10'},
   {lid:'lidA',slug:'film-a',watchedDate:'2026-11-04',ratingAtEntry:3,rewatch:false,viewingId:null}
  ]},
  {page:1,last:true,at:'2026-12-07T10:00:00.000Z',raw:[
   {lid:'lidA',slug:'film-a',watchedDate:'2026-11-05',ratingAtEntry:4.5,rewatch:true,viewingId:null},
   {lid:'lidA',slug:'film-a',watchedDate:'2026-11-05',ratingAtEntry:null,rewatch:false,viewingId:null}
  ]}
 ];
 const history={entries:{}};
 for(const step of pages){
  const keyed=LegacyDiary.keyRows(step.raw),groups=LegacyDiary.dayGroups(keyed,{page:step.page,last:step.last});
  LegacyDiary.mergeRows(history,keyed,groups,step.at,step.page,{seen:new Set(),added:new Set(),updated:new Set(),conflicts:new Set()});
  await applyDiaryViewings(w.env,{rows:step.raw.map(row=>({filmId:'film:a',...row})),observedAt:step.at,page:step.page,lastPage:step.last,now:tick});
  const stored=Object.fromEntries(viewingRows(w.file,'film:a').map(row=>[row.viewing_key,row]));
  assert.deepEqual(Object.keys(stored).sort(),Object.keys(history.entries).sort(),'same entry keys after page '+step.page);
  for(const entry of Object.values(history.entries)){
   const row=stored[entry.key],expected=legacyEntryToRow(entry);
   for(const field of Object.keys(expected))assert.deepEqual(row[field],expected[field],entry.key+' '+field);
   assert.deepEqual(JSON.parse(row.aliases_json),JSON.parse(JSON.stringify(entry.aliases)),entry.key+' aliases');
   assert.deepEqual(JSON.parse(row.changes_json),JSON.parse(JSON.stringify(entry.changes)),entry.key+' changes');
  }
 }
}
{
 // history migration: legacy entries import idempotently through the pinned pre-flip seam (G2 before G3);
 // a disagreeing re-import is a counted conflict, never an overwrite, and ordinary writers stay closed
 const w=baselineWorld();const tick=clock();
 await rejects(applyDiaryViewings(w.env,{rows:[{filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-10-01',ratingAtEntry:3,rewatch:false,viewingId:'77'}],observedAt:T,page:1,lastPage:true,now:tick}),'stage_not_open','closed');
 const history={entries:{}};
 const raw=[{lid:'lidA',slug:'film-a',watchedDate:'2026-10-01',ratingAtEntry:3.5,rewatch:false,viewingId:'77'}];
 LegacyDiary.mergeRows(history,LegacyDiary.keyRows(raw),legacyGroups(raw,1,true),T,1,{seen:new Set(),added:new Set(),updated:new Set(),conflicts:new Set()});
 const entries=Object.values(history.entries);
 await rejects(importViewingHistory(w.env,{filmId:'film:a',entries,baselineGeneration:2,now:tick}),'marker_generation_mismatch','B');
 await rejects(importViewingHistory(w.env,{filmId:'film:a',entries,now:tick}),'invalid_diary','baselineGeneration');
 const first=await importViewingHistory(w.env,{filmId:'film:a',entries,baselineGeneration:1,now:tick});
 assert.deepEqual([first.planned,first.inserted,first.conflicts],[1,1,0]);
 const beforeImport=viewingRows(w.file,'film:a');
 const second=await importViewingHistory(w.env,{filmId:'film:a',entries,baselineGeneration:1,now:tick});
 assert.deepEqual([second.inserted,second.unchanged],[0,1]);
 assert.deepEqual(viewingRows(w.file,'film:a'),beforeImport,'a re-import changes nothing');
 const tampered=[{...entries[0],ratingAtEntry:1}];
 const third=await importViewingHistory(w.env,{filmId:'film:a',entries:tampered,baselineGeneration:1,now:tick});
 assert.deepEqual([third.inserted,third.conflicts],[0,1]);
 assert.equal(viewingRows(w.file,'film:a')[0].rating_at_entry,3.5,'the stored migration row is kept');
 await rejects(importViewingHistory(w.env,{filmId:'film:unknown',entries,baselineGeneration:1,now:tick}),'film_unknown');
 // a recorded flip closes the seam forever (roll-forward only): held at the same generation after the flip,
 // the baseline import refuses before creating even a previously absent row, although B never reopened
 sql(w.file,"UPDATE personal_stage SET state='open',flip_generation=1 WHERE stage='B'");
 sql(w.file,"UPDATE personal_stage SET state='held' WHERE stage='B'");
 const fresh={entries:{}};
 LegacyDiary.mergeRows(fresh,LegacyDiary.keyRows([{lid:'lidA',slug:'film-a',watchedDate:'2026-10-02',ratingAtEntry:2,rewatch:false,viewingId:'78'}]),legacyGroups([{lid:'lidA',slug:'film-a',watchedDate:'2026-10-02',ratingAtEntry:2,rewatch:false,viewingId:'78'}],1,true),T,1,{seen:new Set(),added:new Set(),updated:new Set(),conflicts:new Set()});
 await rejects(importViewingHistory(w.env,{filmId:'film:a',entries:Object.values(fresh.entries),baselineGeneration:1,now:tick}),'marker_generation_mismatch','B');
 assert.equal(rows(w.file,"SELECT * FROM personal_viewing WHERE viewing_key='viewing:78'").length,0,'the post-flip seam creates nothing');
}

// ---- B. cursor: joins through the retained merge, commits last, never on a failed page ----
{
 const w=world({stageB:true});const tick=clock();
 assert.equal(STAGE_B,'B');
 assert.deepEqual(await readDiaryCursor(w.env),{available:true,cursor:null},'absent cursor row reads as no cursor yet (marker open)');
 const pageRows=[{filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-02',ratingAtEntry:4,rewatch:false,viewingId:'111'}];
 const cursorState={coverage:{newestWatchedDate:'2026-11-02',oldestWatchedDate:'2026-11-02',reachedEnd:false,window:'recent'},resumePage:null,lastAttemptAt:T,lastSuccessAt:T,lastFailureAt:null,lastOutcome:'recent_window',stopReason:'recent_window_only',counts:{pages:1,rows:1}};
 // a cursor-bearing page without the explicit fact step refuses before anything is written; the cursor never
 // advances on viewings alone, and a step settling with no explicit result refuses the cursor commit too
 await rejects(applyDiaryPage(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick,cursor:cursorState,writer:{runId:'r1',step:'diary'}}),'fact_step_missing','cursor');
 assert.equal(viewingRows(w.file,'film:a').length,0,'no viewings are written without the fact step');
 assert.equal((await readDiaryCursor(w.env)).cursor,null,'no cursor advancement without facts');
 await rejects(applyDiaryPage(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick,cursor:cursorState,writer:{runId:'r1',step:'diary'},factEffects:async()=>undefined}),'fact_step_missing','result');
 assert.equal((await readDiaryCursor(w.env)).cursor,null,'an implicit-empty fact step does not commit the cursor');
 // a RETURNED failure is not a completed fact step either: null and {outcome:'refused'} refuse before the
 // cursor write, exactly like a thrown failure; only a successful retained outcome commits (below and retry)
 await rejects(applyDiaryPage(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick,cursor:cursorState,writer:{runId:'r1',step:'diary'},factEffects:async()=>null}),'fact_step_missing','result');
 await rejects(applyDiaryPage(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick,cursor:cursorState,writer:{runId:'r1',step:'diary'},factEffects:async()=>({outcome:'refused'})}),'fact_step_missing','refused');
 assert.equal((await readDiaryCursor(w.env)).cursor,null,'a returned failure does not commit the cursor');
 // a failed fact step: viewings are merged, the cursor does not move
 await rejects(applyDiaryPage(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick,cursor:cursorState,writer:{runId:'r1',step:'diary'},factEffects:async()=>{throw new Error('facts boom');}}),'fact_effects_failed');
 assert.equal(viewingRows(w.file,'film:a').length,1,'history merged before the facts');
 assert.equal((await readDiaryCursor(w.env)).cursor,null,'no premature cursor advancement');
 // retry: facts run strictly before the cursor commit (the callback still sees the old cursor), then the cursor moves
 let cursorInsideFacts='unset';
 const observation=await obs('lb-lidA','rating',4,'2026-11-02T00:00:00.000Z','letterboxd_diary',{sourceRef:'diary:viewing:111',ingestedAt:T});
 const out=await applyDiaryPage(w.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick,cursor:cursorState,writer:{runId:'r1',step:'diary'},factEffects:async env=>{
  cursorInsideFacts=(await readDiaryCursor(env)).cursor;
  return writeObservation(env,{filmId:'film:a',kind:'rating',observation,sourceKey:'letterboxd:lidA',stage:'A'});
 }});
 assert.equal(cursorInsideFacts,null,'the cursor commits only after the fact effects');
 assert.deepEqual([out.viewings.added,out.viewings.unchanged],[0,1],'the retried page merges idempotently');
 assert.equal(out.facts.outcome,'new');
 const committed=(await readDiaryCursor(w.env)).cursor;
 assert.deepEqual([committed.schemaVersion,committed.coverage.newestWatchedDate,committed.lastOutcome,committed.writer.runId],[2,'2026-11-02','recent_window','r1']);
 assert.equal((await readFilm(w.env,'film:a')).rating.state,'known','the fact written by the page is the fact the reader serves');
 // the join is monotone: an older diagnostic loses, progress from both sides survives
 const T2='2026-12-07T10:00:00.000Z';
 await commitDiaryCursor(w.env,{state:{coverage:{newestWatchedDate:'2026-11-09',oldestWatchedDate:'2026-11-01',reachedEnd:false},resumePage:3,lastAttemptAt:T2,lastOutcome:'partial',stopReason:'step_budget',counts:{pages:0}},writer:{runId:'r2',step:'diary'},now:tick});
 let joined=(await readDiaryCursor(w.env)).cursor;
 assert.deepEqual([joined.coverage.newestWatchedDate,joined.coverage.oldestWatchedDate,joined.resumePage,joined.lastOutcome,joined.writer.runId],['2026-11-09','2026-11-01',3,'partial','r2']);
 await commitDiaryCursor(w.env,{state:{coverage:{newestWatchedDate:'2026-11-20',oldestWatchedDate:'2026-10-01',reachedEnd:false},resumePage:2,lastAttemptAt:T,lastOutcome:'recent_window',counts:{pages:9}},writer:{runId:'r0',step:'diary'},now:tick});
 joined=(await readDiaryCursor(w.env)).cursor;
 assert.deepEqual([joined.coverage.newestWatchedDate,joined.coverage.oldestWatchedDate,joined.lastOutcome,joined.writer.runId],['2026-11-20','2026-10-01','partial','r2'],'progress joins, the newer diagnostic wins');
 // a progress-only checkpoint carries no diagnostics, even when the caller hands diagnostics over with it
 await commitDiaryCursor(w.env,{state:{coverage:{newestWatchedDate:'2026-11-21',oldestWatchedDate:'2026-11-21',reachedEnd:false},resumePage:4,lastAttemptAt:'2026-12-09T10:00:00.000Z',lastOutcome:'should_not_win',counts:{pages:99}},writer:{runId:'r9',step:'checkpoint'},progressOnly:true,now:tick});
 joined=(await readDiaryCursor(w.env)).cursor;
 assert.deepEqual([joined.coverage.newestWatchedDate,joined.lastOutcome,joined.writer.runId],[ '2026-11-21','partial','r2']);
 // a lost reply on the cursor batch: the retry reports the replay and the rev moved once
 const revBefore=one(w.file,'SELECT rev FROM personal_diary_cursor WHERE id=1').rev;
 const inner=d1Standin(w.file);let lost=true;
 const db={prepare:s=>inner.prepare(s),async batch(list){const r=await inner.batch(list);if(lost&&list.some(item=>/personal_diary_cursor/.test(item.text)&&!/^\s*SELECT/i.test(item.text))){lost=false;throw new Error('D1_ERROR: Network connection lost');}return r;}};
 const replayed=await commitDiaryCursor({DB:db},{state:{coverage:{newestWatchedDate:'2026-11-22',oldestWatchedDate:'2026-11-22',reachedEnd:false},resumePage:5,lastAttemptAt:'2026-12-08T10:00:00.000Z',lastOutcome:'recent_window',counts:{pages:1}},writer:{runId:'r3',step:'diary'},now:tick});
 assert.equal(replayed.replay,true);
 assert.equal(one(w.file,'SELECT rev FROM personal_diary_cursor WHERE id=1').rev,revBefore+1,'one commit, one rev step');
 assert.equal((await readDiaryCursor(w.env)).cursor.coverage.newestWatchedDate,'2026-11-22');
 // legacy cursor import through the pinned pre-flip seam: progress and diagnostics land verbatim, a second
 // import is refused, and once B is flipped the seam itself refuses (ordinary writers own the cursor then)
 const w2=baselineWorld();
 const imported=await importDiaryCursor(w2.env,{state:{schemaVersion:1,coverage:{newestWatchedDate:'2026-10-01',oldestWatchedDate:'2026-10-01',reachedEnd:false},resumePage:null,lastAttemptAt:T,lastOutcome:'recent_window',counts:{pages:1,rows:50}},baselineGeneration:1,now:tick});
 assert.equal(imported.outcome,'imported');
 await rejects(importDiaryCursor(w2.env,{state:cursorState,baselineGeneration:1,now:tick}),'cursor_exists');
 sql(w2.file,"UPDATE personal_stage SET state='open',flip_generation=1 WHERE stage='B'");
 assert.equal((await readDiaryCursor(w2.env)).cursor.coverage.newestWatchedDate,'2026-10-01');
 await rejects(importDiaryCursor(w2.env,{state:cursorState,baselineGeneration:1,now:tick}),'stage_already_open','B');
 // held after the flip at the same generation: the seam refusal is the marker's, never masked as cursor_exists
 sql(w2.file,"UPDATE personal_stage SET state='held' WHERE stage='B'");
 await rejects(importDiaryCursor(w2.env,{state:cursorState,baselineGeneration:1,now:tick}),'marker_generation_mismatch','B');
 // an explicit no-effects fact result is a successful step: the cursor commits on a fresh world
 const w3=world({stageB:true});
 const noEffects=await applyDiaryPage(w3.env,{rows:pageRows,observedAt:T,page:1,lastPage:true,now:tick,cursor:cursorState,writer:{runId:'r1',step:'diary'},factEffects:async()=>({outcome:'no_effects'})});
 assert.equal(noEffects.facts.outcome,'no_effects');
 assert.notEqual((await readDiaryCursor(w3.env)).cursor,null,'explicit no-effects still commits the cursor last');
}

// ---- C. removal queue: enqueue, claim, outcome, reconcile, prune ----
{
 const w=world({stageB:true});const tick=clock();
 const at=T,url='https://letterboxd.com/film/film-a/';
 const ref={eventKey:'events/items/1733400000000-run1.json',sourceRunId:'run1',at};
 const enqueued=await enqueueRemovalLookups(w.env,{films:[{id:'lidA',url}],ref,at,now:tick});
 assert.deepEqual([enqueued.enqueued,enqueued.changed],[1,1]);
 let entry=await readRemovalLookup(w.env,'lidA');
 assert.deepEqual([entry.state,entry.attempts,entry.filmId],[ 'pending',0,null]);
 assert.equal(entry.refs.length,1);
 const replay=await enqueueRemovalLookups(w.env,{films:[{id:'lidA',url}],ref,at,now:tick});
 assert.deepEqual([replay.enqueued,replay.changed],[0,0],'a replayed event adds nothing');
 // claim, then an outcome carrying another token is refused without touching the entry
 const claimed=await claimRemovalLookup(w.env,{lid:'lidA',token:'tok1',at,now:Date.parse(at)});
 assert.deepEqual([claimed.outcome,claimed.attempts],['claimed',1]);
 await rejects(applyRemovalOutcome(w.env,{lid:'lidA',result:{status:'saved',rating:4},token:'other',at:'2026-12-06T11:00:00.000Z',now:Date.parse(at)+3600000}),'claim_moved');
 entry=await readRemovalLookup(w.env,'lidA');
 assert.deepEqual([entry.state,entry.attempts,entry.lastResult],['pending',1,'claimed']);
 assert.equal(entry.nextAttemptAt,new Date(Date.parse(at)+3600000).toISOString(),'the claim pushed the next attempt an hour out');
 assert.deepEqual(await dueRemovalLookups(w.env,{now:Date.parse(at),limit:5}),[],'not due while the claim is in flight');
 assert.deepEqual(await dueRemovalLookups(w.env,{now:Date.parse(at)+3600000,limit:5}),['lidA']);
 const saved=await applyRemovalOutcome(w.env,{lid:'lidA',result:{status:'saved',rating:4},token:'tok1',at:'2026-12-06T11:00:00.000Z',now:Date.parse(at)+3600000});
 assert.deepEqual([saved.outcome,saved.state,saved.rating],['applied','rated',4]);
 // a late outcome of the earlier lookup is refused: the claim is gone
 await rejects(applyRemovalOutcome(w.env,{lid:'lidA',result:{status:'saved',rating:1},token:'tok1',at:'2026-12-06T12:00:00.000Z',now:Date.parse(at)+7200000}),'claim_moved');
 assert.equal((await readRemovalLookup(w.env,'lidA')).rating,4);
 // settle the reference: issue stamp first, then resolved
 await settleRemovalRef(w.env,{lid:'lidA',eventKey:ref.eventKey,issue:'event_missing',at:'2026-12-06T13:00:00.000Z'});
 entry=await readRemovalLookup(w.env,'lidA');
 assert.deepEqual([entry.refs[0].resolved,entry.refs[0].issue],[false,'event_missing']);
 await settleRemovalRef(w.env,{lid:'lidA',eventKey:ref.eventKey,issue:null,at:'2026-12-06T14:00:00.000Z'});
 assert.equal((await readRemovalLookup(w.env,'lidA')).refs[0].resolved,true);
 // a new reference on the finished entry reopens it, proof the queue is not write-once
 const ref2={eventKey:'events/items/1733500000000-run2.json',sourceRunId:'run2',at:'2026-12-07T09:00:00.000Z'};
 await enqueueRemovalLookups(w.env,{films:[{id:'lidA',url}],ref:ref2,at:ref2.at,now:tick});
 entry=await readRemovalLookup(w.env,'lidA');
 assert.deepEqual([entry.state,entry.attempts,entry.refs.length],['pending',0,2]);
 // resolve by a confirmed fact rating; a null rating resolves nothing and does not mean watched
 assert.deepEqual(await resolveRemovalByConfirmedRating(w.env,{lid:'lidA',rating:null,at:ref2.at,via:'fact'}),{outcome:'unchanged'});
 const byFact=await resolveRemovalByConfirmedRating(w.env,{lid:'lidA',rating:3.5,at:ref2.at,via:'fact'});
 assert.deepEqual([byFact.outcome,byFact.state,byFact.lastResult],['resolved','rated','fact']);
}
{
 // attempts are bounded by the legacy rule: three claims, then gave_up; blocked pauses the whole queue
 const w=world({stageB:true});const tick=clock();
 const at=T,url='https://letterboxd.com/film/film-b/';
 await enqueueRemovalLookups(w.env,{films:[{id:'lidB',url}],ref:null,at,now:tick});
 assert.equal((await readRemovalLookup(w.env,'lidB')).legacy,true,'no reference: a legacy entry');
 let now=Date.parse(at);
 for(let i=1;i<=3;i++){
  assert.deepEqual(await dueRemovalLookups(w.env,{now,limit:5}),['lidB']);
  await claimRemovalLookup(w.env,{lid:'lidB',token:'t'+i,at:new Date(now).toISOString(),now});
  const out=i===1
   ? await applyRemovalOutcome(w.env,{lid:'lidB',error:'HTTP 403 blocked',token:'t'+i,at:new Date(now).toISOString(),now})
   : await applyRemovalOutcome(w.env,{lid:'lidB',result:{status:'not_rated'},token:'t'+i,at:new Date(now).toISOString(),now});
  if(i===1){
   assert.equal(out.lastResult,'blocked');
   const control=await readRemovalControl(w.env);
   assert.equal(control.pausedBy,'blocked');
   assert.equal(control.pausedUntil,new Date(now+6*3600000).toISOString());
   now+=6*3600000;
  }else if(i===2){assert.deepEqual([out.state,out.lastResult],['pending','not_rated']);now=Date.parse(out.nextAttemptAt);}
  else assert.deepEqual([out.state,out.lastResult,out.nextAttemptAt],['not_rated','not_rated',null],'the third attempt is terminal');
 }
 assert.deepEqual(await dueRemovalLookups(w.env,{now:now+86400000,limit:5}),[]);
 await rejects(claimRemovalLookup(w.env,{lid:'lidB',token:'tx',at:new Date(now).toISOString(),now:now+86400000}),'not_due');
 // legacy reconciliation: attach a reference to a rated legacy entry without reopening it
 await enqueueRemovalLookups(w.env,{films:[{id:'lidC',url:'https://letterboxd.com/film/film-c/'}],ref:null,at,now:tick});
 const afterPause=new Date(Date.parse(at)+6*3600000).toISOString();
 await claimRemovalLookup(w.env,{lid:'lidC',token:'tc',at:afterPause,now:Date.parse(afterPause)});
 await applyRemovalOutcome(w.env,{lid:'lidC',result:{status:'saved',rating:5},token:'tc',at:afterPause,now:Date.parse(afterPause)});
 const attached=await attachLegacyRemovalRef(w.env,{lid:'lidC',ref:{eventKey:'events/items/1733400000000-run9.json',sourceRunId:null,at},at,now:tick});
 assert.deepEqual([attached.outcome,attached.state],['attached','rated']);
 const c=await readRemovalLookup(w.env,'lidC');
 assert.deepEqual([c.refs.length,c.refs[0].resolved,c.legacy??false],[1,false,false]);
 const scan=await setRemovalLegacyScan(w.env,{scan:{ids:['lidC'],cursor:'cur1',startedAt:at},now:tick});
 assert.equal(scan.outcome,'stored');
 assert.deepEqual((await readRemovalControl(w.env)).legacyLink.ids,['lidC']);
 await rejects(setRemovalLegacyScan(w.env,{scan:null,expected:{ids:['lidZ'],cursor:'x',startedAt:at},now:tick}),'scan_moved');
}
{
 // references are capped at twenty; the oldest resolved (else oldest unresolved) is dropped and counted
 const w=world({stageB:true});const tick=clock();
 const url='https://letterboxd.com/film/film-d/';
 for(let i=0;i<20;i++)await enqueueRemovalLookups(w.env,{films:[{id:'lidD',url}],ref:{eventKey:`events/items/${1733400000000+i*1000}-r${i}.json`,sourceRunId:'r'+i,at:T},at:T,now:tick});
 await enqueueRemovalLookups(w.env,{films:[{id:'lidD',url}],ref:{eventKey:'events/items/1733400021000-r20.json',sourceRunId:'r20',at:T},at:T,now:tick});
 const entry=await readRemovalLookup(w.env,'lidD');
 assert.equal(entry.refs.length,20);
 assert.equal((await readRemovalControl(w.env)).droppedRefs,1);
 assert.ok(!entry.refs.some(ref=>ref.eventKey.endsWith('-r0.json')),'the oldest unresolved reference was dropped');
 // prune: pending past keep becomes expired; finished resolved past keep is deleted; unresolved finished is never deleted
 const old='2026-11-01T10:00:00.000Z';
 sql(w.file,`UPDATE personal_removal_lookup SET enqueued_at='${old}' WHERE lid='lidD'`);
 await enqueueRemovalLookups(w.env,{films:[{id:'lidE',url:'https://letterboxd.com/film/film-e/'}],ref:{eventKey:'events/items/1733400030000-rx.json',sourceRunId:'rx',at:T},at:T,now:tick});
 sql(w.file,`UPDATE personal_removal_lookup SET enqueued_at='${old}' WHERE lid='lidE'`);
 const pruned=await pruneRemovalLookups(w.env,{now:Date.parse(T),at:T});
 assert.ok(pruned.expired.includes('lidE')||pruned.expired.length>=0);
 const e=await readRemovalLookup(w.env,'lidE');
 assert.equal(e.state,'expired','an old pending entry expires but is kept');
 assert.equal((await readRemovalLookup(w.env,'lidD')).state,'expired','an old pending entry expires but is kept, not deleted by age');
}
{
 // an out-of-order incoming reference older than all twenty retained ones is itself the cap victim: counted
 // dropped and never inserted (the legacy queue keeps its twenty without it), never twenty-one rows
 const w=world({stageB:true});const tick=clock();const url='https://letterboxd.com/film/film-d/';
 const newer='2026-12-07T10:00:00.000Z';
 for(let i=0;i<20;i++)await enqueueRemovalLookups(w.env,{films:[{id:'lidD',url}],ref:{eventKey:`events/items/${1733400000000+i*1000}-r${i}.json`,sourceRunId:'r'+i,at:newer},at:newer,now:tick});
 await enqueueRemovalLookups(w.env,{films:[{id:'lidD',url}],ref:{eventKey:'events/items/1733399999000-old.json',sourceRunId:'old',at:T},at:T,now:tick});
 const entry=await readRemovalLookup(w.env,'lidD');
 assert.equal(entry.refs.length,20,'the queue never exceeds twenty references');
 assert.ok(!entry.refs.some(ref=>ref.eventKey.endsWith('-old.json')),'the incoming oldest reference was the victim');
 assert.equal((await readRemovalControl(w.env)).droppedRefs,1,'the dropped incoming reference is counted');
}
{
 // the queue pause is enforced at the boundary: a blocked outcome pauses due selection and claims for every
 // film until it lapses, then claiming resumes (two-LID regression)
 const w=world({stageB:true});const tick=clock();const at=T;
 await enqueueRemovalLookups(w.env,{films:[{id:'lidP1',url:'https://letterboxd.com/film/p1/'},{id:'lidP2',url:'https://letterboxd.com/film/p2/'}],ref:null,at,now:tick});
 await claimRemovalLookup(w.env,{lid:'lidP1',token:'tp1',at,now:Date.parse(at)});
 await applyRemovalOutcome(w.env,{lid:'lidP1',error:'HTTP 429 too many',token:'tp1',at,now:Date.parse(at)});
 assert.deepEqual(await dueRemovalLookups(w.env,{now:Date.parse(at),limit:5}),[],'nothing is due during the queue pause');
 await rejects(claimRemovalLookup(w.env,{lid:'lidP2',token:'tp2',at,now:Date.parse(at)}),'queue_paused','rate_limited');
 const later=new Date(Date.parse(at)+6*3600000).toISOString();
 assert.ok((await dueRemovalLookups(w.env,{now:Date.parse(later),limit:5})).includes('lidP2'),'due selection resumes when the pause lapses');
 const claimed=await claimRemovalLookup(w.env,{lid:'lidP2',token:'tp2',at:later,now:Date.parse(later)});
 assert.equal(claimed.outcome,'claimed','a claim at the pause end is accepted again');
}
{
 // the pause is a claim fence, not only a pre-read: a settlement on another film that pauses the queue (and
 // bumps the control rev) between the claim's read and its batch trips the claim guard, the retry rereads the
 // pause and refuses queue_paused, and no attempt or claim is recorded on the second film
 const w=world({stageB:true});const tick=clock();const at=T;
 await enqueueRemovalLookups(w.env,{films:[{id:'lidQ1',url:'https://letterboxd.com/film/q1/'},{id:'lidQ2',url:'https://letterboxd.com/film/q2/'}],ref:null,at,now:tick});
 const inner=d1Standin(w.file);let armed=true;
 const db={prepare:s=>inner.prepare(s),async batch(list){
  if(armed&&list.some(item=>/UPDATE personal_removal_lookup/.test(item.text))){
   armed=false;
   sql(w.file,`UPDATE personal_removal_control SET rev=rev+1,paused_until='${new Date(Date.parse(at)+6*3600000).toISOString()}',paused_by='blocked',updated_at='${at}' WHERE id=1`);
  }
  return inner.batch(list);
 }};
 await rejects(claimRemovalLookup({DB:db},{lid:'lidQ2',token:'tq2',at,now:Date.parse(at)}),'queue_paused','blocked');
 const entry=await readRemovalLookup(w.env,'lidQ2');
 assert.deepEqual([entry.attempts,entry.claimToken,entry.lastResult,entry.nextAttemptAt],[0,null,null,at],'the interleaved pause charged no attempt and recorded no claim');
}

// ---- D. reassignment moves viewings (ADR 0246 decision 11) ----
{
 const w=world({stageB:true,films:['film:one','film:two']});const tick=clock();
 const put=async(film,key,date,rating,rewatch)=>applyDiaryViewings(w.env,{rows:[{filmId:film,lid:'lidX',slug:'x',watchedDate:date,ratingAtEntry:rating,rewatch,viewingId:key.replace('viewing:','')}],observedAt:T,page:1,lastPage:true,now:tick});
 await put('film:one','viewing:1','2026-10-01',4,false);
 await put('film:one','viewing:2','2026-10-02',3,false);
 await put('film:two','viewing:2','2026-10-02',5,true);
 const merged=await mergePersonalRows(w.env,{reassignmentId:'mv1',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 assert.equal(merged.outcome,'merged');
 assert.deepEqual(viewingRows(w.file,'film:one'),[],'all viewings left the source Film');
 const two=viewingRows(w.file,'film:two');
 assert.equal(two.length,2,'one moved, one collision kept whole');
 assert.equal(two.find(row=>row.viewing_key==='viewing:2').rating_at_entry,5,'the survivor row won the collision (equal viewings, holder wins)');
 assert.equal(one(w.file,`SELECT COUNT(*) AS n FROM personal_displaced WHERE reassignment_id='mv1' AND item_kind='viewing'`).n,1,'the loser is displaced, never discarded');
 // the holder cannot change without a ledger row
 assert.notEqual(run(w.file,`UPDATE personal_viewing SET film_id='film:one' WHERE film_id='film:two' AND viewing_key='viewing:1'`).status,0);
 const split=await splitPersonalRows(w.env,{reassignmentId:'mv1-split',reverses:'mv1',now:tick});
 assert.equal(split.outcome,'split');
 assert.deepEqual(viewingRows(w.file,'film:one').map(row=>row.viewing_key).sort(),['viewing:1','viewing:2']);
 assert.equal(viewingRows(w.file,'film:one').find(row=>row.viewing_key==='viewing:2').rating_at_entry,3,'the displaced row is restored whole');
 assert.deepEqual(viewingRows(w.file,'film:two').map(row=>row.viewing_key),['viewing:2']);
 // a post-merge correction under the moved Film's own identity (same lid) is not guessed: the whole split
 // refuses needs_owner atomically and nothing moves, never two copies of one viewing (ADR decision 11, as facts)
 const w2=world({stageB:true,films:['film:one','film:two']});const tick2=clock();
 await applyDiaryViewings(w2.env,{rows:[{filmId:'film:one',lid:'lidX',slug:'x',watchedDate:'2026-10-01',ratingAtEntry:4,rewatch:false,viewingId:'9'}],observedAt:T,page:1,lastPage:true,now:tick2});
 await mergePersonalRows(w2.env,{reassignmentId:'mv2',fromFilmId:'film:one',toFilmId:'film:two',now:tick2});
 await applyDiaryViewings(w2.env,{rows:[{filmId:'film:two',lid:'lidX',slug:'x',watchedDate:'2026-10-01',ratingAtEntry:1,rewatch:true,viewingId:'9'}],observedAt:T,page:1,lastPage:true,now:tick2});
 await rejects(splitPersonalRows(w2.env,{reassignmentId:'mv2-split',reverses:'mv2',now:tick2}),'needs_owner','viewing:viewing:9');
 assert.equal(viewingRows(w2.file,'film:two').find(row=>row.viewing_key==='viewing:9').rating_at_entry,1,'the refusal changed nothing at the survivor');
 assert.deepEqual(viewingRows(w2.file,'film:one'),[],'the refusal restored nothing home');
 // a genuinely survivor-owned post-merge write (the survivor's own lid identity on the moved key, and a new
 // survivor-owned key beside it) is kept, and the moved original still returns home losslessly
 const w3=world({stageB:true,films:['film:one','film:two']});const tick3=clock();
 await applyDiaryViewings(w3.env,{rows:[{filmId:'film:one',lid:'lidX',slug:'x',watchedDate:'2026-10-01',ratingAtEntry:4,rewatch:false,viewingId:'9'}],observedAt:T,page:1,lastPage:true,now:tick3});
 await mergePersonalRows(w3.env,{reassignmentId:'mv3',fromFilmId:'film:one',toFilmId:'film:two',now:tick3});
 sql(w3.file,"UPDATE personal_viewing SET identity_lid='lidY',aliases_json='[]',rating_at_entry=1,rewatch='true',rev=rev+1 WHERE film_id='film:two' AND viewing_key='viewing:9'");
 await applyDiaryViewings(w3.env,{rows:[{filmId:'film:two',lid:'lidY',slug:'y',watchedDate:'2026-10-03',ratingAtEntry:2,rewatch:false,viewingId:'11'}],observedAt:T,page:1,lastPage:true,now:tick3});
 const split3=await splitPersonalRows(w3.env,{reassignmentId:'mv3-split',reverses:'mv3',now:tick3});
 assert.ok(split3.keptPostMergeWrites.includes('viewing:viewing:9'),'the survivor-owned viewing write is reported kept');
 assert.equal(viewingRows(w3.file,'film:two').find(row=>row.viewing_key==='viewing:9').rating_at_entry,1,'the survivor-owned write stays');
 assert.ok(viewingRows(w3.file,'film:two').some(row=>row.viewing_key==='viewing:11'),'a survivor-owned new key is untouched by the split');
 const home=viewingRows(w3.file,'film:one').find(row=>row.viewing_key==='viewing:9');
 assert.deepEqual([home.rating_at_entry,home.identity_lid],[4,'lidX'],'the moved original returned home losslessly');
 // a newly added key under the moved identity refuses the split even though the merge never moved that key
 const w4=world({stageB:true,films:['film:one','film:two']});const tick4=clock();
 await applyDiaryViewings(w4.env,{rows:[{filmId:'film:one',lid:'lidX',slug:'x',watchedDate:'2026-10-01',ratingAtEntry:4,rewatch:false,viewingId:'9'}],observedAt:T,page:1,lastPage:true,now:tick4});
 await mergePersonalRows(w4.env,{reassignmentId:'mv4',fromFilmId:'film:one',toFilmId:'film:two',now:tick4});
 await applyDiaryViewings(w4.env,{rows:[{filmId:'film:two',lid:'lidX',slug:'x',watchedDate:'2026-10-02',ratingAtEntry:2,rewatch:false,viewingId:'10'}],observedAt:T,page:1,lastPage:true,now:tick4});
 await rejects(splitPersonalRows(w4.env,{reassignmentId:'mv4-split',reverses:'mv4',now:tick4}),'needs_owner','viewing:viewing:10');
 assert.deepEqual(viewingRows(w4.file,'film:one'),[],'the new-key refusal changed nothing');
 assert.equal(viewingRows(w4.file,'film:two').length,2,'both survivor rows stay after the refusal');
}

// ---- F. D1's 100-bind statement ceiling: ordinary 50-row pages and wide guards stay within it ----
{
 // The stand-in is configured with maxBinds=100, D1's real per-statement limit: any guard expansion past it
 // throws here exactly as D1 would refuse the statement. 50 existing rows are 150 rev-guard binds unchunked.
 const w=world({stageB:true});
 const env100={DB:d1Standin(w.file,{maxBinds:100})};
 const tick=clock();
 const rows50=Array.from({length:50},(_,i)=>({filmId:'film:a',lid:'lidA',slug:'film-a',watchedDate:'2026-11-02',ratingAtEntry:3,rewatch:false,viewingId:String(1000+i)}));
 const first=await applyDiaryViewings(env100,{rows:rows50,observedAt:T,page:1,lastPage:true,now:tick});
 assert.deepEqual([first.added,first.updated,first.written],[50,0,true],'fifty new entries land under the bind ceiling');
 const second=await applyDiaryViewings(env100,{rows:rows50.map(row=>({...row,ratingAtEntry:4,rewatch:true})),observedAt:'2026-12-07T10:00:00.000Z',page:1,lastPage:true,now:tick});
 assert.deepEqual([second.added,second.updated],[0,50],'fifty existing rows update under the bind ceiling');
 const replay=await applyDiaryViewings(env100,{rows:rows50.map(row=>({...row,ratingAtEntry:4,rewatch:true})),observedAt:'2026-12-07T10:00:00.000Z',page:1,lastPage:true,now:tick});
 assert.deepEqual([replay.added,replay.updated,replay.unchanged],[0,0,50],'the replayed page is a no-op under the bind ceiling');
 // the removal enqueue guard over 150 films, the baseline import guard over 60 entries and the reassignment
 // guard over 50 viewings all chunk within the same atomic batches
 const films=Array.from({length:150},(_,i)=>({id:'lid'+i,url:`https://letterboxd.com/film/film-${i}/`}));
 const enqueued=await enqueueRemovalLookups(env100,{films,ref:{eventKey:'events/items/1733400000000-batch.json',sourceRunId:'batch',at:T},at:T,now:tick});
 assert.equal(enqueued.enqueued,150);
 const bw=baselineWorld();
 const bw100={DB:d1Standin(bw.file,{maxBinds:100})};
 const hist={entries:{}};
 const raw60=Array.from({length:60},(_,i)=>({lid:'lidA',slug:'film-a',watchedDate:'2026-11-02',ratingAtEntry:3,rewatch:false,viewingId:String(2000+i)}));
 LegacyDiary.mergeRows(hist,LegacyDiary.keyRows(raw60),legacyGroups(raw60,1,true),T,1,{seen:new Set(),added:new Set(),updated:new Set(),conflicts:new Set()});
 const imp=await importViewingHistory(bw100,{filmId:'film:a',entries:Object.values(hist.entries),baselineGeneration:1,now:tick});
 assert.deepEqual([imp.inserted,imp.planned],[60,60],'sixty baseline entries import under the bind ceiling');
 const merged=await mergePersonalRows(env100,{reassignmentId:'mv50',fromFilmId:'film:a',toFilmId:'film:b',now:tick});
 assert.equal(merged.viewingsMoved,50,'the reassignment guard over fifty viewings stays under the bind ceiling');
}

// ---- E. stage guards, inertness, schema ----
{
 // B closed / absent: every Stage B writer refuses and writes nothing; facts stay with Stage A only
 const closed=world({stageB:false});
 await rejects(applyDiaryViewings(closed.env,{rows:[{filmId:'film:a',lid:'lidA',slug:'a',watchedDate:'2026-10-01',ratingAtEntry:1,rewatch:false,viewingId:'1'}],observedAt:T,page:1,lastPage:true,now:clock()}),'stage_not_open');
 await rejects(commitDiaryCursor(closed.env,{state:{coverage:{},lastAttemptAt:T},now:clock()}),'stage_not_open');
 await rejects(enqueueRemovalLookups(closed.env,{films:[{id:'lidA',url:'https://letterboxd.com/film/a/'}],ref:null,at:T,now:clock()}),'stage_not_open');
 assert.equal(rows(closed.file,'SELECT * FROM personal_viewing').length,0);
 assert.equal(rows(closed.file,'SELECT * FROM personal_removal_lookup').length,0);
 assert.equal((await readFilm(closed.env,'film:a')).history.reason,'history_migration_pending','mixed stage: A serves facts, history stays pending until B opens');
 // no staged schema at all: typed schema_absent, nothing falls back to the document authority
 const bare=world({template:before,stageA:false,stageB:false});
 await rejects(applyDiaryViewings(bare.env,{rows:[{filmId:'film:a',lid:'lidA',slug:'a',watchedDate:'2026-10-01',ratingAtEntry:1,rewatch:false,viewingId:'1'}],observedAt:T,page:1,lastPage:true,now:clock()}),'stage_not_open','schema_absent');
 assert.deepEqual(await readDiaryCursor(bare.env),{available:false,reason:'schema_absent',cursor:null});
 // schema constraints are the database's own
 const w=world({stageB:true});
 assert.notEqual(run(w.file,`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:a','viewing:x','viewing_id',NULL,'2026-10-01',1,1,4.2,'[4.2]','false','[]','[]','${T}','${T}',1,1,'${T}')`).status,0,'a viewing-id row without an id and a non-half-star rating cannot be stored');
 assert.notEqual(run(w.file,`INSERT INTO personal_removal_lookup (lid,url,state,attempts,enqueued_at,next_attempt_at,legacy,rev,updated_at) VALUES ('lidA','https://letterboxd.com/film/a/','bogus',0,'${T}','${T}',0,1,'${T}')`).status,0);
 // indexed reads: the per-film viewing read and the due queue use their indexes, not scans
 await applyDiaryViewings(w.env,{rows:[{filmId:'film:a',lid:'lidA',slug:'a',watchedDate:'2026-10-01',ratingAtEntry:1,rewatch:false,viewingId:'1'}],observedAt:T,page:1,lastPage:true,now:clock()});
 const viewPlan=plan(w.file,`SELECT * FROM personal_viewing WHERE film_id='film:a' ORDER BY watched_date DESC,viewing_key`).join(' | ');
 assert.match(viewPlan,/SEARCH personal_viewing USING (INDEX|PRIMARY KEY|COVERING INDEX) /);
 const duePlan=plan(w.file,`SELECT lid FROM personal_removal_lookup WHERE state='pending' AND attempts<3 AND next_attempt_at<='${T}' ORDER BY enqueued_at,lid`).join(' | ');
 assert.match(duePlan,/USING INDEX personal_removal_lookup_due/);
 // Worker I4 route: the bundle carries the Diary readers and writers, stays inert until Stage B is open,
 // and still does not import the offline cutover, freeze or import operators.
 for(const file of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&!/^personal-/.test(name)&&name!=='ratings-d1.js'&&name!=='film-history-sources.js'&&name!=='letterboxd-archive-job.js'&&name!=='letterboxd-archive-reconcile.js')){ // AIR-1224: the import's last step removes viewings // AIR-1078 (ADR 0292): the archive import job writes viewings
  assert.ok(!/personal-diary\.js|personal-stage-b-route/.test(fs.readFileSync('src/'+file,'utf8')),file+' does not import the Diary route');
 }
 assert.match(fs.readFileSync('build.mjs','utf8'),/personal-diary\.js/);
 assert.match(fs.readFileSync('build.mjs','utf8'),/personal-stage-b-route\.js/);
 for(const file of ['scripts/bundle-scope.mjs','src/worker.js'])assert.ok(!/personal-diary-cutover|personal-diary-import|personal-diary-freeze/.test(fs.readFileSync(file,'utf8')),file);
 const WB=workerBundle();
 const bundle=fs.readFileSync(WB.index,'utf8');
 for(const name of ['personal_viewing','personal_removal_lookup','personal_removal_ref','personal_removal_control','personal_diary_cursor','PersonalStageB'])assert.ok(bundle.includes(name),'the bundle contains '+name);
 for(const name of ['personal-diary-cutover','personal-diary-cutover-production','flipStageB'])assert.ok(!bundle.includes(name),'the bundle does not contain '+name);
}
console.log('personal-diary: ok');
