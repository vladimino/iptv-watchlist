import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const scorer=fs.readFileSync('src/domain/scored-resolution.js','utf8');
const gate=fs.readFileSync('src/domain/resolution-acceptance.js','utf8');
assert.doesNotMatch(gate,/\b(fetch|import|export|BUCKET|wrangler)\b/);
assert.doesNotMatch(gate,/resolutionActionability|candidateActivity|candidateEvidence/);
for(const file of ['src/worker.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/sources.js'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/acceptScoredIdentity/,file);
assert.match(fs.readFileSync('src/discovery.js','utf8'),/acceptScoredIdentity/);
assert.match(fs.readFileSync('build.mjs','utf8'),/src\/domain\/resolution-acceptance\.js/);
assert.doesNotMatch(fs.readFileSync('wrangler.jsonc','utf8'),/SCORED_RESOLUTION/);
const ctx=vm.createContext({Map,Set,JSON});
vm.runInContext(scorer+'\n'+gate+'\nglobalThis.api={scoreFilmResolution,acceptScoredIdentity,admissionPolicy,catalogCleanupPolicy,filmAdmissionInput,ownerPolicyExcludedTmdb};',ctx);
const film=(tmdbId,title,year,runtime,extra={})=>({tmdbId,title,original:title,year,runtime,...extra});
const observe=(key,title,year,duration)=>({key,title,normalizedTitle:title.toLowerCase(),year,duration,durations:[duration]});
function score(observation,candidates){ctx.observation=observation;ctx.candidates=candidates;return vm.runInContext('scoreFilmResolution({observation,candidates})',ctx);}
function accept(input){ctx.input=input;return vm.runInContext('acceptScoredIdentity(input)',ctx);}
const pinned={pinnedProgrammeRunId:'run-b',observationProgrammeRunId:'run-b'};
const current={eligible:true,activity:'current',evidenceChanged:false};
const reopened={eligible:true,activity:'current',evidenceChanged:true,terminal:true};
function bound(score,extra={}){return accept({score,observationKey:score.observationKey,...pinned,discovery:current,...extra});}
const owner={authority:'owner',tmdbId:'11',evidence:{authority:'owner',reviewed:true,tmdbId:'11'}};
const verifiedDecision={authority:'verified_decision',tmdbId:'11',evidence:{decision:{status:'verified',tmdbId:'11'}}};

let scored=score(observe('dune|1984','Dune',1984,137),[film('11','Dune',1984,137,{trusted:true}),film('438631','Dune',2021,155)]);
assert.equal(scored.status,'accepted');
assert.equal(scored.acceptedTmdbId,'11');
const unverified=bound(scored,{film:{id:'film:new',canonicalIdentity:null,externalIds:[]}});
assert.equal(unverified.outcome,'needs_verification');
assert.equal(unverified.linkEvidence,null);
assert.equal(unverified.filmChange,null);
assert.equal(unverified.transition,null);
assert.equal(unverified.candidateDecision,null);
assert.equal(unverified.scoring.status,'accepted');
assert.equal(unverified.scoring.acceptedTmdbId,'11');
assert.equal(unverified.provenance.observationKey,'dune|1984');
assert.notEqual(unverified.provenance.observationKey,unverified.scoring.acceptedTmdbId);
assert.equal(scored.considered.some(row=>row.trusted===true),true);

const forced=JSON.parse(JSON.stringify(scored));
forced.considered=forced.considered.map(row=>({...row,trusted:true}));
const stillUnverified=bound(forced);
assert.equal(stillUnverified.outcome,'needs_verification');
assert.equal(stillUnverified.linkEvidence,null);

for(const confirmation of [
 {confirmed:true,tmdbId:'11',source:'score'},
 {confirmed:true,tmdbId:'11',source:'unverified_cache'},
 {confirmed:true,tmdbId:'11',source:'display_name',evidence:{title:'Dune'}},
 {authority:'owner',tmdbId:'11',evidence:{source:'unverified_cache'}},
 {authority:'owner',tmdbId:'11',evidence:{authority:'owner',reviewed:false,tmdbId:'11'}},
 {authority:'dictionary',tmdbId:'11',evidence:{authority:'dictionary',reviewed:true,tmdbId:'11'}},
 {authority:'verified_decision',tmdbId:'11',evidence:{decision:{status:'accepted',tmdbId:'11'}}}
]){
 const rejected=bound(scored,{confirmation});
 assert.equal(rejected.outcome,'needs_verification',JSON.stringify(confirmation));
 assert.equal(rejected.transition,null,JSON.stringify(confirmation));
 assert.equal(rejected.linkEvidence,null,JSON.stringify(confirmation));
}

const otherScored={...scored,observationKey:'dune|other'};
const otherKey=bound(otherScored);
assert.equal(otherKey.outcome,'needs_verification');
assert.equal(otherKey.observationKey,'dune|other');
assert.notEqual(otherKey.provenance.observationKey,unverified.provenance.observationKey);
assert.equal(otherKey.scoring.acceptedTmdbId,unverified.scoring.acceptedTmdbId);
const mismatched=accept({score:scored,observationKey:'dune|other',...pinned,discovery:current,confirmation:owner});
assert.equal(mismatched.outcome,'refused');
assert.equal(mismatched.reason,'observation_key_mismatch');
assert.equal(mismatched.transition,null);
assert.equal(mismatched.candidateDecision,null);
assert.equal(mismatched.filmChange,null);

const confirmed=bound(scored,{confirmation:verifiedDecision,film:{id:'film:28nq',canonicalIdentity:null,externalIds:[{scheme:'letterboxd',value:'28nq',trusted:true,conflicting:false}]}});
assert.equal(confirmed.outcome,'trusted_acceptance');
assert.equal(confirmed.linkEvidence,null);
assert.equal(confirmed.filmChange,null);
assert.equal(confirmed.transition.kind,'identity_transition');
assert.equal(confirmed.transition.tmdbId,'11');
assert.equal(confirmed.transition.observationKey,'dune|1984');
assert.equal(confirmed.transition.programmeRunId,'run-b');
assert.notEqual(confirmed.transition.verified,true);
assert.deepEqual(confirmed.scoring,unverified.scoring);
const ownerConfirmed=bound(scored,{confirmation:owner,film:{id:'film:28nq',canonicalIdentity:null,externalIds:[{scheme:'letterboxd',value:'28nq',trusted:true,conflicting:false}]}});
assert.equal(ownerConfirmed.outcome,'trusted_acceptance');
assert.equal(ownerConfirmed.transition.authority,'owner');
assert.equal(ownerConfirmed.linkEvidence,null);
const again=bound(scored,{confirmation:verifiedDecision,film:{id:'film:28nq',canonicalIdentity:'tmdb:11',externalIds:[{scheme:'tmdb',value:'11',trusted:true,conflicting:false}]},appliedObservationKeys:['dune|1984']});
assert.equal(again.outcome,'already_applied');
assert.equal(again.filmChange,null);
assert.equal(again.transition,null);
assert.deepEqual(bound(scored),bound(scored));

for(const filmRecord of [
 {id:'film:other',canonicalIdentity:'tmdb:999',externalIds:[{scheme:'tmdb',value:'999',trusted:true,conflicting:false}]},
 {id:'film:other',canonicalIdentity:null,externalIds:[{scheme:'tmdb',value:'999',trusted:false,conflicting:false}]},
 {id:'film:other',canonicalIdentity:null,externalIds:[{scheme:'tmdb',value:'11',trusted:false,conflicting:true}]},
 {id:'film:other',canonicalIdentity:null,externalIds:[{scheme:'tmdb',value:'11',trusted:false,conflicting:false},{scheme:'tmdb',value:'999',trusted:false,conflicting:false}]}
]){
 const collided=bound(scored,{confirmation:owner,film:filmRecord});
 assert.equal(collided.outcome,'refused',JSON.stringify(filmRecord.externalIds));
 assert.equal(collided.reason,'identity_collision',JSON.stringify(filmRecord.externalIds));
 assert.equal(collided.transition,null);
 assert.equal(collided.filmChange,null);
}
const stale=accept({score:scored,observationKey:scored.observationKey,pinnedProgrammeRunId:'run-b',observationProgrammeRunId:'run-a',confirmation:owner,discovery:current});
assert.equal(stale.outcome,'refused');
assert.equal(stale.reason,'stale_generation');
assert.equal(stale.filmChange,null);
const noKey=accept({score:{...scored,observationKey:null},...pinned,discovery:current});
assert.equal(noKey.outcome,'refused');
assert.equal(noKey.reason,'missing_observation_key');

for(const discovery of [null,{eligible:false,activity:'historical',evidenceChanged:false},{eligible:true,activity:'expired',evidenceChanged:false},{eligible:null,activity:null,evidenceChanged:null},{eligible:true,activity:'current',evidenceChanged:false,terminal:true}]){
 const heldBack=accept({score:scored,observationKey:scored.observationKey,...pinned,discovery,confirmation:owner});
 assert.equal(heldBack.outcome,'refused',JSON.stringify(discovery));
 assert.equal(heldBack.reason,'not_actionable',JSON.stringify(discovery));
 assert.equal(heldBack.transition,null,JSON.stringify(discovery));
 assert.equal(heldBack.candidateDecision,null,JSON.stringify(discovery));
 assert.equal(heldBack.filmChange,null,JSON.stringify(discovery));
}
const resumedAcceptance=bound(scored,{discovery:reopened,confirmation:verifiedDecision});
assert.equal(resumedAcceptance.outcome,'trusted_acceptance');
assert.equal(resumedAcceptance.transition.tmdbId,'11');
assert.equal(resumedAcceptance.linkEvidence,null);

const year=score(observe('dune|1984','Dune',1984,137),[film('438631','Dune',2021,155)]);
assert.equal(year.status,'contradicted');
assert.equal(year.reason,'contradicted_year');
const yearGate=bound(year);
assert.equal(yearGate.outcome,'candidate_decision');
assert.equal(yearGate.candidateDecision.status,'no_confident_match');
assert.equal(yearGate.candidateDecision.reason,'contradicted_year');
assert.equal(yearGate.candidateDecision.evidence.status,'contradicted');
assert.equal(yearGate.scoring.status,'contradicted');
assert.equal(yearGate.filmChange,null);

const runtime=score(observe('stalker|1979','Stalker',1979,162),[film('2','Stalker',1979,80)]);
assert.equal(runtime.reason,'contradicted_runtime');
const runtimeGate=bound(runtime);
assert.equal(runtimeGate.candidateDecision.status,'duration_mismatch');
assert.equal(runtimeGate.candidateDecision.evidence.reason,'contradicted_runtime');
assert.equal(runtimeGate.scoring.reason,'contradicted_runtime');

const ambiguous=score(observe('dune|','Dune',null,137),[film('11','Dune',1984,137),film('438631','Dune',2021,155)]);
assert.equal(ambiguous.status,'ambiguous');
const historicalGate=accept({score:ambiguous,observationKey:ambiguous.observationKey,...pinned,discovery:{eligible:false,activity:'historical',evidenceChanged:false}});
assert.equal(historicalGate.outcome,'refused');
assert.equal(historicalGate.reason,'not_actionable');
assert.equal(historicalGate.candidateDecision,null);
assert.equal(historicalGate.scoring.status,'ambiguous');
assert.equal(historicalGate.scoring.reason,ambiguous.reason);
assert.equal(historicalGate.provenance.discovery.activity,'historical');
const ambiguousGate=bound(ambiguous,{discovery:{eligible:true,activity:'current',evidenceChanged:true}});
assert.equal(ambiguousGate.candidateDecision.status,'ambiguous');
assert.equal(ambiguousGate.candidateDecision.reason,ambiguous.reason);
assert.equal(ambiguousGate.candidateDecision.evidence.status,'ambiguous');

const none=score(observe('missing|1999','Missing Film',1999,100),[]);
assert.equal(none.status,'no_confident_match');
const noneGate=bound(none);
assert.equal(noneGate.candidateDecision.status,'no_confident_match');
assert.equal(noneGate.candidateDecision.evidence.status,'no_confident_match');
assert.equal(noneGate.scoring.observationKey,'missing|1999');

const observation={normalizedTitle:'dune',year:1984,durations:[137]};
const detailMovie={id:'11',title:'Дюна',original:'Dune',aliases:['Dune'],year:1984,runtime:137};
const detail={authority:'tmdb_detail',tmdbId:'11',evidence:{movie:detailMovie}};
const detailPass=bound(scored,{tmdbDetail:detail,observation});
assert.equal(detailPass.outcome,'detail_verified');
assert.equal(detailPass.reason,'tmdb_detail');
assert.equal(detailPass.transition.authority,'tmdb_detail');
assert.equal(detailPass.transition.detail.movieId,'11');
assert.equal(detailPass.transition.detail.matchedTitle,'dune');
assert.equal(detailPass.filmChange,null);
assert.equal(detailPass.linkEvidence,null);
for(const supplied of [
 {authority:'tmdb_detail',confirmed:true,tmdbId:'11'},
 {authority:'tmdb_search',tmdbId:'11',evidence:{movie:detailMovie}},
 {authority:'tmdb_detail',tmdbId:'11',evidence:{confirmed:true}}
]){
 const rejectedDetail=bound(scored,{tmdbDetail:supplied,observation});
 assert.equal(rejectedDetail.outcome,'needs_verification',JSON.stringify(supplied));
 assert.equal(rejectedDetail.transition,null,JSON.stringify(supplied));
}
const runtimeMiss=bound(scored,{tmdbDetail:{authority:'tmdb_detail',tmdbId:'11',evidence:{movie:{...detailMovie,runtime:40}}},observation});
assert.equal(runtimeMiss.outcome,'candidate_decision');
assert.equal(runtimeMiss.candidateDecision.status,'duration_mismatch');
assert.equal(runtimeMiss.reason,'detail_runtime_mismatch');
assert.equal(runtimeMiss.transition,null);
const yearMiss=bound(scored,{tmdbDetail:{authority:'tmdb_detail',tmdbId:'11',evidence:{movie:{...detailMovie,year:2026}}},observation});
assert.equal(yearMiss.candidateDecision.status,'no_confident_match');
assert.equal(yearMiss.reason,'detail_year_mismatch');
const rival=bound(scored,{tmdbDetail:detail,observation,competitors:[{tmdbId:'438631',title:'Dune',original:'Dune',aliases:[],year:1985}]});
assert.equal(rival.candidateDecision.status,'ambiguous');
assert.equal(rival.reason,'detail_competing_version');
const separatedRemake=bound(scored,{tmdbDetail:detail,observation,competitors:[{tmdbId:'438631',title:'Dune',original:'Dune',aliases:[],year:2021}]});
assert.equal(separatedRemake.outcome,'detail_verified');
const staleDetail=accept({score:scored,observationKey:scored.observationKey,pinnedProgrammeRunId:'run-b',observationProgrammeRunId:'run-a',discovery:current,tmdbDetail:detail,observation});
assert.equal(staleDetail.outcome,'refused');
assert.equal(staleDetail.reason,'stale_generation');
assert.equal(staleDetail.transition,null);
const held={id:'film:28nq',canonicalIdentity:'tmdb:11',externalIds:[{scheme:'tmdb',value:'11',trusted:true,conflicting:false}]};
const before=JSON.stringify(held);
bound(scored,{film:held,confirmation:verifiedDecision});
assert.equal(JSON.stringify(held),before);
const structuralScore=score(observe('11 друзей оушена|2001','11 друзей Оушена',2001,116),[film('161','Одиннадцать друзей Оушена',2001,116,{structural:{reason:'numeral',query:'одиннадцать друзей Оушена',matched:'Одиннадцать друзей Оушена'}})]);
const structuralObservation={normalizedTitle:'11 друзей оушена',year:2001,durations:[116]};
const structuralDetail={authority:'tmdb_detail',tmdbId:'161',evidence:{movie:{id:'161',title:'Одиннадцать друзей Оушена',original:"Ocean's Eleven",aliases:[],year:2001,runtime:116}}};
assert.equal(bound(structuralScore,{observation:structuralObservation,tmdbDetail:structuralDetail}).outcome,'detail_verified');
assert.equal(bound(structuralScore,{observation:structuralObservation,tmdbDetail:{authority:'tmdb_detail',tmdbId:'161',evidence:{movie:{id:'161',title:'Другой',original:'Other',aliases:[],year:2001,runtime:116}}}}).reason,'detail_title_mismatch');
assert.equal(bound(structuralScore,{observation:structuralObservation,tmdbDetail:{authority:'tmdb_detail',tmdbId:'161',evidence:{movie:{id:'161',title:'Одиннадцать друзей Оушена',original:"Ocean's Eleven",aliases:[],year:2001,runtime:40}}}}).reason,'detail_runtime_mismatch');
assert.equal(bound(structuralScore,{observation:structuralObservation,tmdbDetail:structuralDetail,competitors:[{tmdbId:'162',title:'Одиннадцать друзей Оушена',original:"Ocean's Eleven",aliases:[],year:2001}]}).reason,'detail_competing_version');
const matrixScore=score(observe('матрица 1|1999','Матрица 1',1999,136),[film('603','Матрица',1999,136,{structural:{reason:'part_suffix',query:'Матрица',matched:'Матрица'}})]);
assert.equal(bound(matrixScore,{observation:{normalizedTitle:'матрица 1',year:1999,durations:[136]},tmdbDetail:{authority:'tmdb_detail',tmdbId:'603',evidence:{movie:{id:'603',title:'Матрица',original:'The Matrix',aliases:[],year:1999,runtime:136}}}}).outcome,'detail_verified');
assert.equal(bound(matrixScore,{observation:{normalizedTitle:'матрица 1',year:1999,durations:[136]},tmdbDetail:{authority:'tmdb_detail',tmdbId:'603',evidence:{movie:{id:'604',title:'Матрица',original:'The Matrix',aliases:[],year:1999,runtime:136}}}}).reason,'detail_id_mismatch');
const shelterObservation={normalizedTitle:'убежище',year:2022,durations:[88]};
const refugeDetail={authority:'tmdb_detail',tmdbId:'801970',evidence:{movie:{id:'801970',title:'Убежище',original:'Refuge',aliases:[],year:2023,runtime:91}}};
const shelterScore=score(observe('убежище|2022','Убежище',2022,88),[film('801970','Убежище',2023,91,{original:'Refuge'}),film('1290821','Убежище',2026,107,{original:'Shelter'})]);
assert.equal(shelterScore.status,'accepted');
assert.equal(shelterScore.acceptedTmdbId,'801970');
assert.equal(shelterScore.reason,'accepted_year_separates_remakes');
const shelterHold=bound(shelterScore,{observation:shelterObservation,tmdbDetail:refugeDetail,competitors:[film('1290821','Убежище',2026,107,{original:'Shelter'})]});
assert.equal(shelterHold.outcome,'needs_verification');
assert.equal(shelterHold.reason,'short_title_adjacent_year');
assert.equal(shelterHold.transition,null);
assert.equal(JSON.stringify(shelterHold.competingEditions),JSON.stringify([{tmdbId:'1290821',year:2026}]));
const shelterAlone=bound(shelterScore,{observation:shelterObservation,tmdbDetail:refugeDetail});
assert.equal(shelterAlone.outcome,'needs_verification');
assert.equal(shelterAlone.competingEditions,undefined);
assert.equal(shelterAlone.scoring.acceptedTmdbId,'801970');
const shelterRuntime=bound(shelterScore,{observation:shelterObservation,tmdbDetail:{authority:'tmdb_detail',tmdbId:'801970',evidence:{movie:{id:'801970',title:'Убежище',original:'Refuge',aliases:[],year:2023,runtime:40}}}});
assert.equal(shelterRuntime.reason,'detail_runtime_mismatch');
const shelterOwner={authority:'owner',tmdbId:'801970',evidence:{authority:'owner',reviewed:true,tmdbId:'801970'}};
assert.equal(bound(shelterScore,{observation:shelterObservation,tmdbDetail:refugeDetail,competitors:[film('1290821','Убежище',2026,107)],confirmation:shelterOwner}).outcome,'detail_verified');
const shelterExact=score(observe('убежище|2023','Убежище',2023,91),[film('801970','Убежище',2023,91)]);
assert.equal(bound(shelterExact,{observation:{normalizedTitle:'убежище',year:2023,durations:[91]},tmdbDetail:{authority:'tmdb_detail',tmdbId:'801970',evidence:{movie:{id:'801970',title:'Убежище',original:'Refuge',aliases:[],year:2023,runtime:91}}}}).outcome,'detail_verified');
const cheburashka=score(observe('чебурашка 2|2025','Чебурашка 2',2025,103),[film('1228477','Чебурашка 2',2026,103)]);
assert.equal(cheburashka.reason,'accepted_unique_evidence');
assert.equal(bound(cheburashka,{observation:{normalizedTitle:'чебурашка 2',year:2025,durations:[103]},tmdbDetail:{authority:'tmdb_detail',tmdbId:'1228477',evidence:{movie:{id:'1228477',title:'Чебурашка 2',original:'Cheburashka',aliases:[],year:2026,runtime:103}}}}).outcome,'detail_verified');

function policyDetail(id,title,year,runtime,genres,extra={}){
 return {authority:'tmdb_detail',tmdbId:String(id),evidence:{movie:{id:String(id),title,original:extra.original||title,aliases:extra.aliases||[],year,runtime,overview:extra.overview??'',genres,genreIds:extra.genreIds,characters:extra.characters}}};
}
function policyBound(key,title,year,runtime,id,genres,extra={}){
 const scored=score(observe(key,title,year,runtime),[film(String(id),title,year,runtime)]);
 return bound(scored,{observation:{normalizedTitle:title.toLowerCase(),year,durations:[runtime],categories:extra.categories||[]},tmdbDetail:policyDetail(id,extra.original||title,year,runtime,genres,extra),confirmation:extra.confirmation||null,film:extra.film||null,appliedObservationKeys:extra.appliedObservationKeys||[]});
}
const robbieScore=score(observe('robbie williams live at the apple music festival|2016','Robbie Williams: Live at the Apple Music Festival',2016,82),[film('9326142','Robbie Williams: Live at the Apple Music Festival',2016,82)]);
const robbieDetail=policyDetail('9326142','Robbie Williams: Live at the Apple Music Festival',2016,82,['Музыка']);
const robbieObservation={normalizedTitle:'robbie williams live at the apple music festival',year:2016,durations:[82],categories:['Концерт']};
const robbieHold=bound(robbieScore,{observation:robbieObservation,tmdbDetail:robbieDetail});
assert.equal(robbieHold.outcome,'candidate_decision');
assert.equal(robbieHold.reason,'concert_recording');
assert.equal(robbieHold.candidateDecision.status,'no_confident_match');
assert.equal(robbieHold.transition,null);
assert.equal(robbieHold.filmChange,null);
assert.equal(bound(robbieScore,{observation:{...robbieObservation,categories:[]},tmdbDetail:robbieDetail}).reason,'concert_recording');
const robbieOwner={authority:'owner',tmdbId:'9326142',evidence:{authority:'owner',reviewed:true,tmdbId:'9326142'}};
assert.equal(bound(robbieScore,{observation:robbieObservation,tmdbDetail:robbieDetail,confirmation:robbieOwner}).reason,'concert_recording');
assert.equal(bound(robbieScore,{observation:robbieObservation,tmdbDetail:robbieDetail,confirmation:robbieOwner,film:{id:'tmdb_9326142',canonicalIdentity:'tmdb:9326142',externalIds:[{scheme:'tmdb',value:'9326142',trusted:true,conflicting:false}]},appliedObservationKeys:['robbie williams live at the apple music festival|2016']}).outcome,'already_applied');
const tvMovieScore=score(observe('made for tv|1999','Made For Tv',1999,96),[film('7001','Made For Tv',1999,96)]);
assert.equal(bound(tvMovieScore,{observation:{normalizedTitle:'made for tv',year:1999,durations:[96],categories:['Концерт']},tmdbDetail:policyDetail('7001','Made For Tv',1999,96,[{id:10770,name:'TV Movie'}],{genreIds:[10770]})}).outcome,'detail_verified');
const tvConcert=policyBound('hall live at the arena|1998','Hall Live at the Arena',1998,90,'7102',[{id:10770,name:'TV Movie'}],{categories:['Концерт'],overview:'A filmed live performance of the tour.',genreIds:[10770]});
assert.equal(tvConcert.outcome,'candidate_decision');
assert.equal(tvConcert.reason,'concert_recording');
assert.equal(tvConcert.transition,null);
const tvConcertOwner={authority:'owner',tmdbId:'7102',evidence:{authority:'owner',reviewed:true,tmdbId:'7102'}};
assert.equal(policyBound('hall live at the arena|1998','Hall Live at the Arena',1998,90,'7102',[{id:10770,name:'TV Movie'}],{categories:['Концерт'],overview:'A filmed live performance of the tour.',genreIds:[10770],confirmation:tvConcertOwner}).reason,'concert_recording');
assert.equal(policyBound('television feature|1999','Television Feature',1999,96,'7103',[{id:10770,name:'TV Movie'}],{categories:['Концерт'],overview:'A filmed live performance.',genreIds:[10770]}).reason,'concert_recording');
for(const categories of [['Фильм'],[]]){
 assert.equal(policyBound('hall live at the arena|1998','Hall Live at the Arena',1998,90,'7104',[{id:10770,name:'TV Movie'}],{categories,overview:'A filmed live performance of the tour.',genreIds:[10770]}).reason,'concert_recording',JSON.stringify(categories));
}
assert.equal(policyBound('hall live at the arena|1998','Hall Live at the Arena',1998,90,'7108',[],{categories:['Фильм'],overview:'A filmed live performance of the tour.'}).reason,'concert_recording');
assert.equal(policyBound('telefilm live at the hall|1998','Telefilm Live at the Hall',1998,90,'7105',['телефильм'],{categories:['Концерт'],overview:'A synopsis.'}).reason,'concert_recording');
assert.equal(policyBound('hall live at the arena|1998','Hall Live at the Arena',1998,90,'7109',[{id:10770,name:'TV Movie'}],{categories:['Фильм'],overview:'A synopsis.',genreIds:[10770]}).outcome,'detail_verified');
assert.equal(policyBound('arena night|1998','Arena Night',1998,90,'7110',[{id:10770,name:'TV Movie'}],{categories:['Фильм'],overview:'A filmed live performance of the tour.',genreIds:[10770]}).outcome,'detail_verified');
for(const [label,genres,categories,overview] of [
 ['documentary only',[{id:99,name:'Documentary'}],['Фильм'],'A feature about climbing.'],
 ['documentary only, no category',[{id:99,name:'Documentary'}],[],''],
 ['documentary and crime',[{id:99,name:'Documentary'},{id:80,name:'Crime'}],['Фильм'],''],
 ['documentary and history',[{id:99,name:'Documentary'},{id:36,name:'History'}],[],''],
 ['documentary and music',[{id:99,name:'Documentary'},{id:10402,name:'Music'}],['Концерт'],'A concert film.'],
 ['documentary and drama',[{id:99,name:'Documentary'},{id:18,name:'Drama'}],['Фильм'],''],
 ['documentary and tv movie',[{id:99,name:'Documentary'},{id:10770,name:'TV Movie'}],[],''],
 ['documentary name fallback',['документальный'],['Фильм'],''],
 ['documentary id list',[],[],'']
]){
 const extra=label==='documentary id list'?{genreIds:[99]}:{};
 const held=policyBound(label+'|1990',label,1990,90,'900',genres,{categories,overview,...extra});
 assert.equal(held.reason,'documentary_excluded',label);
 assert.equal(held.candidateDecision.status,'no_confident_match',label);
 assert.equal(held.transition,null,label);
}
const docOwner={authority:'owner',tmdbId:'841',evidence:{authority:'owner',reviewed:true,tmdbId:'841'}};
assert.equal(policyBound('stop making sense|1984','Stop Making Sense',1984,88,'841',[{id:99,name:'Documentary'},{id:10402,name:'Music'}],{categories:['Фильм'],confirmation:docOwner}).reason,'documentary_excluded');
assert.equal(policyBound('mislabeled documentary|1990','Mislabeled Documentary',1990,100,'901',[{id:18,name:'Documentary'}]).outcome,'detail_verified');
const pompeiiGenres=[{id:10402,name:'Music'}];
for(const categories of [[],['Фильм'],['Концерт','Фильм'],['Music','Кино'],['Концерт']]){
 const held=policyBound('pink floyd live at pompeii|1972','Pink Floyd Live at Pompeii',1972,85,'19204',pompeiiGenres,{categories,original:'Pink Floyd: Live at Pompeii',genreIds:[10402]});
 assert.equal(held.reason,'concert_recording',JSON.stringify(categories));
 assert.equal(held.transition,null);
}
const pompeiiOwner={authority:'owner',tmdbId:'19204',evidence:{authority:'owner',reviewed:true,tmdbId:'19204'}};
assert.equal(policyBound('pink floyd live at pompeii|1972','Pink Floyd Live at Pompeii',1972,85,'19204',pompeiiGenres,{categories:['Фильм'],confirmation:pompeiiOwner,genreIds:[10402]}).reason,'concert_recording');
assert.equal(policyBound('concert film|1984','Concert Film',1984,88,'841',[{id:10402,name:'Music'}],{genreIds:[10402],overview:'A concert recording of a band.'}).reason,'concert_recording');
const concertHold=policyBound('the concert|2009','The Concert',2009,119,'19406',[{id:10402,name:'Music'}],{categories:['Фильм'],overview:'A synopsis.',genreIds:[10402]});
assert.equal(concertHold.outcome,'needs_verification');
assert.equal(concertHold.reason,'concert_recording_ambiguous');
assert.equal(concertHold.transition,null);
assert.equal(concertHold.filmChange,null);
const concertOwner={authority:'owner',tmdbId:'19406',evidence:{authority:'owner',reviewed:true,tmdbId:'19406'}};
assert.equal(policyBound('the concert|2009','The Concert',2009,119,'19406',[{id:10402,name:'Music'}],{categories:['Фильм'],overview:'A synopsis.',genreIds:[10402],confirmation:concertOwner}).outcome,'detail_verified');
const bohemianOverview='The story of Freddie Mercury and Queen, including their Live Aid concert.';
for(const categories of [['Фильм'],[],['Концерт'],['Music']]){
 assert.equal(policyBound('bohemian rhapsody|2018','Bohemian Rhapsody',2018,134,'424694',[{id:18,name:'Drama'},{id:10402,name:'Music'}],{categories,overview:bohemianOverview,genreIds:[18,10402]}).outcome,'detail_verified',JSON.stringify(categories));
}
assert.equal(policyBound('live by night|2016','Live by Night',2016,129,'259693',[{id:80,name:'Crime'},{id:18,name:'Drama'}],{overview:'A crime story.'}).outcome,'detail_verified');
assert.equal(policyBound('the concert|2009','The Concert',2009,119,'19407',[{id:35,name:'Comedy'},{id:18,name:'Drama'}],{categories:['Фильм'],overview:'A drama about musicians who missed a concert.'}).outcome,'detail_verified');
// AIR-501 18 Nov RCA: a TMDB card with an empty genre list verified on title, year and runtime alone.
const picnic=policyBound('пикник традиционный весенний концерт|2014','Пикник: Традиционный весенний концерт',2014,100,'9761960',[],{overview:'Прошёл концерт группы Пикник, исполнены песни, концертная сцена.',genreIds:[]});
assert.equal(picnic.outcome,'needs_verification');
assert.equal(picnic.reason,'genre_evidence_missing');
assert.equal(picnic.transition,null);
assert.equal(policyBound('арктика очищение|2021','Арктика. Очищение',2021,52,'91623086',[],{overview:'Экспедиция.',genreIds:[]}).reason,'genre_evidence_missing');
assert.equal(policyBound('hall live at the arena|1998','Hall Live at the Arena',1998,90,'7120',[],{overview:'A filmed live performance of the tour.',genreIds:[]}).reason,'concert_recording');
const emptyOwner={authority:'owner',tmdbId:'761961',evidence:{authority:'owner',reviewed:true,tmdbId:'761961'}};
assert.equal(policyBound('тихий дом|2014','Тихий дом',2014,100,'761961',[],{overview:'Семейная история.',genreIds:[],confirmation:emptyOwner}).outcome,'detail_verified');
assert.equal(policyBound('концерт|2009','Концерт',2009,119,'19407',[{id:18,name:'Drama'}],{overview:'Дирижёр собирает оркестр.',genreIds:[18]}).outcome,'detail_verified');
assert.equal(policyBound('shakira tour|2007','Shakira Oral Fixation Tour',2007,120,'923710',[{id:10402,name:'Music'}],{overview:'Концерт Шакиры в Майами.',genreIds:[10402]}).reason,'concert_recording_ambiguous');
assert.equal(policyBound('rhythm of the road|2011','Rhythm of the Road',2011,100,'88001',[{id:10402,name:'Music'}],{overview:'A fictional band spends a summer writing songs.',genreIds:[10402]}).outcome,'detail_verified');
assert.equal(policyBound('summer notes|2014','Summer Notes',2014,102,'88011',[{id:10402,name:'Music'}],{categories:['Фильм'],overview:'Two musicians live in Paris and form a band.',genreIds:[10402]}).outcome,'detail_verified');
assert.equal(policyBound('quiet days|2014','Quiet Days',2014,102,'88012',[{id:10402,name:'Music'}],{categories:['Фильм'],overview:'The singers live above the club and write songs.',genreIds:[10402]}).outcome,'detail_verified');
assert.equal(policyBound('band live in paris|2012','Band Live in Paris',2012,100,'88013',[{id:10402,name:'Music'}],{categories:['Фильм'],overview:'Two musicians live in Paris and form a band.',genreIds:[10402]}).reason,'concert_recording');
assert.equal(policyBound('ordinary film|1995','Ordinary Film',1995,170,'949',[{id:18,name:'Drama'},{id:80,name:'Crime'}]).outcome,'detail_verified');

// ADR 0150 amendment 2026-12-26: a top-billed Self/Host, Judge or Contestant role holds the card for the owner; it is never refused.
{
 const family=[{id:10751,name:'Семейный'},{id:10770,name:'Телефильм'}];
 const cast=(characters,extra={})=>policyBound('christmas cookie challenge|2015','Christmas Cookie Challenge',2015,60,'682301',family,{genreIds:[10751,10770],characters,...extra});
 for(const role of ['Self - Host','Self - Judge','Himself (Host)','Herself / Contestant','Themselves - Contestants','Self - Co-Host','В роли себя — ведущий','Самой себя, судья','Участница (играет себя)']){
  const held=cast(['Baker',role]);
  assert.equal(held.outcome,'needs_verification',role);
  assert.equal(held.reason,'tv_show_cast',role);
  assert.equal(held.transition,null,role);
 }
 for(const characters of [[],['Self','Himself','Herself','Self'],['Judge'],['Judge Harrison','Self'],['Talk Show Host'],['Ведущий','Судья'],['Selfridge the Judge'],['']])assert.equal(cast(characters).outcome,'detail_verified',JSON.stringify(characters));
 const confirmation={authority:'owner',tmdbId:'682301',evidence:{authority:'owner',reviewed:true,tmdbId:'682301'}};
 assert.equal(cast(['Self - Host'],{confirmation}).outcome,'detail_verified');
 // The admission detail carries the ten top-billed role names from the same credits response.
 const source=fs.readFileSync('src/discovery.js','utf8');
 const build=vm.runInNewContext(source.match(/^const TOP_BILLED_ROLES=.*$/m)[0]+'\n'+source.match(/^function tmdbDetailFromMovie[\s\S]*?^}/m)[0]+';tmdbDetailFromMovie');
 const billed=Array.from({length:12},(_,index)=>({character:'role '+index}));
 assert.deepEqual([...build({id:1,credits:{cast:billed}}).evidence.movie.characters],billed.slice(0,10).map(role=>role.character));
 assert.match(source,/'tv_show_cast'/);
}

