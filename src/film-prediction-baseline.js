// AIR-764 G8 / ADR 0245 node P10: the dormant observed-baseline decision and writer.
// It records `observed_baseline` only. It never writes, overwrites or accompanies a real `generated_with` basis of the same owner (schema trigger film_prediction_basis_baseline_never_over_generated).
// A proven stale version is selected and is not hidden by a baseline. An unproven current input is not written. The pointer is a compare-and-set: a moved pointer writes nothing.
// Nothing in the Worker imports this module. No production write is authorized by its presence.
import {assertCommittable,compareBasisProof,persistedBasisOf,BASIS_COLUMNS} from './prediction-model-input.js';

const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const refuse=(reason,extra={})=>({ok:false,written:false,reason,...extra});

export function baselineDecision({generatedWith=null,record=null,pointerRead,pointerNow,provenStale=null,observedAt=null}={}){
 if(generatedWith)return {status:'generated',selected:false,baseline:{written:false,reason:'generated_with_present'}};
 if(provenStale)return {status:'proven_stale',selected:true,proof:provenStale,hiddenByBaseline:false,baseline:{written:false,reason:'staleness_proven_before_baseline'}};
 if(pointerRead!==undefined&&pointerNow!==undefined&&pointerRead!==pointerNow)return {status:'basis_unknown',selected:false,baseline:{written:false,reason:'pointer_moved_compare_and_set'}};
 try{assertCommittable(record);}catch{return {status:'basis_unknown',selected:false,baseline:{written:false,reason:'current_unproven'}};}
 return {status:'observed_unproven_interval',selected:false,massRegeneration:false,
  baseline:{written:true,role:'observed_baseline',observedAt,basis:persistedBasisOf(record),claimsGeneratedWith:false}};
}

export async function observeBaseline(env,{filmId,versionId=null,generationEventId=null,record,pointerRead,provenStale=null,verdict='compatible',observedAt}={}){
 const db=env?.DB;
 if(!db||typeof db.prepare!=='function')return refuse('database_required');
 if(typeof filmId!=='string'||!filmId.startsWith('film:'))return refuse('invalid_id');
 if((versionId==null)===(generationEventId==null))return refuse('owner_required');
 if(!ISO.test(observedAt||''))return refuse('observed_at_required');
 const ownerSql=versionId
  ?'SELECT role FROM film_prediction_basis WHERE film_id=? AND version_id=?'
  :'SELECT role FROM film_prediction_basis WHERE film_id=? AND generation_event_id=?';
 const ownerBind=versionId||generationEventId;
 const generated=(await db.prepare(ownerSql).bind(filmId,ownerBind).all())?.results?.some(row=>row.role==='generated_with')||false;
 const pointer=(await db.prepare('SELECT version_id,current_fingerprint_generation_id FROM film_prediction_pointer WHERE film_id=?').bind(filmId).all())?.results?.[0]||null;
 const pointerNow=versionId?pointer?.version_id??null:pointer?.current_fingerprint_generation_id??null;
 let stale=provenStale;
 if(!stale&&verdict==='stale')stale='known_incompatibility';
 if(!stale&&generated===false&&record?.state==='ready'){
  const stored=(await db.prepare(versionId
   ?'SELECT * FROM film_prediction_basis WHERE film_id=? AND version_id=? AND role=\'observed_baseline\''
   :'SELECT * FROM film_prediction_basis WHERE film_id=? AND generation_event_id=? AND role=\'observed_baseline\'').bind(filmId,ownerBind).all())?.results?.[0];
  if(stored){
   const cmp=await compareBasisProof(env,filmId,stored,record);
   if(cmp.status==='changed')stale='material_change_after_baseline';
  }
 }
 const decision=baselineDecision({generatedWith:generated?{role:'generated_with'}:null,record,pointerRead,pointerNow,provenStale:stale,observedAt});
 if(!decision.baseline.written)return {ok:true,written:false,...decision};
 const basis=decision.baseline.basis;
 const sql='INSERT INTO film_prediction_basis (film_id,version_id,generation_event_id,role,basis_status,observed_at,'+BASIS_COLUMNS.join(',')+',recorded_at) VALUES (?,?,?,?,?,?,'+BASIS_COLUMNS.map(()=>'?').join(',')+',?)';
 const binds=[filmId,versionId,generationEventId,'observed_baseline','observed_unproven_interval',observedAt,...BASIS_COLUMNS.map(column=>basis[column]??null),observedAt];
 try{await db.prepare(sql).bind(...binds).run();}
 catch(error){return refuse(String(error?.message||error).includes('film_prediction_baseline_over_generated')?'generated_with_present':'write_failed',{detail:String(error?.message||error).slice(0,120)});}
 return {ok:true,written:true,...decision};
}
