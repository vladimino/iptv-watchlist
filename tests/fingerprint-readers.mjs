import fs from 'node:fs';
import vm from 'node:vm';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';

// Every reader of current/stale follows the fingerprint transition rule the queue uses (ADR-0035): the view, the queue
// status, the status route, the queue overview and the per-film diagnostics (the MCP read tools return these bodies). Two
// Worker releases run over one bucket, as in tests/fingerprint-migration-queue.mjs: release 1 is the live code, release 2
// has schema 2 and a declared split of chase_escape. The transition rule always decides (ADR 0047) and explains with reasons;
// a stale PREDICTION_FINGERPRINT_COMPATIBILITY binding of any value is inert.
// Since ADR 0167 the only runner is batch runner v2 (D1 mode only); this R2 bucket is seeded through the shared writers a submit uses (`T.seedFilm`).
const records=new Map(),etags=new Map();let revision=0;
const store={
 async get(key){if(!records.has(key))return null;const text=records.get(key);return {etag:etags.get(key),text:async()=>text,json:async()=>JSON.parse(text)};},
 async put(key,value,options={}){const text=String(value),condition=options.onlyIf;if(condition?.etagDoesNotMatch==='*'&&records.has(key))return null;if(condition?.etagMatches&&condition.etagMatches!==etags.get(key))return null;records.set(key,text);etags.set(key,'etag-'+(++revision));return {key,etag:etags.get(key)};},
 async delete(key){records.delete(key);etags.delete(key);},
 list:async({prefix='',limit=1000,cursor}={})=>{const keys=[...records.keys()].filter(key=>key.startsWith(prefix)).sort(),start=cursor?Number(cursor):0,truncated=start+limit<keys.length;return {objects:keys.slice(start,start+limit).map(key=>({key})),truncated,...(truncated?{cursor:String(start+limit)}:{})};}
};
const baseEnv={TMDB_REQUEST_INTERVAL_MS:0,BUCKET:store};
const sha256=text=>createHash('sha256').update(Buffer.from(text,'utf8')).digest('hex');
const plain=value=>JSON.parse(JSON.stringify(value));
const domain=['src/domain/film-person.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js'].map(file=>fs.readFileSync(file,'utf8')).join('\n');
const currentSource=fs.readFileSync('src/enrichment.js','utf8');
// The releases below are synthetic: they start from schema 1 with an empty registry, so the current source is taken back there.
const registryStart=currentSource.indexOf('const FINGERPRINT_TRANSITIONS=['),registryEnd=currentSource.indexOf('\n];',registryStart)+3;
assert.ok(registryStart>0&&registryEnd>registryStart);
const enrichmentSource=(currentSource.slice(0,registryStart)+'const FINGERPRINT_TRANSITIONS=[];'+currentSource.slice(registryEnd))
 .replace('const FINGERPRINT_SCHEMA_VERSION=2;','const FINGERPRINT_SCHEMA_VERSION=1;').replace("'multi_party_conflict','world_discovery','causal_mosaic','hidden_design'];","'multi_party_conflict'];");
