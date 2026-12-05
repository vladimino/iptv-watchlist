// AIR-756 (ADR 0236 section 5-7 and 10, as refined by ADR 0242). The PURE planner of Person Enrichment: unit keys, the Russian-first name hierarchy, the sufficiency predicate, Workers AI eligibility,
// cohort fairness and retry/recheck timing. DORMANT: nothing in the Worker imports this module, it reads and writes nothing and calls no provider.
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

// ---- the ONE ranking contract (ADR 0236 section 6): owner > Wikidata ru label > TMDB ru translation > TMDB Cyrillic AKA > validated provisional AI > historical bridge > missing ----
// This module is the SHARED PURE LEAF of the contract: S5 uses it now; the S7 reader (#1276) still has its own tier validator and is expected to consume this leaf later (not a prerequisite of this slice). A candidate is
// {value, source, kind, validated?, at?} (`at`: ISO instant of an owner decision). Unknown sources and kinds rank 0 and can never be a display name.
export const RANK=Object.freeze({owner:100,wikidata_ru_label:90,tmdb_ru_translation:80,tmdb_aka:70,ai:60,bridge:50,missing:0});
const CYRILLIC=/[\u0400-\u04FF]/;
export const hasCyrillic=text=>CYRILLIC.test(String(text||''));
export const clean=text=>String(text??'').normalize('NFC').replace(/\s+/g,' ').trim();
export function tierOf(candidate){
 const {source,kind}=candidate||{};
 if(source==='owner')return 'owner';
 if(source==='wikidata'&&kind==='ru_label')return 'wikidata_ru_label';
 if(source==='tmdb'&&kind==='ru_translation')return 'tmdb_ru_translation';
 if(source==='tmdb'&&kind==='aka')return 'tmdb_aka';
 if(source==='ai'&&kind==='ru_translation'&&candidate.validated===true)return 'ai';
 if(source==='bridge'&&kind==='bridge')return 'bridge';
 return 'missing';
}
export const rankOf=candidate=>RANK[tierOf(candidate)];
// Owner and bridge values are kept as they are; every automatic tier needs Russian script. An AI value needs the validated flag that only the AI module sets.
export function displayable(candidate){
 const tier=tierOf(candidate);
 if(tier==='missing')return false;
 const value=clean(candidate.value);
 if(!value)return false;
 return tier==='owner'||tier==='bridge'||hasCyrillic(value);
}
// SUFFICIENT: an owner name or a credible external tier (Wikidata ru label, TMDB ru translation or Cyrillic AKA). AI and bridge never stop the AI fallback or a later external lookup.
export function sufficient(candidate){
 if(!displayable(candidate))return false;
 const tier=tierOf(candidate);
 return tier==='owner'||tier==='wikidata_ru_label'||tier==='tmdb_ru_translation'||tier==='tmdb_aka';
}
// Persisted evidence -> candidate. The mapping is explicit so a reader and a writer cannot disagree: an owner decision needs authentication and keeps its decision instant; Wikidata/TMDB need the verified source type and
// the language/kind that was read; an AI value is `validated` only with its model and prompt version recorded.
export function normalizeCandidate(evidence){
 const e=evidence||{};
 const value=clean(e.value);
 if(e.source==='owner')return {value,source:'owner',kind:'owner',at:e.at||null,valid:e.authenticated===true};
 if(e.source==='wikidata')return {value,source:'wikidata',kind:e.language==='ru'&&e.field==='label'?'ru_label':'alias',valid:e.verified===true};
 if(e.source==='tmdb')return {value,source:'tmdb',kind:e.field==='translation'&&e.language==='ru'?'ru_translation':e.field==='aka'?'aka':'original',valid:e.verified===true};
 if(e.source==='ai')return {value,source:'ai',kind:'ru_translation',validated:Boolean(e.model&&e.promptVersion&&e.validated===true),valid:Boolean(e.model&&e.promptVersion)};
 if(e.source==='bridge')return {value,source:'bridge',kind:'bridge',valid:true};
 return {value,source:String(e.source||''),kind:'unknown',valid:false};
}
// The decision is independent of arrival order. The display is the best displayable candidate; among same-rank OWNER decisions the newest `at` wins (ADR 0236), and older owner values stay as variants. Other same-rank
// different values are recorded as a conflict (ties by value order). EVERY accepted original
// and variant is returned with its own provenance whether or not it is the display, so a protected or equal display never loses a credible alias (and Latin-only originals are kept).
export function decideName({candidates=[],original=null}){
 const usable=candidates.map(candidate=>({...candidate,value:clean(candidate.value)})).filter(candidate=>candidate.value);
 const ranked=usable.filter(displayable).filter(candidate=>candidate.valid!==false).sort((left,right)=>rankOf(right)-rankOf(left)||(tierOf(left)==='owner'&&tierOf(right)==='owner'?String(right.at||'').localeCompare(String(left.at||'')):0)||(left.value<right.value?-1:left.value>right.value?1:0));
 const display=ranked[0]||null;
 const conflicts=display&&tierOf(display)!=='owner'?ranked.filter(candidate=>rankOf(candidate)===rankOf(display)&&candidate.value!==display.value).map(candidate=>({value:candidate.value,source:candidate.source,kind:candidate.kind})):[];
 const seen=new Set();
 const variants=[];
 for(const candidate of usable){
  if(display&&candidate.value===display.value)continue;
  if(candidate.source==='ai'&&candidate.validated!==true)continue;
  if(candidate.valid===false)continue;
  if(seen.has(candidate.value))continue;
  seen.add(candidate.value);
  variants.push({value:candidate.value,source:candidate.source,kind:candidate.kind||'alias'});
 }
 return {display:display?{value:display.value,source:display.source,kind:display.kind,tier:tierOf(display)}:null,original:original?clean(original):null,variants,aliases:variants,conflicts,class:display?tierOf(display):'missing'};
}
// A stored display ({value, source, kind}) is replaced only by a STRICTLY higher tier; an owner display only by the owner; the same or a lower tier never replaces it (it can still add variants).
export function mayReplace(current,incoming){
 if(!current||!clean(current.value))return rankOf(incoming)>0;
 const have=rankOf(current),next=rankOf(incoming);
 if(have>=RANK.owner)return incoming?.source==='owner'&&clean(incoming.value)!==clean(current.value);
 return next>have;
}

