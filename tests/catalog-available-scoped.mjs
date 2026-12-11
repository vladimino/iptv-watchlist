// AIR-919 (P17c): GET /api/catalog/available at the scoped prediction route equals the unchanged whole-index route on the same world, reads only the keys its own gates leave, and refuses typed.
import fs from 'node:fs';
import vm from 'node:vm';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import * as R from '../src/film-prediction-repository.js';
import {createPredictionReadFacade} from '../src/film-prediction-read-facade.js';
import {createPredictionViewRead} from '../src/prediction-view-reader.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
const PH=sha256Hex('profile-p1'),OLDH=sha256Hex('profile-old');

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
const profile={version:1,profileHash:PH};
const FP=R.fingerprintIdentityOf({fingerprintSchemaVersion:1,plotMechanics:['investigation'],moodLabels:['мрачный'],execution:{payoff:'strong',pacing:'unknown'}}),FPH=FP.fingerprintHash;
const prediction=(extra={})=>({predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:['Investigation'],mainRisk:'Slow start',moodLabels:['мрачный','напряжённый'],tasteProfileVersion:1,tasteProfileHash:PH,fingerprintHash:FPH,fingerprintSchemaVersion:1,predictionPromptVersion:1,...extra});
const fingerprint={fingerprintHash:FPH,plotMechanics:['investigation'],moodLabels:['мрачный'],execution:{payoff:'strong',pacing:'unknown'}};
const current=(extra={})=>({prediction:prediction(extra),fingerprintHash:FPH,impactFeatures:{fingerprintHash:FPH,fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint});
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
  lid14:film('lid14',7,[show(now-10*hour)]),                                      // a Letterboxd-id record of the same TMDB film as tmdb_7, earlier availability
  tmdb_15:film('tmdb_15',15,[show(now+23*hour)]),                                 // future only
  tmdb_16:film('tmdb_16',16,[show(now-hour)],{canonicalIdentity:null}),           // unverified identity
  tmdb_17:film('tmdb_17',17,[show(now-hour)]),                                    // rated through the seed only
  tmdb_18:film('tmdb_18',18,[show(now-30*60000)]),                                // on air
  tmdb_19:film('tmdb_19',19,[show(now-hour)]),                                    // no prediction at all
 });
 records.set(constant('ENRICHMENT_KEY')+'view-index.json',{
  tmdb_42:current(),tmdb_43:current(),tmdb_7:current(),tmdb_8:current({tasteProfileHash:OLDH}),tmdb_9:current(),tmdb_10:current(),tmdb_11:{...current(),actualRating:4},tmdb_13:current(),lid14:current(),tmdb_15:current(),tmdb_16:current(),tmdb_17:current(),tmdb_18:current(),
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
// ---- the REAL seam: the real reader, the real P17a facade and the real relational repository over a sqlite D1 stand-in -----------------------------------------------------------------
// The relational world is generated from the legacy view-index fixture (the same facts, keyed by canonical film.id and reached through film_external_id claims), so the two routes answer the same world.
const T='2026-12-10T10:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const file=migrated();
sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
const filmIdOf=key=>'film:'+key.replace(/[^A-Za-z0-9]/g,'_');
function relationalWorld({conflictFor=null,noClaim=[]}={}){
 const index=fixtureEntries();
 const catalogKeys=Object.keys(records.get('epg/generations/'+G1+'/discovered-films.json'));
 for(const key of new Set([...catalogKeys,...Object.keys(index)])){
  const f=filmIdOf(key);
  sql(file,`INSERT OR IGNORE INTO film (id,contract_version,original_title,updated_at) VALUES (${q(f)},1,${q(key)},${q(T)})`);
  if(noClaim.includes(key))continue;
  const tmdb=/^tmdb_(\d+)$/.exec(key);
  if(key==='lid14'){sql(file,`INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(filmIdOf('tmdb_7'))},'letterboxd','lid14',1,0)`);continue;}
  sql(file,`INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(f)},${tmdb?"'tmdb'":"'letterboxd'"},${q(tmdb?tmdb[1]:key)},1,0)`);
 }
 for(const [key,item] of Object.entries(index)){
  if(!item.prediction)continue;
  // lid14 shares Film t7 with tmdb_7: its facts live on the one canonical Film
  const f=key==='lid14'?filmIdOf('tmdb_7'):filmIdOf(key);
  if(key==='lid14')continue;
  const eventId='g:'+key,payload={...item.prediction,filmId:key,runId:null},json=canonicalJson(payload),versionId=sha256Hex(json);
  sql(file,`INSERT OR IGNORE INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q(f)},${q(FPH)},${q(FP.featuresJson)},${q(FP.contentSha256)},${q(T)})`);
  sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q(f)},${q(eventId)},${q(FPH)},1,1,'legacy_import','generated',${q(T)},NULL,${q(T)})`);
  sql(file,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(f)},${q(versionId)},${payload.predictedRating},${payload.probability4Plus},${q(payload.confidence)},${payload.tasteProfileVersion},${q(payload.tasteProfileHash)},${payload.predictionPromptVersion},${q(eventId)},${q(FPH)},1,${q(json)},${q(sha256Hex(json))},${q(T)})`);
  sql(file,`INSERT INTO film_prediction_reconciliation (film_id,historical_key,version_ref,kind,classification,reason,version_id,comparator_version,explanation_json,recorded_at) VALUES (${q(f)},${q(key)},'v',${q('prediction')},'chosen_current','imported',${q(versionId)},1,'{}',${q(T)})`);
  sql(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q(f)},'present',${q(versionId)},${q(eventId)},${q(T)})`);
 }
 if(conflictFor){sql(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:rival',1,'rival','${T}')`);sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','tmdb',${q(conflictFor)},0,0)`);}
}
let asked=[],mode='scoped',routeCalls=0,moveRouteAt=Infinity,afterRead=null,recoveryFor=null,legacyOverlayCalls=0,breakIdentity=false;
const fixtureEntries=()=>records.get(constant('ENRICHMENT_KEY')+'view-index.json');
seed();
relationalWorld({noClaim:['tmdb_19']});
const db=d1Standin(file);
const guarded={prepare:statement=>{if(breakIdentity&&/film_external_id/.test(statement))throw new Error('boom');return db.prepare(statement);},batch:list=>db.batch(list)};
const repo=R.createFilmPredictionRepository(db);
const repoSpy={readViewFacts:async ids=>{asked.push(...ids);const answer=await repo.readViewFacts(ids);if(afterRead){const hook=afterRead;afterRead=null;hook();}return answer;}};
let routeName='film_id';
const readRoute=async()=>({route:routeName,token:++routeCalls>=moveRouteAt?'moved':'t1'});
const facade=createPredictionReadFacade({repository:repoSpy,readRoute});
// The CANONICAL recovery provider (AIR-919 second review P1.1a): explicit coverage, readiness and a pinned revision, facts keyed by the canonical Film and the exact version/generation, the material-input verdict, and an observation for the closing fence.
const recoveryState={revision:'canonical:1',ready:true,coverage:'canonical',denied:[],stale:[],staleVerdict:undefined,calls:[],observed:null};
const noRecovery=async()=>({coverage:recoveryState.coverage,ready:recoveryState.ready,revision:recoveryState.revision,size:0,
 deniesPrediction:f=>{recoveryState.calls.push(f);return recoveryState.denied.some(d=>d.filmId===f.filmId&&(!d.versionId||d.versionId===f.versionId)&&(!d.generationId||d.generationId===f.generationId));},
 deniesFingerprint:()=>false,
 materiallyStale:f=>recoveryState.staleVerdict!==undefined?recoveryState.staleVerdict:recoveryState.stale.includes(f.filmId),
 observe:async()=>({coverage:'canonical',ready:true,revision:recoveryState.observed??recoveryState.revision})});
