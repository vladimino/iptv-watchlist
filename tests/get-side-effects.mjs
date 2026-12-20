import {installViewIndexFixture} from './view-index-fixture.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped,scopedImports} from '../scripts/bundle-scope.mjs';

// GET routes that may write to R2: none since AIR-416 (the journal read no longer delivers stop events). tests/get-write-audit.mjs is the full audit (R2 and D1).
const WRITING_GET_ROUTES=[];

const sources=['src/worker.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/letterboxd-ratings.js'].map(file=>fs.readFileSync(file,'utf8')).join('\n');
const routes=new Set([...sources.matchAll(/(?:url\.pathname|path)==='(\/api\/[^']+)'&&request\.method==='GET'/g)].map(m=>m[1]));
for(const m of sources.matchAll(/\[((?:'\/api\/[^']+',?)+)\]\.includes\((?:url\.pathname|path)\)&&request\.method==='GET'/g))for(const path of m[1].split(','))routes.add(path.slice(1,-1));
// Prefix-routed admin reads: overview, leftover catalogue Film search (refused), a people queue, a queue-scoped Film search, both detail routes, and the limbo inventory.
const ADMIN_GET_ROUTES=['/api/admin/overview','/api/admin/films?q=hot','/api/admin/people?queue=localization-missing','/api/admin/films?q=hot&queue=localization-missing','/api/admin/films/film:w1','/api/admin/people/person:director/one'];
// The limbo inventory adds two bounded enrichment objects (the prediction queue and the view index) and the generation's
// observation index manifest; with no manifest it reads no shard and compares no source.
const ADMIN_LIMBO_ROUTES=['/api/admin/limbo','/api/admin/limbo?cause=backoff&subsystem=prediction&kind=film&age=14&limit=5'],ADMIN_LIMBO_KEYS=['enrichment/prediction-queue.json','enrichment/view-index.json','epg/generations/run-1/discovery-observations/manifest.json'];
// The health read adds the view index, the profile, the prediction queue, the continuation record and the generation catalog copy: single objects, no lease, no ledger.
// The prediction recovery assessment of one film reads what prediction_film_diagnostics reads plus the runner lease and the latest run: single objects, no list.
// The seed has no generation catalog copy, so the shared loader falls back to the root one.
const ADMIN_RECOVERY_ROUTE='/api/admin/prediction-recovery?film=w1',ADMIN_RECOVERY_KEYS=['enrichment/films/w1/fingerprint.json','enrichment/films/w1/predictions.json','enrichment/latest-run.json','enrichment/prediction-queue.json','enrichment/profile/current.json','enrichment/runner-lease.json','enrichment/view-index.json','epg/discovered-films.json','epg/generations/run-1/discovered-films.json','epg/generations/run-1/programme.json','epg/published-generation.json'];
// The discovery recovery assessment of one observation reads the pointer, the unresolved index manifest (and, when it
// names records, one shard) and, only when that key is not in it, the verified-observation manifest. Then the
// continuation, the status and the lease. Its receipt route reads one action record. No ledger, no map body.
const DISCOVERY_RECOVERY_ROUTES=['/api/admin/discovery-recovery?key=hot%20film%7C2020','/api/admin/discovery-recovery/receipt?idempotencyKey=idem-000000000000001','/api/admin/discovery-recovery/policy-exclude?filmId=tmdb_1'],DISCOVERY_RECOVERY_KEYS=['epg/discovery-status.json','epg/generations/run-1/discovery-observations/manifest.json','epg/generations/run-1/discovery-verified-observations/manifest.json','epg/published-generation.json','epg/resolver-continuation.json','epg/resolver-lease.json'];
// AIR-598: the Discovery continuation is read through the shared Discovery reader; outside D1 authority that is these small R2 objects (status, continuation, Workflow record, lease, pointer), all reads.
const ADMIN_HEALTH_ROUTE='/api/admin/health',ADMIN_HEALTH_KEYS=['enrichment/prediction-queue.json','enrichment/profile/current.json','enrichment/view-index.json','epg/discovery-status.json','epg/discovery-workflow.json','epg/generations/run-1/discovered-films.json','epg/resolver-continuation.json','epg/resolver-lease.json'];
// The poster coverage read adds both catalog copies the maintenance route works on, and nothing else: no lease, no TMDB.
const ADMIN_POSTERS_ROUTES=['/api/admin/posters','/api/admin/posters?limit=3&cursor=a'],ADMIN_POSTERS_KEYS=['epg/catalog-poster-negatives.json','epg/discovered-films.json','epg/generations/run-1/discovered-films.json','epg/published-generation.json'];
// AIR-387: the permanent catalog film lookup is a prefix route the pattern above does not list. Absent, malformed and unknown ids must read only: no R2 write, no outbound request.
const CATALOG_FILM_ROUTES=['/api/catalog/film/42','/api/catalog/film/999','/api/catalog/film/abc','/api/catalog/film/0'];
for(const path of ['/',...CATALOG_FILM_ROUTES,...ADMIN_GET_ROUTES,ADMIN_HEALTH_ROUTE,...ADMIN_LIMBO_ROUTES,...ADMIN_POSTERS_ROUTES,ADMIN_RECOVERY_ROUTE,...DISCOVERY_RECOVERY_ROUTES])routes.add(path);
assert(routes.size>=20,'route extraction found '+routes.size+' GET routes');
for(const path of WRITING_GET_ROUTES)assert(routes.has(path),path);

const records=new Map(),etags=new Map();let revision=0,puts=[],fetches=[],background=0,dispatches=0;
const bucket={
 async get(key){return records.has(key)?{etag:etags.get(key),uploaded:new Date(0),json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value,options={}){const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&records.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;records.set(key,JSON.parse(value));etags.set(key,String(++revision));puts.push(key);return {etag:etags.get(key)};},
 async head(key){return records.has(key)?{etag:etags.get(key),uploaded:new Date(0)}:null;},
 async delete(key){puts.push('delete:'+key);records.delete(key);},
 async list({prefix='',limit=1000}={}){const keys=[...records.keys()].filter(k=>k.startsWith(prefix)).sort();return {objects:keys.slice(0,limit).map(key=>({key,customMetadata:{}})),truncated:false};}
};
const env={FILM_PERSON_DB_OPTIONAL:'standin',BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:'test',EPG_XML_URL:'https://epg.test/guide.xml',LETTERBOXD_USERNAME:'tester'};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,Uint32Array,DataView,atob,btoa,crypto:webcrypto,console,setTimeout,
 ASSETS:{'/':{body:'<!doctype html>',type:'text/html'}},INITIAL_PERSONAL_RATINGS:{w1:4},
 fetch:async input=>{const url=String(input instanceof Request?input.url:input);fetches.push(url);return url.startsWith('https://api.themoviedb.org/3/movie/11')?new Response('{"id":11}'):new Response('unexpected',{status:599});}});
vm.runInContext(scoped('src/domain/discovery-observation-index.js','DiscoveryIndex'),context);vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),context);for(const file of ['src/domain/prediction-versions.js','src/domain/film-history.js','src/domain/prediction-quality.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/letterboxd-ratings.js','src/filter-presets.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'),context);vm.runInContext(fs.readFileSync('src/admin/owner-reviews.js','utf8'),context);
vm.runInContext(fs.readFileSync('src/admin/read.js','utf8'),context);vm.runInContext(scoped('src/domain/data-health.js','DataHealth'),context);vm.runInContext(fs.readFileSync('src/admin/health.js','utf8'),context);vm.runInContext(scoped('src/domain/limbo-inventory.js','LimboInventory'),context);vm.runInContext(fs.readFileSync('src/admin/limbo.js','utf8'),context);vm.runInContext(fs.readFileSync('src/prediction-diagnostics.js','utf8'),context);vm.runInContext(scoped('src/domain/prediction-recovery.js','PredictionRecovery'),context);vm.runInContext(fs.readFileSync('src/admin/prediction-recovery.js','utf8'),context);vm.runInContext(fs.readFileSync('src/admin/posters.js','utf8'),context);vm.runInContext(scoped('src/domain/admin-actions.js','AdminActions'),context);vm.runInContext(scoped('src/domain/discovery-identity-review.js','DiscoveryIdentity'),context);vm.runInContext(scoped('src/domain/discovery-recovery.js','DiscoveryRecovery'),context);vm.runInContext(fs.readFileSync('src/admin/discovery-recovery.js','utf8'),context);
// AIR-349: the monitor's status route is a GET that must read only; load the real module so it is exercised, not skipped.
vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy')+'\n'+scoped('src/domain/monitor-policy.js','MonitorPolicy')+'\n'+fs.readFileSync('src/monitor.js','utf8'),context);
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),context);
vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context); // AIR-558
const constant=name=>vm.runInContext(name,context);
const execution={waitUntil:()=>{background++;},exports:{DiscoveryContinuation:{fetch:async()=>{dispatches++;return new Response('{}');}}}};

