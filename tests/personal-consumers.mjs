// AIR-837 (ADR 0246 node I2, decisions 5 and 7): the consumer layer over the typed Personal read — authority routing, the
// shared terms (typed read + listing evidence), and the per-surface adapters (Finds exclusion, Film Page fields,
// enrichment-view attach, footer counts, diagnostics disposition). OFFLINE and INERT on the REAL migration chain plus the
// STAGED Personal and listing-evidence schemas. Covered:
//  A  routing: schema/marker absent or never flipped -> legacy (old paths untouched); open at the flip generation -> d1;
//     flipped but moved/held -> typed unavailable, never a legacy fallback
//  B  terms: complete-empty / explicit false / explicit none are first-watch candidates; rated, watched=true and
//     false+rating are consumed; pending/conflict/unresolved/bad keys are unproved (excluded, reported); a listed film is
//     excluded by evidence alone; an unsealed or lagged evidence set refuses the whole batch (never an empty set)
//  C  adapters: Film Page typed fields replace only the Personal fields and hide facts when unavailable; the enrichment
//     attach leaves other fields and the inputs untouched and marks unresolved entries unavailable; footer counts only
//     proved candidates with the caller's prediction bucket; diagnostics is three-valued (unknown is not unrated)
//  D  dormancy: nothing imports the module, the Worker bundle holds none of it, live surfaces are untouched
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {world,before,obs,clock,sql,rows,one,claimSql,markerSql,STAMP} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';
import {writeObservation,recordSourceObservation,settleSourceObservation,readFilm} from '../src/personal-facts.js';
import {readPersonalConsumerAuthority,readPersonalConsumerTerms,consumerBucket,consumerConsumed,findsPersonalExclusions,readFindsPersonalExclusions,personalFieldsOf,applyFilmPagePersonal,personalViewEntry,attachPersonalToEntries,footerPersonalCounts,readFooterPersonalCounts,diagnosticsRatingDisposition,stageAuthority} from '../src/personal-consumers.js';

const tick=clock();
const R=(value,at,source,extra)=>obs('lb-x','rating',value,at,source,extra);
const W=(value,at,source,extra)=>obs('lb-x','watched',value,at,source,extra);
const write=(env,filmId,kind,observation)=>writeObservation(env,{filmId,kind,observation,sourceKey:'letterboxd:x',now:tick});
const LISTING_STAGED=fs.readFileSync('migrations/staged/watchlist-listing-evidence.sql','utf8');
// Seal the listing evidence in this world at generation 1 (the Stage A flip generation the support world opens), with the
// given evidence rows present. `capturedThrough` defaults to the pointer version (sealed and current); a lagged pointer or
// a generation-2 seal are built by the caller variants below. The pointer only moves through its own fenced transitions
// (version +1 and revision +1 per update), stepped from the seeded version 0.
function sealListing(w,{evidence=[],pointerVersion=1,capturedThrough=null,sealedGeneration=1}={}){
 const through=capturedThrough??pointerVersion;
 let steps='';
 for(let v=1;v<=pointerVersion;v++)
  steps+=`UPDATE watchlist_current SET version=version+1,revision=revision+1,snapshot_id='snap${v}',list_sha256='${'a'.repeat(64)}',film_count=0,updated_at='${STAMP}' WHERE id=1;\n`;
 sql(w.file,LISTING_STAGED+steps
  +`INSERT INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) VALUES (1,'capture',${sealedGeneration-1},${through},'${STAMP}');`
  +(evidence.length?`INSERT INTO watchlist_listing_evidence (source_key,witness_kind,witnessed_at,source_ref) VALUES ${evidence.map(key=>`('${key}','ledger',NULL,'fixture')`).join(',')};`:'')
  +`UPDATE watchlist_listing_capability SET mode='sealed',generation=${sealedGeneration},updated_at='${STAMP}' WHERE id=1;`);
}
const item=(key,filmId,sourceKeys=[])=>({key,filmId,sourceKeys});

