// AIR-1195 (ADR 0311): «Убрать из каталога» on the Film card and the list «Убранные».
//  GET  /api/admin/films/removed                        a pure read: the removed Films and what each holds now.
//  GET  /api/admin/films/<id>/removal                   a pure read: is the Film removed.
//  POST /api/admin/films/<id>/removal {action:'preview'|'remove'|'restore'}  owner only (Access JWT, Origin, action header). `preview` writes nothing.
//  GET  /api/admin/films/policy-removal                 owner only, a pure read: the recordings retired by ADR 0172 that the catalogue still holds (ADR 0311 amendment).
//  POST … {action:'remove', batch:<uuid>}               one Film of that list, marked for «Вернуть все».
//  POST … {action:'restore', bulk:true}                 one Film of «Вернуть все»: refused unless its removal carries that mark.
const FILM_REMOVAL_ACTION='film_removal';
async function adminFilmRemovalRoute(request,env,url){
 if(url.pathname==='/api/admin/films/policy-removal')return adminPolicyRemovalList(request,env);
 const list=url.pathname==='/api/admin/films/removed';
 let filmId=list?'':url.pathname.slice('/api/admin/films/'.length,-'/removal'.length);
 try{filmId=decodeURIComponent(filmId);}catch{return adminError('not_found',404);}
 if(!list&&!/^film:[^\s/]{1,190}$/.test(filmId))return adminError('not_found',404);
 try{
  if(request.method==='GET')return json(list?await FilmRemovalOwner.readRemovedList(env):await FilmRemovalOwner.readFilmRemovalState(env,filmId));
  if(list||request.method!=='POST')return adminError('method_not_allowed',405);
  if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
  if(request.headers.get('X-IPTV-Admin-Action')!==FILM_REMOVAL_ACTION)return adminError('action_not_allowed',403);
  const access=await identityOwnerAccess(request,env);
  if(!access.ok)return adminError(access.code,access.status);
  let body;try{body=JSON.parse((await request.text()).slice(0,200));}catch{return adminError('invalid_command',400);}
  const run={preview:FilmRemovalOwner.previewFilmRemoval,remove:FilmRemovalOwner.removeFilm,restore:FilmRemovalOwner.restoreFilm}[body?.action];
  if(body?.action==='remove'&&body.batch!==undefined)return json(await FilmRemovalOwner.removeListedFilm(env,filmId,body.batch,[...OWNER_POLICY_EXCLUDED_TMDB_IDS]));
  return run?json(await run(env,filmId,body.action==='restore'&&body.bulk===true?{bulkOnly:true}:undefined)):adminError('invalid_command',400);
 }catch(error){
  if(error?.code==='film_person_invalid')return adminError('invalid_command',400);
  console.error(JSON.stringify({event:'film_removal_failed',code:error?.code??null}));
  return adminError('storage_unavailable',503);
 }
}
async function adminPolicyRemovalList(request,env){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 try{
  const access=await identityOwnerAccess(request,env);
  if(!access.ok)return adminError(access.code,access.status);
  return json(await FilmRemovalOwner.readPolicyRemovalList(env,[...OWNER_POLICY_EXCLUDED_TMDB_IDS]));
 }catch(error){
  console.error(JSON.stringify({event:'film_removal_failed',code:error?.code??null}));
  return adminError('storage_unavailable',503);
 }
}
