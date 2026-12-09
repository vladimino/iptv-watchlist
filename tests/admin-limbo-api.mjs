// GET /api/admin/limbo: the published snapshot of the admin read plus two bounded enrichment objects (the prediction queue
// and the view index), evaluated by the pure data health model and paged under an extended pin. Covers the card's cases:
// 14+ days without progress, a retry due tomorrow, progress today, projection lag, observations without a Film, a stale
// pin, missing evidence, a changing generation, partial pages, and no bucket listing, no write, no outbound request.
import fs from 'node:fs';
import vm from 'node:vm';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {createHash} from 'node:crypto';
import {scoped,scopedReplacing} from '../scripts/bundle-scope.mjs';
import * as DI from '../src/domain/discovery-observation-index.js';

const source=fs.readFileSync('src/admin/limbo.js','utf8');
assert.doesNotMatch(source,/loadJSON|saveJSON|recoverStopEvents|enrichmentView|BUCKET\.(?:put|list|delete|head)|\.put\(|\.list\(|\.delete\(|\bfetch\(|waitUntil|discovery-latest|discovery-resolution|discovered-films|enrichment\/films|get\('programme\.json'|\.prepare\(|readFilmState|refreshPredictionQueue/,'the limbo read never writes, lists, scans films, falls back or reaches another store');
assert.match(source,/ENRICHMENT_KEY\+'prediction-queue\.json'/);
assert.match(source,/ENRICHMENT_KEY\+'view-index\.json'/);
assert.match(fs.readFileSync('src/worker.js','utf8'),/url\.pathname==='\/api\/admin\/limbo'\)return await adminLimboRoute\(request,env,url\)/);
const build=fs.readFileSync('build.mjs','utf8');
assert.match(build,/scoped\('src\/domain\/data-health\.js','DataHealth'\)/);
assert.match(build,/scoped\('src\/domain\/limbo-inventory\.js','LimboInventory'\)/);
assert.ok(build.indexOf('src/admin/read.js')<build.indexOf('src/admin/limbo.js')&&build.indexOf('src/admin/limbo.js')<build.indexOf("src/worker.js','utf8'));"),'the limbo module follows the read module and precedes the Worker entry');
assert.match(build,/assets\['\/admin\/limb'\]/);
assert.doesNotMatch(build,/assets\['\/admin\/limbo'\]/);
assert.match(build,/src\/admin\/limbo-client\.js/);

// R2 stand-in with etags and counters, as in the admin read test: every body is a real stream that must be consumed or cancelled.
const records=new Map(),etags=new Map(),uploaded=new Map();
let gets=[],heads=[],puts=[],lists=0,fetches=[];
const streams={opened:[],consumed:[],cancelled:[]};
const bucket={
 async get(key){
  if(key!=='enrichment/view-index.json')gets.push(key); // AIR-558: the view index is D1-derived, never an R2 read
  if(!records.has(key))return null;
  const text=JSON.stringify(records.get(key)),etag=etags.get(key);
  streams.opened.push(key);
  const body=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(text));controller.close();},cancel(){streams.cancelled.push(key);}});
  const read=async()=>{const consumed=await new Response(body).text();streams.consumed.push(key);return consumed;};
  return {etag,uploaded:uploaded.has(key)?uploaded.get(key):undefined,body,json:async()=>JSON.parse(await read()),text:read};
 },
 async head(key){heads.push(key);return records.has(key)?{etag:etags.get(key),uploaded:uploaded.get(key)}:null;},
 async put(key){puts.push(key);},
 async delete(key){puts.push('delete:'+key);},
 async list(){lists++;return {objects:[],truncated:false};},
};
const env={BUCKET:bucket};
let clockNow=Date.parse('2026-10-30T12:00:00.000Z');
const FrozenDate=class extends Date{constructor(...args){super(...(args.length?args:[clockNow]));}static now(){return clockNow;}};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date:FrozenDate,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,Uint32Array,DataView,atob,btoa,crypto:webcrypto,console,setTimeout,structuredClone,
 ASSETS:{},INITIAL_PERSONAL_RATINGS:{},FILM_TITLE_DICTIONARY:[],PERSON_NAME_DICTIONARY:[],
 fetch:async input=>{fetches.push(String(input instanceof Request?input.url:input));return new Response('unexpected',{status:599});}});
vm.runInContext(scoped('src/domain/discovery-observation-index.js','DiscoveryIndex'),context);
for(const file of ['src/domain/film-person.js','src/domain/prediction-versions.js','src/domain/film-history.js','src/domain/prediction-quality.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/filter-presets.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
vm.runInContext(scoped('src/domain/admin-query.js','AdminQuery'),context);
vm.runInContext(scoped('src/domain/data-health.js','DataHealth'),context);
vm.runInContext(scoped('src/domain/limbo-inventory.js','LimboInventory'),context);
vm.runInContext(fs.readFileSync('src/admin/owner-reviews.js','utf8'),context);
vm.runInContext(fs.readFileSync('src/admin/read.js','utf8'),context);
vm.runInContext(source,context);
vm.runInContext(scoped('src/domain/admin-actions.js','AdminActions'),context);
vm.runInContext(scoped('src/domain/discovery-identity-review.js','DiscoveryIdentity'),context);
vm.runInContext(scoped('src/domain/discovery-recovery.js','DiscoveryRecovery'),context);
vm.runInContext(fs.readFileSync('src/admin/discovery-recovery.js','utf8'),context);
for(const [file,name] of [['src/letterboxd-export.js','LetterboxdExport'],['src/letterboxd-match.js','LetterboxdMatch'],['src/domain/letterboxd-archive-zip.js','LetterboxdArchiveZip'],['src/domain/letterboxd-archive-preview.js','LetterboxdArchivePreview'],['src/domain/letterboxd-archive-apply.js','LetterboxdArchiveApply'],['src/domain/letterboxd-rated-admission.js','LetterboxdRatedAdmission'],['src/domain/letterboxd-import-registry.js','LetterboxdImportRegistry']])vm.runInContext(scoped(file,name),context);
vm.runInContext(scopedReplacing('src/letterboxd-identity.js','LetterboxdIdentity','const normTitle=LetterboxdMatch.normTitle;\n'),context);
vm.runInContext(fs.readFileSync('src/letterboxd-rated-candidates.js','utf8'),context);
vm.runInContext(scoped('src/domain/identity-work-inventory.js','IdentityWorkInventory'),context);
vm.runInContext(fs.readFileSync('src/admin/identity-work.js','utf8'),context);
vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),context);
installViewIndexFixture(context);
// AIR-558: the real token is a D1 read (D1 stays up when R2 fails); the seam's token opens an R2 body, so cancel it and tolerate an R2 outage.
vm.runInContext("viewIndexD1Version=async function(env){let object=null;try{object=await env.BUCKET.get('enrichment/view-index.json');}catch{}try{await object?.body?.cancel?.();}catch{}return 'fixture:'+(object?.etag??'none');}",context);
const worker=context.worker;
const resetCache=()=>vm.runInContext('ADMIN_SNAPSHOT_CACHE=null;ADMIN_LIMBO_CACHE=null',context);

