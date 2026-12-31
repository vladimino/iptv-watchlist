// AIR-1298 (ADR 0152 amendment 1): the «Прогноз» block of the Film card, the list of stuck predictions on «Фильмы», and «Вернуть в очередь».
//  GET  /api/admin/films/prediction-stuck      a pure read: the Films whose retry budget is exhausted, newest failure first.
//  GET  /api/admin/films/<id>/prediction       a pure read: the current prediction and the retry record of one Film.
//  POST /api/admin/films/<id>/prediction {action:'requeue',requestId,attempts,version}   owner only (Access JWT, Origin, action header). Removes the retry row only while it is
//       still exhausted and is the row the owner saw (compare-and-set on attempts and updated_at); a repeat finds nothing and writes nothing.
// D1 only: no programme document, no model call, no schema change.
const FILM_PREDICTION_ACTION='prediction_requeue';
const FILM_PREDICTION_REQUEST_ID=/^[A-Za-z0-9._-]{8,80}$/;
const FILM_PREDICTION_STUCK_LIMIT=100;
const FILM_PREDICTION_ROW_SQL='SELECT attempts,retry_at,failed_at,kind,validation_summary_json,updated_at FROM film_prediction_retry WHERE film_id=?';
const FILM_PREDICTION_CALLER_REASONS={insufficient_evidence:'thin_facts',json_unparseable:'bad_format',preflight_validation_failed:'rejected'};

// -> 'thin_facts' | 'bad_format' | 'rejected' | 'not_saved' | 'unknown', from the stored kind and validation summary only.
function filmPredictionReason(row){
 let summary=null;try{summary=JSON.parse(row.validation_summary_json);}catch{}
 const claimed=summary?.claimed?.reason;
 if(Object.hasOwn(FILM_PREDICTION_CALLER_REASONS,claimed))return FILM_PREDICTION_CALLER_REASONS[claimed];
 if(row.kind==='storage_error')return 'not_saved';
 if(row.kind==='validation_error'||row.kind==='validation_failure')return 'rejected';
 const stage=String(summary?.stage??'');
 if(stage==='caller_reported')return 'unknown';
 return row.kind==='parse_error'||stage.endsWith('_schema')?'bad_format':'unknown';
}

// Whether selection would take this Film, for which the caller has found no prediction and no retry that holds it back: admitted and eligible by the planner's own admission relation and not held by a run. Keyed reads of one
// Film only, never the planner (AIR-1298: its cost grows with the catalogue). Anything not proven is `false`: the card never says «в очереди» on an unknown.
async function filmPredictionQueued(env,db,filmId){
 const {one}=FilmPersonAuthority;
 try{
  const releaseToday=await FilmRelease.releaseReady(env)?FilmRelease.madridToday(Date.now()):null;
  const row=await FilmRemoval.removalAware(sql=>one(db,sql(FilmPredictionAdmissionProvider.admissionByFilmSql({releaseToday})),[filmId,filmId]));
  return row?.eligible===1&&!await one(db,'SELECT 1 AS x FROM prediction_batch_stage WHERE film_id=?',[filmId]);
 }catch(error){console.error(JSON.stringify({event:'film_prediction_queue_unread',code:error?.code??null}));return false;}
}

async function filmPredictionRead(env,filmId,nowMs){
 const db=FilmPersonAuthority.database(env);
 const {one}=FilmPersonAuthority;
 if(await one(db,'SELECT 1 AS x FROM film_redirect WHERE from_id=?',[filmId])||!await one(db,'SELECT 1 AS x FROM film WHERE id=?',[filmId])||(await FilmRemoval.removedFilmIds(env,[filmId])).has(filmId))return {state:'absent'};
 const pointer=await one(db,'SELECT p.state,v.predicted_rating AS rating,v.generated_at AS generatedAt FROM film_prediction_pointer p LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.film_id=?',[filmId]);
 if(pointer&&pointer.state!=='present')return {state:'unavailable'};
 const row=await one(db,FILM_PREDICTION_ROW_SQL,[filmId]);
 const stuck=!!row&&row.attempts>=FilmPredictionSelection.RETRY_BUDGET;
 const prediction=pointer?{rating:pointer.rating,generatedAt:pointer.generatedAt}:null;
 const failure=row?{stuck,attempts:row.attempts,failedAt:row.failed_at,retryAt:row.retry_at,reason:filmPredictionReason(row),version:row.updated_at}:null;
 // «в очереди» is claimed only for a Film without a prediction: nothing stored at all, or a retry whose time has come.
 const due=!!row&&!stuck&&!(row.retry_at&&Date.parse(row.retry_at)>nowMs);
 const queued=!prediction&&(!row||due)?await filmPredictionQueued(env,db,filmId):false;
 return {state:'ready',prediction,failure,queued};
}

