// AIR-836 (ADR 0246 node I1): the ONE Personal fact writer, OFFLINE and INERT. Synthetic observations only, on the REAL migration chain plus the STAGED Personal schema (scratch SQLite files; nothing is applied
// anywhere). The comparator is the retained code of src/letterboxd-facts.js, run unchanged; these scenarios prove the storage and guard mechanics around it. Covered:
//  A  the inert state: no marker row, a closed, held or moved marker, and a schema without the staged objects refuse; every table is created empty
//  B  precedence at write: duplicate / equal id, rank, time, Diary read time (known vs missing ingestedAt, both missing, equal id with a changed ingestedAt)
//  C  history: first_observed, changed with previous provenance, A -> B -> A, same-value newer reread, explicit none, explicit false plus a rating
//  D  the effective state with a floor: floor-only, newer floor, null floor, carry, older than the floor, a change against a floor names the floor, the materialization invariant and its parity checker
//  E  imports: previous provenance, repeated occurrence, rolled_back, an idempotent re-import
//  F  guards: stale rev, moved floor, bounded retries, lost response and replay, no partial write, extra guards, the compat generation bump
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {world,before,after,obs,clock,factRow,floorRow,history,generation,rows,one,sql,run,markerSql,filmSql,STAGED_SQL,ACTIVE,root} from './personal-facts-support.mjs';
import {writeObservation,publishFloor,carryFloor,floorParity,importRatingHistory,planHistoryImport,PersonalFactsError,readFilm,WRITE_ATTEMPTS,stageAOpenStatement} from '../src/personal-facts.js';
import {migrationFiles,migrationHead} from './migration-head.mjs';
import {G1_FILE,G1_BASENAME} from './personal-g1-numbered.mjs';
import fs from 'node:fs';
import path from 'node:path';

const KEY='lb-x',SRC='letterboxd:x';
const tick=clock();   // one monotonic clock for the whole file: every write gets a distinct recorded_at
const write=(env,filmId,kind,observation,extra={})=>writeObservation(env,{filmId,kind,observation,sourceKey:SRC,now:tick,...extra});
const floor=(env,filmId,kind,observation,extra={})=>publishFloor(env,{filmId,kind,observation,sourceKey:SRC,now:tick,...extra});
const rejects=async(promise,code,detail)=>{await assert.rejects(promise,error=>{assert.ok(error instanceof PersonalFactsError,String(error));assert.equal(error.code,code);if(detail!==undefined)assert.equal(error.detail,detail);return true;});};
const R=(value,at,source,extra)=>obs(KEY,'rating',value,at,source,extra);
const W=(value,at,source,extra)=>obs(KEY,'watched',value,at,source,extra);

