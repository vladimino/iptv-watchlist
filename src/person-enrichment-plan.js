// AIR-756 (ADR 0236 section 5-7 and 10, as refined by ADR 0242). The PURE planner of Person Enrichment: unit keys, the Russian-first name hierarchy, the sufficiency predicate, Workers AI eligibility,
// cohort fairness and retry/recheck timing. Inert with the scope off; it reads and writes nothing and calls no provider.
import {nextClass} from './catalog-enrichment-plan.js';

export const PARTS=Object.freeze(['name','portrait']);
export const SOURCES=Object.freeze({name:['tmdb','wikidata'],portrait:['tmdb','wikidata']});
export const AI_SOURCE='ai';
export const COHORTS=Object.freeze(['live','new','history']);

// A disjoint receipt namespace: `enrich:pn:` never prefixes `enrich:person:` (the legacy Person unit) or `enrich:<film id>:` (a film id starts with `film:`).
export const personKeys=Object.freeze({
 name:(personId,source)=>'enrich:pn:'+personId+':name:'+source,
 ai:(personId,promptVersion)=>'enrich:pn:'+personId+':name:ai:'+promptVersion,
 portrait:(personId,source)=>'enrich:pn:'+personId+':portrait:'+source,
});
export const PERSON_KEY_PREFIX='enrich:pn:';

// ---- the ONE shared name policy ----
// The ranking, `displayable`/`sufficient`, the newest-wins order and the mapping of a PERSISTED fact to a normalized candidate live in ONE pure leaf, `./domain/person-name-policy.js` (the file the S7 reader, AIR-758,
// carries byte for byte). This module re-exports it and adds only what is writer-side: the decision over normalized candidates, the replacement rule and the eligibility of the AI fallback. There is no second ranking,
// no second normalizer and no second validator. Every persisted fact (the stored display, an owner decision, a stored AI name) is mapped with `candidateOfFact` BEFORE it is used for sufficiency or replacement:
// a fact that does not meet its tier's proof (an unverified Wikidata label, an AI name without value-bound proof) is NOT a name and neither blocks the fallback nor protects a stored value.
import {RANK,EVIDENCE_KEYS,hasCyrillic,clean,tierOf,rankOf,displayable,sufficient,compareCandidates,candidateOfFact,evidenceOf} from './domain/person-name-policy.js';
export {RANK,EVIDENCE_KEYS,hasCyrillic,clean,tierOf,rankOf,displayable,sufficient,compareCandidates,candidateOfFact,evidenceOf};

// The decision is independent of arrival order. Candidates are NORMALIZED ({value, source, kind, validated?, recordId?, observedAt?}); the display is the best displayable one in the shared total order (higher rank, then the
// NEWEST observation: the latest authenticated owner decision wins, ADR 0236), older same-rank owner values stay variants (never a conflict) and other equal-rank different values are recorded as a conflict. EVERY accepted
// original and non-display candidate is returned with its own source and kind whether or not it is the display (an owner-protected display still receives credible aliases; Latin-only originals are kept).
export function decideName({candidates=[],original=null}){
 const usable=candidates.filter(Boolean).map(candidate=>({...candidate,value:clean(candidate.value)})).filter(candidate=>candidate.value);
 const ranked=usable.filter(displayable).sort(compareCandidates);
 const display=ranked[0]||null;
 const conflicts=display&&tierOf(display)!=='owner'?ranked.filter(candidate=>rankOf(candidate)===rankOf(display)&&candidate.value!==display.value).map(candidate=>({value:candidate.value,source:candidate.source,kind:candidate.kind})):[];
 const seen=new Set();
 const variants=[];
 for(const candidate of usable){
  if(display&&candidate.value===display.value)continue;
  if(candidate.source==='ai'&&candidate.validated!==true)continue;
  if(seen.has(candidate.value))continue;
  seen.add(candidate.value);
  variants.push({value:candidate.value,source:candidate.source,kind:candidate.kind||'alias'});
 }
 return {display:display?{value:display.value,source:display.source,kind:display.kind,tier:tierOf(display),...(display.validated===true?{validated:true}:{})}:null,original:original?clean(original):null,variants,aliases:variants,conflicts,class:display?tierOf(display):'missing'};
}
// The STORED display is a persisted FACT: it is mapped by the shared `candidateOfFact` first. An unmappable fact (unverified, wrong proof, unknown) protects nothing. A mapped display is replaced only by a STRICTLY higher
// rank; an owner display only by a different owner value; the same or a lower rank never replaces it (it can still add variants).
export function mayReplace(currentFact,incoming){
 const current=currentFact?candidateOfFact(currentFact):null;
 if(!current||!clean(current.value))return rankOf(incoming)>0;
 const have=rankOf(current),next=rankOf(incoming);
 if(have>=RANK.owner)return incoming?.source==='owner'&&clean(incoming.value)!==clean(current.value);
 return next>have;
}

