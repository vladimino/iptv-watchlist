// AIR-1250: «Названия на других языках» on the Film card.
//  GET /api/admin/films/<id>/titles   owner only (Access JWT). One TMDB read of the Film's one trusted movie id; nothing is stored, the shared cooldown is only looked at (ADR 0107: a GET writes nothing).
async function adminFilmTitlesRoute(request,env,url){
 let filmId=url.pathname.slice('/api/admin/films/'.length,-'/titles'.length);
 try{filmId=decodeURIComponent(filmId);}catch{return adminError('not_found',404);}
 if(!/^film:[^\s/]{1,190}$/.test(filmId))return adminError('not_found',404);
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return adminError(access.code,access.status);
 try{
  const claims=await FilmPersonAuthority.many(FilmPersonAuthority.database(env),"SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0 LIMIT 2",[filmId]);
  if(claims.length!==1)return json({state:'no_tmdb_id'});
  const gate=typeof UpstreamCooldown==='undefined'?null:await UpstreamCooldown.createCoordinator(env,{caller:'film_titles'}).peek('tmdb');
  if(gate?.skip)return json({state:'unavailable',reason:'upstream_cooldown'});
  const {status,reason,...titles}=await CatalogEnrichmentSources.fetchTmdbTitles(env,{id:String(claims[0].value),fetchImpl:(target,init)=>fetch(target,init)});
  if(status!=='ok')return json({state:'unavailable',reason});
  return json({state:'ready',original:titles.original,translations:titles.translations,alternatives:titles.alternatives});
 }catch(error){
  console.error(JSON.stringify({event:'film_titles_failed',code:error?.code??null}));
  return adminError('storage_unavailable',503);
 }
}