// ---- A  the inert state ----
{
 assert.ok(fs.existsSync(G1_FILE)&&STAGED_SQL.length>0,'the Personal schema is the I1+I4 section of the numbered G1 file');
 assert.deepEqual(migrationFiles().filter(name=>/personal/i.test(name)),[G1_BASENAME,'0089_personal_sync_run_working.sql','0090_personal_import_chunk_candidates.sql','0093_personal_stage_c_fields.sql'],'the numbered Personal migrations are G1 plus the Stage C carriers 0089, 0090 and 0093');
 assert.equal(fs.existsSync('migrations/staged/personal-facts-relational.sql'),false,'the staged carrier is retired');
 assert.equal(migrationHead(),Number(ACTIVE.at(-1).slice(0,4)),'the migration head is the active chain only');
 for(const table of ['personal_stage','personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage','personal_reassignment','personal_reassignment_item','personal_displaced']){
  assert.equal(one(after,`SELECT COUNT(*) AS n FROM ${table}`).n,0,table+' is created empty');
  assert.equal(one(before,`SELECT COUNT(*) AS n FROM sqlite_master WHERE name='${table}'`).n,0,table+' is absent from the active chain');
 }
 assert.equal(one(after,'SELECT ok FROM personal_guard WHERE id=1').ok,1);
 const o=await R(4,'2026-12-01T10:00:00.000Z','letterboxd_film_page');
 // no marker row: every writer refuses and nothing is written
 const none=world({stageA:false});
 await rejects(write(none.env,'film:a','rating',o),'stage_not_open','absent');
 assert.equal(rows(none.file,'SELECT * FROM personal_fact').length,0);
 // closed, held, an open marker at a generation other than the one it flipped at
 for(const [state,generationNumber,flip,reason,detail] of [['closed',0,null,'stage_not_open','closed'],['held',2,1,'stage_not_open','held'],['open',2,1,'marker_generation_mismatch',undefined]]){
  const w=world({stageA:false});sql(w.file,markerSql('A',{state,generation:generationNumber,flip}));
  await rejects(write(w.env,'film:a','rating',o),reason,detail);
  assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,0);
 }
 // an open marker at stage B only does not open stage A
 const onlyB=world({stageA:false,stageB:true});
 await rejects(write(onlyB.env,'film:a','rating',o),'stage_not_open','absent');
 // the active chain alone (schema absent) is the proven inert state
 const bare=world({template:before,ratingsD1:false});
 await rejects(write({DB:d1Standin(bare.file)},'film:a','rating',o),'stage_not_open','schema_absent');
 // a marker row cannot be `open` without a flip generation
 const w=world({stageA:false});
 assert.notEqual(run(w.file,"INSERT INTO personal_stage VALUES ('A','open',1,NULL,'2026-12-06T09:00:00.000Z')").status,0);
}

// ---- B  precedence at write ----
{
 const {file,env}=world();
 const base=await R(4,'2026-12-01T10:00:00.000Z','letterboxd_film_page',{sourceRef:'p1'});
 const first=await write(env,'film:a','rating',base);
 assert.deepEqual([first.outcome,first.written,first.history,first.rev],['new',true,'first_observed',1]);
 // an exact replay (the same observation id) is a no-op: no history, no rev change, no generation bump
 const bump=generation(file);
 const replay=await write(env,'film:a','rating',base);
 assert.deepEqual([replay.outcome,replay.written],['unchanged',false]);
 assert.equal(factRow(file,'film:a','rating').rev,1);assert.equal(history(file,'film:a').length,1);assert.equal(generation(file),bump);
 // an older observation loses and writes nothing
 const old=await R(2,'2026-11-01T10:00:00.000Z','owner');
 assert.equal((await write(env,'film:a','rating',old)).outcome,'older');
 assert.equal(factRow(file,'film:a','rating').value,4);
 // at an equal instant the higher source rank wins (owner 4 over film page 2); a lower rank at that instant loses
 const owner=await R(3,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'o1'});
 assert.equal((await write(env,'film:a','rating',owner)).outcome,'replaces');
 assert.equal(factRow(file,'film:a','rating').value,3);
 const exportRow=await R(5,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'e1'});
 assert.equal((await write(env,'film:a','rating',exportRow)).outcome,'older');
 // a newer time beats a higher rank
 const later=await R(4.5,'2026-12-02T10:00:00.000Z','letterboxd_export',{sourceRef:'e2'});
 assert.equal((await write(env,'film:a','rating',later)).outcome,'replaces');
 assert.equal(factRow(file,'film:a','rating').value,4.5);
 assert.equal(factRow(file,'film:a','rating').rev,3);
}
// Diary order (ADR 0067): the later read time wins at one instant; a read time beats none; two without fall to the observation id; the same observation id with a changed read time is a no-op
{
 const at='2026-12-03T00:00:00.000Z';
 const {file,env}=world({films:['film:d1','film:d2','film:d3','film:d4']});
 const dA=await R(3,at,'letterboxd_diary',{sourceRef:'e-a',ingestedAt:'2026-12-04T08:00:00.000Z'});
 const dB=await R(4,at,'letterboxd_diary',{sourceRef:'e-b',ingestedAt:'2026-12-05T08:00:00.000Z'});
 await write(env,'film:d1','rating',dA);
 assert.equal((await write(env,'film:d1','rating',dB)).outcome,'replaces','a later read time wins');
 assert.equal(factRow(file,'film:d1','rating').value,4);assert.equal(factRow(file,'film:d1','rating').ingested_at,'2026-12-05T08:00:00.000Z');
 assert.equal((await write(env,'film:d1','rating',dA)).outcome,'older','an earlier read time loses');
 // known beats missing, in either arrival order
 const none=await R(2,at,'letterboxd_diary',{sourceRef:'e-n'});
 await write(env,'film:d2','rating',none);
 assert.equal((await write(env,'film:d2','rating',dA)).outcome,'replaces');
 await write(env,'film:d3','rating',dA);
 assert.equal((await write(env,'film:d3','rating',none)).outcome,'older');
 // two without a read time: the observation id decides, deterministically, in either order
 const m1=await R(1,at,'letterboxd_diary',{sourceRef:'m1'}),m2=await R(2.5,at,'letterboxd_diary',{sourceRef:'m2'});
 const [low,high]=m1.observationId<m2.observationId?[m1,m2]:[m2,m1];
 await write(env,'film:d4','rating',low);
 assert.equal((await write(env,'film:d4','rating',high)).outcome,'replaces');
 assert.equal((await write(env,'film:d4','rating',low)).outcome,'older');
 // the same observation read again with a later read time is the same observation: unchanged, not even a new rev
 const again={...dB,ingestedAt:'2026-12-09T08:00:00.000Z'};
 const rev=factRow(file,'film:d1','rating').rev;
 assert.equal((await write(env,'film:d1','rating',again)).outcome,'unchanged');
 assert.equal(factRow(file,'film:d1','rating').rev,rev);
 // ingestedAt is a Diary property: any other source carrying it is refused before storage
 await rejects(write(env,'film:d1','rating',{...(await R(2,at,'owner')),ingestedAt:'2026-12-09T08:00:00.000Z'}),'invalid_observation','ingestedAt');
}