// ADR 0304: a new catalog Film needs the exact title, a known year within one and a runtime within max(10 minutes, 12%). A catalog Film keeps the wider rules.
{
 const card=(title,year,runtime)=>({authority:'tmdb_detail',evidence:{movie:{id:11,title,original:title,year,runtime,genres:[{id:18,name:'Drama'}]}}});
 const gateFor=(year,duration,runtime,newFilm,releaseYear=1984)=>{
  const observation=observe('long title here|'+year,'Long Title Here',year,duration);
  const scored=score(observation,[film('11','Long Title Here',releaseYear,runtime)]);
  return bound(scored,{observation,newFilm,tmdbDetail:card('Long Title Here',releaseYear,runtime)});
 };
 for(const [year,duration,runtime] of [[1984,110,100],[1984,90,100],[1984,112,100],[1985,224,200],[1983,100,100]])assert.equal(gateFor(year,duration,runtime,true).outcome,'detail_verified',String([year,duration,runtime]));
 for(const [year,duration,runtime] of [[1984,113,100],[1984,87,100],[1984,125,100],[1984,225,200]]){
  const held=gateFor(year,duration,runtime,true);
  assert.equal(held.outcome,'needs_verification',String([year,duration,runtime]));
  assert.equal(held.reason,'new_film_runtime_mismatch');
  assert.equal(held.transition,null);
  assert.equal(gateFor(year,duration,runtime,false).outcome,'detail_verified','a catalog Film keeps the wider tolerance');
 }
 const noYear=gateFor(null,100,100,true);
 assert.equal(noYear.outcome,'needs_verification');
 assert.equal(noYear.reason,'new_film_year_unknown');
 assert.equal(gateFor(null,100,100,false).outcome,'detail_verified');
 // A structural title form is not the exact title.
 const observation=observe('1 long title here|1984','Long Title Here 1',1984,100);
 const scored=score(observation,[{tmdbId:'11',title:'Long Title Here',original:'Long Title Here',year:1984,runtime:100,structural:{reason:'part_suffix',query:'long title here',matched:'long title here'}}]);
 assert.equal(scored.status,'accepted');
 const detail=card('Long Title Here',1984,100);
 assert.equal(bound(scored,{observation,newFilm:true,tmdbDetail:detail}).reason,'new_film_title_not_exact');
 assert.equal(bound(scored,{observation,newFilm:false,tmdbDetail:detail}).outcome,'detail_verified');
}

