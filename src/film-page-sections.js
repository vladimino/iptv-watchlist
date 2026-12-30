// AIR-649 (ADR 0243 decision 5, states of ADR 0216): the opt-in domain sections of the typed Film read, `GET /api/catalog/film-id/<segment>?sections=watchlist,availability,personal,predictions,rarity`.
//
// One Film is one keyed read. The segment is already resolved to the surviving `film.id` (src/film-aggregate-resolver.js); everything the sections need is then ONE D1 batch, that is one transaction and one
// round trip: the identity fence of that resolution, and per requested domain its own statement with its authority marker inside. So no section needs a before/after read of its own: the markers, the rows and
// the identity are the same snapshot. The one closing check left outside the batch is the Predictions route seam (`still()`): the route is a code seam without a D1 row today, and this module must not guess it.
//
// The SQL and the meaning of a row belong to the domain (`film…Statement` and its pure row function in watchlist-d1, availability-reader, personal-aggregate, prediction-d1, film-prediction-repository and
// prediction-recovery-intent). This module only batches, assembles and types a failure:
//  - the batch failed, or the identity moved: the whole answer is `unavailable` (503). There is no saved copy, no mirror and no second attempt.
//  - a domain is closed, held or malformed: only its section is `unavailable`, HTTP stays 200, and one bounded log line names it without an id.
// Availability is the shared by-film reader over `film.id` (ADR 0248, src/availability-reader.js), with the ADR 0267 carry-over; no storage key finds a show.
// Storage keys of the Predictions section (a Letterboxd id, `tmdb_<n>`) come from the resolver's authorized claims, which the identity statement of the same batch proves again; they are not re-derived with a second join over
// `film_external_id`, because retirement, redirect and ledger rules decide which claim is authorized. It reads no R2, no document, no ratings evidence, and writes nothing.
import {database,readBatch} from './film-person-authority.js';
import {identityFenceStatement} from './film-aggregate-resolver.js';
import {aliases} from './film-aggregate.js';
import {filmMembershipStatement,filmMembershipSection} from './watchlist-d1.js';
import {availabilityOfResolution} from './availability-reader.js';
import {personalFilmStatement,personalFilmSection} from './personal-aggregate.js';
import {filmPredictionHeadStatement,filmPredictionRowsStatement,filmPredictionHead,filmPredictionItems} from './prediction-d1.js';
import {filmOverlayStatement,filmOverlayOf} from './prediction-recovery-intent.js';
import {filmViewStatements,viewFactsOfRows} from './film-prediction-repository.js';
import {viewEntryOf} from './prediction-view-reader.js';

export const FILM_PAGE_SECTIONS=Object.freeze(['watchlist','availability','personal','predictions']);
// AIR-1272: opt-in beside the four of the page; not part of "all sections", so the page's own read is unchanged.
export const FILM_PAGE_EXTRA_SECTIONS=Object.freeze(['rarity']);
const ACCEPTED=[...FILM_PAGE_SECTIONS,...FILM_PAGE_EXTRA_SECTIONS];
// The measured maximum: identity, watchlist, availability, personal and three prediction statements on either route. It counts statements of the one batch, whatever the redirect chain cost the resolver before.
export const FILM_PAGE_STATEMENTS=7;
// The most showings the availability section serves.
export const FILM_PAGE_SHOWS_MAX=100;
const CODE=/^[a-z][a-z0-9_]{1,63}$/;
const codeOf=(error,fallback)=>CODE.test(String(error?.code??''))?error.code:fallback;

// The `sections` query: null when absent, the requested names in their fixed order, or {invalid:true} for an empty list or an unknown name.
export function parseFilmPageSections(searchParams){
 if(!searchParams.has('sections'))return null;
 const names=searchParams.getAll('sections').join(',').split(',');
 if(names.some(name=>!ACCEPTED.includes(name)))return {invalid:true};
 return {names:ACCEPTED.filter(name=>names.includes(name))};
}

// The stored keys in the precedence of the permanent page: the `tmdb_<n>` keys first (ascending), then the Letterboxd ids. The first key that holds a prediction supplies it with its own fingerprint.
const predictionKeys=set=>[...set.movies].sort((a,b)=>Number(a)-Number(b)).map(movie=>'tmdb_'+movie).concat([...set.lids].sort());

const refused={
 watchlist:reason=>({state:'unavailable',member:'unknown',reason}),
 availability:reason=>({state:'unavailable',coverage:null,programmeRunId:null,generation:null,shows:null,lifecycle:null,reason}),
 personal:reason=>({state:'unavailable',watched:{state:'unknown'},rating:{state:'unknown'},coverage:{state:'unavailable',reason},reason}),
 predictions:(reason,route='unknown')=>({state:'unavailable',route,prediction:null,fingerprint:null,freshness:{state:'unknown',reason},reason}),
 rarity:reason=>({state:'unavailable',status:'unknown',reason}),
};

