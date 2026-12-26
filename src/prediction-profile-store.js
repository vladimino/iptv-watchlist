// AIR-1192 (ADR 0245: a profile version is relational rows). The ONE definition of which store owns the ACTIVE taste profile and how its version record is read back.
// The switch is a fact of the data, not a flag: a `prediction_profile_record` row with `active=1` (only the owner's switch step or a later publication sets it) makes the D1
// profile tables of migration 0064 the authority for the version, the body and the lineage. Without such a row the legacy `prediction_profile` row (body in R2) stays the authority.
import {sha256Hex} from './sha256-sync.js';

export const PROFILE_CHUNK_BYTES=32768;
const encoder=new TextEncoder();
export function chunkText(value,max=PROFILE_CHUNK_BYTES){
 const out=[];let current='',size=0;
 for(const char of value){
  const length=encoder.encode(char).length;
  if(size+length>max){out.push(current);current='';size=0;}
  current+=char;size+=length;
 }
 if(current!==''||!out.length)out.push(current);
 return out;
}

// A derived table for every SQL reader that needs only the header facts of the active profile (version, profile_hash, lineage_json).
export const ACTIVE_PROFILE_SQL='(SELECT version, profile_hash, lineage_json FROM prediction_profile_record WHERE active=1 UNION ALL SELECT version, profile_hash, lineage_json FROM prediction_profile WHERE active=1 AND NOT EXISTS (SELECT 1 FROM prediction_profile_record WHERE active=1))';

// One statement, one snapshot: header and chunks of the active record. `legacy_created_at` is historical metadata only (the publication time of a version published before the switch).
export const STORE_PROFILE_SQL='SELECT r.version,r.profile_hash,r.origin,r.content_sha256,r.total_bytes,r.chunk_count,r.lineage_json,r.created_at,c.ordinal,c.chunk_text,p.created_at AS legacy_created_at FROM prediction_profile_record r LEFT JOIN prediction_profile_chunk c ON c.version=r.version LEFT JOIN prediction_profile p ON p.version=r.version WHERE r.active=1 ORDER BY c.ordinal';
export const PROFILE_SWITCHED_SQL='SELECT version,profile_hash,content_sha256,total_bytes,chunk_count,lineage_json FROM prediction_profile_record WHERE active=1';

const broken=code=>{const error=new Error(code);error.code=code;return error;};
// The stored lineage keeps the facts of a publication (its time, its Events publication mode) on the newest link only. No reader of the lineage sees them.
export function lineageWithPublication(lineage,publication){
 return lineage.map((link,index)=>index===lineage.length-1?{...link,publication}:link);
}
export const lineageWithoutPublication=lineage=>Array.isArray(lineage)?lineage.map(({publication:_publication,...link})=>link):lineage;
// -> the current record in the one shape every consumer of the profile reads, or null when the store is not switched. A body that does not match its header is refused, never returned in part.
export function profileOfStoreRows(rows){
 if(!rows.length)return null;
 const head=rows[0],body=rows.map(row=>row.chunk_text??'').join('');
 if(rows.length!==head.chunk_count||rows.some((row,index)=>row.ordinal!==index)||encoder.encode(body).length!==head.total_bytes||sha256Hex(body)!==head.content_sha256)throw broken('prediction_domain_body_mismatch');
 let profile,lineage;
 try{profile=JSON.parse(body);lineage=head.lineage_json==null?null:JSON.parse(head.lineage_json);}catch{throw broken('prediction_domain_unavailable');}
 const last=Array.isArray(lineage)?lineage[lineage.length-1]:null,own=last?.version===head.version&&last?.profileHash===head.profile_hash?last:null,publication=own?.publication??null;
 return {version:head.version,schemaVersion:1,updatedAt:publication?.updatedAt??head.legacy_created_at??head.created_at,profileHash:head.profile_hash,profile,changeImpact:own?.changeImpact??null,
  ...(publication?{tasteProfileEventExpected:true}:{}),...(publication?.publicationMode===2?{publicationMode:2}:{}),
  lineage:lineageWithoutPublication(lineage)};
}
// A schema below 64 has no record table: the store is not switched there.
export const storeAbsent=error=>/no such table: (main\.)?prediction_profile_record/.test(String(error?.cause?.message||error?.message||error));
export async function readStoreProfile(db){
 let out;
 try{out=await db.prepare(STORE_PROFILE_SQL).all();}catch(error){if(storeAbsent(error))return null;throw error;}
 return profileOfStoreRows(out.results||[]);
}
export async function readStoreHeader(db){
 try{return await db.prepare(PROFILE_SWITCHED_SQL).first()??null;}catch(error){if(storeAbsent(error))return null;throw error;}
}
