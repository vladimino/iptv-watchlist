// AIR-1152. The «Люди» numbers of the footer are heavy to count (the whole Person work state), so they are counted by the hourly cron at most once per
// `FOOTER_PEOPLE_MAX_AGE_MS` and stored as one small row of `projection_run`; the footer reads that row by primary key and says when it was counted.
// One count reads about 2.5 million rows on the 25 Dec 2026 volume (the work statement 2.2 million in 3.9 s, the search index 0.23 million) and writes one row:
// at most 4 counts a day, about 300 million rows a month. A failed count keeps the previous row.
const FOOTER_PEOPLE_PROJECTION='footer_people_snapshot',FOOTER_PEOPLE_MAX_AGE_MS=6*3600000;
const FOOTER_PEOPLE_SQL=Object.freeze({
 // The search index holds one row per live Person; a Cyrillic sort key is a Russian (preferred or original) name.
 names:"SELECT COUNT(*) AS total,SUM(CASE WHEN unnamed=0 AND sort_key GLOB '*[а-яё]*' THEN 1 ELSE 0 END) AS russian FROM person_search_sort WHERE EXISTS (SELECT 1 FROM person_search_state WHERE id=1 AND state='open')",
 portraits:"SELECT COUNT(DISTINCT r.person_id) AS n FROM person_portrait_source p JOIN person_record r ON r.record_id=p.record_id WHERE p.status='present'",
 // «нет в источниках»: nothing is queued and a name or portrait lookup ended with nothing and none wrote one.
 work:"SELECT SUM(nq) AS nameQueued,SUM(pq) AS portraitQueued,SUM(failed) AS deferred,SUM(CASE WHEN queued=0 AND ((ng=1 AND nw=0) OR (pg=1 AND pw=0)) THEN 1 ELSE 0 END) AS absent FROM (SELECT person_id,MAX(part='name' AND status IN ('due','deferred_repair')) AS nq,MAX(part='portrait' AND status IN ('due','deferred_repair')) AS pq,MAX(status IN ('due','deferred_repair') AND failures>0) AS failed,MAX(status IN ('due','deferred_repair','needs_attention')) AS queued,MAX(part='name' AND status='complete_with_gaps') AS ng,MAX(part='name' AND status='complete') AS nw,MAX(part='portrait' AND (status='complete_with_gaps' OR (status='complete' AND reason IS 'absent'))) AS pg,MAX(part='portrait' AND status='complete' AND reason IS NOT 'absent') AS pw FROM person_enrichment_state WHERE part<>'person' GROUP BY person_id)"
});
export async function readFooterPeople(env){
 const db=database(env);
 if(!db)return null;
 const row=await db.prepare('SELECT summary_json FROM projection_run WHERE projection=?').bind(FOOTER_PEOPLE_PROJECTION).first();
 return row?.summary_json?JSON.parse(row.summary_json):null;
}
export async function refreshFooterPeople(env,{now=Date.now()}={}){
 const db=database(env);
 if(!db)return {refreshed:false,reason:'no_database'};
 const previous=await readFooterPeople(env).catch(()=>null);
 if(now-Date.parse(previous?.at)<FOOTER_PEOPLE_MAX_AGE_MS)return {refreshed:false,reason:'fresh'};
 const value={at:new Date(now).toISOString()},count=number=>Number.isInteger(number)&&number>=0?number:null;
 // Each number has its own statement and its own failure: a missing table leaves its numbers out, never zero.
 const read=async(sql,use)=>{try{use(await db.prepare(sql).first()||{});}catch{/* unknown: no row in the footer */}};
 await read(FOOTER_PEOPLE_SQL.names,row=>{if(row.total>0){value.total=count(row.total);value.russian=count(row.russian);}});
 await read(FOOTER_PEOPLE_SQL.portraits,row=>{value.portraits=count(row.n);});
 await read(FOOTER_PEOPLE_SQL.work,row=>{for(const key of ['nameQueued','portraitQueued','deferred','absent'])value[key]=count(row[key]);});
 if(Object.keys(value).length===1)return {refreshed:false,reason:'unreadable'};
 await db.prepare('INSERT INTO projection_run (projection,finished_at,outcome,summary_json) VALUES (?,?,?,?) ON CONFLICT (projection) DO UPDATE SET finished_at=excluded.finished_at,outcome=excluded.outcome,summary_json=excluded.summary_json').bind(FOOTER_PEOPLE_PROJECTION,value.at,'complete',JSON.stringify(value)).run();
 return {refreshed:true};
}
