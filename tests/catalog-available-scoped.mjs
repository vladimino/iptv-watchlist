// AIR-919 (P17c): GET /api/catalog/available at the scoped prediction route equals the unchanged whole-index route on the same world, reads only the keys its own gates leave, and refuses typed.
import fs from 'node:fs';
import vm from 'node:vm';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';

const records=new Map();let puts=[],fetches=[];
const bucket={
 async get(key){return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value){records.set(key,JSON.parse(value));puts.push(key);return {etag:'e'};},
 async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key,customMetadata:{}})),truncated:false};}
};
const env={BUCKET:bucket};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{tmdb_17:3.5},
 fetch:async input=>{fetches.push(String(input instanceof Request?input.url:input));return new Response('unexpected',{status:599});}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);
const worker=context.worker,constant=name=>vm.runInContext(name,context);
const get=async()=>{const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),env,{waitUntil(){}});return {status:response.status,body:await response.json()};};

const hour=3600000,now=Date.now(),G0='11111111-1111-4111-8111-111111111111',G1='22222222-2222-4222-8222-222222222222',G2='33333333-3333-4333-8333-333333333333';
const profile={version:1,profileHash:'p1'};
const prediction=(extra={})=>({predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:['Investigation'],mainRisk:'Slow start',moodLabels:['мрачный','напряжённый'],tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1,...extra});
const fingerprint={fingerprintHash:'f',plotMechanics:['investigation'],moodLabels:['мрачный'],execution:{payoff:'strong',pacing:'unknown'}};
const current=(extra={})=>({prediction:prediction(extra),fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint});
const show=(start,extra={})=>({channelId:'c1',channel:'One',start,end:start+2*hour,...extra});
const film=(id,tmdbId,shows,extra={})=>({id,tmdbId:String(tmdbId),canonicalIdentity:'tmdb:'+tmdbId,title:'Film '+id,original:'Original '+id,year:2020,runtime:100,genres:['Драма'],poster:'https://image.tmdb.org/t/p/w342/'+id+'.jpg',url:'https://www.themoviedb.org/movie/'+tmdbId,synopsis:'SYNOPSIS-'+id,aliases:['ALIAS-'+id],directors:[{id:'tmdb_director/1',name:'Director',original:'Director'}],actors:[{id:'tmdb_actor/2',name:'Actor',original:'Actor'}],shows,showsProgrammeRunId:G1,discoveredAt:new Date(now-86400000).toISOString(),...extra});

const CATALOG_KEYS=['epg/discovered-films.json','epg/generations/'+G1+'/discovered-films.json'],PROGRAMME_KEYS=['programme.json','epg/generations/'+G1+'/programme.json'];
const setCatalog=value=>{for(const key of CATALOG_KEYS)records.set(key,structuredClone(value));};
const catalogRecord=id=>records.get('epg/generations/'+G1+'/discovered-films.json')[id];
const setCatalogShows=(id,shows)=>{for(const key of CATALOG_KEYS)records.get(key)[id].shows=structuredClone(shows);};
function seed(){
 records.clear();puts=[];fetches.length=0;
 records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
 for(const key of PROGRAMME_KEYS)records.set(key,{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:1,films:[{id:'w1',tmdbId:'42',title:'Watchlist Film',shows:[show(now-hour)]}],stats:{}});
 records.set('watchlist.json',{updatedAt:new Date(now).toISOString(),films:[{id:'w1',tmdbId:'42',title:'Watchlist Film'},{id:'w2',tmdbId:'43',title:'Unscheduled watchlist film'}]});
 records.set(constant('profileKey'),profile);
 setCatalog({
  tmdb_42:film('tmdb_42',42,[show(now-hour)]),                                   // watchlist identity by tmdb id
  tmdb_43:film('tmdb_43',43,[show(now-hour)]),                                   // watchlist identity without a programme show
  tmdb_7:film('tmdb_7',7,[show(now-3*hour),show(now+2*hour,{channelId:'c2',channel:'Two'}),show(now-3*hour)]),
  tmdb_8:film('tmdb_8',8,[show(now-hour)]),                                      // stale prediction
  tmdb_9:film('tmdb_9',9,[]),                                                      // no shows
  tmdb_10:film('tmdb_10',10,[show(now-hour)],{showsProgrammeRunId:G0}),           // shows of an earlier generation
  tmdb_11:film('tmdb_11',11,[show(now-hour)]),                                    // rated
  tmdb_13:film('tmdb_13',13,[show(now-72*hour-60000),show(now+24*hour+60000)]),   // both shows just outside the window
  tmdb_14:film('tmdb_14',7,[show(now-10*hour)]),                                  // same identity as tmdb_7, earlier availability
  tmdb_15:film('tmdb_15',15,[show(now+23*hour)]),                                 // future only
  tmdb_16:film('tmdb_16',16,[show(now-hour)],{canonicalIdentity:null}),           // unverified identity
  tmdb_17:film('tmdb_17',17,[show(now-hour)]),                                    // rated through the seed only
  tmdb_18:film('tmdb_18',18,[show(now-30*60000)]),                                // on air
  tmdb_19:film('tmdb_19',19,[show(now-hour)]),                                    // no prediction at all
 });
 records.set(constant('ENRICHMENT_KEY')+'view-index.json',{
  tmdb_42:current(),tmdb_43:current(),tmdb_7:current(),tmdb_8:current({tasteProfileHash:'old'}),tmdb_9:current(),tmdb_10:current(),tmdb_11:{...current(),actualRating:4},tmdb_13:current(),tmdb_14:current(),tmdb_15:current(),tmdb_16:current(),tmdb_17:current(),tmdb_18:current(),
 });
}


