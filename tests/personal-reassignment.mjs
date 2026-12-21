// AIR-836 (ADR 0246 decision 11, node I1): the audited ownership change of Personal rows (merge and split), OFFLINE and INERT, on the REAL migration chain plus the STAGED Personal schema. Covered:
//  A  provenance is immutable and append-only; the holder changes only with a ledger item (schema triggers)
//  B  merge: rows move with the ledger, the retained comparator picks the winner of a collision and the loser is kept whole in `personal_displaced`, history keeps its origin
//  C  merge refusals: stage not open, stale rows (guard), reused id, the same Film
//  D  split: restores exactly the ledger's items; a post-merge write of the survivor is kept; a post-merge write that belongs to the moved Film is `needs_owner` and changes nothing
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {world,obs,clock,rows,one,sql,run,factRow,floorRow,history,generation,markerSql,claimSql} from './personal-facts-support.mjs';
import {writeObservation,publishFloor,floorParity,readFilm,recordLineage,recordSourceObservation,settleSourceObservation,PersonalFactsError} from '../src/personal-facts.js';
import {mergePersonalRows,splitPersonalRows} from '../src/personal-reassignment.js';

const tick=clock();
const rejects=async(promise,code,detail)=>{await assert.rejects(promise,error=>{assert.ok(error instanceof PersonalFactsError,String(error));assert.equal(error.code,code);if(detail!==undefined)assert.equal(error.detail,detail);return true;});};
const write=(env,filmId,kind,observation,sourceKey)=>writeObservation(env,{filmId,kind,observation,sourceKey,now:tick});
const floor=(env,filmId,kind,observation,sourceKey)=>publishFloor(env,{filmId,kind,observation,sourceKey,now:tick});
const R=(key,value,at,source,extra)=>obs(key,'rating',value,at,source,extra);
const W=(key,value,at,source,extra)=>obs(key,'watched',value,at,source,extra);

// Everything Personal holds, in a stable order, as plain rows. `updated_at` is the only column a move or a restore may legitimately rewrite.
const TABLES={personal_fact:'film_id,kind',personal_floor:'film_id,kind',personal_rating_history:'event_id',personal_lineage:'legacy_key',personal_source_observation:'source_key,kind,observation_id'};
const dump=(file,{stamps=false}={})=>Object.fromEntries(Object.entries(TABLES).map(([table,order])=>[table,rows(file,`SELECT * FROM ${table} ORDER BY ${order}`).map(row=>{if(stamps)return row;const {updated_at,...rest}=row;return rest;})]));

// F1 (the film that is merged away) and F2 (the survivor). F1 owns: a rating with two history entries, a watched fact, a floor, a lineage key and an attributed observation.
async function scenario({survivorRating=null}={}){
 const w=world({films:['film:one','film:two']});
 sql(w.file,claimSql('film:one','letterboxd','lidOne'));
 const r1=await R('lb-lidOne',3,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'a'}),r2=await R('lb-lidOne',4.5,'2026-12-02T10:00:00.000Z','owner',{sourceRef:'b'});
 await write(w.env,'film:one','rating',r1,'letterboxd:lidOne');await write(w.env,'film:one','rating',r2,'letterboxd:lidOne');
 await write(w.env,'film:one','watched',await W('lb-lidOne',true,'2026-12-02T10:00:00.000Z','owner',{sourceRef:'w'}),'letterboxd:lidOne');
 await floor(w.env,'film:one','rating',await R('lb-lidOne',4,'2026-12-01T00:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-1'}),'letterboxd:lidOne');
 await recordLineage(w.env,{legacyKey:'lb-lidOne',filmId:'film:one',manifestId:'m',now:tick});
 const seen=await R('lb-lidOne',2,'2026-12-03T10:00:00.000Z','letterboxd_export',{sourceRef:'x'});
 await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidOne',kind:'rating',observation:seen,claim:{scheme:'letterboxd',value:'lidOne'},now:tick});
 await settleSourceObservation(w.env,{sourceKey:'letterboxd:lidOne',kind:'rating',observationId:seen.observationId,status:'attributed',filmId:'film:one'});
 if(survivorRating)await write(w.env,'film:two','rating',survivorRating,'letterboxd:lidTwo');
 return {...w,r1,r2};
}