// ---- A  routing ----
{
 assert.deepEqual(stageAuthority(null),{authority:'legacy'});
 assert.deepEqual(stageAuthority({state:'open',generation:1,flip_generation:null}),{authority:'legacy'});
 assert.deepEqual(stageAuthority({state:'held',generation:0,flip_generation:null}),{authority:'legacy'});
 assert.deepEqual(stageAuthority({state:'open',generation:1,flip_generation:1}),{authority:'d1',generation:1});
 assert.deepEqual(stageAuthority({state:'open',generation:3,flip_generation:1}),{authority:'unavailable',reason:'marker_generation_mismatch'});
 assert.deepEqual(stageAuthority({state:'held',generation:2,flip_generation:1}),{authority:'unavailable',reason:'stage_not_open'});

 const bare=world({template:before,ratingsD1:false,films:['film:a']});
 assert.deepEqual(await readPersonalConsumerAuthority(bare.env),{authority:'legacy'},'no staged schema: the proven inert state is legacy');
 assert.deepEqual(await readPersonalConsumerTerms(bare.env,[item('k','film:a',['tmdb:777'])]),{state:'legacy'});

 const unflipped=world({films:['film:a'],stageA:false});
 assert.deepEqual(await readPersonalConsumerAuthority(unflipped.env),{authority:'legacy'},'marker absent: legacy');
 sql(unflipped.file,markerSql('A',{state:'held',generation:0,flip:null}));
 assert.deepEqual(await readPersonalConsumerAuthority(unflipped.env),{authority:'legacy'},'never flipped: legacy whatever the held state');

 const moved=world({films:['film:a']});
 sql(moved.file,"DELETE FROM personal_stage WHERE stage='A';"+markerSql('A',{state:'open',generation:3,flip:1}));
 assert.deepEqual(await readPersonalConsumerTerms(moved.env,[item('k','film:a')]),{state:'unavailable',reason:'marker_generation_mismatch'},'flipped and moved: fail closed, never legacy');

 const held=world({films:['film:a']});
 sql(held.file,"DELETE FROM personal_stage WHERE stage='A';"+markerSql('A',{state:'held',generation:2,flip:1}));
 assert.deepEqual(await readPersonalConsumerAuthority(held.env),{authority:'unavailable',reason:'stage_not_open'});
}

