// AIR-903 (ADR 0246 G3 input). OFFLINE and INERT recovery of the AIR-902 package COMMITMENT from rows read back out of the target tables.
//
// Why. The accepted AIR-902 baseline was imported from private files (raw, bundle, plan, package, receipts) that no longer exist. Its imported rows do.
// Every imported row is a create-only INSERT whose parameters are exactly the row's columns plus the package `at`, so the ordered rows
// plus the pinned envelope (planDigest, manifestId, manifestDigest, at, chunkStatements) determine every chunk body, every chunk digest
// and therefore the packageDigest. This module recomputes that commitment with the SAME mapping, chunking and digest code as the package
// builder (`importSections`, `assembleChunks`, `packageCommitment`) and compares it with the accepted pin. A match proves that the rows now
// in the tables are, byte for byte, the rows of the accepted package. Any difference is a typed refusal: no mismatch is accepted.
//
// What this is NOT. It is not a plan: the original raw, bundle, plan and receipts are not recovered, and a matching packageDigest does not
// recreate them; nothing here fabricates a plan, a manifest or a receipt, and `verifyPackage`/`verifyPlan` are untouched. The result is a
// typed `recovered_baseline_evidence` value that says exactly what was proven. It reads no database: the caller supplies the readback rows
// (a later pinned two-pass SELECT-only capture under its own owner gate), and nothing is written.
import {canonicalJson,sectionDigest,FACT_ORDER,HISTORY_ORDER,LINEAGE_ORDER} from './personal-baseline.js';
import {importSections,assembleChunks,packageCommitment,PersonalImportError} from './personal-baseline-import.js';

const refuse=(code,detail)=>new PersonalImportError(code,detail);
const HEX=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

export const RECOVERY_TABLES={
 personal_fact:['film_id','kind','value','observed_at','source','source_ref','source_key','ingested_at','observation_id','effective_on','rev','updated_at'],
 personal_floor:['film_id','kind','value','observed_at','source','source_ref','source_key','observation_id','updated_at'],
 personal_rating_history:['event_id','origin_film_id','film_id','entry_kind','occurrence','recorded_at','value','observed_at','source','source_ref','observation_id','prev_present','prev_value','prev_observed_at','prev_source','prev_observation_id'],
 personal_source_observation:['source_key','kind','observation_id','claimed_scheme','claimed_value','status','reason','film_id','manifest_id','value','observed_at','source','source_ref','ingested_at','recorded_at'],
 personal_lineage:['legacy_key','film_id','manifest_id','created_at'],
};
const KEY_COLUMNS={
 personal_fact:['film_id','kind'],personal_floor:['film_id','kind'],personal_rating_history:['event_id'],
 personal_source_observation:['source_key','kind','observation_id'],personal_lineage:['legacy_key'],
};

const nul=v=>v===undefined?null:v;
const bool=(kind,v)=>kind==='watched'?v===1||v===true:v;

function checkPins(pins){
 if(!pins||typeof pins!=='object')throw refuse('recovery_pin_invalid','pins');
 for(const f of ['planDigest','manifestDigest','packageDigest'])if(typeof pins[f]!=='string'||!HEX.test(pins[f]))throw refuse('recovery_pin_invalid',f);
 if(typeof pins.manifestId!=='string'||!pins.manifestId)throw refuse('recovery_pin_invalid','manifestId');
 if(typeof pins.at!=='string'||!ISO.test(pins.at))throw refuse('recovery_pin_invalid','at');
 if(!Number.isInteger(pins.chunkStatements)||pins.chunkStatements<6)throw refuse('recovery_pin_invalid','chunkStatements');
 if(!Number.isInteger(pins.chunks)||pins.chunks<1)throw refuse('recovery_pin_invalid','chunks');
 if(!Number.isInteger(pins.rows)||pins.rows<1)throw refuse('recovery_pin_invalid','rows');
}
const keyOf=(table,row)=>KEY_COLUMNS[table].map(c=>row[c]).join('|');
// Every table's rows must be whole: an array of plain objects that carry every column the package wrote, once per key.
function checkRows(readback){
 if(!readback||typeof readback!=='object')throw refuse('recovery_readback_invalid','readback');
 const out={};
 for(const [table,columns] of Object.entries(RECOVERY_TABLES)){
  const rows=readback[table];
  if(!Array.isArray(rows))throw refuse('recovery_readback_invalid',table+': not an array');
  const seen=new Set();
  for(const row of rows){
   if(!row||typeof row!=='object'||Array.isArray(row))throw refuse('recovery_readback_invalid',table+': row');
   for(const c of columns)if(!(c in row))throw refuse('recovery_readback_invalid',table+': missing column '+c);
   const key=keyOf(table,row);
   if(seen.has(key))throw refuse('recovery_readback_invalid',table+': duplicate key');
   seen.add(key);
  }
  out[table]=rows;
 }
 return out;
}
// A row that was rewritten after the import (a later revision, a later write, another manifest) is not the imported row any more: its INSERT cannot be
// rebuilt, so the recovery stops and names only the table and key. Rows the package left untouched keep rev 1 and the package instant.
function checkUntouched(tables,{at,manifestId}){
 const moved=[];
 for(const r of tables.personal_fact)if(r.rev!==1||r.updated_at!==at)moved.push('personal_fact:'+keyOf('personal_fact',r));
 for(const r of tables.personal_floor)if(r.updated_at!==at)moved.push('personal_floor:'+keyOf('personal_floor',r));
 for(const r of tables.personal_source_observation)if(r.manifest_id!==manifestId||r.recorded_at!==at)moved.push('personal_source_observation:'+keyOf('personal_source_observation',r));
 for(const r of tables.personal_lineage)if(r.manifest_id!==manifestId||r.created_at!==at)moved.push('personal_lineage:'+keyOf('personal_lineage',r));
 if(moved.length)throw refuse('recovery_row_moved',JSON.stringify({count:moved.length,keys:moved.slice(0,10)}));
}

