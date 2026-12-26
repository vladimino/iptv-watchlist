// AIR-921 (ADR 0245 P17e): the facade, the P2 reads and the P17a/b/c/d consumers wired INERT into the REAL built Worker bundle behind ONE route seam.
//  1. Bundle text: the seam line and each reader global exactly once; the production text never names the test seam.
//  2. Dormant = unwired: every consumer answers byte-for-byte what the pre-P17e bundle answers, with the same legacy statements, and never reads a `film_prediction_*` table.
//  3. A simulated `film_id` route (test seam only, through the real repository): the Film history, the aggregate and readFilmState read the 0064 tables and no legacy table; the selected authority
//     answers (relational rating 4, never the legacy 1). The consumers whose `film_id` branch needs P11 providers refuse typed and read neither authority.
//  4. Fail closed: an unknown route, an unreadable route and a token that changes during the operation refuse; nothing falls back to the legacy authority.
//  5. Scenarios under `film_id`: Personal-only (no phantom holder, Personal facts kept), prediction-only without a holder, dual legacy holders, redirect, alias, unresolved, identity conflict,
//     prediction conflict: typed absence / conflict / unknown with current, lineage and token parity.
//  6. With the REAL P5 planner (test providers standing in for the P11 X1-X4 relations) the queue and footer diagnostics under `film_id` are computed from the 0064 tables, no legacy read.
import assert from 'node:assert/strict';
import * as L from './prediction-p17e-bundle-lib.mjs';
import {ratedFactSql,STAGE_A_OPEN_SQL,watchedFactSql} from './stage-a-consumed.mjs';
import {PREDICTION_WIRING_LINE,PREDICTION_READER_GLOBALS} from '../scripts/bundle-scope.mjs';
import * as S from '../src/film-prediction-selection.js';
import crypto from 'node:crypto';

const legacyOf=texts=>texts.filter(t=>L.LEGACY_TABLES.test(t)&&!/sqlite_master/.test(t));
const relationalOf=texts=>texts.filter(t=>L.RELATIONAL_TABLES.test(t));
const LEGACY_R2=/^(head:)?enrichment\/(films\/|prediction-queue\.json|view-index\.json)/;
async function call(bundle,file,fn,options={}){
 const e=L.envOf(file,options);let out,error=null;
 try{out=L.plain(await fn(bundle,e.env));}catch(err){error=err.code||err.message;}
 return {out,error,legacy:legacyOf(e.texts),relational:relationalOf(e.texts),legacyR2:e.gets.filter(key=>LEGACY_R2.test(key)),texts:e.texts};
}
const routeOf=(route,token='t1')=>({route:async()=>({route,token})});
const hist=id=>async(b,env)=>{const r=await b.filmHistoryAggregateRoute(env,new URL('https://x/api/enrichment/history?filmId='+id));return {status:r.status,body:await r.json()};};
const agg=id=>async(b,env)=>{const r=await b.FilmAggregateRoute.handleFilmAggregateRoute(new Request('https://x/api/internal/film-aggregate?id='+id),env,{predictionRead:b.predictionReadOf(env)});return {status:r.status,body:await r.json()};};
const state=id=>(b,env)=>b.readFilmState(env,id);
const CONSUMERS={
 history:hist('tmdb_5'),aggregate:agg('tmdb_5'),readFilmState:state('l5'),
 queueStatus:(b,env)=>b.queueStatus(env),derivedViewIndex:async(b,env)=>b.derivedViewIndex(env),footer:(b,env)=>b.footerStatus(env),
};

const CLOCK=new Set(['generatedAt','evaluatedAt','observedAt','checkedAt','nextScheduledRunAt']);

// ---- 1. bundle text ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const text=L.bundleText(),count=needle=>text.split(needle).length-1;
 assert.equal(count(PREDICTION_WIRING_LINE),1,'one route seam');
 for(const line of PREDICTION_READER_GLOBALS)assert.equal(count(line),1,'one reader global: '+line);
 assert.equal(count('__P17E_SEAM__'),0,'the production bundle never names the test seam');
 assert.equal(count('function createPredictionWiring('),1,'the factory is defined once');
 assert.equal(count('.createPredictionWiring(')+count(' createPredictionWiring(seam')-count('function createPredictionWiring(seam'),1,'and called once, by the seam line');
}

// ---- 2. dormant = unwired ---------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=await L.baseWorld();
 const dormant=L.loadBundle('dormant'),unwired=L.loadBundle('unwired');
 assert.equal(typeof dormant.wiring,'object');assert.equal(unwired.wiring,undefined);assert.equal(unwired.filmState,undefined);
 assert.deepEqual(L.plain(await dormant.wiring.route(L.envOf(file).env)),{route:'legacy',token:'serving:0'});
 for(const [name,fn] of Object.entries(CONSUMERS)){
  const a=await call(dormant,file,fn),b=await call(unwired,file,fn);
  // The one designed difference (P17a): a routed legacy history also fences on the route token (`legacy:serving:0`), so its opaque `sources` digest differs; every fact is the same.
  // The request clock (`generatedAt` and the like) is not a fact of either bundle.
  const opaque=value=>JSON.parse(JSON.stringify(value??null,(key,item)=>name==='history'&&key==='sources'&&typeof item==='string'&&item.startsWith('sha256:')?'<sources digest>':CLOCK.has(key)?'<now>':item));
  assert.deepEqual(opaque(a.out),opaque(b.out),name+': the dormant bundle answers what the unwired bundle answers');
  assert.equal(a.error,b.error,name+': same error');
  assert.equal(a.legacy.length,b.legacy.length,name+': same legacy statements');
  assert.deepEqual(a.relational,[],name+': the dormant bundle reads no film_prediction_* table');
 }
 const a=await call(dormant,file,agg('tmdb_5'));
 assert.equal(a.out.body.predictions.current[0].predictedRating,1,'the legacy route answers the legacy pointer');
}