// ---- B  terms and the Finds exclusion ----
{
 const w=world({films:['film:empty','film:seen','film:rated','film:false','film:falsedrated','film:none','film:pending','film:conflict','film:listed']});
 sealListing(w,{evidence:['tmdb:777','letterboxd:lidU']});
 await write(w.env,'film:seen','watched',await W(true,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'1'}));
 await write(w.env,'film:rated','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'2'}));
 await write(w.env,'film:false','watched',await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'3'}));
 await write(w.env,'film:falsedrated','watched',await W(false,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'4'}));
 await write(w.env,'film:falsedrated','rating',await R(3.5,'2026-12-01T10:00:00.000Z','letterboxd_diary',{sourceRef:'5',ingestedAt:'2026-12-02T10:00:00.000Z'}));
 await write(w.env,'film:none','rating',await R(null,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'6'}));
 sql(w.file,claimSql('film:pending','letterboxd','lidP')+claimSql('film:conflict','tmdb','55'));
 const pending=await R(5,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'p'});
 await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidP',kind:'rating',observation:pending,claim:{scheme:'letterboxd',value:'lidP'},now:tick});
 await write(w.env,'film:conflict','rating',await R(2,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'8'}));
 const conflicting=await R(4.5,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'c'});
 await recordSourceObservation(w.env,{sourceKey:'tmdb:55',kind:'rating',observation:conflicting,claim:{scheme:'tmdb',value:'55'},now:tick});
 await settleSourceObservation(w.env,{sourceKey:'tmdb:55',kind:'rating',observationId:conflicting.observationId,status:'conflict',reason:'two values for one source record'});
 const items=[
  item('empty','film:empty',['tmdb:100']),
  item('seen','film:seen',['tmdb:101']),
  item('rated','film:rated',['tmdb:102']),
  item('false','film:false',['tmdb:103']),
  item('falsedrated','film:falsedrated',['tmdb:104']),
  item('none','film:none',['tmdb:105']),
  item('pending','film:pending',['letterboxd:lidP']),
  item('conflict','film:conflict',['tmdb:55']),
  item('listed','film:listed',['tmdb:777']),
  item('unresolved',null,['letterboxd:lidU']),
  item('badkeys','film:empty',['bogus']),
 ];
 const authored=await readPersonalConsumerTerms(w.env,items);
 assert.equal(authored.state,'ok');
 assert.equal(authored.generation,1);
 // buckets: complete-empty, explicit false and explicit none are candidates; consumed needs complete coverage too
 assert.equal(consumerBucket(authored.terms.get('empty').read),'new');
 assert.equal(consumerBucket(authored.terms.get('false').read),'new','explicit false is reported as false, not consumed — and still a candidate under complete coverage');
 assert.equal(consumerBucket(authored.terms.get('none').read),'new');
 assert.deepEqual([authored.terms.get('false').read.watched,authored.terms.get('none').read.rating],[{state:'known',value:false},{state:'none'}]);
 assert.equal(consumerBucket(authored.terms.get('seen').read),'rewatch');
 assert.equal(consumerBucket(authored.terms.get('falsedrated').read),'rewatch','explicit false plus a known rating keeps both facts and is consumed');
 assert.equal(consumerConsumed(authored.terms.get('falsedrated').read),true);
 assert.equal(consumerBucket(authored.terms.get('pending').read),'none','partial is in neither bucket');
 assert.equal(consumerBucket(authored.terms.get('conflict').read),'none','a known rating under conflict coverage is still not offered (the open observation can supersede it)');
 assert.equal(authored.terms.get('listed').listed,true);
 assert.equal(authored.terms.get('unresolved').listed,true,'evidence is by raw key, with no Film behind it');
 assert.equal(authored.terms.get('unresolved').read.coverage.reason,'identity_unresolved');
 assert.equal(authored.terms.get('badkeys').listedUnknown,true);
 const finds=findsPersonalExclusions(authored);
 assert.deepEqual([...finds.excluded].sort(),['badkeys','conflict','falsedrated','listed','pending','rated','seen','unresolved']);
 assert.deepEqual([...finds.unproved].sort(),['badkeys','conflict','pending','unresolved'],'proved exclusions (consumed, listed) are not unproved');
 assert.deepEqual(await readFindsPersonalExclusions(w.env,items),finds);
 // a duplicate addressed key and a malformed item never widen the batch
 const again=await readPersonalConsumerTerms(w.env,[item('empty','film:empty',['tmdb:100']),item('empty','film:rated',['tmdb:102']),null,{filmId:'film:seen'}]);
 assert.equal(again.terms.size,1);
 assert.equal(again.terms.get('empty').read.filmId,'film:empty','the first addressing of a key stands');
 await assert.rejects(readPersonalConsumerTerms(w.env,'nope'),/invalid_items/);

 // an unsealed evidence set refuses the whole batch — never an empty evidence set
 const unsealed=world({films:['film:a']});
 sql(unsealed.file,LISTING_STAGED);
 assert.deepEqual((await readPersonalConsumerTerms(unsealed.env,[item('k','film:a',['tmdb:777'])])).state,'unavailable');
 const lagged=world({films:['film:a']});
 sealListing(lagged,{pointerVersion:2,capturedThrough:1});
 const laggedResult=await readPersonalConsumerTerms(lagged.env,[item('k','film:a',['tmdb:777'])]);
 assert.deepEqual([laggedResult.state,laggedResult.reason],['unavailable','lagged']);
 const wrongGeneration=world({films:['film:a']});
 sealListing(wrongGeneration,{sealedGeneration:2});
 assert.deepEqual((await readPersonalConsumerTerms(wrongGeneration.env,[item('k','film:a',['tmdb:777'])])).reason,'generation_mismatch','the pin is the Stage A flip generation');
 // no keys to look up: no evidence read at all, and the listed term is unproved rather than not-listed
 const keyless=await readPersonalConsumerTerms(wrongGeneration.env,[item('k','film:a',[])]);
 assert.equal(keyless.state,'ok');
 assert.equal(keyless.terms.get('k').listedUnknown,true);
}

