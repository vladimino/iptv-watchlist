// ADR 0318: what the Worker prediction executor keeps: the facts extracted for a Film, its spend, and the TMDB collection of a Film (migration 0117).
// The caller is src/prediction-executor.js, disabled by default. Before the schema exists every entry point does nothing.
import {database,many,one} from './film-person-authority.js';

const NO_SCHEMA=/no such table: (main\.)?(film_prediction_research|prediction_spend|film_tmdb_collection)\b/;
const inert=async(work,value)=>{try{return await work();}catch(error){if(NO_SCHEMA.test(String(error?.message)+' '+String(error?.cause?.message)))return value;throw error;}};

export const writeResearch=(env,{filmId,inputDigest,model,facts,sources,now})=>inert(async()=>{
 await database(env).prepare('INSERT INTO film_prediction_research (film_id,input_digest,model,facts_json,sources_json,extracted_at) VALUES (?,?,?,?,?,?) ON CONFLICT (film_id) DO UPDATE SET input_digest=excluded.input_digest,model=excluded.model,facts_json=excluded.facts_json,sources_json=excluded.sources_json,extracted_at=excluded.extracted_at')
  .bind(filmId,inputDigest,model,JSON.stringify(facts),JSON.stringify(sources),now).run();
 return 'written';
},'inert');

export const readResearch=(env,filmId)=>inert(async()=>{
 const row=await one(database(env),'SELECT input_digest,model,facts_json,sources_json,extracted_at FROM film_prediction_research WHERE film_id=?',[filmId]);
 return row?{inputDigest:row.input_digest,model:row.model,facts:JSON.parse(row.facts_json),sources:JSON.parse(row.sources_json),extractedAt:row.extracted_at}:null;
},null);

// One atomic increment per paid call. The amount is what the call cost, rounded up to a millionth of a dollar.
export const recordSpend=(env,{service,usd,now})=>inert(async()=>{
 const micro=Math.ceil(Number(usd)*1e6);
 if(!Number.isSafeInteger(micro)||micro<0)throw new Error('invalid_spend');
 await database(env).prepare('INSERT INTO prediction_spend (month,service,calls,micro_usd,updated_at) VALUES (?,?,1,?,?) ON CONFLICT (month,service) DO UPDATE SET calls=calls+1,micro_usd=micro_usd+excluded.micro_usd,updated_at=excluded.updated_at')
  .bind(now.slice(0,7),service,micro,now).run();
 return 'written';
},'inert');

// Settles a reservation against what the call really cost (or gives it back); the call stays counted.
export const adjustSpend=(env,{service,usd,now})=>inert(async()=>{
 const micro=Math.round(Number(usd)*1e6);
 if(!Number.isSafeInteger(micro))throw new Error('invalid_spend');
 await database(env).prepare('UPDATE prediction_spend SET micro_usd=MAX(0,micro_usd+?),updated_at=? WHERE month=? AND service=?').bind(micro,now,now.slice(0,7),service).run();
 return 'written';
},'inert');

// The month's total over both services, and the first month with any spend (the limit of ADR 0318 differs for it). null: no schema, so no spending is allowed.
export const readSpend=(env,now)=>inert(async()=>{
 const row=await one(database(env),'SELECT COALESCE((SELECT SUM(micro_usd) FROM prediction_spend WHERE month=?),0) AS micro,(SELECT MIN(month) FROM prediction_spend) AS first',[now.slice(0,7)]);
 return {month:now.slice(0,7),usd:Number(row.micro)/1e6,firstMonth:row.first??null};
},null);

// observed_at is when the current value was first observed; an unchanged re-observation does not move it, so it is not a refresh age.
export const writeFilmCollection=(env,{filmId,tmdbId,collectionId,now})=>inert(async()=>{
 await database(env).prepare('INSERT INTO film_tmdb_collection (film_id,tmdb_id,collection_id,observed_at) VALUES (?,?,?,?) ON CONFLICT (film_id) DO UPDATE SET tmdb_id=excluded.tmdb_id,collection_id=excluded.collection_id,observed_at=excluded.observed_at WHERE film_tmdb_collection.tmdb_id<>excluded.tmdb_id OR film_tmdb_collection.collection_id IS NOT excluded.collection_id')
  .bind(filmId,String(tmdbId),collectionId??null,now).run();
 return 'written';
},'inert');

// The other Films of the same series. A row whose TMDB id is no longer the one trusted anchor of its Film does not count.
const CURRENT="EXISTS (SELECT 1 FROM film_external_id x WHERE x.film_id=c.film_id AND x.scheme='tmdb' AND x.value=c.tmdb_id AND x.trusted=1 AND x.conflicting=0)";
export const readSeriesFilmIds=(env,filmId,limit=50)=>inert(async()=>(await many(database(env),
 `SELECT o.film_id FROM film_tmdb_collection c JOIN film_tmdb_collection o ON o.collection_id=c.collection_id AND o.film_id<>c.film_id WHERE c.film_id=? AND ${CURRENT} AND ${CURRENT.replaceAll('c.','o.')} ORDER BY o.film_id LIMIT ?`,[filmId,limit])).map(row=>row.film_id),[]);
