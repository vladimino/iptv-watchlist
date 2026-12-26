// The 0064 rows of one Film's current prediction, as SQL for the Finds page tests (the page reads the pointer and the version columns; no body is verified there).
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const AT='2026-12-20T00:00:00.000Z';
export function filmPredictionSql(filmId,key,{rating,chance=.8,confidence='high',stale=false,conflict=false}){
 const hash=Number(key).toString(16).padStart(64,'0');
 return `INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q(filmId)},'${hash}','{}','${hash}','${AT}');`
  +`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,created_at) VALUES (${q(filmId)},'g','${hash}',1,1,'legacy_import','unknown','${AT}');`
  +`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(filmId)},'${hash}',${rating},${chance},${q(confidence)},1,'${hash}',1,'g','${hash}',1,${q(JSON.stringify(stale?{stale:true}:{}))},'${hash}','${AT}');`
  +(conflict?`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES (${q(filmId)},'conflict','material_disagreement','${AT}');`
    :`INSERT INTO film_prediction_pointer (film_id,state,version_id,updated_at) VALUES (${q(filmId)},'present','${hash}','${AT}');`);
}