// ---- 3. simulated film_id ---------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=await L.baseWorld();
 const seam=L.loadBundle('seam',{seam:routeOf('film_id')}),dormant=L.loadBundle('dormant');
 for(const name of ['history','aggregate','readFilmState']){
  const r=await call(seam,file,CONSUMERS[name]);
  assert.equal(r.error,null,name+' answers');
  assert.deepEqual(r.legacy,[],name+': no legacy statement under film_id');assert.deepEqual(r.legacyR2,[],name+': no legacy R2 read');
  assert.ok(r.relational.length>0,name+' reads the 0064 tables');
 }
 const a=await call(seam,file,agg('tmdb_5'));
 assert.equal(a.out.body.predictions.source,'d1:film_id_prediction');assert.equal(a.out.body.predictions.status,'present');
 assert.equal(a.out.body.predictions.current[0].predictedRating,4,'the relational authority answers');
 assert.deepEqual(a.out.body.predictions.token.route,'film_id');
 const s=await call(seam,file,state('l5'));
 assert.equal(s.out.predictions.current.predictedRating,4);assert.equal(s.out.predictions.current.filmId,'film:tmdb:5');
 // The other sections of the aggregate (Personal facts, identity) are the same on both routes.
 const d=await call(dormant,file,agg('tmdb_5'));
 const strip=body=>{const {predictions,...rest}=body;return rest;};
 assert.deepEqual(strip(a.out.body),strip(d.out.body),'the route changes the predictions section only');
 // Consumers whose film_id branch needs the P11 planner, context or recovery providers refuse typed and read neither authority.
 for(const [name,code] of [['queueStatus','selection_context_unavailable'],['derivedViewIndex','prediction_legacy_route_closed']]){
  const r=await call(seam,file,CONSUMERS[name]);
  assert.equal(r.error,code,name+' refuses typed without the P11 providers');
  assert.deepEqual(r.legacy,[],name+': no legacy read');assert.deepEqual(r.legacyR2,[],name+': no legacy R2 read');
 }
 const footer=await call(seam,file,CONSUMERS.footer);
 assert.equal(footer.error,null,'the footer answers');assert.deepEqual(footer.legacy,[],'the footer reads no legacy table under film_id');assert.deepEqual(footer.legacyR2,[]);
}

// ---- 4. fail closed ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=await L.baseWorld();
 let calls=0;
 const seams={
  unknown:routeOf('mystery'),
  unreadable:{route:async()=>{throw new Error('route unreadable');}},
  retokened:{route:async()=>({route:'film_id',token:'t'+(calls++)})},
  moved:{route:async()=>(calls++%2?{route:'film_id',token:'t'}:{route:'legacy',token:'t'})},
 };
 for(const [label,seam] of Object.entries(seams)){
  const bundle=L.loadBundle('seam',{seam});
  for(const [name,fn] of Object.entries(CONSUMERS)){
   calls=0;
   const r=await call(bundle,file,fn);
   // `moved` pins `legacy` on the first route read, so its legacy read is the pinned branch; the move is caught by the re-read and the answer refused (below).
   if(label!=='moved'){
    assert.deepEqual(r.legacy,[],label+' / '+name+': no fallback to the legacy authority');
    assert.deepEqual(r.legacyR2,[],label+' / '+name+': no legacy R2 read');
   }
   const answered=r.out?.body?.predictions??r.out?.predictions;
   if(name==='aggregate'||name==='history')assert.ok(!answered?.current?.length,label+' / '+name+': no prediction claim ('+JSON.stringify(answered)?.slice(0,160)+')');
   if(name==='readFilmState')assert.ok(r.error||!r.out?.predictions,label+' / readFilmState refuses');
  }
 }
}