// ---- readback rows -> the plan-shaped rows the package builder maps (the exact inverse of its item mapping) ----
const factRow=r=>({filmId:r.film_id,kind:r.kind,value:bool(r.kind,r.value),observedAt:r.observed_at,source:r.source,sourceRef:nul(r.source_ref),sourceKey:r.source_key,ingestedAt:nul(r.ingested_at),observationId:r.observation_id,effectiveOn:nul(r.effective_on)});
const floorRow=r=>({filmId:r.film_id,kind:r.kind,value:bool(r.kind,r.value),observedAt:r.observed_at,source:r.source,sourceRef:nul(r.source_ref),sourceKey:r.source_key,observationId:r.observation_id});
const historyRow=r=>({eventId:r.event_id,originFilmId:r.origin_film_id,filmId:r.film_id,kind:r.entry_kind,occurrence:r.occurrence,recordedAt:r.recorded_at,value:r.value,observedAt:r.observed_at,source:r.source,sourceRef:nul(r.source_ref),observationId:r.observation_id,
 previous:r.prev_present===1||r.prev_present===true?{value:r.prev_value,observedAt:r.prev_observed_at,source:r.prev_source,observationId:r.prev_observation_id}:null});
const observationRow=r=>({sourceKey:r.source_key,kind:r.kind,observationId:r.observation_id,claimedScheme:r.claimed_scheme,claimedValue:r.claimed_value,status:r.status,reason:nul(r.reason),filmId:nul(r.film_id),
 value:bool(r.kind,r.value),observedAt:r.observed_at,source:r.source,sourceRef:nul(r.source_ref),ingestedAt:nul(r.ingested_at)});
const lineageRow=r=>({legacyKey:r.legacy_key,filmId:r.film_id,manifestId:r.manifest_id});

// Returns the typed `recovered_baseline_evidence`, or throws a PersonalImportError:
//   recovery_pin_invalid | recovery_readback_invalid | recovery_row_moved | recovery_commitment_mismatch | recovery_accounting_mismatch
export async function recoverBaselineCommitment(readback,pins){
 checkPins(pins);
 const tables=checkRows(readback);
 checkUntouched(tables,pins);
 const rows={
  facts:tables.personal_fact.map(factRow).sort(FACT_ORDER),
  floors:tables.personal_floor.map(floorRow).sort(FACT_ORDER),
  history:tables.personal_rating_history.map(historyRow).sort(HISTORY_ORDER),
  observations:tables.personal_source_observation.map(observationRow),
  lineage:tables.personal_lineage.map(lineageRow).sort(LINEAGE_ORDER),
 };
 let chunks;
 try{chunks=await assembleChunks(importSections(rows,pins.manifestId),{at:pins.at,chunkStatements:pins.chunkStatements});}
 catch(error){throw refuse('recovery_commitment_mismatch','rows cannot be packaged: '+(error.code??error.message));}
 const total=chunks.reduce((n,c)=>n+c.items.length,0);
 if(chunks.length!==pins.chunks||total!==pins.rows)throw refuse('recovery_accounting_mismatch',JSON.stringify({chunks:chunks.length,rows:total,pinnedChunks:pins.chunks,pinnedRows:pins.rows}));
 const packageDigest=await packageCommitment({planDigest:pins.planDigest,manifestId:pins.manifestId,manifestDigest:pins.manifestDigest,at:pins.at,chunkStatements:pins.chunkStatements,chunks});
 if(packageDigest!==pins.packageDigest)throw refuse('recovery_commitment_mismatch',JSON.stringify({computed:packageDigest,pinned:pins.packageDigest}));
 const counts={facts:rows.facts.length,floors:rows.floors.length,history:rows.history.length,observations:rows.observations.length,lineage:rows.lineage.length};
 const rowSets={};
 for(const [table,list] of Object.entries(tables))rowSets[table]=await sectionDigest([...list].map(r=>canonicalJson(r)).sort());
 return {
  kind:'recovered_baseline_evidence',version:1,readOnly:true,liveExecution:false,
  proves:'the supplied rows reproduce the accepted package commitment (every chunk digest) under the pinned envelope',
  doesNotRecover:['raw','bundle','plan','package bytes','import receipts','historical non-imported fields'],
  envelope:{planDigest:pins.planDigest,manifestId:pins.manifestId,manifestDigest:pins.manifestDigest,at:pins.at,chunkStatements:pins.chunkStatements},
  packageDigest,chunks:chunks.length,rows:total,counts,rowSets,
  // Plan-shaped rows for a typed delta input (no plan digest is claimed for them).
  baselineRows:rows,
 };
}
