// AIR-903. GET /api/catalog/available at the scoped prediction route overlays ratings_view by
// primary-key IN of the request's own keys (catalog, programme, watchlist, metadata lids that share
// those TMDB ids). It does not page alias_id>? ORDER BY alias_id LIMIT 300. GET writes nothing.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

const workerSrc=fs.readFileSync('src/worker.js','utf8');
const start=workerSrc.indexOf('async function catalogAvailableRoute');
const end=workerSrc.indexOf('\nasync function personReaderMark');
assert.ok(start>0&&end>start,'catalogAvailableRoute is present');
const route=workerSrc.slice(start,end);
assert.equal(route.includes('derivedViewIndex(env,{ratingsOnly:true})'),false,'Finds GET does not page the ratings-only view');
assert.ok(route.includes('overlayFindsRatings'),'Finds GET overlays ratings after catalog and metadata');
assert.ok(workerSrc.includes('RatingsD1.viewItems(env,ids.slice'),'Finds GET uses the bounded viewItems IN');
assert.equal(/alias_id>\?/.test(route),false);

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
assert.equal(vm.runInContext("ratingsViewUserReadRefusal(new Error('D1 DB is overloaded'))",context),null);

console.log('catalog-available ratings overlay: bounded viewItems IN, no ratings_view keyset page');
