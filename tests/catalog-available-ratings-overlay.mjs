import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903. GET /api/catalog/available overlays ratings_view by primary-key IN of the request's own
// keys (catalog, programme, watchlist, metadata lids that share those TMDB ids), including the
// production DORMANT_SEAM legacy path. It does not page alias_id>? ORDER BY alias_id LIMIT 300 and
// does not loadJSON enrichment/view-index.json. GET writes nothing.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import * as L from './prediction-p17e-bundle-lib.mjs';

const workerSrc=fs.readFileSync('src/worker.js','utf8');
const start=workerSrc.indexOf('async function catalogAvailableRoute');
const end=workerSrc.indexOf('\nasync function personReaderMark');
assert.ok(start>0&&end>start,'catalogAvailableRoute is present');
const route=workerSrc.slice(start,end);
assert.equal(route.includes("loadJSON(env,ENRICHMENT_KEY+'view-index.json')"),false,'legacy Finds GET does not loadJSON the derived view');
assert.equal(route.includes('derivedViewIndex(env,{ratingsOnly:true})'),false,'Finds GET does not page the ratings-only view');
const filmStart=workerSrc.indexOf('async function catalogFilmRoute');
const filmEnd=workerSrc.indexOf('\nasync function catalogWatchedRoute');
assert.ok(filmStart>0&&filmEnd>filmStart,'catalogFilmRoute is present');
const filmRoute=workerSrc.slice(filmStart,filmEnd);
assert.ok(filmRoute.includes('ratingsReady'),'the film page skips the whole index when ratings are ready');
assert.ok(filmRoute.includes("authority?.mode==='d1'"),'the film page skips derivedViewIndex only when prediction is also d1');
assert.equal(filmRoute.includes('derivedViewIndex(env,{ratingsOnly:true})'),false,'the film page does not page the ratings-only view');
assert.ok(filmRoute.includes('return derivedViewIndex(env)'),'an uninstalled prediction domain still takes the derived seed');
assert.ok(filmRoute.includes('RatingsD1.viewItems'),'the film page overlays the verified keys with viewItems');
assert.ok(route.includes('overlayFindsRatings'),'Finds GET overlays ratings after catalog and metadata');
assert.ok(route.includes('ratingsOnly:!!predictionScope'),'the live DORMANT_SEAM path still calls overlayFindsRatings');
assert.match(route,/d1Page\?\{catalog,programme:\{films:\[\]\},watchlist:\{films:\[\]\},metadata\}/,'D1 page overlay is the catalog page, not programme/watchlist members');
assert.ok(workerSrc.includes('viewItems(env,ids.slice')||workerSrc.includes('RatingsD1.viewItems(env,ids.slice'),'Finds GET uses the bounded viewItems IN');
assert.ok(workerSrc.includes('PredictionD1.projectItems(env,ids.slice'),'the legacy path overlays forecasts by PK IN, not derivedIndex pages');
assert.equal(/alias_id>\?/.test(route),false);