console.log('Scored identity acceptance passed.');

// AIR-501 / ADR 0169: the owner writer reads concert and documentary words on a card with no feature genre; the detail gate and the programme overlay do not.
function cleanup(card){ctx.card=card;return vm.runInContext('catalogCleanupPolicy(filmAdmissionInput(card).movie,filmAdmissionInput(card).observation)',ctx);}
function gateKind(card){ctx.card=card;return vm.runInContext('admissionPolicy(filmAdmissionInput(card).movie,filmAdmissionInput(card).observation)',ctx);}
const music=['музыка'];
for(const [id,title,genres,synopsis,expected] of [
 ['tmdb_761960','Пикник: Традиционный весенний концерт',[],'7 марта 2014 года в ДК им. Ленсовета прошёл традиционный весенний концерт группы "Пикник".','concert'],
 ['tmdb_1063549','Gaga Chromatica Ball',music,'Перед залом, заполненным на 52 000 человек, Леди Гага представляет выступление, ставшее знаковым для её карьеры.','concert'],
 ['tmdb_785554','BLACKPINK: The Show',music,'South Korea. The Show opened with. 2020. koncert','concert'],
 ['tmdb_801575','Кино в Севкабеле',music,'Группа «Кино» выступила без Цоя в «Севкабель порту» и записала фильм','concert'],
 ['tmdb_534012','Paul Rodgers -  Free Spirit',music,"United Kingdom. The 16-song collection, 'Free Spirit', filmed in London, England returned Paul Rodgers to his roots, bringing fans an extraordinary evening celebrating the music of Free… 2018. koncert",'concert'],
 ['tmdb_988831','Neil Young: Three More Decades',music,'Various. Following on from this label\'s previous Neil Young DVD documentary, The First Decade, comes this second instalment focusing on the great man\'s career between the years 1976 and 2006 with the help of obscure archive footage, rare film of Neil Young in performance and in the studio… 2020. koncert','documentary'],
 ['tmdb_110445','Пикник: 30 Световых лет',music,'Рок-группа "Пикник" дает грандиозный концерт.','ambiguous'],
 ['tmdb_24970','Pink Floyd: Pulse',music,'Фильм «Pulse» был снят во время турне Pink Floyd «Division Bell» 1994 года.','concert'],
]){
 assert.equal(cleanup({id,title,genres,synopsis}),expected,id);
}
// Not reached by the synopsis rule (these cards carry no tmdbId, year or runtime, so the owner-reviewed list below does not apply): no words in the stored synopsis (empty, placeholder, or a word only in the title), non-fiction with no performance or documentary word, and fiction.
for(const [id,title,genres,synopsis] of [
 ['tmdb_450202','Britney Spears: Apple Music Festival',music,'Описание отсутствует'],
 ['tmdb_1126350','DJ BoBo - EVOLUT30N',music,'Описание отсутствует'],
 ['tmdb_9001','Britney Spears: Apple Music Festival',music,''],
 ['tmdb_9002','Summer Festival',[],'Two friends open a bakery in a small town.'],
 ['tmdb_9003','The Concert',[],'Фильм рассказывает о дирижёре и его семье.'],
 ['tmdb_9004','Festival Nights',music,'A fictional band argues about a name.'],
 ['tmdb_1603159','TesseracT: RADAR',music,'Tesseract - Radar'],
 ['tmdb_1623086','Арктика. Очищение',[],'Водитель и бизнесмен, студент-медик и 3D-аниматор, пивовар, слесарь – 18 мужчин разных профессий.'],
 ['tmdb_569928','Большой белый танец',[],'Лента посвящена самому древнему и загадочному хищнику океана – большой белой акуле.'],
 ['tmdb_143112','Формула радуги',[],'Молодой ученый Владимир Батников создает своего двойника - робота Яшу.'],
 ['tmdb_18700','Till the Clouds Roll By',music,'Songwriter and Broadway pioneer Jerome Kern is unable to find immediate success.'],
]){
 const kind=cleanup({id,title,genres,synopsis});
 assert.ok(kind!=='documentary'&&kind!=='concert'&&kind!=='ambiguous',id+' '+kind);
}
// A card with a feature genre is never reached, whatever its synopsis says.
for(const genres of [['драма','музыка'],['комедия','музыка'],['драма']])assert.equal(cleanup({id:'tmdb_661539',title:'Боб Дилан: Никому не известный',genres,synopsis:'На музыкальном фестивале в Ньюпорте производит фурор выступление молодого Боба Дилана. Концерт.'}),null);
// The detail gate and the programme overlay keep the ADR 0150 / ADR 0168 reading: Picnic is held (unclassified), not excluded, and Gaga still verifies.
assert.equal(gateKind({id:'tmdb_761960',title:'Пикник: Традиционный весенний концерт',genres:[],synopsis:'7 марта 2014 года в ДК им. Ленсовета прошёл традиционный весенний концерт группы "Пикник".'}),'unclassified');
assert.equal(gateKind({id:'tmdb_1063549',title:'Gaga Chromatica Ball',genres:music,synopsis:'Леди Гага представляет выступление.'}),null);
assert.equal(gateKind({id:'tmdb_534012',title:'Paul Rodgers -  Free Spirit',genres:music,synopsis:"United Kingdom. The 16-song collection, 'Free Spirit', filmed in London, England returned Paul Rodgers to his roots, bringing fans an extraordinary evening celebrating the music of Free… 2018. koncert"}),null);
// ADR 0171: the six films the owner reviewed against the TMDB card are reached by the writer only on an exact id, title, year and runtime match.
const reviewedCards=[
 ['450202','Britney Spears: Apple Music Festival',2016,88,music,'Описание отсутствует','concert'],
 ['1126350','DJ BoBo - EVOLUT30N',2023,134,music,'Описание отсутствует','concert'],
 ['1603159','TesseracT: RADAR',2025,90,music,'Tesseract - Radar','concert'],
 ['1623086','Арктика. Очищение',2020,55,[],'Водитель и бизнесмен, студент-медик и 3D-аниматор, пивовар, слесарь – 18 мужчин разных профессий.','documentary'],
 ['569928','Большой белый танец',null,68,[],'Лента посвящена самому древнему и загадочному хищнику океана – большой белой акуле.','documentary'],
 ['1603299','Северный морской путь, или Русская дорога в океане',null,64,[],'Фильм рассказывает о том, из чего складывается национальная транспортная магистраль России.','documentary'],
];
for(const [tmdbId,title,year,runtime,genres,synopsis,expected] of reviewedCards){
 const card={id:'tmdb_'+tmdbId,tmdbId,title,year,runtime,genres,synopsis};
 assert.equal(cleanup(card),expected,tmdbId);
 assert.notEqual(gateKind(card),'concert',tmdbId);
 assert.notEqual(gateKind(card),'documentary',tmdbId);
 assert.notEqual(cleanup({...card,tmdbId:String(Number(tmdbId)+1)}),expected,'another id is not reached '+tmdbId);
 assert.notEqual(cleanup({...card,runtime:runtime+7}),expected,'runtime mismatch '+tmdbId);
 assert.notEqual(cleanup({...card,year:(year??2000)+1}),expected,'year mismatch '+tmdbId);
 assert.notEqual(cleanup({...card,title:title+' II'}),expected,'title mismatch '+tmdbId);
 assert.notEqual(cleanup({...card,genres:[...genres,'драма']}),expected,'feature genre '+tmdbId);
}
// The detail gate still reads these cards as before: an empty genre list is held, Music alone verifies.
assert.equal(gateKind({id:'tmdb_1623086',tmdbId:'1623086',title:'Арктика. Очищение',year:2020,runtime:55,genres:[],synopsis:'Экспедиция.'}),'unclassified');
assert.equal(gateKind({id:'tmdb_450202',tmdbId:'450202',title:'Britney Spears: Apple Music Festival',year:2016,runtime:88,genres:music,synopsis:'Описание отсутствует'}),null);
// ADR 0172: a film the owner retired cannot be admitted again by a new observation key, by an owner confirmation, or on the first pass before any detail read.
function retired(key,year,extra={}){return policyBound(key,'Britney Spears: Apple Music Festival',year,88,'450202',['музыка'],{overview:'Описание отсутствует',genreIds:[10402],...extra});}
for(const [key,year] of [['britney spears apple music festival|2016',2016],['britney spears apple music festival|2017',2017],['britney spears apple music festival|',null]]){
 const out=retired(key,year);
 assert.equal(out.outcome,'candidate_decision',key);
 assert.equal(out.reason,'owner_policy_excluded',key);
 assert.equal(out.candidateDecision.status,'no_confident_match',key);
 assert.equal(out.transition,null,key);
}
const retiredOwner={authority:'owner',tmdbId:'450202',evidence:{authority:'owner',reviewed:true,tmdbId:'450202'}};
assert.equal(retired('britney spears apple music festival|2016',2016,{confirmation:retiredOwner}).reason,'owner_policy_excluded');
{ // first pass, before any detail read: a confirmation without detail is refused as well
 const scored=score(observe('britney spears apple music festival|2016','Britney Spears: Apple Music Festival',2016,88),[film('450202','Britney Spears: Apple Music Festival',2016,88)]);
 assert.equal(bound(scored).reason,'owner_policy_excluded');
 assert.equal(bound(scored,{confirmation:{authority:'owner',tmdbId:'450202',evidence:{authority:'owner',reviewed:true,tmdbId:'450202'}}}).reason,'owner_policy_excluded');
}
// A film the catalog still holds as a current admission is not touched by the list: the writer has to retire it first.
assert.equal(retired('britney spears apple music festival|2016',2016,{film:{tmdbId:'450202',canonicalIdentity:'tmdb:450202'}}).outcome,'detail_verified');
// Every id the writer can still reach through the reviewed list is on the retired list; an unrelated id is not.
for(const id of ['450202','1126350','1603159','1623086','569928','1603299','761960','24970'])assert.equal(vm.runInContext('ownerPolicyExcludedTmdb("'+id+'")',ctx),true,id);
for(const id of ['11','42','9999999',null,''])assert.equal(ctx.api.ownerPolicyExcludedTmdb(id),false,String(id));
// A hand-kept list: 166 valid, distinct TMDB ids (160 retired by the writer by 2026-11-18T14:30Z plus the six reviewed ids), no empty member, the six reviewed ids included.
{
 const retiredIds=vm.runInContext('[...OWNER_POLICY_EXCLUDED_TMDB_IDS]',ctx);
 assert.equal(retiredIds.length,166);
 assert.ok(retiredIds.every(id=>/^[1-9]\d{0,11}$/.test(id)),'every member is a plain TMDB id, none empty');
 assert.equal(new Set(retiredIds).size,retiredIds.length);
 for(const id of ['450202','1126350','1603159','1623086','569928','1603299'])assert.ok(retiredIds.includes(id),id);
}