// ---- C  history ----
{
 const {file,env}=world();
 const a1=await R(3,'2026-12-01T10:00:00.000Z','letterboxd_film_page',{sourceRef:'p'});
 const b=await R(4,'2026-12-02T10:00:00.000Z','owner',{sourceRef:'o'});
 const a2=await R(3,'2026-12-03T10:00:00.000Z','owner',{sourceRef:'o2'});
 assert.equal((await write(env,'film:a','rating',a1)).history,'first_observed');
 assert.equal((await write(env,'film:a','rating',b)).history,'changed');
 assert.equal((await write(env,'film:a','rating',a2)).history,'changed','A -> B -> A appends a new changed entry');
 const list=history(file,'film:a');
 assert.deepEqual(list.map(e=>e.entry_kind),['first_observed','changed','changed']);
 assert.deepEqual(list.map(e=>e.value),[3,4,3]);
 assert.deepEqual(list.map(e=>e.prev_value),[null,3,4]);
 assert.equal(list[0].prev_present,0);
 // previous provenance: the observed time, source and observation id of what it replaced
 assert.equal(list[1].prev_observed_at,'2026-12-01T10:00:00.000Z');assert.equal(list[1].prev_source,'letterboxd_film_page');assert.equal(list[1].prev_observation_id,a1.observationId);
 assert.equal(list[2].prev_source,'owner');assert.equal(list[2].prev_observation_id,b.observationId);
 assert.equal(list[2].source_ref,'o2');assert.ok(list.every(e=>e.origin_film_id==='film:a'&&e.film_id==='film:a'));
 // a same-value newer reread replaces the observation and appends nothing
 const reread=await R(3,'2026-12-04T10:00:00.000Z','owner',{sourceRef:'o3'});
 assert.deepEqual([(await write(env,'film:a','rating',reread)).outcome,(await write(env,'film:a','rating',reread)).outcome],['replaces','unchanged']);
 assert.equal(history(file,'film:a').length,3);assert.equal(factRow(file,'film:a','rating').observation_id,reread.observationId);
 // a return to a value already in the list: the same observation id again is a new `changed` with its own occurrence
 // (a Diary reread is outside the id; here the same owner observation returns after another value)
 const none=await R(null,'2026-12-05T10:00:00.000Z','owner',{sourceRef:'n'});
 assert.equal((await write(env,'film:a','rating',none)).history,'changed');
 assert.equal(factRow(file,'film:a','rating').value,null,'explicit none is stored as a row with a NULL value');
 const tail=history(file,'film:a').at(-1);assert.equal(tail.value,null);assert.equal(tail.prev_value,3);assert.equal(tail.prev_present,1);
}
// a watched fact has no history (rating-only); an explicit false plus a rating keeps both
{
 const {file,env}=world();
 const f=await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'w'});
 const r=await R(4.5,'2026-12-02T10:00:00.000Z','letterboxd_diary',{sourceRef:'d',ingestedAt:'2026-12-02T12:00:00.000Z'});
 const wr=await write(env,'film:a','watched',f);assert.equal(wr.history,null);
 await write(env,'film:a','rating',r);
 assert.equal(factRow(file,'film:a','watched').value,0);assert.equal(factRow(file,'film:a','rating').value,4.5);
 const read=await readFilm(env,'film:a');
 assert.deepEqual(read.watched,{state:'known',value:false});assert.deepEqual(read.rating,{state:'known',value:4.5});
 assert.equal(read.consumed,true,'consumed by the rating');assert.equal(read.firstWatchCandidate,false);
 assert.equal(history(file,'film:a').length,1,'only the rating has history');
 // false alone is not consumed, and it is not a first-watch candidate either
 const other=await write(env,'film:b','watched',await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'w2'}));assert.equal(other.outcome,'new');
 const readB=await readFilm(env,'film:b');assert.equal(readB.consumed,false);assert.equal(readB.firstWatchCandidate,true);assert.deepEqual(readB.watched,{state:'known',value:false});
 assert.deepEqual(readB.rating,{state:'unknown'});
}