// The rows of the reader in the page's layout and under the page's rules. `incomplete` coverage is `partial`: the known showings stay, and an empty list then proves nothing.
function availabilitySection(row,statement,resolution,set,{runtime,now,present}){
 const answer=statement.read(row,now);
 if(answer.status==='unavailable')return refused.availability(answer.reason==='published_marker_invalid'?'published_epg_unavailable':answer.reason);
 const {film,marker}=answer;
 const list=present.shows(film.shows.map(show=>({channelId:show.channelId,channel:show.channel,start:show.startMs,end:show.endMs}))),{shows,...lifecycle}=present.lifecycle(list,runtime,now),next=shows.find(show=>show.start>now);
 const carried=film.shows.find(show=>show.programmeRunId!==marker.programmeRunId);
 // The records behind the showings served, for the owner's «Не тот фильм»: from the rows already read.
 const served=new Set(shows.map(show=>show.channelId+':'+show.start)),records=[...new Set(film.shows.filter(show=>show.record&&served.has(show.channelId+':'+show.startMs)).map(show=>show.record))];
 const base={...(records.length?{records}:{}),coverage:film.coverage,...(film.partial?{coverageReasons:film.reasons}:{}),programmeRunId:marker.programmeRunId,generation:marker.generation,...(carried?{carryRunId:carried.programmeRunId}:{}),shows,lifecycle:{...lifecycle,nextStart:next?next.start:null}};
 // A Film without a movie id or Letterboxd id cannot own a referenced row: nothing is known, which is not "no showings".
 if(!resolution.authorized.letterboxd_lid.length&&!resolution.authorized.tmdb_movie.length)return {state:'unknown',...base,lifecycle:null,reason:'no_verified_alias'};
 if(film.reasons.includes('cap_exhausted'))return {state:'partial',...base,reason:'shows_limit'};
 if(set.overflow)return {state:'partial',...base,reason:'alias_overflow'};
 if(film.partial)return {state:'partial',...base,reason:film.reasons[0]};
 return {state:'present',...base,...(shows.length?{}:{reason:'no_known_shows'})};
}

// The one freshness rule of the domain (`predictionFreshnessWith`), over facts of this batch. Anything it cannot decide is `unknown` with its reason; it never hides the prediction.
async function freshnessOf(item,filmKey,{head,overlay,genres,present}){
 if(!head.profile)return {state:'unknown',reason:head.problem};
 let recovery;
 try{recovery=await overlay();}
 catch(error){return {state:'unknown',reason:codeOf(error,'recovery_unavailable')};}
 try{
  const rule=await present.freshness(recovery,head.profile),verdict=rule.verdictOf(item,{id:filmKey,genres:genres??undefined});
  if(recovery.deniesPrediction(filmKey,item.prediction))return {state:'stale',reason:'recovery_requested'};
  if(recovery.materiallyStale?.(filmKey,item.prediction))return {state:'stale',reason:'material_input_changed'};
  // An exact match needs no genres; a selective verdict does, and without them the rule fails closed, which would be a guess here.
  if(genres==null&&verdict.outcome!=='current')return {state:'unknown',reason:'genres_unavailable'};
  return {state:verdict.outcome,...(verdict.outcome==='current'?{}:{reason:verdict.reason||verdict.outcome})};
 }catch(error){return {state:'unknown',reason:codeOf(error,'freshness_unavailable')};}
}

const outcomeOf=prediction=>[prediction.predictedRating??null,prediction.probability4Plus??null,prediction.confidence??null];

async function legacyPredictions(rows,overlayRow,set,context){
 const {head,present}=context;
 if(!head.authoritative)return refused.predictions(head.problem,'legacy');
 const items=filmPredictionItems(rows,present.moodFacet),holders=items.filter(({item})=>item.prediction);
 // The fold of the permanent page over the keys in their precedence: the first holder's prediction with that holder's fingerprint.
 const item=items.map(entry=>entry.item).reduce((merged,next)=>present.mergedItem(merged,next),undefined);
 const view=present.prediction(item),base={route:'legacy',...view};
 if(!holders.length)return {state:'unknown',...base,freshness:{state:'unknown',reason:'no_prediction'},reason:!items.length?'no_verified_alias':set.overflow?'alias_overflow':'no_stored_prediction'};
 const shown=holders[0],freshness=await freshnessOf(item,shown.storageId,{...context,overlay:async()=>filmOverlayOf(overlayRow)});
 if(holders.length===1)return {state:set.overflow?'partial':'present',...base,freshness,...(set.overflow?{reason:'alias_overflow'}:{})};
 const differ=holders.some(({item:other})=>JSON.stringify(outcomeOf(other.prediction))!==JSON.stringify(outcomeOf(shown.item.prediction)));
 const candidates=holders.map(({storageId,item:{prediction}})=>({storageId,predictedRating:prediction.predictedRating??null,probability4Plus:prediction.probability4Plus??null,confidence:prediction.confidence??null,shown:storageId===shown.storageId}));
 return {state:'partial',...base,freshness,candidates,reason:differ?'candidates_differ':'uniqueness_unproved'};
}

