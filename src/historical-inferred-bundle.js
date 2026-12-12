// ADR 0255 / AIR-930 review P1.1b: the ORIGINAL frozen source, verified. DORMANT and offline: it reads no store and writes nothing. The cohort is not a separately authored list: it is extracted deterministically from the AIR-902 Personal
// baseline freeze bundle ({manifest, documents}, `src/personal-baseline-freeze.js`) after the bundle is verified against its own pins: the manifest is complete, every section pin (the SHA-256 of the canonical section) matches the sections in hand,
// the canonical manifest digest equals the digest the owner-reviewed H2 pinned, and the freeze cutoff is the manifest's `frozenAt`. The private bundle comes from the AIR-902 executor at H2 and never reaches GitHub; no new freeze is made.
import {manifestDigest} from './personal-baseline-freeze.js';
import {canonicalJson,sectionDigest} from './personal-baseline.js';
import {COHORT_MARK_BASIS} from './historical-inferred-source.js';
import {sealFreeze} from './historical-inferred-claim.js';

const HEX64=/^[0-9a-f]{64}$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const markOf=value=>plain(value)&&value.kind==='inferred'&&value.basis===COHORT_MARK_BASIS&&typeof value.sourceRef==='string'&&HEX64.test(value.sourceRef)?value:null;

