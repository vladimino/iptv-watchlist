// GET /api/admin/health: the health snapshot from bounded single-object reads, evaluated by the pure data-health model
// and grouped for the owner page. No bucket listing, no lease or ledger read, no write, no outbound request; a
// source this read cannot open in a bounded way is unknown, never healthy.
import fs from 'node:fs';
import vm from 'node:vm';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import {installAdminDictionaryFixture} from './film-metadata-fixture.mjs';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped,scopedImports} from '../scripts/bundle-scope.mjs';

const source=fs.readFileSync('src/admin/health.js','utf8');
assert.doesNotMatch(source,/loadJSON|saveJSON|recoverStopEvents|enrichmentView|BUCKET\.(?:put|list|delete|head)|\.put\(|\.list\(|\.delete\(|\bfetch\(|waitUntil|resolver-lease|discovery-latest|discovery-resolution|get\('programme\.json'|\.prepare\(|acquire|Lease\(/,'the health read never writes, lists, locks or reaches another store');
assert.match(fs.readFileSync('src/worker.js','utf8'),/url\.pathname==='\/api\/admin\/health'\)return await adminHealthRoute\(request,env,url\)/);
const build=fs.readFileSync('build.mjs','utf8');
assert.match(build,/scoped\('src\/domain\/data-health\.js','DataHealth'\)/);
assert.ok(build.indexOf("src/admin/read.js")<build.indexOf("src/admin/health.js")&&build.indexOf("src/admin/health.js")<build.indexOf("src/worker.js','utf8'),\n].join("),'read, health, then the Worker entry');

const records=new Map(),etags=new Map(),uploaded=new Map();
let gets=[],puts=[],lists=0,fetches=[];
const streams={opened:0,closed:0};
const bucket={
 async get(key){
  if(key!=='enrichment/view-index.json')gets.push(key); // AIR-558: the view index is D1-derived, never an R2 read
  if(!records.has(key))return null;
  const text=JSON.stringify(records.get(key));
  streams.opened++;
  const body=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(text));controller.close();},cancel(){streams.closed++;}});
  const read=async()=>{const value=await new Response(body).text();streams.closed++;return value;};
  return {etag:etags.get(key)||'e-'+key,uploaded:uploaded.get(key),body,json:async()=>JSON.parse(await read()),text:read};
 },
 async put(key){puts.push(key);},
 async delete(key){puts.push('delete:'+key);},
 async list(){lists++;return {objects:[],truncated:false};},
};
const env={BUCKET:bucket};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,Uint32Array,DataView,atob,btoa,crypto:webcrypto,console,setTimeout,structuredClone,Number,Math,
 ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async input=>{fetches.push(String(input instanceof Request?input.url:input));return new Response('unexpected',{status:599});}});
for(const file of ['src/domain/film-person.js','src/domain/prediction-versions.js','src/domain/film-history.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/ratings-seed.js','src/discovery.js','src/letterboxd-facts.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/filter-presets.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'),context);
vm.runInContext(fs.readFileSync('src/admin/owner-reviews.js','utf8'),context);
vm.runInContext(fs.readFileSync('src/admin/read.js','utf8'),context);
vm.runInContext(fs.readFileSync('src/admin/posters.js','utf8'),context);
vm.runInContext(scoped('src/domain/data-health.js','DataHealth'),context);
vm.runInContext(source,context);
vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);
// AIR-558: the real token is a D1 read (D1 stays up when R2 fails); the seam's token opens an R2 body, so cancel it and tolerate an R2 outage.
vm.runInContext("viewIndexD1Version=async function(env){let object=null;try{object=await env.BUCKET.get('enrichment/view-index.json');}catch{}try{await object?.body?.cancel?.();}catch{}return 'fixture:'+(object?.etag??'none');}",context);
const dictionaries=installAdminDictionaryFixture(context);// AIR-819
const worker=context.worker,constant=name=>vm.runInContext(name,context);
const resetCache=()=>vm.runInContext('ADMIN_SNAPSHOT_CACHE=null',context);