const POINTER='epg/published-generation.json',QUEUE='enrichment/prediction-queue.json',INDEX='enrichment/view-index.json';
const G1='11111111-1111-4111-8111-111111111111',G2='22222222-2222-4222-8222-222222222222';
const programmeKey=run=>'epg/generations/'+run+'/programme.json';
const NOW='2026-10-30T12:00:00.000Z',H=3600000,D=86400000;
const at=ms=>new Date(Date.parse(NOW)+ms).toISOString();
function programmeOf(run){
 const films=[
  {id:'fresh1',tmdbId:'1001',title:'Свежий',original:'Fresh One',titleRu:'Свежий',titleStatus:'verified',year:2026,metadataAt:at(-2*D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
  {id:'stale2',tmdbId:'1002',title:'Старый',original:'Stale Two',titleRu:'Старый',titleStatus:'verified',year:2018,metadataAt:at(-40*D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
  {id:'blank3',title:'Blank Reel',original:'Blank Reel',year:2024,directors:[],actors:[],shows:[]},
  {id:'stalled4',tmdbId:'1004',title:'Застрявший',original:'Stalled Four',titleRu:'Застрявший',titleStatus:'verified',year:2020,metadataAt:at(-D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
  {id:'tomorrow5',tmdbId:'1005',title:'Завтра',original:'Tomorrow Five',titleRu:'Завтра',titleStatus:'verified',year:2021,metadataAt:at(-D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
  {id:'today6',tmdbId:'1006',title:'Сегодня',original:'Today Six',titleRu:'Сегодня',titleStatus:'verified',year:2022,metadataAt:at(-D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
  {id:'noevidence7',tmdbId:'1007',title:'Без данных',original:'No Evidence Seven',titleRu:'Без данных',titleStatus:'verified',year:2023,metadataAt:at(-D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
  {id:'overdue8',tmdbId:'1008',title:'Просрочен',original:'Overdue Eight',titleRu:'Просрочен',titleStatus:'verified',year:2019,metadataAt:at(-D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
  {id:'beyond9',tmdbId:'1009',title:'За пределом',original:'Beyond Nine',titleRu:'За пределом',titleStatus:'verified',year:2017,metadataAt:at(-D),synopsis:'s',peopleVersion:1,directors:[],actors:[],shows:[]},
 ];
 for(let index=0;index<30;index++)films.push({id:'p'+String(index).padStart(2,'0'),tmdbId:String(7000+index),title:'Маяк '+index,original:'Beacon '+index,titleRu:'Маяк '+index,titleStatus:'verified',directors:[],actors:[],shows:[]});
 return {runId:run,updatedAt:at(-5*H),watchlistCount:films.length,films,people:{directors:[],actors:[]},stats:{}};
}
function queueOf(run){
 return {schemaVersion:3,programmeRunId:run,refreshedAt:at(-H),lastCheckAt:at(-H),lastBatch:{finishedAt:at(-H),stage:'complete',reason:null},
  hotPending:['stalled4','tomorrow5','today6','noevidence7','overdue8','beyond9'],coldPending:['tmdb_5551'],pending:['stalled4','tomorrow5','today6','noevidence7','overdue8','beyond9'],
  retries:{tomorrow5:{attempts:2,retryAt:Date.parse(NOW)+3*H,kind:'parse_error',scope:'item',failedAt:at(-2*H),lastRunId:'run-7'},beyond9:{attempts:1,retryAt:Date.parse(NOW)+D,kind:'parse_error',scope:'item',failedAt:at(-H),lastRunId:'run-8'},overdue8:{attempts:1,retryAt:Date.parse(NOW)-5*H,kind:'parse_error',scope:'item',failedAt:at(-6*H),lastRunId:'run-6'}},
  work:{stalled4:{class:'prediction_only',requiredWork:'prediction_only'},today6:{class:'fingerprint_and_prediction',requiredWork:'fingerprint_and_prediction'},noevidence7:{class:'missing',requiredWork:'fingerprint_and_prediction'}},
  priority:{},metrics:{}};
}
function indexOf(){
 return {
  stalled4:{fingerprintHash:'f4',prediction:{generatedAt:at(-20*D),predictedRating:3.5}},
  tomorrow5:{fingerprintHash:'f5',prediction:{generatedAt:at(-3*D)}},
  today6:{fingerprintHash:'f6',prediction:{generatedAt:at(-2*H)}},
  overdue8:{fingerprintHash:'f8',prediction:{generatedAt:at(-D)}},
  beyond9:{fingerprintHash:'f9',prediction:{generatedAt:at(-D)}},
  fresh1:{fingerprintHash:'f1',prediction:{generatedAt:at(-D)}},
  tmdb_5551:{fingerprintHash:'c1',prediction:{generatedAt:at(-30*D)}},
 };
}
function seed({run=G1,queueRun=run,queue=true,index=true}={}){
 records.clear();etags.clear();uploaded.clear();gets=[];heads=[];puts=[];lists=0;fetches=[];resetCache();resetStreams();clockNow=Date.parse(NOW);
 records.set(POINTER,{phase:'published',programmeRunId:run,publishedAt:at(-5*H)});etags.set(POINTER,'ptr-'+run);uploaded.set(POINTER,new Date(NOW));
 records.set(programmeKey(run),programmeOf(run));etags.set(programmeKey(run),'prog-'+run);uploaded.set(programmeKey(run),new Date(NOW));
 records.set('programme.json',{runId:'root-must-not-be-read',films:[]});etags.set('programme.json','root');
 records.set('titles.json',{});etags.set('titles.json','titles-1');uploaded.set('titles.json',new Date(NOW));
 records.set('people.json',{});etags.set('people.json','people-1');uploaded.set('people.json',new Date(NOW));
 records.set('epg/discovery-resolution.json',{'must|not':{status:'needs_verification'}});etags.set('epg/discovery-resolution.json','ledger');
 if(queue){records.set(QUEUE,queueOf(queueRun));etags.set(QUEUE,'queue-1');uploaded.set(QUEUE,new Date(NOW));}
 if(index){records.set(INDEX,indexOf());etags.set(INDEX,'index-1');uploaded.set(INDEX,new Date(NOW));}
}
const openStreams=()=>streams.opened.length-streams.consumed.length-streams.cancelled.length;
const resetStreams=()=>{streams.opened.length=0;streams.consumed.length=0;streams.cancelled.length=0;};
const call=async(path,init)=>{const response=await worker.fetch(new Request('https://iptv.example'+path,init),env,{waitUntil(){throw new Error('background work on a GET');}});assert.equal(openStreams(),0,'every opened R2 body is consumed or cancelled after '+path);return {status:response.status,body:await response.json()};};
const manifestKey=run=>DI.observationIndexManifestKey(run);
const SNAPSHOT_KEYS=[POINTER,programmeKey(G1),POINTER,'titles.json','people.json','admin/owner-reviews.json',QUEUE,POINTER,manifestKey(G1)];
const byId=(r,id)=>r.body.items.find(item=>item.id===id);
const q=object=>'?'+new URLSearchParams(object).toString();

// 1. The whole inventory: the seven snapshot reads in order, then the pointer and the observation index manifest; no list,
// no write, no request, no ledger; the pin, the snapshot and the vocabularies.
seed();
let r=await call('/api/admin/limbo');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.deepEqual(gets,SNAPSHOT_KEYS);
assert.equal(lists,0);assert.deepEqual(puts,[]);assert.deepEqual(fetches,[]);assert.deepEqual(heads,[],'no index, nothing to compare');
assert.ok(!gets.includes('epg/discovery-resolution.json')&&!gets.includes('programme.json'));
assert.match(r.body.pin,/^L2\|2%7C/);
assert.equal(r.body.snapshot.programmeRunId,G1);
assert.equal(r.body.snapshot.evaluatedAt,NOW);
assert.equal(r.body.snapshot.queuePresent,true);assert.equal(r.body.snapshot.queueRefreshedAt,at(-H));assert.equal(r.body.snapshot.queueProgrammeRunId,G1);assert.equal(r.body.snapshot.indexPresent,true);
assert.deepEqual(r.body.snapshot.sources,[POINTER,'epg/generations/<programmeRunId>/programme.json','titles.json','people.json','admin/owner-reviews.json',QUEUE,INDEX,'epg/generations/<programmeRunId>/discovery-observations/manifest.json','epg/generations/<programmeRunId>/discovery-observations/shard-NN.json','epg/resolver-continuation.json','epg/discovery-status.json','epg/resolver-lease.json']);
assert.equal(r.body.attention.mode,'all');
assert.equal(r.body.filmStates.comparable,true);
assert.equal(r.body.filmStates.programmeRunId,G1);
assert.ok(r.body.filmStates.count>1);
assert.equal(r.body.filmStates.films.length,r.body.filmStates.count);
assert.ok(r.body.filmStates.films.every(film=>typeof film.id==='string'&&typeof film.signature==='string'));
assert.equal(r.body.attention.checked,false);
assert.equal(r.body.attention.now,null);
assert.equal(r.body.counts.actionNow,null);
assert.ok(r.body.items.every(item=>item.ownerAction&&item.ownerAction.now===false&&item.ownerAction.reason==='not_this_page'));
assert.deepEqual(r.body.vocabulary.causes,['retry_eligible','stalled','backoff','pending','manual_review','stale_projection','external_archive','unknown']);
assert.equal(r.body.limit,25);assert.equal(r.body.kind,null);assert.equal(r.body.age,null);
assert.deepEqual(r.body.coverage.observations,{available:false,reason:'index_missing',state:'missing',programmeRunId:G1},'no index: unavailable, never none');
assert.equal(r.body.coverage.films,'partial');
assert.equal(r.body.coverage.filmsObserved,40,'39 programme films and one catalog film from the queue');
assert.equal(r.body.total,r.body.counts.total);
assert.ok(r.body.total<=25?r.body.nextCursor===null:typeof r.body.nextCursor==='string');
const pin=r.body.pin;

// 2. The card's cases, one film each. Causes come from the health model's progress rule.
const all=[];let cursor=null;
do{r=await call('/api/admin/limbo'+q({pin,...(cursor?{cursor}:{})}));assert.equal(r.status,200,JSON.stringify(r.body));all.push(...r.body.items);cursor=r.body.nextCursor;}while(cursor);
assert.equal(new Set(all.map(item=>item.id)).size,all.length,'no duplicates across pages');
const find=id=>all.find(item=>item.id===id);
// 14+ days without progress: a queued film whose last prediction is 20 days old and has no retry is stalled.
const stalled=find('prediction/stuck/film:film:stalled4');
assert.ok(stalled,JSON.stringify(all.map(item=>item.id)));
assert.deepEqual([stalled.cause,stalled.kind,stalled.subsystem,stalled.reason,stalled.progress.status,stalled.age.days,stalled.film.title,stalled.film.storedId,stalled.film.inProgramme,stalled.links.film],['stalled','film','prediction','no_progress','stalled',20,'Застрявший','stalled4',true,'/admin?kind=film&id=film%3Astalled4']);
assert.equal(stalled.age.lastProgressAt,at(-20*D));
assert.deepEqual(stalled.action,{suggested:'investigate',code:'prediction_retry',eligible:false,reason:'already_queued'},'a queued film is not re-queued; the queue itself is the question');
assert.equal(stalled.film.identity.canonicalIdentity,'tmdb:1004');
assert.equal(find('fingerprint/stuck/film:film:stalled4'),undefined,'prediction_only work keeps the fingerprint current');
// Retry later: a retry inside the six-hour prediction cap is a valid backoff, never stuck; one scheduled a day ahead is beyond the policy.
const tomorrow=find('prediction/incomplete/film:film:tomorrow5');
assert.deepEqual([tomorrow.cause,tomorrow.progress.status,tomorrow.progress.retryAt,tomorrow.progress.attempts,tomorrow.diagnostics.failureReason,tomorrow.diagnostics.retryScope,tomorrow.diagnostics.lastRunId,tomorrow.action.reason],['backoff','waiting',at(3*H),2,'parse_error','item','run-7','in_backoff']);
const beyond=find('prediction/stuck/film:film:beyond9');
assert.deepEqual([beyond.cause,beyond.progress.status,beyond.reason,beyond.threshold.code],['retry_eligible','overdue','backoff_beyond_policy','predictionMaxBackoffMs']);
// Moved today: recent progress is pending, and the fingerprint work is listed beside the prediction.
const today=find('prediction/incomplete/film:film:today6');
assert.deepEqual([today.cause,today.progress.status,today.reason,today.age.days,today.action.reason],['pending','progressing','work_queued',0,'already_queued']);
const todayFingerprint=find('fingerprint/incomplete/film:film:today6');
assert.deepEqual([todayFingerprint.cause,todayFingerprint.reason,todayFingerprint.diagnostics.nextAction],['pending','work_queued','fingerprint_and_prediction']);
// Missing evidence: queued, no index entry, no retry: progress unknown and no eligibility claimed.
const noEvidence=find('prediction/incomplete/film:film:noevidence7');
assert.deepEqual([noEvidence.cause,noEvidence.progress.status,noEvidence.reason,noEvidence.age.ms,noEvidence.action.eligible,noEvidence.evidence.completeness],['unknown','unknown','work_queued',null,false,'complete']);
// Overdue retry: due five hours ago, beyond the two-hour grace, eligible now.
const overdue=find('prediction/stuck/film:film:overdue8');
assert.deepEqual([overdue.cause,overdue.progress.status,overdue.reason,overdue.progress.overdueMs,overdue.action],['retry_eligible','overdue','retry_overdue',5*H,{suggested:'bounded_action',code:'prediction_retry',eligible:true,reason:'eligible'}]);
// Metadata from the programme snapshot: stale and missing are actionable, fresh is silent.
const staleMeta=find('metadata/stale/film:film:stale2');
assert.deepEqual([staleMeta.cause,staleMeta.age.basis,staleMeta.age.days,staleMeta.action.code],['retry_eligible','freshness',40,'metadata_refresh']);
assert.equal(find('metadata/incomplete/film:film:blank3').cause,'retry_eligible');
assert.equal(all.some(item=>item.subjectId==='film:fresh1'),false,'a healthy film is not in limbo');
assert.equal(all.some(item=>item.subjectId==='film:blank3'&&item.subsystem==='identity'),false,'a Letterboxd film kept without TMDB is not an identity defect');
assert.equal(all.some(item=>item.subsystem==='poster'),false,'posters are not limbo items');
// A catalog film the programme does not carry: a minimal record with the queue's generation, no programme link claims.
const catalog=find('prediction/stuck/film:film:tmdb:5551');
assert.deepEqual([catalog.cause,catalog.film.storedId,catalog.film.inProgramme,catalog.film.title,catalog.film.identity.status,catalog.age.days],['stalled','tmdb_5551',false,null,null,30]);
assert.deepEqual([catalog.links.film,catalog.links.filmUnavailable],[null,'not_in_programme'],'the catalogue detail reads the programme only: no link that would answer 404');
assert.deepEqual([stalled.links.film,stalled.links.filmUnavailable],['/admin?kind=film&id=film%3Astalled4',null]);
// Every film link the inventory gives opens a record in the catalogue detail route.
for(const item of all.filter(entry=>entry.links.film)){const detail=await call('/api/admin/films/'+encodeURIComponent(item.film.id));assert.equal(detail.status,200,item.links.film);}
const missingDetail=await call('/api/admin/films/'+encodeURIComponent('film:tmdb:5551'));assert.equal(missingDetail.status,404,'the queue-only film really is absent from the catalogue detail');
// Counts cover the whole inventory and agree with the items.
assert.equal(r.body.counts.total,all.length);
assert.equal(r.body.counts.byCause.stalled,all.filter(item=>item.cause==='stalled').length);
assert.equal(r.body.counts.byKind.observation,0);
assert.deepEqual(r.body.context.map(issue=>[issue.id,issue.severity,issue.reason]),[['prediction_queue/incomplete/queue:prediction','info','work_pending']],'a fresh programme and a recently checked queue leave only the pending-work note');
assert.deepEqual(r.body.unread.map(entry=>entry.subsystem),['discovery','letterboxd_archive'],'what this read does not load is named, not shown as healthy');
assert.equal(r.body.thresholds.stalledMs,14*D);

// 3. Filters: by cause, subsystem, kind and age; unknown values are 400 before any read; observations are an honest empty list.
for(const path of ['/api/admin/limbo?cause=nope','/api/admin/limbo?subsystem=poster','/api/admin/limbo?kind=person','/api/admin/limbo?age=-1','/api/admin/limbo?age=366','/api/admin/limbo?age=1.5','/api/admin/limbo?age=abc','/api/admin/limbo?limit=0','/api/admin/limbo?limit=26','/api/admin/limbo?pin=garbage','/api/admin/limbo?pin='+encodeURIComponent('1|a|b|c|d|e'),'/api/admin/limbo?cause=stalled&causes=backoff','/api/admin/limbo?attention=later','/api/admin/limbo?causes=nope']){
 gets=[];r=await call(path);assert.equal(r.status,400,path);assert.deepEqual(gets,[],path+' cost no read');
}
assert.equal((await call('/api/admin/limbo?cause=nope')).body.error,'unknown_cause');
assert.equal((await call('/api/admin/limbo?subsystem=poster')).body.error,'unknown_subsystem');
assert.equal((await call('/api/admin/limbo?kind=person')).body.error,'unknown_kind');
assert.equal((await call('/api/admin/limbo?age=366')).body.error,'invalid_age');
assert.equal((await call('/api/admin/limbo?limit=26')).body.error,'invalid_limit');
assert.equal((await call('/api/admin/limbo?pin=garbage')).body.error,'invalid_pin');
assert.equal((await call('/api/admin/limbo?cause=stalled&causes=backoff')).body.error,'conflicting_cause');
assert.equal((await call('/api/admin/limbo?attention=later')).body.error,'unknown_attention');
assert.equal((await call('/api/admin/limbo?causes=nope')).body.error,'unknown_cause');
r=await call('/api/admin/limbo?causes=retry_eligible&causes=backoff');
assert.equal(r.status,200);
assert.ok(r.body.items.length>0&&r.body.items.every(item=>item.cause==='retry_eligible'||item.cause==='backoff'));
assert.deepEqual(r.body.causes,['backoff','retry_eligible']);
assert.equal(r.body.counts.total,all.length,'an OR of causes does not shrink the inventory counts');
r=await call('/api/admin/limbo?causes=none');
assert.equal(r.status,200);assert.deepEqual(r.body.items,[]);assert.equal(r.body.total,0);assert.equal(r.body.counts.total,all.length,'an empty cause selection is an empty page, not every cause');
r=await call('/api/admin/limbo?attention=now');
assert.equal(r.status,200);assert.deepEqual(r.body.items,[]);assert.equal(r.body.total,0);assert.equal(r.body.attention.checked,false);assert.equal(r.body.attention.now,null);assert.equal(r.body.counts.actionNow,null);
assert.equal(r.body.counts.total,all.length,'attention mode does not call the unchecked inventory empty');
r=await call('/api/admin/limbo?attention=all&cause=backoff');
assert.deepEqual(r.body.items.map(item=>item.id),['prediction/incomplete/film:film:tomorrow5']);
r=await call('/api/admin/limbo?cause=backoff&pin='+encodeURIComponent(pin));
assert.deepEqual(r.body.items.map(item=>item.id),['prediction/incomplete/film:film:tomorrow5']);assert.equal(r.body.total,1);assert.equal(r.body.cause,'backoff');
assert.equal(r.body.counts.total,all.length,'counts stay those of the whole inventory');
r=await call('/api/admin/limbo?subsystem=metadata');
assert.ok(r.body.items.length>0&&r.body.items.every(item=>item.subsystem==='metadata'));
r=await call('/api/admin/limbo?kind=observation');
assert.equal(r.status,200);assert.deepEqual(r.body.items,[]);assert.equal(r.body.total,0);assert.equal(r.body.coverage.observations.available,false,'no observation is claimed healthy: the source is unavailable');
const walkAll=async path=>{const out=[];let next=null;do{const page=await call(path+(next?'&cursor='+encodeURIComponent(next):''));assert.equal(page.status,200,JSON.stringify(page.body));out.push(...page.body.items);next=page.body.nextCursor;}while(next);return out;};
const aged=await walkAll('/api/admin/limbo?age=14');
assert.ok(aged.some(item=>item.id==='prediction/stuck/film:film:stalled4'));
assert.ok(aged.some(item=>item.id==='prediction/incomplete/film:film:noevidence7'),'an unknown age is kept by an age filter');
assert.equal(aged.some(item=>item.id==='prediction/incomplete/film:film:today6'),false);
assert.ok(aged.every(item=>item.age.ms===null||item.age.ms>=14*D));
r=await call('/api/admin/limbo?age=0');assert.equal(r.body.total,all.length);
r=await call('/api/admin/limbo?cause=retry_eligible&subsystem=prediction&kind=film&age=0');
assert.deepEqual(r.body.items.map(item=>item.id),['prediction/stuck/film:film:beyond9','prediction/stuck/film:film:overdue8'],'an overdue retry and one scheduled beyond the policy cap are both retryable');

// 4. Partial pages: a cursor walks the filtered list under the pin without duplicates; another filter, limit or evaluation refuses it.
const walked=[];cursor=null;let pages=0;
do{r=await call('/api/admin/limbo'+q({limit:'2',pin,...(cursor?{cursor}:{})}));assert.equal(r.status,200,JSON.stringify(r.body));walked.push(...r.body.items.map(item=>item.id));cursor=r.body.nextCursor;pages++;}while(cursor);
assert.deepEqual(walked,all.map(item=>item.id));assert.equal(pages,Math.ceil(all.length/2));
r=await call('/api/admin/limbo?limit=2');const firstCursor=r.body.nextCursor;
r=await call('/api/admin/limbo?limit=3&cursor='+encodeURIComponent(firstCursor));assert.equal(r.status,400);assert.equal(r.body.error,'stale_cursor','another limit');
r=await call('/api/admin/limbo?limit=2&cause=backoff&cursor='+encodeURIComponent(firstCursor));assert.equal(r.status,400);assert.equal(r.body.error,'stale_cursor','another filter');
r=await call('/api/admin/limbo?cursor=garbage');assert.equal(r.status,400);assert.equal(r.body.error,'stale_cursor');
r=await call('/api/admin/limbo?cursor='+encodeURIComponent('x'.repeat(4001)));assert.equal(r.status,400);assert.equal(r.body.error,'stale_cursor');
// The clock moves between pages: the cursor carries the evaluation clock, so page two is cut from the same evaluation.
r=await call('/api/admin/limbo?limit=2');const page1=r.body.items.map(item=>item.id),cursor1=r.body.nextCursor;
clockNow+=3*D;
r=await call('/api/admin/limbo?limit=2&cursor='+encodeURIComponent(cursor1));assert.equal(r.status,200);
assert.equal(r.body.snapshot.evaluatedAt,NOW,'the evaluation clock of the first page is reused');
assert.deepEqual([...page1,...r.body.items.map(item=>item.id)],all.map(item=>item.id).slice(0,4));
r=await call('/api/admin/limbo?limit=2');assert.equal(r.body.snapshot.evaluatedAt,at(3*D),'a fresh first page evaluates at the current clock');
clockNow=Date.parse(NOW);

// 5. Stale pin: the queue changed under the held pin; the admin pin alone is not enough; the base objects still refuse too.
seed();r=await call('/api/admin/limbo?limit=5');const pinA=r.body.pin,cursorA=r.body.nextCursor;
etags.set(QUEUE,'queue-2');
r=await call('/api/admin/limbo?pin='+encodeURIComponent(pinA));assert.equal(r.status,409);assert.equal(r.body.error,'stale_pin');assert.equal(Object.hasOwn(r.body,'items'),false);
r=await call('/api/admin/limbo?limit=5&pin='+encodeURIComponent(pinA)+'&cursor='+encodeURIComponent(cursorA));assert.equal(r.status,409);
r=await call('/api/admin/limbo?limit=5&cursor='+encodeURIComponent(cursorA));assert.equal(r.status,400);assert.equal(r.body.error,'stale_cursor','a cursor of the older queue version without a pin');
r=await call('/api/admin/limbo?limit=5');assert.equal(r.status,200);const pinB=r.body.pin;assert.notEqual(pinB,pinA);
etags.set(INDEX,'index-2');
r=await call('/api/admin/limbo?pin='+encodeURIComponent(pinB));assert.equal(r.status,409,'the view index alone');
r=await call('/api/admin/limbo');const pinC=r.body.pin;
etags.set('titles.json','titles-2');
r=await call('/api/admin/limbo?pin='+encodeURIComponent(pinC));assert.equal(r.status,409,'a dictionary of the base snapshot');
const adminPin=(await call('/api/admin/overview')).body.pin;
r=await call('/api/admin/limbo?pin='+encodeURIComponent(adminPin));assert.equal(r.status,400);assert.equal(r.body.error,'invalid_pin','an admin pin is not a limbo pin');

// 6. Projection lag: the queue was built for the previous generation. Its films are stale projections, not eligible, and the context says so.
seed({queueRun:G2});
r=await call('/api/admin/limbo');
assert.equal(r.status,200);
assert.ok(r.body.context.some(issue=>issue.id==='prediction_queue/stale/queue:prediction'&&issue.reason==='projection_generation_differs'),JSON.stringify(r.body.context));
assert.equal(r.body.snapshot.queueProgrammeRunId,G2);
const lagging=await walkAll('/api/admin/limbo?limit=25');
const laggingCatalog=lagging.find(item=>item.id==='prediction/stuck/film:film:tmdb:5551');
assert.deepEqual([laggingCatalog.cause,laggingCatalog.action.reason,laggingCatalog.evidence.anomalies],['stale_projection','generation_changed',['projection_generation_differs']]);
// Fail closed: every per-film diagnosis derived from that queue is a stale projection, never an eligible action, even for a
// programme film of the published generation (its overdue retry, its stalled prediction, its queued work).
const queueDerived=lagging.filter(item=>item.subsystem==='prediction'||item.subsystem==='fingerprint');
assert.ok(queueDerived.length>=6,JSON.stringify(queueDerived.map(item=>item.id)));
for(const item of queueDerived){
 assert.equal(item.cause,'stale_projection',item.id);
 assert.deepEqual(item.action,{suggested:'wait',code:'reread_snapshot',eligible:false,reason:'generation_changed'},item.id);
 assert.ok(item.evidence.anomalies.includes('projection_generation_differs'),item.id);
}
for(const id of ['prediction/stuck/film:film:overdue8','prediction/stuck/film:film:beyond9','prediction/stuck/film:film:stalled4'])assert.ok(queueDerived.some(item=>item.id===id),id);
assert.equal(lagging.some(item=>item.action.eligible===true&&(item.subsystem==='prediction'||item.subsystem==='fingerprint')),false,'no queue-derived item is actionable');
// Programme-derived diagnoses of the published generation keep their own verdict.
const laggingMeta=lagging.find(item=>item.id==='metadata/stale/film:film:stale2');
assert.deepEqual([laggingMeta.cause,laggingMeta.action.eligible,laggingMeta.evidence.anomalies],['retry_eligible',true,[]]);
r=await walkAll('/api/admin/limbo?cause=stale_projection&limit=25');
assert.deepEqual(r.map(item=>item.id).sort(),queueDerived.map(item=>item.id).sort());

// 7. Changing generation: the pointer moves to a generation whose programme object is absent; no root fallback, no items.
seed();r=await call('/api/admin/limbo');const pinG1=r.body.pin;
records.set(POINTER,{phase:'published',programmeRunId:G2,publishedAt:NOW});etags.set(POINTER,'ptr-'+G2);
r=await call('/api/admin/limbo?pin='+encodeURIComponent(pinG1));assert.equal(r.status,503);assert.equal(r.body.error,'programme_unavailable');
assert.ok(!gets.includes('programme.json'));
records.set(programmeKey(G2),programmeOf(G2));etags.set(programmeKey(G2),'prog-'+G2);
r=await call('/api/admin/limbo?pin='+encodeURIComponent(pinG1));assert.equal(r.status,409);assert.equal(r.body.error,'stale_pin');
r=await call('/api/admin/limbo');assert.equal(r.status,200);assert.equal(r.body.snapshot.programmeRunId,G2);
assert.ok(r.body.context.some(issue=>issue.id==='prediction_queue/stale/queue:prediction'),'the queue of the old generation is now a stale projection');

// 8. Missing objects: no queue is reported as missing evidence, never as a clear queue; no index leaves predictions without a clock.
seed({queue:false});
r=await call('/api/admin/limbo');
assert.equal(r.status,200);
assert.equal(r.body.snapshot.queuePresent,false);
assert.ok(r.body.unread.some(entry=>entry.subsystem==='prediction_queue'&&entry.evidence==='object_missing'),JSON.stringify(r.body.unread));
assert.equal(r.body.context.some(issue=>issue.subsystem==='prediction_queue'),false,'an absent queue is unread, not a clear queue');
assert.equal(r.body.items.some(item=>item.subsystem==='prediction'),false,'without the queue no prediction state is observed');
assert.ok((await walkAll('/api/admin/limbo?limit=25')).some(item=>item.id==='metadata/stale/film:film:stale2'),'the programme part still answers');
r=await call('/api/admin/limbo');
assert.match(r.body.pin,/\|\|fixture%3Aindex-1\|$/,'a missing queue is an empty version in the pin');
// AIR-558: an absent view-index object is no longer a state (the D1-derived index is always present, possibly empty), so the indexPresent=false assertions were removed.

// 9. Unavailable programme and storage: the same codes as the admin read.
seed();records.delete(POINTER);resetCache();
r=await call('/api/admin/limbo');assert.equal(r.status,503);assert.equal(r.body.error,'programme_unavailable');
seed();const failing={...bucket,async get(key){gets.push(key);if(key===QUEUE)throw new Error('r2 down');return bucket.get(key);}};
const response=await worker.fetch(new Request('https://iptv.example/api/admin/limbo'),{BUCKET:failing},{waitUntil(){throw new Error('background');}});
assert.equal(response.status,503);assert.equal((await response.json()).error,'storage_unavailable');
seed();
r=await call('/api/admin/limbo',{method:'POST'});assert.equal(r.status,405);assert.equal(r.body.error,'method_not_allowed');

// 10. Warm isolate: the same tuple re-reads the versions and reuses the parsed bodies; a changed queue is reparsed alone.
seed();await call('/api/admin/limbo');
resetStreams();gets=[];
r=await call('/api/admin/limbo');
assert.deepEqual(gets,SNAPSHOT_KEYS);
assert.deepEqual(streams.consumed.sort(),[POINTER,POINTER,POINTER],'only the pointers are parsed on a warm read');
assert.equal(streams.cancelled.length,5,'the five reused bodies are cancelled');
etags.set(QUEUE,'queue-3');resetStreams();
r=await call('/api/admin/limbo');
assert.deepEqual(streams.consumed.sort(),[POINTER,POINTER,POINTER,QUEUE].sort());

// 11. The observation index of the published generation: observation items with their titles, the index's own coverage,
// shards read only where the manifest names records, the resolution map and the ledger compared by `head` only, and
// unavailable (never empty) when the index is missing, of another generation, torn or malformed.
const sha=text=>createHash('sha256').update(text).digest('hex');
const RESOLUTION='epg/discovery-resolution.json',LEDGER=run=>'epg/generations/'+run+'/discovery-latest.json';
const obsShow=start=>({channelId:'c1',channel:'Первый',start,end:start+2*H});
const obsCandidate=(key,title)=>({key,title,normalizedTitle:title.toLowerCase(),year:2001,durations:[95],shows:[obsShow(Date.parse(NOW)+H)],seenInLatestSnapshot:true,lastSeenAt:Date.parse(NOW)-H,lastAiring:Date.parse(NOW)+H});
const obsDecisions={
 'тихий|2001':{status:'no_confident_match',attempts:5,evidenceKey:'ev-1',retryAt:null,terminalReason:'repeated_uncertain_match',lastAttemptAt:at(-20*D),checkedAt:at(-20*D)},
 'двойник|2001':{status:'ambiguous',attempts:2,evidenceKey:'ev-2',retryAt:at(D),lastAttemptAt:at(-H),checkedAt:at(-H)},
};
function seedIndex(run=G1,{writer='resolver_chunk'}={}){
 const built=DI.buildObservationIndex({programmeRunId:run,entries:[{candidate:obsCandidate('тихий|2001','Тихий'),decision:obsDecisions['тихий|2001']},{candidate:obsCandidate('двойник|2001','Двойник'),decision:obsDecisions['двойник|2001']}]});
 const shards=built.shards.map(items=>{const withHash=items.map(record=>({...record,decisionHash:sha(DI.canonicalJson(obsDecisions[record.key]))}));return {items:withHash,revision:sha(DI.canonicalJson(withHash))};});
 records.set(RESOLUTION,obsDecisions);etags.set(RESOLUTION,'res-1');
 records.set(LEDGER(run),{programmeRunId:run,items:[]});etags.set(LEDGER(run),'ledger-1');
 shards.forEach((shard,index)=>{const key=DI.observationIndexShardKey(run,index);records.set(key,DI.observationShardDocument(run,index,shard.items,shard.revision));etags.set(key,'shard-'+index+'-1');});
 records.set(manifestKey(run),DI.observationIndexManifest({programmeRunId:run,writtenAt:at(-H),writer:{kind:writer,hopId:'hop-1'},sources:{resolutionEtag:'res-1',ledgerEtag:'ledger-1'},shards:shards.map(shard=>({items:shard.items.length,revision:shard.revision})),coverage:built.coverage,counts:{awaitingFirstLookup:4}}));
 etags.set(manifestKey(run),'manifest-1');
 return shards;
}
seed();const obsShards=seedIndex();gets=[];heads=[];
r=await call('/api/admin/limbo?kind=observation');
assert.equal(r.status,200,JSON.stringify(r.body));
const withRecords=obsShards.map((shard,index)=>shard.items.length?DI.observationIndexShardKey(G1,index):null).filter(Boolean);
assert.deepEqual(gets.slice(SNAPSHOT_KEYS.length),[...withRecords,'epg/resolver-continuation.json','epg/discovery-status.json','epg/resolver-lease.json'],'shards that hold records, then one read of the coordination objects');
assert.deepEqual(heads.sort(),[LEDGER(G1),RESOLUTION].sort(),'the resolution map and the ledger by head only');
assert.ok(!gets.includes(RESOLUTION)&&!gets.includes(LEDGER(G1))&&lists===0&&puts.length===0);
assert.deepEqual(r.body.items.map(item=>[item.subjectId,item.observation.title,item.kind]).sort(),[['двойник|2001','Двойник','observation'],['тихий|2001','Тихий','observation']]);
assert.equal(r.body.items.find(item=>item.subjectId==='тихий|2001').cause,'manual_review','a terminal decision is not a wait');
assert.equal(r.body.items.find(item=>item.subjectId==='двойник|2001').reason,'identity_ambiguous');
assert.deepEqual(r.body.coverage.observations,{available:true,state:'fresh',reasons:[],programmeRunId:G1,writtenAt:at(-H),writer:'resolver_chunk',scope:'current_unresolved_with_decision',indexed:2,eligible:2,omitted:{cap:0,oversized:0,malformed:0},complete:true,awaitingFirstLookup:4});
assert.equal(r.body.coverage.observationsObserved,2);
const obsPin=r.body.pin;
assert.match(obsPin,/^L3\|/,'a judged index pins the coordination objects too');
assert.match(obsPin,/manifest-1/,'the manifest version is part of the pin');
// Warm: the same manifest reuses the parsed shards and cancels its body. The coordination objects are read again.
gets=[];resetStreams();
r=await call('/api/admin/limbo?kind=observation&pin='+encodeURIComponent(obsPin));
assert.equal(r.status,200);
assert.deepEqual(gets.slice(SNAPSHOT_KEYS.length),['epg/resolver-continuation.json','epg/discovery-status.json','epg/resolver-lease.json'],'no shard is read again');
assert.ok(streams.cancelled.includes(manifestKey(G1)));
// A chunk rewrote the index: the pin is stale.
etags.set(manifestKey(G1),'manifest-2');
r=await call('/api/admin/limbo?pin='+encodeURIComponent(obsPin));assert.equal(r.status,409);assert.equal(r.body.error,'stale_pin');
// The resolution map moved since the index was written: stale, still shown, and said so.
etags.set(RESOLUTION,'res-2');
r=await call('/api/admin/limbo?kind=observation');
assert.equal(r.body.coverage.observations.state,'stale');
assert.deepEqual(r.body.coverage.observations.reasons,['resolution_changed']);
assert.equal(r.body.items.length,2);
// Torn: a shard of another revision than the manifest names.
seed();seedIndex();
const tornIndex=obsShards.findIndex(shard=>shard.items.length);
records.set(DI.observationIndexShardKey(G1,tornIndex),{...records.get(DI.observationIndexShardKey(G1,tornIndex)),revision:sha('other')});
r=await call('/api/admin/limbo?kind=observation');
assert.deepEqual([r.body.coverage.observations.available,r.body.coverage.observations.reason],[false,'index_torn']);
assert.deepEqual(r.body.items,[],'a torn index lists nothing and says it is unavailable');
// Another generation's manifest under this generation's key, and a malformed one.
seed();seedIndex();records.set(manifestKey(G1),{...records.get(manifestKey(G1)),programmeRunId:G2});
r=await call('/api/admin/limbo');assert.equal(r.body.coverage.observations.reason,'index_other_generation');
seed();seedIndex();records.set(manifestKey(G1),{kind:'something'});
r=await call('/api/admin/limbo');assert.equal(r.body.coverage.observations.reason,'index_malformed');
// The index of the previous generation is never read for the new one.
seed();seedIndex(G2);
r=await call('/api/admin/limbo');assert.equal(r.body.coverage.observations.reason,'index_missing');
assert.ok(!gets.some(key=>key.includes('/'+G2+'/')));
// Storage failure on the index alone: the inventory answers, observations unavailable.
seed();seedIndex();
const failingIndex={...bucket,async get(key){gets.push(key);if(key===manifestKey(G1))throw new Error('r2 down');return bucket.get(key);}};
const indexResponse=await worker.fetch(new Request('https://iptv.example/api/admin/limbo'),{BUCKET:failingIndex},{waitUntil(){throw new Error('background');}});
assert.equal(indexResponse.status,200);
assert.equal((await indexResponse.json()).coverage.observations.available,false);

// 12. Attention is the existing recovery gate over the loaded index, not the coarse cause. A terminal observation with the
// same evidence is a confirmed reconsider. An ambiguous one is not. A stale index makes both "not now", including a
// coarse manual_review row, and the full register still lists them.
function seedActionable(){
 seed();
 const quiet={status:'no_confident_match',attempts:5,evidenceKey:null,retryAt:null,terminalReason:'repeated_uncertain_match',lastAttemptAt:at(-20*D),checkedAt:at(-20*D)};
 const gone={status:'ambiguous',attempts:2,evidenceKey:null,retryAt:at(D),lastAttemptAt:at(-H),checkedAt:at(-H)};
 const decisions={'тихий дождь|2014':quiet,'исчезнувшая|2014':gone};
 const candidate=(key,title)=>({...obsCandidate(key,title),year:2014,normalizedTitle:key.split('|')[0]});
 const entries=[{candidate:candidate('тихий дождь|2014','Тихий дождь'),decision:quiet},{candidate:candidate('исчезнувшая|2014','Исчезнувшая'),decision:gone}];
 const built=DI.buildObservationIndex({programmeRunId:G1,entries});
 const shards=built.shards.map(items=>{const withHash=items.map(record=>({...record,decisionHash:sha(DI.canonicalJson(decisions[record.key]))}));return {items:withHash,revision:sha(DI.canonicalJson(withHash))};});
 records.set(RESOLUTION,decisions);etags.set(RESOLUTION,'res-1');
 records.set(LEDGER(G1),{programmeRunId:G1,items:[]});etags.set(LEDGER(G1),'ledger-1');
 shards.forEach((shard,index)=>{const key=DI.observationIndexShardKey(G1,index);records.set(key,DI.observationShardDocument(G1,index,shard.items,shard.revision));etags.set(key,'shard-'+index+'-1');});
 records.set(manifestKey(G1),DI.observationIndexManifest({programmeRunId:G1,writtenAt:at(-H),writer:{kind:'resolver_chunk',hopId:'hop-1'},sources:{resolutionEtag:'res-1',ledgerEtag:'ledger-1'},shards:shards.map(shard=>({items:shard.items.length,revision:shard.revision})),coverage:built.coverage,counts:{awaitingFirstLookup:0}}));
 etags.set(manifestKey(G1),'manifest-action');
}
seedActionable();
r=await call('/api/admin/limbo?attention=now');
assert.equal(r.status,200,JSON.stringify(r.body));
assert.equal(r.body.attention.checked,true);
assert.equal(r.body.attention.now,1);
assert.equal(r.body.counts.actionNow,1);
assert.equal(r.body.counts.actionNowByCause.manual_review,1);
assert.ok(r.body.counts.total>1,'the inventory count is not the action count');
assert.deepEqual(r.body.items.map(item=>item.observation.title),['Тихий дождь']);
assert.equal(r.body.items[0].cause,'manual_review');
assert.deepEqual(r.body.items[0].ownerAction,{now:true,checked:true,capability:'discovery_reconsider',reason:'eligible'});
const actionPin=r.body.pin;
r=await call('/api/admin/limbo?attention=all&kind=observation');
assert.deepEqual(r.body.items.map(item=>item.observation.title).sort(),['Исчезнувшая','Тихий дождь']);
const disappeared=r.body.items.find(item=>item.observation.title==='Исчезнувшая');
assert.equal(disappeared.cause,'manual_review');
assert.equal(disappeared.ownerAction.now,false);
assert.equal(disappeared.ownerAction.reason,'identity_ambiguous');
r=await call('/api/admin/limbo?attention=all&limit=1');
const otherCursor=r.body.nextCursor;
r=await call('/api/admin/limbo?attention=now&limit=1&cursor='+encodeURIComponent(otherCursor));
assert.equal(r.status,400);assert.equal(r.body.error,'stale_cursor','a cursor does not cross attention modes');
etags.set(RESOLUTION,'res-moved');resetCache();
r=await call('/api/admin/limbo?attention=now');
assert.equal(r.body.attention.checked,true);
assert.deepEqual(r.body.items,[],'a stale index is not an owner action, even for manual_review');
assert.equal(r.body.attention.now,0);
assert.equal(r.body.counts.actionNow,0);
r=await call('/api/admin/limbo?attention=all&kind=observation');
assert.equal(r.body.items.length,2);
assert.ok(r.body.items.every(item=>item.ownerAction.now===false&&item.ownerAction.reason==='index_not_current'));
r=await call('/api/admin/limbo?attention=now&pin='+encodeURIComponent(actionPin));
assert.equal(r.status,200,'a moved resolution etag is index freshness, not a pin component');
assert.equal(r.body.pin,actionPin);
records.set('epg/resolver-continuation.json',{programmeRunId:G1,hop:1});
etags.set('epg/resolver-continuation.json','cont-2');
resetCache();
r=await call('/api/admin/limbo?attention=now&pin='+encodeURIComponent(actionPin));
assert.equal(r.status,409);assert.equal(r.body.error,'stale_pin','a changed continuation is part of the coordination pin');

// 13. Mode d1 is a completed check: an otherwise eligible reconsider is not an owner action. The writers are not called.
function epgDb(mode,{throwAuthority=false}={}){
 const tables=['published_epg_authority','published_epg_cas','published_epg_generation','published_epg_document','published_epg_member','published_epg_show','published_epg_stage','published_epg_stage_chunk','published_epg_stage_row'];
 return {prepare(sql){return {bind(){return this;},async first(){
  if(throwAuthority)throw new Error('d1 down');
  if(sql.includes('schema_contract'))return {version:8};
  if(sql.includes('published_epg_authority'))return {mode,programmeRunId:G1,mirrorProgrammeRunId:null};
  return null;
 },async all(){return {results:tables.map(name=>({name}))};}};}};
}
async function callEnv(path,extra){
 resetCache();
 const response=await worker.fetch(new Request('https://iptv.example'+path),{...env,...extra},{waitUntil(){throw new Error('background');}});
 assert.equal(openStreams(),0,'every opened R2 body is consumed or cancelled after '+path);
 return {status:response.status,body:await response.json()};
}
seedActionable();
r=await callEnv('/api/admin/limbo?attention=now',{DB:epgDb('d1')});
assert.equal(r.status,200,JSON.stringify(r.body));
assert.equal(r.body.attention.checked,true);
assert.equal(r.body.attention.reason,null);
assert.equal(r.body.attention.now,0);
assert.equal(r.body.counts.actionNow,0);
assert.deepEqual(r.body.items,[]);
assert.match(decodeURIComponent(r.body.pin),/~d1$/);
r=await callEnv('/api/admin/limbo?attention=all&kind=observation',{DB:epgDb('d1')});
assert.equal(r.body.items.length,2);
const quietD1=r.body.items.find(item=>item.observation.title==='Тихий дождь');
assert.equal(quietD1.ownerAction.now,false);
assert.equal(quietD1.ownerAction.checked,true);
assert.equal(quietD1.ownerAction.capability,null);
assert.equal(quietD1.ownerAction.reason,'unknown_authority');
assert.ok(r.body.counts.total>r.body.items.length,'the full register stays beside the refused action');

// 14. An unreadable coordination object is not a verified zero. The specific reason is on attention, the action counts
// are null, and the full register keeps the rows with the write unchecked. An unreadable object still pins the tuple.
async function unreadCoordination(key,reason){
 seedActionable();
 const failing={...bucket,async get(name){if(name===key){gets.push(name);throw new Error('r2 down');}return bucket.get(name);}};
 const now=await callEnv('/api/admin/limbo?attention=now',{BUCKET:failing});
 assert.equal(now.status,200,JSON.stringify(now.body));
 assert.equal(now.body.attention.checked,false);
 assert.equal(now.body.attention.reason,reason);
 assert.equal(now.body.attention.now,null);
 assert.equal(now.body.counts.actionNow,null);
 assert.equal(now.body.counts.actionNowByCause,null);
 assert.deepEqual(now.body.items,[]);
 assert.ok(now.body.counts.total>0,'an unreadable coordination object does not drop the inventory');
 assert.match(decodeURIComponent(now.body.pin),/unavailable/);
 const all=await callEnv('/api/admin/limbo?attention=all&kind=observation',{BUCKET:failing});
 assert.equal(all.body.items.length,2);
 assert.ok(all.body.items.every(item=>item.ownerAction.now===false&&item.ownerAction.checked===false&&item.ownerAction.reason==='not_checked'));
 return now.body.pin;
}
const statusPin=await unreadCoordination('epg/discovery-status.json','coordination_status');
await unreadCoordination('epg/resolver-continuation.json','coordination_continuation');
await unreadCoordination('epg/resolver-lease.json','coordination_lease');
seedActionable();
r=await call('/api/admin/limbo?attention=now&pin='+encodeURIComponent(statusPin));
assert.equal(r.status,409);assert.equal(r.body.error,'stale_pin','a later readable status refuses the pin taken while it was unreadable');
seedActionable();
r=await callEnv('/api/admin/limbo?attention=now',{DB:epgDb('r2',{throwAuthority:true})});
assert.equal(r.body.attention.checked,false);
assert.equal(r.body.attention.reason,'coordination_authority');
assert.equal(r.body.attention.now,null);
assert.equal(r.body.counts.actionNow,null);
assert.deepEqual(r.body.items,[]);
r=await callEnv('/api/admin/limbo?attention=all&kind=observation',{DB:epgDb('r2',{throwAuthority:true})});
assert.equal(r.body.items.length,2);
assert.ok(r.body.items.every(item=>item.ownerAction.now===false&&item.ownerAction.checked===false));
assert.ok(r.body.counts.total>0);
// An unreadable object wins over a known d1 mode: the check is not completed.
seedActionable();
const failingStatus={...bucket,async get(name){if(name==='epg/discovery-status.json'){gets.push(name);throw new Error('r2 down');}return bucket.get(name);}};
r=await callEnv('/api/admin/limbo?attention=now',{BUCKET:failingStatus,DB:epgDb('d1')});
assert.equal(r.body.attention.checked,false);
assert.equal(r.body.attention.reason,'coordination_status');
assert.equal(r.body.attention.now,null);
assert.deepEqual(r.body.items,[]);

// 13. AIR-528: the authority may answer state `stale` with manifest null (reason generation_moved, the D1 generation moved while
// the index was read). That is not a readable index: the route answers 200, the EPG lane is unavailable (never zero), Film keeps
// showing, no reader dereferences the manifest, and a valid stale index with a manifest behaves exactly as before. The injected
// shape is the one the real authority returns when the D1 generation moves after its SELECT; that path is driven against the real
// authority and a synthetic D1 in tests/discovery-authority.mjs (AIR-528 block before the chunked show reads). `index_flips_between_calls`
// only means the index is healthy on one request and stale on the next; it does not simulate a flip inside one read.
seed();seedIndex();
vm.runInContext('var __realIndexRead=discoveryIndexRead;var __indexMode="real";var __indexCalls=0;discoveryIndexRead=async(...args)=>{__indexCalls++;const real=await __realIndexRead(...args);if(__indexMode==="moved")return {state:"stale",reasons:["generation_moved"],programmeRunId:null,manifest:null,manifestEtag:null,records:[]};if(__indexMode==="index_flips_between_calls"&&__indexCalls>1)return {state:"stale",reasons:["generation_moved"],programmeRunId:null,manifest:null,manifestEtag:null,records:[]};return real;};',context);
const setIndexMode=mode=>vm.runInContext('__indexMode='+JSON.stringify(mode)+';__indexCalls=0;ADMIN_LIMBO_CACHE=null;ADMIN_SNAPSHOT_CACHE=null',context);
const writesBefore=puts.length,fetchesBefore=fetches.length;
setIndexMode('real');
r=await call('/api/admin/limbo');
assert.equal(r.status,200);assert.equal(r.body.coverage.observations.available,true,'a valid index with a manifest is read as before');
const filmIds=new Set(r.body.items.filter(item=>item.kind==='film').map(item=>item.subjectId));assert.ok(filmIds.size>0);
for(const mode of ['moved','index_flips_between_calls']){
 setIndexMode(mode);
 if(mode==='index_flips_between_calls'){await call('/api/admin/limbo');}
 r=await call('/api/admin/limbo');
 assert.equal(r.status,200,mode+': no 500 when the index has no manifest');
 assert.equal(r.body.coverage.observations.available,false,mode+': EPG observations are unavailable, not none');
 assert.equal(r.body.coverage.observations.state,'stale');
 assert.deepEqual(r.body.coverage.observations.reasons,['generation_moved'],'the reason is kept');
 assert.equal(r.body.coverage.observations.writtenAt,undefined);
 assert.equal(r.body.items.filter(item=>item.kind==='observation').length,0,'no observation row is invented');
 {const shown=new Set(r.body.items.filter(item=>item.kind==='film').map(item=>item.subjectId));assert.ok([...filmIds].every(id=>shown.has(id)),'Film items still show');}
 assert.ok(!JSON.stringify(r.body).includes('Cannot read properties'));
 r=await call('/api/admin/limbo?attention=now');
 assert.equal(r.status,200);assert.equal(r.body.attention.checked,false);assert.equal(r.body.attention.now,null);
}
assert.equal(puts.length,writesBefore,'a GET never writes');assert.equal(fetches.length,fetchesBefore,'no outbound request');
// The same state through the real /api/admin/identity-work route (film and EPG lanes; the Letterboxd lane reads no limbo).
for(const mode of ['moved','index_flips_between_calls']){
 setIndexMode(mode);
 if(mode==='index_flips_between_calls'){await call('/api/admin/identity-work?type=film');}
 for(const type of ['film','epg_observation']){
  r=await call('/api/admin/identity-work?type='+type);
  assert.equal(r.status,200,mode+' '+type+': identity-work answers 200');
  assert.ok(!JSON.stringify(r.body).includes('Cannot read properties'),'no raw TypeError text');
  assert.ok(!JSON.stringify(r.body).includes('evaluation_failed'));
 }
 r=await call('/api/admin/identity-work?type=epg_observation');
 const epg=r.body.coverage.epg_observation;
 assert.equal(epg.state,'unavailable','EPG is unavailable, never counted as zero');
 assert.equal(epg.reason,'index_stale');
 assert.deepEqual(epg.index.reasons,['generation_moved']);
 assert.deepEqual(r.body.rows,[]);
 r=await call('/api/admin/identity-work?type=film');
 assert.equal(r.body.coverage.film.state,'partial','Film keeps its own coverage');
}
// The default, unfiltered request is what the owner page sends. With a real Letterboxd registry and candidate document seeded, a
// stale/manifest:null EPG index must not block the Film lane or the candidate lane (cross-lane isolation), nor read as "no work".
{
 const SHA='a'.repeat(64),REG='letterboxd/imports/registry.json',DOC='letterboxd/imports/'+SHA+'/rated-candidates.json';
 const stamp=new Date(Date.parse(NOW)-9*D).toISOString();
 records.set(DOC,{schemaVersion:1,archiveSha256:SHA,generatedAt:stamp,candidates:{c1:{code:'c1',state:'pending',reason:null,name:'Seeded Candidate',year:2001,rating:4,chunk:0,observedAt:stamp,registeredAt:stamp}},checkpoint:{cursor:null,stopped:null}});etags.set(DOC,'doc-1');
 records.set(REG,{schemaVersion:1,updatedAt:stamp,archives:{[SHA]:{registeredAt:stamp,generatedAt:stamp,counts:{pending:1,admitting:0,needs_review:0,verified:0,removed:0},documentEtag:'doc-1',summarizedAt:stamp}}});etags.set(REG,'reg-1');
 const listing={...bucket,async list(){lists++;return {objects:[],delimitedPrefixes:['letterboxd/imports/'+SHA+'/'],truncated:false};}};
 const sqlSeen=[];const writesBefore=puts.length,fetchesBefore=fetches.length;
 for(const mode of ['moved','index_flips_between_calls']){
  setIndexMode(mode);
  if(mode==='index_flips_between_calls'){await callEnv('/api/admin/identity-work',{BUCKET:listing});}
  r=await callEnv('/api/admin/identity-work',{BUCKET:listing});
  assert.equal(r.status,200,mode+': the default three-lane read answers 200');
  const text=JSON.stringify(r.body);
  assert.ok(!text.includes('Cannot read properties')&&!text.includes('evaluation_failed')&&!text.includes('storage_unavailable'));
  assert.equal(r.body.coverage.epg_observation.state,'unavailable');
  assert.equal(r.body.coverage.epg_observation.reason,'index_stale');
  assert.deepEqual(r.body.coverage.epg_observation.index.reasons,['generation_moved']);
  assert.equal(r.body.coverage.film.state,'partial','Film lane answers');
  assert.equal(r.body.coverage.letterboxd_rated_candidate.enumeration.state,'complete','Letterboxd enumeration stays truthful');
  assert.ok(r.body.rows.some(row=>row.type==='film'),'Film rows remain');
  // The first page is full of Film rows, so the candidate lane is reached by following the cursor under the same pin.
  const first=r.body;let all=[...first.rows],page=first,guard=0;
  while(page.nextCursor&&guard++<20){
   setIndexMode('moved');
   const next=await callEnv('/api/admin/identity-work?pin='+encodeURIComponent(page.pin)+'&cursor='+encodeURIComponent(page.nextCursor),{BUCKET:listing});
   assert.equal(next.status,200,mode+': later pages answer 200 '+JSON.stringify(next.body).slice(0,200));
   page=next.body;all=all.concat(page.rows);
  }
  const laneOf=row=>row.type||row.lane;
  const candidates=all.filter(row=>laneOf(row)==='letterboxd_rated_candidate');
  assert.equal(candidates.length,1,'the seeded candidate is listed, not "no work"');
  assert.equal(candidates[0].archiveSha256,SHA);
  assert.ok(!all.some(row=>laneOf(row)==='epg_observation'),'EPG rows are withheld');
 }
 assert.equal(puts.length,writesBefore,'no write');assert.equal(fetches.length,fetchesBefore,'no outbound request');
 records.delete(DOC);records.delete(REG);etags.delete(DOC);etags.delete(REG);
}
setIndexMode('real');
r=await call('/api/admin/identity-work?type=epg_observation');
assert.equal(r.status,200);assert.equal(r.body.coverage.epg_observation.state,'partial','a valid index is judged as before');
setIndexMode('real');
r=await call('/api/admin/limbo');assert.equal(r.body.coverage.observations.available,true,'the index is read again once the generation settles');

// ADR 0183: with the D1 read source selected the raw index object is never read. The index body comes from the D1-derived reader (stubbed here with the same fixture),
// the pin's index version is the D1 token instead of an ETag, and the snapshot cache follows the token. Any other selector value keeps the raw object.
{
 const realDerived=context.derivedViewIndex,realVersion=context.viewIndexD1Version;
 let token='d1:p1.q1.r1',derivedCalls=0;
 context.derivedViewIndex=async()=>{derivedCalls++;return indexOf();};
 context.viewIndexD1Version=async()=>token;
 try{
  seed({index:false});
  r=await call('/api/admin/limbo');
  assert.equal(r.status,200,JSON.stringify(r.body));
  assert.equal(gets.includes(INDEX),false,'the raw index is not read under d1');
  assert.ok(derivedCalls>=1,'the D1 derived index was used');
  assert.ok(r.body.coverage&&r.body.items.length>0,'the inventory is built from the derived body');
  const pinD=r.body.pin,callsBefore=derivedCalls;
  r=await call('/api/admin/limbo?pin='+encodeURIComponent(pinD));
  assert.equal(r.status,200,'the pin is stable while the D1 token is unchanged');
  assert.equal(derivedCalls,callsBefore,'the cached body is reused while the token is unchanged');
  token='d1:p2.q1.r1';
  r=await call('/api/admin/limbo?pin='+encodeURIComponent(pinD));
  assert.equal(r.status,409);assert.equal(r.body.error,'stale_pin','a committed prediction or ratings write moves the pin');
  assert.equal(gets.includes(INDEX),false,'still no raw read');
  // AIR-558: the VIEW_INDEX_SOURCE selector is retired; there is no raw-object fallback to assert any more.
 }finally{context.derivedViewIndex=realDerived;context.viewIndexD1Version=realVersion;resetCache();}
}

// 15. AIR-887 (ADR 0245 P17): under the D1 Predictions authority the queue comes through `PredictionD1.routeRead` (the authority), never from the frozen R2 mirror.
// Under the R2 authority `routeRead` does not handle the key and the R2 object is read as before (every block above).
{
 seedActionable();
 const routedKeys=[];
 context.PredictionD1={predictionMutableKey:key=>key===QUEUE?'queue':null,
  routeRead:async(_env,key)=>{routedKeys.push(key);return {handled:true,value:{...queueOf(G1),refreshedAt:at(-2*H)}};}};
 try{
  gets=[];
  const routed=await callEnv('/api/admin/limbo');
  assert.equal(routed.status,200,JSON.stringify(routed.body));
  assert.deepEqual(routedKeys,[QUEUE],'the queue is read once through the authority route');
  assert.ok(!gets.includes(QUEUE),'the frozen R2 queue object is not read under the D1 authority');
  assert.equal(routed.body.snapshot.queuePresent,true);
  assert.equal(routed.body.snapshot.queueRefreshedAt,at(-2*H),'the routed D1 queue, not the R2 mirror, is what the page shows');
  // a queue the authority does not have is absent, never an R2 fallback
  context.PredictionD1.routeRead=async()=>({handled:true,value:null});
  gets=[];
  const none=await callEnv('/api/admin/limbo');
  assert.equal(none.status,200,JSON.stringify(none.body));
  assert.equal(none.body.snapshot.queuePresent,false);
  assert.ok(!gets.includes(QUEUE));
  // not handled (R2 authority): the R2 object is read exactly as before
  context.PredictionD1.routeRead=async()=>({handled:false});
  gets=[];
  const legacy=await callEnv('/api/admin/limbo');
  assert.equal(legacy.status,200,JSON.stringify(legacy.body));
  assert.ok(gets.includes(QUEUE));
  assert.equal(legacy.body.snapshot.queueRefreshedAt,at(-H));
 }finally{delete context.PredictionD1;resetCache();}
}

console.log('Admin limbo API: reads, causes, filters, pages, stale pin, projection lag, changing generation, missing objects, warm isolate and the observation index passed');
