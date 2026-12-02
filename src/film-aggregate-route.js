// AIR-648: the internal FilmAggregateV1 route handler WITH the stage 5 readiness, bound to the trusted prediction reader. DORMANT: scoped into the Worker bundle, registered by nothing (no router names it) until the
// owner-approved activation, which registers exactly this handler. It is the existing handler (src/film-aggregate.js, GET/HEAD, one typed id, the same statuses and error bodies) with ONE change of what it reads:
// `readFilmReadiness`, so a 200 answer carries the unchanged aggregate sections plus `readiness` as their sibling. Every other answer (400, 404, 409, 410, 503, 405) is exactly the aggregate's: contract and identity
// only, or the 405 error body. The statement budget is the aggregate's: 40 shared, the readiness evidence taking 2 of them; the derivation adds none; nothing is written.
import {handleFilmAggregateRequest} from './film-aggregate.js';
import {readFilmReadiness} from './film-readiness-composition.js';
import {workerPredictionReader} from './film-readiness-binding.js';

// `predictionReader` is injected by tests; the Worker's own (the prediction domain's rule and registry) is the default.
// `history` (AIR-651) is the Worker's multi-alias history reader (env,resolution,budget,ratings) -> section; without it the aggregate keeps the legacy limited/unavailable history section.
export function handleFilmAggregateRoute(request,env,{predictionReader=null,history=null}={}){
 const reader=predictionReader??workerPredictionReader();
 return handleFilmAggregateRequest(request,env,{read:(database,id)=>readFilmReadiness(database,id,{predictionReader:reader,history})});
}
