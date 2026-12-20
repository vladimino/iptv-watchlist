// AIR-903. GET /api/enrichment/view is not the Finds pin. It overlays programme, published
// watchlist.json, programme catalogFilms and current Watchlist lids (SELECT lid FROM
// watchlist_member). It does not dump epg/discovered-films.json and does not composeWatchlistRead.
// Personal keys outside those documents come from overlayFactView, then projectItems of the keys
// that overlay added. GET writes nothing.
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
assert.ok(viewFn.includes('overlayViewFactPredictions'),'the view overlays the bounded key set');
assert.equal(/\bderivedViewIndex\s*\(/.test(viewFn),false,'the live view GET does not call derivedViewIndex');

const overlayStart=workerSrc.indexOf('async function overlayViewFactPredictions');
const overlayEnd=workerSrc.indexOf('\nasync function catalogAvailableRoute');
assert.ok(overlayStart>0&&overlayEnd>overlayStart,'overlayViewFactPredictions is present');
const overlayFn=workerSrc.slice(overlayStart,overlayEnd);
assert.ok(overlayFn.includes('catalog:{}'),'the view overlay does not pass the Discovery catalog object');
assert.ok(overlayFn.includes('catalogFilms'),'programme catalogFilms stay in the IN set');
assert.ok(overlayFn.includes('overlayFactView'),'Personal-only keys come from overlayFactView');
assert.ok(overlayFn.includes('projectItems'),'new overlayFactView keys are projectItems, not a catalog dump');

const membersStart=workerSrc.indexOf('async function watchlistViewMembers');
const membersEnd=workerSrc.indexOf('\n// The one read of the EPG run start');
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
assert.equal(genreFn.includes("loadJSON")&&genreFn.includes('epg/discovered-films.json'),false,'viewGenreFilms does not dump the catalog');
assert.equal(genreFn.includes('loadGenreCatalog'),false,'the whole-catalog genre reader is gone');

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
  for(const id of chunk)next[id]={...(next[id]||{})};
  return next;
 }
};
context.PredictionD1={
 projectItems:async(env,chunk,base)=>{
  calls.project.push([...chunk]);
  const next={...base};
  for(const id of chunk)next[id]={...(next[id]||{}),...(id==='ratedOnly'?{prediction:{predictedRating:3}}: {})};
  return next;
 }
};

const overlaid=await vm.runInContext(`overlayViewFactPredictions({},{
 programme:{films:[{id:'w1',tmdbId:'42'}],catalogFilms:[{id:'tmdb_90',tmdbId:'90'}]},
 watchlist:{films:[{id:'new1',tmdbId:'90'}]},
 lids:['added-after']
})`,context);
const inKeys=new Set(calls.view.flat());
assert.ok(inKeys.has('w1')&&inKeys.has('tmdb_42'),'programme films are in the IN set');
assert.ok(inKeys.has('new1')&&inKeys.has('tmdb_90'),'published watchlist and catalogFilms are in the IN set');
assert.ok(inKeys.has('added-after'),'current lids added after publication are in the IN set');
assert.equal(inKeys.has('tmdb_9999'),false,'a catalog-only key outside the published documents is not IN-overlaid');
assert.equal(calls.facts,1,'overlayFactView runs after the published-document IN');
assert.ok(calls.project.some(chunk=>chunk.includes('ratedOnly')),'overlayFactView-only keys are projectItems');
assert.equal(overlaid.ratedOnly.prediction.predictedRating,3);
assert.equal(overlaid.ratedOnly.actualRating,4);

console.log('enrichment view bounded: no catalog dump, lid SQL, overlayFactView extras projectItems');
