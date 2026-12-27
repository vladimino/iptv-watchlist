// AIR-921 (ADR 0245 node P17e). The ONE route seam of the Predictions readers in the Worker bundle, and the construction of every P17 reader behind it.
//
// The seam is the only place that answers "which authority serves Predictions now". `DORMANT_SEAM.route` reads nothing and always answers `legacy`: the Worker bundle names `MARKER_SEAM`, the persisted marker of P11a
// (AIR-891), in its place. While the marker is absent or `legacy` every ordinary reader keeps the legacy authority, and the `film_id` branches below are not taken: each consumer pins the route before it reads and takes a `film_id` branch only when the pinned route IS `film_id`; an unreadable, invalid or moved route refuses (never a fallback).
//
// `createPredictionWiring(seam)` builds, per request environment:
//   * `predictionRead(db)`  the P17a facade on the P2 repository (read methods only) for the Film aggregate and the history sources;
//   * `filmStateReader(env)` the P17b addressed per-Film state reader (`PredictionFilmState.readerFor`);
//   * `computedDiagnostics(env)` the P17d computed diagnostics (`PredictionComputedDiagnostics.readerFor`) on the P5 planner;
//   * `viewRead` the P17c view seam (`PredictionViewRead.select`);
//   * `route(env)` the pinned observation every other consumer (the whole-index readers) checks before and after a legacy read.
// The seam also carries what only P11 can supply (the planner providers X1-X4 with the active selection context, and the canonical recovery provider). The dormant seam supplies none of them, so a
// `film_id` branch that needs them answers a typed refusal instead of an invented fact.
//
// The bundle names `MARKER_SEAM` (the persisted marker of P11a) completed with the providers of src/film-prediction-runtime.js; `DORMANT_SEAM` is the offline default.
//
// The repository handed to the facade is a READ-ONLY projection: its writers (commit, settle, import, profile) are not reachable from any reader built here.
import {createFilmPredictionRepository} from './film-prediction-repository.js';
import {createPredictionReadFacade,ROUTES} from './film-prediction-read-facade.js';
import {createFilmStateReader,legacySentinel} from './film-prediction-film-state.js';
import {createComputedDiagnostics,ComputedDiagnosticsError} from './film-prediction-computed-diagnostics.js';
import {createPredictionViewRead,resolveStorageKeys} from './prediction-view-reader.js';
import {readServing} from './film-prediction-serving.js';

export const DORMANT_TOKEN='dormant';
export const DORMANT_SEAM=Object.freeze({route:async()=>({route:ROUTES.legacy,token:DORMANT_TOKEN}),planner:null,context:null,recovery:null});

// The route seam of the persisted serving marker (migration 0109, src/film-prediction-serving.js): one indexed read of the caller's DB. An environment without a D1 binding, or a database without the
// marker table, is the legacy authority; an unreadable or invalid marker throws and `route()` below refuses. It supplies no planner, context or recovery provider: those are the runtime assembly of P11.
const routeFailureClass=error=>{const text=String(error?.message??'')+' '+String(error?.cause?.message??'');return /overloaded/i.test(text)?'d1_overloaded':/D1_|\bD1\b|SQLITE/.test(text)?'d1_error':'other';};
export const MARKER_SEAM=Object.freeze({
 route:async env=>{
  const db=env?.DB;
  if(!db||typeof db.prepare!=='function')return {route:ROUTES.legacy,token:'serving:0'};
  // the lazy binding of `databaseOf` below answers `d1_binding_required` on its first statement: no binding is the legacy authority too
  const serving=await readServing(db).catch(error=>{
   if(error?.code==='d1_binding_required')return {keyScheme:'legacy',generation:0};
   // The callers answer only "route unreadable"; this line keeps the class of the cause. Never the message text.
   console.log(JSON.stringify({event:'prediction_route_read_failed',class:routeFailureClass(error)}));
   throw error;
  });
  return {route:serving.keyScheme==='film_id'?ROUTES.filmId:ROUTES.legacy,token:'serving:'+serving.generation};
 },
 planner:null,context:null,recovery:null,
});