// ---- Workers AI eligibility (ADR 0236 section 7) ----
// Only a HISTORICAL Person with NO current owner/external display, whose every APPLICABLE verified lookup has an explicit answer ('done' or 'absent'), and whose exact input has not been answered yet.
// facts: {cohort, effective, keys:{tmdb_person, wikidata} (the SAME typed key inventory the external writer reads: a string, or null for a PROVEN absence), lookups:{tmdb,wikidata}, original, inputDigest, answeredDigest}
// The inventory must be explicit: a missing property is missing facts (never evidence of absence). A key that exists needs an answered lookup; a proven null key is non-applicable. Unknown statuses never pass.
// `answeredDigest` is the digest of a TERMINAL answer only (see Store.answeredDigestOf); a due/retry row is not an answer.
export const KEY_SOURCES=Object.freeze({tmdb:'tmdb_person',wikidata:'wikidata'});
const ANSWERED=new Set(['done','absent']);
export function aiEligible(facts){
 if(facts.effective&&sufficient(facts.effective))return {eligible:false,reason:'sufficient_name'};
 if(facts.cohort!=='history')return {eligible:false,reason:'not_historical'};
 const keys=facts.keys,lookups=facts.lookups||{};
 if(!keys||typeof keys!=='object')return {eligible:false,reason:'inventory_unknown'};
 for(const keyName of Object.values(KEY_SOURCES)){
  const value=keys[keyName];
  if(value!==null&&typeof value!=='string')return {eligible:false,reason:'inventory_unknown'};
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
// A Person is `live` when it has a credit on a live Film, `new` when admitted after the bootstrap cutoff, otherwise `history`. Film work always has priority over background Person work: Person units take the
// background share only, so a Film is never starved by Person backlog.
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
// Planning helper only: it is NOT wired into the bundled drain (ADR 0236 section 5 scheduling is a later S5 slice).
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
