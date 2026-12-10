// AIR-712 S4, first integration slice (ADR 0229). The ONE canonical work-key contract as a dormant batch planner: for a list of candidate queue ids it answers, per canonical Film, which storage key the
// ordinary prediction work belongs to, or why there is none yet. Rebuild, selection, submit, recovery and diagnostics are meant to ask this function, not to keep a second resolver.
//
// Nothing imports this module: not the Worker, not the runner, not a script. It builds nothing and writes nothing. It composes the delivered pieces and adds no resolver of its own:
//   S2b readPredictionIdentityObservations  canonical Film, authorized spellings, one coherent fact bag per spelling, typed defers;
//   S2c readPredictionCoverage              ratings-link coverage and the D6-A qualification, once per canonical Film;
//   S1  decidePredictionWorkKey             the work key, the other-spelling retry deferrals and the coverage refusals.
// Reads are set-based and chunked inside those readers. The planner itself does no I/O.
//
// INPUT CONTRACT. `queueIds` are the candidates the queue ALREADY admits, in the order the queue admits them: the ids of `allEnrichmentFilms(membership, catalog)` of the rebuild, after the policy
// exclusion and the M1 lid-only deferral that the rebuild applies, never a list the caller re-derived. The planner has no selection rule of its own. For a Film with no holder the work key is the
// first of its spellings in that order (ADR 0229 decision 1: the representative the queue admits today, the other spelling is not queued); tests/prediction-work-plan.mjs proves that against the actual
// `allEnrichmentFilms` of `main`. A Film with exactly one holder takes the holder's key whatever spelling the catalog uses.
//
// ONE COHERENT DECISION PER FILM. The ids are resolved in one batch and grouped by their PROVEN survivor, never by a guessed identity. Every id of a Film must tell the same story: the same authorized
// set, holder and capture generations; an id of the same survivor that is moved, unproven, conflicting or unavailable vetoes the Film (a qualified carrier does not hide it), while an id that is only
// excluded (a retired movie spelling, a TV key, an invalid spelling) is no veto of an independently proven surviving key. Coverage is read once per Film, from the carrier's own identity result, so the
// identity and the coverage that qualify a decision come from the same request. A Film that cannot be proven is neither work nor current, and a deferral never consumes a retry.
//
// TWO MODES. `rebuild` (default) turns candidates into work: the Film's other spellings collapse into the one work item. `request` checks PERSISTED requests (a stored queue, manifest or stage naming a
// key): an id that is not the Film's work key is refused as `not_work_key`, never rerouted onto the work key; its work reappears on the work key at the next rebuild. A qualified plan is not the
// pending set: currentness, `requiredWork`, same-key retry state and recovery are decided later, by the rebuild composition, from `plans`.
//
// REQUEST MODE AND THE REPRESENTATIVE. The persisted requests are NOT the admitted candidates: a stale queue, manifest or stage can name any spelling, in any order, alone or in a subset. So request mode
// never derives the no-holder representative from the requests. It takes `admitted`, the candidates of the CURRENT admission (the same list `rebuild` receives, from the same admission path), and applies
// the rebuild rule to them. A request is accepted only if it IS the work key that rule gives. Without `admitted` a request for a Film that has no holder is refused as `representative_unavailable`
// (fail closed until the rebuild composition supplies the evidence); a Film with exactly one holder needs no representative, its work key is the holder and the order of the requests does not matter. A Film
// with no spelling in `admitted` is refused as `not_admitted`. The planner never copies the admission rule and never infers the representative from the stored list.
//
// `retries` is {spelling: record} (a Map or a plain object) as S1 reads it; the records of other spellings of the Film defer it, the work key's own record is not decided here.

import {readPredictionIdentityObservations} from './prediction-identity-reader.js';
import {readPredictionCoverage} from './prediction-coverage-reader.js';
import {decidePredictionWorkKey} from './prediction-d1.js';

