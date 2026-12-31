// AIR-1200 (ADR 0313): «Это он» for a movie that is not in the catalogue, and its undo. No admission path of its own: the entry is the resolver's movie entry
// (`catalogFilmFromDetail`), written by `upsertAdmissions`, settled by `reconcileDiscoveryMovie`; the owner decision is the ordinary one.
//  POST /api/admin/discovery-recovery/added-film-remove {key, requestId}   owner only; the second half of undo, after the revoke of `requestId`.
// ADR 0333 decision 9 uses the same admission and removal for one airing, without an observation (`addFilmForAiring`, `addFilmRemoveAdded`).
const ADD_FILM_MOVIE_QUERY='?language=ru-RU&append_to_response=credits,translations,alternative_titles';
const addFilmRows=(env,sql,params)=>FilmPersonAuthority.many(FilmPersonAuthority.database(env),sql,params);

// The Films that hold this movie id as their TMDB id, removed ones included; `tmdb_dead` is the id a Film held before TMDB removed it.
async function addFilmHolders(env,tmdbId){
 return (await addFilmRows(env,"SELECT film_id FROM film_external_id WHERE scheme IN ('tmdb','tmdb_dead') AND value=?",[tmdbId])).map(row=>row.film_id);
}
// ADR 0313 decision 9: the removed Film of this movie id, or null. A removed Film keeps its admission row, so this is asked for every assign.
async function addFilmRemovedId(env,tmdbId){
 return (await addFilmRemovedIds(env,[tmdbId])).get(tmdbId)??null;
}
// The same for a set of movie ids by one holder read. -> Map tmdbId -> removed Film id (only those that have one)
async function addFilmRemovedIds(env,tmdbIds){
 const wanted=tmdbIds.filter(id=>/^[1-9]\d{0,11}$/.test(id)),out=new Map();
 if(typeof FilmRemoval==='undefined'||typeof FilmPersonAuthority==='undefined'||!wanted.length||!FilmPersonAuthority.database(env))return out;
 let holders;
 try{holders=await addFilmRows(env,"SELECT value, film_id FROM film_external_id WHERE scheme IN ('tmdb','tmdb_dead') AND value IN (SELECT value FROM json_each(?))",[JSON.stringify(wanted)]);}
 catch(error){if(/no such table/.test(String(error?.message)+' '+String(error?.cause?.message)))return out;throw error;}
 const removed=await FilmRemoval.removedFilmIds(env,holders.map(row=>row.film_id));
 for(const row of holders)if(removed.has(row.film_id)&&!out.has(row.value))out.set(row.value,row.film_id);
 return out;
}
// Whether this Worker can add at all. -> null | reason. Before the Film schema there is nothing to add to.
async function addFilmUnavailable(env){
 try{
  // A fresh marker read (`readRouteGate`): the admission-row batch that follows does not assert this marker.
  FilmPersonAuthority.assertWritable(await FilmPersonAuthority.readRouteGate(env));
  // The canonical admission is open only with its own marker at `d1`: closed there, an add would stop after the admission row.
  if(LetterboxdAdmissionAuthority.admissionRoute(await LetterboxdAdmissionAuthority.readAdmissionAuthority(env))!=='d1')return 'writer_closed';
 }catch{return 'writer_closed';}
 try{await addFilmRows(env,'SELECT film_id FROM film_removed LIMIT 1',[]);}catch{return 'removal_unavailable';}
 return null;
}
// The refusals of ADR 0313 decision 4 that D1 alone answers; execute asks them again under the lease. -> null | reason
async function addFilmStoredRefusal(env,tmdbId){
 const unavailable=await addFilmUnavailable(env);
 if(unavailable)return unavailable;
 // By the identity index; any row that is not current is an exclusion this action does not revert.
 const stored=await addFilmRows(env,"SELECT state FROM discovery_admission WHERE media_kind='movie' AND tmdb_id=?",[tmdbId]);
 if(stored.some(row=>row.state!=='current'))return 'film_excluded';
 if(await FilmAdmissionUnified.retiredTmdbMovie(env,tmdbId))return 'tmdb_retired';
 return ownerPolicyExcludedTmdb(tmdbId)?'policy_excluded':null;
}
// All the refusals and, when none applies, the entry to write. One TMDB read, no write. -> {entry} | {refused}
// Without an observation (ADR 0333) no EPG title is learned: the entry carries the movie's own titles only.
async function addFilmEntry(env,{tmdbId,key=null,observation=null}){
 const refused=await addFilmStoredRefusal(env,tmdbId);
 if(refused)return {refused};
 let movie;
 try{
  // One packet call reads each movie once (`env.tmdbMemo`); only a successful answer is kept.
  movie=env.tmdbMemo?.get(tmdbId)??await tmdbRequest(env,'movie/'+tmdbId+ADD_FILM_MOVIE_QUERY);
  env.tmdbMemo?.set(tmdbId,movie);
 }
 catch(error){return {refused:error?.message==='TMDB HTTP 404'?'tmdb_not_found':'tmdb_unavailable'};}
 if(!movie||String(movie.id)!==tmdbId||!movie.title&&!movie.original_title)return {refused:'tmdb_not_found'};
 const pointer=await publishedPointer(env);
 const candidate=key===null?{title:movie.title||movie.original_title}:{...observation,key};
 const entry={...catalogFilmFromDetail(movie,candidate,undefined,pointer.programmeRunId,'tmdb_'+tmdbId,pointer.authority!=='d1'),...(key===null?{}:{observationKey:key})};
 if(policyExcludedPresentedFilm(entry))return {refused:'policy_excluded'};
 return {entry};
}
// ADR 0313 decision 7: an earlier intent of this observation and movie that has no receipt and stored `filmAdded`. The intents are owner actions only.
async function addFilmEarlier(env,key,tmdbId){
 const rows=await addFilmRows(env,"SELECT command_json FROM discovery_intent WHERE observation_key=? AND kind='identity_assign' AND receipt_json IS NULL",[key]);
 return rows.some(row=>{try{const command=JSON.parse(row.command_json);return command.filmAdded===true&&String(command.tmdbId)===tmdbId;}catch{return false;}});
}
// What precedes the admission write, under the caller's lease (ADR 0313 decision 5): the refusals again, and `filmAdded` stored in the approved intent before
// anything else is written. `entry` is the row to write, null when the catalogue already has the movie. -> {entry, filmAdded} | {refused}
async function addFilmPrepare(env,{intent,tmdbId,key,built}){
 if(await addFilmRemovedId(env,tmdbId))return {refused:'film_removed'};
 const catalog=await diCatalogFilm(env,tmdbId);
 if(catalog.status==='unavailable')return {refused:'catalogue_unread'};
 const entry=catalog.film?null:built;
 if(!catalog.film){
  // The admission row left between the read and the lease: nothing is written from a read that was not made.
  const refused=entry?await addFilmStoredRefusal(env,tmdbId):'catalogue_unread';
  if(refused)return {refused};
 }
 let filmAdded=intent.command.filmAdded;
 if(typeof filmAdded!=='boolean'){
  const admission=catalog.film;
  filmAdded=!(await addFilmHolders(env,tmdbId)).length||admission?.observationKey===key&&await addFilmEarlier(env,key,tmdbId);
  if(!await DiscoveryAuthority.amendIntentCommand(env,intent.idempotencyKey,intent.command,{...intent.command,filmAdded}))return {refused:'add_unstored'};
 }
 return {entry,filmAdded};
}
// The write half of execute for a list, under the one lease the caller holds through the decisions (ADR 0313 decision 5). The films are admitted together; a
// refused shared admission is resent film by film. Two answers for one movie take turns, so only the first can have added it.
// -> one {filmAdded} | {refused} | {error} per answer.
async function addFilmApplyMany(env,list,lease){
 const results=list.map(()=>null);
 let pending=list.map((row,index)=>({...row,index}));
 while(pending.length){
  const movies=new Set(),turn=[],later=[];
  for(const row of pending)if(movies.has(row.tmdbId))later.push(row);else{movies.add(row.tmdbId);turn.push(row);}
  pending=later;
  const ready=[];
  for(const row of turn)try{
   const prepared=await addFilmPrepare(env,row);
   if(prepared.refused)results[row.index]=prepared;else ready.push({...row,...prepared});
  }catch(error){results[row.index]={error};}
  await addFilmAdmit(env,ready,lease,results);
 }
 return results;
}
// Writes the admission rows of the prepared answers under the caller's lease and settles their canonical Films. `ready` rows: {index, tmdbId, entry, filmAdded};
// an entry is null when the catalogue already has the movie. Sets `results[index]` to {filmAdded} | {refused}.
async function addFilmAdmit(env,ready,lease,results){
 const absent=ready.filter(row=>row.entry);
 if(absent.length){
  const refuse=(row,reason)=>{results[row.index]={refused:reason};};
  if(!await renewDiscoveryLease(env,lease))for(const row of absent)refuse(row,'lease_held');
  else{
   const admit=async rows=>{
    const wrote=await DiscoveryAuthority.upsertAdmissions(env,Object.fromEntries(rows.map(row=>['tmdb_'+row.tmdbId,row.entry])),{lease,ownFilmsOnly:true});
    for(const row of rows)if(!wrote.written.includes('tmdb_'+row.tmdbId))refuse(row,'admission_refused');
   };
   try{await admit(absent);}
   catch{
    if(absent.length===1)refuse(absent[0],'admission_refused');
    else for(const row of absent)try{await admit([row]);}catch{refuse(row,'admission_refused');}
   }
  }
 }
 for(const row of ready){
  if(results[row.index])continue;
  try{
   await DiscoveryUnifiedAdmission.reconcileDiscoveryMovie(env,row.tmdbId);
   results[row.index]=(await FilmAdmissionUnified.resolveOwners(env,{tmdb:row.tmdbId})).schemes.tmdb.resolved?{filmAdded:row.filmAdded}:{refused:'film_unresolved'};
  }catch{results[row.index]={refused:'film_unresolved'};}
 }
}
// The request of the airing press that wrote the movie's current admission row (`airingRequestId` of its payload, the counterpart of `observationKey`), or null:
// another writer's row, another movie, or no current row. -> {current:boolean, requestId:string|null}; null when the admission rows cannot be read.
async function addFilmAiringOwner(env,tmdbId){
 const read=await DiscoveryAuthority.readAdmissionsById(env,['tmdb_'+tmdbId]);
 if(!read.handled)return null;
 const row=read.films.get('tmdb_'+tmdbId);
 return {current:!!row,requestId:row&&!row.observationKey&&typeof row.airingRequestId==='string'?row.airingRequestId:null};
}
// ADR 0333 decision 9 (with Amendment 1): a movie that has no current catalogue record gets one for one airing, with no observation and no identity decision.
// The row names `requestId`. `record({admitted, isNew, owner})` stores, under the lease and before anything else is written, whether this press adds the Film, and answers it:
// `admitted` says a current row exists, `owner` which airing request wrote it, `isNew` that no Film holds the movie yet. -> {filmId, filmAdded} | {refused}
async function addFilmForAiring(env,{tmdbId,requestId,record}){
 if(await addFilmRemovedId(env,tmdbId))return {refused:'film_removed'};
 const built=await addFilmEntry(env,{tmdbId});
 if(built.refused)return built;
 const lease=await acquireOwnerDiscoveryLease(env);
 if(!lease)return {refused:'lease_held'};
 try{
  if(await addFilmRemovedId(env,tmdbId))return {refused:'film_removed'};
  // The movie's own admission row only: a television record with the same number is another work.
  const row=await addFilmAiringOwner(env,tmdbId);
  if(!row)return {refused:'catalogue_unread'};
  const admitted=row.current;
  const refused=admitted?null:await addFilmStoredRefusal(env,tmdbId);
  if(refused)return {refused};
  let filmAdded;
  try{filmAdded=await record({admitted,owner:row.requestId,isNew:!(await addFilmHolders(env,tmdbId)).length});}
  catch(error){console.error(JSON.stringify({event:'airing_add_unstored',message:String(error?.message??'').slice(0,200)}));return {refused:'add_unstored'};}
  const results=[null];
  await addFilmAdmit(env,[{index:0,tmdbId,entry:admitted?null:{...built.entry,airingRequestId:requestId},filmAdded}],lease,results);
  if(results[0].refused)return results[0];
  return {filmId:(await FilmAdmissionUnified.resolveOwners(env,{tmdb:tmdbId})).schemes.tmdb.resolved,filmAdded};
 }finally{await releaseDiscoveryLease(env,lease);}
}
// ADR 0333 decision 11: the Film an undone press added is removed (ADR 0311) under the conditions of ADR 0313 decision 8; `otherAnswer()` says another live airing
// answer chooses it. A removal this press already recorded is not repeated, also after the owner restored the Film. -> {removed:true} | {removed:false, reason, reasons?}
async function addFilmRemoveAdded(env,{filmId,requestId,otherAnswer}){
 const kept=(reason,extra={})=>({removed:false,reason,...extra});
 try{
  if((await addFilmRows(env,'SELECT 1 AS x FROM film_catalog_removal_decision WHERE request_id=?',[requestId])).length)return {removed:true};
  const lease=await acquireOwnerDiscoveryLease(env);
  if(!lease)return kept('lease_held');
  try{
   if(await otherAnswer())return kept('other_answer');
   const claims=await addFilmRows(env,"SELECT value FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0",[filmId]);
   for(const claim of claims)if((await DiscoveryAuthority.readOwnerAssignKeys(env,claim.value)).length)return kept('other_answer');
   const done=await FilmRemovalOwner.removeFilm(env,filmId,{origin:'site',requestId});
   return done.result==='removed'?{removed:true}:kept(done.result,done.reasons?{reasons:done.reasons}:{});
  }finally{await releaseDiscoveryLease(env,lease);}
 }catch(error){
  console.error(JSON.stringify({event:'airing_added_film_remove_failed',code:error?.code??null,message:String(error?.message??'').slice(0,200)}));
  return kept('storage_unavailable');
 }
}
// The second half of undo (ADR 0313 decision 8): the Film this answer added is removed (ADR 0311) unless another observation's current owner answer holds the movie.
async function addFilmRemoveRoute(request,env,url){
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!=='discovery_identity_correct')return adminError('action_not_allowed',403);
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return adminError(access.code,access.status);
 return await addFilmRemoveApply(env,await drBody(request));
}
// The write behind the route above and behind the MCP action `discovery_added_film_remove`.
async function addFilmRemoveApply(env,body){
 const key=drKey(body?.key);
 if(!key||typeof body.requestId!=='string'||!DR_IDEMPOTENCY.test(body.requestId))return drRefused('invalid_request',400);
 try{
  const read=await DiscoveryAuthority.readIntent(env,body.requestId);
  const intent=read.intent;
  if(!intent||intent.observationKey!==key||intent.kind!=='identity_assign'||intent.receipt?.filmAdded!==true)return drRefused('not_added',409);
  const tmdbId=String(intent.command.tmdbId);
  const lease=await acquireOwnerDiscoveryLease(env);
  if(!lease)return drRefused('lease_held',409);
  try{
   const holders=await DiscoveryAuthority.readOwnerAssignKeys(env,tmdbId);
   // The link of this very observation is revoked first; while it stands nothing is removed.
   if(holders.includes(key))return drRefused('not_revoked',409);
   const film=(await FilmAdmissionUnified.resolveOwners(env,{tmdb:tmdbId})).schemes.tmdb.resolved;
   if(!film)return json({result:'absent'});
   if(holders.length)return json({result:'refused',reasons:['other_answer'],filmId:film});
   return json({...await FilmRemovalOwner.removeFilm(env,film,{origin:'site',requestId:body.requestId+'-undo'}),filmId:film});
  }finally{await releaseDiscoveryLease(env,lease);}
 }catch(error){
  console.error(JSON.stringify({event:'added_film_remove_failed',code:error?.code??null}));
  // The removal may already have happened (a failed lease release, for one).
  return drRefused('storage_unavailable',503,{state:'unknown'});
 }
}