async function filmIdPredictions(filmId,pointerRow,generationRow,set,scope,context){
 const {present}=context,facts=viewFactsOfRows(filmId,pointerRow,generationRow);
 if(facts.state==='unknown')return refused.predictions(facts.reason,'film_id');
 // An imported payload keeps the spelling it was stored under; it is this Film's only when that spelling is one of the claims this batch proves.
 if(facts.payloadFilmSpelling&&!set.storageIds.includes(facts.payloadFilmSpelling))return refused.predictions('payload_film','film_id');
 const item=viewEntryOf(facts,present.moodFacet)??undefined,base={route:'film_id',...present.prediction(item)};
 const fingerprintLost=facts.fingerprintState==='unknown'?{reason:facts.fingerprintReason}:{};
 if(facts.state!=='present')return {state:facts.state,...base,freshness:{state:'unknown',reason:facts.state==='conflict'?'prediction_conflict':'no_prediction'},...fingerprintLost,...(facts.reason?{reason:facts.reason}:{})};
 if(facts.fingerprintState==='unknown')return {state:'partial',...base,freshness:{state:'unknown',reason:'fingerprint_unproved'},...fingerprintLost};
 scope.adopt(filmId,facts);
 return {state:'present',...base,freshness:await freshnessOf(item,filmId,{...context,overlay:()=>scope.recovery()})};
}

// The requested sections of one resolved Film. `present` holds the Worker's own page rules (dedupe, lifecycle, merge, layout, freshness) and `selectPredictions` its route seam.
// -> {ok:true, sections} | {ok:false, reason, cause?} (the whole answer is a 503). `cause` is for the log only.
export async function readFilmPageSections(env,resolution,names,{metadata=null,now=Date.now(),present,selectPredictions}){
 const {filmId}=resolution,set=aliases(resolution),keys=predictionKeys(set);
 const fence=identityFenceStatement(resolution);
 if(!fence)return {ok:false,reason:'canonical_read_unavailable'};
 const shows=names.includes('availability')?availabilityOfResolution(resolution,{perFilmMax:FILM_PAGE_SHOWS_MAX,carry:true}):null;
 let scope=null,routeProblem=null;
 if(names.includes('predictions')){try{scope=await selectPredictions(env);}catch(error){routeProblem=codeOf(error,'prediction_view_route_unreadable');}}
 const plan={
  watchlist:()=>[filmMembershipStatement(filmId)],
  availability:()=>[[shows.sql,shows.params]],
  personal:()=>[personalFilmStatement(filmId)],
  // AIR-1272: its own keyed reads after the batch (src/airing-rarity-read.js), so the batch and its statement budget are unchanged.
  rarity:()=>[],
  predictions:()=>routeProblem?[]:[filmPredictionHeadStatement(),...(scope.legacy?[filmPredictionRowsStatement(keys),filmOverlayStatement(keys,now)]:filmViewStatements(filmId))],
 };
 const statements=[[fence.sql,fence.params]],at={};
 for(const name of names){const own=plan[name]();at[name]=[statements.length,own.length];statements.push(...own);}
 if(statements.length>FILM_PAGE_STATEMENTS)return {ok:false,reason:'budget_exceeded'};
 let answers;
 try{answers=await readBatch(database(env),statements.map(([sql,params])=>[sql,params,'many']));}
 catch(error){return {ok:false,reason:'film_page_read_unavailable',cause:error};}
 const identity=fence.check(answers[0]);
 if(!identity.ok)return {ok:false,reason:identity.reason};
 const resolved=metadata?.state==='resolved',runtime=resolved?metadata.runtime:null,genres=resolved&&Array.isArray(metadata.genres)?metadata.genres:null;
 const read={
  rarity:async()=>present.rarity?present.rarity(env,filmId,{nowMs:now}):refused.rarity('rarity_unloaded'),
  watchlist:([rows])=>filmMembershipSection(rows[0]),
  availability:([rows])=>availabilitySection(rows[0],shows,resolution,set,{runtime,now,present}),
  personal:([rows])=>personalFilmSection(filmId,rows[0]),
  predictions:async([headRows,first,second])=>{
   if(routeProblem)return refused.predictions(routeProblem);
   const context={head:filmPredictionHead(headRows[0]),genres,present};
   const section=scope.legacy?await legacyPredictions(first,second[0],set,context):await filmIdPredictions(filmId,first[0],second[0],set,scope,context);
   try{await scope.still();}catch(error){return refused.predictions(codeOf(error,'prediction_view_route_unreadable'),section.route);}
   return section;
  },
 };
 const sections={};
 for(const name of names){
  const [from,count]=at[name];
  let section;
  try{section=await read[name](answers.slice(from,from+count));}
  catch(error){section=refused[name](codeOf(error,name+'_malformed'));}
  if(section.state==='unavailable'&&name!=='rarity')logRefused(name,section.reason);
  sections[name]=section;
 }
 return {ok:true,sections};
}
function logRefused(section,reason){
 try{console.log(JSON.stringify({event:'film_section_refused',section,state:'unavailable',reason:CODE.test(String(reason))?reason:null}));}catch{/* a log line is never part of the answer */}
}
