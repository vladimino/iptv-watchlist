// AIR-816 (ADR 0244 node D8a, inert): the typed-source-absence derivation the canonical poster verdict needs, re-derived from the same
// current-anchor coverage the Catalog Enrichment drain and the Watchlist settle already compute (ADR 0244 decision 7). The drain and settle
// keep their own closures unchanged; this module is the consumer-side equivalent, under the same tests.
//
// Bundled for the AIR-816 live poster switch. No D1 statement, no R2, no write. A missing, stale, unsupported or unreadable
// coverage note is `{unavailable:true}` or `{typed:false}`; it is never a guessed absence. The drain and settle keep their own closures.
//
// A raw NULL of a core field is typed absence only when EVERY applicable core source of the CURRENT anchors settled terminally
// (`complete` or `complete_with_gaps`) under the CURRENT anchor digest AND reported that field `absent`. Wikidata is excluded, as in the drain.

import {anchorDigest,applicableSources,computeAnchors} from './catalog-enrichment-plan.js';

const CORE_ABSENT_FIELDS=Object.freeze(['year','runtime','synopsis','poster','url','genres']);

function parseAbsent(value){
 try{
  const absent=typeof value==='string'?JSON.parse(value):value;
  return Array.isArray(absent)?absent:null;
 }catch{return null;}
}

// rows: core `catalog_enrichment_state` facts `{source,status,digest,absent}` (the drain's `coreOf` shape).
// anchors: the Film's trusted `film_external_id` rows in the `computeAnchors` shape.
// Returns the set of field names proved absent, or `null` when the derivation cannot be trusted.
export async function typedAbsentFields(rows,anchors){
 try{
  const computed=computeAnchors(anchors||[]);
  const sources=applicableSources(computed).filter(source=>source!=='wikidata');
  if(!sources.length)return new Set();
  const digest=await anchorDigest(computed);
  let common=null;
  for(const source of sources){
   const row=(rows||[]).find(item=>item.source===source&&(item.status==='complete'||item.status==='complete_with_gaps'));
   if(!row||row.digest!==digest)return new Set();
   const absent=parseAbsent(row.absent);
   if(!absent)return new Set();
   common=common===null?new Set(absent):new Set([...common].filter(name=>absent.includes(name)));
  }
  return common||new Set();
 }catch{return null;}
}

// The verdict input shape: `{typed:boolean}` on a successful derivation, `{unavailable:true}` when the derivation cannot be trusted.
export async function typedPosterAbsence(rows,anchors){
 const fields=await typedAbsentFields(rows,anchors);
 if(fields===null)return {unavailable:true};
 return {typed:fields.has('poster')};
}

export {CORE_ABSENT_FIELDS};
