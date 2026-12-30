// AIR-887 (ADR 0245 node P17, Accepted). The DORMANT read facade of Predictions by canonical `film.id`, with authority routing.
// It is the single place where an ordinary reader asks "what is the current prediction of these Films" without knowing which authority answers:
//   * route `legacy`  : the old authority (prediction_pointer / prediction_fingerprint / R2 mirrors) answers, through an adapter the caller owns. This is what serves until the P11 marker flips.
//   * route `film_id` : the relational tables of migration 0064 answer, through the P2 relational repository, injected by the caller (this module imports none), by indexed `film.id` reads only.
// The route is NOT decided here. `readRoute` is injected; the default `DORMANT_ROUTE` always answers `legacy`, so wiring this facade into a reader changes no behaviour. The marker that P11 will
// flip does not exist in the schema yet, and this card neither defines it nor reserves a migration number. A route that cannot be read is typed `unknown`; it never falls back to the other branch.
//
// Contract (ADR 0245 decisions 1, 3, 12, 14):
//  * Typed per-Film states: `present`, `conflict`, `absent`, `redirected`, `unknown_film`, `unknown`. A failed read is never `absent` (decision 1.2).
//  * No bypass and no dual authority: one route per call; the branch not selected is not read, so a legacy answer and a relational answer are never merged or compared inside a reader.
//  * The route is read before and after the branch read; if it moved (or its token changed) every Film answers `unknown` with `route_moved` instead of a mixed answer (the `catalogReaderStill` rule).
//  * No historical-holder inference: the `film_id` branch takes canonical ids only (the repository refuses anything else as `unknown_film`) and never consults an alias, a storage key or a queue document.
//  * No whole-document access in the `film_id` branch: a list of N Films is a keyed read of N pointers in chunks of the repository; there is no collection read and no row ceiling here.
//  * A reader on the facade never writes (ADR 0107): the facade only calls read methods.
export const ROUTES=Object.freeze({legacy:'legacy',filmId:'film_id'});
export const DORMANT_ROUTE=async()=>({route:ROUTES.legacy,token:'dormant'});
export const MAX_FILMS_PER_CALL=2000;     // an engineering guard against an unbounded argument list, not a product limit: the caller pages above it

export class PredictionReadError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='PredictionReadError';this.code=code;}}

const text=value=>typeof value==='string'&&value.length>0;
const unknown=(reason,detail)=>({state:'unknown',reason,...(detail?{detail:String(detail).slice(0,160)}:{})});
const allUnknown=(ids,reason,detail)=>Object.fromEntries(ids.map(id=>[id,unknown(reason,detail)]));

// A budget refusal of a counted route or branch read is a request-level fact: it propagates (typed by the caller), never a per-Film unknown or a route problem.
const budgetRefusal=error=>error?.code==='budget_exceeded'||error?.cause?.code==='budget_exceeded';
async function readRouteSafely(readRoute){
 try{
  const value=await readRoute();
  if(!value||(value.route!==ROUTES.legacy&&value.route!==ROUTES.filmId)||!text(String(value.token??'')))return {problem:'route_invalid'};
  return {route:value.route,token:String(value.token)};
 }catch(error){if(budgetRefusal(error))throw error;return {problem:'route_unreadable',detail:error?.message||error};}
}

