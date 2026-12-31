// AIR-893: the diagnostics export of the relational film predictions (ADR 0245). Read only; the caller has already established that the prediction domain is D1.
// Its own module: the legacy document writer (prediction-d1.js) does not name the relational tables, and the repository is not part of this route.
import {notRemoved} from './film-removal-sql.js';

// AIR-893: the diagnostics export pages the current relational prediction of every Film (ADR 0245), in film_id order, with the last id as its cursor.
// One bounded SELECT: the pointer, the version it names with its assessment, and the current fingerprint generation with its content. A conflict pointer has no version. Removed Films are left out.
const EXPORT_PREDICTIONS_SQL='SELECT p.film_id,p.state,p.reason,p.version_id,p.current_fingerprint_generation_id,p.updated_at,v.predicted_rating,v.probability_4plus,v.confidence,v.profile_version,v.profile_hash,v.prediction_prompt_version,v.run_id,v.generated_at,v.bound_fingerprint_generation_id,v.bound_fingerprint_hash,v.bound_fingerprint_schema_version,v.payload_json,v.payload_sha256,a.assessment_json,g.fingerprint_hash,g.schema_version,g.prompt_version,g.generated_at AS fingerprint_generated_at,g.invalidated_at,f.features_json FROM film_prediction_pointer p LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id LEFT JOIN film_prediction_assessment a ON a.film_id=p.film_id AND a.version_id=p.version_id LEFT JOIN film_prediction_fingerprint_generation g ON g.film_id=p.film_id AND g.generation_event_id=p.current_fingerprint_generation_id LEFT JOIN film_prediction_fingerprint f ON f.film_id=g.film_id AND f.fingerprint_hash=g.fingerprint_hash WHERE p.film_id>? AND '+notRemoved('p.film_id')+' ORDER BY p.film_id LIMIT ?';
const exportedPrediction=row=>{
 const json=text=>text==null?null:JSON.parse(text);
 return {filmId:row.film_id,updatedAt:row.updated_at,value:{state:row.state,reason:row.reason,
  version:row.version_id==null?null:{versionId:row.version_id,predictedRating:row.predicted_rating,probability4Plus:row.probability_4plus,confidence:row.confidence,profileVersion:row.profile_version,profileHash:row.profile_hash,predictionPromptVersion:row.prediction_prompt_version,runId:row.run_id,generatedAt:row.generated_at,boundFingerprint:{generationId:row.bound_fingerprint_generation_id,hash:row.bound_fingerprint_hash,schemaVersion:row.bound_fingerprint_schema_version},payloadSha256:row.payload_sha256,payload:json(row.payload_json),assessment:json(row.assessment_json)},
  currentFingerprint:row.current_fingerprint_generation_id==null?null:{generationId:row.current_fingerprint_generation_id,hash:row.fingerprint_hash,schemaVersion:row.schema_version,promptVersion:row.prompt_version,generatedAt:row.fingerprint_generated_at,invalidatedAt:row.invalidated_at,features:json(row.features_json)}}};
};
export async function exportFilmPredictions(env,{cursor=null,limit}){
 if(cursor!==null&&!/^[A-Za-z0-9_:.-]{1,200}$/.test(cursor))return {invalidCursor:true};
 const rows=(await env.DB.prepare(EXPORT_PREDICTIONS_SQL).bind(cursor??'',limit+1).all()).results;
 const page=rows.slice(0,limit);
 return {nextCursor:rows.length>limit?page[page.length-1].film_id:null,records:page.map(exportedPrediction)};
}