const scratch=vm.createContext({});vm.runInContext(domain,scratch);
const canonical=vm.runInContext('profileImpactCanonical',scratch);
const split={transitionSchemaVersion:1,axis:'fingerprint_schema',from:1,to:2,scope:'selective',changes:[{kind:'value_split',field:'plotMechanics',from:'chase_escape',to:['chase','escape']}],selectors:[{kind:'mechanic',values:['chase_escape'],regenerate:{mode:'partial',fields:['plotMechanics']}}]};
split.approval={approvedBy:'owner',approvedAt:'2026-01-01T00:00:00.000Z',reviewRef:'decision-ref',declarationSha256:sha256(vm.runInContext('fingerprintTransitionDeclarationText',scratch)(split))};
function release(patch){
 const ctx=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Map,Set,JSON,TextEncoder,Uint8Array,encodeURIComponent,decodeURIComponent,crypto:webcrypto,console});
 vm.runInContext(domain,ctx);
 for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js','src/worker.js'])vm.runInContext((file==='src/enrichment.js'?patch(enrichmentSource):fs.readFileSync(file,'utf8')).replace('export default','globalThis.worker='),ctx);
 vm.runInContext(`globalThis.seedFilm=async(env,id,input,prediction)=>{
  const state=await readFilmState(env,id),profile=await loadJSON(env,profileKey);let fingerprint=state.fingerprint;
  if(input)fingerprint=await writeFingerprint(env,id,input,fingerprint,'generated',undefined,FINGERPRINT_PROMPT_VERSION,false);
  const old=state.predictions?.current||null,at=new Date().toISOString();
  const generated={...pickPrediction(prediction),filmId:id,generatedAt:at,tasteProfileVersion:profile.version,tasteProfileHash:profile.profileHash,fingerprintHash:fingerprint.fingerprintHash,fingerprintSchemaVersion:fingerprint.fingerprintSchemaVersion,fingerprintPromptVersion:fingerprint.fingerprintPromptVersion??1,predictionPromptVersion:PREDICTION_PROMPT_VERSION,runId:'seed',trigger:'manual',confidenceAssessment:assessPredictionConfidence({...fingerprint,fingerprintHash:fingerprint.fingerprintHash})};
  const stored={...generated,...(await writePredictionVersion(env,id,generated))},history=[...(state.predictions?.history||[])];if(old)history.push({...old,replacedAt:at});
  await saveJSON(env,filmKey(id)+'predictions.json',{current:stored,history});
  // AIR-558: the raw view-index writer is gone; the fixture view index (read through the test seam) is updated directly.
  {const index=(await loadJSON(env,'enrichment/view-index.json'))||{};index[id]={...(index[id]||{}),prediction:stored,fingerprintHash:fingerprint.fingerprintHash,fingerprint:fingerprintFacet(fingerprint,true),impactFeatures:fingerprintImpactFacet(fingerprint)};await saveJSON(env,'enrichment/view-index.json',index);}
  return old?'recalculated':'created';};`,ctx);
 installViewIndexFixture(ctx);
 vm.runInContext('globalThis.T={seedFilm,loadPredictionDiagnosticSnapshot,predictionFilmDiagnostic,predictionQueueOverview,GENERAL_EXECUTION,EXECUTION};',ctx);
 const api=async(path,method='GET',body,flags={})=>{const response=await ctx.worker.fetch(new Request('https://site.example/api/'+path,{method,headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}),{...baseEnv,...flags});return {status:response.status,data:await response.json()};};
 const diagnostics=async(id,flags={})=>plain(ctx.T.predictionFilmDiagnostic(await ctx.T.loadPredictionDiagnosticSnapshot({...baseEnv,...flags},id),id,Date.now()));
 const overview=async(flags={})=>plain(ctx.T.predictionQueueOverview(await ctx.T.loadPredictionDiagnosticSnapshot({...baseEnv,...flags}),Date.now()));
 return {ctx,T:ctx.T,api,diagnostics,overview};
}
const R1=release(source=>source);
const R2=release(source=>source.replace('const FINGERPRINT_SCHEMA_VERSION=1;','const FINGERPRINT_SCHEMA_VERSION=2;').replace('const FINGERPRINT_TRANSITIONS=[];','const FINGERPRINT_TRANSITIONS='+JSON.stringify([split])+';').replace("'chase_escape',","'chase','escape',"));
const read=key=>records.has(key)?JSON.parse(records.get(key)):null;
const write=(key,value)=>{records.set(key,JSON.stringify(value));etags.set(key,'etag-'+(++revision));};
const SELECTIVE={PREDICTION_FINGERPRINT_COMPATIBILITY:'selective'},STRICT={PREDICTION_FINGERPRINT_COMPATIBILITY:'strict'},PROFILE_SELECTIVE={PREDICTION_PROFILE_COMPATIBILITY:'selective'},OBJECTS={FINGERPRINT_VERSION_OBJECTS:'on'}; // a stale binding of the retired writer switch (ADR 0046): inert

