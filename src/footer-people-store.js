// AIR-1152 (ADR NNNN). The «Люди» numbers of the footer are too heavy to count per request, so the hourly cron counts them and stores one row of
// `projection_run`; the footer GET reads that row by primary key and dates every number. Two groups with their own time and cadence:
//   queue (hourly): the runnable partial index `person_enrichment_state_runnable`, about 0.94 million rows read in 2.8 s on the volume of 25 December 2026
//                   (it shrinks as the queue drains);
//   full (every 6 h): the whole Person work state, the search index, the portraits and the Film decisions, about 2.6 million rows read.
// A group is written whole or not at all: a failed statement keeps the previous numbers and their time, and only the attempt is stamped, so it is not
// retried before its next turn.
const FOOTER_PEOPLE_PROJECTION='footer_people_snapshot';
// Ten minutes of slack, so a cron tick that fires slightly early does not skip its turn.
export const FOOTER_PEOPLE_EVERY_MS=Object.freeze({queue:3600000-600000,full:6*3600000-600000});
export const FOOTER_PEOPLE_SQL=Object.freeze({
 queue:"SELECT COUNT(DISTINCT CASE WHEN part='name' THEN person_id END) AS nameQueued,COUNT(DISTINCT CASE WHEN part='portrait' THEN person_id END) AS portraitQueued,COUNT(DISTINCT CASE WHEN failures>0 THEN person_id END) AS deferred FROM person_enrichment_state INDEXED BY person_enrichment_state_runnable WHERE part<>'person' AND status IN ('due','deferred_repair')",
 // The search index holds one row per live Person; a Cyrillic sort key is a Russian (preferred or original) name. A closed index gives no numbers.
 names:"SELECT COUNT(*) AS total,SUM(CASE WHEN unnamed=0 AND sort_key GLOB '*[а-яё]*' THEN 1 ELSE 0 END) AS russian FROM person_search_sort WHERE EXISTS (SELECT 1 FROM person_search_state WHERE id=1 AND state='open')",
 portraits:"SELECT COUNT(DISTINCT r.person_id) AS n FROM person_portrait_source p JOIN person_record r ON r.record_id=p.record_id WHERE p.status='present'",
 // «нет в источниках»: nothing is queued and a name or portrait lookup ended with nothing and none wrote one.
 work:"SELECT SUM(decision) AS needsDecision,SUM(CASE WHEN queued=0 AND ((ng=1 AND nw=0) OR (pg=1 AND pw=0)) THEN 1 ELSE 0 END) AS absent FROM (SELECT person_id,MAX(status='needs_attention') AS decision,MAX(status IN ('due','deferred_repair','needs_attention')) AS queued,MAX(part='name' AND status='complete_with_gaps') AS ng,MAX(part='name' AND status='complete') AS nw,MAX(part='portrait' AND (status='complete_with_gaps' OR (status='complete' AND reason IS 'absent'))) AS pg,MAX(part='portrait' AND status='complete' AND reason IS NOT 'absent') AS pw FROM person_enrichment_state WHERE part<>'person' GROUP BY person_id)",
 // Films of the whole catalogue whose metadata stopped for a decision (the Admin «metadata failed» predicate).
 films:"SELECT COUNT(DISTINCT film_id) AS n FROM catalog_enrichment_state f WHERE part IN ('core','credits') AND status='needs_attention' AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.film_id)"
});
const count=number=>Number.isInteger(number)&&number>=0?number:null;
async function stored(db){
 const row=await db.prepare('SELECT summary_json FROM projection_run WHERE projection=?').bind(FOOTER_PEOPLE_PROJECTION).first();
 try{return JSON.parse(row?.summary_json??'null')||{};}catch{return {};}
}
export async function readFooterPeople(env){
 const db=database(env);
 if(!db)return null;
 const {queue=null,full=null}=await stored(db);
 return queue||full?{queue,full}:null;
}
export async function refreshFooterPeople(env,{now=Date.now()}={}){
 const db=database(env);
 if(!db)return {refreshed:[],reason:'no_database'};
 const value=await stored(db),refreshed=[],failed=[];
 const due=group=>!(now-Date.parse(value[group+'TriedAt'])<FOOTER_PEOPLE_EVERY_MS[group]);
 const first=async sql=>await db.prepare(sql).first()||{};
 const counts={
  queue:async()=>{const row=await first(FOOTER_PEOPLE_SQL.queue);return {nameQueued:count(row.nameQueued),portraitQueued:count(row.portraitQueued),deferred:count(row.deferred)};},
  full:async()=>{
   const names=await first(FOOTER_PEOPLE_SQL.names),portraits=await first(FOOTER_PEOPLE_SQL.portraits),work=await first(FOOTER_PEOPLE_SQL.work),films=await first(FOOTER_PEOPLE_SQL.films);
   return {...(names.total>0?{total:count(names.total),russian:count(names.russian)}:{}),portraits:count(portraits.n),absent:count(work.absent??0),needsDecision:count(work.needsDecision??0),filmNeedsDecision:count(films.n)};
  }
 };
 for(const group of ['queue','full']){
  if(!due(group))continue;
  const at=new Date(now).toISOString();value[group+'TriedAt']=at;
  try{value[group]={at,...await counts[group]()};refreshed.push(group);}catch{failed.push(group);}
 }
 if(!refreshed.length&&!failed.length)return {refreshed,reason:'fresh'};
 await db.prepare('INSERT INTO projection_run (projection,finished_at,outcome,summary_json) VALUES (?,?,?,?) ON CONFLICT (projection) DO UPDATE SET finished_at=excluded.finished_at,outcome=excluded.outcome,summary_json=excluded.summary_json').bind(FOOTER_PEOPLE_PROJECTION,new Date(now).toISOString(),failed.length?'partial':'complete',JSON.stringify(value)).run();
 return {refreshed,failed};
}
