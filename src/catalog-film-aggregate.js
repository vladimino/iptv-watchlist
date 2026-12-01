// AIR-649 (ADR 0216 F1). Projects proved FilmAggregate sections onto the permanent film page.
// History is not migrated here (AIR-651). Credits stay on the canonical 200-per-role page read:
// the display selection is 60 returned in total, directors first, and must not replace either role.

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

function withholdPersonal(next){
 delete next.watched;
 delete next.actualRating;
 next.watchedUnknown=true;
 next.ratingUnknown=true;
}
function withholdPrediction(next){
 delete next.prediction;
 next.predictionUnknown=true;
}
function withholdShows(next){
 delete next.shows;
 delete next.availableNow;
 delete next.availableUntil;
 delete next.nextStart;
 delete next.availability;
 next.showsUnknown=true;
}

function displaySignature(pointer){
 const display=pointer?.display&&typeof pointer.display==='object'&&!Array.isArray(pointer.display)?pointer.display:{};
 return JSON.stringify({
  predictedRating:pointer?.predictedRating??null,
  probability4Plus:display.probability4Plus??null,
  confidence:display.confidence??null,
  confidenceAssessment:display.confidenceAssessment??null,
  fingerprintHash:pointer?.fingerprintHash??null,
  matchSignals:Array.isArray(display.matchSignals)?display.matchSignals:[],
  mainRisk:display.mainRisk??null,
  tasteProfileVersion:pointer?.tasteProfileVersion??null,
  moodIds:Array.isArray(display.moodIds)?display.moodIds:[],
 });
}

// One forecast only when every authorized pointer carries the same display. The freshness marks are the page's own evaluator, passed in by the route.
export function predictionFromPointers(pointers,{profile=null,freshness=null,film=null}={}){
 if(!Array.isArray(pointers)||!pointers.length)return null;
 if(new Set(pointers.map(displaySignature)).size!==1)return undefined;
 if(!profile||typeof freshness?.indexed!=='function')return undefined;
 const pointer=pointers[0];
 const display=pointer.display&&typeof pointer.display==='object'&&!Array.isArray(pointer.display)?pointer.display:{};
 const stored={...display,predictedRating:pointer.predictedRating??display.predictedRating??null,tasteProfileVersion:Number.isInteger(pointer.tasteProfileVersion)?pointer.tasteProfileVersion:null,fingerprintHash:pointer.fingerprintHash??null};
 const item={prediction:stored,fingerprint:film?.fingerprint??null,fingerprintHash:stored.fingerprintHash};
 let verdict=null,current=false;
 try{verdict=freshness.verdictOf?.(item,film)??null;current=!!freshness.indexed(item,film);}catch{return undefined;}
 const prediction={...stored,...(current?{}:{stale:true,staleReason:verdict?.reason||'stale'}),...(verdict?.outcome==='compatible'||verdict?.outcome==='current'?{compatibility:verdict.outcome}:{})};
 return {
  predictedRating:prediction.predictedRating??null,
  probability4Plus:prediction.probability4Plus??null,
  confidence:prediction.confidence??null,
  ...(Object.hasOwn(prediction,'confidenceAssessment')?{confidenceAssessment:prediction.confidenceAssessment,fingerprintHash:prediction.fingerprintHash??null}:{}),
  matchSignals:Array.isArray(prediction.matchSignals)?prediction.matchSignals:[],
  mainRisk:prediction.mainRisk??null,
  moodIds:Array.isArray(film?.fingerprint?.moodIds)?film.fingerprint.moodIds:[],
  tasteProfileVersion:Number.isInteger(prediction.tasteProfileVersion)?prediction.tasteProfileVersion:null,
  ...(prediction.compatibility?{compatibility:prediction.compatibility}:{}),
  ...(prediction.stale?{stale:true,staleReason:prediction.staleReason}:{}),
  storageIds:pointers.map(item=>item.storageId).filter(Boolean),
 };
}

// Proved sections replace the legacy page facts. A section that did not prove a value removes the legacy fact.
// `directors` and `actors` are never replaced. The caller recomputes show phases when `showsFromAggregate` is set
// and uses `aggregateProgrammeRunId` instead of the earlier publication run.
// `options.projectPrediction(pointers)` returns the page forecast, `null` when none is stored, or `undefined` when the pointers do not agree.
export function applyProvedFacts(page,embedded,options={}){
 if(!page||typeof page!=='object')return page;
 const next={...page};
 if(!embedded||(embedded.identity?.verdict!=='found'&&embedded.identity?.verdict!=='redirected')){
  withholdPersonal(next);
  withholdPrediction(next);
  withholdShows(next);
  return next;
 }
 const personal=embedded.personal;
 if(!personal||!personal.fields||personal.status==='unavailable'||personal.status==='unknown')withholdPersonal(next);
 else{
  const watched=personal.fields.watched;
  if(watched?.status==='present'&&(watched.value===true||watched.value===false))next.watched=watched.value;
  else {delete next.watched;next.watchedUnknown=true;}
  const rating=personal.fields.rating;
  if(rating?.status==='present'&&typeof rating.value==='number')next.actualRating=rating.value;
  else if(rating?.status==='absent')next.actualRating=null;
  else {delete next.actualRating;next.ratingUnknown=true;}
 }
 const predictions=embedded.predictions;
 if(predictions?.status==='absent')next.prediction=null;
 else if(predictions?.status==='present'&&Array.isArray(predictions.current)){
  const project=typeof options.projectPrediction==='function'?options.projectPrediction:pointers=>predictionFromPointers(pointers,{profile:options.profile,freshness:options.freshness,film:next});
  const projected=project(predictions.current);
  if(projected)next.prediction=projected;
  else if(projected===null)next.prediction=null;
  else withholdPrediction(next);
 }else withholdPrediction(next);
 const availability=embedded.availability;
 if(availability?.status==='present'&&Array.isArray(availability.current)){
  next.shows=availability.current.map(show=>({channelId:show.channelId??null,channel:show.channel??null,start:show.startMs,end:show.endMs??null,title:show.epgTitle??null}));
  delete next.showsUnknown;
  next.showsFromAggregate=true;
  next.aggregateProgrammeRunId=availability.token?.programmeRunId??null;
 }else withholdShows(next);
 return next;
}

export function withholdUnproved(page){
 if(!page||typeof page!=='object')return page;
 const next={...page};
 withholdPersonal(next);
 withholdPrediction(next);
 withholdShows(next);
 return next;
}