// Five watchlist films airing now; A and C hold heist (unreached by the split), B and E chase_escape (reached), D has nothing.
const now=Date.now(),film=(id,genres)=>({id,tmdbId:String(100+id.charCodeAt(0)),title:id,original:id,url:'https://letterboxd.com/film/'+id+'/',year:2020,genres,synopsis:'A plot',directors:[],actors:[],shows:[{start:now}]});
const films=[film('A',['Драма']),film('B',['Триллер']),film('C',['Комедия']),film('D',['Драма']),film('E',['Ужасы'])];
write('programme.json',{runId:'programme-1',updatedAt:new Date().toISOString(),window:{from:now-72*3600000,to:now+24*3600000},films,watchlistCount:films.length});write('sync.json',{runId:'programme-1',stage:'complete'});
const profile={ratingScale:'Letterboxd half-star steps',positiveSignals:['Good plans'],negativeSignals:['Stupid choices'],characterLogic:'Characters reason clearly',pace:'Prefer momentum',payoffEnding:'Payoff matters',genrePreferences:'Mysteries welcome',comedyPreferences:'Smart humor',horrorPreferences:'Rules matter',scifiAdventurePreferences:'Concept driven',actionPreferences:'Readable action',anchorFilms:[],hardSkips:[],calibration:'Half steps'};
assert.equal((await R1.api('enrichment/profile','PUT',{version:1,schemaVersion:1,profile})).status,200);
const execution=Object.fromEntries(R1.T.GENERAL_EXECUTION.map(key=>[key,R1.T.EXECUTION[key][0]]));
const fingerprintOf=mechanics=>({fingerprintSchemaVersion:1,plotMechanics:mechanics,execution,moodLabels:['напряжённый','мрачный'],strengths:['Good'],risks:[],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:['model_knowledge']});
const prediction={predictedRating:4,probability4Plus:.72,confidence:'medium',matchSignals:['Strong puzzle'],mainRisk:'Pace may lag',moodLabels:['напряжённый','мрачный']};
const mechanicsOf={A:['heist'],B:['chase_escape','rescue'],C:['heist'],E:['chase_escape']};
for(const id of ['A','B','C','E'])assert.equal(await R1.T.seedFilm({...baseEnv,...OBJECTS},id,fingerprintOf(mechanicsOf[id]),prediction),'created',id);
const reconcile=async(R,flags={})=>{assert.equal((await R.api('enrichment/queue/reconcile','POST',{},flags)).status,200);return read('enrichment/prediction-queue.json');};
const view=async(R,flags={})=>(await R.api('enrichment/view','GET',undefined,flags)).data;
const historyOf=id=>JSON.stringify(read('enrichment/films/'+id+'/predictions.json').history);
// This bucket has no catalog and no published EPG generation, which the overview reports as `_not_recorded` sources; the
// disagreements this test is about are the others.
const disagreements=o=>o.snapshot.reasons.filter(reason=>!reason.endsWith('_not_recorded'));
const historyBefore=Object.fromEntries(['A','B','C','E'].map(id=>[id,historyOf(id)]));

// Release 1: every reader reports current, with the fingerprint provenance and the modes in force.
let queue=await reconcile(R1);
{
 const v=await view(R1);
 assert.deepEqual(plain(v.compatibility),{profileMode:'selective',fingerprintMode:'selective',fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1});
 for(const id of ['A','B','C','E']){assert.equal(v.films[id].prediction.stale,false,id);assert.deepEqual(v.films[id].fingerprint.plotMechanics,mechanicsOf[id],id+' display facet');}
 assert.equal(v.films.D?.prediction??null,null,'a film never submitted has no index entry');
 assert.equal((await R1.api('enrichment/queue/status')).data.status,'not_initialized','the stored document is not read by the status route (AIR-892)');
 assert.equal(queue.fingerprintCompatibility.mode,'selective');
 assert.deepEqual(plain(queue.fingerprintCompatibility.classes),{unchanged:4,missing:1,prediction_only:0,fingerprint_and_prediction:0,migration:0,unknown:0});
 const runner=(await R1.api('enrichment/status')).data;
 assert.deepEqual([runner.fingerprintSchemaVersion,runner.fingerprintPromptVersion,runner.predictionPromptVersion,plain(runner.compatibility)],[1,1,1,{profileMode:'selective',fingerprintMode:'selective'}]);
 const a=await R1.diagnostics('A');
 assert.deepEqual(a.fingerprint,{presence:'recorded',schemaVersion:1,promptVersion:1,produced:'generated',previous:null,current:true,usable:true,invalidated:false,reason:'exact',migration:'none',mode:'selective',evidence:{status:'legacy',note:'declared_source_not_verified'}});
 assert.deepEqual(a.prediction,{presence:'recorded',current:true,stale:false,profileMatch:true,cause:'current',reason:'exact',requiredWork:'none',mode:'selective',fingerprintMode:'selective'});
 assert.equal(a.index,'agreed');
 const d=await R1.diagnostics('D');
 assert.deepEqual([d.fingerprint.presence,d.fingerprint.usable,d.fingerprint.reason,d.fingerprint.migration,d.prediction.cause],['not_recorded',false,'fingerprint_missing','full','not_recorded']);
 const o=await R1.overview();
 assert.deepEqual(disagreements(o),[]);
 assert.deepEqual(o.snapshot.fingerprint.mode,'selective');assert.deepEqual(o.snapshot.fingerprint.target,{fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1});
 assert.equal(o.snapshot.fingerprint.queue.classes.unchanged,4);assert.equal(o.snapshot.fingerprint.registryDigest,o.snapshot.fingerprint.queue.registryDigest);
 assert.deepEqual([o.coverage.current,o.coverage.total],[4,5]);
}