const enrichmentSrc=fs.readFileSync('src/enrichment.js','utf8');
const viewStart=enrichmentSrc.indexOf('async function enrichmentView');
const viewEnd=enrichmentSrc.indexOf('\nasync function attachEnrichmentPersonal');
assert.ok(viewStart>0&&viewEnd>viewStart,'enrichmentView is present');
const viewFn=enrichmentSrc.slice(viewStart,viewEnd);
assert.ok(viewFn.includes('overlayViewFactPredictions'),'GET /api/enrichment/view overlays PK IN of the Finds page UNION current lids');
assert.ok(viewFn.includes('readFindsPage'),'the view GET uses the same readFindsPage as catalog/available');
assert.ok(viewFn.includes('findsPageInput'),'the view GET shares Finds filters, floor and LIMIT');
assert.ok(viewFn.includes('viewWatchlistOverlayFilms'),'the view GET unions current Watchlist lids into overlay IN');
assert.equal(viewFn.includes('viewSealedProgramme'),false,'the view GET does not overlay sealed programme members');
assert.equal(/\bcomposeWatchlistRead\s*\(/.test(viewFn),false,'the view GET does not compose the Watchlist document');
assert.equal(viewFn.includes("loadJSON(pinned,'epg/discovered-films.json')"),false,'the view GET does not dump the Discovery catalog');
assert.ok(viewFn.includes('readViewIndex(pinned)'),'a world without overlayFindsRatings still derives');
assert.equal(/\bderivedViewIndex\s*\(/.test(viewFn),false,'the live view GET does not call derivedViewIndex');
assert.ok(viewFn.includes('pruneEmptyViewIndex'),'the view body drops empty overlay shells');
assert.ok(viewFn.includes('findsRatingsOverlayReady'),'empty-shell prune is only the live viewItems overlay');
assert.ok(workerSrc.includes('function findsPageInput'),'Finds and the view GET share one page input');
const viewOverlayStart=workerSrc.indexOf('async function overlayViewFactPredictions');
const viewOverlayEnd=workerSrc.indexOf('\nasync function catalogAvailableRoute');
assert.ok(viewOverlayStart>0&&viewOverlayEnd>viewOverlayStart,'overlayViewFactPredictions is present');
assert.equal(/\.overlayFactView\s*\(/.test(workerSrc.slice(viewOverlayStart,viewOverlayEnd)),false,'the view overlay does not dump every ratings_view fact row');
const footerStart=enrichmentSrc.indexOf('async function footerViewIndex');
const footerEnd=enrichmentSrc.indexOf('\nasync function canonicalFooterIndex');
assert.ok(footerStart>0&&footerEnd>footerStart,'footerViewIndex is present');
const footerFn=enrichmentSrc.slice(footerStart,footerEnd);
assert.ok(footerFn.includes('overlayFindsRatings'),'the live footer overlays PK IN of documents that were read');
assert.ok(footerFn.includes('overlayFactView'),'Personal-only collection keys come from overlayFactView, not a whole-index page');
assert.ok(footerFn.includes('derivedViewIndex(env,{moodFacet:null})'),'the fixture seam still derives the whole index');
assert.ok(enrichmentSrc.includes('ratingsViewUserReadRefusal(error)'),'GET /api/enrichment/view maps ratings_/prediction_domain_ throws to typed 503');
assert.ok(enrichmentSrc.includes('canonicalCatalogReadRefusal(error)'),'GET /api/enrichment/view maps film_person_/canonical_read_ throws to typed 503');

assert.ok(workerSrc.includes('ratingsViewUserReadRefusal'),'a ratings_ throw on this GET is a typed 503, not a raw 502');

const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);

const ids=vm.runInContext(`findsRatingsAliasIds(
 {tmdb_593:{id:'tmdb_593',tmdbId:'593'},tmdb_2103:{id:'tmdb_2103',tmdbId:'2103'}},
 {films:[{id:'rewatch-1999',tmdbId:'42'}]},
 {films:[{id:'w2',tmdbId:'43'}]},
 {'solaris-1972':{id:'solaris-1972',tmdbId:'593'},unrelated:{id:'x',tmdbId:'1'},twin:{id:'twin',tmdbId:'700'}}
)`,context);
assert.ok(ids.includes('tmdb_593')&&ids.includes('tmdb_2103'));
assert.ok(ids.includes('solaris-1972'),'a metadata lid that shares an airing TMDB id is in the IN set');
assert.ok(ids.includes('rewatch-1999')&&ids.includes('tmdb_42'));
assert.ok(ids.includes('w2')&&ids.includes('tmdb_43'));
assert.equal(ids.includes('unrelated')||ids.includes('x')||ids.includes('twin'),false,'lids of other TMDB ids stay out');

const calls={overlay:0,view:[]};
context.RatingsD1={
 overlayView:async()=>{calls.overlay++;return {paged:true};},
 viewItems:async(env,chunk,base)=>{
  calls.view.push([...chunk]);
  const next={...base};
  for(const id of chunk)next[id]={...(next[id]||{}),...(id==='solaris-1972'?{actualRating:4}:{})};
  return next;
 }
};
const overlaid=await vm.runInContext(`overlayFindsRatings({},{
 catalog:{tmdb_593:{id:'tmdb_593',tmdbId:'593'}},
 programme:{films:[]},
 watchlist:{films:[]},
 metadata:{'solaris-1972':{id:'solaris-1972',tmdbId:'593'}}
})`,context);
assert.equal(calls.overlay,0,'overlayView is not the Finds GET path');
assert.equal(calls.view.length,1);
assert.ok(calls.view[0].includes('tmdb_593')&&calls.view[0].includes('solaris-1972'));
assert.equal(overlaid['solaris-1972'].actualRating,4);

const chunk=vm.runInContext('FINDS_RATINGS_IN',context);
assert.equal(chunk,80);
assert.ok(chunk<100,'chunks stay under the ratings-domain bind cap');
const many={};
for(let i=0;i<chunk+5;i++)many['tmdb_'+(1000+i)]={id:'tmdb_'+(1000+i),tmdbId:String(1000+i)};
context.manyCatalog=many;
calls.view.length=0;
await vm.runInContext('overlayFindsRatings({},{catalog:manyCatalog,programme:{films:[]},watchlist:{films:[]},metadata:{}})',context);
assert.equal(calls.view.length,2,'an IN list above the chunk bound is split');
assert.equal(calls.view[0].length,chunk);
assert.equal(calls.view[1].length,5);

const refused=vm.runInContext("ratingsViewUserReadRefusal(Object.assign(new Error('ratings_domain_unavailable'),{code:'ratings_domain_unavailable'}))",context);
assert.equal(refused.status,503);
assert.equal((await refused.json()).code,'ratings_domain_unavailable');
const predictionRefused=vm.runInContext("ratingsViewUserReadRefusal(Object.assign(new Error('prediction_domain_unavailable'),{code:'prediction_domain_unavailable'}))",context);
assert.equal(predictionRefused.status,503);
assert.equal(vm.runInContext("ratingsViewUserReadRefusal(new Error('D1 DB is overloaded'))",context),null);

let projects=0;
context.PredictionD1={projectItems:async(env,chunk,base)=>{projects++;return base;}};
await vm.runInContext(`overlayFindsRatings({},{
 catalog:{tmdb_593:{id:'tmdb_593',tmdbId:'593'}},
 programme:{films:[]},
 watchlist:{films:[]},
 metadata:{}
})`,context);
assert.ok(projects>0,'the live DORMANT_SEAM overlay also projectItems');
projects=0;
await vm.runInContext(`overlayFindsRatings({},{
 catalog:{tmdb_593:{id:'tmdb_593',tmdbId:'593'}},
 programme:{films:[]},
 watchlist:{films:[]},
 metadata:{}
},{ratingsOnly:true})`,context);
assert.equal(projects,0,'the scoped film_id overlay skips projectItems');

const previousView=context.RatingsD1.viewItems,previousProject=context.PredictionD1.projectItems;
context.RatingsD1.viewItems=async()=>({owned:false,handled:false,changed:0});
context.PredictionD1.projectItems=async()=>({owned:false,handled:false,changed:0});
context.derivedFallback=0;
vm.runInContext('globalThis.__prevDerived=derivedViewIndex;derivedViewIndex=async function(){derivedFallback++;return {fixture:true};}',context);
const fixtureSeam=await vm.runInContext(`overlayFindsRatings({},{
 catalog:{tmdb_593:{id:'tmdb_593',tmdbId:'593'}},
 programme:{films:[]},
 watchlist:{films:[]},
 metadata:{}
})`,context);
assert.equal(context.derivedFallback,1,'a zero-arity RatingsD1 Proxy keeps the fixture derivedViewIndex seam');
assert.equal(fixtureSeam.fixture,true);
vm.runInContext('derivedViewIndex=globalThis.__prevDerived',context);
context.RatingsD1.viewItems=previousView;
context.PredictionD1.projectItems=previousProject;

const ratingsSql=t=>/ratings_view/.test(t);
const keyset=t=>/alias_id\s*>/.test(t)&&/ORDER BY alias_id/i.test(t);
const pkIn=t=>/alias_id\s+IN\s*\(/i.test(t);
const file=await L.baseWorld();
for(let i=0;i<24;i++)L.view(file,'zzz-noise-'+i,'tmdb-5',{watched:1,rating:1,known:1});
const bundle=L.loadBundle('dormant');
assert.equal(typeof bundle.overlayFindsRatings,'function','the production bundle keeps overlayFindsRatings');
assert.equal(typeof bundle.catalogAvailableRoute,'function');
assert.equal(typeof bundle.viewRead.select,'function');
const pin=L.envOf(file);
const selected=await bundle.viewRead.select(pin.env);
assert.equal(selected.legacy,true,'DORMANT_SEAM select is legacy, so predictionScope is null');
assert.equal(selected.token,'dormant');
const routeSrc=bundle.catalogAvailableRoute.toString();
assert.equal(/view-index\.json/.test(routeSrc),false,'production catalogAvailableRoute does not loadJSON the derived view');
assert.ok(/overlayFindsRatings/.test(routeSrc),'production catalogAvailableRoute always calls overlayFindsRatings');

const overlayEnv=L.envOf(file);
const index=await bundle.overlayFindsRatings(overlayEnv.env,{
 catalog:{tmdb_5:{id:'tmdb_5',tmdbId:'5'}},
 programme:{films:[]},
 watchlist:{films:[]},
 metadata:{l5:{id:'l5',tmdbId:'5'}}
});
const overlayRatings=overlayEnv.texts.filter(ratingsSql);
assert.ok(overlayRatings.some(pkIn),'DORMANT_SEAM overlay reads ratings_view by PK IN');
assert.equal(overlayRatings.some(keyset),false,'DORMANT_SEAM overlay does not page overlayViewRows');
assert.ok(overlayEnv.texts.some(t=>/prediction_pointer[\s\S]*film_id IN \(/i.test(t)||/FROM prediction_pointer WHERE film_id IN \(/i.test(t)),'legacy overlay also projectItems by PK IN');
assert.equal(index.tmdb_5.actualRating,4);
assert.equal(index.l5.actualRating,4);
assert.equal(index['zzz-noise-0'],undefined,'aliases outside the request IN set are not loaded');

const derivedEnv=L.envOf(file);
await bundle.derivedViewIndex(derivedEnv.env);
assert.ok(derivedEnv.texts.filter(ratingsSql).some(keyset),'derivedViewIndex still keysets; live Finds must not use it');

const pruned=vm.runInContext(`pruneEmptyViewIndex({
 seen:{watched:true},denied:{watched:false},unknown:{watched:null},absent:{},junk:{watched:'yes',actualRating:null},ratedUnseen:{watched:false,actualRating:4},shell:{},pred:{prediction:{predictedRating:4}}
})`,context);
assert.equal(pruned.seen.watched,true);
assert.equal(pruned.denied.watched,false);
assert.equal(pruned.unknown,undefined,'watched:null is not a fact on the overlay path');
assert.equal(pruned.absent,undefined);
assert.equal(pruned.junk,undefined);
assert.equal(pruned.ratedUnseen.actualRating,4);
assert.equal(pruned.pred.prediction.predictedRating,4);
assert.equal(pruned.shell,undefined);

console.log('catalog-available ratings overlay: DORMANT_SEAM production bundle uses viewItems IN, not ratings_view keyset');