// ---- A  provenance ----
{
 const {file}=await scenario();
 const event=one(file,"SELECT event_id FROM personal_rating_history WHERE film_id='film:one' ORDER BY recorded_at LIMIT 1").event_id;
 for(const column of ['value=1','observed_at=\'2026-01-01T00:00:00.000Z\'','source=\'letterboxd_export\'','source_ref=\'z\'','recorded_at=\'2026-01-01T00:00:00.000Z\'','occurrence=5','origin_film_id=\'film:two\'','entry_kind=\'changed\'','prev_present=1','observation_id=\''+'c'.repeat(64)+'\'']){
  const r=run(file,`UPDATE personal_rating_history SET ${column} WHERE event_id='${event}'`);
  assert.notEqual(r.status,0,column);assert.match(r.stderr,/personal_history_provenance_immutable|CHECK constraint failed/,column);
 }
 // the holder cannot change without a ledger item that names this event and both Films
 let r=run(file,`UPDATE personal_rating_history SET film_id='film:two' WHERE event_id='${event}'`);
 assert.notEqual(r.status,0);assert.match(r.stderr,/personal_history_holder_needs_ledger/);
 sql(file,"INSERT INTO personal_reassignment (reassignment_id,kind,from_film_id,to_film_id,reverses,state,created_at) VALUES ('rA','merge','film:two','film:one',NULL,'applied','2026-12-06T09:00:00.000Z');"
  +`INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES ('rA','history','${event}',NULL,NULL);`);
 r=run(file,`UPDATE personal_rating_history SET film_id='film:two' WHERE event_id='${event}'`);
 assert.notEqual(r.status,0,'a ledger that names the wrong direction does not authorize the move');
 sql(file,"INSERT INTO personal_reassignment (reassignment_id,kind,from_film_id,to_film_id,reverses,state,created_at) VALUES ('rB','merge','film:one','film:two',NULL,'applied','2026-12-06T09:00:00.000Z');"
  +`INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES ('rB','history','${event}',NULL,NULL);`);
 sql(file,`UPDATE personal_rating_history SET film_id='film:two' WHERE event_id='${event}'`);
 assert.deepEqual(one(file,`SELECT origin_film_id,film_id FROM personal_rating_history WHERE event_id='${event}'`),{origin_film_id:'film:one',film_id:'film:two'},'the holder moved, the origin did not');
 // append-only
 r=run(file,`DELETE FROM personal_rating_history WHERE event_id='${event}'`);assert.notEqual(r.status,0);assert.match(r.stderr,/personal_history_append_only/);
 // the ledger is shaped: a split names the merge it reverses, a merge does not, and a Film cannot be reassigned to itself
 for(const bad of ["'x1','split','film:one','film:two',NULL,'applied'","'x2','merge','film:one','film:two','rB','applied'","'x3','merge','film:one','film:one',NULL,'applied'","'x4','merge','film:one','film:two',NULL,'bogus'"]){
  assert.notEqual(run(file,`INSERT INTO personal_reassignment VALUES (${bad},'2026-12-06T09:00:00.000Z')`).status,0,bad);
 }
}