// ---- 5. scenarios under film_id ---------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const seam=L.loadBundle('seam',{seam:routeOf('film_id')});
 const predictions=r=>r.out.body.predictions;
 // Personal-only: ratings and watched facts, a legacy pointer, no relational pointer. Typed absence, no phantom holder, the Personal facts kept.
 {
  const file=L.blank();
  L.film(file,'film:tmdb:5',[['tmdb','5'],['letterboxd','l5']]);
  L.sqlite(file,STAGE_A_OPEN_SQL+ratedFactSql('film:tmdb:5',4));L.legacyPointer(file,'l5',1);
  const a=await call(seam,file,agg('tmdb_5'));
  assert.equal(predictions(a).status,'absent');assert.deepEqual(predictions(a).current,[]);assert.deepEqual(a.legacy,[]);
  const dormant=await call(L.loadBundle('dormant'),file,agg('tmdb_5'));
  const {predictions:_p,...rest}=a.out.body,{predictions:_d,...restDormant}=dormant.out.body;
  assert.deepEqual(rest,restDormant,'Personal facts and identity are the same on both routes');
  const s=await call(seam,file,state('l5'));
  assert.deepEqual(s.out,{fingerprint:null,predictions:null},'no phantom holder');
 }
 // Prediction-only, no Personal holder.
 {
  const file=L.blank();L.film(file,'film:tmdb:6',[['tmdb','6']]);await L.relational(file,'film:tmdb:6',{rating:3});
  const a=await call(seam,file,agg('tmdb_6'));
  assert.equal(predictions(a).status,'present');assert.equal(predictions(a).current[0].predictedRating,3);assert.equal(predictions(a).filmId,'film:tmdb:6');
  const s=await call(seam,file,state('tmdb_6'));assert.equal(s.out.predictions.current.predictedRating,3);
 }
 // Dual legacy holders (l5 and tmdb_5) and one canonical Film: one relational answer under every public key.
 {
  const file=await L.baseWorld();L.legacyPointer(file,'tmdb_5',2);
  const versions=new Set();
  for(const key of ['l5','tmdb_5']){const s=await call(seam,file,state(key));assert.equal(s.out.predictions.current.predictedRating,4,key);versions.add(s.out.predictions.current.filmId);assert.deepEqual(s.legacy,[]);}
  assert.deepEqual([...versions],['film:tmdb:5']);
  for(const key of ['tmdb_5','l5']){const a=await call(seam,file,agg(key));assert.equal(predictions(a).current[0].predictedRating,4,'alias '+key);assert.equal(predictions(a).filmId,'film:tmdb:5');}
 }
 // Redirect: the retired id answers the target's current prediction.
 {
  const file=await L.baseWorld();L.film(file,'film:old:5');L.sqlite(file,`INSERT INTO film_redirect VALUES ('film:old:5','film:tmdb:5','${L.AT}')`);
  const a=await call(seam,file,agg('film:old:5'));
  assert.equal(predictions(a).filmId,'film:tmdb:5');assert.equal(predictions(a).current[0].predictedRating,4);
 }
 // Unresolved and identity conflict: no Film, no claim, no read of either prediction authority.
 {
  const file=await L.baseWorld();L.film(file,'film:tmdb:7a',[['tmdb','7']]);L.film(file,'film:tmdb:7b',[['tmdb','7',1,1]]);
  for(const [id,status] of [['tmdb_404',404],['tmdb_7',409]]){
   const a=await call(seam,file,agg(id));assert.equal(a.out.status,status,id);assert.deepEqual(a.legacy,[]);assert.deepEqual(a.relational,[]);
   const s=await call(seam,file,state(id));assert.equal(s.error,'film_state_unknown',id);assert.deepEqual(s.legacy,[]);
  }
 }
 // Prediction conflict: typed conflict with its reason, no current, lineage marked as the history route's.
 {
  const file=L.blank();L.film(file,'film:tmdb:6',[['tmdb','6']]);await L.relational(file,'film:tmdb:6',{conflict:true});
  const a=await call(seam,file,agg('tmdb_6'));
  assert.equal(predictions(a).status,'conflict');assert.equal(predictions(a).reason,'material_disagreement');assert.deepEqual(predictions(a).current,[]);
  assert.deepEqual(predictions(a).lineage,{status:'unavailable',reason:'history_route'});
  const s=await call(seam,file,state('tmdb_6'));assert.equal(s.error,'film_state_conflict');
 }
 // The token of an answer names the route token and a pointer digest; the same world answers the same token (generation parity), a new commit a new one.
 {
  const file=await L.baseWorld();
  const first=predictions(await call(seam,file,agg('tmdb_5'))).token,again=predictions(await call(seam,file,agg('tmdb_5'))).token;
  assert.deepEqual(first,again);assert.equal(first.routeToken,'t1');assert.match(first.pointer,/^sha256:[0-9a-f]{64}$/);
 }
}
// ---- 6. the real P5 planner behind the seam ---------------------------------------------------------------------------------------------------------------------------------------------
{
 const HX=label=>crypto.createHash('sha256').update('p17e:'+label).digest('hex');
 const PROVIDERS={admission:{sql:'SELECT id AS film_id,0 AS discovered_ms,1 AS eligible,1 AS model_input_ready,0 AS input_available_ms FROM film'}};
 const seam={
  route:async()=>({route:'film_id',token:'t1'}),
  planner:(env,db)=>S.createSelectionPlanner(db,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(fact=>[fact.filmId,{verdict:'compatible',migration:false}]))}),
  context:async()=>({now:Date.parse(L.AT)+3600000,profileHash:HX('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-1'}),
 };
 const bundle=L.loadBundle('seam',{seam});
 const file=await L.baseWorld();L.film(file,'film:tmdb:6',[['tmdb','6']]);
 const queue=await call(bundle,file,(b,env)=>b.queueStatus(env));
 assert.equal(queue.error,null);assert.equal(queue.out.computed,true);
 assert.equal(queue.out.hotRemaining,0);assert.equal(queue.out.frontier.cold.exact,1,'film:tmdb:6 has no prediction: one exact cold Film');
 assert.equal(queue.out.profileVersion,1);assert.equal(queue.out.programmeRunId,'run-1');
 assert.deepEqual(queue.legacy,[]);assert.deepEqual(queue.legacyR2,[]);assert.ok(queue.relational.length>0);
 const footer=await call(bundle,file,(b,env)=>b.footerStatus(env));
 assert.equal(footer.error,null);assert.equal(footer.out.predictions.pendingHot,0);assert.equal(footer.out.predictions.deferredByRetry,0);
 assert.deepEqual(footer.legacy,[]);assert.deepEqual(footer.legacyR2,[]);assert.ok(footer.relational.length>0);
}
// Public pipeline status under `film_id`: Hot and Cold counts the computed reader cannot prove stay null (never a false zero); the next Hot ids are canonical film.id values of the hot provider.
{
 const HX=label=>crypto.createHash('sha256').update('p17e:'+label).digest('hex');
 const PROVIDERS={
  admission:{sql:'SELECT id AS film_id,0 AS discovered_ms,1 AS eligible,1 AS model_input_ready,0 AS input_available_ms FROM film'},
  hot:{sql:"SELECT id AS film_id,0 AS rank,3600000 AS expires_in_ms,1 AS available,0 AS earliest_start_ms FROM film WHERE id='film:tmdb:6'"},
 };
 const seam={
  route:async()=>({route:'film_id',token:'t1'}),
  planner:(env,db)=>S.createSelectionPlanner(db,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(fact=>[fact.filmId,{verdict:'compatible',migration:false}]))}),
  context:async()=>({now:Date.parse(L.AT)+3600000,profileHash:HX('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-1'}),
 };
 const bundle=L.loadBundle('seam',{seam});
 const file=await L.baseWorld();L.film(file,'film:tmdb:6',[['tmdb','6']]);L.film(file,'film:tmdb:7',[['tmdb','7']]);
 const status=await call(bundle,file,(b,env)=>b.pipelineQueueRead(env,env));
 assert.equal(status.error,null,String(status.error));
 const {queue,nextIds}=status.out;
 const pipeline=Object.fromEntries([['hot','hotCount'],['cold','coldCount'],['predicted','hotPredicted'],['coldWithoutPrediction','coldWithoutPrediction'],['hotQueuedForPrediction','priorityCount'],['queuedForPrediction','pendingCount']].map(([k,f])=>[k,bundle.queueCount(queue,f)]));
 for(const field of ['hot','cold','predicted','coldWithoutPrediction'])assert.equal(pipeline[field],null,field+' is unproven under film_id: null, not 0');
 assert.equal(pipeline.hotQueuedForPrediction,1,'one Hot Film without a prediction');
 assert.equal(queue.frontier.cold.unclassified,1);assert.equal(pipeline.queuedForPrediction,null,'an unclassified Cold Film leaves the eligible count unknown: null, not a guessed total');
 assert.deepEqual(nextIds,['film:tmdb:6'],'the next Hot id is the canonical film.id');
 assert.equal(bundle.queueCount({hotCount:undefined},'hotCount'),0,'the legacy document keeps its absent-counter-is-zero meaning');
 assert.deepEqual(status.legacy,[]);assert.deepEqual(status.legacyR2,[]);
}
// The PUBLIC pipeline projection under `film_id`: the canonical next Hot ids are composed with the legacy-keyed Discovery catalog through the proven identity (one catalog Film per canonical Film),
// never by key equality; an unresolved, conflicting, redirected, absent-from-catalog or doubly-catalogued Film keeps its canonical id with typed-unknown fields.
{
 const HX=label=>crypto.createHash('sha256').update('p17e:'+label).digest('hex');
 const HOT=['film:tmdb:6','film:tmdb:9','film:tmdb:10','film:tmdb:11','film:tmdb:12'];
 const PROVIDERS={
  admission:{sql:'SELECT id AS film_id,0 AS discovered_ms,1 AS eligible,1 AS model_input_ready,0 AS input_available_ms FROM film'},
  hot:{sql:"SELECT id AS film_id,0 AS rank,3600000 AS expires_in_ms,1 AS available,0 AS earliest_start_ms FROM film WHERE id IN ("+HOT.map(id=>"'"+id+"'").join(',')+")"},
 };
 const seam={
  route:async()=>({route:'film_id',token:'t1'}),
  planner:(env,db)=>S.createSelectionPlanner(db,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(fact=>[fact.filmId,{verdict:'compatible',migration:false}]))}),
  context:async()=>({now:Date.parse(L.AT)+3600000,profileHash:HX('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-2'}),
 };
 const base=await L.baseWorld();
 L.film(base,'film:tmdb:6',[['tmdb','6']]);
 L.film(base,'film:tmdb:9',[['tmdb','9'],['letterboxd','l9']]);
 L.film(base,'film:tmdb:10',[['tmdb','10',1,1]]);
 L.film(base,'film:tmdb:11',[['tmdb','11']]);
 L.film(base,'film:tmdb:12',[['tmdb','12'],['letterboxd','l12']]);
 const file=await L.publishWorld(base,{films:[]});
 const admit=(id,tmdb,title)=>`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,programme_run_id,generation,state,payload_json) VALUES (${L.q(id)},${L.q(tmdb)},'movie',${L.q('tmdb:'+tmdb)},'run-2',1,'current',${L.q(JSON.stringify({id,tmdbId:tmdb,canonicalIdentity:'tmdb:'+tmdb,title,discoveredAt:L.AT}))});`;
 L.sqlite(file,admit('tmdb_6','6','Six')+admit('l9','9','Nine by lid')+admit('tmdb_10','10','Ten')+admit('tmdb_12','12','Twelve')+admit('l12','1200','Twelve again'));
 const bundle=L.loadBundle('seam',{seam});

 const status=await call(bundle,file,(b,env)=>b.discoveryPipelineStatus(env));
 assert.equal(status.error,null,String(status.error));
 const rows=Object.fromEntries((status.out.pipeline?.nextHotPredictions??status.out.nextHotPredictions??[]).map(row=>[row.filmId,row]));
 assert.deepEqual(Object.keys(rows).sort(),[...HOT].sort(),'the public projection lists the canonical next Hot ids: '+JSON.stringify(status.out).slice(0,600));
 assert.deepEqual([rows['film:tmdb:6'].title,rows['film:tmdb:6'].tmdbId,rows['film:tmdb:6'].identity],['Six','6','proven'],'a legacy-keyed catalog Film is composed through the proven identity');
 assert.deepEqual([rows['film:tmdb:9'].title,rows['film:tmdb:9'].identity],['Nine by lid','proven'],'an alias spelling (the lid) of the same Film');
 assert.deepEqual([rows['film:tmdb:10'].title,rows['film:tmdb:10'].identity],[null,'identity_unknown'],'a conflicting claim is not composed with the catalog Film of the same number');
 assert.deepEqual([rows['film:tmdb:11'].title,rows['film:tmdb:11'].identity],[null,'not_in_catalog']);
 assert.deepEqual([rows['film:tmdb:12'].title,rows['film:tmdb:12'].identity],[null,'catalog_conflict'],'two catalog Films for one canonical Film: no guess');
 assert.ok(Object.values(rows).every(row=>row.hot===true),'every next Hot row carries the queue lane, also an unknown one');
 assert.equal(rows['film:tmdb:6'].discoveredAt,L.AT);
 assert.deepEqual(status.legacy,[]);assert.deepEqual(status.legacyR2,[]);
 // A redirected id is not composed under the survivor's catalog Film.
 L.sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:old:6',1,'"+L.AT+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old:6','film:tmdb:6','"+L.AT+"');");
 const redirected=await call(bundle,file,(b,env)=>b.nextHotRows(env,{computed:true},['film:old:6'],{tmdb_6:{id:'tmdb_6',title:'Six'}}));
 assert.deepEqual([redirected.out[0].title,redirected.out[0].identity],[null,'redirected']);
 const legacy=await call(bundle,file,(b,env)=>b.nextHotRows(env,{computed:false},['tmdb_6'],{tmdb_6:{id:'tmdb_6',title:'Six',tmdbId:'6'}}));
 assert.deepEqual([legacy.out[0].title,legacy.out[0].identity],['Six',undefined],'the legacy queue keeps its direct catalog lookup and its row shape');
}
// Moods under `film_id`: a successful canonical fold (each Film once, by canonical film.id), the conflicted Film counted unverified, no legacy statement; legacy keeps its whole-index fold.
{
 const bundle=L.loadBundle('seam',{seam:routeOf('film_id')});
 const file=await L.baseWorld();L.film(file,'film:tmdb:8',[['tmdb','8']]);await L.relational(file,'film:tmdb:8',{content:'c8',conflict:true});
 const moods=await call(bundle,file,(b,env)=>b.moodDiagnosticsRead(env));
 assert.equal(moods.error,null,String(moods.error));
 assert.equal(moods.out.unverifiedFilms,1,'the conflicted Film contributes no labels and is counted unverified');
 assert.equal(typeof moods.out,'object');
 assert.deepEqual(moods.legacy,[]);assert.deepEqual(moods.legacyR2,[]);assert.ok(moods.relational.length>0);
 const moved=L.loadBundle('seam',{seam:{route:(()=>{let n=0;return async()=>({route:'film_id',token:n++?'t2':'t1'});})()}});
 assert.equal((await call(moved,file,(b,env)=>b.moodDiagnosticsRead(env))).error,'prediction_view_route_moved');
 const legacy=L.loadBundle('dormant');
 const old=await call(legacy,file,(b,env)=>b.moodDiagnosticsRead(env));
 assert.equal(old.error,null);assert.deepEqual(old.relational,[]);
}
// `/api/enrichment/view` under `film_id`, successful: canonical prediction facts by film.id projected under proven public keys, Personal facts from the Ratings domain, no phantom holder, and only
// for the screen of the request (the Finds page UNION the current Watchlist, AIR-891).
{
 const RECOVERY={coverage:'canonical',ready:true,revision:'r1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'})};
 const seamOf=(extra={})=>L.loadBundle('seam',{seam:{route:async()=>({route:'film_id',token:'t1'}),recovery:async()=>RECOVERY,...extra}});
 const file=await L.publishWorld(await L.baseWorld());
 // Personal-only: ratings facts under l9, a Film without any prediction row.
 L.film(file,'film:tmdb:9',[['tmdb','9'],['letterboxd','l9']]);
 // AIR-1039: the Finds page reads consumed facts from the Stage A rows only, so Personal facts come from `personal_fact` after the flip.
 L.sqlite(file,STAGE_A_OPEN_SQL+ratedFactSql('film:tmdb:5',4)+ratedFactSql('film:tmdb:9',5));
 // Prediction-only: a relational Film with a TMDB id and no Personal row. No-holder: a relational Film without any external id. Conflict: a conflicted relational Film.
 L.film(file,'film:tmdb:6',[['tmdb','6']]);await L.relational(file,'film:tmdb:6',{rating:3,content:'c6'});
 L.film(file,'film:orphan:1');await L.relational(file,'film:orphan:1',{rating:2,content:'co'});
 L.film(file,'film:tmdb:8',[['tmdb','8']]);await L.relational(file,'film:tmdb:8',{content:'c8',conflict:true});
 // Off screen: a predicted and rated Film outside the Watchlist and the Finds page.
 L.film(file,'film:tmdb:4',[['tmdb','4']]);await L.relational(file,'film:tmdb:4',{rating:3,content:'c4'});L.sqlite(file,ratedFactSql('film:tmdb:4',3));
 // The current Watchlist (one snapshot) is the screen: l5 and l9 by their Letterboxd ids, tmdb_6 and tmdb_8 by their TMDB spelling.
 const listed=['l5','l9','tmdb_6','tmdb_8'],H='a'.repeat(64);
 L.sqlite(file,`INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('snap-1','a-1',${listed.length},'${H}','${L.AT}');`
  +`INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('snap-1',1,'scan','${L.AT}','${L.AT}',${listed.length},'${H}',0);`
  +listed.map((lid,i)=>`INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,url) VALUES ('snap-1',${i},'${lid}','T','https://letterboxd.com/film/x/');`).join('')
  +`UPDATE watchlist_current SET version=1,snapshot_id='snap-1',list_sha256='${H}',film_count=${listed.length},revision=revision+1 WHERE id=1;`);
 const view=(bundle,world=file)=>call(bundle,world,(b,env)=>b.enrichmentView(env));
 const v=await view(seamOf());
 assert.equal(v.error,null,String(v.error));
 const films=v.out.films;
 assert.equal(films.tmdb_5.prediction.predictedRating,4,'dual holder: the relational answer, never the legacy 1');assert.equal(films.l5.prediction.predictedRating,4,'the Letterboxd alias of the same Film');
 assert.equal(films.tmdb_5.actualRating,4);assert.equal(films.tmdb_5.watched,true);
 for(const key of ['l9','tmdb_9'])assert.deepEqual([films[key]?.prediction,films[key]?.actualRating,films[key]?.watched,films[key]?.personal?.coverage?.state],[null,5,true,'complete'],key+': a Personal-only Film is listed from its `personal_fact` rows, without a prediction');
 assert.equal(films.tmdb_6.prediction.predictedRating,3,'prediction-only Film under its proven TMDB key');assert.equal(films.tmdb_6.actualRating,null);
 assert.equal(Object.keys(films).some(key=>/orphan/.test(key)),false,'no phantom key for a Film with no public id');
 assert.equal(films.tmdb_4,undefined,'a Film off the screen is not listed, whatever facts it has');
 assert.equal(films.tmdb_8,undefined,'a conflicted prediction with no Personal facts lists nothing');
 assert.deepEqual(v.legacy,[]);assert.deepEqual(v.legacyR2,[]);assert.ok(v.relational.length>0);
 // The same screen on the legacy route: its own authority for the predictions.
 const old=await view(L.loadBundle('dormant'));
 assert.equal(old.error,null,String(old.error));
 assert.equal(old.out.films.tmdb_4,undefined,'the legacy view is bounded by the same screen');
 assert.equal(old.out.films.tmdb_6?.prediction??null,null,'legacy cannot see the relational-only prediction');
 assert.deepEqual(old.relational,[]);
 // Fences: a re-token during the response, a missing recovery provider and an unreadable route refuse; nothing falls back.
 const retoken=seamOf({route:(()=>{let n=0;return async()=>({route:'film_id',token:n++?'t2':'t1'});})()});
 assert.equal((await view(retoken)).error,'prediction_view_route_moved');
 assert.equal((await view(L.loadBundle('seam',{seam:routeOf('film_id')}))).error,'prediction_view_recovery_unproven');
 // A recorded Stage A flip that is not open refuses the view; it is never answered without the Personal keys (the Finds page refuses first, as on the legacy route).
 const held=L.copyWorld(file);L.sqlite(held,"UPDATE personal_stage SET state='held' WHERE stage='A';");
 assert.equal((await view(seamOf(),held)).error,'published_epg_unavailable');
}
// The footer under `film_id`, successful and complete: the view blocks from the canonical index (proven public keys, Personal from Ratings), the queue blocks from the real P5 planner, currency from the canonical recovery provider.
{
 const HX=label=>crypto.createHash('sha256').update('p17e:'+label).digest('hex');
 const RECOVERY={coverage:'canonical',ready:true,revision:'r1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'})};
 const PROVIDERS={admission:{sql:'SELECT id AS film_id,0 AS discovered_ms,1 AS eligible,1 AS model_input_ready,0 AS input_available_ms FROM film'}};
 const seam={route:async()=>({route:'film_id',token:'t1'}),recovery:async()=>RECOVERY,
  planner:(env,db)=>S.createSelectionPlanner(db,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(fact=>[fact.filmId,{verdict:'compatible',migration:false}]))}),
  context:async()=>({now:Date.parse(L.AT)+3600000,profileHash:HX('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-2'})};
 const soon=Date.now()+3600e3,pf=(id,tmdb)=>({id,tmdbId:tmdb,title:'F'+tmdb,original:'F',year:2020,runtime:100,genres:[],directors:[],actors:[],shows:[{startMs:soon,endMs:soon+3600e3,channelId:'c1',channel:'C'}]});
 const base=await L.baseWorld();L.film(base,'film:tmdb:6',[['tmdb','6']]);await L.relational(base,'film:tmdb:6',{rating:5,content:'c6'});L.film(base,'film:tmdb:7',[['tmdb','7']]);L.film(base,'film:tmdb:9',[['tmdb','9']]);L.sqlite(base,STAGE_A_OPEN_SQL+ratedFactSql('film:tmdb:5',4)+watchedFactSql('film:tmdb:9'));
 const file=await L.publishWorld(base,{films:[pf('l5','5'),pf('tmdb_6','6'),pf('tmdb_7','7')]}),objects=L.activeProfile(file);
 const run=async(bundle)=>{const e=L.envOf(file,{objects});const out=L.plain(await bundle.footerStatus(e.env));return {out,legacy:legacyOf(e.texts),relational:relationalOf(e.texts),legacyR2:e.gets.filter(key=>LEGACY_R2.test(key))};};
 const now=await run(L.loadBundle('seam',{seam})),old=await run(L.loadBundle('dormant'));
 for(const name of ['index','queue','freshness','index_still','index_route'])assert.ok(!(now.out.degraded||[]).includes(name),name+' is read, not degraded: '+JSON.stringify(now.out.degraded));
 assert.equal(now.out.coverage.confirmedFilmsTotal,3);assert.equal(now.out.coverage.currentPredictionsTotal,2,'l5 (alias of film:tmdb:5) and tmdb_6 are current relational predictions; tmdb_7 has none');
 assert.equal(now.out.coverage.pendingOffWindowTotal,1);assert.equal(now.out.coverage.localPercent,66.7);
 assert.equal(old.out.coverage.currentPredictionsTotal,0,'the legacy route: the l5 legacy row is stale under the active profile');
 // Both routes take the watched and rated Films from `personal_fact` (Stage A open): film 5 is published, the watched film 9 is in no published document.
 assert.deepEqual(old.out.collection,{state:'ok',total:4,watched:2,rated:1,watchlist:0});
 assert.deepEqual(now.out.collection,old.out.collection,'the collection is Personal and catalog only: the same on both routes');
 assert.equal(now.out.predictions.pendingHot,0);assert.equal(now.out.predictions.pendingCold,null,'unclassified Cold Films: unknown, not zero');
 assert.deepEqual(now.legacy,[]);assert.deepEqual(now.legacyR2,[]);assert.ok(now.relational.length>0);assert.deepEqual(old.relational,[]);
 // A recorded flip that is not open, a facts table that cannot be read and a hold that lands while the facts are paged leave the collection unknown (null), never zero.
 const unknownCollection=async(label,change,during=null)=>{
  const copy=L.copyWorld(file);if(change)L.sqlite(copy,change);
  const e=L.envOf(copy,{objects,...(during?{onRead:text=>during(text,copy)}:{})}),out=L.plain(await L.loadBundle('seam',{seam}).footerStatus(e.env));
  assert.ok((out.degraded||[]).includes('index'),label+': '+JSON.stringify(out.degraded));
  assert.deepEqual([out.collection.watched,out.collection.rated],[null,null],label);
 };
 await unknownCollection('Stage A held',"UPDATE personal_stage SET state='held' WHERE stage='A';");
 await unknownCollection('Stage A past its flip',"UPDATE personal_stage SET generation=2 WHERE stage='A';");
 await unknownCollection('unreadable facts',null,text=>{if(/SELECT DISTINCT film_id FROM personal_fact/.test(text))throw new Error('D1_ERROR: storage');});
 let heldDuring=0;
 await unknownCollection('a hold between the pages',null,(text,copy)=>{if(/FROM personal_fact WHERE film_id IN/.test(text)&&!heldDuring++)L.sqlite(copy,"UPDATE personal_stage SET state='held' WHERE stage='A';");});
 assert.ok(heldDuring>0,'the hold was injected');
 // A re-token while the footer is composed leaves the index unknown (degraded), never counted.
 let reads=0;await run(L.loadBundle('seam',{seam:{...seam,route:async()=>{reads++;return {route:'film_id',token:'t1'};}}}));
 const moved=await run(L.loadBundle('seam',{seam:{...seam,route:(()=>{let n=0;return async()=>({route:'film_id',token:++n>=reads?'t2':'t1'});})()}}));
 assert.ok((moved.out.degraded||[]).includes('index'),JSON.stringify(moved.out.degraded)+JSON.stringify(moved.out.coverage));assert.equal(moved.out.coverage.currentPredictionsTotal,null);
}
// Admin health under `film_id`, successful: per-Film dimensions keyed by the proven public key, population as the named canonical sets, the route token as the version; no legacy read.
{
 const HX=label=>crypto.createHash('sha256').update('p17e:'+label).digest('hex');
 const RECOVERY={coverage:'canonical',ready:true,revision:'r1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'})};
 const PROVIDERS={admission:{sql:'SELECT id AS film_id,0 AS discovered_ms,1 AS eligible,1 AS model_input_ready,0 AS input_available_ms FROM film'}};
 const seam={route:async()=>({route:'film_id',token:'t1'}),recovery:async()=>RECOVERY,
  planner:(env,db)=>S.createSelectionPlanner(db,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(fact=>[fact.filmId,{verdict:'compatible',migration:false}]))}),
  context:async()=>({now:Date.now(),profileHash:HX('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-2'})};
 const soon=Date.now()+3600e3,pf=(id,tmdb)=>({id,tmdbId:tmdb,title:'F'+tmdb,original:'F',year:2020,runtime:100,genres:[],directors:[],actors:[],shows:[{startMs:soon,endMs:soon+3600e3,channelId:'c1',channel:'C'}]});
 const base=await L.baseWorld();L.film(base,'film:tmdb:6',[['tmdb','6']]);await L.relational(base,'film:tmdb:6',{rating:5,content:'c6'});L.film(base,'film:tmdb:7',[['tmdb','7']]);
 const file=await L.publishWorld(base,{films:[pf('l5','5'),pf('tmdb_6','6'),pf('tmdb_7','7')]}),objects=L.activeProfile(file);
 const run=async bundle=>{const e=L.envOf(file,{objects});const r=await bundle.adminHealthRoute(new Request('https://x/api/admin/health'),e.env,new URL('https://x/api/admin/health'));return {status:r.status,body:await r.json(),legacy:legacyOf(e.texts),legacyR2:e.gets.filter(key=>LEGACY_R2.test(key)),relational:relationalOf(e.texts)};};
 const now=await run(L.loadBundle('seam',{seam})),old=await run(L.loadBundle('dormant'));
 assert.equal(now.status,200);assert.equal(old.status,200);
 assert.deepEqual(now.body.sources.viewIndex.population,{pointers:2,conflicts:0,designated:2,generationFilms:2});assert.equal(now.body.sources.viewIndex.version,'film_id:t1');
 assert.equal(now.body.health.subsystems.prediction.evidence,'observed');
 assert.equal(now.body.health.subsystems.prediction.issues,1,'only tmdb_7 lacks a prediction');assert.equal(old.body.health.subsystems.prediction.issues,3,'legacy: the stale l5 row and two missing');
 assert.deepEqual(now.legacy,[]);assert.deepEqual(now.legacyR2,[]);assert.ok(now.relational.length>0);
 let reads=0;await run(L.loadBundle('seam',{seam:{...seam,route:async()=>{reads++;return {route:'film_id',token:'t1'};}}}));
 const moved=await run(L.loadBundle('seam',{seam:{...seam,route:(()=>{let n=0;return async()=>({route:'film_id',token:++n>=reads?'t2':'t1'});})()}}));
 assert.equal(moved.status,503,'a re-token before the dimensions are derived refuses the health answer');
}
// Readiness under `film_id`, successful: the evidence is the canonical Film's relational fingerprint and the REAL P5 planner's verdict under the seam context, fenced by the route pins. A healthy
// relational Film reaches a known prediction readiness; the planner's refresh verdict, a missing context or a re-token leave it unknown, never guessed.
{
 const HX=label=>crypto.createHash('sha256').update('p17e:'+label).digest('hex');
 const PROVIDERS={admission:{sql:'SELECT id AS film_id,0 AS discovered_ms,1 AS eligible,1 AS model_input_ready,0 AS input_available_ms FROM film'}};
 const plannerOf=verdict=>(env,db)=>S.createSelectionPlanner(db,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(fact=>[fact.filmId,{verdict,migration:false}]))});
 const context=async()=>({now:Date.parse(L.AT)+3600000,profileHash:HX('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-1'});
 const RECOVERY={coverage:'canonical',ready:true,revision:'r1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'})};
 const seam={route:async()=>({route:'film_id',token:'t1'}),planner:plannerOf('compatible'),context,recovery:async()=>RECOVERY};
 const file=await L.baseWorld(),objects=L.activeProfile(file);
 const ready=async(s,{verdictless=false}={})=>{const b=L.loadBundle('seam',{seam:s});const e=L.envOf(file,{objects});
  const r=await b.FilmAggregateRoute.handleFilmAggregateRoute(new Request('https://x/api/internal/film-aggregate?id=tmdb_5'),e.env,{predictionRead:b.predictionReadOf(e.env),filmIdVerdict:verdictless?null:b.PredictionWiring.readinessVerdictFor(e.env)});
  const body=await r.json();return {status:r.status,value:body.readiness?.predictionReady?.value,legacy:legacyOf(e.texts)};};
 const healthy=await ready(seam);
 assert.equal(healthy.status,200);assert.notEqual(healthy.value,'unknown','a healthy relational Film has a known P6 prediction readiness under film_id');
 assert.deepEqual(healthy.legacy,[],'no legacy prediction read');
 assert.equal(healthy.value,true,'P6: present fingerprint and prediction, compatible verdict, complete canonical coverage');
 assert.equal((await ready({...seam,planner:plannerOf('stale'),context:async()=>({...(await context()),profileHash:HX('profile-2'),profileVersion:2})})).value,false,'a newer profile with a stale verdict is the planner\'s refresh: P5 incompatible');
 assert.equal((await ready({...seam,recovery:async()=>({...RECOVERY,deniesPrediction:()=>true})})).value,'unknown','a recovery denial is not a verdict');
 assert.equal((await ready({...seam,recovery:async()=>({...RECOVERY,ready:false})})).value,'unknown','a recovery provider that is not ready leaves coverage incomplete');
 assert.equal((await ready({...seam,planner:plannerOf('unknown'),context:async()=>({...(await context()),profileHash:HX('profile-2'),profileVersion:2})})).value,'unknown','an unclassified planner verdict stays unknown');
 assert.equal((await ready(seam,{verdictless:true})).value,'unknown','without the P5 verdict the evidence stays unknown');
 assert.equal((await ready({route:seam.route})).value,'unknown','without planner and context (P11 inputs) the evidence stays unknown');
 let reads=0;await ready({...seam,route:async()=>{reads++;return {route:'film_id',token:'t1'};}});
 assert.equal((await ready({...seam,route:(()=>{let n=0;return async()=>({route:'film_id',token:++n>=reads?'t2':'t1'});})()})).value,'unknown','a re-token at the closing pin refuses the evidence');
 assert.equal((await ready({...seam,context:async()=>{throw new Error('context_unreadable');}})).value,'unknown');
}
console.log('prediction P17e bundle: dormant = unwired, film_id reaches the 0064 tables only, unknown / unreadable / moved / re-tokened routes fail closed, identity scenarios typed');