const real=()=>createPredictionViewRead({facadeFor:()=>facade,recoveryFor});
const dbEnv={DB:guarded};
context.PredictionViewRead={select:async()=>mode==='legacy'?null:real().select(dbEnv)};
const realSeam=context.PredictionViewRead;
// the LEGACY recovery authority: if the scoped route ever read it, this counter moves
context.PredictionRecoveryIntent={readOverlay:async()=>{legacyOverlayCalls++;return {ready:true,revision:'legacy:1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,modeOf:()=>null,activeIds:()=>[],confirmedAtOf:()=>null};}};
recoveryFor=noRecovery;

mode='legacy';
const legacy=await get();
assert.equal(legacy.status,200);assert.ok(legacy.body.films.length>0);
assert.ok(legacyOverlayCalls>0,'the old branch still reads the old recovery authority');
legacyOverlayCalls=0;
mode='scoped';asked=[];routeCalls=0;
const scopedAnswer=await get();
assert.equal(scopedAnswer.status,200,JSON.stringify(scopedAnswer.body));
assert.equal(legacyOverlayCalls,0,'the new branch never reads the legacy recovery overlay');
// the response is identical but for the clock of the request (generatedAt and the window derived from it)
const norm=body=>{const copy=structuredClone(body);delete copy.generatedAt;delete copy.window;return copy;};
assert.deepEqual(norm(scopedAnswer.body),norm(legacy.body),'the scoped route answers exactly what the whole-index route answers (aliases, title suppression, ordering, mood facets, posters)');
// only the Films the response's own gates leave are read: no watchlist identity, no film without shows in the window, no rated film, no unverified identity
const askedSet=new Set(asked);
for(const excluded of ['tmdb_42','tmdb_43','tmdb_9','tmdb_10','tmdb_11','tmdb_13','tmdb_16','tmdb_17'])assert.ok(!askedSet.has(filmIdOf(excluded)),excluded+' must not be read');
for(const offered of scopedAnswer.body.films)assert.ok(askedSet.has(filmIdOf(offered.id==='lid14'?'tmdb_7':offered.id)),offered.id+' is read');
assert.ok(askedSet.size<Object.keys(fixtureEntries()).length,'fewer Films than the catalog index: '+asked.length);
assert.deepEqual(puts,[],'a read writes nothing');assert.deepEqual(fetches,[]);

// P1.1: an ACTIVE old recovery intent changes the old branch only; the new branch uses the canonical recovery facts of its scope and never calls the old authority
context.PredictionRecoveryIntent={readOverlay:async()=>{legacyOverlayCalls++;return {ready:true,revision:'legacy:2',size:1,deniesPrediction:(id)=>id==='tmdb_7',deniesFingerprint:()=>false,modeOf:()=>null,activeIds:()=>['tmdb_7'],confirmedAtOf:()=>null};}};
mode='legacy';const legacyDenied=await get();
assert.ok(!legacyDenied.body.films.some(f=>f.id==='tmdb_7'),'the old branch honours its own recovery intent');
legacyOverlayCalls=0;mode='scoped';
const scopedAgain=await get();
assert.deepEqual(norm(scopedAgain.body),norm(scopedAnswer.body),'the new branch is not steered by the old intent');assert.equal(legacyOverlayCalls,0);
// without canonical recovery facts the currency answer is unavailable, typed, never "no recovery" and never the old overlay
recoveryFor=null;
let refused=await get();
assert.equal(refused.status,503);assert.deepEqual([refused.body.error,refused.body.reason],['storage_unavailable','prediction_view_recovery_unproven']);assert.equal(legacyOverlayCalls,0);
recoveryFor=noRecovery;
// P1.1a: the canonical denial is keyed by the PROVED canonical owner, never by the public id. Both public spellings of Film t7 (tmdb_7 and lid14) reach `film:tmdb_7`.
{
 const ids=body=>body.films.map(f=>f.id);
 const base=await get();assert.equal(base.status,200);
 recoveryState.calls=[];
 await get();
 assert.ok(recoveryState.calls.length>0&&recoveryState.calls.every(c=>/^film:/.test(c.filmId)&&/^[0-9a-f]{64}$/.test(c.versionId)&&typeof c.generationId==='string'),'the provider only ever sees the canonical Film, the exact version and the exact bound generation: '+JSON.stringify(recoveryState.calls[0]));
 recoveryState.denied=[{filmId:'film:tmdb_7'}];
 let denied=await get();assert.equal(denied.status,200);
 assert.ok(ids(base.body).includes('tmdb_7'));
 assert.deepEqual(ids(denied.body),ids(base.body).filter(id=>id!=='tmdb_7'),'the canonical denial hits the Film under every public spelling: its lid14 record is not offered as a substitute (the legacy overlay, keyed by spelling, offered lid14 instead)');assert.ok(!ids(denied.body).includes('lid14'));
 // generation-specific: another generation or version of the same Film is not denied; the exact bound one is
 recoveryState.denied=[{filmId:'film:tmdb_7',generationId:'g:other'}];assert.deepEqual(ids((await get()).body),ids(base.body),'a denial of another generation does not hit');
 recoveryState.denied=[{filmId:'film:tmdb_7',generationId:'g:tmdb_7'}];assert.ok(!ids((await get()).body).includes('tmdb_7'),'the exact bound generation is denied');
 recoveryState.denied=[{filmId:'tmdb_7'}];assert.deepEqual(ids((await get()).body),ids(base.body),'a denial keyed by the legacy spelling proves nothing');
 recoveryState.denied=[];
 // material staleness with IDENTICAL content: the verdict of the input basis, not a version number
 recoveryState.stale=['film:tmdb_7'];
 const stale=await get();assert.equal(stale.status,200);
 assert.notDeepEqual(norm(stale.body),norm(base.body),'a materially stale prediction is not served as fresh even though its content is identical');
 recoveryState.stale=[];
 // an unproved verdict, a provider that is not ready, covers another coverage, or moves its revision refuses
 recoveryState.staleVerdict='maybe';refused=await get();assert.equal(refused.body.reason,'prediction_view_recovery_unproven');recoveryState.staleVerdict=undefined;
 recoveryState.ready=false;refused=await get();assert.equal(refused.body.reason,'prediction_view_recovery_unproven');recoveryState.ready=true;
 recoveryState.coverage='legacy';refused=await get();assert.equal(refused.body.reason,'prediction_view_recovery_unproven');recoveryState.coverage='canonical';
 recoveryState.revision='';refused=await get();assert.equal(refused.body.reason,'prediction_view_recovery_unproven','no revision is not proof');recoveryState.revision='canonical:1';
 recoveryState.observed='canonical:2';refused=await get();recoveryState.observed=null;
 assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_recovery_moved','the closing observation re-reads the pinned revision');
 assert.equal((await get()).status,200);
}

// P1.1a: an explicitly selected LEGACY route (the seam wired, the route `legacy`) keeps its unchanged answer but closes its own route observation: a route that moved during the request refuses.
{
 mode='scoped';routeName='legacy';routeCalls=0;moveRouteAt=Infinity;asked=[];
 const wired=await get();
 assert.equal(wired.status,200);assert.deepEqual(norm(wired.body),norm(legacyDenied.body),'a selected legacy route answers the unchanged whole-index answer');assert.deepEqual(asked,[],'the legacy route reads no relational prediction fact');
 routeCalls=0;moveRouteAt=2;
 const moved=await get();moveRouteAt=Infinity;routeName='film_id';routeCalls=0;
 assert.equal(moved.status,503);assert.equal(moved.body.reason,'prediction_view_route_moved','the original route observation is closed at the end of a legacy answer too');
}

// P1.3: typed refusals through the real reader and endpoint. A contested identity of a candidate (a second owner of tmdb 8) is not absence and not a prediction conflict
sql(file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:rival',1,'rival','"+T+"')");
sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','tmdb','8',0,0)");
refused=await get();
assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_identity_unproved');
sql(file,"DELETE FROM film_external_id WHERE film_id='film:rival'");
// a failing identity read is not absence either
breakIdentity=true;refused=await get();breakIdentity=false;
assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_identity_unproved');
// a candidate whose declared TMDB Film and whose Letterboxd-id record resolve to different Films refuses
sql(file,"UPDATE film_external_id SET film_id='film:tmdb_8' WHERE scheme='letterboxd' AND value='lid14'");
refused=await get();
assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_identity_unproved','lid14 and tmdb_7 must be the one Film');
sql(file,"UPDATE film_external_id SET film_id='film:tmdb_7' WHERE scheme='letterboxd' AND value='lid14'");
assert.equal((await get()).status,200);

// P1.1: movement in the LAST awaited phase refuses the whole answer. The route moves after the scoped facts were read (the closing observation is the last step)...
mode='scoped';routeCalls=0;moveRouteAt=4;
refused=await get();moveRouteAt=Infinity;
assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_route_moved');
// ...and so does an identity claim that moves after the read although the route token did not
afterRead=()=>sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb_18','letterboxd','lateAlias',1,0)");
refused=await get();
assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_identity_moved');
sql(file,"DELETE FROM film_external_id WHERE value='lateAlias'");
assert.equal((await get()).status,200);

// AIR-919 second review P1.3a: negative identity facts are fenced too. A key with NO claim is a proven absence only for the length of the request: a claim that appears after the read refuses.
{
 sql(file,"DELETE FROM film_external_id WHERE scheme='tmdb' AND value='19'");
 const answered=await get();
 assert.equal(answered.status,200,'a proven absence of any claim is a typed negative, not a refusal');
 afterRead=()=>sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb_19','tmdb','19',1,0)");
 refused=await get();
 assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_identity_moved','an absent key that acquires a claim during the request is not served as no prediction');
 assert.equal((await get()).status,200);
}
// a declared pair (a record's tmdb id and its Letterboxd id) with ONE side unresolved is not proof of equivalence: typed unavailable, never "both absent"
{
 sql(file,"DELETE FROM film_external_id WHERE scheme='letterboxd' AND value='lid14'");
 refused=await get();
 assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_identity_unproved','one resolved side and one unresolved side of a declared pair');
 sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb_7','letterboxd','lid14',1,0)");
 assert.equal((await get()).status,200);
}

// a key whose facts cannot be proven refuses the whole answer, never a partial list (a corrupt fingerprint content row of a candidate). The content rows are immutable by trigger: the test lifts the
// trigger on its own scratch database, corrupts the row, and restores both.
{
 const triggers=sql(file,"SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='film_prediction_fingerprint'");
 for(const t of triggers)sql(file,'DROP TRIGGER '+t.name);
 sql(file,"UPDATE film_prediction_fingerprint SET content_sha256='"+'0'.repeat(64)+"' WHERE film_id='film:tmdb_7'");
 refused=await get();
 assert.equal(refused.status,503);assert.equal(refused.body.reason,'prediction_view_unavailable');
 sql(file,"UPDATE film_prediction_fingerprint SET content_sha256='"+FP.contentSha256+"' WHERE film_id='film:tmdb_7'");
 for(const t of triggers)sql(file,t.sql);
 assert.equal((await get()).status,200);
}

// the legacy route (the default) is the unchanged path
mode='legacy';asked=[];
context.PredictionRecoveryIntent={readOverlay:async()=>({ready:true,revision:'legacy:1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,modeOf:()=>null,activeIds:()=>[],confirmedAtOf:()=>null})};
const again=await get();assert.deepEqual(norm(again.body),norm(legacy.body));assert.deepEqual(asked,[],'the legacy route reads nothing through the seam');
// no seam at all (the Worker bundle today) is the same unchanged path
delete context.PredictionViewRead;
const bare=await get();assert.deepEqual(norm(bare.body),norm(legacy.body));

console.log('Catalog available scoped route: the real reader over the relational tables answers exactly what the whole-index route answers, reads only the gate survivors, never reads the old recovery authority, refuses unproven identity, recovery, content and a moved route or identity (also in the last phase) with a typed 503, legacy and absent seam unchanged');