// The read methods of the P2 repository a reader may call. Anything else (every writer, settle, import, profile write) is absent from the projection.
export const REPOSITORY_READ_METHODS=Object.freeze(['readCurrent','readState','readViewFacts','readFooterFacts','readPopulation','readMoodPage','readViewPage','readFilm','readVersion','readGeneration','readGenerationsByContent','readLineage','readLineageFacts','readGenerationFacts','readRetry','readReconciliation','readProfile','readVersionPairs']);
export function readOnlyRepository(db){
 const full=createFilmPredictionRepository(db);
 const view={};
 for(const name of REPOSITORY_READ_METHODS)if(typeof full[name]==='function')view[name]=full[name];
 return Object.freeze(view);
}

export class PredictionWiringError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='PredictionWiringError';this.code=code;}}

// The trusted identity bridge of the per-Film readers: one legacy spelling to its canonical Film through the ONE existing identity contract (`resolveStorageKeys`), typed as the readers expect.
// An unreadable identity throws (the readers type it as unreadable); it is never answered as absent.
// `bridge.many(storageIds)` is the same answer for a set of spellings in ONE identity batch (a Map spelling -> answer, in the single form; a spelling whose identity is unreadable throws, as the
// single bridge does), so a reader that resolves a list of stored ids does not pay one identity request per id.
const bridgeAnswer=answer=>{
 if(answer?.state==='resolved')return {state:'ok',filmId:answer.filmId};
 if(answer?.state==='unresolved')return {state:'absent'};
 if(answer?.state==='identity_conflict')return {state:/retired/.test(String(answer.reason||''))?'retired':'conflict'};
 throw new PredictionWiringError('identity_unreadable',answer?.reason||'no_answer');
};
export function storageIdentityBridge(env){
 const bridge=async storageId=>bridgeAnswer((await resolveStorageKeys(env,[storageId])).byKey[storageId]);
 bridge.many=async storageIds=>{
  const unique=[...new Set(storageIds)];
  if(!unique.length)return new Map();
  const {byKey}=await resolveStorageKeys(env,unique);
  return new Map(unique.map(id=>[id,bridgeAnswer(byKey[id])]));
 };
 return bridge;
}

// The spelling proof of the canonical readers (`proveSpelling(spelling, filmId)`): exactly `true` only when the ONE identity contract resolves that historical spelling to that Film.
// Anything else (unresolved, conflict, retired, another Film, an unreadable identity) is not a proof, so the reader keeps the fact `unknown`.
export function spellingProof(env){
 const bridge=storageIdentityBridge(env);
 return async(spelling,filmId)=>{try{const answer=await bridge(spelling);return answer.state==='ok'&&answer.filmId===filmId;}catch{return false;}};
}

// Resolved on the first statement, not when a reader is built: the dormant route needs no binding, so an environment without D1 keeps its legacy answer and only a relational read refuses.
const databaseOf=env=>{
 const bound=()=>{const db=env?.DB;if(!db||typeof db.prepare!=='function')throw new PredictionWiringError('d1_binding_required');return db;};
 return Object.freeze({get [Symbol.for('iptv.d1.binding')](){return env?.DB?.[Symbol.for('iptv.d1.binding')]??env?.DB;},prepare:sql=>bound().prepare(sql),batch:statements=>bound().batch(statements)});
};

// A planner stand-in for a seam without the P11 providers: every planner read is a typed refusal. Only a `film_id` branch reaches it; the legacy branch never calls the planner.
const unavailablePlanner=Object.freeze(Object.fromEntries(['diagnostics','inspect','page','manifest'].map(name=>[name,async()=>{throw new ComputedDiagnosticsError('planner_providers_unavailable');}])));

