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

// -> {ok:true, freeze, bundleDigest, pin} | {ok:false, reason}. `rawByRecord` (optional, private): {factKey: {name, year}} the retained original export inputs of a record, for the `recomputed` basis; the bundle itself does not need them.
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
 // 3. deterministic extraction from the pinned records and links
 const {links,records}=bundle.documents;
 if(!plain(links)||!Array.isArray(records))return {ok:false,reason:'bundle_malformed'};
 const entries=[];
 for(const {factKey,record} of records){
  if(!plain(record)||typeof factKey!=='string')return {ok:false,reason:'bundle_record_malformed'};
  const pairs=[];
  if(record.identity!=null&&markOf(record.identity)&&plain(record.links)&&typeof record.links.letterboxd==='string'&&record.links.tmdb!=null)pairs.push({letterboxd:record.links.letterboxd,tmdb:String(record.links.tmdb),mark:record.identity});
  if(Array.isArray(record.inferredPairs))for(const pair of record.inferredPairs)if(plain(pair)&&markOf(pair)&&typeof pair.letterboxd==='string'&&pair.tmdb!=null)pairs.push({letterboxd:pair.letterboxd,tmdb:String(pair.tmdb),mark:pair});
  for(const pair of pairs){
   // the frozen link index must tie both aliases to this record
   if(links['letterboxd:'+pair.letterboxd]!==factKey||links['tmdb:'+pair.tmdb]!==factKey)return {ok:false,reason:'bundle_link_index_disagrees'};
   const raw=rawByRecord&&plain(rawByRecord[factKey])?rawByRecord[factKey]:undefined;
   entries.push({letterboxd:pair.letterboxd,tmdb:pair.tmdb,kind:'inferred',basis:COHORT_MARK_BASIS,sourceRef:pair.mark.sourceRef,recordRef:factKey,...(raw?{raw}:{})});
  }
 }
 entries.sort((a,b)=>canonicalJson([a.letterboxd,a.tmdb])<canonicalJson([b.letterboxd,b.tmdb])?-1:1);
 const sealed=await sealFreeze({schemaVersion:1,frozenAt:bundle.manifest.frozenAt,entries,bundleDigest:expectedManifestDigest});
 if(!sealed.ok)return sealed;
 return {ok:true,freeze:sealed.freeze,bundleDigest:expectedManifestDigest};
}