// A queue built by release 1 read by release 2 before any refresh: the overview names the changed versions and registry.
{
 const o=await R2.overview();
 assert.deepEqual(disagreements(o),['fingerprint_schema_differs','fingerprint_registry_differs']);assert.equal(o.snapshot.consistent,false);
 assert.equal(o.snapshot.fingerprint.target.fingerprintSchemaVersion,2);assert.notEqual(o.snapshot.fingerprint.registryDigest,o.snapshot.fingerprint.queue.registryDigest);
}

// Release 2 with a stale strict binding: the binding is inert, so every reader answers as without it. Exact equality would
// have made every schema-1 fingerprint stale; the transition rule keeps the unaffected ones (checked film by film below).
queue=await reconcile(R2,STRICT);
{
 assert.deepEqual(plain(queue.pending),plain((await reconcile(R2)).pending));
 assert.deepEqual(plain(await view(R2,STRICT)),plain(await view(R2)));
 const a=await R2.diagnostics('A',STRICT);
 assert.deepEqual([a.fingerprint.mode,a.prediction.fingerprintMode],['selective','selective']);
 assert.deepEqual(plain(a),plain(await R2.diagnostics('A')));
 assert.equal((await R2.overview(STRICT)).snapshot.fingerprint.mode,'selective');
}

// Release 2: the kept films read as current everywhere, the reached ones as stale with the transition reason;
// queue, view, overview and diagnostics agree film by film.
queue=await reconcile(R2,SELECTIVE);
assert.deepEqual(queue.pending,['D','B','E']);
{
 const v=await view(R2,SELECTIVE);
 assert.deepEqual(plain([v.compatibility.fingerprintMode,v.films.A.prediction.stale,v.films.C.prediction.stale,v.films.B.prediction.stale,v.films.E.prediction.stale]),['selective',false,false,true,true]);
 const a=await R2.diagnostics('A',SELECTIVE);
 assert.deepEqual([a.fingerprint.current,a.fingerprint.usable,a.fingerprint.reason,a.fingerprint.migration,a.fingerprint.mode,a.fingerprint.schemaVersion],[false,true,'transition_unaffected','compatible','selective',1]);
 assert.deepEqual([a.prediction.current,a.prediction.cause,a.prediction.reason,a.prediction.requiredWork],[true,'current','exact','none'],'the prediction over a compatible fingerprint is current; the fingerprint block carries the compatibility');
 assert.equal(a.index,'agreed');
 const b=await R2.diagnostics('B',SELECTIVE);
 assert.deepEqual([b.fingerprint.usable,b.fingerprint.reason,b.fingerprint.migration,b.prediction.cause,b.prediction.reason,b.prediction.requiredWork,b.index,b.lane,b.eligibleNow],[false,'transition_impacted','partial','fingerprint_not_current','fingerprint_not_current','fingerprint_and_prediction','agreed','hot',true]);
 assert.equal(b.prediction.reason,queue.work.B.reason,'the diagnostics and the queue give the same reason');
 assert.equal(b.prediction.requiredWork,queue.work.B.requiredWork);
 const o=await R2.overview(SELECTIVE);
 assert.deepEqual(disagreements(o),[]);
 assert.deepEqual(plain(o.snapshot.fingerprint.queue.classes),{unchanged:2,missing:1,prediction_only:0,fingerprint_and_prediction:2,migration:2,unknown:0});
 assert.deepEqual([o.coverage.current,o.coverage.total,o.pending.total],[2,5,3]);
 assert.deepEqual(plain(read('enrichment/prediction-queue.json').fingerprintCompatibility.classes),plain(o.snapshot.fingerprint.queue.classes),'the stored queue and the overview hold the same block');
}

