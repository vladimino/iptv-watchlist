// AIR-665 / ADR 0218 stage 5: the real FilmAggregateV1 read (AIR-647) followed by the pure readiness derivation (src/film-readiness.js).
// DORMANT like both modules it joins: scoped into the Worker bundle (AIR-648, scopedFilmAggregate()) but called by nothing: no route and no consumer. The derivation adds ZERO D1
// statements, no write, no R2 and no network. It is the composition that offline aggregate, diagnostics and parity use today; the activation (AIR-648, its own owner GO) calls this same function.
// `prediction` is `{evidence, context}` (or a function (body) => that): the observation (predictionEvidence) and the independently supplied, already fenced
// expected context (identity token, active profile, registry, fingerprint read-set) of the caller's own trusted reader; see src/film-readiness.js. Without
// both, or when they do not cohere, every prediction fact only the prediction domain can state stays `unknown`.
// `predictionReader` (AIR-648) is the activation's own handle on the prediction domain: with it the composition READS that evidence itself (src/film-readiness-reader.js), inside the
// request's shared statement budget and before the final identity fence.
import {readFilmAggregate,readSections,countedDatabase,aliases} from './film-aggregate.js';
import {database} from './film-person-authority.js';
import {readFilmAggregateIdentity,REQUEST_STATEMENT_BUDGET} from './film-aggregate-resolver.js';
import {deriveReadiness,predictionEvidence} from './film-readiness.js';
import {beginPredictionEvidence,finishPredictionEvidence} from './film-readiness-reader.js';

// AIR-648 stage 5 wiring. `predictionReader` ({registryToken(), verdictOf({pointer, fingerprint, genres, profile})}) is the activation's own, trusted handle on the prediction domain; when it
// is supplied the observation and its expected context are read HERE, inside the request's shared statement budget and before the final identity fence (src/film-readiness-reader.js:
// two reserved statements, the second one after every section read). Without it, `prediction` (the caller's own observation and context) is used exactly as before.
// Every failure of the reader is `no evidence`, never an error and never a negative.
// AIR-921 (P17e): `predictionRead` is the Worker's route-seamed facade factory (src/film-prediction-wiring.js). The sections pin the route themselves. The legacy evidence reader reads the legacy
// pointer rows, so it runs only when the route observed before it is `legacy`; under `film_id`, an unreadable or invalid route it does not run and the prediction facts stay `unknown` (no evidence).
export async function readFilmReadiness(env,input,{prediction=null,budgetLimit,predictionReader=null,predictionRead=null,filmIdVerdict=null}={}){
 if(predictionReader==null&&typeof filmIdVerdict!=='function'){
  const result=await readFilmAggregate(env,input,{...(budgetLimit==null?{}:{budgetLimit}),predictionRead});
  return finish(result,prediction);
 }
 let evidence=null;
 const result=await readFilmAggregateIdentity(env,input,{budgetLimit:budgetLimit??REQUEST_STATEMENT_BUDGET,sections:async(resolution,budget)=>{
  const opened=await routePin(env,predictionRead,budget);
  const begun=opened.legacy&&predictionReader?await beginPredictionEvidence(env,resolution,budget,predictionReader):null;
  const sections=await readSections(env,resolution,budget,{predictionRead});
  const body={identity:{filmId:resolution.filmId,token:resolution.token},...sections};
  if(opened.legacy&&predictionReader)try{evidence=await finishPredictionEvidence(env,resolution,body,budget,begun,predictionReader);}catch{evidence=null;}
  else if(opened.route==='film_id'&&typeof filmIdVerdict==='function')try{evidence=await filmIdEvidence(env,predictionRead,budget,resolution,body,filmIdVerdict);}catch{evidence=null;}
  if(evidence&&!samePin(opened,await routePin(env,predictionRead,budget)))evidence=null;
  return sections;
 }});
 return finish(result,evidence);
}
// AIR-921 (ADR 0245 P17e): the readiness evidence at the `film_id` route. The fingerprint fact is the canonical Film's designated generation in the 0064 tables (one read, by film.id, which covers every
// authorized spelling, so the examined read-set is the whole authorized set); the compatibility is the P5 planner's verdict under the active selection context and the coverage the canonical recovery provider's; the expected context is that pinned
// context and the body's own fenced identity. A fingerprint that is not proved current or proved none is `unknown`. The route pin around the whole composition (routePin / samePin) fences it.
async function filmIdEvidence(env,predictionRead,budget,resolution,body,filmIdVerdict){
 const authorized=[...aliases(resolution).storageIds].sort();
 const facts=(await predictionRead(countedDatabase(database(env),budget)).viewFacts([resolution.filmId])).films?.[resolution.filmId];
 const state=facts?.fingerprintState,generation=state==='current'?facts.fingerprint?.generationEventId??null:null;
 const fingerprint=state==='current'&&generation?{status:'present',storageIds:authorized}:state==='none'?{status:'absent',storageIds:[]}:{status:'unknown',storageIds:[]};
 const verdict=await filmIdVerdict(resolution.filmId);
 const fingerprintToken=generation??state??'unknown';
 const evidence=predictionEvidence({fingerprint,compatibility:verdict.compatibility,coverage:verdict.coverage},{filmId:resolution.filmId,identityToken:body.identity.token,predictionToken:body.predictions?.token,coverageToken:body.predictions?.coverage?.token,profile:verdict.profile,registryToken:verdict.registryToken,fingerprintToken,examinedStorageIds:authorized});
 return {evidence,context:{identityToken:resolution.token,profile:verdict.profile,registryToken:verdict.registryToken,examinedStorageIds:authorized,fingerprintToken}};
}
// The whole evidence operation (begin, sections, final capture) is fenced by one route pin read before it and one read after the final capture: a route or token that moved
// in between, or a closing read that fails, refuses the evidence, so legacy facts are never certified across a switch or a re-token.
async function routePin(env,predictionRead,budget){
 if(typeof predictionRead!=='function')return {legacy:true,fenced:false};
 try{const route=await predictionRead(countedDatabase(database(env),budget)).route();return route.problem?{legacy:false,failed:true}:{legacy:route.route==='legacy',route:route.route,token:route.token??null,fenced:true};}
 catch{return {legacy:false,failed:true};}
}
function samePin(opened,closed){
 if(!opened.fenced)return true;
 return !opened.failed&&!closed.failed&&closed.route===opened.route&&closed.token===opened.token;
}
function finish(result,prediction){
 let evidence=null;
 try{evidence=typeof prediction==='function'?prediction(result.body):prediction;}catch{evidence=null;}
 return {http:result.http,body:result.body,readiness:deriveReadiness(result.body,{prediction:evidence})};
}