async function filmPredictionStuck(env){
 const db=FilmPersonAuthority.database(env);
 const budget=FilmPredictionSelection.RETRY_BUDGET;
 const found=await FilmRemoval.removalAware(sql=>FilmPersonAuthority.many(db,sql(
  'SELECT t.film_id AS filmId,t.kind,t.validation_summary_json,f.original_title AS originalTitle,m.year,COUNT(*) OVER () AS total'
  +' FROM film_prediction_retry t JOIN film f ON f.id=t.film_id LEFT JOIN film_metadata m ON m.film_id=t.film_id'
  +' WHERE t.attempts>=? AND '+FilmRemoval.notRemoved('t.film_id')+' AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=t.film_id)'
  +' ORDER BY t.failed_at DESC,t.film_id LIMIT ?'),[budget,FILM_PREDICTION_STUCK_LIMIT]));
 let titles=new Map();
 if(found.length)try{titles=(await CanonicalReadModel.displayTitles(env,found.map(row=>row.filmId))).titles;}catch{/* the original titles are shown */}
 return {state:'ready',total:found.length?found[0].total:0,items:found.map(row=>({filmId:row.filmId,title:titles.get(row.filmId)?.value||row.originalTitle||null,year:row.year??null,reason:filmPredictionReason(row)}))};
}

// -> {result:'requeued',queued} | {result:'not_stuck'} (nothing to remove: already returned, or a success meanwhile) | {result:'changed'}. `requeued` is decided by what the DELETE itself removed: a row the runner
// records right after it is a new record, not a refusal.
async function filmPredictionRequeue(env,filmId,command){
 const db=FilmPersonAuthority.database(env),{one}=FilmPersonAuthority,budget=FilmPredictionSelection.RETRY_BUDGET;
 const row=await one(db,FILM_PREDICTION_ROW_SQL,[filmId]);
 if(!row||row.attempts<budget)return {result:'not_stuck'};
 if(row.attempts!==command.attempts||row.updated_at!==command.version)return {result:'changed'};
 const removed=await db.prepare('DELETE FROM film_prediction_retry WHERE film_id=? AND attempts=? AND attempts>=? AND updated_at=? RETURNING film_id').bind(filmId,command.attempts,budget,command.version).all();
 if(!removed.results?.length)return {result:await one(db,FILM_PREDICTION_ROW_SQL,[filmId])?'changed':'not_stuck'};
 const queued=!await one(db,FILM_PREDICTION_ROW_SQL,[filmId])&&!await one(db,'SELECT 1 AS x FROM film_prediction_pointer WHERE film_id=?',[filmId])&&await filmPredictionQueued(env,db,filmId);
 return {result:'requeued',queued};
}

async function adminFilmPredictionRoute(request,env,url){
 const list=url.pathname==='/api/admin/films/prediction-stuck';
 let filmId=list?'':url.pathname.slice('/api/admin/films/'.length,-'/prediction'.length);
 try{filmId=decodeURIComponent(filmId);}catch{return adminError('not_found',404);}
 if(!list&&!/^film:[^\s/]{1,190}$/.test(filmId))return adminError('not_found',404);
 try{
  let command=null,requestId=null;
  if(request.method!=='GET'){
   if(list||request.method!=='POST')return adminError('method_not_allowed',405);
   if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
   if(request.headers.get('X-IPTV-Admin-Action')!==FILM_PREDICTION_ACTION)return adminError('action_not_allowed',403);
   const access=await identityOwnerAccess(request,env);
   if(!access.ok)return adminError(access.code,access.status);
   let body;try{body=JSON.parse((await request.text()).slice(0,300));}catch{return adminError('invalid_command',400);}
   if(!body||Object.keys(body).sort().join(',')!=='action,attempts,requestId,version'||body.action!=='requeue'||!FILM_PREDICTION_REQUEST_ID.test(String(body.requestId))
    ||!Number.isInteger(body.attempts)||typeof body.version!=='string')return adminError('invalid_command',400);
   command=body;requestId=body.requestId;
  }
  // The retry records serve the `film_id` route only; anywhere else the answer is «unavailable», never an empty list or a queue claim.
  const reader=typeof PredictionComputedDiagnostics==='undefined'?null:PredictionComputedDiagnostics.readerFor(env);
  const unavailable=async()=>({state:'unavailable'});
  if(!reader)return json(await unavailable());
  const answer=await reader.operation({legacy:unavailable,filmId:async()=>command?filmPredictionRequeue(env,filmId,command):list?filmPredictionStuck(env):filmPredictionRead(env,filmId,Date.now())});
  return json(command?{...answer,requestId}:answer);
 }catch(error){
  console.error(JSON.stringify({event:'film_prediction_failed',code:error?.code??null}));
  return adminError('storage_unavailable',503);
 }
}
