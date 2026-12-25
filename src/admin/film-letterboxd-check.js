// AIR-1121 (ADR 0300): «Это не тот фильм» on the Film card.
//  GET  /api/admin/films/<id>/letterboxd-check                        a pure read: is there a Letterboxd code to check, or a move to take back.
//  POST /api/admin/films/<id>/letterboxd-check {action:'check'|'undo'}  owner only (Access JWT, Origin, action header). `check` asks Letterboxd for the ONE page of the Film's code.
const FILM_CHECK_ACTION='film_letterboxd_check';
async function adminFilmLetterboxdCheckRoute(request,env,url){
 let filmId=url.pathname.slice('/api/admin/films/'.length,-'/letterboxd-check'.length);
 try{filmId=decodeURIComponent(filmId);}catch{return adminError('not_found',404);}
 if(!/^film:[^\s/]{1,190}$/.test(filmId))return adminError('not_found',404);
 try{
  if(request.method==='GET')return json(await FilmLetterboxdCheck.readLetterboxdCheck(env,filmId));
  if(request.method!=='POST')return adminError('method_not_allowed',405);
  if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
  if(request.headers.get('X-IPTV-Admin-Action')!==FILM_CHECK_ACTION)return adminError('action_not_allowed',403);
  const access=await identityOwnerAccess(request,env);
  if(!access.ok)return adminError(access.code,access.status);
  let body;try{body=JSON.parse((await request.text()).slice(0,200));}catch{return adminError('invalid_command',400);}
  if(body?.action==='undo')return json(await FilmLetterboxdCheck.undoLetterboxdCheck(env,filmId));
  if(body?.action!=='check')return adminError('invalid_command',400);
  // The Letterboxd cooldown shared with the other readers of the same pages: a blocked scope answers «try later» without a request.
  const net=UpstreamCooldown.createCoordinator(env,{caller:'letterboxd-identity:film_check'}).guard((target,init)=>fetch(target,init));
  return json(await FilmLetterboxdCheck.checkLetterboxdFilm(env,filmId,{fetchImpl:net,tools:letterboxdPageTools()}));
 }catch(error){
  console.log(JSON.stringify({event:'film_letterboxd_check',code:String(error?.code||error?.name||'error')}));
  return adminError(['film_person_precondition','film_person_revision_conflict'].includes(error?.code)?'changed_meanwhile':'check_failed',503);
 }
}