// ---- B  merge ----
{
 const w=await scenario();
 const pre=dump(w.file);
 const preGen=generation(w.file);
 const out=await mergePersonalRows(w.env,{reassignmentId:'m1',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 assert.deepEqual([out.outcome,out.moved,out.displaced,out.history,out.lineage,out.observations],['merged',2,0,2,1,1]);
 // nothing is left at the film that was merged away; everything is at the survivor, with its provenance
 assert.deepEqual(rows(w.file,"SELECT * FROM personal_fact WHERE film_id='film:one'"),[]);assert.deepEqual(rows(w.file,"SELECT * FROM personal_floor WHERE film_id='film:one'"),[]);
 assert.deepEqual(rows(w.file,"SELECT * FROM personal_lineage WHERE film_id='film:one'"),[]);
 assert.equal(factRow(w.file,'film:two','rating').value,4.5);assert.equal(factRow(w.file,'film:two','rating').rev,2,'the rev travels with the fact');
 assert.equal(factRow(w.file,'film:two','rating').observation_id,w.r2.observationId);assert.equal(factRow(w.file,'film:two','watched').value,1);
 assert.equal(floorRow(w.file,'film:two','rating').source_ref,'scan-1');
 assert.deepEqual(one(w.file,"SELECT film_id FROM personal_lineage WHERE legacy_key='lb-lidOne'"),{film_id:'film:two'});
 assert.deepEqual(one(w.file,"SELECT status,film_id FROM personal_source_observation WHERE source_key='letterboxd:lidOne'"),{status:'attributed',film_id:'film:two'});
 const moved=history(w.file,'film:two');assert.equal(moved.length,2);assert.ok(moved.every(e=>e.origin_film_id==='film:one'),'history keeps its origin and content');
 assert.deepEqual(moved.map(e=>[e.entry_kind,e.value,e.prev_value]),[['first_observed',3,null],['changed',4.5,3]]);
 // the ledger: the merge, one item per moved row with the resulting rev and a snapshot, no displaced row
 assert.deepEqual(one(w.file,"SELECT kind,from_film_id,to_film_id,state FROM personal_reassignment WHERE reassignment_id='m1'"),{kind:'merge',from_film_id:'film:one',to_film_id:'film:two',state:'applied'});
 const items=rows(w.file,"SELECT item_kind,item_key,moved_rev FROM personal_reassignment_item WHERE reassignment_id='m1' ORDER BY item_kind,item_key");
 assert.deepEqual(items.filter(i=>i.item_kind==='fact'),[{item_kind:'fact',item_key:'rating',moved_rev:2},{item_kind:'fact',item_key:'watched',moved_rev:1}]);
 assert.equal(items.filter(i=>i.item_kind==='history').length,2);assert.equal(items.filter(i=>i.item_kind==='lineage').length,1);assert.equal(items.filter(i=>i.item_kind==='source_observation').length,1);assert.equal(items.filter(i=>i.item_kind==='floor').length,1);
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_displaced').n,0);
 assert.equal(generation(w.file),preGen,'AIR-915: a merge does not bump the legacy generation');
 // the reader sees the survivor's facts, and the merged-away Film has none
 const survivor=await readFilm(w.env,'film:two'),gone=await readFilm(w.env,'film:one');
 assert.deepEqual([survivor.rating,survivor.watched,survivor.consumed],[{state:'known',value:4.5},{state:'known',value:true},true]);
 assert.deepEqual([gone.rating,gone.watched],[{state:'unknown'},{state:'unknown'}]);
 void pre;
}
// a collision: the retained comparator picks the winner, the loser is kept whole and nothing is discarded
{
 // the survivor's rating is OLDER than the merged-away film's: the moved row wins and the survivor's is displaced
 const older=await R('lb-lidTwo',1,'2026-11-01T10:00:00.000Z','owner',{sourceRef:'old'});
 const w=await scenario({survivorRating:older});
 const survivorRow=factRow(w.file,'film:two','rating');
 const out=await mergePersonalRows(w.env,{reassignmentId:'m2',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 assert.deepEqual([out.moved,out.displaced],[2,1]);
 assert.equal(factRow(w.file,'film:two','rating').observation_id,w.r2.observationId);
 assert.equal(factRow(w.file,'film:two','rating').rev,Math.max(2,survivorRow.rev)+1,'the survivor row is never rewound: the rev rises past both');
 const displaced=rows(w.file,"SELECT item_kind,item_key,film_id,row_json FROM personal_displaced WHERE reassignment_id='m2'");
 assert.equal(displaced.length,1);assert.deepEqual([displaced[0].item_kind,displaced[0].item_key,displaced[0].film_id],['fact','rating','film:two']);
 assert.deepEqual(JSON.parse(displaced[0].row_json),survivorRow,'the displaced row is kept whole');
}
{
 // the survivor's rating is NEWER: it stays, and the merged-away film's own row is displaced (not discarded)
 const newer=await R('lb-lidTwo',2,'2026-12-20T10:00:00.000Z','owner',{sourceRef:'new'});
 const w=await scenario({survivorRating:newer});
 const out=await mergePersonalRows(w.env,{reassignmentId:'m3',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 assert.deepEqual([out.moved,out.displaced],[1,1],'the watched fact moves, the rating is displaced');
 assert.equal(factRow(w.file,'film:two','rating').observation_id,newer.observationId);
 const displaced=rows(w.file,"SELECT item_key,film_id,row_json FROM personal_displaced WHERE reassignment_id='m3'");
 assert.deepEqual([displaced[0].item_key,displaced[0].film_id,JSON.parse(displaced[0].row_json).observation_id],['rating','film:one',w.r2.observationId]);
 // a floor that wins and a fact that wins are decided independently: the invariant fact >= floor holds at the survivor
 const f=floorRow(w.file,'film:two','rating');assert.equal(f.source_ref,'scan-1');
}

// ---- C  refusals ----
{
 const w=await scenario();
 const before=dump(w.file,{stamps:true}),gen=generation(w.file);
 await rejects(mergePersonalRows(w.env,{reassignmentId:'c1',fromFilmId:'film:one',toFilmId:'film:one'}),'invalid_film_id');
 await rejects(mergePersonalRows(w.env,{reassignmentId:'',fromFilmId:'film:one',toFilmId:'film:two'}),'invalid_reassignment_id');
 await rejects(mergePersonalRows(w.env,{reassignmentId:'c1',fromFilmId:'film:one',toFilmId:'film:nowhere'}),'film_unknown');
 // a stale read: a writer commits between the read and the batch; the guard refuses the whole merge, nothing moves
 let injected=false;
 const env={DB:d1Standin(w.file,{onBatch:async statements=>{if(!injected&&statements.some(item=>/personal_guard/.test(item.text))){injected=true;await write(w.env,'film:one','rating',await R('lb-lidOne',2,'2026-12-09T10:00:00.000Z','owner',{sourceRef:'late'}),'letterboxd:lidOne');}}})};
 await rejects(mergePersonalRows(env,{reassignmentId:'c2',fromFilmId:'film:one',toFilmId:'film:two'}),'write_contention');
 assert.equal(rows(w.file,"SELECT * FROM personal_reassignment").length,0,'no ledger row of a refused merge');
 assert.equal(rows(w.file,"SELECT * FROM personal_fact WHERE film_id='film:two'").length,0);
 void before;void gen;
 // a reused id is refused and changes nothing more
 await mergePersonalRows(w.env,{reassignmentId:'c3',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 const afterMerge=dump(w.file,{stamps:true});
 await rejects(mergePersonalRows(w.env,{reassignmentId:'c3',fromFilmId:'film:two',toFilmId:'film:one'}),'reassignment_exists','c3');
 assert.deepEqual(dump(w.file,{stamps:true}),afterMerge);
 // the stage is the authority: a merge needs it open at its flip generation
 const closed=await scenario();sql(closed.file,"UPDATE personal_stage SET state='held',generation=2 WHERE stage='A'");
 await rejects(mergePersonalRows(closed.env,{reassignmentId:'c4',fromFilmId:'film:one',toFilmId:'film:two'}),'stage_not_open','held');
 assert.equal(rows(closed.file,"SELECT * FROM personal_fact WHERE film_id='film:two'").length,0);
}

// ---- D  split ----
{
 // no post-merge write: the split restores exactly what the merge moved, row for row
 const w=await scenario();
 const pre=dump(w.file);
 await mergePersonalRows(w.env,{reassignmentId:'s1',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 assert.notDeepEqual(dump(w.file),pre);
 const out=await splitPersonalRows(w.env,{reassignmentId:'s1-split',reverses:'s1',now:tick});
 assert.deepEqual([out.outcome,out.keptPostMergeWrites],['split',[]]);
 assert.deepEqual(dump(w.file),pre,'every Personal row is back, identical but for its update stamp');
 assert.deepEqual(one(w.file,"SELECT state FROM personal_reassignment WHERE reassignment_id='s1'"),{state:'reversed'});
 assert.deepEqual(one(w.file,"SELECT kind,from_film_id,to_film_id,reverses,state FROM personal_reassignment WHERE reassignment_id='s1-split'"),{kind:'split',from_film_id:'film:two',to_film_id:'film:one',reverses:'s1',state:'applied'});
 assert.ok(history(w.file,'film:one').every(e=>e.origin_film_id==='film:one'));
 // a merge is reversed once
 await rejects(splitPersonalRows(w.env,{reassignmentId:'s1-again',reverses:'s1'}),'reassignment_reversed','s1');
 await rejects(splitPersonalRows(w.env,{reassignmentId:'s1-x',reverses:'nope'}),'reassignment_unknown','nope');
 await rejects(splitPersonalRows(w.env,{reassignmentId:'s1-split',reverses:'s1-x'}),'reassignment_unknown');
}
{
 // a collision is restored too: the survivor's displaced row returns, the moved row goes home
 const older=await R('lb-lidTwo',1,'2026-11-01T10:00:00.000Z','owner',{sourceRef:'old'});
 const w=await scenario({survivorRating:older});
 const pre=dump(w.file);
 await mergePersonalRows(w.env,{reassignmentId:'s2',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 await splitPersonalRows(w.env,{reassignmentId:'s2-split',reverses:'s2',now:tick});
 assert.deepEqual(dump(w.file),pre);
 // and the other direction (the survivor's row won): the displaced row of the merged-away film returns
 const newer=await R('lb-lidTwo',2,'2026-12-20T10:00:00.000Z','owner',{sourceRef:'new'});
 const v=await scenario({survivorRating:newer});
 const preV=dump(v.file);
 await mergePersonalRows(v.env,{reassignmentId:'s3',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 await splitPersonalRows(v.env,{reassignmentId:'s3-split',reverses:'s3',now:tick});
 assert.deepEqual(dump(v.file),preV);
}
{
 // a post-merge write of the SURVIVOR (a source identity that is its own) is kept; the other Film's rows return
 const w=await scenario();
 await mergePersonalRows(w.env,{reassignmentId:'s4',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 const own=await R('lb-lidTwo',2,'2026-12-25T10:00:00.000Z','owner',{sourceRef:'later'});
 await write(w.env,'film:two','rating',own,'letterboxd:lidTwo');           // a rating from the survivor's own identity, after the merge
 const out=await splitPersonalRows(w.env,{reassignmentId:'s4-split',reverses:'s4',now:tick});
 assert.deepEqual(out.keptPostMergeWrites,['fact:rating']);
 assert.equal(factRow(w.file,'film:two','rating').observation_id,own.observationId,'the later write of the surviving Film is kept');
 assert.equal(factRow(w.file,'film:one','rating').observation_id,w.r2.observationId,'the other Film gets its own row back');
 assert.equal(factRow(w.file,'film:one','watched').value,1);assert.equal(rows(w.file,"SELECT * FROM personal_fact WHERE film_id='film:two' AND kind='watched'").length,0);
 // history: the events the merge moved go home; the post-merge event stays with the survivor, with its own origin
 assert.deepEqual(history(w.file,'film:one').map(e=>e.origin_film_id),['film:one','film:one']);
 const kept=history(w.file,'film:two');assert.equal(kept.length,1);assert.equal(kept[0].origin_film_id,'film:two');assert.equal(kept[0].observation_id,own.observationId);
 assert.equal(kept[0].prev_observation_id,w.r2.observationId,'its previous names what was effective at the survivor then');
}
{
 // a post-merge write whose source identity belongs to the MOVED Film is not guessed: the whole split is refused and nothing changes
 const w=await scenario();
 await mergePersonalRows(w.env,{reassignmentId:'s5',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 const theirs=await R('lb-lidOne',5,'2026-12-26T10:00:00.000Z','owner',{sourceRef:'ambiguous'});
 await write(w.env,'film:two','rating',theirs,'letterboxd:lidOne');           // the moved Film's identity writes into the survivor after the merge
 const snapshot=dump(w.file,{stamps:true}),gen=generation(w.file);
 await rejects(splitPersonalRows(w.env,{reassignmentId:'s5-split',reverses:'s5',now:tick}),'needs_owner','fact:rating');
 assert.deepEqual(dump(w.file,{stamps:true}),snapshot,'a refused split changes nothing');
 assert.equal(generation(w.file),gen);assert.equal(rows(w.file,"SELECT * FROM personal_reassignment WHERE reassignment_id='s5-split'").length,0);
 assert.deepEqual(one(w.file,"SELECT state FROM personal_reassignment WHERE reassignment_id='s5'"),{state:'applied'});
 // the same rule for a lineage key: its identity is the moved Film's even without a stored fact of that source
 const lineage=await scenario();
 await mergePersonalRows(lineage.env,{reassignmentId:'s6',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 sql(lineage.file,"DELETE FROM personal_fact WHERE film_id='film:two' AND kind='watched'");
 await write(lineage.env,'film:two','watched',await W('lb-lidOne',true,'2026-12-27T10:00:00.000Z','owner',{sourceRef:'w2'}),'letterboxd:lidOne');
 await rejects(splitPersonalRows(lineage.env,{reassignmentId:'s6-split',reverses:'s6'}),'needs_owner','fact:watched');
}
{
 // a split needs the stage open too, and a stale survivor (rows moved between read and batch) refuses the whole split
 const w=await scenario();
 await mergePersonalRows(w.env,{reassignmentId:'s7',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 let injected=false;
 const env={DB:d1Standin(w.file,{onBatch:async statements=>{if(!injected&&statements.some(item=>/personal_guard/.test(item.text))){injected=true;await write(w.env,'film:two','rating',await R('lb-lidTwo',1,'2026-12-30T10:00:00.000Z','owner',{sourceRef:'race'}),'letterboxd:lidTwo');}}})};
 await rejects(splitPersonalRows(env,{reassignmentId:'s7-split',reverses:'s7'}),'write_contention');
 assert.equal(rows(w.file,"SELECT * FROM personal_reassignment WHERE reassignment_id='s7-split'").length,0);
 sql(w.file,"UPDATE personal_stage SET state='closed',generation=0,flip_generation=NULL WHERE stage='A'");
 await rejects(splitPersonalRows(w.env,{reassignmentId:'s7-split2',reverses:'s7'}),'stage_not_open','closed');
}
// ---- E  review findings (exact guards, fact/floor pair, kinds absent at merge) ----
const parity=async file=>{const out=await floorParity({DB:d1Standin(file)});assert.deepEqual([out.missing,out.older],[0,0],JSON.stringify(out.bad));};
{
 // P1.1: a floor published at the source between the read and the batch changes neither the fact rev nor any count; the exact guard still refuses, nothing moves, the new floor survives
 const w=await scenario();
 let injected=false;
 const env={DB:d1Standin(w.file,{onBatch:async statements=>{if(!injected&&statements.some(item=>/personal_guard/.test(item.text))){injected=true;await floor(w.env,'film:one','rating',await R('lb-lidOne',3.5,'2026-12-01T12:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-2'}),'letterboxd:lidOne');}}})};
 await rejects(mergePersonalRows(env,{reassignmentId:'e1',fromFilmId:'film:one',toFilmId:'film:two'}),'write_contention');
 assert.ok(injected);
 assert.equal(floorRow(w.file,'film:one','rating').source_ref,'scan-2','the newly published floor is preserved');
 assert.equal(rows(w.file,"SELECT * FROM personal_reassignment").length,0);assert.equal(rows(w.file,"SELECT * FROM personal_floor WHERE film_id='film:two'").length,0);
 // the same race against a split
 const v=await scenario();
 await mergePersonalRows(v.env,{reassignmentId:'e2',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 let again=false;
 const splitEnv={DB:d1Standin(v.file,{onBatch:async statements=>{if(!again&&statements.some(item=>/personal_guard/.test(item.text))){again=true;await floor(v.env,'film:two','rating',await R('lb-lidOne',3.5,'2026-12-01T12:00:00.000Z','letterboxd_films_list',{sourceRef:'scan-3'}),'letterboxd:lidOne');}}})};
 await rejects(splitPersonalRows(splitEnv,{reassignmentId:'e2-split',reverses:'e2'}),'write_contention');
 assert.ok(again);assert.equal(floorRow(v.file,'film:two','rating').source_ref,'scan-3');assert.equal(rows(v.file,"SELECT * FROM personal_reassignment WHERE reassignment_id='e2-split'").length,0);
}
{
 // P1.2: the survivor's own floor advances after the merge; the split must not restore an older fact under a newer floor
 const older=await R('lb-lidTwo',1,'2026-11-01T10:00:00.000Z','owner',{sourceRef:'old'});
 const w=await scenario({survivorRating:older});
 await mergePersonalRows(w.env,{reassignmentId:'e3',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 await floor(w.env,'film:two','rating',await R('lb-lidTwo',3,'2026-12-01T12:00:00.000Z','letterboxd_films_list',{sourceRef:'own-scan'}),'letterboxd:lidTwo');
 const out=await splitPersonalRows(w.env,{reassignmentId:'e3-split',reverses:'e3',now:tick});
 assert.deepEqual(out.reconciled,['rating']);
 await parity(w.file);
 assert.deepEqual((await readFilm(w.env,'film:two')).rating,{state:'known',value:3},'the newer floor is materialized, not discarded');
 assert.equal(floorRow(w.file,'film:two','rating').source_ref,'own-scan');
 assert.equal((await readFilm(w.env,'film:one')).rating.value,4.5);
 const replaced=rows(w.file,"SELECT row_json FROM personal_displaced WHERE reassignment_id='e3-split'");assert.equal(replaced.length,1);assert.equal(JSON.parse(replaced[0].row_json).observation_id,older.observationId,'the older fact is kept whole');
 const own=history(w.file,'film:two').filter(e=>e.origin_film_id==='film:two');assert.equal(own.at(-1).value,3);assert.equal(own.at(-1).prev_observation_id,older.observationId);
 // a survivor that had NO fact before the merge: no floor is left without a fact
 const bare=await scenario();
 await mergePersonalRows(bare.env,{reassignmentId:'e4',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
 await floor(bare.env,'film:two','rating',await R('lb-lidTwo',3,'2026-12-01T12:00:00.000Z','letterboxd_films_list',{sourceRef:'own-scan'}),'letterboxd:lidTwo');
 await splitPersonalRows(bare.env,{reassignmentId:'e4-split',reverses:'e4',now:tick});
 await parity(bare.file);
 assert.deepEqual((await readFilm(bare.env,'film:two')).rating,{state:'known',value:3});assert.equal(factRow(bare.file,'film:two','rating').rev,1);
 assert.equal(one(bare.file,'SELECT COUNT(*) AS n FROM personal_displaced WHERE reassignment_id=\'e4-split\'').n,0);
}
{
 // P1.3: a kind the merge did not move (no row at merge) is checked against the moved identity too
 const make=async()=>{const w=await scenario();sql(w.file,"DELETE FROM personal_fact WHERE film_id='film:one' AND kind='watched'");await mergePersonalRows(w.env,{reassignmentId:'e5',fromFilmId:'film:one',toFilmId:'film:two',now:tick});return w;};
 const w=await make();
 await write(w.env,'film:two','watched',await W('lb-lidOne',true,'2026-12-27T10:00:00.000Z','owner',{sourceRef:'w3'}),'letterboxd:lidOne');
 const snapshot=dump(w.file,{stamps:true}),gen=generation(w.file);
 await rejects(splitPersonalRows(w.env,{reassignmentId:'e5-split',reverses:'e5'}),'needs_owner','fact:watched');
 assert.deepEqual(dump(w.file,{stamps:true}),snapshot);assert.equal(generation(w.file),gen);
 // a survivor-owned new kind is legitimate and stays
 const v=await make();
 await write(v.env,'film:two','watched',await W('lb-lidTwo',true,'2026-12-27T10:00:00.000Z','owner',{sourceRef:'w4'}),'letterboxd:lidTwo');
 await splitPersonalRows(v.env,{reassignmentId:'e5-split',reverses:'e5',now:tick});
 assert.equal(factRow(v.file,'film:two','watched').value,1);assert.equal(factRow(v.file,'film:one','rating').observation_id,v.r2.observationId);
 await parity(v.file);
}
{
 // residual P1.3: an older attributed observation of another alias (no lineage row, not the current fact) is moved by the merge and is identity evidence too
 const make=async()=>{
  const w=await scenario();
  const aliasObservation=await R('lb-lidAlias',1,'2026-11-15T10:00:00.000Z','letterboxd_export',{sourceRef:'alias'});
  await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidAlias',kind:'rating',observation:aliasObservation,claim:{scheme:'letterboxd',value:'lidAlias'},now:tick});
  await settleSourceObservation(w.env,{sourceKey:'letterboxd:lidAlias',kind:'rating',observationId:aliasObservation.observationId,status:'attributed',filmId:'film:one'});
  sql(w.file,"DELETE FROM personal_fact WHERE film_id='film:one' AND kind='watched'");
  await mergePersonalRows(w.env,{reassignmentId:'e6',fromFilmId:'film:one',toFilmId:'film:two',now:tick});
  return w;
 };
 assert.equal(one((await make()).file,"SELECT COUNT(*) AS n FROM personal_lineage WHERE legacy_key='lb-lidAlias'").n,0,'the alias has no lineage row');
 const w=await make();
 await write(w.env,'film:two','watched',await W('lb-lidAlias',true,'2026-12-28T10:00:00.000Z','owner',{sourceRef:'w5'}),'letterboxd:lidAlias');
 const snapshot=dump(w.file,{stamps:true}),gen=generation(w.file);
 await rejects(splitPersonalRows(w.env,{reassignmentId:'e6-split',reverses:'e6'}),'needs_owner','fact:watched');
 assert.deepEqual(dump(w.file,{stamps:true}),snapshot);assert.equal(generation(w.file),gen);
 // the survivor's own identity stays legitimate
 const v=await make();
 await write(v.env,'film:two','watched',await W('lb-lidTwo',true,'2026-12-28T10:00:00.000Z','owner',{sourceRef:'w6'}),'letterboxd:lidTwo');
 await splitPersonalRows(v.env,{reassignmentId:'e6-split',reverses:'e6',now:tick});
 assert.equal(factRow(v.file,'film:two','watched').value,1);await parity(v.file);
}
console.log('personal-reassignment: ok');
