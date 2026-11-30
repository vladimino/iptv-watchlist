// AIR-649 (ADR 0216 F1). The permanent film page embeds the activated FilmAggregate sections.
// History is not migrated here (AIR-651). Credits stay on the canonical 200-per-role page read:
// the aggregate display selection is 60 returned in total, directors first, and must not replace either role's top ten.

const SECTIONS=['display','watchlist','availability','personal','predictions'];

export function embedAggregate(body){
 if(!body||body.contract!=='film-aggregate/v1'||!body.identity||typeof body.identity!=='object')return null;
 const identity={verdict:body.identity.verdict??null};
 if(body.identity.reason)identity.reason=body.identity.reason;
 if(body.identity.permalink)identity.permalink=body.identity.permalink;
 const out={contract:body.contract,identity};
 if(identity.verdict==='found'||identity.verdict==='redirected'){
  for(const name of SECTIONS)if(body[name])out[name]=body[name];
 }
 return out;
}

// A proved value is copied onto the page. unknown, partial, unavailable and conflict are not a false, a zero or an empty list.
export function applyProvedFacts(page,embedded){
 if(!page||typeof page!=='object'||!embedded)return page;
 const verdict=embedded.identity?.verdict;
 if(verdict!=='found'&&verdict!=='redirected')return page;
 const next={...page};
 const watched=embedded.personal?.fields?.watched;
 if(watched){
  if(watched.status==='present'&&(watched.value===true||watched.value===false))next.watched=watched.value;
  else delete next.watched;
 }
 const rating=embedded.personal?.fields?.rating;
 if(rating){
  if(rating.status==='present'&&typeof rating.value==='number')next.actualRating=rating.value;
  else if(rating.status==='absent')next.actualRating=null;
  else delete next.actualRating;
 }
 const predictions=embedded.predictions;
 if(predictions&&predictions.status!=='present'){
  if(predictions.status==='absent')next.prediction=null;
  else delete next.prediction;
 }
 const availability=embedded.availability;
 if(availability&&availability.status!=='present'){
  delete next.shows;
  next.showsUnknown=true;
 }else if(availability?.status==='present'&&Array.isArray(availability.current)&&availability.current.length===0){
  next.shows=[];
  delete next.showsUnknown;
 }
 return next;
}