// ---- Workers AI eligibility (ADR 0236 section 7) ----
// Only a HISTORICAL Person with NO current owner/external display, whose every APPLICABLE verified lookup has an explicit answer ('done' or 'absent'), and whose exact input has not been answered yet.
// facts: {cohort, effectiveFact (the PERSISTED fact of the stored display, or null), keys:{tmdb_person, wikidata}, lookups:{tmdb,wikidata}, original, inputDigest, answeredDigest}
// The key inventory is the SAME typed contract the external writer reads: each entry is a VALID key (TMDB: positive integer string, Wikidata: Q + positive integer) or `null` for a PROVEN absence; a missing property,
// an empty string or any other shape is missing facts, never evidence of absence. A key that exists needs an answered lookup. `answeredDigest` is the digest of a TERMINAL answer only (see Store.answeredDigestOf).
export const KEY_SOURCES=Object.freeze({tmdb:'tmdb_person',wikidata:'wikidata'});
const KEY_SHAPE=Object.freeze({tmdb_person:/^[1-9][0-9]{0,11}$/,wikidata:/^Q[1-9][0-9]{0,12}$/});
const validKey=(keyName,value)=>typeof value==='string'&&KEY_SHAPE[keyName].test(value);
const ANSWERED=new Set(['done','absent']);
export function aiEligible(facts){
 const effective=facts.effectiveFact?candidateOfFact(facts.effectiveFact):null;
 if(effective&&sufficient(effective))return {eligible:false,reason:'sufficient_name'};
 if(facts.cohort!=='history')return {eligible:false,reason:'not_historical'};
 const keys=facts.keys,lookups=facts.lookups||{};
 if(!keys||typeof keys!=='object')return {eligible:false,reason:'inventory_unknown'};
 for(const keyName of Object.values(KEY_SOURCES)){
  const value=keys[keyName];
  if(value!==null&&!validKey(keyName,value))return {eligible:false,reason:'inventory_unknown'};
 }
 for(const [source,keyName] of Object.entries(KEY_SOURCES)){
  if(!keys[keyName])continue;
  if(!ANSWERED.has(lookups[source]))return {eligible:false,reason:'lookups_unanswered'};
 }
 if(!clean(facts.original))return {eligible:false,reason:'no_original'};
 if(!facts.inputDigest)return {eligible:false,reason:'no_input_digest'};
 if(facts.answeredDigest&&facts.answeredDigest===facts.inputDigest)return {eligible:false,reason:'already_current'};
 return {eligible:true,reason:'no_sufficient_name'};
}

// ---- cohorts and fairness inside the existing Catalog Enrichment drain ----
// A Person is `live` when it has a credit on a live Film, `new` when admitted after the bootstrap cutoff, otherwise `history`. Film work has priority over background Person work in every pick these functions order: history
// takes the background share only. Beside them the drain runs a small bounded Person floor per step (AIR-1003, `BUDGET.personFloor`), charged to no share; Watchlist first-core still precedes it.
export function cohortOf({liveCredit=false,admittedAt=null,cutoffAt=null}){
 if(liveCredit)return 'live';
 if(admittedAt&&cutoffAt&&admittedAt>cutoffAt)return 'new';
 return 'history';
}
export const personClass=cohort=>cohort==='history'?'background':'live';
// The next lane among Film live, Person live/new and background (Film background and Person history share the one-in-eight share).
export function nextLane({filmLive,filmBackground,personLive,personHistory,committedLive=0,committedBackground=0}){
 return nextClass({hasLive:Boolean(filmLive||personLive),hasBackground:Boolean(filmBackground||personHistory),committedLive,committedBackground});
}
// The in-class fairness of the drain's Person lane: Person takes at most one pick in four while Film work is due.
export function pickInLane({filmDue,personDue,committedFilm=0,committedPerson=0}){
 if(!filmDue&&!personDue)return null;
 if(!personDue)return 'film';
 if(!filmDue)return 'person';
 return committedPerson*3<committedFilm?'person':'film';
}

// ---- retry and recheck ----
export const TRANSPORT_DELAYS_MS=Object.freeze([60e3,5*60e3,30*60e3,2*3600e3,6*3600e3]);
export const RECHECK_MS=Object.freeze({complete:30*86400e3,absent:90*86400e3,gaps:7*86400e3});
export function retryAt(now,failures){
 const index=Math.min(Math.max(0,failures-1),TRANSPORT_DELAYS_MS.length-1);
 return new Date(Date.parse(now)+TRANSPORT_DELAYS_MS[index]).toISOString();
}
export function recheckAt(now,outcome){
 const ms=RECHECK_MS[outcome];
 return ms?new Date(Date.parse(now)+ms).toISOString():null;
}
// The cause digest of a signal: stable over the facts that matter, so a replayed cause coalesces to the same row.
export async function causeDigest(parts){
 const data=new TextEncoder().encode(JSON.stringify(parts));
 const hash=await crypto.subtle.digest('SHA-256',data);
 return [...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
// A scope off means no effect at all: the planner reports no work.
export function planWork({scope,persons=[]}){
 if(!scope||scope.activated!==1||scope.enabled!==1)return {work:[],reason:'scope_off'};
 return {work:persons,reason:null};
}
