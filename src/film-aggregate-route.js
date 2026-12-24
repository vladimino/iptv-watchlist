// AIR-648: the internal FilmAggregateV1 route handler WITH the stage 5 readiness, bound to the trusted prediction reader. DORMANT: scoped into the Worker bundle, registered by nothing (no router names it) until the
// owner-approved activation, which registers exactly this handler. It is the existing handler (src/film-aggregate.js, GET/HEAD, one typed id, the same statuses and error bodies) with ONE change of what it reads:
// `readFilmReadiness`, so a 200 answer carries the unchanged aggregate sections plus `readiness` as their sibling. Every other answer (400, 404, 409, 410, 503, 405) is exactly the aggregate's: contract and identity
// only, or the 405 error body. The statement budget is the aggregate's (REQUEST_STATEMENT_BUDGET, shared), the readiness evidence taking 2 of them; the derivation adds none; nothing is written.
import {handleFilmAggregateRequest} from './film-aggregate.js';
import {readFilmReadiness} from './film-readiness-composition.js';
import {workerPredictionReader} from './film-readiness-binding.js';

// `predictionReader` is injected by tests; the Worker's own (the prediction domain's rule and registry) is the default. `predictionRead` is the Worker's route-seamed Predictions facade factory
// (AIR-921); without it the sections read the legacy authority, as before.
export function handleFilmAggregateRoute(request,env,{predictionReader=null,predictionRead=null,filmIdVerdict=null}={}){
 const reader=predictionReader??workerPredictionReader();
 return handleFilmAggregateRequest(request,env,{read:(database,id)=>readFilmReadiness(database,id,{predictionReader:reader,predictionRead,filmIdVerdict})});
}