// ---- D  the effective state with a floor ----
{
 const {file,env}=world({films:['film:f1','film:f2','film:f3','film:f4']});
 // floor-only: no fact yet. Publication materializes the fact through the one writer, with history, and the floor row.
 const f1=await R(3.5,'2026-12-01T00:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-1'});
 const p1=await floor(env,'film:f1','rating',f1);
 assert.deepEqual([p1.outcome,p1.fact,p1.floor,p1.history],['new',true,true,'first_observed']);
 assert.equal(factRow(file,'film:f1','rating').observation_id,f1.observationId);assert.equal(floorRow(file,'film:f1','rating').observation_id,f1.observationId);
 assert.equal(floorRow(file,'film:f1','rating').source_ref,'scan-1','the scan id is kept as provenance');
 // a carry of a materialized floor is a no-op
 const gen=generation(file);
 assert.deepEqual([(await carryFloor(env,{filmId:'film:f1',kind:'rating'})).outcome,(await carryFloor(env,{filmId:'film:f1',kind:'rating'})).written],['unchanged',false]);
 assert.equal(generation(file),gen);
 // the same floor republished is the same observation: nothing changes
 assert.equal((await floor(env,'film:f1','rating',f1)).written,false);
 // a newer scan: newer than the fact, so the fact follows with a `changed` entry whose previous is the stored fact
 const f1b=await R(2,'2026-12-05T00:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-2'});
 const p2=await floor(env,'film:f1','rating',f1b);
 assert.deepEqual([p2.outcome,p2.history],['replaces','changed']);
 assert.equal(history(file,'film:f1').at(-1).prev_observation_id,f1.observationId);assert.equal(floorRow(file,'film:f1','rating').observation_id,f1b.observationId);
 // an older scan never replaces a newer floor
 assert.equal((await floor(env,'film:f1','rating',f1)).outcome,'older_floor');assert.equal(floorRow(file,'film:f1','rating').observation_id,f1b.observationId);
 // a write against the floor: an observation older than the floor writes nothing; a newer one changes the value and its history names the FLOOR (the effective state)
 const olderThanFloor=await R(5,'2026-12-04T00:00:00.000Z','owner',{sourceRef:'o-old'});
 assert.equal((await write(env,'film:f1','rating',olderThanFloor)).outcome,'older');
 const newer=await R(4,'2026-12-06T00:00:00.000Z','owner',{sourceRef:'o-new'});
 assert.equal((await write(env,'film:f1','rating',newer)).history,'changed');
 assert.equal(history(file,'film:f1').at(-1).prev_observation_id,f1b.observationId);
 // a floor that is OLDER than the stored fact: the fact is not replaced (it was decided against the stored fact only), the floor row is written, and the invariant fact >= floor holds
 const own=await R(1,'2026-12-10T00:00:00.000Z','owner',{sourceRef:'o-top'});
 await write(env,'film:f2','rating',own);
 const f2=await R(5,'2026-12-09T00:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-3'});
 const p3=await floor(env,'film:f2','rating',f2);
 assert.deepEqual([p3.outcome,p3.fact,p3.floor],['older',false,true]);
 assert.equal(factRow(file,'film:f2','rating').observation_id,own.observationId);
 // a null floor (watched in the films list, no rating): an explicit none, never the absence of a fact
 const f3=await R(null,'2026-12-01T00:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-1'});
 await floor(env,'film:f3','rating',f3);
 assert.equal(factRow(file,'film:f3','rating').value,null);assert.equal((await readFilm(env,'film:f3')).rating.state,'none');
 // the floor of `watched` alongside it
 await floor(env,'film:f3','watched',await W(true,'2026-12-01T00:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-1'}));
 assert.equal((await readFilm(env,'film:f3')).watched.value,true);
 // the invariant is enforced by the schema and counted by the parity checker
 assert.notEqual(run(file,"INSERT INTO personal_floor (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,updated_at) VALUES ('film:f4','rating',3,'2026-12-01T00:00:00.000Z','letterboxd_films_list','s','letterboxd:x','"+'a'.repeat(64)+"','2026-12-06T09:00:00.000Z')").status,0,'a floor needs the fact of its key');
 assert.deepEqual(await floorParity(env),{checked:4,missing:0,older:0,bad:[],next:null});
 // a floor-only state (a fact removed behind the schema's back, as a legacy import could leave it): the checker counts it and the carry repairs it through the one writer
 sql(file,"DELETE FROM personal_fact WHERE film_id='film:f3' AND kind='rating'");
 const parity=await floorParity(env);assert.equal(parity.missing,1);assert.deepEqual(parity.bad,[{filmId:'film:f3',kind:'rating',problem:'missing'}]);
 assert.equal((await readFilm(env,'film:f3')).rating.state,'unknown');
 const repaired=await carryFloor(env,{filmId:'film:f3',kind:'rating'});
 assert.deepEqual([repaired.outcome,repaired.fact,repaired.floor],['new',true,false]);
 assert.equal((await floorParity(env)).missing,0);assert.equal((await readFilm(env,'film:f3')).rating.state,'none');
 // an older fact than its floor is counted too
 sql(file,`UPDATE personal_fact SET observed_at='2026-01-01T00:00:00.000Z' WHERE film_id='film:f1' AND kind='rating'`);
 assert.equal((await floorParity(env)).older,1);
 // keyset paging of the checker
 const page=await floorParity(env,{limit:2});assert.equal(page.checked,2);assert.ok(page.next);
 const rest=await floorParity(env,{limit:100,after:page.next});assert.equal(page.checked+rest.checked,4);
 assert.deepEqual(await carryFloor(env,{filmId:'film:f4',kind:'rating'}),{outcome:'no_floor',written:false});
}

