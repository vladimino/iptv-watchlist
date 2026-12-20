// AIR-903. GET /api/enrichment/view is not the Finds pin. It overlays sealed programme
// members, published watchlist.json, current Watchlist lids (SELECT lid FROM
// watchlist_member) and verified movie TMDB holders of those lids (AIR-697). It does
// not dump epg/discovered-films.json, does not composeWatchlistRead, does not overlay
// the completed-read catalogFilms dump, and does not page overlayFactView of every
// fact-bearing ratings_view row. GET writes nothing.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

const workerSrc=fs.readFileSync('src/worker.js','utf8');
const enrichmentSrc=fs.readFileSync('src/enrichment.js','utf8');
const viewStart=enrichmentSrc.indexOf('async function enrichmentView');
const viewEnd=enrichmentSrc.indexOf('\nasync function attachEnrichmentPersonal');
assert.ok(viewStart>0&&viewEnd>viewStart,'enrichmentView is present');
const viewFn=enrichmentSrc.slice(viewStart,viewEnd);
assert.equal(/\bcomposeWatchlistRead\s*\(/.test(viewFn),false,'the view GET does not composeWatchlistRead');
assert.equal(viewFn.includes("loadJSON(pinned,'epg/discovered-films.json')"),false,'the view GET does not load the Discovery catalog dump');
assert.ok(viewFn.includes('watchlistViewMembers'),'the view pins current member lids');
assert.ok(viewFn.includes('viewSealedProgramme'),'the view reads the sealed programme, not the completed catalogFilms dump');
assert.ok(viewFn.includes('overlayViewFactPredictions'),'the view overlays the bounded key set');
assert.equal(/\bderivedViewIndex\s*\(/.test(viewFn),false,'the live view GET does not call derivedViewIndex');
assert.ok(viewFn.includes('screenOnly:true'),'freshness genres are on-screen ids, not off-page extras');
assert.equal(/\.overlayFactView\s*\(/.test(viewFn),false,'the view GET does not call overlayFactView');

const overlayStart=workerSrc.indexOf('async function overlayViewFactPredictions');
const overlayEnd=workerSrc.indexOf('\nasync function catalogAvailableRoute');
assert.ok(overlayStart>0&&overlayEnd>overlayStart,'overlayViewFactPredictions is present');
const overlayFn=workerSrc.slice(overlayStart,overlayEnd);
assert.ok(overlayFn.includes('catalog:{}'),'the view overlay does not pass the Discovery catalog object');
assert.ok(overlayFn.includes("programme:{films:programme?.films||[]}"),'overlay IN is sealed programme members, not catalogFilms');
assert.equal(overlayFn.includes('catalogFilms'),false,'the view overlay does not IN completed-read catalogFilms');
assert.equal(/\.overlayFactView\s*\(/.test(overlayFn),false,'the view overlay does not dump every ratings_view fact row');
assert.equal(overlayFn.includes('projectItems'),false,'the view overlay does not projectItems extras');
assert.ok(overlayFn.includes('verifiedLetterboxdMovies'),'AIR-697 holders of current lids are IN-overlaid');

const sealedStart=workerSrc.indexOf('async function viewSealedProgramme');
const sealedEnd=workerSrc.indexOf('\n// The one read of the EPG run start');
assert.ok(sealedStart>0&&sealedEnd>sealedStart,'viewSealedProgramme is present');
const sealedFn=workerSrc.slice(sealedStart,sealedEnd);
assert.ok(sealedFn.includes('readSealedDocumentAt'),'D1 view programme is the sealed members document');
assert.equal(sealedFn.includes('readDocumentAt'),false,'the view does not take the completed programme read');
assert.equal(sealedFn.includes('completeProgramme'),false,'the view does not complete assigned discovery shows into catalogFilms');

const membersStart=workerSrc.indexOf('async function watchlistViewMembers');
const membersEnd=workerSrc.indexOf('\n// AIR-903. GET /api/enrichment/view reads the sealed programme');
assert.ok(membersStart>0&&membersEnd>membersStart,'watchlistViewMembers is present');
const membersFn=workerSrc.slice(membersStart,membersEnd);
assert.ok(membersFn.includes('readCurrentMembers'),'current lids are WatchlistD1.readCurrentMembers');
assert.equal(/\bcomposeWatchlistRead\s*\(/.test(membersFn),false,'lid pin does not composeWatchlistRead');
assert.equal(membersFn.includes('readCurrent('),false,'lid pin does not dump snapshot titles');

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
assert.ok(aliasFn.includes('memberIds'),'alias copy is the current lid set');

const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);

const calls={view:[],project:[],facts:0};
context.RatingsD1={
 overlayView:async()=>{throw new Error('overlayView is not the view GET path');},
 overlayFactView:async(env,index)=>{
  calls.facts++;
  return {...index,ratedOnly:{actualRating:4,watched:true}};
 },
 viewItems:async(env,chunk,base)=>{
  calls.view.push([...chunk]);
  const next={...base};
  for(const id of chunk)next[id]={...(next[id]||{}),...(id==='w1'?{actualRating:3.5,watched:true}:{})};
  return next;
 }
};
context.PredictionD1={
 projectItems:async(env,chunk,base)=>{
  calls.project.push([...chunk]);
  const next={...base};
  for(const id of chunk)next[id]={...(next[id]||{}),prediction:{predictedRating:3}};
  return next;
 }
};

const overlaid=await vm.runInContext(`overlayViewFactPredictions({},{
 programme:{films:[{id:'w1',tmdbId:'42'}],catalogFilms:[{id:'tmdb_90',tmdbId:'90'}]},
 watchlist:{films:[{id:'new1',tmdbId:'91'}]},
 lids:['added-after']
})`,context);
const inKeys=new Set(calls.view.flat());
assert.ok(inKeys.has('w1')&&inKeys.has('tmdb_42'),'programme films are in the IN set');
assert.ok(inKeys.has('new1')&&inKeys.has('tmdb_91'),'published watchlist is in the IN set');
assert.ok(inKeys.has('added-after'),'current lids added after publication are in the IN set');
assert.equal(inKeys.has('tmdb_90')||inKeys.has('tmdb_9999'),false,'completed-read catalogFilms are not IN-overlaid');
assert.equal(calls.facts,0,'overlayFactView is not the view GET path');
assert.equal(overlaid.w1.actualRating,3.5,'on-screen members keep their real rating overlay');
assert.equal(overlaid.w1.watched,true,'on-screen members keep their watched mark');
assert.equal(overlaid.ratedOnly,undefined,'Personal-only keys outside the page are not dumped');
assert.equal(calls.project.some(chunk=>chunk.includes('ratedOnly')),false,'off-page extras are not projectItems');

const reader=context.CanonicalCatalogReader;
context.CanonicalCatalogReader={verifiedLetterboxdMovies:async(_env,wanted)=>{calls.verified=[...wanted];return [['added-after','90']];}};
calls.view.length=0;calls.project.length=0;calls.facts=0;
const holders=await vm.runInContext(`overlayViewFactPredictions({DB:{}},{
 programme:{films:[{id:'w1',tmdbId:'42'}],catalogFilms:[{id:'tmdb_9999',tmdbId:'9999'}]},
 watchlist:{films:[{id:'new1'}]},
 lids:['added-after']
})`,context);
context.CanonicalCatalogReader=reader;
const holderKeys=new Set(calls.view.flat());
assert.deepEqual(calls.verified,['added-after'],'verified movie lookup is the current lid set');
assert.ok(holderKeys.has('tmdb_90'),'the verified movie holder of a current lid is IN-overlaid');
assert.equal(holderKeys.has('tmdb_9999'),false,'completed-read catalogFilms stay out of the IN set');
assert.equal(calls.facts,0,'verified-holder overlay still skips overlayFactView');
assert.equal(holders.ratedOnly,undefined,'off-page extras stay off the view body');

console.log('enrichment view bounded: sealed programme, no catalogFilms, no overlayFactView dump');
