// AIR-712 S4, first integration slice (ADR 0229). The ONE canonical work-key contract as a dormant batch planner: for a list of queue ids it answers, per canonical Film, which storage key the
// ordinary prediction work belongs to, or why there is none yet. Rebuild, selection, submit, recovery and diagnostics are meant to ask this function, not to keep a second resolver.
//
// Nothing imports this module: not the Worker, not the runner, not a script. It builds nothing and writes nothing. It composes the delivered pieces and adds no resolver of its own:
//   S2b readPredictionIdentityObservations  canonical Film, authorized spellings, one coherent fact bag per spelling, typed defers;
//   S2c readPredictionCoverage              ratings-link coverage and the D6-A qualification, in the same bounded batch;
//   S1  decidePredictionWorkKey             the work key, the other-spelling retry deferrals and the coverage refusals.
// Reads are set-based and chunked inside those readers (no per-Film statement, no per-Film aggregate, the link document once). The planner itself does no I/O.
//
// Per Film, one decision. The Films that present several spellings in the same list (a lid and `tmdb_<n>`, several lids) collapse into ONE work item: the holder's key when the Film has exactly
// one holder, otherwise the first of its spellings in the order given. The others are returned as `collapsed` and never as work, so one Film is selected once. Every defer is typed and visible:
// a Film that cannot be proven (multi-holder, unproven body, partial, held, moved, conflicting or unavailable evidence) is neither work nor current. A deferral never consumes a retry.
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
export function coverageCodeOf(item){
 if(item?.read==='complete'&&item.basis==='coverage_complete'&&item.write!=='none')return 'complete';
 if(item?.read==='incomplete'&&item.basis==='d6a'&&item.readReason==='seeds_absent'&&item.write!=='none')return 'absent_seeds';
 return COVERAGE_REASON[item?.readReason]||'unavailable';
}

// The visible comparison of several holders of one Film: same pointer body on every spelling is `equivalent`, different bodies `divergent`, anything else (a fingerprint or a lineage row) `unknown`.
// It decides nothing; the Film stays deferred (a later decision owns consolidation).
function holderDiagnostics(item){
 const bags=Array.isArray(item?.token?.facts)?item.token.facts:null;
 if(!bags)return {holders:null,comparison:'unknown'};
 const holders=bags.filter(bag=>bag&&['pointer','fingerprint','lineage'].some(kind=>Array.isArray(bag[kind])&&bag[kind].length)).map(bag=>({
  spelling:bag.spelling,
  classes:['pointer','fingerprint','lineage'].filter(kind=>Array.isArray(bag[kind])&&bag[kind].length),
 }));
 const pointers=bags.filter(bag=>bag&&Array.isArray(bag.pointer)&&bag.pointer.length);
 let comparison='unknown';
 if(holders.length>1&&pointers.length===holders.length&&pointers.every(bag=>bag.pointer.length===1)){
  comparison=new Set(pointers.map(bag=>bag.pointer[0].contentSha256)).size===1?'equivalent':'divergent';
 }
 return {holders,comparison};
}

/**
 * @returns {{results:object[], plans:object[], evidence:object}}
 * `results` is one entry per distinct queue id in the order given: {queueId, filmId, action:'work'|'defer'|'collapsed', workKey, reason, layer, ...}.
 * `plans` is one entry per canonical Film that is work: {filmId, workKey, queueIds, reason, basis, identity, coverage}, the evidence a later proof is built from.
 */
export async function planPredictionWork(env,queueIds,{retries=null,now=Date.now(),retryBudget=10}={}){
 const ids=[...new Set((Array.isArray(queueIds)?queueIds:[]).filter(id=>typeof id==='string'&&id))];
 const empty={results:[],plans:[],evidence:{identity:null,coverage:null,films:0,queueIds:0}};
 if(!ids.length)return empty;
 const identity=await readPredictionIdentityObservations(env,ids);
 const coverage=await readPredictionCoverage(env,identity.results);
 const byId=new Map();
 for(let at=0;at<ids.length;at++)byId.set(ids[at],{identity:identity.results[at],coverage:coverage.results[at]});

 // One Film, one decision: group the ready queue ids by their canonical Film.
 const groups=new Map();
 for(const id of ids){
  const {identity:found}=byId.get(id);
  if(found?.status!=='ready'||typeof found.filmId!=='string')continue;
  if(!groups.has(found.filmId))groups.set(found.filmId,[]);
  groups.get(found.filmId).push(id);
 }
 const decided=new Map(),plans=[];
 for(const [filmId,members] of groups){
  const first=byId.get(members[0]).identity;
  // The carrier is the spelling whose result is the work item: the holder's key when the Film has exactly one holder and it is in the list, else the first spelling in the order given. S1 decides
  // the work key from the whole authorized set, so a holder under a spelling that is not in the list is still the work key, carried by the first listed spelling.
  const holder=first.representative??null;
  const carrier=holder&&members.includes(holder)?holder:members[0];
  const covered=byId.get(carrier).coverage;
  const decision=decidePredictionWorkKey({queueId:carrier,authorized:first.authorized,facts:first.facts,coverage:coverageCodeOf(covered),retries,now,retryBudget});
  decided.set(filmId,{decision,carrier,members,coverage:covered});
  if(decision.action==='work')plans.push({filmId,workKey:decision.workKey,queueIds:members,reason:decision.reason,basis:covered?.basis??null,identity:first,coverage:covered});
 }

 const results=ids.map(id=>{
  const {identity:found,coverage:covered}=byId.get(id);
  if(found?.status!=='ready'||typeof found.filmId!=='string'){
   // An identity defer is typed and visible; a multi-holder Film also shows what it holds.
   const base={queueId:id,filmId:found?.filmId??null,action:'defer',workKey:null,reason:found?.reason||'identity_unproven',layer:'identity'};
   return found?.reason==='multi_holder'?{...base,diagnostics:holderDiagnostics(found)}:base;
  }
  const {decision,carrier,members}=decided.get(found.filmId);
  if(decision.action!=='work')return {queueId:id,filmId:found.filmId,action:'defer',workKey:null,reason:decision.reason,layer:decision.reason.startsWith('coverage_')?'coverage':'work_key',basis:covered?.basis??null};
  if(id===carrier)return {queueId:id,filmId:found.filmId,action:'work',workKey:decision.workKey,reason:decision.reason,layer:'work_key',basis:covered?.basis??null};
  // The same Film under another spelling of the list: it is the same work item, never a second one.
  return {queueId:id,filmId:found.filmId,action:'collapsed',workKey:null,reason:'same_film',layer:'work_key',collapsedInto:decision.workKey,members:members.length};
 });
 return {results,plans,evidence:{identity:identity.evidence,coverage:coverage.evidence,films:groups.size,queueIds:ids.length}};
}