// -> {ok:true, freeze, bundleDigest, excluded:[{letterboxd,tmdb,recordRef,verdict,reason}]} | {ok:false, reason}. `rawByRecord` (optional, private): {factKey: {name, year}} the retained original export inputs of a record, for the `recomputed` basis; the bundle itself does not need them.
export async function freezeFromBundle(bundle,{expectedManifestDigest,rawByRecord=null}={}){
 if(typeof expectedManifestDigest!=='string'||!HEX64.test(expectedManifestDigest))return {ok:false,reason:'bundle_pin_invalid'};
 if(!plain(bundle)||!plain(bundle.manifest)||!plain(bundle.documents)||bundle.manifest.complete!==true||!Array.isArray(bundle.manifest.documents))return {ok:false,reason:'bundle_malformed'};
 if(typeof bundle.manifest.frozenAt!=='string')return {ok:false,reason:'bundle_malformed'};
 // 1. the sections in hand are exactly the pinned sections
 const pins=new Map();
 for(const pin of bundle.manifest.documents){
  if(!plain(pin)||typeof pin.key!=='string'||typeof pin.sha256!=='string'||pins.has(pin.key))return {ok:false,reason:'bundle_section_pins_malformed'};
  pins.set(pin.key,pin.sha256);
 }
 const keys=Object.keys(bundle.documents).sort();
 if(keys.length!==pins.size||keys.some(key=>!pins.has(key)))return {ok:false,reason:'bundle_sections_differ_from_pins'};
 for(const key of keys)if(await sectionDigest(bundle.documents[key]??null)!==pins.get(key))return {ok:false,reason:'bundle_section_pin_mismatch',section:key};
 // 2. the whole manifest is the one the owner-reviewed H2 pinned
 if(await manifestDigest(bundle)!==expectedManifestDigest)return {ok:false,reason:'bundle_manifest_digest_mismatch'};
 // 3. deterministic extraction from the pinned records and links (review P1.1c). Integrity of the bundle (steps 1-2) is a whole-bundle refusal; what the RECORDS say about one pair is accounted per pair and never aborts the cohort:
 //  - the same pair marked twice by the same record with the same export source (the producer's dual mark: `identity` and the append-only `inferredPairs` entry) is ONE cohort entry;
 //  - one pair marked with different sources is a typed `conflict` (never silently one of them);
 //  - a marked pair the frozen link index does not tie to that record (a failed historical attempt kept by the append-only list) is `not_proved`;
 //  - a pair that shares an export code or a movie with a conflicting pair is excluded as well, so competition is never decided by extraction order.
 // The excluded pairs are returned for the H2 dispositions; they are never accepted, and nothing is broadened.
 const {links,records}=bundle.documents;
 if(!plain(links)||!Array.isArray(records))return {ok:false,reason:'bundle_malformed'};
 const found=new Map(); // pairKey -> {letterboxd,tmdb,recordRef,sources:Set}
 for(const {factKey,record} of records){
  if(!plain(record)||typeof factKey!=='string')return {ok:false,reason:'bundle_record_malformed'};
  const marks=[];
  if(markOf(record.identity)&&plain(record.links)&&typeof record.links.letterboxd==='string'&&record.links.tmdb!=null)marks.push({letterboxd:record.links.letterboxd,tmdb:String(record.links.tmdb),sourceRef:record.identity.sourceRef});
  if(Array.isArray(record.inferredPairs))for(const pair of record.inferredPairs)if(plain(pair)&&markOf(pair)&&typeof pair.letterboxd==='string'&&pair.tmdb!=null)marks.push({letterboxd:pair.letterboxd,tmdb:String(pair.tmdb),sourceRef:pair.sourceRef});
  for(const mark of marks){
   const key=mark.letterboxd+'|'+mark.tmdb+'|'+factKey;
   if(!found.has(key))found.set(key,{letterboxd:mark.letterboxd,tmdb:mark.tmdb,recordRef:factKey,sources:new Set()});
   found.get(key).sources.add(mark.sourceRef);
  }
 }
 const excluded=[],kept=[];
 for(const item of [...found.values()].sort((a,b)=>canonicalJson([a.letterboxd,a.tmdb,a.recordRef])<canonicalJson([b.letterboxd,b.tmdb,b.recordRef])?-1:1)){
  const base={letterboxd:item.letterboxd,tmdb:item.tmdb,recordRef:item.recordRef};
  if(links['letterboxd:'+item.letterboxd]!==item.recordRef||links['tmdb:'+item.tmdb]!==item.recordRef)excluded.push({...base,verdict:'not_proved',reason:'not_linked_in_frozen_index'});
  else if(item.sources.size>1)excluded.push({...base,verdict:'conflict',reason:'conflicting_marks'});
  else kept.push({...base,sourceRef:[...item.sources][0]});
 }
 // the same pair held by two records (it can be linked to one only, but never decided by order)
 const perPair=new Map();for(const item of kept)perPair.set(item.letterboxd+'|'+item.tmdb,(perPair.get(item.letterboxd+'|'+item.tmdb)??0)+1);
 const conflictCodes=new Set(),conflictMovies=new Set();
 for(const item of excluded)if(item.verdict==='conflict'){conflictCodes.add(item.letterboxd);conflictMovies.add(item.tmdb);}

 const entries=[],listed=new Set();
 for(const item of kept){
  if(perPair.get(item.letterboxd+'|'+item.tmdb)>1){if(!listed.has(item.letterboxd+'|'+item.tmdb+'|'+item.recordRef))excluded.push({letterboxd:item.letterboxd,tmdb:item.tmdb,recordRef:item.recordRef,verdict:'conflict',reason:'pair_in_multiple_records'});listed.add(item.letterboxd+'|'+item.tmdb+'|'+item.recordRef);}
  else if(conflictCodes.has(item.letterboxd)||conflictMovies.has(item.tmdb))excluded.push({letterboxd:item.letterboxd,tmdb:item.tmdb,recordRef:item.recordRef,verdict:'conflict',reason:'competes_with_conflicting_marks'});
  else{
   const raw=rawByRecord&&plain(rawByRecord[item.recordRef])?rawByRecord[item.recordRef]:undefined;
   entries.push({letterboxd:item.letterboxd,tmdb:item.tmdb,kind:'inferred',basis:COHORT_MARK_BASIS,sourceRef:item.sourceRef,recordRef:item.recordRef,...(raw?{raw}:{})});
  }
 }
 entries.sort((a,b)=>canonicalJson([a.letterboxd,a.tmdb])<canonicalJson([b.letterboxd,b.tmdb])?-1:1);
 const sealed=await sealFreeze({schemaVersion:1,frozenAt:bundle.manifest.frozenAt,entries,bundleDigest:expectedManifestDigest});
 if(!sealed.ok)return sealed;
 return {ok:true,freeze:sealed.freeze,bundleDigest:expectedManifestDigest,excluded};
}
