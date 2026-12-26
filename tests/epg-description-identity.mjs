// ADR 0316: a long EPG description that is almost verbatim the TMDB overview confirms a short-title, adjacent-year identity, and nothing else.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const ctx=vm.createContext({Map,Set,JSON});
vm.runInContext(['src/domain/scored-resolution.js','src/domain/resolution-acceptance.js'].map(file=>fs.readFileSync(file,'utf8')).join('\n')+'\nglobalThis.api={scoreFilmResolution,acceptScoredIdentity,descriptionSimilarity};',ctx);
const {scoreFilmResolution,acceptScoredIdentity,descriptionSimilarity}=ctx.api;

// Invented text: no provider content in fixtures.
const OVERVIEW='Группа друзей неожиданно оказывается внутри телевизора и вынуждена пройти через все передачи подряд, чтобы вернуться домой. Пока зрители спорят о пульте, герои учатся слушать друг друга, ссорятся из-за рекламы и понимают, что выключить экран гораздо труднее, чем кажется на первый взгляд.';
const card=(tmdbId,year,extra={})=>({tmdbId,title:'Zомбоящик',original:'Zомбоящик',year,runtime:62,...extra});
const observation={key:'zомбоящик|2017',title:'Zомбоящик',normalizedTitle:'zомбоящик',year:2017,duration:59,durations:[59],description:OVERVIEW};
const movie={id:'500',title:'Zомбоящик',original:'Zомбоящик',aliases:[],year:2018,runtime:62,overview:OVERVIEW,genres:[{id:35,name:'комедия'}]};
function run({observed={},detail={},candidates=[card('500',2018)],namesakes=[],...extra}={}){
 const seen={...observation,...observed};
 const score=scoreFilmResolution({observation:seen,candidates});
 assert.equal(score.status,'accepted');
 return acceptScoredIdentity({score,observationKey:seen.key,pinnedProgrammeRunId:'run',observationProgrammeRunId:'run',discovery:{eligible:true,activity:'current'},observation:seen,newFilm:true,namesakes,tmdbDetail:{authority:'tmdb_detail',tmdbId:'500',evidence:{movie:{...movie,...detail}}},...extra});
}
const held=result=>{assert.equal(result.namesakeSearch,undefined);assert.equal(result.outcome,'needs_verification');assert.equal(result.reason,'short_title_adjacent_year');assert.equal(result.transition,null);};

// The owner's case: one word, one year apart, three minutes apart, the same description.
const confirmed=run();
assert.equal(confirmed.outcome,'detail_verified');
assert.equal(confirmed.transition.detail.descriptionMatch,1);
// Punctuation, case, «ё» and a short provider prefix do not matter.
assert.equal(run({observed:{description:'Комедия. '+OVERVIEW.toUpperCase().replaceAll(',','')}}).outcome,'detail_verified');

held(run({observed:{description:null}}));
held(run({observed:{description:OVERVIEW.split(' ').slice(0,20).join(' ')},detail:{overview:OVERVIEW.split(' ').slice(0,20).join(' ')}}));
held(run({observed:{description:OVERVIEW.split(' ').slice(0,30).join(' ')}}));
held(run({observed:{description:OVERVIEW.replace('телевизора','холодильника').replace('пульте','ужине').replace('рекламы','погоды')}}));
held(run({detail:{overview:''}}));
// Runtime must pass the strict new-film tolerance, not only the wide detail tolerance.
held(run({observed:{duration:45,durations:[45]}}));
// Another known film of the same title holds, from the catalog or from the search hits, whatever its year.
held(run({competitors:[{tmdbId:'501',title:'Zомбоящик',original:'Zомбоящик',aliases:[],year:1995}]}));
held(run({candidates:[card('500',2018),card('501',1995,{runtime:90})]}));
// The TMDB search without a year: not run yet asks for it, another film of the title holds, the accepted one alone does not.
const unsearched=run({namesakes:null});
assert.equal(unsearched.reason,'short_title_adjacent_year');
assert.equal(unsearched.namesakeSearch,true);
held(run({namesakes:[{tmdbId:'500'},{tmdbId:'502'}]}));
assert.equal(run({namesakes:[{tmdbId:'500'}]}).outcome,'detail_verified');
// Other rules are untouched.
assert.equal(run({competitors:[{tmdbId:'501',title:'Zомбоящик',original:'',aliases:[],year:2017}]}).reason,'detail_competing_version');
assert.equal(run({detail:{genres:[{id:99,name:'документальный'}]}}).reason,'documentary_excluded');

assert.equal(descriptionSimilarity(OVERVIEW,OVERVIEW),1);
assert.equal(descriptionSimilarity('коротко','коротко'),null);
// The ingest keeps 700 characters of a programme description (src/sources.js), so a longer overview is compared at that cut.
assert.match(fs.readFileSync('src/sources.js','utf8'),/description\.slice\(0,700\)/);
const long=Array.from({length:5},(_,part)=>OVERVIEW.replaceAll(' ',' '+['','раз ','два ','три ','четыре '][part])).join('\n');
assert.ok(long.length>1200);
const stored=long.replace(/\s+/g,' ').slice(0,700);
assert.ok(descriptionSimilarity(stored,long)>=.99);
assert.equal(run({observed:{description:stored},detail:{overview:long.slice(0,2000)}}).outcome,'detail_verified');
assert.equal(descriptionSimilarity('Комедия. '+stored.slice(0,691),long)>=.9,true,'a short provider prefix shifts the cut');
// A provider text that is shorter than the ingest cut and stops early is not the overview.
held(run({observed:{description:long.slice(0,500)},detail:{overview:long}}));
console.log('epg-description-identity ok');
