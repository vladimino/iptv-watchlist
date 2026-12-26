// AIR-1190 (ADR 0305, amendment of 2026-12-26): «Указать другой TMDB ID» on the card of a Film stopped as not found.
//  GET  /api/admin/films/<id>/tmdb-replace                               a pure read: is the Film stopped, and may its id be replaced.
//  POST /api/admin/films/<id>/tmdb-replace {action:'preview',input}      owner only (Access JWT, Origin, action header): reads the one TMDB record, writes nothing to the catalog.
//  POST /api/admin/films/<id>/tmdb-replace {action:'replace',from,to,revision}  the replacement.
const FILM_TMDB_REPLACE_ACTION='film_tmdb_replace';
async function adminFilmTmdbReplaceRoute(request,env,url){
 let filmId=url.pathname.slice('/api/admin/films/'.length,-'/tmdb-replace'.length);
 try{filmId=decodeURIComponent(filmId);}catch{return adminError('not_found',404);}
 if(!/^film:[^\s/]{1,190}$/.test(filmId))return adminError('not_found',404);
 try{
  if(request.method==='GET')return json(await FilmTmdbReplace.readTmdbReplace(env,filmId));
  if(request.method!=='POST')return adminError('method_not_allowed',405);
  if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
  if(request.headers.get('X-IPTV-Admin-Action')!==FILM_TMDB_REPLACE_ACTION)return adminError('action_not_allowed',403);
  const access=await identityOwnerAccess(request,env);
  if(!access.ok)return adminError(access.code,access.status);
  let body;try{body=JSON.parse((await request.text()).slice(0,600));}catch{return adminError('invalid_command',400);}
  const options={coordinator:typeof UpstreamCooldown==='undefined'?null:UpstreamCooldown.createCoordinator(env,{caller:'film_tmdb_replace'}),fetchImpl:(target,init)=>fetch(target,init)};
  if(body?.action==='preview')return json(await FilmTmdbReplace.previewTmdbReplace(env,filmId,{...options,input:body.input}));
  if(body?.action!=='replace')return adminError('invalid_command',400);
  const answer=await FilmTmdbReplace.replaceTmdbId(env,filmId,{...options,from:body.from,to:body.to,revision:body.revision});
  if(answer.result!=='replaced')return json(answer);
  // The changed anchor reopens the stopped rows on the next run; the run is woken now. Under a pause it says so instead.
  await catalogEnrichmentWake(env);
  let active=null;try{active=(await CatalogEnrichmentStore.readControl(env)).state==='active';}catch{/* unknown is not «paused» */}
  return json({...answer,paused:active===false});
 }catch(error){
  if(error?.code==='film_person_invalid')return adminError('invalid_command',400);
  console.error(JSON.stringify({event:'film_tmdb_replace_failed',code:error?.code??null}));
  return adminError('storage_unavailable',503);
 }
}