// ---- the scoped seam: a fake PredictionViewRead that serves entries from the same fixture, counting the keys it is asked for -------------------------------------------------------
const PRED_FIELDS=['prediction','fingerprint','fingerprintHash','impactFeatures','moodFacet'];
vm.runInContext(`{
 const key='enrichment/view-index.json',strip=${JSON.stringify(PRED_FIELDS)};
 const read=async env=>{const object=await env.BUCKET.get(key);return object?object.json():{};};
 derivedViewIndex=async function(env,options){
  const index=await read(env);
  if(!options?.ratingsOnly)return index;
  const out={};
  for(const [id,item] of Object.entries(index)){const rest={};for(const [k,v] of Object.entries(item))if(!strip.includes(k))rest[k]=v;if(Object.keys(rest).length)out[id]=rest;}
  return out;
 };
}`,context);
let asked=[],mode='scoped',failWith=null,stillFails=false;
const fixtureEntries=()=>records.get(constant('ENRICHMENT_KEY')+'view-index.json');
context.PredictionViewRead={
 async select(){
  if(mode==='legacy')return null;
  return {
   async read(keys){
    asked.push(...keys);
    const index=fixtureEntries(),byKey={};
    for(const key of keys){
     if(failWith===key){byKey[key]={state:'unknown',reason:'read_failed',entry:null};continue;}
     const item=index[key];
     if(!item){byKey[key]={state:'absent',entry:null};continue;}
     const entry={};for(const f of PRED_FIELDS)if(item[f]!==undefined)entry[f]=structuredClone(item[f]);
     byKey[key]={state:item.prediction?'present':'absent',entry:Object.keys(entry).length?entry:null};
    }
    return {route:'film_id',token:'t1',byKey};
   },
   async still(){if(stillFails){const error=new Error('moved');error.code='prediction_view_route_moved';throw error;}return true;},
  };
 },
};

seed();
mode='legacy';
const legacy=await get();
assert.equal(legacy.status,200);assert.ok(legacy.body.films.length>0);
mode='scoped';asked=[];
const scopedAnswer=await get();
assert.equal(scopedAnswer.status,200,JSON.stringify(scopedAnswer.body));
// the response is identical but for the clock of the request (generatedAt and the window derived from it)
const norm=body=>{const copy=structuredClone(body);delete copy.generatedAt;delete copy.window;return copy;};
assert.deepEqual(norm(scopedAnswer.body),norm(legacy.body),'the scoped route answers exactly what the whole-index route answers');
// only the keys the response's own gates leave are read: no watchlist identity, no film without shows in the window, no rated film, no unverified identity
const askedSet=new Set(asked);
for(const excluded of ['tmdb_42','tmdb_43','tmdb_9','tmdb_10','tmdb_11','tmdb_13','tmdb_16','tmdb_17'])assert.ok(!askedSet.has(excluded),excluded+' must not be read');
for(const offered of scopedAnswer.body.films)assert.ok(askedSet.has(offered.id),offered.id+' is read');
assert.ok(askedSet.size<Object.keys(fixtureEntries()).length,'fewer keys than the catalog index: '+asked.length);
assert.deepEqual(puts,[],'a read writes nothing');assert.deepEqual(fetches,[]);

// a key whose facts cannot be proven refuses the whole answer, never a partial list
failWith='tmdb_7';
let refused=await get();
assert.equal(refused.status,503);assert.deepEqual([refused.body.error,refused.body.reason],['storage_unavailable','prediction_view_unavailable']);
failWith=null;
// a route that moved while the answer was composed refuses
stillFails=true;
refused=await get();
assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_route_moved');
stillFails=false;
// the legacy route (the default) is the unchanged path
mode='legacy';asked=[];
const again=await get();assert.deepEqual(norm(again.body),norm(legacy.body));assert.deepEqual(asked,[],'the legacy route reads nothing through the seam');
// no seam at all (the Worker bundle today) is the same unchanged path
delete context.PredictionViewRead;
const bare=await get();assert.deepEqual(norm(bare.body),norm(legacy.body));

console.log('Catalog available scoped route: identical to the whole-index route, reads only the gate survivors, refuses unproven keys and a moved route with a typed 503, legacy and absent seam unchanged');