// Mismatch between the prediction and the fingerprint it names: prediction_only, never current.
{
 const bundle=read('enrichment/films/C/predictions.json'),saved=JSON.stringify(bundle);
 bundle.current.fingerprintHash='other';write('enrichment/films/C/predictions.json',bundle);
 const c=await R2.diagnostics('C',SELECTIVE);
 assert.deepEqual([c.fingerprint.usable,c.prediction.current,c.prediction.cause,c.prediction.reason,c.prediction.requiredWork],[true,false,'stale','fingerprint_changed','prediction_only']);
 records.set('enrichment/films/C/predictions.json',saved);
}

// An invalidated fingerprint is stale under every rule: no reader calls it or its prediction current.
{
 const pointer=read('enrichment/films/A/fingerprint.json'),saved=JSON.stringify(pointer),index=read('enrichment/view-index.json'),savedIndex=JSON.stringify(index);
 pointer.invalidatedAt='2026-01-01T00:00:00.000Z';write('enrichment/films/A/fingerprint.json',pointer);index.A.impactFeatures.invalidatedAt=pointer.invalidatedAt;write('enrichment/view-index.json',index);
 const a=await R2.diagnostics('A',SELECTIVE);
 assert.deepEqual([a.fingerprint.usable,a.fingerprint.invalidated,a.fingerprint.reason,a.prediction.current,a.prediction.cause,a.index],[false,true,'fingerprint_invalidated',false,'fingerprint_not_current','agreed']);
 assert.equal((await view(R2,SELECTIVE)).films.A.prediction.stale,true);
 assert.deepEqual((await reconcile(R2,SELECTIVE)).pending,['D','A','B','E']);
 records.set('enrichment/films/A/fingerprint.json',saved);records.set('enrichment/view-index.json',savedIndex);
 queue=await reconcile(R2,SELECTIVE);assert.deepEqual(queue.pending,['D','B','E']);
}

// Profile version 2 (an approved selective edit of horror preferences): the fingerprint rule is judged before the profile
// rule. The profile rule has no switch any more (ADR 0044): a stale PREDICTION_PROFILE_COMPATIBILITY binding is inert.
{
 const h1=read('enrichment/profile/current.json').profileHash,changed={...profile,horrorPreferences:'Rules and causality matter'},h2=sha256(JSON.stringify(canonical(changed)));
 const impact={impactSchemaVersion:1,from:{version:1,profileHash:h1},scope:'selective',changedFields:['horrorPreferences'],selectors:[{kind:'genre',values:['horror']}]};
 impact.approval={approvedBy:'owner',approvedAt:'2026-01-01T00:00:00.000Z',reviewRef:'decision-ref',declarationSha256:sha256(vm.runInContext('profileDeclarationText',scratch)(impact,{version:2,profileHash:h2}))};
 assert.equal((await R2.api('enrichment/profile','PUT',{version:2,schemaVersion:1,profile:changed,changeImpact:impact},SELECTIVE)).status,200);
 const staleBinding=await R2.diagnostics('A',{...SELECTIVE,PREDICTION_PROFILE_COMPATIBILITY:'strict'});
 assert.deepEqual([staleBinding.prediction.current,staleBinding.prediction.cause,staleBinding.prediction.reason,staleBinding.prediction.mode],[true,'compatible','profile_unaffected','selective'],'a stale strict binding is inert');
 const both={...SELECTIVE,...PROFILE_SELECTIVE},a=await R2.diagnostics('A',both);
 assert.deepEqual([a.fingerprint.usable,a.prediction.current,a.prediction.profileMatch,a.prediction.cause,a.prediction.reason,a.prediction.requiredWork,a.prediction.mode],[true,true,false,'compatible','profile_unaffected','none','selective']);
 const e=await R2.diagnostics('E',both);
 assert.deepEqual([e.fingerprint.reason,e.prediction.cause,e.prediction.reason],['transition_impacted','fingerprint_not_current','fingerprint_not_current'],'the fingerprint verdict comes first');
 queue=await reconcile(R2,both);
 assert.deepEqual(queue.pending,['D','B','E'],'A and C are kept under both rules');
 assert.equal((await view(R2,both)).films.A.prediction.stale,false);
 assert.equal((await reconcile(R2,SELECTIVE)).pending.includes('A'),false,'without any profile binding A stays kept');
 const o=await R2.overview(both);assert.deepEqual(disagreements(o),[],'one profile rule: the stored queue and the index agree whatever binding the request carries');
 await reconcile(R2,both);
}

