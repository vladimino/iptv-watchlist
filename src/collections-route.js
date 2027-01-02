// ADR 0321 decision 7 (AIR-1260): /api/collections, owner only. The Worker verifies the Access JWT and the owner itself (src/admin/identity-owner-action.js) before any read or write.
// GET and HEAD write nothing (ADR 0107). POST is one command of src/collections-api.js.
const COLLECTIONS_ACTION='collections';
const COLLECTIONS_BODY_MAX=1048576;
const collectionsDeps=()=>({origin:'site',readMovie:collectionsReadMovie});
// The facts of the read model that need the Worker's own readers: the «Прогноз» filter uses the reader of the Person page.
const collectionsReadDeps=()=>({predictionRatings:(env,filmIds)=>personPageRatings(env,filmIds)});
const collectionsReadMovie=(env,tmdb)=>tmdbRequest(env,'movie/'+tmdb+'?language=ru-RU&append_to_response=translations,keywords');
// AIR-1264: TMDB movies to match a waiting import item with, by «Лимб»'s own search and card facts (src/admin/limb-stuck.js), each said to be in the catalogue or not. Writes nothing.
async function collectionsCandidates(env,{importKey,itemKey,q}){
 const item=await CollectionsApi.readOpenItem(env,{importKey,itemKey});
 const typed=String(q||'').trim().slice(0,200),query=typed||item.title||'';
 const linked=DiscoveryIdentity.identityMovieId(LIMB_TMDB_LINK.exec(typed)?.[1]);
 let results=[];
 try{if(!linked&&query)results=await limbSearch(env,query);}
 catch{return {query,candidates:[],searchFailed:true};}
 const hits=new Map(results.filter(hit=>hit&&DiscoveryIdentity.identityMovieId(hit.id)).map(hit=>[String(hit.id),hit]));
 // With no typed query the id the source supplied comes first.
 const own=linked?[linked]:typed||!item.tmdbId?[]:[item.tmdbId];
 const ids=[...new Set([...own,...hits.keys()])].slice(0,LIMB_CANDIDATES_MAX);
 const details=await Promise.all(ids.map(async id=>{try{return await tmdbRequest(env,'movie/'+id+'?language=ru-RU&append_to_response=credits');}catch{return null;}}));
 const films=await CollectionsApi.readTmdbFilms(env,ids);
 return {query,searchFailed:false,candidates:ids.map((id,index)=>details[index]||hits.has(id)?{...limbCandidate(id,details[index],hits.get(id)),filmId:films.get(id)?.filmId??null,removed:films.get(id)?.removed===true}:null).filter(Boolean)};
}
// The page address of a collection by its canonical id is replaced with its number (migration 0129). Before the apply, or unread, the shell is served as it is.
async function collectionDocumentLocation(env,segment,url){
 try{
  const id=decodeURIComponent(segment);
  if(!id.startsWith('collection:'))return null;
  const number=(await CollectionsApi.readNumbers(env,[id])).get(id);
  return number?'/collections/'+number+url.search:null;
 }catch{return null;}
}
async function collectionsRoute(request,env,url){
 const refuse=(error,status)=>json({error},status);
 const read=request.method==='GET'||request.method==='HEAD';
 if(!read&&request.method!=='POST')return refuse('method_not_allowed',405);
 if(!read){
  if(url.pathname!=='/api/collections')return refuse('method_not_allowed',405);
  if(request.headers.get('Origin')!==url.origin)return refuse('origin_not_allowed',403);
  if(request.headers.get('X-IPTV-Admin-Action')!==COLLECTIONS_ACTION)return refuse('action_not_allowed',403);
  if(!/^application\/json(\s*;|$)/i.test(request.headers.get('Content-Type')||''))return refuse('unsupported_media_type',415);
 }
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return refuse(access.code,access.status);
 let answer;
 if(read){
  const query=Object.fromEntries(url.searchParams),rest=url.pathname.slice('/api/collections'.length).split('/').filter(Boolean);
  for(const key of ['genre','country'])if(url.searchParams.getAll(key).length>1)query[key]=url.searchParams.getAll(key);
  let parts;try{parts=rest.map(decodeURIComponent);}catch{return refuse('not_found',404);}
  const work=parts.length===1&&parts[0]==='selection'?()=>CollectionsApi.readSelected(env,{collectionIds:url.searchParams.getAll('collection'),facet:url.searchParams.get('facet')==='1'})
   :parts.length===1&&parts[0]==='film'?()=>CollectionsApi.readFilm(env,query)
   :parts.length===1&&parts[0]==='standing'?()=>CollectionsApi.readStandingOf(env,{collectionId:query.collectionId,filmIds:url.searchParams.getAll('film')})
   :!parts.length?()=>CollectionsApi.readOverview(env,query,collectionsReadDeps())
   :parts.length===1&&parts[0]==='limits'?()=>CollectionsApi.readLimits(env)
   :parts.length===1&&parts[0]==='exclusions'?()=>query.detail==='1'?CollectionsApi.readBoard(env,query):CollectionsApi.readExcluded(env,query)
   :parts.length===1&&parts[0]==='candidates'?()=>collectionsCandidates(env,query)
   :parts.length===1&&parts[0]==='unsettled'?()=>CollectionsApi.readOpenItems(env,query)
   :parts.length===1?async()=>CollectionsApi.readOne(env,{...query,id:await CollectionsApi.collectionIdAt(env,parts[0])},collectionsReadDeps())
   :parts.length===2&&parts[0]==='imports'?()=>CollectionsApi.readImportReport(env,{...query,importKey:parts[1]})
   :null;
  if(!work)return refuse('not_found',404);
  answer=await CollectionsApi.collectionAnswer(work);
 }else{
  const text=await request.text();
  if(text.length>COLLECTIONS_BODY_MAX)return refuse('body_too_large',413);
  let body;try{body=JSON.parse(text);}catch{return refuse('invalid_json',400);}
  answer=await CollectionsApi.collectionAnswer(()=>CollectionsApi.runCollectionCommand(env,body,collectionsDeps()));
 }
 if(request.method==='HEAD')return new Response(null,{status:answer.status,headers:{'Cache-Control':'no-store'}});
 return json(answer.body,answer.status);
}
