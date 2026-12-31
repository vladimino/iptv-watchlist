import {readSchemaFact} from './schema-fact.js';

// ADR 0333 decisions 16 and 18. The EPG scan keeps, for every title-matched showing, what its XMLTV record carried (`airing_context`, migration 0125), so a later owner correction can be studied.
// The three tables of the migration are probed: while any is absent the scan collects nothing and writes nothing. A failure is logged and skipped, so this never fails a publication.
const TABLES_SQL="SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('airing_press','airing_press_intent','airing_context')";
// Only a new or changed row is written. The rows go as one JSON parameter per chunk, far below the D1 value limit at 2 KiB a context.
export const UPSERT_SQL="INSERT INTO airing_context (channel_id,start_ms,end_ms,context_json) SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?) WHERE true"
 +' ON CONFLICT(channel_id,start_ms) DO UPDATE SET end_ms=excluded.end_ms,context_json=excluded.context_json WHERE airing_context.end_ms IS NOT excluded.end_ms OR airing_context.context_json IS NOT excluded.context_json';
export const EXPIRE_SQL='DELETE FROM airing_context WHERE end_ms<?';
export const CHUNK_ROWS=200;
export const KEPT_AFTER_END_MS=72*3600000;

function log(event,fields){try{console.log(JSON.stringify({event,...fields}));}catch{}}

export async function airingTablesPresent(env){
 const db=env?.DB;if(!db)return false;
 try{return await readSchemaFact(db,'airing_correction.tables',async()=>Number((await db.prepare(TABLES_SQL).bind().first())?.n)===3);}catch{return false;}
}

// `rows` are `{channelId,start,end,context}` with `context` already a JSON string of at most 2 KiB (`scanEPG`).
export async function writeAiringContext(env,rows,now){
 let changed=0,expired=0,failed=false;
 const fail=(part,error)=>{failed=true;log('airing_context_write_failed',{part,rows:rows.length,changed,error:String(error?.message||error).slice(0,160)});};
 try{
  for(let at=0;at<rows.length;at+=CHUNK_ROWS){
   const chunk=JSON.stringify(rows.slice(at,at+CHUNK_ROWS).map(row=>[row.channelId,row.start,row.end,row.context]));
   changed+=Number((await env.DB.prepare(UPSERT_SQL).bind(chunk).run())?.meta?.changes)||0;
  }
 }catch(error){fail('upsert',error);}
 // Expiry does not depend on the upsert: a row that cannot be written must not keep old rows alive.
 try{expired=Number((await env.DB.prepare(EXPIRE_SQL).bind(now-KEPT_AFTER_END_MS).run())?.meta?.changes)||0;}catch(error){fail('expire',error);}
 if(!failed)log('airing_context_write',{rows:rows.length,changed,expired});
}