const POINTER='epg/published-generation.json',G1='11111111-1111-4111-8111-111111111111',G2='22222222-2222-4222-8222-222222222222';
const programmeKey=run=>'epg/generations/'+run+'/programme.json';
const VIEW_INDEX=constant('ENRICHMENT_KEY')+'view-index.json',PROFILE=constant('profileKey'),QUEUE='enrichment/prediction-queue.json',CONTINUATION=constant('CONTINUATION_KEY');
const H=3600000,D=86400000,NOW=Date.now();
const ago=ms=>new Date(NOW-ms).toISOString(),ahead=ms=>new Date(NOW+ms).toISOString();
// AIR-598: the Discovery continuation is read through the shared Discovery reader (one snapshot of the small records; outside D1 authority the five small R2
// objects below), named `discovery_records` in the answer, never the frozen R2 continuation alone.
const DISCOVERY_STATUS='epg/discovery-status.json',WORKFLOW='epg/discovery-workflow.json',LEASE='epg/resolver-lease.json';
const HEALTH_READS=['published_epg_authority','published_epg_member','film_facts',VIEW_INDEX,PROFILE,'computed_queue','discovery_records','film_metadata'];
// AIR-558: the view index is still a named source of the answer but no R2 read: R2 gets are the same list without it.
const HEALTH_KEYS=[PROFILE,DISCOVERY_STATUS,CONTINUATION,WORKFLOW,LEASE,POINTER];
// AIR-816: the canonical poster coverage is D1 (`CanonicalPosterRead`, proven on the real schema by tests/canonical-poster-read.mjs). Here it is the seam: the coverage object and the posters of the programme's Letterboxd ids.
const coverageOf=(over={})=>({contract:'canonical-poster-coverage/v1',complete:true,problems:[],films:10,withPoster:6,withoutPoster:4,awaitingCore:2,noPosterAtSource:1,unproved:1,reasons:{},sample:{awaitingCore:[{filmId:'film:q2',reason:'core_due'},{filmId:'film:z',reason:'core_due'}],noPosterAtSource:[{filmId:'film:n',reason:'typed_absence'}],unproved:[{filmId:'film:u',reason:'null_unproved'}]},...over});
const unreadCoverage=problem=>({contract:'canonical-poster-coverage/v1',complete:false,problems:[problem],films:null,withPoster:null,withoutPoster:null,awaitingCore:null,noPosterAtSource:null,unproved:null,reasons:{awaitingCore:null,noPosterAtSource:null,unproved:null},sample:{awaitingCore:[],noPosterAtSource:[],unproved:[]}});
let posterWorld=null;
const defaultPosters=()=>({coverage:coverageOf(),gaps:new Map([['F-q2',{kind:'awaitingCore',reason:'core_due'}],['F-c4',{kind:'noPosterAtSource',reason:'typed_absence'}]]),films:new Map([['p00',{filmId:'F-p00',poster:'https://image.example/p00.jpg'}],['q2',{filmId:'F-q2',poster:null}],['c4',{filmId:'F-c4',poster:null}]])});
// AIR-1028: the live Film read (`AdminLiveReader`, proven on the real schema by tests/admin-live-health.mjs) is the seam here: the records of a fixture programme, the run and its publication time.
const liveFilm=item=>({id:'film:'+item.id,storedId:item.id,filmId:'film:'+item.id,mapping:'mapped',
 externalIds:[{scheme:'letterboxd',value:item.id,trusted:true,conflicting:false},...(item.tmdbId?[{scheme:'tmdb',value:item.tmdbId,trusted:true,conflicting:false}]:[])],
 metadata:{status:item.metadataAt?'present':'missing',failed:false},localizationConflicts:item.titleConflicts||[],
 ...(item.metadataAt?{stored:{peopleVersion:item.peopleVersion??null,synopsisPresent:!!item.synopsis,creditsPresent:item.peopleVersion===1,genres:item.genres}}:{})});