export function createPredictionWiring(seam=DORMANT_SEAM){
 if(!seam||typeof seam.route!=='function')throw new PredictionWiringError('route_seam_required');
 // The seam's shared budget contract: every seam provider (route, planner, context, recovery) is called with an env whose DB is the binding of the caller's read, so a provider that reads D1
 // spends the caller's statement budget (the readiness reservation, the aggregate's counted database) and cannot read around it.
 const scoped=(env,db)=>db?Object.freeze({...env,DB:db}):env;
 const facadeOf=(env,db)=>createPredictionReadFacade({repository:readOnlyRepository(db),legacy:legacySentinel,readRoute:()=>seam.route(scoped(env,db))});
 const viewRead=createPredictionViewRead({
  facadeFor:env=>facadeOf(env,databaseOf(env)),
  recoveryFor:typeof seam.recovery==='function'?env=>seam.recovery(env):null,
 });
 return Object.freeze({
  // The aggregate and history readers count their statements: the facade is built on the database they hand over.
  predictionReadFor:env=>db=>facadeOf(env,db),
  filmStateReader:env=>createFilmStateReader({facade:facadeOf(env,databaseOf(env)),resolveFilmId:storageIdentityBridge(env)}),
  computedDiagnostics(env){
   const db=databaseOf(env);
   const planner=typeof seam.planner==='function'?seam.planner(env,db):unavailablePlanner;
   const context=typeof seam.context==='function'?()=>seam.context(env):async()=>{throw new ComputedDiagnosticsError('selection_context_unavailable');};
   return createComputedDiagnostics({db,facade:facadeOf(env,db),planner,context,resolveFilmId:storageIdentityBridge(env)});
  },
  viewRead,
  // ADR 0245 decision 10: the planner's inspection of the named canonical Films for the owner's recovery preview (the same predicates selection uses, recovery denial included).
  recoveryFacts(env){
   if(typeof seam.planner!=='function'||typeof seam.context!=='function')return null;
   return async filmIds=>{const ctx=await seam.context(env);return seam.planner(env,databaseOf(env)).inspect(filmIds,ctx);};
  },
  // The P5 verdict of ONE canonical Film for the readiness composition at the `film_id` route: the planner's own inspection under the seam's active selection context, on the caller's database (the readiness composition passes its budget reservation). `compatible` only when the planner
  // proves no work and the canonical recovery provider denies neither the prediction nor the fingerprint, `incompatible` for a proven refresh; anything else (missing work, an unclassified verdict, no providers, no context) is `unknown`, never a guess. `coverage` is `complete` only for a canonical, ready recovery provider that denies nothing for the Film. Null without the P11 inputs.
  readinessVerdictFor(env){
   if(typeof seam.planner!=='function'||typeof seam.context!=='function')return null;
   return async(filmId,{db=null}={})=>{
    const bound=db??databaseOf(env),inner=scoped(env,bound);
    const ctx=await seam.context(inner);
    const [row]=await seam.planner(inner,bound).inspect([filmId],ctx);
    const recovery=typeof seam.recovery==='function'?await seam.recovery(inner):null;
    const denied=!recovery||recovery.deniesPrediction(filmId)!==false||recovery.deniesFingerprint(filmId)!==false;
    const coverage=recovery?.coverage==='canonical'&&recovery.ready===true&&!denied?'complete':'unknown';
    const verdict=!row||row.filmId!==filmId||row.workUnknown?'unknown':row.work==null?'compatible':row.work==='refresh'?'incompatible':'unknown';
    const compatibility=denied&&verdict==='compatible'?'unknown':verdict;
    return {compatibility,coverage,profile:{version:ctx.profileVersion,hash:ctx.profileHash},registryToken:[ctx.fingerprintSchemaVersion,ctx.fingerprintPromptVersion,ctx.predictionPromptVersion,ctx.programmeRunId].join('|')};
   };
  },
  // The canonical whole-catalog readers (moods, /view, footer facts, population) read the P2 repository directly by canonical `film.id`, read-only, under a route the caller pins.
  repositoryFor:env=>readOnlyRepository(databaseOf(env)),
  proveSpellingFor:env=>spellingProof(env),
  // The pinned route of a whole-index reader: read once before its legacy read and once after; anything but an unchanged `legacy` refuses that reader.
  async route(env){
   let value;
   try{value=await seam.route(env);}catch{return {problem:'route_unreadable'};}
   if(!value||(value.route!==ROUTES.legacy&&value.route!==ROUTES.filmId)||typeof value.token!=='string'||!value.token)return {problem:'route_invalid'};
   return {route:value.route,token:value.token};
  },
 });
}