// S2c's own reasons, in S1's coverage vocabulary. Anything it does not name is `unavailable`, never `complete`.
const COVERAGE_REASON={
 partial_seeds:'partial',unresolved_candidate:'unresolved',ratings_held:'held',ratings_moved:'moved',identity_moved:'moved',
 ratings_unreadable:'unreadable',ratings_unavailable:'unreadable',discovery_cap:'unreadable',
};
// A qualified coverage is the exact write the holder state calls for: a first write for a Film with no holder, a unique holder for a Film with one. Any other value of `write`, a missing identity
// result, or an unknown reason is unavailable evidence.
export function coverageCodeOf(item,identity){
 const write=identity?.status==='ready'?(identity.reason==='no_holder'?'first_write':identity.reason==='unique_holder'?'unique_holder':null):null;
 if(write!==null&&item?.commit===false&&item.write===write){
  if(item.read==='complete'&&item.basis==='coverage_complete'&&item.readReason==null)return 'complete';
  if(item.read==='incomplete'&&item.basis==='d6a'&&item.readReason==='seeds_absent')return 'absent_seeds';
 }
 return COVERAGE_REASON[item?.readReason]||'unavailable';
}

// What an id that is not ready tells about a Film: only a PROVEN survivor can veto it. An id that merely names an excluded spelling (a retired movie, a TV key, an invalid spelling) carries no survivor,
// so it speaks for no Film and is no veto of an independently proven surviving key.
const survivorOf=item=>item?.filmId??item?.token?.survivor??null;

// The visible comparison of several holders of one Film (ADR 0229 decision 3). `equivalent` needs every holder to have a verified pointer with the same immutable body hash AND the same lineage
// ancestry: the ordered content hashes of its lineage rows, never the alias-specific storage paths. A different body or a different ancestry is `divergent`. Anything that cannot be compared (a
// fingerprint-only or lineage-only holder, an unverified body, a malformed row) is `unknown`. Ancestry compares the recorded content hashes of the lineage rows, which this read does not re-verify.
// It decides nothing and never names a winner.
const rowsOf=(bag,kind)=>Array.isArray(bag?.[kind])?bag[kind]:null;
function holderDiagnostics(item){
 const bags=Array.isArray(item?.token?.facts)?item.token.facts:null;
 if(!bags)return {holders:null,comparison:'unknown'};
 const holders=[];
 for(const bag of bags){
  const pointer=rowsOf(bag,'pointer'),fingerprint=rowsOf(bag,'fingerprint'),lineage=rowsOf(bag,'lineage');
  if(!pointer||!fingerprint||!lineage)return {holders:null,comparison:'unknown'};
  const classes=[pointer.length?'pointer':null,fingerprint.length?'fingerprint':null,lineage.length?'lineage':null].filter(Boolean);
  if(classes.length)holders.push({spelling:bag.spelling,classes,pointer,lineage});
 }
 const listed=holders.map(holder=>({spelling:holder.spelling,classes:holder.classes}));
 if(holders.length<2)return {holders:listed,comparison:'unknown'};
 const comparable=holders.every(holder=>holder.pointer.length===1&&holder.pointer[0].bodyVerified===true&&typeof holder.pointer[0].contentSha256==='string'&&holder.pointer[0].contentSha256&&holder.lineage.every(row=>typeof row?.contentSha256==='string'&&row.contentSha256&&typeof row.stamp==='string'));
 if(!comparable)return {holders:listed,comparison:'unknown'};
 const bodies=new Set(holders.map(holder=>holder.pointer[0].contentSha256));
 const ancestry=new Set(holders.map(holder=>JSON.stringify(holder.lineage.map(row=>[row.stamp,row.contentSha256]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:a[1]<b[1]?-1:a[1]>b[1]?1:0))));
 return {holders:listed,comparison:bodies.size===1&&ancestry.size===1?'equivalent':'divergent'};
}