let liveFailure=null,liveUnavailable={};
context.AdminLiveReader={readAdminLiveProgramme:async(readEnv,options)=>{
 assert.equal(JSON.stringify(options),JSON.stringify({kind:'film',health:true}));
 if(liveFailure)throw Object.assign(new Error(liveFailure),{code:liveFailure});
 const pointer=records.get(POINTER);
 if(!pointer)throw Object.assign(new Error('programme_unavailable'),{code:'programme_unavailable'});
 return {kind:'film',runId:pointer.programmeRunId,readAt:new Date().toISOString(),publishedAt:pointer.publishedAt??null,unavailable:liveUnavailable,items:records.get(programmeKey(pointer.programmeRunId)).films.map(liveFilm)};
}};
context.CanonicalPosterRead={canonicalPosterCoverage:async()=>({coverage:posterWorld.coverage,gaps:posterWorld.gaps}),readLetterboxdPosters:async()=>{if(posterWorld.films instanceof Error)throw posterWorld.films;return posterWorld.films;}};
// ADR 0245 P12: the queue facts come from computed diagnostics only (the real reader is proven by tests/film-prediction-computed-diagnostics.mjs). Its page-load overlay is the seam
// here, keyed by record id, with no census. The stored queue document is present in the bucket and must never be read.
let computed=null,computedAsked=null;
const overlayOf=(over={})=>({computed:true,census:'not_read',membership:{},retries:{},counts:{provenEligible:null,eligible:null,unclassified:null,deferred:1,exhausted:0,recoveryWaiting:0,staged:0},frontier:null,sample:[],sampleFrontier:[],sampleDeferred:[],sampleExhausted:[],programmeRunId:null,lastCheckAt:null,lastBatch:null,refreshedAt:null,...over});
context.PredictionComputedDiagnostics={readerFor:()=>computed===undefined?null:{operation:async({filmId})=>filmId(),healthOverlay:async records=>{computedAsked=records;return computed;}}};
const profile={version:1,profileHash:'p1'};
const prediction=(extra={})=>({predictedRating:4.2,probability4Plus:.7,confidence:'high',matchSignals:['x'],mainRisk:'y',moodLabels:['мрачный'],tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1,generatedAt:ago(2*D),...extra});
const fingerprint={fingerprintHash:'f',plotMechanics:['investigation'],moodLabels:['мрачный'],execution:{payoff:'strong',pacing:'unknown'}};
const current=(extra={})=>({prediction:prediction(extra),fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint});
function film(id,extra){return {id,title:'Film '+id,original:'Film '+id,titleRu:'Фильм '+id,titleStatus:'verified',genres:['Драма'],metadataAt:ago(D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[],...extra};}
function seed(){
 records.clear();etags.clear();uploaded.clear();gets=[];puts=[];lists=0;fetches=[];streams.opened=0;streams.closed=0;resetCache();posterWorld=defaultPosters();
 const films=[
  film('p00',{tmdbId:'7000',poster:'https://image.example/p00.jpg'}),             // everything current
  film('p01',{tmdbId:'7001',poster:'https://image.example/p01.jpg'}),             // stale prediction, old profile hash
  film('q2',{tmdbId:'900002',poster:null,metadataAt:ago(40*D)}),                   // queued, stale metadata, no poster
  film('b3',{titleRu:undefined,titleStatus:undefined,metadataAt:undefined,synopsis:undefined,peopleVersion:undefined}), // no TMDB id, no metadata
  film('c4',{tmdbId:'900004',titleConflicts:[{value:'Конфликт',source:'dictionary',reason:'owner_kept',authority:'owner'}]}), // retry beyond policy
  film('d5',{tmdbId:'900005'}),                                                    // retry inside backoff
 ];
 records.set(POINTER,{phase:'published',programmeRunId:G1,publishedAt:ago(5*H)});etags.set(POINTER,'ptr-1');
 records.set(programmeKey(G1),{runId:G1,updatedAt:ago(5*H),watchlistCount:films.length,films,people:{directors:[],actors:[]},stats:{}});etags.set(programmeKey(G1),'prog-1');
 records.set(VIEW_INDEX,{p00:current(),p01:current({tasteProfileHash:'old'}),q2:{actualRating:3}});etags.set(VIEW_INDEX,'view-1');
 records.set(PROFILE,profile);etags.set(PROFILE,'profile-1');
 records.set(QUEUE,{schemaVersion:3,programmeRunId:G1,hotPending:['p00'],coldPending:[],pending:['p00'],retries:{}});etags.set(QUEUE,'queue-1');
 computed=overlayOf({membership:{'film:p00':false,'film:p01':false,'film:q2':true,'film:b3':true,'film:c4':true,'film:d5':true},
  retries:{'film:c4':{attempts:2,retryAt:NOW+10*H,failedAt:ago(H),kind:'parse_error'},'film:d5':{attempts:1,retryAt:NOW+H,failedAt:ago(H),kind:'parse_error'}}});
 records.set(CONTINUATION,{stage:'paused',reason:'chunk_budget',at:ago(H),nextCatchUpAt:ahead(H),retryAt:null,remainingChunks:3,programmeRunId:G1,hopId:'hop-1'});etags.set(CONTINUATION,'cont-1');
 records.set('programme.json',{runId:'root',films:[]});
}
const call=async(path,init)=>{const response=await worker.fetch(new Request('https://iptv.example'+path,init),env,{waitUntil(){throw new Error('background work on a GET');}});assert.equal(streams.opened,streams.closed,'every opened body is consumed or cancelled after '+path);return {status:response.status,body:await response.json()};};
const group=(body,predicate)=>body.health.groups.filter(predicate);
const oneGroup=(body,predicate,label)=>{const found=group(body,predicate);assert.equal(found.length,1,label+': '+JSON.stringify(found.map(item=>item.key)));return found[0];};

// 1. The bounded read: a fixed order of object reads and the D1 poster coverage, no list, no write, no request, and the admin pin.
seed();
let r=await call('/api/admin/health');
assert.equal(r.status,200,JSON.stringify(r.body).slice(0,400));
assert.deepEqual(gets,HEALTH_KEYS);
assert.deepEqual(r.body.reads,HEALTH_READS);
assert.equal(lists,0);assert.deepEqual(puts,[]);assert.deepEqual(fetches,[]);
assert.equal(gets.some(key=>/programme\.json|titles\.json|people\.json|owner-reviews|published-generation/.test(key)&&!/^epg\/(discovery|resolver)/.test(key)&&key!==POINTER),false,'no programme document, dictionary or review object is read');
assert.deepEqual([Object.hasOwn(r.body,'pin'),Object.hasOwn(r.body,'snapshot'),r.body.filmRead.runId],[false,false,G1],'no snapshot and no pin');
const health=r.body.health;
assert.equal(health.schemaVersion,1);
assert.equal(health.scope.coverage.films,'complete');
assert.equal(health.scope.coverage.observations,'partial');
assert.deepEqual(health.scope.subjects,{films:6,observations:0});
assert.equal(Object.hasOwn(health.scope,'fields'),false,'per-film field lists stay out of the answer');
assert.deepEqual(health.scope.sources,{published:'observed',films:'observed',observations:'not_supplied',predictionQueue:'observed',discovery:'observed',posters:'observed',letterboxd:'not_supplied'});
assert.deepEqual(r.body.sources.observations.evidence,'not_supplied');
assert.match(r.body.sources.observations.reason,/resolution ledger/);
assert.match(r.body.sources.letterboxd.reason,/list the bucket/);
assert.equal(r.body.sources.viewIndex.entries,3);
assert.deepEqual([r.body.sources.posters.key,r.body.sources.posters.evidence,r.body.sources.posters.films],['film_metadata','observed',10]);

// 2. Subsystems: observed ones carry their status, the two unbounded sources are unknown.
assert.equal(health.subsystems.programme.status,'clear');
assert.equal(health.subsystems.letterboxd_archive.status,'unknown');
assert.equal(health.subsystems.letterboxd_archive.evidence,'not_supplied');
assert.equal(health.subsystems.identity.status,'clear_in_scope','observations were not read, so identity cannot be clear');
assert.equal(health.subsystems.metadata.status,'attention');
assert.equal(health.subsystems.prediction.status,'attention');
assert.equal(health.subsystems.poster.status,'attention');
assert.equal(health.subsystems.discovery.status,'attention');
assert.deepEqual([health.subsystems.prediction_queue.status,health.subsystems.prediction_queue.evidence],['unknown','not_supplied'],'no census on a page load: unknown, never clear');
assert.deepEqual([r.body.sources.predictionQueue.key,r.body.sources.predictionQueue.reason],['computed_queue','census_not_read_on_page_load']);
assert.deepEqual(JSON.parse(JSON.stringify(computedAsked[0])),{recordId:'film:p00',storedId:'p00'});

// 3. Groups: ranked, with counts, samples and the action as the model states it.
const groups=health.groups;
assert.ok(groups.length>=6);
const rank={critical:0,warning:1,info:2};
for(let index=1;index<groups.length;index++)assert.ok(rank[groups[index-1].severity]<=rank[groups[index].severity],'groups keep the severity order');
const metadataMissing=oneGroup(r.body,item=>item.subsystem==='metadata'&&item.reason==='metadata_missing','metadata missing');
assert.equal(metadataMissing.severity,'warning');assert.deepEqual(metadataMissing.sample,['film:b3']);assert.equal(metadataMissing.issues,1);assert.equal(metadataMissing.action.code,'metadata_refresh');assert.equal(metadataMissing.action.eligible,true);
assert.equal(group(r.body,item=>item.reason==='metadata_stale').length,0,'the age of stored metadata is not judged');
const ageUnknown=oneGroup(r.body,item=>item.reason==='metadata_age_unknown','metadata age unknown');
assert.deepEqual([ageUnknown.subsystem,ageUnknown.category,ageUnknown.severity,ageUnknown.subjectKind,ageUnknown.issues,ageUnknown.affected],['metadata','incomplete','info','subsystem',1,0]);
assert.equal(group(r.body,item=>item.subsystem==='identity').length,0,'a Letterboxd film kept without TMDB is not an identity issue');
const localization=oneGroup(r.body,item=>item.subsystem==='localization','localization conflict');
assert.deepEqual(localization.sample,['film:c4']);assert.equal(localization.action.code,'manual_review');
const queuedPrediction=oneGroup(r.body,item=>item.subsystem==='prediction'&&item.reason==='work_queued','queued prediction');
assert.ok(queuedPrediction.sample.includes('film:q2'),'queue ids are re-keyed to the record ids');
assert.equal(queuedPrediction.action.reason,'already_queued');
const disagreement=oneGroup(r.body,item=>item.subsystem==='prediction'&&item.reason==='queue_disagreement','stale prediction the queue does not list');
assert.deepEqual(disagreement.sample,['film:p01']);
const beyond=oneGroup(r.body,item=>item.subsystem==='prediction'&&item.reason==='backoff_beyond_policy','retry beyond the policy cap');
assert.deepEqual(beyond.sample,['film:c4']);assert.equal(beyond.severity,'warning');assert.equal(beyond.category,'stuck');assert.equal(beyond.action.code,'prediction_retry');assert.equal(beyond.action.eligible,true);
const waiting=oneGroup(r.body,item=>item.subsystem==='prediction'&&item.reason==='retry_waiting','retry inside the backoff');
assert.deepEqual(waiting.sample,['film:d5']);assert.equal(waiting.severity,'info');assert.equal(waiting.action.reason,'in_backoff');assert.equal(typeof waiting.retryAt.earliest,'string');
const fingerprintQueued=group(r.body,item=>item.subsystem==='fingerprint');
assert.ok(fingerprintQueued.length>=1,'films without a fingerprint report under fingerprint');
assert.equal(group(r.body,item=>item.sample.includes('film:p00')).length,0,'a fully current film has no issue');
const posterFilm=oneGroup(r.body,item=>item.subsystem==='poster'&&item.reason==='poster_missing','film without poster');
assert.deepEqual(posterFilm.sample,['film:q2']);assert.deepEqual(posterFilm.action,{suggested:'wait',code:'metadata_refresh',eligible:false,reason:'already_queued'},'the enrichment owes it; a settled absence (c4) and a film without a proved owner (b3) are not issues');
const posterCatalog=oneGroup(r.body,item=>item.subsystem==='poster'&&item.reason==='posters_missing','catalog posters');
assert.equal(posterCatalog.affected,3,'awaiting and unproved; the settled absence is not counted');assert.equal(posterCatalog.subjectKind,'catalog');assert.equal(posterCatalog.severity,'info');assert.equal(posterCatalog.action.code,'metadata_refresh');
const discovery=oneGroup(r.body,item=>item.subsystem==='discovery','discovery gate');
assert.equal(discovery.reason,'retry_waiting');assert.equal(discovery.severity,'info');assert.equal(discovery.affected,3);
const queueWhole=group(r.body,item=>item.subsystem==='prediction_queue');
assert.deepEqual(queueWhole.map(item=>item.reason),['progress_unknown']);
const archive=oneGroup(r.body,item=>item.subsystem==='letterboxd_archive','archive coverage');
assert.equal(archive.reason,'evidence_not_supplied');assert.equal(archive.subjectKind,'subsystem');assert.equal(archive.action.eligible,null);
assert.deepEqual(health.issues.map(item=>item.subject.kind).sort(),['catalog','continuation','queue','subsystem','subsystem'],'whole-object issues are returned in full');
assert.ok(health.issues.every(item=>item.subject.kind!=='film'));
for(const item of groups)assert.ok(item.sample.length<=10&&item.ids.length<=10);
assert.equal(health.counts.bySeverity.critical,0);

// 4. Missing sources: an absent view index or profile makes fingerprint and prediction unknown, not clear; without computed diagnostics (the `legacy` route, or no reader module) the
// queue is not supplied, never read from the stored document and never clear; an unavailable reader fails the read; an absent continuation or catalog copy is reported.
// AIR-558: an absent view-index object is no longer a state (the D1-derived index is always present, possibly empty), so the object_missing assertions were removed.
seed();records.delete(PROFILE);
r=await call('/api/admin/health');assert.equal(r.body.health.subsystems.prediction.status,'unknown');assert.equal(r.body.sources.profile.present,false);
for(const route of ['legacy','no_module']){
 const module=context.PredictionComputedDiagnostics;
 if(route==='legacy')context.PredictionComputedDiagnostics={readerFor:()=>({operation:async({legacy})=>legacy()})};else delete context.PredictionComputedDiagnostics;
 try{
  seed();r=await call('/api/admin/health');assert.equal(r.status,200,route);
  assert.equal(gets.includes(QUEUE),false,route+': the queue document is not read');
  assert.deepEqual([r.body.sources.predictionQueue.present,r.body.sources.predictionQueue.evidence,r.body.health.scope.sources.predictionQueue],[false,'not_supplied','not_supplied'],route);
  assert.equal(r.body.health.subsystems.prediction_queue.status,'unknown',route);
  assert.equal(group(r.body,item=>item.reason==='work_queued').length,0,route+': no queued work is claimed');
 }finally{context.PredictionComputedDiagnostics=module;}
}
seed();computed=undefined;r=await call('/api/admin/health');
assert.deepEqual([r.status,r.body.error],[503,'storage_unavailable'],'an unavailable reader is not an empty queue');
assert.equal(gets.includes(QUEUE),false);
seed();records.delete(CONTINUATION);
r=await call('/api/admin/health');
assert.equal(oneGroup(r.body,item=>item.subsystem==='discovery','discovery coverage').reason,'evidence_object_missing');

// 5. Clocks: a stale programme, a future publication time.
seed();records.set(POINTER,{phase:'published',programmeRunId:G1,publishedAt:ago(3*D)});
r=await call('/api/admin/health');
const staleProgramme=oneGroup(r.body,item=>item.subsystem==='programme','stale programme');
assert.equal(staleProgramme.reason,'generation_stale');assert.equal(staleProgramme.action.code,'check_scheduled_tasks');
seed();records.set(POINTER,{phase:'published',programmeRunId:G1,publishedAt:ahead(D)});
r=await call('/api/admin/health');
assert.deepEqual(r.body.health.clock.anomalies,['clock_skew']);
assert.equal(oneGroup(r.body,item=>item.subsystem==='programme','future programme').reason,'progress_unknown');
seed();records.set(POINTER,{phase:'published',programmeRunId:G1});
r=await call('/api/admin/health');
assert.equal(oneGroup(r.body,item=>item.subsystem==='programme','run without a publication time').reason,'progress_unknown');

// 6. No pin, method and failures.
seed();r=await call('/api/admin/health?pin=an-older-tab');assert.equal(r.status,200,'a pin of an older page is ignored');
r=await call('/api/admin/health',{method:'POST'});assert.equal(r.status,405);
seed();records.delete(POINTER);
r=await call('/api/admin/health');assert.equal(r.status,503);assert.equal(r.body.error,'programme_unavailable');
for(const code of ['film_person_held','canonical_read_not_authoritative','something_else']){seed();liveFailure=code;r=await call('/api/admin/health');assert.deepEqual([r.status,r.body.error],[503,'storage_unavailable'],code);liveFailure=null;}
for(const [code,name] of [['localization-conflict','localization'],['metadata-failed','metadata']]){seed();liveUnavailable={[code]:'canonical_read_unavailable'};r=await call('/api/admin/health');assert.deepEqual([r.status,r.body.health.subsystems[name].status,r.body.health.subsystems[name].evidence],[200,'unknown','unreadable'],code+' unread is never a clear subsystem');liveUnavailable={};}
seed();const realGet=bucket.get;bucket.get=async key=>{if(key===VIEW_INDEX)throw new Error('R2 is down');return realGet(key);};
r=await call('/api/admin/health');assert.equal(r.status,503);assert.equal(r.body.error,'storage_unavailable');
bucket.get=realGet;

// 7. An empty programme: no film issue, the observed whole-object subsystems clear, the unread ones unknown.
seed();records.set(programmeKey(G1),{runId:G1,updatedAt:ago(5*H),watchlistCount:0,films:[],people:{directors:[],actors:[]},stats:{}});
computed=overlayOf({counts:{provenEligible:0,eligible:0,unclassified:0,deferred:0,exhausted:0,recoveryWaiting:0,staged:0}});
records.set(CONTINUATION,{stage:'complete',reason:null,at:ago(H),remainingChunks:0,programmeRunId:G1,hopId:'hop-9'});
records.set(DISCOVERY_STATUS,{stage:'complete',programmeRunId:G1,hopId:'hop-9',finishedAt:ago(H),remaining:0,cheapRemaining:0,deferred:0,waitingRetry:0,error:null});
posterWorld={coverage:coverageOf({films:7,withPoster:6,withoutPoster:1,awaitingCore:0,unproved:0}),gaps:new Map(),films:new Map()};
r=await call('/api/admin/health');assert.equal(r.status,200);
assert.deepEqual(r.body.health.groups.map(item=>item.reason).sort(),['evidence_not_supplied','metadata_age_unknown'],'only the unread archive and the unevaluated metadata age remain, as unknown');
assert.equal(r.body.health.subsystems.prediction_queue.status,'unknown','a page load reads no census');
assert.equal(r.body.health.subsystems.discovery.status,'clear');
assert.equal(r.body.health.subsystems.poster.status,'clear');
assert.equal(r.body.health.subsystems.identity.status,'clear_in_scope');
assert.equal(r.body.health.subsystems.letterboxd_archive.status,'unknown');
assert.deepEqual(puts,[]);assert.equal(lists,0);assert.deepEqual(fetches,[]);
// 12. AIR-816: `catalogPosters` is the coverage as read. An unreadable one is unknown with its code, never zero and never clear; the per-film posters are then not observed. No R2 checkpoint,
// negative index, catalogue copy or Monitor document is read, and the programme document's own poster copy decides nothing.
seed();r=await call('/api/admin/health');
assert.deepEqual(r.body.catalogPosters,JSON.parse(JSON.stringify(coverageOf())));
assert.equal(gets.some(key=>/catalog-poster|discovered-films|monitor\/state/.test(key)),false);
for(const [label,world,reason] of [['unreadable',{coverage:unreadCoverage('facts_unreadable'),gaps:null,films:new Map()},'facts_unreadable'],['closed marker',{coverage:unreadCoverage('film_person_not_open'),gaps:null,films:new Map()},'film_person_not_open']]){
 seed();posterWorld=world;r=await call('/api/admin/health');
 assert.equal(r.status,200,label);
 assert.deepEqual([r.body.sources.posters.evidence,r.body.sources.posters.reason,r.body.sources.posters.films],['unreadable',reason,null],label);
 assert.deepEqual([r.body.catalogPosters.films,r.body.catalogPosters.withPoster,r.body.catalogPosters.awaitingCore],[null,null,null],label);
 assert.deepEqual(group(r.body,item=>item.subsystem==='poster').map(item=>item.reason),['progress_unknown'],label+': only the unknown summary, no invented film issue');
}
seed();posterWorld.films=new Error('d1');r=await call('/api/admin/health');
assert.equal(r.status,200);assert.equal(group(r.body,item=>item.reason==='poster_missing').length,0,'a failed per-film read is not observed');assert.equal(oneGroup(r.body,item=>item.reason==='posters_missing','summary').affected,3);
seed();posterWorld.coverage=coverageOf({unproved:25});r=await call('/api/admin/health');
assert.deepEqual([oneGroup(r.body,item=>item.reason==='posters_missing','backlog').severity,oneGroup(r.body,item=>item.reason==='posters_missing','backlog').action.code],['warning','manual_review']);
{
 const module=context.CanonicalPosterRead;delete context.CanonicalPosterRead;
 try{seed();r=await call('/api/admin/health');assert.equal(r.status,200);assert.equal(r.body.catalogPosters,null);assert.equal(r.body.sources.posters.reason,'module_unavailable');assert.equal(r.body.sources.posters.evidence,'unreadable');}
 finally{context.CanonicalPosterRead=module;}
}
assert.deepEqual(puts,[]);
// ADR 0183: with the D1 read source selected the raw index object is not read; the index body is the D1-derived one (stubbed with the same entries) and the displayed
// version is the D1 token. The count of entries and the per-film dimensions come from that body. Any other selector value reads the raw object.
{
 const realDerived=context.derivedViewIndex,realVersion=context.viewIndexD1Version;
 let derivedCalls=0;
 context.derivedViewIndex=async()=>{derivedCalls++;return {p00:current(),p01:current({tasteProfileHash:'old'}),q2:{actualRating:3}};};
 context.viewIndexD1Version=async()=>'d1:p9.q9.r9';
 try{
  seed();records.delete(VIEW_INDEX);
  r=await call('/api/admin/health');
  assert.equal(r.status,200,JSON.stringify(r.body).slice(0,300));
  assert.equal(gets.includes(VIEW_INDEX),false,'the raw index is not read under d1');
  assert.ok(derivedCalls>=1);
  assert.equal(r.body.sources.viewIndex.present,true);assert.equal(r.body.sources.viewIndex.entries,3,'entries counted on the derived body');
  assert.equal(r.body.sources.viewIndex.version,'d1:p9.q9.r9','the displayed version is the D1 token');
  // AIR-558: the VIEW_INDEX_SOURCE selector is retired; there is no raw-object fallback to assert any more.
 }finally{context.derivedViewIndex=realDerived;context.viewIndexD1Version=realVersion;resetCache();}
}

console.log('Admin health API: bounded reads, grouped issues, unknown sources, generations, clocks, no pin and failures passed');