// ---- E  imports (previous provenance, repeated occurrence, rolled_back, idempotence) ----
{
 const {file,env}=world();
 const o1='1'.repeat(64),o2='2'.repeat(64);
 const base={observedAt:'2026-11-01T00:00:00.000Z',source:'letterboxd_export',sourceRef:'z',recordedAt:'2026-11-02T00:00:00.000Z'};
 const entries=[
  {kind:'first_observed',value:3,observationId:o1,...base},
  {kind:'changed',value:4,observationId:o2,...base,recordedAt:'2026-11-03T00:00:00.000Z',previous:{value:3,observedAt:base.observedAt,source:'letterboxd_export',observationId:o1}},
  // the same observation applied again later (a Diary reread returned to a value already in the list), and a historical reversal
  {kind:'changed',value:3,observationId:o1,...base,recordedAt:'2026-11-04T00:00:00.000Z',previous:{value:4,observedAt:base.observedAt,source:'letterboxd_export',observationId:o2}},
  {kind:'rolled_back',value:3,observationId:o1,...base,recordedAt:'2026-11-05T00:00:00.000Z',previous:{value:4,observedAt:base.observedAt,source:'letterboxd_export',observationId:o2}},
 ];
 const planned=planHistoryImport('film:a',entries);
 assert.deepEqual(planned.map(row=>row.eventId.split('|').slice(1).join('|').replace(/[0-9a-f]{64}/,'<id>')),['a|<id>|0','a|<id>|0','a|<id>|1','r|<id>|0']);
 assert.equal((await importRatingHistory(env,{filmId:'film:a',entries})).planned,4);
 const stored=history(file,'film:a');assert.equal(stored.length,4);
 assert.deepEqual(stored.map(e=>e.occurrence),[0,0,1,0]);assert.equal(stored[2].prev_observation_id,o2);assert.equal(stored[3].entry_kind,'rolled_back');
 // re-import is idempotent: the identity (origin, a|r, observation id, occurrence) already exists
 await importRatingHistory(env,{filmId:'film:a',entries});assert.equal(history(file,'film:a').length,4);
 // invalid entries are refused before any write
 assert.throws(()=>planHistoryImport('film:a',[{...entries[0],previous:entries[1].previous}]),/invalid_history/);
 assert.throws(()=>planHistoryImport('film:a',[{...entries[1],previous:undefined}]),/invalid_history/);
 assert.throws(()=>planHistoryImport('film:a',[{...entries[0],value:4.2}]),/invalid_history/);
 // the live writer continues the identity: the next observation of o1 would be occurrence 2 of origin film:a
 const live=await obs(KEY,'rating',5,'2026-12-01T00:00:00.000Z','owner',{sourceRef:'live'});
 await write(env,'film:a','rating',live);
 assert.equal(history(file,'film:a').length,5);
}

