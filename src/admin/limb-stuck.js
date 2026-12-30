// The two owner reads of the Limb «Застряло» list (ADR 0306), behind the existing Cloudflare Access application. Both write nothing.
//   GET /api/admin/limb/stuck?after=          one bounded window of active observations, the unresolved ones with a plain reason group
//   GET /api/admin/limb/answers               «Мои ответы»: the owner's «Это он» answers that still hold, newest first
//   GET /api/admin/limb/candidates?key=&q=    what the programme says about one observation and TMDB movies to compare with it
// Choosing a candidate is the existing identity confirm and execute pair; these reads only say whether that gate would accept it.
const LIMB_STUCK_WINDOW=1500;
const LIMB_CANDIDATES_MAX=6;
// The same comparisons the card shows as «название», «год», «длина» (public/admin-limb.js).
const LIMB_FORMAT=/(\s*[([](?:v\.?o\.?(?:s\.?(?:e\.?)?)?|hd|uhd|4k|sd|3d|dual)[)\]])+\s*$/i;
const limbFold=text=>String(text||'').replace(LIMB_FORMAT,'').toLowerCase().replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
// ADR 0311 amendment 2: a record whose title, year and length agree with a removed Film is not asked about. A fact either side does not state agrees with nothing.
// Derived at each read and stored nowhere, so «Вернуть в каталог» brings the record back.
async function limbWithoutRemoved(env,entries,known){
 if(typeof FilmRemoval==='undefined'||!entries.some(entry=>entry.row.year&&entry.row.minutes.length))return entries.map(entry=>entry.row);
 const films=new Map();
 for(const film of await FilmRemoval.removedFilmFacts(env)){
  if(!film.year||!film.runtime)continue;
  for(const title of new Set(film.titles.map(limbFold).filter(Boolean)))films.set(title,[...films.get(title)||[],film]);
 }
 const agrees=(row,film)=>Math.abs(row.year-film.year)<=1&&row.minutes.some(minutes=>Math.abs(minutes-film.runtime)<=Math.max(8,film.runtime*.08));
 const hidden=new Set(entries.filter(({row,titles})=>row.year&&titles.some(title=>films.get(limbFold(title))?.some(film=>agrees(row,film)))).map(entry=>entry.row));
 // A record whose confirmed or held id is a film still in the catalogue is that film by its own data: it is asked about.
 const live=await FilmRemoval.liveMovieIds(env,[...new Set([...hidden].flatMap(row=>known.get(row)||[]))]);
 return entries.map(entry=>entry.row).filter(row=>!hidden.has(row)||known.get(row)?.some(id=>live.has(id)));
}
// «Мои ответы» is read whole, so the page searches and unfolds it without another request.
const LIMB_ANSWERS_MAX=2000;
function limbReasonGroup(decision){
 const reason=String(decision.reason||decision.scoring?.reason||'');
 if(decision.status==='ambiguous'||reason.startsWith('ambiguous')||reason==='detail_competing_version')return 'same';
 if(reason==='contradicted_year'||reason==='detail_year_mismatch')return 'year';
 if(reason==='contradicted_runtime'||reason==='detail_runtime_mismatch'||decision.status==='duration_mismatch')return 'runtime';
 // A film the machine found and held back (ADR 0304 and the other policy holds): it waits for a confirmation, it is not lost.
 if(decision.status==='needs_verification'&&(decision.scoring?.acceptedTmdbId!=null||reason.startsWith('new_film_')))return 'held';
 if(reason==='no_exact_title')return 'title';
 return 'other';
}
function limbMinutes(observation){
 return [...new Set([...(Array.isArray(observation.durations)?observation.durations:[]),observation.duration].filter(value=>Number.isFinite(value)&&value>0))].sort((a,b)=>a-b).slice(0,3);
}
// Why an answer would be refused right now, for the line the page shows before anything is pressed: the EPG-priority pause. A Discovery writer at work is not a hold:
// it gives way to the owner (ADR 0317).
const limbHold=facts=>facts?.paused?{kind:'epg'}:null;
// `gate` is the one the list read already took. On a list the line is an extra: a failed read leaves `hold` out and the rows are served; «Проверить» says it failed.
const limbHoldNow=async(env,gate)=>limbHold(await DiscoveryAuthority.readLiveFacts(env,gate));
const limbHoldBeside=(env,gate)=>limbHoldNow(env,gate).catch(()=>undefined);
// The rows marked «не фильм» (ADR 0312) in the same bounded window, each with the hash its undo compares.
async function adminLimbNotFilm(env,url){
 const after=url.searchParams.get('after')||'';
 if(after.length>600)return adminError('invalid_cursor',400);
 const window=await DiscoveryAuthority.readStuckWindow(env,{after,limit:LIMB_STUCK_WINDOW});
 if(!window.handled)return adminError('not_authoritative',409);
 const rows=[];
 for(const {key,observation,decision} of window.items){
  if(!decision.ownerNotFilm||decision.status==='verified')continue;
  rows.push({key,title:observation.title??key,year:observation.year??null,decisionHash:await DiscoveryAuthority.decisionHash(decision)});
 }
 return json({rows,next:window.next,hold:await limbHoldBeside(env,window.gate)});
}
async function adminLimbAnswers(env){
 const read=await DiscoveryAuthority.readOwnerAnswers(env,{limit:LIMB_ANSWERS_MAX});
 if(!read.handled)return adminError('not_authoritative',409);
 const answers=read.rows.map(row=>{
  const observation=row.observation_json?JSON.parse(row.observation_json):null,tmdbId=String(row.tmdb_id);
  return {key:row.observation_key,requestId:row.request_id,tmdbId,at:row.answered_at??null,filmAdded:!!row.film_added,
   title:observation?.rawTitles?.[0]||observation?.title||row.observation_key.split('|')[0],film:read.films.get(tmdbId)||null};
 });
 return json({answers,truncated:read.truncated,hold:await limbHoldBeside(env,read.gate)});
}
async function adminLimbStuck(env,url){
 // «Проверить» on the pause line: the state alone, no window.
 if(url.searchParams.get('state'))return json({hold:await limbHoldNow(env)});
 const after=url.searchParams.get('after')||'';
 if(after.length>600)return adminError('invalid_cursor',400);
 const window=await DiscoveryAuthority.readStuckWindow(env,{after,limit:LIMB_STUCK_WINDOW});
 if(!window.handled)return adminError('not_authoritative',409);
 const entries=[],known=new Map();
 for(const {key,observation,decision} of window.items){
  if(decision.status==='verified'||decision.status==='excluded_nonfilm'||screenedNonfilmReason(observation,decision))continue;
  const row={key,title:observation.title??key,year:observation.year??null,minutes:limbMinutes(observation),group:limbReasonGroup(decision)};
  const ids=[observation.confirmedTmdbId,decision.scoring?.acceptedTmdbId].map(DiscoveryIdentity.identityMovieId).filter(Boolean);
  if(ids.length)known.set(row,ids);
  entries.push({row,titles:[observation.title,...(Array.isArray(observation.rawTitles)?observation.rawTitles:[])].filter(Boolean)});
 }
 const rows=await limbWithoutRemoved(env,entries,known);
 await limbMarkReady(env,new Map(rows.filter(row=>known.has(row)).map(row=>[row,known.get(row)])));
 return json({rows,next:window.next,hold:await limbHoldBeside(env,window.gate)});
}
// An order hint only: a row whose confirmed or held id is a catalogue film can be answered at once. A failed read marks nothing.
async function limbMarkReady(env,known){
 if(!known.size)return;
 try{
  const {films}=await DiscoveryAuthority.readAdmissionsById(env,[...known.values()].flat().flatMap(id=>['tmdb_'+id]));
  for(const [row,ids] of known)if(ids.some(id=>films?.has('tmdb_'+id)))row.ready=true;
 }catch{}
}
// A year typed after the title narrows the search; a title that only looks like it ends in a year is searched whole when that finds nothing.
async function limbSearch(env,query){
 const path=(text,year)=>'search/movie?query='+encodeURIComponent(text)+'&language=ru-RU&include_adult=false&page=1'+(year?'&primary_release_year='+year:'');
 const split=/^(.*\S)\s+\(?((?:19|20)\d\d)\)?$/.exec(query);
 if(split){
  const found=(await tmdbRequest(env,path(split[1],split[2])))?.results;
  if(found?.length)return found;
 }
 return (await tmdbRequest(env,path(query,null)))?.results||[];
}
function limbCandidate(id,movie,hit){
 const source=movie||hit||{},names=list=>(list||[]).map(person=>person.name).filter(Boolean);
 return {tmdbId:id,title:source.title||source.original_title||'',original:source.original_title||null,year:Number(String(source.release_date||'').slice(0,4))||null,
  // 0: the detail was read and TMDB names no length; null: the detail was not read, so nothing is claimed.
  runtime:movie?movie.runtime||0:null,countries:(movie?.production_countries||[]).map(country=>country.iso_3166_1).filter(Boolean).slice(0,4),
  directors:names((movie?.credits?.crew||[]).filter(person=>person.job==='Director')).slice(0,3),cast:names(movie?.credits?.cast).slice(0,4),
  overview:String(source.overview||'').slice(0,400)||null,poster:source.poster_path?'https://image.tmdb.org/t/p/w185'+source.poster_path:null};
}
// A pasted TMDB movie link names one film: it is read by id, not searched as text (a bare number stays a title, «1917»).
const LIMB_TMDB_LINK=/themoviedb\.org\/movie\/([1-9]\d*)/;
async function adminLimbCandidates(env,url){
 const key=drKey(url.searchParams.get('key'));
 const q=(url.searchParams.get('q')||'').trim();
 if(!key||q.length>200)return adminError('invalid_request',400);
 const stored=await DiscoveryAuthority.readActiveDecision(env,key,{channels:true,live:true});
 if(!stored||!stored.decision)return adminError('not_found',404);
 const {observation,decision,decisionHash,live}=stored;
 const hold=limbHold(live);
 const programme={title:observation.rawTitles?.[0]||observation.title||'',year:observation.year??null,minutes:limbMinutes(observation),
  description:observation.description||null,categories:Array.isArray(observation.categories)?observation.categories:[],
  channels:stored.channels};
 const linked=DiscoveryIdentity.identityMovieId(LIMB_TMDB_LINK.exec(q)?.[1]);
 let results;
 try{results=linked?[]:await limbSearch(env,q||observation.title||'');}
 catch{
  const id=decision.status==='verified'?DiscoveryIdentity.identityMovieId(decision.tmdbId):null;
  return json({programme,decisionHash,hold,query:q||observation.title||'',candidates:[],searchFailed:true,...(id?{current:limbCandidate(id,null,null)}:{})});
 }
 const hits=new Map(results.filter(hit=>hit&&DiscoveryIdentity.identityMovieId(hit.id)).map(hit=>[String(hit.id),hit]));
 // With no typed query, the observation's own confirmed id and the scorer's held id come first.
 const own=linked?[linked]:q?[]:[observation.confirmedTmdbId,decision.scoring?.acceptedTmdbId].map(DiscoveryIdentity.identityMovieId).filter(Boolean);
 // What the record is attached to now, for «Не тот фильм»: shown beside the choices, never among them.
 const currentId=decision.status==='verified'?DiscoveryIdentity.identityMovieId(decision.tmdbId):null;
 const all=[...new Set([...own,...hits.keys()])];
 const ids=all.filter(id=>id!==currentId||linked).slice(0,LIMB_CANDIDATES_MAX);
 // The search did find something, and it is only the film attached now: an empty list is not «nothing found».
 const onlyCurrent=!linked&&hits.has(currentId)&&all.every(id=>id===currentId);
 const currentMovie=currentId?await tmdbRequest(env,'movie/'+currentId+'?language=ru-RU&append_to_response=credits').catch(()=>null):null;
 const current=currentId?limbCandidate(currentId,currentMovie,null):null;
 const details=await Promise.all(ids.map(async id=>{try{return await tmdbRequest(env,'movie/'+id+'?language=ru-RU&append_to_response=credits');}catch{return null;}}));
 const admitted=ids.length?await DiscoveryAuthority.readAdmissionsById(env,ids.flatMap(id=>['tmdb_'+id,'tmdb_tv_'+id])):{films:new Map()};
 const removed=typeof FilmRemoval==='undefined'?new Map():await FilmRemoval.removedMovieIds(env,ids);
 const record={year:observation.year??null,confirmedTmdbId:observation.confirmedTmdbId??null,decision};
 const candidates=ids.map((id,index)=>{
  if(!details[index]&&!hits.has(id))return null;
  const film=admitted.films?.get('tmdb_'+id)??admitted.films?.get('tmdb_tv_'+id)??null;
  const gate=DiscoveryIdentity.identityCommand(record,{effect:'assign',tmdbId:id,basis:'preview',manualChoice:true},film);
  // A removed Film is said to be removed, never «not in the catalogue» (ADR 0313 decision 4 refuses the assign either way).
  if(removed.has(id))return {...limbCandidate(id,details[index],hits.get(id)),refusal:'film_removed',removedFilmId:removed.get(id)};
  return {...limbCandidate(id,details[index],hits.get(id)),refusal:gate.ok?null:gate.reason};
 }).filter(Boolean);
 return json({programme,decisionHash,hold,query:q||observation.title||'',candidates,searchFailed:false,...(onlyCurrent?{onlyCurrent}:{}),...(current?{current}:{})});
}
async function adminLimbRoute(request,env,url){
 if(request.method!=='GET')return adminError('method_not_allowed',405);
 if(typeof DiscoveryAuthority==='undefined')return adminError('not_authoritative',409);
 try{
  if(url.pathname==='/api/admin/limb/not-film')return await adminLimbNotFilm(env,url);
  if(url.pathname==='/api/admin/limb/answers')return await adminLimbAnswers(env);
  if(url.pathname==='/api/admin/limb/stuck')return await adminLimbStuck(env,url);
  if(url.pathname==='/api/admin/limb/candidates')return await adminLimbCandidates(env,url);
  return adminError('not_found',404);
 }catch{return adminError('storage_unavailable',503);}
}