// ---- P11a W5: a bulk reader pins the serving marker ONCE for the whole operation (one read before, one closing re-check), however many Films it reads. ----------------------------------------------------------
{
 const file=await L.baseWorld(),bundle=L.loadBundle('dormant');
 const ids=Array.from({length:60},(_,n)=>'x'+(n+1));
 const markerReads=async run=>{const world=L.envOf(file);await run(world.env);return world.texts.filter(text=>/FROM prediction_serving\b/.test(text)).length;};
 assert.equal(await markerReads(env=>bundle.world.withFilmStates(env,read=>Promise.all(ids.flatMap(id=>[read.state(id),read.current(id)])))),2,'120 reads, one pin');
 assert.equal(await markerReads(env=>Promise.all(ids.slice(0,3).map(id=>bundle.readFilmState(env,id)))),6,'the single-Film readers pin each call');
 // batchSelection over a queue of 60 Films: the same two marker reads as over one
 const selection=count=>env=>bundle.world.batchSelection(env,{profile:{version:1,profileHash:'p',profile:{}},report:{films:ids.slice(0,count).map(id=>({id,title:id,shows:[{start:Date.now()}]}))},queue:{pending:ids.slice(0,count),hotPending:ids.slice(0,count),coldPending:[],priority:{},retries:{}},limit:100});
 const one=await markerReads(selection(1)),many=await markerReads(selection(60));
 assert.equal(many,one,'the marker reads of a selection do not grow with its Films');
 assert.ok(many<=6,'selection marker reads: '+many);
}
console.log('prediction p17e bundle: one route pin per bulk operation');