// ---- C  Film Page fields, enrichment attach, footer, diagnostics ----
{
 const w=world({films:['film:rated','film:empty','film:none','film:pending']});
 await write(w.env,'film:rated','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'1'}));
 await write(w.env,'film:none','rating',await R(null,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'2'}));
 sql(w.file,claimSql('film:pending','letterboxd','lidP'));
 const pending=await R(5,'2026-12-01T10:00:00.000Z','letterboxd_export',{sourceRef:'p'});
 await recordSourceObservation(w.env,{sourceKey:'letterboxd:lidP',kind:'rating',observation:pending,claim:{scheme:'letterboxd',value:'lidP'},now:tick});
 const [rated,empty,none,pend]=await Promise.all(['film:rated','film:empty','film:none','film:pending'].map(id=>readFilm(w.env,id)));
 assert.deepEqual(personalFieldsOf(rated),{watched:'unknown',rating:{state:'known',value:4},consumed:true,firstWatchCandidate:false,coverage:{state:'complete'},history:{state:'partial',reason:'history_migration_pending'}});
 assert.deepEqual(personalFieldsOf(empty).watched,'unknown','missing watched is the string unknown, never boolean false');
 assert.deepEqual(personalFieldsOf(none).rating,{state:'none'});
 const page={id:'tmdb_42',tmdbId:'42',title:'Film',actualRating:1.5,watched:true,prediction:{predictedRating:4.4},shows:[{start:1}]};
 const applied=applyFilmPagePersonal(page,rated);
 assert.deepEqual([applied.watched,applied.rating,applied.actualRating,applied.consumed],['unknown',{state:'known',value:4},4,true]);
 assert.deepEqual([applied.prediction,applied.shows,applied.title],[page.prediction,page.shows,page.title],'non-Personal fields are preserved untouched');
 assert.equal(page.watched,true,'the input page is not mutated');
 // unavailable hides the facts on the page too
 const closed=world({films:['film:a']});
 await write(closed.env,'film:a','rating',await R(5,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'1'}));
 sql(closed.file,"DELETE FROM personal_stage WHERE stage='A';");
 const hidden=applyFilmPagePersonal(page,await readFilm(closed.env,'film:a'));
 assert.deepEqual([hidden.watched,hidden.rating,hidden.actualRating,hidden.coverage.state],['unknown',{state:'unknown'},null,'unavailable']);

 const entries={a:{actualRating:4,prediction:{predictedRating:4.4}},b:{actualRating:null}};
 const beforeEntries=JSON.stringify(entries);
 const attached=attachPersonalToEntries(entries,new Map([['a',rated]]));
 assert.deepEqual(attached.a.personal,personalViewEntry(rated));
 assert.equal(attached.a.actualRating,4,'the attach adds one field and keeps the entry');
 assert.deepEqual(attached.b.personal.coverage,{state:'unavailable',reason:'identity_unresolved'},'an unaddressed entry is unproved, never a legacy null pair');
 assert.equal(JSON.stringify(entries),beforeEntries,'inputs are not mutated');

 const term=read=>({read,listed:false,listedUnknown:false});
 assert.deepEqual(footerPersonalCounts([
  {term:term(empty),predictionBucket:'45plus'},
  {term:term(none),predictionBucket:'40to44'},
  {term:term(rated),predictionBucket:'45plus'},
  {term:{...term(empty),listed:true},predictionBucket:'45plus'},
  {term:{...term(empty),listedUnknown:true},predictionBucket:'40to44'},
  {term:term(pend),predictionBucket:'45plus'},
  {term:term(empty),predictionBucket:null},
 ]),{state:'ok',rating40to44:1,rating45plus:1});

 sealListing(w,{});
 const counts=await readFooterPersonalCounts(w.env,[
  {address:item('empty','film:empty',['tmdb:100']),predictionBucket:'45plus'},
  {address:item('rated','film:rated',['tmdb:101']),predictionBucket:'45plus'},
 ]);
 assert.deepEqual(counts,{state:'ok',rating40to44:0,rating45plus:1});
 assert.deepEqual(await readFooterPersonalCounts(world({template:before,ratingsD1:false,films:['film:a']}).env,[{address:item('k','film:a',['tmdb:1']),predictionBucket:'45plus'}]),{state:'legacy'});
 // diagnostics: unknown is not unrated
 assert.deepEqual(diagnosticsRatingDisposition(rated),{disposition:'rated',ratingState:'known',coverageState:'complete'});
 assert.deepEqual(diagnosticsRatingDisposition(none).disposition,'unrated');
 assert.deepEqual(diagnosticsRatingDisposition(empty).disposition,'unrated','proved absence under complete coverage is the unrated cohort');
 assert.deepEqual(diagnosticsRatingDisposition(pend),{disposition:'unknown',ratingState:'unknown',coverageState:'partial'});
}