const past=new Date(Date.now()-3600000).toISOString();
function seed(recovery){
 records.clear();etags.clear();
 const film={id:'w1',tmdbId:'42',title:'Hot Film',original:'Hot Film',year:2020,runtime:100,directors:[{id:'director/one',name:'One',original:'One'}],actors:[],shows:[]};
 records.set('programme.json',{runId:'run-1',updatedAt:past,watchlistCount:1,films:[film],stats:{}});
 records.set('epg/published-generation.json',{phase:'published',programmeRunId:'run-1'});
 records.set('epg/generations/run-1/programme.json',{runId:'run-1',updatedAt:past,watchlistCount:1,films:[film],stats:{}});
 records.set('watchlist.json',{updatedAt:past,films:[film]});
 records.set('sync.json',{runId:'run-1',stage:'complete',updatedAt:past});
 records.set(constant('profileKey'),{version:1,profileHash:'p'});
 records.set(constant('ENRICHMENT_KEY')+'view-index.json',recovery?{}:{w1:{actualRating:4}});
 if(!recovery)return;
 records.set(constant('RUN_DIAGNOSTICS_PREFIX')+'run-expired.json',{runId:'run-expired',state:'running',startedAt:past,leaseAcquiredAt:past,leaseExpiredAt:past});
}