// ---- F  guards ----
{
 // AIR-915: default writes do not bump the legacy generation; an explicit leftover bump still does
 const {file,env}=world();
 assert.equal(generation(file),0);
 await write(env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'a'}));
 assert.equal(generation(file),0);
 await write(env,'film:b','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'b'}));
 assert.equal(generation(file),0);
 const leftover=world();
 await write(leftover.env,'film:a','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'a'}),{compatBump:true});
 assert.equal(generation(leftover.file),1);
}
{
 // a stale rev: a concurrent writer commits between our read and our batch. The guard refuses the batch, the retry decides again on the new effective state.
 const w=world();
 const mine=await R(4,'2026-12-01T10:00:00.000Z','letterboxd_film_page',{sourceRef:'mine'});
 const theirs=await R(2,'2026-12-03T10:00:00.000Z','owner',{sourceRef:'theirs'});
 await write(w.env,'film:a','rating',await R(1,'2026-11-01T10:00:00.000Z','letterboxd_export',{sourceRef:'base'}));
 let injected=false;
 const env={DB:d1Standin(w.file,{onBatch:async statements=>{
  if(!injected&&statements.some(item=>/personal_guard/.test(item.text))){
   injected=true;
   await write(w.env,'film:a','rating',theirs);   // the concurrent commit
  }
 }})};
 const out=await write(env,'film:a','rating',mine);
 assert.equal(out.outcome,'older','the retry decides on the new effective state: the concurrent owner write is newer');
 assert.equal(factRow(w.file,'film:a','rating').observation_id,theirs.observationId);
 assert.equal(history(w.file,'film:a').length,2,'no history of the refused attempt');
}
{
 // a moved floor: the scan floor changes under the writer; the guard names the floor observation, the retry sees the new effective state
 const w=world();
 const f1=await R(3,'2026-12-01T00:00:00.000Z','letterboxd_films_list',{sourceRef:'s1'});
 await floor(w.env,'film:a','rating',f1);
 const f2=await R(5,'2026-12-08T00:00:00.000Z','letterboxd_films_list',{sourceRef:'s2'});
 const mine=await R(2,'2026-12-05T00:00:00.000Z','owner',{sourceRef:'m'});   // newer than the first floor, older than the second
 let injected=false;
 const env={DB:d1Standin(w.file,{onBatch:async statements=>{if(!injected&&statements.some(item=>/personal_guard/.test(item.text))){injected=true;await floor(w.env,'film:a','rating',f2);}}})};
 const out=await write(env,'film:a','rating',mine);
 assert.equal(out.outcome,'older');assert.equal(factRow(w.file,'film:a','rating').observation_id,f2.observationId);
}
{
 // bounded retries: a writer that is beaten every time stops after the bound
 const w=world();
 const mine=await R(4,'2026-12-01T10:00:00.000Z','letterboxd_film_page',{sourceRef:'mine'});
 let n=0,attempts=0;
 const env={DB:d1Standin(w.file,{onBatch:async statements=>{
  if(statements.some(item=>/personal_guard/.test(item.text))){attempts++;n++;sql(w.file,`INSERT OR REPLACE INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES ('film:a','rating',1,'2020-01-01T00:00:00.000Z','letterboxd_export','c${n}','x',NULL,'${String(n).padStart(64,'0')}',NULL,${n},'2026-12-06T09:00:00.000Z')`);}
 }})};
 await rejects(write(env,'film:a','rating',mine),'write_contention');
 assert.equal(attempts,WRITE_ATTEMPTS);
}
{
 // a lost response: the batch commits, the answer is lost; the retry finds its own observation effective and reports a replay, with one history entry and one rev
 const w=world();
 const mine=await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'mine'});
 const inner=d1Standin(w.file);
 let lost=true;
 const db={prepare:sql=>inner.prepare(sql),async batch(list){const result=await inner.batch(list);if(lost&&list.some(item=>/personal_guard/.test(item.text))){lost=false;throw new Error('D1_ERROR: Network connection lost');}return result;}};
 const out=await write({DB:db},'film:a','rating',mine);
 assert.deepEqual([out.outcome,out.written,out.replay],['unchanged',false,true]);
 assert.equal(factRow(w.file,'film:a','rating').rev,1);assert.equal(history(w.file,'film:a').length,1);assert.equal(generation(w.file),0);
 // a failure that really lost the write is retried and committed
 const w2=world();const inner2=d1Standin(w2.file);let fail=true;
 const db2={prepare:sql=>inner2.prepare(sql),async batch(list){if(fail&&list.some(item=>/personal_guard/.test(item.text))){fail=false;throw new Error('D1_ERROR: Network connection lost');}return inner2.batch(list);}};
 const out2=await write({DB:db2},'film:a','rating',mine);
 assert.deepEqual([out2.outcome,out2.written],['new',true]);assert.equal(history(w2.file,'film:a').length,1);
 // a storage error that never clears is an unavailable error, not a silent success
 const dead={prepare:sql=>inner2.prepare(sql),async batch(list){if(list.some(item=>/personal_guard/.test(item.text)))throw new Error('D1_ERROR: Network connection lost');return inner2.batch(list);}};
 await rejects(write({DB:dead},'film:b','rating',mine),'personal_unavailable','write');
}
{
 // no partial write: an extra guard that fails refuses the whole batch (no fact, no history, no bump); a passing one rides along; only the exact shape is accepted
 const w=world();
 const o=await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'a'});
 await rejects(write(w.env,'film:a','rating',o,{guards:[stageAOpenStatement(2)],attempts:2}),'write_contention');
 assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,0);assert.equal(rows(w.file,'SELECT * FROM personal_rating_history').length,0);assert.equal(generation(w.file),0);
 assert.equal((await write(w.env,'film:a','rating',o,{guards:[stageAOpenStatement(1)]})).outcome,'new');
 await rejects(write(w.env,'film:b','rating',o,{guards:[['UPDATE personal_guard SET ok=CASE WHEN 1=1 THEN 1 ELSE 0 END WHERE id=1',[]]]}),'invalid_guard');
 await rejects(write(w.env,'film:b','rating',o,{guards:[["DELETE FROM personal_fact",[]]]}),'invalid_guard');
 await rejects(write(w.env,'film:b','rating',o,{guards:'x'}),'invalid_guard');
}
{
 // identity and input validation: Personal never mints a Film; every refusal happens before any write
 const w=world();
 const o=await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'a'});
 await rejects(write(w.env,'film:unknown','rating',o),'film_unknown');
 assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,0);assert.equal(rows(w.file,"SELECT id FROM film WHERE id='film:unknown'").length,0);
 await rejects(write(w.env,'tmdb-1','rating',o),'invalid_film_id');
 await rejects(write(w.env,'film:a','watchlist',o),'invalid_observation','kind');
 await rejects(write(w.env,'film:a','rating',{...o,value:4.2}),'invalid_observation','value');
 await rejects(write(w.env,'film:a','rating',{...o,value:5.5}),'invalid_observation','value');
 await rejects(write(w.env,'film:a','watched',{...(await W(true,'2026-12-01T10:00:00.000Z','owner')),value:null}),'invalid_observation','value');
 await rejects(write(w.env,'film:a','rating',{...o,observedAt:'yesterday'}),'invalid_observation','observedAt');
 await rejects(write(w.env,'film:a','rating',{...o,source:'guess'}),'invalid_observation','source');
 await rejects(write(w.env,'film:a','rating',{...o,observationId:'abc'}),'invalid_observation','observationId');
 await rejects(writeObservation(w.env,{filmId:'film:a',kind:'rating',observation:o,sourceKey:''}),'invalid_source_key');
 assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,0);
 // a failing constraint of the schema itself (a value the CHECK does not allow) cannot be stored whatever the module does
 assert.notEqual(run(w.file,"INSERT INTO personal_fact VALUES ('film:a','rating',4.2,'2026-12-01T10:00:00.000Z','owner',NULL,'x',NULL,'"+'a'.repeat(64)+"',NULL,1,'2026-12-06T09:00:00.000Z')").status,0);
 assert.notEqual(run(w.file,"INSERT INTO personal_fact VALUES ('film:a','watched',NULL,'2026-12-01T10:00:00.000Z','owner',NULL,'x',NULL,'"+'a'.repeat(64)+"',NULL,1,'2026-12-06T09:00:00.000Z')").status,0);
}
console.log('personal-facts-writer: ok');