// ---- B2  review P1.1/P1.2: a hold between chunks refuses the batch; attach derives the shadows ----
{
 const films=Array.from({length:505},(_,i)=>'film:f'+i);
 const w=world({films});
 let batches=0;
 const hooked={DB:d1Standin(w.file,{onBatch:async()=>{
  if(++batches===2)sql(w.file,"UPDATE personal_stage SET state='held',generation=2 WHERE stage='A';");
 }})};
 const items=films.map((filmId,i)=>item('k'+i,filmId,[]));
 const refused=await readPersonalConsumerTerms(hooked,items);
 assert.deepEqual([refused.state,refused.reason],['unavailable','stage_not_open'],'a hold after the first 500-Film chunk refuses the whole batch — the earlier chunk is never returned ok');
 const control=world({films});
 const ok=await readPersonalConsumerTerms(control.env,items);
 assert.equal(ok.state,'ok','the same batch answers ok while the marker stands');
 assert.equal(ok.terms.size,505);
 // stale legacy fields beside a typed read never survive the attach (complete-empty, known, unresolved)
 const emptyRead=await readFilm(control.env,'film:f0');
 const stale={a:{actualRating:4,watched:true,prediction:{predictedRating:4.4}},b:{actualRating:5,watched:false}};
 const attachedEmpty=attachPersonalToEntries(stale,new Map([['a',emptyRead]]));
 assert.deepEqual([attachedEmpty.a.actualRating,attachedEmpty.a.watched],[null,null],'complete-empty kills the stale legacy shadows');
 assert.deepEqual([attachedEmpty.b.actualRating,attachedEmpty.b.watched],[null,null],'an unresolved entry gets null shadows, not its stale legacy values');
 assert.equal(attachedEmpty.a.prediction.predictedRating,4.4,'non-Personal fields are untouched');
 await write(control.env,'film:f0','rating',await R(3.5,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'1'}));
 const ratedRead=await readFilm(control.env,'film:f0');
 const attachedRated=attachPersonalToEntries({a:{actualRating:4,watched:true}},new Map([['a',ratedRead]]));
 assert.deepEqual([attachedRated.a.actualRating,attachedRated.a.watched],[3.5,null],'known rating shadow derives from the typed read; unknown watched is null');
}

// ---- D  dormancy ----
{
 for(const file of ['build.mjs','scripts/bundle-scope.mjs','src/worker.js','src/enrichment.js','src/film-aggregate.js'])
  assert.ok(!fs.readFileSync(file,'utf8').includes('personal-consumers'),file+' does not name the dormant module');
 const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});
 assert.equal(built.status,0,built.stderr);
 const bundle=fs.readFileSync('dist/server/index.js','utf8');
 for(const name of ['readPersonalConsumerAuthority','readPersonalConsumerTerms','findsPersonalExclusions','readFindsPersonalExclusions','applyFilmPagePersonal','personalViewEntry','attachPersonalToEntries','footerPersonalCounts','readFooterPersonalCounts','diagnosticsRatingDisposition','consumerBucket'])
  assert.ok(!bundle.includes(name),'the bundle does not contain '+name);
 // the legacy authority and schema version are untouched by importing and reading
 const w=world({films:['film:a']});
 await readPersonalConsumerTerms(w.env,[item('k','film:a',['tmdb:777'])]);
 assert.equal(one(w.file,'SELECT generation FROM ratings_domain_authority WHERE id=1').generation,0,'a consumer read writes nothing');
 assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,0);
}

console.log('Personal consumers (AIR-837): routing, terms, adapters and dormancy passed');
