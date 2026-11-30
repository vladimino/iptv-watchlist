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
 next.factsUnproved=true;
}
function withholdPrediction(next){
 delete next.prediction;
 next.factsUnproved=true;
}
function withholdShows(next){
 delete next.shows;
 delete next.availableNow;
 delete next.availableUntil;
 delete next.nextStart;
 delete next.availability;
 next.showsUnknown=true;
 next.factsUnproved=true;
}

function predictionFromPointer(pointer){
 const display=pointer?.display&&typeof pointer.display==='object'&&!Array.isArray(pointer.display)?pointer.display:{};
 return {
  predictedRating:pointer?.predictedRating??null,
  probability4Plus:display.probability4Plus??null,
  confidence:display.confidence??null,
  ...(display.confidenceAssessment?{confidenceAssessment:display.confidenceAssessment,fingerprintHash:pointer?.fingerprintHash??null}:{}),
  matchSignals:Array.isArray(display.matchSignals)?display.matchSignals:[],
  mainRisk:display.mainRisk??null,
  moodIds:Array.isArray(display.moodIds)?display.moodIds:[],
  tasteProfileVersion:Number.isInteger(pointer?.tasteProfileVersion)?pointer.tasteProfileVersion:null,
  storageIds:[pointer?.storageId].filter(Boolean),
 };
}

// Proved sections replace the legacy page facts. A section that did not prove a value removes the legacy fact.
// `directors` and `actors` are never replaced. The caller recomputes show phases when `showsFromAggregate` is set
// and uses `aggregateProgrammeRunId` instead of the earlier publication run.
export function applyProvedFacts(page,embedded){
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
  else {delete next.watched;next.factsUnproved=true;}
  const rating=personal.fields.rating;
  if(rating?.status==='present'&&typeof rating.value==='number')next.actualRating=rating.value;
  else if(rating?.status==='absent')next.actualRating=null;
  else {delete next.actualRating;next.factsUnproved=true;}
 }
 const predictions=embedded.predictions;
 if(predictions?.status==='absent')next.prediction=null;
 else if(predictions?.status==='present'&&Array.isArray(predictions.current)&&predictions.current.length&&new Set(predictions.current.map(item=>JSON.stringify(item.predictedRating))).size===1){
  const prediction=predictionFromPointer(predictions.current[0]);
  prediction.storageIds=predictions.current.map(item=>item.storageId).filter(Boolean);
  next.prediction=prediction;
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
