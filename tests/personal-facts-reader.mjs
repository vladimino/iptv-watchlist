// AIR-836 (ADR 0246 node I1): the ONE typed Personal reader, the source observation and lineage writers, and the DORMANCY proof, OFFLINE and INERT. Synthetic data on the REAL migration chain plus the STAGED Personal
// schema. Covered:
//  A  complete-empty is a first-watch CANDIDATE (never watched=false), unknown never reads as new, explicit none / false / known are each reported as such, `consumed` is presentation only
//  B  coverage is never inferred from a missing row: partial (open pending observation), conflict, complete again after attribution, untrusted or closed observations do not count; unavailable (typed reasons) hides the facts
//  C  indexed point, batch and keyset reads: no table scan of a Personal table, bounded sets, typed refusals, a read writes nothing
//  D  source observations and lineage
//  E  dormancy: nothing imports the modules, the Worker bundle holds none of them, the chain, the schema version and the legacy authority are untouched
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {d1Standin} from './d1-standin.mjs';
import {world,before,after,obs,clock,rows,one,sql,plan,markerSql,claimSql,STAGED_SQL} from './personal-facts-support.mjs';
import {writeObservation,publishFloor,readFilm,readFilms,readPage,deriveFilm,recordSourceObservation,settleSourceObservation,recordLineage,lineageOf,PersonalFactsError,READ_MAX_FILMS} from '../src/personal-facts.js';
import {workerBundle} from './worker-bundle.mjs';

const KEY='lb-x',SRC='letterboxd:x';
const tick=clock();
const write=(env,filmId,kind,observation,extra={})=>writeObservation(env,{filmId,kind,observation,sourceKey:SRC,now:tick,...extra});
const rejects=async(promise,code,detail)=>{await assert.rejects(promise,error=>{assert.ok(error instanceof PersonalFactsError,String(error));assert.equal(error.code,code);if(detail!==undefined)assert.equal(error.detail,detail);return true;});};
const R=(value,at,source,extra)=>obs(KEY,'rating',value,at,source,extra);
const W=(value,at,source,extra)=>obs(KEY,'watched',value,at,source,extra);
const claim=(scheme,value)=>({scheme,value});

// ---- A  the three values ----
{
 const w=world({films:['film:none','film:rated','film:seen','film:false','film:nonerating','film:both']});
 await write(w.env,'film:rated','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'1'}));
 await write(w.env,'film:seen','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'2'}));
 await write(w.env,'film:false','watched',await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'3'}));
 await write(w.env,'film:nonerating','rating',await R(null,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'4'}));
 await write(w.env,'film:both','watched',await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'5'}));
 await write(w.env,'film:both','rating',await R(3.5,'2026-12-01T10:00:00.000Z','letterboxd_diary',{sourceRef:'6',ingestedAt:'2026-12-02T10:00:00.000Z'}));
 const [none,rated,seen,falseOnly,noneRating,both]=await readFilms(w.env,['film:none','film:rated','film:seen','film:false','film:nonerating','film:both']);
 // a complete read without a fact: a first-watch candidate, and NOT watched=false and NOT a rating
 assert.deepEqual(none,{filmId:'film:none',watched:{state:'unknown'},rating:{state:'unknown'},consumed:false,firstWatchCandidate:true,coverage:{state:'complete'},history:{state:'partial',reason:'history_migration_pending'}});
 // a known rating is consumed, and it never makes watched=true
 assert.deepEqual([rated.watched,rated.rating,rated.consumed,rated.firstWatchCandidate],[{state:'unknown'},{state:'known',value:4},true,false]);
 // verified watched=true is consumed
 assert.deepEqual([seen.watched,seen.consumed,seen.firstWatchCandidate],[{state:'known',value:true},true,false]);
 // an explicit false alone: reported as false, not consumed, and NOT reliably new (the owner said so)
 assert.deepEqual([falseOnly.watched,falseOnly.consumed],[{state:'known',value:false},false]);
 assert.equal(falseOnly.firstWatchCandidate,true,'a complete read without a consuming fact is a candidate; the explicit false stays visible so a consumer can tell');
 // an explicit none rating is none, not unknown, and not consumed
 assert.deepEqual([noneRating.rating,noneRating.consumed],[{state:'none'},false]);
 // an explicit false plus a rating keeps both facts
 assert.deepEqual([both.watched,both.rating,both.consumed],[{state:'known',value:false},{state:'known',value:3.5},true]);
 // the typed values are never raw booleans: "unknown" cannot be mistaken for false by a truthiness test
 assert.equal(typeof none.watched,'object');assert.ok(none.watched.value===undefined);
 // the pure derivation is exported for the consumers (I2): the same answer as the reader's
 assert.deepEqual(deriveFilm('film:x',{watched:{value:1}},{state:'partial',reason:'open_source_observation'},{state:'complete'}).firstWatchCandidate,false);
 // order and duplicates: one answer per distinct requested Film, in request order
 const again=await readFilms(w.env,['film:seen','film:none','film:seen']);
 assert.deepEqual(again.map(r=>r.filmId),['film:seen','film:none']);
 assert.deepEqual(await readFilms(w.env,[]),[]);
}