// Every ready id of one Film must carry the same observation: the authorized set, the holder and the capture generations. A contradiction fails the Film closed.
const observationOf=item=>JSON.stringify([[...(item.authorized||[])].sort(),item.representative??null,item.token?.generation??null,item.token?.predictionGeneration??null,item.token?.profileGeneration??null,item.token?.queueGeneration??null]);

/**
 * @returns {{results:object[], plans:object[], evidence:object}}
 * `results`: one entry per distinct candidate id in the order given: {queueId, filmId, action:'work'|'defer'|'collapsed', workKey, reason, layer, ...}.
 * `plans`: one entry per canonical Film that is work: {filmId, workKey, queueIds, reason, basis, identity, coverage}, the evidence a later proof is built from.
 */
export async function planPredictionWork(env,queueIds,{retries=null,now=Date.now(),retryBudget=10,mode='rebuild',admitted=null,readers={}}={}){
 // `readers` lets a test hand the planner tampered or synthetic reader results; production callers never pass it and get the delivered readers.
 const readIdentity=readers.identity||readPredictionIdentityObservations,readCoverage=readers.coverage||readPredictionCoverage;
 const asked=[...new Set((Array.isArray(queueIds)?queueIds:[]).filter(id=>typeof id==='string'&&id))];
 const request=mode==='request';
 // In request mode the current admission is read together with the requests, so a Film's spellings are grouped by one proof. The admission order comes first; it decides the representative.
 const admission=request&&Array.isArray(admitted)?[...new Set(admitted.filter(id=>typeof id==='string'&&id))]:null;
 const admittedSet=new Set(admission||[]);
 const ids=request&&admission?[...new Set([...admission,...asked])]:asked;
 if(!asked.length)return {results:[],plans:[],evidence:{identity:null,coverage:null,films:0,queueIds:0,carriers:0}};
 const identity=await readIdentity(env,ids);
 const found=new Map();
 for(let at=0;at<ids.length;at++)found.set(ids[at],identity.results[at]);

 // Group the ready ids by their proven survivor, in the order given.
 const groups=new Map();
 for(const id of ids){
  const item=found.get(id);
  if(item?.status!=='ready'||typeof item.filmId!=='string')continue;
  if(!groups.has(item.filmId))groups.set(item.filmId,[]);
  groups.get(item.filmId).push(id);
 }
 // The ids that are not ready, by the survivor they speak for.
 const unready=new Map();
 for(const id of ids){
  const item=found.get(id);
  if(item?.status==='ready'&&typeof item.filmId==='string')continue;
  const survivor=survivorOf(item);
  if(survivor===null)continue;
  if(!unready.has(survivor))unready.set(survivor,[]);
  unready.get(survivor).push(id);
 }

 // One carrier per Film: the holder's key when the Film has exactly one holder and it is listed, else the first spelling in the order given. A Film whose ids contradict each other, or whose own
 // survivor has a moved, unproven or conflicting id, is refused here, before any coverage is read for it.
 const films=new Map();
 const carriers=[];
 for(const [filmId,members] of groups){
  const first=found.get(members[0]);
  const vetoes=unready.get(filmId)||[];
  const coherent=members.every(id=>observationOf(found.get(id))===observationOf(first));
  if(vetoes.length||!coherent){
   films.set(filmId,{members,refusal:vetoes.length?{reason:found.get(vetoes[0]).reason||'identity_unproven',layer:'identity',source:vetoes[0]}:{reason:'identity_inconsistent',layer:'identity'}});
   continue;
  }
  const holder=first.representative??null;
  if(request){
   // The no-holder representative comes from the CURRENT admission, never from the stored requests. A Film with no holder and no admission evidence is refused, a Film that the current admission does
   // not contain is refused, and a Film with exactly one holder needs neither: its work key is the holder, whatever the order or the subset of the requests.
   const eligible=admission?members.filter(id=>admittedSet.has(id)):members;
   if(admission&&!eligible.length){films.set(filmId,{members,refusal:{reason:'not_admitted',layer:'work_key'}});continue;}
   if(!admission&&holder===null){films.set(filmId,{members,refusal:{reason:'representative_unavailable',layer:'work_key'}});continue;}
   const carrier=holder&&eligible.includes(holder)?holder:eligible[0];
   films.set(filmId,{members,carrier});
   carriers.push(found.get(carrier));
   continue;
  }
  const carrier=holder&&members.includes(holder)?holder:members[0];
  films.set(filmId,{members,carrier});
  carriers.push(found.get(carrier));
 }

 // Coverage, once per Film, from the carrier's own identity result: no per-alias repetition, and the identity and the coverage of a decision are the same request's.
 const covered=new Map();
 const coverage=carriers.length?await readCoverage(env,carriers):{results:[],evidence:null};
 for(let at=0;at<carriers.length;at++)covered.set(carriers[at].queueId,coverage.results[at]);

 const decided=new Map(),plans=[];
 for(const [filmId,film] of films){
  if(film.refusal){decided.set(filmId,{refusal:film.refusal});continue;}
  const item=found.get(film.carrier),cover=covered.get(film.carrier);
  const decision=decidePredictionWorkKey({queueId:film.carrier,authorized:item.authorized,facts:item.facts,coverage:coverageCodeOf(cover,item),retries,now,retryBudget});
  decided.set(filmId,{decision,carrier:film.carrier,members:film.members,cover});
  if(decision.action==='work')plans.push({filmId,workKey:decision.workKey,queueIds:film.members,reason:decision.reason,basis:cover?.basis??null,identity:item,coverage:cover});
 }

 // Only the ids that were asked about are answered; in request mode the admission was read for the representative and is not echoed.
 const results=asked.map(id=>{
  const item=found.get(id);
  if(item?.status!=='ready'||typeof item.filmId!=='string'){
   // An identity defer is typed and visible; a multi-holder Film also shows what it holds.
   const base={queueId:id,filmId:item?.filmId??null,action:'defer',workKey:null,reason:item?.reason||'identity_unproven',layer:'identity'};
   return item?.reason==='multi_holder'?{...base,diagnostics:holderDiagnostics(item)}:base;
  }
  const entry=decided.get(item.filmId);
  if(entry.refusal)return {queueId:id,filmId:item.filmId,action:'defer',workKey:null,reason:entry.refusal.reason,layer:entry.refusal.layer};
  const {decision,carrier,members,cover}=entry;
  if(decision.action!=='work')return {queueId:id,filmId:item.filmId,action:'defer',workKey:null,reason:decision.reason,layer:decision.reason.startsWith('coverage_')?'coverage':'work_key',basis:cover?.basis??null};
  if(request){
   // A persisted request names its key: the work key is accepted, any other spelling is a wrong-key request and is refused, never rerouted.
   if(id===decision.workKey)return {queueId:id,filmId:item.filmId,action:'work',workKey:decision.workKey,reason:decision.reason,layer:'work_key',basis:cover?.basis??null};
   return {queueId:id,filmId:item.filmId,action:'defer',workKey:decision.workKey,reason:'not_work_key',layer:'work_key',basis:cover?.basis??null};
  }
  if(id===carrier)return {queueId:id,filmId:item.filmId,action:'work',workKey:decision.workKey,reason:decision.reason,layer:'work_key',basis:cover?.basis??null};
  // The same Film under another spelling of the list: it is the same work item, never a second one.
  return {queueId:id,filmId:item.filmId,action:'collapsed',workKey:null,reason:'same_film',layer:'work_key',collapsedInto:decision.workKey,members:members.length};
 });
 // In request mode a plan exists only for a Film whose stored request named its work key: `plans` is never a way to route a wrong-key request onto the work key.
 const accepted=request?plans.filter(plan=>asked.includes(plan.workKey)):plans;
 return {results,plans:accepted,evidence:{identity:identity.evidence,coverage:coverage.evidence,films:groups.size,queueIds:asked.length,admitted:admission?admission.length:null,carriers:carriers.length,coverageInputs:coverage.results.length}};
}