const writers=new Set();
for(const recovery of [false,true])for(const path of [...routes].sort()){
 seed(recovery);puts=[];fetches=[];
 // An existing, empty catalog object: the lookup answers absent. (A missing object is 503, covered by tests/catalog-film.mjs.)
 if(path.startsWith('/api/catalog/film/'))records.set('epg/discovered-films.json',{});
 const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+path),env,execution);
 // AIR-797: GET /api/events is D1-only. This fixture has no EventAuthority / DB, so the route is the explicit 503 and still writes nothing.
 if(path==='/api/events'){
  assert.equal(response.status,503,path+' returned '+response.status+': '+await response.clone().text());
  assert.equal((await response.clone().json()).code,'event_publication_unavailable');
 }else{
  assert(response.status<500,path+' returned '+response.status+': '+await response.clone().text());
 }
 if(puts.length){assert(recovery,path+' wrote without pending recovery: '+puts.join(', '));writers.add(path);}
 assert.deepEqual(fetches,path==='/api/integrations/tmdb/status'?['https://api.themoviedb.org/3/movie/11?language=en-US']:[],path+' made an outbound request');
}
assert.deepEqual([...writers].sort(),WRITING_GET_ROUTES,'GET routes that write to R2');
assert.equal(background,0,'no GET schedules background work');assert.equal(dispatches,0,'no GET starts a continuation');
// The admin reads answer from the published generation and never touch a lease, the ledger, per-film enrichment objects or the
// root programme. The limbo inventory adds exactly two bounded enrichment objects: the prediction queue and the view index.
const reads=[];const trackedGet=bucket.get;bucket.get=async key=>{reads.push(key);return trackedGet(key);};
seed(true);
for(const path of ADMIN_GET_ROUTES){reads.length=0;puts=[];const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+path),env,execution);if(path==='/api/admin/films?q=hot'){assert.equal(response.status,400,path+' leftover catalogue search is refused');assert.deepEqual(puts,[]);assert.deepEqual(reads,[],'leftover catalogue search does not read the snapshot');continue;}assert.ok(response.status===200||response.status===404,path+' returned '+response.status);assert.deepEqual(puts,[]);assert.deepEqual([...new Set(reads)].sort(),['admin/owner-reviews.json','epg/generations/run-1/programme.json','epg/published-generation.json','people.json','titles.json'],path+' read '+reads.join(', '));}
reads.length=0;puts=[];{const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+ADMIN_HEALTH_ROUTE),env,execution);assert.equal(response.status,200,ADMIN_HEALTH_ROUTE);assert.deepEqual(puts,[]);assert.deepEqual([...new Set(reads)].sort(),[...ADMIN_HEALTH_KEYS,'admin/owner-reviews.json','epg/generations/run-1/programme.json','epg/published-generation.json','people.json','titles.json'].sort(),ADMIN_HEALTH_ROUTE+' read '+reads.join(', '));}
for(const path of ADMIN_LIMBO_ROUTES){reads.length=0;puts=[];const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+path),env,execution);assert.equal(response.status,200,path);assert.deepEqual(puts,[]);assert.deepEqual([...new Set(reads)].sort(),[...ADMIN_LIMBO_KEYS,'admin/owner-reviews.json','epg/generations/run-1/programme.json','epg/published-generation.json','people.json','titles.json'].sort(),path+' read '+reads.join(', '));}
for(const path of ADMIN_POSTERS_ROUTES){reads.length=0;puts=[];fetches=[];const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+path),env,execution);assert.equal(response.status,200,path);assert.deepEqual(puts,[]);assert.deepEqual(fetches,[],path+' made an outbound request');assert.deepEqual([...new Set(reads)].sort(),ADMIN_POSTERS_KEYS,path+' read '+reads.join(', '));}
reads.length=0;puts=[];{const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+ADMIN_RECOVERY_ROUTE),env,execution);assert.equal(response.status,200,ADMIN_RECOVERY_ROUTE);assert.deepEqual(puts,[]);assert.deepEqual([...new Set(reads)].sort(),ADMIN_RECOVERY_KEYS,ADMIN_RECOVERY_ROUTE+' read '+reads.join(', '));}
reads.length=0;puts=[];{const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+DISCOVERY_RECOVERY_ROUTES[0]),env,execution);assert.equal(response.status,200,DISCOVERY_RECOVERY_ROUTES[0]);assert.deepEqual(puts,[]);assert.deepEqual([...new Set(reads)].sort(),DISCOVERY_RECOVERY_KEYS,DISCOVERY_RECOVERY_ROUTES[0]+' read '+reads.join(', '));}
reads.length=0;puts=[];{const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+DISCOVERY_RECOVERY_ROUTES[1]),env,execution);assert.equal(response.status,404);assert.deepEqual(puts,[]);assert.deepEqual(reads,['admin/actions/discovery_reconsider/v1/idem-000000000000001.json']);}
reads.length=0;puts=[];fetches=[];{const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/admin/discovery-recovery/identity-receipt?idempotencyKey=idem-000000000000001'),env,execution);assert.equal(response.status,404);assert.deepEqual(puts,[]);assert.deepEqual(fetches,[]);assert.deepEqual(reads,['admin/actions/discovery_identity_correct/v1/idem-000000000000001.json']);}
reads.length=0;puts=[];fetches=[];{const response=await context.worker.fetch(new Request('https://iptv.vladimino.workers.dev'+DISCOVERY_RECOVERY_ROUTES[2]),env,execution);assert.ok(response.status===409||response.status===400||response.status===200,DISCOVERY_RECOVERY_ROUTES[2]);assert.deepEqual(puts,[]);assert.deepEqual(fetches,[]);}
bucket.get=trackedGet;

console.log(`GET side effects: ${routes.size} routes, ${WRITING_GET_ROUTES.length?'writers limited to '+WRITING_GET_ROUTES.join(', '):'no GET writes'}, no background work or hidden requests`);