export function createPredictionReadFacade({repository=null,legacy=null,readRoute=DORMANT_ROUTE}={}){
 if(typeof readRoute!=='function')throw new PredictionReadError('route_reader_required');

 // Every call: route, branch read, route again. `branch(route)` returns the typed answer of the selected authority only.
 async function routed(ids,branches,shape){
  const first=await readRouteSafely(readRoute);
  if(first.problem)return {route:null,token:null,films:allUnknown(ids,first.problem,first.detail)};
  const branch=branches[first.route];
  if(typeof branch!=='function')return {route:first.route,token:first.token,films:allUnknown(ids,first.route+'_branch_unavailable')};
  let films;
  try{films=await branch();}
  catch(error){if(budgetRefusal(error))throw error;return {route:first.route,token:first.token,films:allUnknown(ids,'read_failed',error?.message||error)};}
  const second=await readRouteSafely(readRoute);
  if(second.problem||second.route!==first.route||second.token!==first.token)return {route:first.route,token:first.token,films:allUnknown(ids,'route_moved')};
  return {route:first.route,token:first.token,films:shape?shape(films):films};
 }

 function idsOf(filmIds){
  if(!Array.isArray(filmIds))throw new PredictionReadError('film_ids_required');
  const ids=[...new Set(filmIds)];
  if(ids.some(id=>!text(id)))throw new PredictionReadError('film_id_invalid');
  if(ids.length>MAX_FILMS_PER_CALL)throw new PredictionReadError('too_many_films',String(ids.length));
  return ids;
 }

 // The typed current state of N Films. The answer of the legacy adapter must already be typed per Film (`present|conflict|absent|unknown`), never a collection.
 async function current(filmIds){
  const ids=idsOf(filmIds);
  if(!ids.length)return {route:null,token:null,films:{}};
  return routed(ids,{
   [ROUTES.legacy]:legacy&&typeof legacy.current==='function'?()=>legacy.current(ids):null,
   [ROUTES.filmId]:repository&&typeof repository.readCurrent==='function'?()=>repository.readCurrent(ids):null,
  });
 }

 // AIR-919 (P17c): the field-narrow view facts (prediction payload and current fingerprint) of N Films under the same route discipline. Only the `film_id` route has such a read: the legacy branch
 // is deliberately absent (`legacy_branch_unavailable`), so a view reader never falls back to the old authority or mixes the two inside one answer.
 async function viewFacts(filmIds){
  const ids=idsOf(filmIds);
  if(!ids.length)return {route:null,token:null,films:{}};
  return routed(ids,{
   [ROUTES.legacy]:null,
   [ROUTES.filmId]:repository&&typeof repository.readViewFacts==='function'?()=>repository.readViewFacts(ids):null,
  });
 }

 // The whole current picture of one Film (version, generations, bases, lineage window, retry, reconciliation page) from the selected authority.
 // The legacy adapter keeps serving its own contract through `legacy.film`; a legacy adapter without it answers `legacy_branch_unavailable`, never an inferred picture.
 async function film(filmId){
  const [id]=idsOf([filmId]);
  const result=await routed([id],{
   [ROUTES.legacy]:legacy&&typeof legacy.film==='function'?async()=>({[id]:await legacy.film(id)}):null,
   [ROUTES.filmId]:repository&&typeof repository.readFilm==='function'?async()=>({[id]:await repository.readFilm(id)}):null,
  });
  return {route:result.route,token:result.token,film:result.films[id]};
 }

 // P17b (AIR-918): the bounded addressed state of ONE Film (pointer, exact version, bound and current generation, no lineage, retry or reconciliation), same route discipline.
 // The legacy adapter answers through `legacy.state`; the adapter of an ordinary consumer answers the sentinel `{state:'legacy_route'}` there so the route fence also covers the "not served here" answer.
 async function state(filmId){
  const [id]=idsOf([filmId]);
  const result=await routed([id],{
   [ROUTES.legacy]:legacy&&typeof legacy.state==='function'?async()=>({[id]:await legacy.state(id)}):null,
   [ROUTES.filmId]:repository&&typeof repository.readState==='function'?async()=>({[id]:await repository.readState(id)}):null,
  });
  return {route:result.route,token:result.token,state:result.films[id]};
 }

 // Retry or hold state by Film (settle-owned control state). The relational branch reads the relational retry rows; the legacy branch is the caller's adapter.
 async function retry(filmIds){
  const ids=idsOf(filmIds);
  if(!ids.length)return {route:null,token:null,films:{}};
  return routed(ids,{
   [ROUTES.legacy]:legacy&&typeof legacy.retry==='function'?()=>legacy.retry(ids):null,
   [ROUTES.filmId]:repository&&typeof repository.readRetry==='function'?()=>repository.readRetry(ids):null,
  });
 }

 // The retention window of replaced versions of one Film (ADR 0245 decision 2, lineage), most recent first.
 async function lineage(filmId,{limit}={}){
  const [id]=idsOf([filmId]);
  const result=await routed([id],{
   [ROUTES.legacy]:legacy&&typeof legacy.lineage==='function'?async()=>({[id]:await legacy.lineage(id,{limit})}):null,
   [ROUTES.filmId]:repository&&typeof repository.readLineage==='function'?async()=>({[id]:await repository.readLineage(id,limit===undefined?{}:{limit})}):null,
  });
  return {route:result.route,token:result.token,lineage:result.films[id]};
 }

 // The bounded version facts of the lineage window (history read): the same route discipline, the repository's single joined read.
 async function lineageFacts(filmId,options={}){
  const [id]=idsOf([filmId]);
  const result=await routed([id],{
   [ROUTES.legacy]:legacy&&typeof legacy.lineageFacts==='function'?async()=>({[id]:await legacy.lineageFacts(id,options)}):null,
   [ROUTES.filmId]:repository&&typeof repository.readLineageFacts==='function'?async()=>({[id]:await repository.readLineageFacts(id,options)}):null,
  });
  return {route:result.route,token:result.token,lineage:result.films[id]};
 }

 // The generation facts of named occurrences of one Film (history provenance), same route discipline.
 async function generationFacts(filmId,eventIds,options={}){
  const [id]=idsOf([filmId]);
  const result=await routed([id],{
   [ROUTES.legacy]:legacy&&typeof legacy.generationFacts==='function'?async()=>({[id]:await legacy.generationFacts(id,eventIds,options)}):null,
   [ROUTES.filmId]:repository&&typeof repository.readGenerationFacts==='function'?async()=>({[id]:await repository.readGenerationFacts(id,eventIds,options)}):null,
  });
  return {route:result.route,token:result.token,generations:result.films[id]};
 }

 // One route fence around the dependent reads of a history bundle: pointer outcome, bounded lineage facts and the named generation facts, under ONE byte allowance (`maxBytes`).
 // Every read is bounded in its own statement by what is left of the allowance, so nothing beyond it is materialized; a cut is reported as `over` (the caller answers over_cap, never a shorter history).
 // `bytes` / `scanned` are the octets and entries actually materialized: the pointer row, the lineage rows with the bounded probe entries, the generation rows.
 const octets=value=>value==null?0:typeof value==='string'?new TextEncoder().encode(value).length:typeof value==='object'?Object.values(value).reduce((sum,item)=>sum+octets(item),0):8;
 async function historyBundle(filmId,{tokensOnly=false,detailMaxBytes,generationIds,maxBytes=Infinity,window=80}={}){
  const [id]=idsOf([filmId]);
  const result=await routed([id],{
   [ROUTES.legacy]:null,
   [ROUTES.filmId]:repository&&typeof repository.readCurrent==='function'&&typeof repository.readLineageFacts==='function'&&typeof repository.readGenerationFacts==='function'?async()=>{
    const now=await repository.readCurrent([id]);
    const outcome=now?.[id];
    const state=outcome?.state;
    let bytes=octets(outcome),scanned=1;
    if(state!=='absent'&&state!=='present'&&state!=='conflict')return {[id]:{outcome,bytes,scanned}};
    const out=extra=>({[id]:{outcome,bytes,scanned,over:true,...extra}});
    let remaining=maxBytes-bytes;
    if(remaining<=(window+1)*64)return out();
    const lineage=await repository.readLineageFacts(id,{limit:window,tokensOnly,detailMaxBytes,maxBytes:remaining});
    bytes+=lineage.bytes;scanned+=lineage.rows.length+lineage.total;remaining=maxBytes-bytes;
    if(lineage.truncated)return out({lineage});
    const ids=generationIds(outcome,lineage.rows);
    let generations=[];
    if(ids.length){
     if(remaining<=0)return out({lineage});
     const gens=await repository.readGenerationFacts(id,ids,{tokensOnly,maxBytes:remaining});
     bytes+=gens.bytes;scanned+=gens.rows.length;generations=gens.rows;
     if(gens.truncated)return out({lineage,generations});
    }
    return {[id]:{outcome,lineage,generations,bytes,scanned}};
   }:null,
  });
  return {route:result.route,token:result.token,bundle:result.films[id]};
 }

 return {current,state,viewFacts,film,retry,lineage,lineageFacts,generationFacts,historyBundle,route:()=>readRouteSafely(readRoute)};
}
