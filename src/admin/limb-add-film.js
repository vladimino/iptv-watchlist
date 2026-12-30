// AIR-1200 (ADR 0313): «Это он» for a movie that is not in the catalogue, and its undo. No admission path of its own: the entry is the resolver's movie entry
// (`catalogFilmFromDetail`), written by `upsertAdmissions`, settled by `reconcileDiscoveryMovie`; the owner decision is the ordinary one.
//  POST /api/admin/discovery-recovery/added-film-remove {key, requestId}   owner only; the second half of undo, after the revoke of `requestId`.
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
async function addFilmEntry(env,{tmdbId,key,observation}){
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
 const entry={...catalogFilmFromDetail(movie,{...observation,key},undefined,pointer.programmeRunId,'tmdb_'+tmdbId,pointer.authority!=='d1'),observationKey:key};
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
// The write half of execute, under the caller's lease. -> {filmAdded} | {refused}
async function addFilmApply(env,{intent,tmdbId,key,built,lease}){
 const ready=await addFilmPrepare(env,{intent,tmdbId,key,built});
 if(ready.refused)return ready;
 if(ready.entry){
  if(!await renewDiscoveryLease(env,lease))return {refused:'lease_held'};
  let wrote;
  try{wrote=await DiscoveryAuthority.upsertAdmissions(env,{['tmdb_'+tmdbId]:ready.entry},{lease,ownFilmsOnly:true});}catch{return {refused:'admission_refused'};}
  if(!wrote.written.includes('tmdb_'+tmdbId))return {refused:'admission_refused'};
 }
 try{
  await DiscoveryUnifiedAdmission.reconcileDiscoveryMovie(env,tmdbId);
  if(!(await FilmAdmissionUnified.resolveOwners(env,{tmdb:tmdbId})).schemes.tmdb.resolved)return {refused:'film_unresolved'};
 }catch{return {refused:'film_unresolved'};}
 return {filmAdded:ready.filmAdded};
}
// The films of several approved intents admitted by one call (bulk mint). Only an early admission: it records no outcome, and each answer's own execute
// repeats every check, finds the film in the catalogue and keeps the stored `filmAdded`. A movie that is refused or not written here is left to that execute.
async function addFilmAdmitMany(env,list){
 const lease=await acquireOwnerDiscoveryLease(env);
 if(!lease)return;
 try{
  const entries={};
  for(const {requestId,tmdbId,key} of list){
   const {intent}=await DiscoveryAuthority.readIntent(env,requestId);
   if(!intent||intent.state!=='approved'||intent.command?.addFilm!==true||intent.observationKey!==key||String(intent.command.tmdbId)!==tmdbId)continue;
   // Nothing is added for an answer that could no longer be written.
   const stored=await DiscoveryAuthority.readActiveDecision(env,key);
   if(!stored?.observation||stored.decisionHash!==intent.expectedHash)continue;
   const built=await addFilmEntry(env,{tmdbId,key,observation:stored.observation});
   if(built.refused)continue;
   const ready=await addFilmPrepare(env,{intent,tmdbId,key,built:built.entry});
   if(ready.entry)entries['tmdb_'+tmdbId]=ready.entry;
  }
  if(Object.keys(entries).length&&await renewDiscoveryLease(env,lease))await DiscoveryAuthority.upsertAdmissions(env,entries,{lease,ownFilmsOnly:true});
 }finally{await releaseDiscoveryLease(env,lease);}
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
