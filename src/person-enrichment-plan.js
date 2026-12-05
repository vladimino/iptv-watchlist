// AIR-756 (ADR 0236 section 5-7 and 10, as refined by ADR 0242). The PURE planner of Person Enrichment: unit keys, the Russian-first name hierarchy, the sufficiency predicate, Workers AI eligibility,
// cohort fairness and retry/recheck timing. DORMANT: nothing in the Worker imports this module, it reads and writes nothing and calls no provider.
import {nextClass,pickInLane} from './catalog-enrichment-plan.js';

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

// ---- the name hierarchy (ADR 0236 section 6): owner > credible external > validated provisional AI > historical bridge > missing ----
export const RANK=Object.freeze({owner:5,external:4,ai:3,bridge:2,missing:1});
const CYRILLIC=/[Ѐ-ӿ]/;
const LATIN=/[A-Za-z]/;
const OTHER_SCRIPT=/[Ͱ-Ͽ֐-׿؀-ۿ฀-๿぀-ヿ㐀-鿿가-힯]/;
export const hasCyrillic=text=>CYRILLIC.test(String(text||''));
export const clean=text=>String(text??'').normalize('NFC').replace(/\s+/g,' ').trim();

// A candidate: {value, source:'owner'|'tmdb'|'wikidata'|'ai'|'bridge', kind:'ru_label'|'ru_translation'|'alias'|'original', evidence?}. The class of a source is derived here, never taken from the caller.
export function classOf(candidate){
 if(candidate.source==='owner')return 'owner';
 if(candidate.source==='tmdb'||candidate.source==='wikidata')return 'external';
 if(candidate.source==='ai')return 'ai';
 if(candidate.source==='bridge')return 'bridge';
 return 'missing';
}
// SUFFICIENT: an owner name, or a credible external Russian-script name (a ru label or translation of a PROVEN key). A Latin-only external name is an original, not a Russian display name, so it does not stop the AI fallback.
export function sufficient(candidate){
 const value=clean(candidate?.value);
 if(!value)return false;
 const cls=classOf(candidate);
 if(cls==='owner')return true;
 return cls==='external'&&hasCyrillic(value)&&candidate.kind!=='original';
}
// The display name: the highest class wins; ties keep the first (callers order by stability). Originals are never overwritten: they are returned beside the display name.
export function decideName({candidates=[],original=null,alternates=[]}){
 const usable=candidates.map(candidate=>({...candidate,value:clean(candidate.value)})).filter(candidate=>candidate.value);
 // Only a Russian-script value can be a Russian-first display name; an owner value and a historical-bridge value are kept as they are.
 const displayable=candidate=>{const cls=classOf(candidate);return cls==='owner'||cls==='bridge'||hasCyrillic(candidate.value);};
 const display=usable.filter(displayable).sort((left,right)=>RANK[classOf(right)]-RANK[classOf(left)])[0]||null;
 const aliasSet=new Set();
 const aliases=[];
 for(const candidate of usable){
  if(display&&candidate.value===display.value)continue;
  if(aliasSet.has(candidate.value))continue;
  aliasSet.add(candidate.value);
  aliases.push({value:candidate.value,source:candidate.source,kind:candidate.kind||'alias'});
 }
 for(const value of alternates.map(clean).filter(Boolean))if(!aliasSet.has(value)&&(!display||value!==display.value)){aliasSet.add(value);aliases.push({value,source:'bridge',kind:'alias'});}
 return {display:display?{value:display.value,source:display.source,class:classOf(display)}:null,original:original?clean(original):null,aliases,class:display?classOf(display):'missing'};
}
// A name may replace the stored one only upward in class, or equal class with a different value when it is not owner-protected. An owner name is never replaced by anything but another owner action.
export function mayReplace(current,incoming){
 const have=current?RANK[current.class||classOf(current)]:RANK.missing;
 const next=RANK[classOf(incoming)];
 if(have===RANK.owner)return classOf(incoming)==='owner';
 return next>=have&&(!current||clean(current.value)!==clean(incoming.value)||next>have);
}

// ---- Workers AI eligibility (ADR 0236 section 7): only a HISTORICAL Person without a sufficient owner/external name, whose key lookups are answered (done or proven absent) ----
// facts: {cohort, hasSufficientName, lookups:{tmdb:'done'|'absent'|'failed'|'pending', wikidata:...}, original, aiAttempts, aiVersion, currentVersion}
export function aiEligible(facts){
 if(facts.hasSufficientName)return {eligible:false,reason:'sufficient_name'};
 if(facts.cohort!=='history')return {eligible:false,reason:'not_historical'};
 const lookups=Object.values(facts.lookups||{});
 if(lookups.some(state=>state==='pending'||state==='failed'))return {eligible:false,reason:'lookups_unanswered'};
 if(!clean(facts.original))return {eligible:false,reason:'no_original'};
 if(facts.aiVersion&&facts.aiVersion===facts.currentVersion)return {eligible:false,reason:'already_current'};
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
export {pickInLane};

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
export const script={hasCyrillic,hasLatin:text=>LATIN.test(String(text||'')),hasOther:text=>OTHER_SCRIPT.test(String(text||''))};
