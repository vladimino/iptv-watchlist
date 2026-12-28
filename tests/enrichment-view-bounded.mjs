// AIR-903. GET /api/enrichment/view overlays the filtered `readFindsPage` as
// GET /api/catalog/available (~16 catalog keys) UNION current Watchlist lids (indexed
// watchlist_member / published watchlist.json, plus verified movie TMDB holders of those
// lids). It does not dump epg/discovered-films.json, does not composeWatchlistRead, does
// not overlay sealed programme members, completed-read catalogFilms, or overlayFactView
// of every fact-bearing ratings_view row. GET writes nothing.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

const workerSrc=fs.readFileSync('src/worker.js','utf8');
const enrichmentSrc=fs.readFileSync('src/enrichment.js','utf8');
const appSrc=fs.readFileSync('public/app.js','utf8');
const viewStart=enrichmentSrc.indexOf('async function viewScreen');
const viewEnd=enrichmentSrc.indexOf('\nasync function attachEnrichmentPersonal');
assert.ok(viewStart>0&&viewEnd>viewStart,'enrichmentView is present');
const viewFn=enrichmentSrc.slice(viewStart,viewEnd);
assert.equal(/\bcomposeWatchlistRead\s*\(/.test(viewFn),false,'the view GET does not composeWatchlistRead');
assert.equal(viewFn.includes("loadJSON(pinned,'epg/discovered-films.json')"),false,'the view GET does not load the Discovery catalog dump');
assert.ok(viewFn.includes('viewWatchlistOverlayFilms'),'the view GET unions current Watchlist lids into overlay IN');
assert.equal(viewFn.includes('viewSealedProgramme'),false,'the view GET does not read the sealed programme for overlay');
assert.ok(viewFn.includes("loadJSON(pinned,'programme.json')"),'the fixture seam still reads programme.json for freshness genres');
assert.ok(viewFn.includes('d1Page||liveOverlay'),'live viewItems does not dump programme.json for genres');
assert.ok(viewFn.includes('readFindsPage'),'the view GET uses the same Finds page SQL as catalog/available');
assert.ok(viewFn.includes('findsPageInput'),'the view GET shares Finds page filters, floor and LIMIT');
assert.ok(viewFn.includes('overlayViewFactPredictions'),'the view overlays the bounded key set');
assert.ok(viewFn.includes('availablePageEmpty'),'started/rewatch/minActual is an empty Finds slice; current lids still overlay');
assert.equal(/\bderivedViewIndex\s*\(/.test(viewFn),false,'the live view GET does not call derivedViewIndex');
assert.ok(viewFn.includes('screenOnly:true'),'freshness genres are on-screen ids, not off-page extras');
assert.equal(/\.overlayFactView\s*\(/.test(viewFn),false,'the view GET does not call overlayFactView');
assert.ok(viewFn.includes('enrichmentView(env,request)')||viewFn.includes('async function enrichmentView(env,request)'),'the view GET takes the request so it can honor the current filters');

assert.ok(appSrc.includes('function enrichmentViewUrl()'),'the client sends the same filter query as Finds');
assert.equal((appSrc.match(/fetchUserRead\(enrichmentViewUrl\(\)/g)||[]).length,1,'the view GET is one read of the filtered page');
assert.ok(appSrc.includes('if(enrichmentFilterKey!==null&&enrichmentFilterKey!==filterKey)loadEnrichment()'),'a filter change reloads the view overlay');

const overlayStart=workerSrc.indexOf('async function overlayViewFactPredictions');
const overlayEnd=workerSrc.indexOf('\nasync function catalogAvailableRoute');
assert.ok(overlayStart>0&&overlayEnd>overlayStart,'overlayViewFactPredictions is present');
const overlayFn=workerSrc.slice(overlayStart,overlayEnd);
assert.ok(overlayFn.includes('catalog:{}'),'the view overlay does not pass the Discovery catalog object');
assert.ok(overlayFn.includes('programme:{films:pageFilms||[]}'),'overlay IN of the Finds page is not sealed programme members');
assert.ok(overlayFn.includes('watchlist:{films:watchlistFilms||[]}'),'overlay IN unions current Watchlist films');
assert.equal(overlayFn.includes("watchlist:{films:[]}"),false,'the remaining path is not an empty watchlist stub');
assert.equal(overlayFn.includes('catalogFilms'),false,'the view overlay does not IN completed-read catalogFilms');
assert.equal(/\.overlayFactView\s*\(/.test(overlayFn),false,'the view overlay does not dump every ratings_view fact row');
assert.equal(overlayFn.includes('projectItems'),false,'the view overlay does not projectItems extras');
const membersStart=workerSrc.indexOf('async function viewWatchlistOverlayFilms');
const membersEnd=workerSrc.indexOf('\nasync function overlayViewFactPredictions');
assert.ok(membersStart>0&&membersEnd>membersStart,'viewWatchlistOverlayFilms is present');
const membersFn=workerSrc.slice(membersStart,membersEnd);
assert.ok(membersFn.includes('watchlistViewMembers'),'live overlay lids are SELECT lid FROM watchlist_member');
assert.ok(membersFn.includes('verifiedLetterboxdMovies'),'AIR-697 holders of current lids join the IN set');
assert.ok(membersFn.includes("loadJSON(env,'watchlist.json')"),'fixture / legacy remaining path is published watchlist.json');
assert.equal(membersFn.includes('viewSealedProgramme'),false,'watchlist overlay does not IN sealed programme members');

const helperStart=workerSrc.indexOf('function findsPageInput');
const helperEnd=workerSrc.indexOf('\nfunction findsPageOverlayFilms');
assert.ok(helperStart>0&&helperEnd>helperStart,'findsPageInput is present');
const helperFn=workerSrc.slice(helperStart,helperEnd);
assert.ok(helperFn.includes('availableGenreNeedles'),'genre filters match Finds');
assert.ok(helperFn.includes('availablePageSqlLimit'),'LIMIT matches Finds (16, or 80 when in-process filters need the cap)');
assert.ok(helperFn.includes('AVAILABLE_MIN_RATING'),'the Finds floor is the same min rating');
assert.ok(workerSrc.includes('const input=findsPageInput(publication,query,now,predictionScope);')&&workerSrc.includes('PublishedEpg.readFindsPage(env,input,{execute:'),'catalog/available uses the shared page input');

const genreStart=enrichmentSrc.indexOf('async function viewGenreFilms');
const genreEnd=enrichmentSrc.indexOf('\nfunction enrichmentViewBody');
assert.ok(genreStart>0&&genreEnd>genreStart,'viewGenreFilms is present');
const genreFn=enrichmentSrc.slice(genreStart,genreEnd);
assert.ok(genreFn.includes('readAdmissionsById'),'freshness genres are identity SEARCH of the request ids');
assert.ok(genreFn.includes('screenOnly'),'live view can skip off-page extras');
assert.equal(genreFn.includes("loadJSON")&&genreFn.includes('epg/discovered-films.json'),false,'viewGenreFilms does not dump the catalog');
assert.equal(genreFn.includes('loadGenreCatalog'),false,'the whole-catalog genre reader is gone');
assert.equal(genreFn.includes('catalogFilms'),false,'genre SEARCH does not walk completed catalogFilms');

const aliasStart=enrichmentSrc.indexOf('async function watchlistPredictionAliases');
const aliasEnd=enrichmentSrc.indexOf('\nasync function enrichmentView');
assert.ok(aliasStart>0&&aliasEnd>aliasStart,'watchlistPredictionAliases is present');
const aliasFn=enrichmentSrc.slice(aliasStart,aliasEnd);
assert.equal(/\bcomposeWatchlistRead\s*\(/.test(aliasFn),false,'alias copy does not composeWatchlistRead a second time');

const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);

const calls={view:[],project:[],facts:0,page:null};
context.RatingsD1={
 overlayView:async()=>{throw new Error('overlayView is not the view GET path');},
 overlayFactView:async(env,index)=>{
  calls.facts++;
  return {...index,ratedOnly:{actualRating:4,watched:true}};
 },
 viewItems:async(env,chunk,base)=>{
  calls.view.push([...chunk]);
  const next={...base};
  for(const id of chunk)next[id]={...(next[id]||{}),...(id==='tmdb_11'?{actualRating:3.5,watched:false,prediction:{predictedRating:4.2}}:id==='w1'?{actualRating:1}:{})};
  return next;
 },
 routeRead:async()=>({handled:false})
};
context.PredictionD1={
 projectItems:async(env,chunk,base)=>{
  calls.project.push([...chunk]);
  const next={...base};
  for(const id of chunk)next[id]={...(next[id]||{}),prediction:next[id]?.prediction||{predictedRating:3}};
  return next;
 },
 routeRead:async()=>({handled:false})
};

const overlaid=await vm.runInContext(`overlayViewFactPredictions({},{
 pageFilms:[{id:'tmdb_11',tmdbId:'11'}],
 watchlistFilms:[{id:'w1'}]
})`,context);
const inKeys=new Set(calls.view.flat());
assert.ok(inKeys.has('tmdb_11'),'Finds page catalog keys are in the IN set');
assert.ok(inKeys.has('w1'),'current Watchlist lids are in the IN set');
assert.equal(inKeys.has('new1')||inKeys.has('added-after'),false,'sealed programme members that are not current lids are not IN-overlaid');
assert.equal(inKeys.has('tmdb_90')||inKeys.has('tmdb_9999'),false,'completed-read catalogFilms are not IN-overlaid');
assert.equal(calls.facts,0,'overlayFactView is not the view GET path');
assert.equal(overlaid.tmdb_11.actualRating,3.5,'on-page films keep their real rating overlay');
assert.equal(overlaid.w1.actualRating,1,'a current Watchlist lid keeps its real rating overlay');
assert.equal(overlaid.ratedOnly,undefined,'Personal-only keys outside the page are not dumped');
assert.equal(calls.project.some(chunk=>chunk.includes('ratedOnly')),false,'off-page extras are not projectItems');

calls.view.length=0;calls.project.length=0;
const pageOnly=await vm.runInContext(`overlayViewFactPredictions({},{
 pageFilms:[{id:'tmdb_11',tmdbId:'11'}]
})`,context);
assert.ok(new Set(calls.view.flat()).has('tmdb_11'));
assert.equal(pageOnly.w1,undefined,'a Watchlist lid is not invented when watchlistFilms is omitted');

const emptyPage=await vm.runInContext('overlayViewFactPredictions({},{})',context);
assert.equal(emptyPage.tmdb_11,undefined,'an empty Finds page with no lids overlays nothing');
assert.equal(calls.facts,0,'an empty page still skips overlayFactView');
calls.view.length=0;
const lidsOnly=await vm.runInContext(`overlayViewFactPredictions({},{
 pageFilms:[],
 watchlistFilms:[{id:'w1'}]
})`,context);
assert.ok(new Set(calls.view.flat()).has('w1'),'startedOnly still overlays current lids');
assert.equal(lidsOnly.w1.actualRating,1);
assert.equal(lidsOnly.tmdb_11,undefined,'startedOnly does not overlay the Finds page');

const input=vm.runInContext(`findsPageInput(
 {programmeRunId:'run-1',generation:4},
 {channels:new Set(['One']),genres:['Драма'],period:'archive',lastChanceOnly:true,minPrediction:4.5,minProbability:0.8,search:'',mechanics:[],moods:[],execution:[],from:1900,to:null,maxRuntime:null,actors:['person:a1'],directors:[]},
 1e12,
 null
)`,context);
assert.equal(input.programmeRunId,'run-1');
assert.equal(input.generation,4);
assert.equal([].concat(input.channels).join(','),'One');
assert.equal(input.period,'archive');
assert.equal(input.lastChanceOnly,true);
assert.ok(input.minRating>=4,'the Finds floor is at least 4');
assert.ok(input.limit<=80,'LIMIT stays at the Finds cap');
assert.equal(input.predictionAuthority,'legacy');
assert.equal(JSON.stringify(vm.runInContext("findsPageOverlayFilms({tmdbIds:['11','not-a-tmdb']})",context)),JSON.stringify([{id:'tmdb_11',tmdbId:'11'}]));

context.PublishedEpg={
 currentGeneration:async()=>({programmeRunId:'run-1',phase:'published',generation:4,fence:'f'}),
 readFindsPage:async(_env,query)=>{
  calls.page=query;
  return {tmdbIds:['11'],shows:[]};
 }
};
vm.runInContext('pinWatchlistForFinds=async(env,box)=>{box.gate={state:"d1",writes:"open",generation:1};return {films:[]};}',context);
vm.runInContext('watchlistStill=async()=>{}',context);
vm.runInContext('viewWatchlistOverlayFilms=async()=>({films:[{id:"w1"}],lids:["w1"]})',context);
calls.view.length=0;calls.project.length=0;calls.facts=0;calls.page=null;
const viewEnv={epgPin:{authority:'d1',programmeRunId:'run-1',phase:'published',generation:4},BUCKET:{get:async()=>null},DB:{}};
context.viewEnv=viewEnv;
const body=await vm.runInContext(`enrichmentView(viewEnv,new Request('http://127.0.0.1/api/enrichment/view?channel=One&period=archive'))`,context);
assert.equal(calls.page.programmeRunId,'run-1','readFindsPage is the published generation');
assert.equal([].concat(calls.page.channels).join(','),'One','channel filter is forwarded to readFindsPage');
assert.equal(calls.page.period,'archive','period filter is forwarded to readFindsPage');
assert.ok(new Set(calls.view.flat()).has('tmdb_11'),'overlay IN includes the Finds page');
assert.ok(new Set(calls.view.flat()).has('w1'),'overlay IN unions current Watchlist lids');
assert.equal(body.films.tmdb_11.actualRating,3.5,'the page film keeps its real overlay');
assert.equal(body.films.w1.actualRating,1,'a current Watchlist lid keeps its real overlay');
assert.equal(body.films.ratedOnly,undefined,'off-page Personal keys stay off the body');
assert.equal(calls.facts,0,'live enrichmentView still skips overlayFactView');

calls.view.length=0;calls.page=null;
const empty=await vm.runInContext(`enrichmentView(viewEnv,new Request('http://127.0.0.1/api/enrichment/view?started=1'))`,context);
assert.equal(calls.page,null,'startedOnly does not call readFindsPage');
assert.equal(empty.films.tmdb_11,undefined,'startedOnly does not overlay the Finds page');
assert.equal(empty.films.w1.actualRating,1,'startedOnly still overlays current Watchlist lids');

// Fixture derivedViewIndex seam: no viewItems. Overlay is the planted index; freshness genres
// come from programme.json so an unaffected drama is not fail-closed stale.
{
 const savedView=context.RatingsD1.viewItems,savedProject=context.PredictionD1.projectItems;
 delete context.RatingsD1.viewItems;
 delete context.PredictionD1.projectItems;
 const now=Date.now();
 const fixtureRecords=new Map([
  ['programme.json',JSON.stringify({runId:'r2',films:[{id:'A',tmdbId:'101',title:'A',genres:['Драма'],shows:[{start:now}]}],watchlistCount:1})],
  ['enrichment/view-index.json',JSON.stringify({A:{prediction:{predictedRating:4,probability4Plus:.72,tasteProfileVersion:1,tasteProfileHash:'h',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1},fingerprintHash:'f',fingerprint:{fingerprintHash:'f',plotMechanics:['heist']},impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1,plotMechanics:['heist']}}})],
  ['enrichment/profile/current.json',JSON.stringify({version:1,profileHash:'h',updatedAt:new Date(now).toISOString(),profile:{horrorPreferences:'Rules matter'},lineage:[]})]
 ]);
 const fixtureEnv={BUCKET:{get:async key=>fixtureRecords.has(key)?{json:async()=>JSON.parse(fixtureRecords.get(key)),text:async()=>fixtureRecords.get(key)}:null}};
 context.fixtureEnv=fixtureEnv;
 const fixtureBody=await vm.runInContext(`enrichmentView(fixtureEnv,new Request('http://127.0.0.1/api/enrichment/view'))`,context);
 assert.equal(fixtureBody.films.A.prediction.stale,false,'fixture overlay judges planted keys with programme.json genres');
 context.RatingsD1.viewItems=savedView;
 context.PredictionD1.projectItems=savedProject;
}

// Read cost: the film_id view classifies identity set-wise (one batch), not one snapshot statement per few keys and again at the closing fence.
assert.ok(enrichmentSrc.includes('scope.read(keys,canonicalMoodFacet,null,{setWise:true})'),'the film_id view resolves identity set-wise');

console.log('enrichment view bounded: Finds page UNION current lids, current filters, no programme dump, no overlayFactView');
