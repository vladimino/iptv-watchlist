// AIR-764 G8 / ADR 0245 node P10: the dormant observed-baseline decision and writer.
// It records `observed_baseline` only. It never writes, overwrites or accompanies a real `generated_with` basis of the same owner (schema trigger film_prediction_basis_baseline_never_over_generated).
// A proven stale version is selected and is not hidden by a baseline. An unproven current input is not written. The pointer is a compare-and-set: a moved pointer writes nothing.
// Nothing in the Worker imports this module; its production caller is the offline operator scripts/prediction-baseline-production.mjs. No production write is authorized by its presence.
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

// The one baseline insert, a compare-and-set in the statement itself: it writes a row only while the current pointer still names the owner that was read, the owner has no basis of any role and,
// when given, the Film revision and the Person authority are those the basis was read under. A replay writes nothing.
export function baselineInsertStatement({filmId,versionId=null,generationEventId=null,basis,observedAt,recordedAt=observedAt,revision=null,personAuthority=null}){
 const column=versionId?'version_id':'current_fingerprint_generation_id',owner=versionId||generationEventId;
 const where=['EXISTS (SELECT 1 FROM film_prediction_pointer p WHERE p.film_id=? AND p.state=\'present\' AND p.'+column+'=?)',
  'NOT EXISTS (SELECT 1 FROM film_prediction_basis b WHERE b.film_id=? AND b.version_id IS ? AND b.generation_event_id IS ?)'];
 const guards=[filmId,owner,filmId,versionId,generationEventId];
 if(revision!==null){where.push('COALESCE((SELECT revision FROM canonical_revision WHERE kind=\'film\' AND id=?),0)=?');guards.push(filmId,revision);}
 if(personAuthority){where.push('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode=? AND generation=?)');guards.push(personAuthority.mode,personAuthority.generation);}
 const sql='INSERT INTO film_prediction_basis (film_id,version_id,generation_event_id,role,basis_status,observed_at,'+BASIS_COLUMNS.join(',')+',recorded_at) SELECT ?,?,?,?,?,?,'+BASIS_COLUMNS.map(()=>'?').join(',')+',? WHERE '+where.join(' AND ');
 return [sql,[filmId,versionId,generationEventId,'observed_baseline','observed_unproven_interval',observedAt,...BASIS_COLUMNS.map(name=>basis[name]??null),recordedAt,...guards]];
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
 const [sql,binds]=baselineInsertStatement({filmId,versionId,generationEventId,basis:decision.baseline.basis,observedAt});
 try{await db.prepare(sql).bind(...binds).run();}
 catch(error){return refuse(String(error?.message||error).includes('film_prediction_baseline_over_generated')?'generated_with_present':'write_failed',{detail:String(error?.message||error).slice(0,120)});}
 // nothing inserted: the pointer no longer names this owner, or the owner already has a basis
 const landed=(await db.prepare(versionId?'SELECT observed_at FROM film_prediction_basis WHERE film_id=? AND version_id=? AND role=\'observed_baseline\'':'SELECT observed_at FROM film_prediction_basis WHERE film_id=? AND generation_event_id=? AND role=\'observed_baseline\'').bind(filmId,ownerBind).all())?.results?.[0];
 if(landed?.observed_at!==observedAt)return {ok:true,written:false,...decision,baseline:{written:false,reason:'pointer_moved_or_already_recorded'}};
 return {ok:true,written:true,...decision};
}