// A prediction-prompt transition (release 3: PREDICTION_PROMPT_VERSION 2, an approved selective declaration reaching
// comedies): the unreached film's prediction is kept as compatible by the queue and every reader, with the profile
// unchanged; the reached one is prediction_only.
{
 const promptTransition={transitionSchemaVersion:1,axis:'prediction_prompt',from:1,to:2,scope:'selective',changes:[{kind:'prompt_revised'}],selectors:[{kind:'genre',values:['comedy'],regenerate:{mode:'prediction'}}]};
 promptTransition.approval={approvedBy:'owner',approvedAt:'2026-01-01T00:00:00.000Z',reviewRef:'decision-ref',declarationSha256:sha256(vm.runInContext('fingerprintTransitionDeclarationText',scratch)(promptTransition))};
 const R3=release(source=>source.replace('const PREDICTION_PROMPT_VERSION=1;','const PREDICTION_PROMPT_VERSION=2;').replace('const FINGERPRINT_TRANSITIONS=[];','const FINGERPRINT_TRANSITIONS='+JSON.stringify([promptTransition])+';'));
 assert.equal((await R3.api('enrichment/profile','PUT',{version:3,schemaVersion:1,profile:{...profile,calibration:profile.calibration+' Release 3.'},changeImpact:{impactSchemaVersion:1,from:{version:2,profileHash:read('enrichment/profile/current.json').profileHash},scope:'global',changedFields:['calibration','horrorPreferences'],selectors:[]}})).status,200,'a global version 3 with new content: under the selective profile rule a prediction made under identical content would stay current, so the content differs');
 // Regenerate every prediction under version 3 at prompt 1 (release 1 code), so only the prompt axis differs afterwards.
 const R1v3=release(source=>source);
 await reconcile(R1v3);
 for(const id of ['A','B','C','E'])assert.equal(await R1v3.T.seedFilm(baseEnv,id,null,prediction),'recalculated',id);
 // The one deliberate write of this test; every read below must leave the history as it is now.
 for(const id of ['A','B','C','E'])historyBefore[id]=historyOf(id);
 queue=await reconcile(R3,SELECTIVE);
 assert.deepEqual(queue.pending,['D','C'],'only the comedy is reached by the prompt revision');
 assert.deepEqual(plain(queue.work.C),{class:'prediction_only',requiredWork:'prediction_only',migration:'prediction',reason:'prompt_impacted'});
 const v=await view(R3,SELECTIVE);
 assert.deepEqual([v.films.A.prediction.stale,v.films.C.prediction.stale,v.compatibility.predictionPromptVersion],[false,true,2]);
 const a=await R3.diagnostics('A',SELECTIVE);
 assert.deepEqual([a.fingerprint.usable,a.prediction.current,a.prediction.profileMatch,a.prediction.cause,a.prediction.reason,a.prediction.requiredWork,a.index],[true,true,true,'compatible','prompt_unaffected','none','agreed'],'kept over an older prompt version with the profile unchanged');
 const c=await R3.diagnostics('C',SELECTIVE);
 assert.deepEqual([c.prediction.current,c.prediction.cause,c.prediction.reason,c.prediction.requiredWork],[false,'stale','prompt_impacted','prediction_only']);
 const stale=await R3.diagnostics('A',STRICT);
 assert.deepEqual([stale.prediction.cause,stale.prediction.reason],['compatible','prompt_unaffected'],'a stale strict binding does not make the older prompt version stale');
 assert.deepEqual((await reconcile(R3,STRICT)).pending,['D','C']);
 queue=await reconcile(R2);
}

// No strict fallback any more: with no binding, or with a stale one of either value, the readers and the queue agree.
{
 queue=await reconcile(R2);
 for(const binding of [SELECTIVE,STRICT]){
  assert.deepEqual(plain((await reconcile(R2,binding)).pending),plain(queue.pending),JSON.stringify(binding));
  assert.deepEqual(plain(await view(R2,binding)),plain(await view(R2)),JSON.stringify(binding));
 }
}
for(const id of ['A','B','C','E'])assert.equal(historyOf(id),historyBefore[id],id+' prediction history untouched by every read');
assert.equal(read('enrichment/films/A/fingerprint.json').fingerprintSchemaVersion,1,'no read rewrote a fingerprint');
console.log('Fingerprint readers: view, queue status, status, overview and film diagnostics follow the fingerprint rule in force, agree with the queue film by film, name reasons, provenance and versions, fail closed on invalidated and mismatched records, judge the fingerprint before the profile, and leave history untouched');