// ---- B  coverage ----
{
 const w=world({films:['film:a','film:b','film:c']});
 sql(w.file,claimSql('film:a','letterboxd','lidA')+claimSql('film:a','tmdb','11')+claimSql('film:b','letterboxd','lidB')+claimSql('film:c','tmdb','33',{trusted:0})+claimSql('film:c','letterboxd','lidC',{trusted:1,conflicting:1}));
 const pending=await R(4,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'x1'});
 assert.equal((await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidA',kind:'rating',observation:pending,claim:claim('letterboxd','lidA'),now:tick})).outcome,'recorded');
 let [a,b]=await readFilms(w.env,['film:a','film:b']);
 // an open pending observation that names a verified external id of the Film: partial, never new
 assert.deepEqual([a.coverage,a.firstWatchCandidate,a.consumed],[{state:'partial',reason:'open_source_observation'},false,false]);
 assert.deepEqual(b.coverage,{state:'complete'},'another Film is unaffected');
 // the same observation is evidence, never a fact: nothing was written to the facts
 assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,0);
 // a partial Film still exposes the facts it has: a proven fact is reliable even when coverage is partial
 await write(w.env,'film:a','watched',await W(true,'2026-12-02T10:00:00.000Z','owner',{sourceRef:'w'}));
 a=await readFilm(w.env,'film:a');assert.deepEqual([a.watched,a.consumed,a.coverage.state],[{state:'known',value:true},true,'partial']);
 // a conflict wins over a pending observation of the same Film (by another of its ids)
 const conflicting=await R(2,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'x2'});
 await recordSourceObservation(w.env,{sourceKey:'tmdb:11',kind:'rating',observation:conflicting,claim:claim('tmdb','11'),now:tick});
 await settleSourceObservation(w.env,{sourceKey:'tmdb:11',kind:'rating',observationId:conflicting.observationId,status:'conflict',reason:'two values for one source record'});
 a=await readFilm(w.env,'film:a');assert.deepEqual([a.coverage,a.firstWatchCandidate],[{state:'conflict',reason:'source_conflict'},false]);
 // an untrusted or conflicting claim of the Film is not a verified external id: observations naming it do not count
 const stray=await R(5,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'x3'});
 await recordSourceObservation(w.env,{sourceKey:'tmdb:33',kind:'rating',observation:stray,claim:claim('tmdb','33'),now:tick});
 await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidC',kind:'rating',observation:stray,claim:claim('letterboxd','lidC'),now:tick});
 assert.deepEqual((await readFilm(w.env,'film:c')).coverage,{state:'complete'});
 // closing the observations (attributed, duplicate, excluded) returns the Film to complete
 await settleSourceObservation(w.env,{sourceKey:'letterboxd:lidA',kind:'rating',observationId:pending.observationId,status:'attributed',filmId:'film:a'});
 await settleSourceObservation(w.env,{sourceKey:'tmdb:11',kind:'rating',observationId:conflicting.observationId,from:'conflict',status:'excluded',reason:'owner excluded it'});
 assert.deepEqual((await readFilm(w.env,'film:a')).coverage,{state:'complete'});
 // the status change is a compare-and-swap on the status that was read; a closed one cannot be settled again
 await rejects(settleSourceObservation(w.env,{sourceKey:'letterboxd:lidA',kind:'rating',observationId:pending.observationId,status:'duplicate'}),'observation_moved');
 await rejects(settleSourceObservation(w.env,{sourceKey:'letterboxd:lidA',kind:'rating',observationId:pending.observationId,status:'attributed'}),'invalid_film_id');
 await rejects(settleSourceObservation(w.env,{sourceKey:'x',kind:'rating',observationId:'0'.repeat(64),status:'conflict'}),'invalid_status','reason');
 await rejects(settleSourceObservation(w.env,{sourceKey:'x',kind:'rating',observationId:'0'.repeat(64),status:'excluded',filmId:'film:a',reason:'r'}),'invalid_status');
 // attribution is EVIDENCE only: the fact is written by the fact writer, and the attributed row names the Film
 const row=one(w.file,`SELECT status,film_id FROM personal_source_observation WHERE source_key='letterboxd:lidA'`);assert.deepEqual(row,{status:'attributed',film_id:'film:a'});
 assert.deepEqual(rows(w.file,'SELECT kind FROM personal_fact').map(r=>r.kind),['watched']);
}
{
 // unavailable: typed reasons, and the fact rows are NOT exposed (one authority at a time)
 const fact=async(filmFile,env)=>{await write(env,'film:a','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'w'}));};
 const cases=[['absent',null,'stage_not_open'],['closed',{state:'closed',generation:0,flip:null},'stage_not_open'],['held',{state:'held',generation:2,flip:1},'stage_not_open'],['moved',{state:'open',generation:3,flip:1},'marker_generation_mismatch']];
 for(const [label,marker,reason] of cases){
  const w=world({films:['film:a']});
  await fact(w.file,w.env);
  sql(w.file,"DELETE FROM personal_stage WHERE stage='A';"+(marker?markerSql('A',marker):''));
  const r=await readFilm(w.env,'film:a');
  assert.deepEqual([r.coverage,r.watched,r.rating,r.consumed,r.firstWatchCandidate],[{state:'unavailable',reason},{state:'unknown'},{state:'unknown'},false,false],label);
  assert.equal(rows(w.file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n,1,'the rows are there; the reader does not serve them');
 }
 // the schema is absent: the proven inert state, typed
 const bare=world({template:before,ratingsD1:false,films:['film:a']});
 const r=await readFilm({DB:d1Standin(bare.file)},'film:a');
 assert.deepEqual([r.coverage,r.firstWatchCandidate],[{state:'unavailable',reason:'schema_absent'},false]);
 assert.deepEqual((await readPage({DB:d1Standin(bare.file)})),{films:[],next:null,unavailable:'schema_absent'});
 // the Diary stage opens the history coverage
 const b=world({films:['film:a'],stageB:true});
 assert.deepEqual((await readFilm(b.env,'film:a')).history,{state:'complete'});
 sql(b.file,"UPDATE personal_stage SET state='held',generation=2 WHERE stage='B'");
 assert.deepEqual((await readFilm(b.env,'film:a')).history,{state:'partial',reason:'history_migration_pending'});
 // any other storage failure is a typed refusal, never an answer
 const broken=world({films:['film:a']});
 const env={DB:d1Standin(broken.file,{rewrite:text=>/FROM personal_fact WHERE film_id IN/.test(text)?'SELECT broken(':text})};
 await rejects(readFilm(env,'film:a'),'personal_unavailable','read');
}

// ---- C  indexed point, batch and keyset reads ----
{
 const ids=Array.from({length:7},(_,i)=>'film:p'+i);
 const w=world({films:ids});
 for(const [i,id] of ids.entries()){await write(w.env,id,'rating',await R(1+(i%5),'2026-12-01T10:00:00.000Z','owner',{sourceRef:'r'+i}));}
 sql(w.file,claimSql('film:p0','letterboxd','l0')+claimSql('film:p1','tmdb','1'));
 await recordSourceObservation(w.env,{sourceKey:'letterboxd:l0',kind:'rating',observation:await R(3,'2026-12-02T10:00:00.000Z','letterboxd_export',{sourceRef:'o'}),claim:claim('letterboxd','l0'),now:tick});
 // every statement of a read is captured and planned on the real database
 const seen=[];
 const stats={read:0,written:0};
 const env={DB:d1Standin(w.file,{rowStats:stats,onQuery:text=>{seen.push(text);},onBatch:statements=>{for(const item of statements)seen.push(item.text);}})};
 const before=rows(w.file,'SELECT (SELECT COUNT(*) FROM personal_fact) AS f,(SELECT COUNT(*) FROM personal_rating_history) AS h,(SELECT generation FROM ratings_domain_authority WHERE id=1) AS g')[0];
 const batch=await readFilms(env,ids);
 assert.equal(batch.length,7);assert.deepEqual(batch.filter(r=>r.coverage.state==='partial').map(r=>r.filmId),['film:p0']);
 const point=await readFilm(env,'film:p3');assert.equal(point.rating.state,'known');
 const page1=await readPage(env,{limit:3});assert.deepEqual(page1.films.map(r=>r.filmId),['film:p0','film:p1','film:p2']);assert.equal(page1.next,'film:p2');
 const page2=await readPage(env,{after:page1.next,limit:3});assert.deepEqual(page2.films.map(r=>r.filmId),['film:p3','film:p4','film:p5']);
 const page3=await readPage(env,{after:page2.next,limit:3});assert.deepEqual([page3.films.map(r=>r.filmId),page3.next],[['film:p6'],null]);
 assert.equal(stats.written,0,'a read writes nothing');
 assert.deepEqual(rows(w.file,'SELECT (SELECT COUNT(*) FROM personal_fact) AS f,(SELECT COUNT(*) FROM personal_rating_history) AS h,(SELECT generation FROM ratings_domain_authority WHERE id=1) AS g')[0],before);
 const reads=seen.filter(text=>/FROM (personal_|film_external_id)/.test(text));assert.ok(reads.length>=3);
 for(const text of [...new Set(reads)]){
  const steps=plan(w.file,text);
  const scans=steps.filter(line=>/^SCAN /.test(line)&&!/json_each|CO-ROUTINE|subquery/i.test(line));
  assert.deepEqual(scans,[],'no table scan in: '+text.slice(0,70)+' -> '+steps.join(' | '));
 }
 // the Personal tables are reached by their keys
 const factsPlan=plan(w.file,reads.find(t=>/FROM personal_fact WHERE film_id IN/.test(t))).join(' | ');
 assert.match(factsPlan,/SEARCH personal_fact USING (INDEX|PRIMARY KEY|COVERING INDEX) /);
 const openPlan=plan(w.file,reads.find(t=>/personal_source_observation/.test(t))).join(' | ');
 assert.match(openPlan,/personal_source_observation_open|sqlite_autoindex_personal_source_observation/);
 // bounds are typed refusals; a larger candidate set pages by keyset
 await rejects(readFilms(w.env,Array.from({length:READ_MAX_FILMS+1},(_,i)=>'film:x'+i)),'batch_too_large');
 await rejects(readFilms(w.env,['not-a-film']),'invalid_film_id');
 await rejects(readFilms(w.env,'film:a'),'invalid_film_id');
 await rejects(readPage(w.env,{after:'x'}),'invalid_film_id');
 assert.equal((await readFilms(w.env,Array.from({length:READ_MAX_FILMS},(_,i)=>'film:y'+i))).length,READ_MAX_FILMS,'the bound itself is served (one JSON parameter, not one parameter per Film)');
 assert.deepEqual((await readPage(w.env,{limit:1000})).films.length,7);
}

// ---- D  source observations and lineage ----
{
 const w=world({films:['film:a','film:b']});
 const o=await R(4,'2026-12-01T10:00:00.000Z','letterboxd_diary',{sourceRef:'d',ingestedAt:'2026-12-02T10:00:00.000Z'});
 assert.deepEqual(await recordSourceObservation(w.env,{sourceKey:'letterboxd:q',kind:'rating',observation:o,claim:claim('letterboxd','q'),manifestId:'m1',now:tick}),{outcome:'recorded',status:'pending',written:true});
 assert.deepEqual(await recordSourceObservation(w.env,{sourceKey:'letterboxd:q',kind:'rating',observation:o,claim:claim('letterboxd','q'),now:tick}),{outcome:'duplicate',status:'pending',written:false});
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_source_observation').n,1);
 assert.equal(one(w.file,'SELECT ingested_at FROM personal_source_observation').ingested_at,'2026-12-02T10:00:00.000Z');
 await rejects(recordSourceObservation(w.env,{sourceKey:'letterboxd:q',kind:'rating',observation:o,claim:{scheme:'imdb',value:'tt1'},now:tick}),'invalid_claim');
 await rejects(recordSourceObservation(w.env,{sourceKey:'',kind:'rating',observation:o,claim:claim('letterboxd','q')}),'invalid_source_key');
 // lineage: a legacy key maps to one Film; a second Film for the same key is a conflict, never a silent move
 assert.deepEqual(await recordLineage(w.env,{legacyKey:'tmdb-603',filmId:'film:a',manifestId:'m1',now:tick}),{outcome:'recorded',written:true});
 assert.deepEqual(await recordLineage(w.env,{legacyKey:'tmdb-603',filmId:'film:a'}),{outcome:'unchanged',written:false});
 await rejects(recordLineage(w.env,{legacyKey:'tmdb-603',filmId:'film:b'}),'lineage_conflict','film:a');
 await recordLineage(w.env,{legacyKey:'lb-abc_1',filmId:'film:b',now:tick});
 await rejects(recordLineage(w.env,{legacyKey:'tmdb-0',filmId:'film:a'}),'invalid_lineage');
 await rejects(recordLineage(w.env,{legacyKey:'film:a',filmId:'film:a'}),'invalid_lineage');
 await rejects(recordLineage(w.env,{legacyKey:'tmdb-9',filmId:'film:zzz'}),'film_unknown');
 assert.deepEqual(await lineageOf(w.env,['tmdb-603','lb-abc_1','tmdb-1']),{'tmdb-603':'film:a','lb-abc_1':'film:b'});
 assert.deepEqual(await lineageOf(w.env,[]),{});
 // the schema keeps the rest: an attributed observation names a Film, an open one does not, a conflict names its reason
 const base="INSERT INTO personal_source_observation (source_key,kind,observation_id,claimed_scheme,claimed_value,status,reason,film_id,manifest_id,value,observed_at,source,source_ref,ingested_at,recorded_at) VALUES ('s','rating','"+'b'.repeat(64)+"','tmdb','1',";
 const tail=",NULL,4,'2026-12-01T10:00:00.000Z','owner',NULL,NULL,'2026-12-06T09:00:00.000Z')";
 for(const bad of ["'attributed',NULL,NULL,NULL"+tail,"'pending',NULL,'film:a',NULL"+tail,"'conflict',NULL,NULL,NULL"+tail]){
  const r=spawnSync('sqlite3',[w.file],{input:'PRAGMA foreign_keys=ON;\n'+base+bad+';',encoding:'utf8'});
  assert.notEqual(r.status,0,bad.slice(0,30));
 }
}

// ---- E  dormancy ----
{
 // nothing imports the modules: not the Worker, not another source file, not the build
 for(const file of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&!/^personal-/.test(name)&&name!=='letterboxd-archive-job.js')){ // AIR-1078 (ADR 0292): the archive import job uses the set-based fact writer
  assert.ok(!/personal-facts|personal-reassignment/.test(fs.readFileSync('src/'+file,'utf8')),file+' does not import the Personal modules');
 }
 for(const file of ['scripts/bundle-scope.mjs','src/worker.js'])assert.ok(!/personal-facts|personal-reassignment|personal_fact|personal_stage/.test(fs.readFileSync(file,'utf8')),file);
 assert.match(fs.readFileSync('build.mjs','utf8'),/personal-facts\.js/);
 // the REAL Worker bundle holds none of the Personal fact objects or code. One deliberate exception since AIR-840: the
 // legacy slice fence in ratings-d1 names `personal_stage` (its catalogue probe and in-batch guard); it reads no Personal
 // fact and activates nothing, and the fence text below is pinned to that one statement shape.
 const WB=workerBundle();
 const bundle=fs.readFileSync(WB.index,'utf8');
 for(const name of ['personal_reassignment','personal_displaced','personal_reassignment_item','mergePersonalRows','splitPersonalRows'])assert.ok(!bundle.includes(name),'the bundle does not contain '+name);
 assert.ok(bundle.includes('const PersonalStageA='),'the Stage A route is in the bundle');
 assert.ok(bundle.includes("UPDATE ratings_domain_cas SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage=? AND flip_generation IS NOT NULL) THEN 1 ELSE 0 END WHERE id=1"),'the bundle carries only the slice fence statement for personal_stage');
 // the retained comparator is still in the bundle exactly where it was (the module reads it, it does not copy or move it)
 assert.ok(bundle.includes('function compareObservations(a,b)')&&bundle.includes('function applyObservation(record,fact,incoming'));
 assert.deepEqual(fs.readdirSync('migrations').filter(name=>/personal/i.test(name)).sort(),['0073_personal_facts_g1_candidate.sql','0089_personal_sync_run_working.sql','0090_personal_import_chunk_candidates.sql','0093_personal_stage_c_fields.sql'],'the numbered Personal migrations are G1 plus the Stage C carriers 0089, 0090 and 0093');
 // the staged apply raises no schema version and reserves no number; it touches no existing authority
 assert.deepEqual(one(after,'SELECT version FROM schema_contract WHERE id=1'),one(before,'SELECT version FROM schema_contract WHERE id=1'));
 assert.ok(!/schema_contract|ratings_document|ratings_view/.test(STAGED_SQL.replace(/--.*$/gm,'')),'the staged SQL names no existing authority table');
 assert.deepEqual(rows(after,'SELECT mode,cutover,generation FROM ratings_domain_authority'),rows(before,'SELECT mode,cutover,generation FROM ratings_domain_authority'));
 const objects=name=>rows(name,"SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'personal_%' AND name NOT LIKE 'sqlite_%' ORDER BY type,name");
 assert.deepEqual(objects(after),objects(before),'the staged file adds only personal_* objects and changes no existing object');
 // the reader of a world at the legacy authority still answers from the legacy authority only: the Personal tables are empty and the reader refuses them
 const w=world({stageA:false});
 sql(w.file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('lidA','lb-lidA',1,4,NULL,1,'2026-12-06T09:00:00.000Z')");
 assert.equal((await readFilm(w.env,'film:a')).coverage.state,'unavailable','legacy rows are never read as Personal facts');
}
console.log('personal-facts-reader: ok');
