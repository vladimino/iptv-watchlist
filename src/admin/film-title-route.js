// Owner-confirmed preferred Russian title for one Film. POST only. The transition is applyTitleReview;
// this route persists that result in admin/owner-reviews.json with the object's etag as the compare-and-set,
// then reads the object back. A GET never reaches this function. Deploying it writes nothing.
const FILM_TITLE_ACTION='film_title_review';
function filmTitlePrincipal(request,url){
 const assertion=request.headers.get('Cf-Access-Jwt-Assertion');
 const type=request.headers.get('Content-Type')||'';
 return typeof assertion==='string'&&assertion.length>0&&assertion.length<=8192&&request.headers.get('Origin')===url.origin&&request.headers.get('X-IPTV-Admin-Action')===FILM_TITLE_ACTION&&/^application\/json(\s*;|$)/i.test(type);
}
function filmTitleStatus(reason){
 if(reason==='version_conflict'||reason==='request_id_reused'||reason==='illegal_transition')return 409;
 if(reason==='missing_film'||reason==='film_mismatch')return 404;
 return 400;
}
function filmTitleError(result){
 const body={error:result.reason,reason:result.reason};
 for(const key of ['expected','received','field','options','maxLength','modes'])if(result[key]!==undefined)body[key]=result[key];
 return body;
}
function filmTitleStored(doc,storedId,requestId,version,applied){
 const slice=doc&&doc.films&&doc.films[storedId];
 const review=(slice&&slice.titleReviews||[]).find(item=>item&&item.requestId===requestId);
 if(!(review&&review.version&&review.version.after===version))return false;
 const replaced=applied&&applied.review&&applied.review.replaces;
 if(replaced&&((slice.aliases||[]).some(alias=>alias&&alias.value===replaced)||slice.localization?.value===replaced))return false;
 if(applied&&applied.review&&applied.review.effect==='alias_added'){
  const value=applied.review.to&&applied.review.to.value;
  return (slice.aliases||[]).some(alias=>alias&&alias.value===value);
 }
 if(applied&&applied.review&&applied.review.effect==='alias_removed')return !(slice.aliases||[]).some(alias=>alias&&alias.value===applied.review.to.value)&&slice.localization?.value!==applied.review.to.value;
 return true;
}
async function filmTitlePersist(env,snapshot,next){
 if(typeof OwnerReview!=='undefined'&&typeof OwnerReview.commit==='function'){
  const committed=await OwnerReview.commit(env,{expectedRevision:snapshot.tuple.reviewsVersion||null,document:next});
  if(committed)return committed;
 }
 const etag=snapshot.tuple.reviewsVersion||null;
 const saved=await env.BUCKET.put(OWNER_REVIEWS_KEY,JSON.stringify(next),{onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'}});
 if(saved===null)return {ok:false,reason:'version_conflict',legacy:true};
 return {ok:true,legacy:true};
}
async function filmTitleReviewRoute(request,env,url){
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(!filmTitlePrincipal(request,url))return json({error:'forbidden',reason:'forbidden'},403);
 const marker='/title-review';
 let storedId=url.pathname.slice('/api/admin/films/'.length);
 if(!storedId.endsWith(marker))return adminError('not_found',404);
 storedId=storedId.slice(0,-marker.length);
 try{storedId=decodeURIComponent(storedId);}catch{return adminError('not_found',404);}
 if(!storedId||storedId.length>ADMIN_ID_MAX||storedId.includes('/'))return adminError('not_found',404);
 const text=await request.text();
 if(text.length>8192)return json({error:'invalid_command',reason:'invalid_command'},400);
 let command;try{command=JSON.parse(text);}catch{return json({error:'invalid_command',reason:'invalid_command'},400);}
 if(!command||typeof command!=='object'||Array.isArray(command))return json({error:'invalid_command',reason:'invalid_command'},400);
 return filmTitleApply(env,storedId,command);
}
// AIR-1090: the writer behind the route and admin_execute. The caller has authorized the owner and resolved the stored member key.
async function filmTitleApply(env,storedId,command){
 const bucket=env.BUCKET;
 for(let attempt=0;attempt<2;attempt++){
  let subject;
  try{subject=await adminReviewSubject(env,{storedId});}
  catch(error){return error?.code==='programme_unavailable'||error?.code==='published_epg_unavailable'?adminError('programme_unavailable',503):adminError('storage_unavailable',503);}
  // AIR-1027: allowed only when exactly one member of the current published run maps to the Film.
  if(subject.state==='ambiguous')return json({error:'ambiguous_review_subject',reason:'ambiguous_review_subject'},409);
  if(subject.state!=='member')return json({error:'not_found',reason:'missing_film'},404);
  const film=subject.record,snapshot={reviews:subject.reviews,tuple:{reviewsVersion:subject.reviews.present?subject.reviews.version:null}};
  const applied=applyTitleReview(film,{...command,filmId:command.filmId},new Date().toISOString());
  if(!applied.ok)return json(filmTitleError(applied),filmTitleStatus(applied.reason));
  if(!applied.changed){const body={ok:true,changed:false,idempotent:!!applied.idempotent,version:applied.version,readback:true,titleReview:titleReviewState(applied.film)};if(applied.reason)body.reason=applied.reason;return json(body);}
  const doc=ownerReviewsNormalize(snapshot.reviews&&snapshot.reviews.body);
  if(!doc)return json({error:'storage_unavailable',reason:'overlay_invalid'},503);
  const next=ownerReviewsWithFilm(doc,storedId,ownerFilmSlice(applied.film));
  const persisted=await filmTitlePersist(env,snapshot,next);
  if(!persisted.ok){
   if(persisted.reason==='owner_review_too_large')return json({error:'owner_review_too_large',reason:'owner_review_too_large',recovery:'The stored history was not changed. The document exceeds one storage batch.'},413);
   if(persisted.reason==='commit_unknown'||persisted.reason==='readback_failed'||persisted.reason==='writes_held'||persisted.reason==='owner_review_unavailable'||persisted.reason==='overlay_invalid')return json({error:'storage_unavailable',reason:persisted.reason},503);
   continue;
  }
  let normalized;
  if(persisted.legacy){
   const back=await bucket.get(OWNER_REVIEWS_KEY);
   let stored=null;try{stored=back?await back.json():null;}catch{stored=null;}
   normalized=ownerReviewsNormalize(stored);
  }else{
   const read=typeof OwnerReview==='undefined'?null:await OwnerReview.readBack(env);
   if(read?.unavailable)return json({error:'storage_unavailable',reason:'readback_failed'},503);
   if(read?.body)normalized=ownerReviewsNormalize(read.body);
   else{
    const back=await bucket.get(OWNER_REVIEWS_KEY);
    let stored=null;try{stored=back?await back.json():null;}catch{stored=null;}
    normalized=ownerReviewsNormalize(stored);
   }
  }
  if(!filmTitleStored(normalized,storedId,command.requestId,applied.version,applied))return json({error:'storage_unavailable',reason:'readback_failed'},503);
  return json({ok:true,changed:true,idempotent:false,version:applied.version,readback:true,titleReview:titleReviewState(applied.film)});
 }
 return json({error:'version_conflict',reason:'version_conflict'},409);
}
