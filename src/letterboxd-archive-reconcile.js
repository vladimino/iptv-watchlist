// AIR-1224 (ADR 0292 amendment of 28 December 2026): after every film of an archive is written, a Film that holds a rating, a watched mark or a Diary viewing and is not in the archive
// loses them. Absence is absence from the archive, never a failure to recognise: a Film is left as it is whenever the archive could still hold it, and everything learned at or after
// the export time stays. The import job calls it, one bounded chunk per step, before its parsed rows are deleted. Each step reads the marks once (no statement per Film) and decides
// again from what is stored, so a repeated step is safe. Prior values: the rating history, and the job's own record of each cleared Film. No schema of its own: the records are rows of
// `letterboxd_import_unrecognised` with a `marks_*` reason (`file` holds the JSON of what was removed).
import {readFactStates,bulkFactStatements,observe} from './personal-facts.js';
import {viewingMarker,VIEWING_COLUMNS} from './personal-diary.js';
import {displayTitles} from './canonical-read-model.js';
import {normalizeFilmSearchText} from './domain/film-search.js';

export const RECONCILE_FILMS=100;
// A wrong or partial archive must not empty the catalog: more than this many Films to clear and the job removes nothing.
export const RECONCILE_FLOOR=50;
export const RECONCILE_SHARE=0.05;
export const MARKS_REMOVED='marks_removed';
export const MARKS_KEPT='marks_kept';
export const MARKS_UNCHECKED='marks_unchecked';
const all=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results||[];
const one=async(db,sql,params=[])=>(await all(db,sql,params))[0]??null;
const commit=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));
const IN='IN (SELECT value FROM json_each(?))';
const RECORD_SQL="INSERT OR IGNORE INTO letterboxd_import_unrecognised (job_id,item_key,reason,file,record,code,name,year) SELECT ?,json_extract(j.value,'$.key'),json_extract(j.value,'$.reason'),json_extract(j.value,'$.file'),NULL,json_extract(j.value,'$.code'),json_extract(j.value,'$.name'),json_extract(j.value,'$.year') FROM json_each(?) j";
const record=(jobId,items)=>[RECORD_SQL,[jobId,JSON.stringify(items)]];

// Why the archive cannot prove absence at all, or null. A watched row or a Diary row that cannot be read could name any Film.
function unprovable(rows,skipped){
 if(!rows.some(row=>row.watched===1))return 'no_watched';
 return skipped.some(row=>row.file==='watched.csv'||!row.name)?'unreadable_rows':null;
}

// The Films that hold a mark and have nothing learned at or after the export time.
async function markedBefore(db,generatedAt){
 const facts=await all(db,'SELECT film_id,kind,value,observed_at,ingested_at,updated_at FROM personal_fact');
 const viewings=await all(db,'SELECT film_id,viewing_key,rev,watched_date,identity_lid,first_observed_at,updated_at FROM personal_viewing');
 const floors=await all(db,'SELECT film_id,observed_at,updated_at FROM personal_floor');
 const limit=Date.parse(generatedAt),newer=new Set(),films=new Map();
 const learned=row=>{if([row.observed_at,row.ingested_at,row.updated_at,row.first_observed_at].some(at=>at&&Date.parse(at)>=limit))newer.add(row.film_id);};
 const of=id=>{if(!films.has(id))films.set(id,{rating:null,watched:false,viewings:[]});return films.get(id);};
 for(const row of facts){
  learned(row);
  if(row.kind==='rating'&&row.value!==null)of(row.film_id).rating=Number(row.value);
  if(row.kind==='watched'&&Number(row.value)===1)of(row.film_id).watched=true;
 }
 for(const row of viewings){learned(row);of(row.film_id).viewings.push(row);}
 for(const row of floors)learned(row);
 const total=films.size;
 for(const id of newer)films.delete(id);
 return {films,total};
}

// The Films the archive holds: by the Film its rows were written to, and by every claim or remembered code of one of its codes, followed through merges.
async function filmsOfArchive(db,rows){
 const codes=JSON.stringify(rows.map(row=>row.code));
 const held=new Set(rows.map(row=>row.film_id).filter(Boolean));
 for(const row of await all(db,"SELECT film_id FROM film_external_id WHERE scheme='letterboxd' AND value "+IN,[codes]))held.add(row.film_id);
 for(const row of await all(db,'SELECT film_id FROM letterboxd_film_code WHERE code '+IN,[codes]))held.add(row.film_id);
 for(const row of await all(db,'SELECT to_film_id FROM film_redirect WHERE from_id '+IN,[JSON.stringify([...held])]))held.add(row.to_film_id);
 return held;
}

const yearsAgree=(a,b)=>!a||!b||Math.abs(a-b)<=1;
// Of the Films the archive does not hold by code: those that an entry nobody recognised could still be.
// A Film with its own Letterboxd code is another work unless the entry names its TMDB id, or its name and year. A Film without one is told apart by the year alone.
async function doubtfulFilms(db,ids,unresolved,claims,years){
 if(!unresolved.length)return new Set();
 const json=JSON.stringify(ids);
 const terms=JSON.stringify([...new Set(unresolved.map(item=>item.term).filter(Boolean))]);
 const names=new Map();
 const add=(id,term)=>{if(!names.has(id))names.set(id,new Set());names.get(id).add(term);};
 const wanted=new Set(ids);
 for(const row of await all(db,"SELECT film_id,term FROM film_search_term WHERE kind='name' AND term "+IN,[terms]))if(wanted.has(row.film_id))add(row.film_id,row.term);
 for(const row of await all(db,'SELECT id,original_title FROM film WHERE id '+IN,[json]))add(row.id,normalizeFilmSearchText(row.original_title));
 return new Set(ids.filter(id=>{
  const own=claims.filter(claim=>claim.film_id===id),year=years.get(id)??null;
  if(!own.some(claim=>claim.scheme==='letterboxd'&&claim.trusted===1&&!claim.conflicting))return unresolved.some(item=>yearsAgree(item.year,year));
  const tmdb=new Set(own.filter(claim=>claim.scheme!=='letterboxd').map(claim=>String(claim.value)));
  return unresolved.some(item=>item.tmdb.some(value=>tmdb.has(value))||yearsAgree(item.year,year)&&!!names.get(id)?.has(item.term));
 }));
}

async function titlesOf(env,db,ids){
 const titles=new Map((await all(db,'SELECT id,original_title FROM film WHERE id '+IN,[JSON.stringify(ids)])).map(row=>[row.id,row.original_title]));
 try{for(const [id,title] of (await displayTitles(env,ids)).titles)if(title?.value)titles.set(id,title.value);}
 catch{/* the original titles are kept */}
 return titles;
}

// One step. Answers true after a chunk was written (ask again) and false when nothing is left to remove. `fence` is the job's ownership statement, the first of every batch.
export async function reconcileStep({db,env},job,at,fence){
 const rows=await all(db,'SELECT code,name,year,watched,state,film_id,identity_json FROM letterboxd_import_film WHERE job_id=?',[job.id]);
 const skipped=await all(db,"SELECT reason,file,name,year FROM letterboxd_import_unrecognised WHERE job_id=? AND file IN ('watched.csv','diary.csv') AND reason<>'viewing_on_other_film'",[job.id]);
 // The start of the job found the archive of another account.
 if(await one(db,'SELECT 1 AS found FROM letterboxd_import_unrecognised WHERE job_id=? AND item_key=?',[job.id,MARKS_UNCHECKED]))return false;
 const blocked=unprovable(rows,skipped);
 if(blocked){
  await commit(db,[fence,record(job.id,[{key:MARKS_UNCHECKED,reason:MARKS_UNCHECKED+':'+blocked,file:null,code:null,name:null,year:null}])]);
  return false;
 }
 await viewingMarker(env);
 const {films:marked,total}=await markedBefore(db,job.generated_at);
 const held=await filmsOfArchive(db,rows);
 // A viewing that names a code of the archive belongs to a film of the archive, whatever Film holds it.
 const codes=new Set(rows.map(row=>row.code));
 const absent=[...marked].filter(([id,film])=>!held.has(id)&&!film.viewings.some(viewing=>codes.has(viewing.identity_lid))).map(([id])=>id);
 if(!absent.length)return false;
 const json=JSON.stringify(absent);
 const claims=await all(db,"SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE film_id "+IN+" AND scheme IN ('letterboxd','tmdb','tmdb_tv')",[json]);
 const years=new Map((await all(db,'SELECT film_id,year FROM film_metadata WHERE film_id '+IN,[json])).map(row=>[row.film_id,row.year]));
 const unresolved=[...rows.filter(row=>row.state!=='done'||!row.film_id).map(row=>({name:row.name,year:row.year,tmdb:row.identity_json?JSON.parse(row.identity_json).tmdb??[]:[]})),
  ...skipped.map(row=>({name:row.name,year:row.year,tmdb:[]}))].map(item=>({...item,term:normalizeFilmSearchText(item.name)}));
 const doubtful=await doubtfulFilms(db,absent,unresolved,claims,years);
 const codeOf=id=>claims.find(claim=>claim.film_id===id&&claim.scheme==='letterboxd'&&claim.trusted===1&&!claim.conflicting)?.value??null;
 const clearable=absent.filter(id=>!doubtful.has(id)).sort();
 // Decided once, over the whole set, before the first chunk.
 if(clearable.length>Math.max(RECONCILE_FLOOR,total*RECONCILE_SHARE)
   &&!await one(db,'SELECT 1 AS found FROM letterboxd_import_unrecognised WHERE job_id=? AND reason=? LIMIT 1',[job.id,MARKS_REMOVED])){
  await commit(db,[fence,record(job.id,[{key:MARKS_UNCHECKED,reason:MARKS_UNCHECKED+':too_many:'+clearable.length,file:null,code:null,name:null,year:null}])]);
  return false;
 }
 const removable=clearable.slice(0,RECONCILE_FILMS);
 if(!removable.length){
  const kept=[...doubtful].sort(),titles=await titlesOf(env,db,kept);
  if(kept.length)await commit(db,[fence,record(job.id,kept.map(id=>({key:'marks:'+id,reason:MARKS_KEPT,file:null,code:codeOf(id),name:titles.get(id)??null,year:years.get(id)??null})))]);
  return false;
 }

 const states=await readFactStates(env,removable);
 const items=[];
 for(const id of removable){
  const film=marked.get(id);
  for(const [kind,set,value] of [['rating',film.rating!==null,null],['watched',film.watched,false]]){
   if(set)items.push({filmId:id,kind,observation:await observe({factKey:id,fact:kind,value,observedAt:job.generated_at,source:'letterboxd_export',sourceRef:job.archive_sha256}),sourceKey:'letterboxd_export:'+job.archive_sha256});
  }
 }
 const viewed=JSON.stringify(removable.map(id=>({f:id,n:marked.get(id).viewings.length,r:marked.get(id).viewings.reduce((sum,row)=>sum+row.rev,0)})));
 const stored=new Map();
 for(const row of await all(db,'SELECT '+VIEWING_COLUMNS+' FROM personal_viewing WHERE film_id '+IN,[JSON.stringify(removable)])){
  if(!stored.has(row.film_id))stored.set(row.film_id,[]);
  stored.get(row.film_id).push(row);
 }
 const titles=await titlesOf(env,db,removable);
 const records=removable.map(id=>{
  const film=marked.get(id);
  return {key:'marks:'+id,reason:MARKS_REMOVED,code:codeOf(id),name:titles.get(id)??null,year:years.get(id)??null,
   file:JSON.stringify({filmId:id,rating:film.rating,watched:film.watched,viewings:stored.get(id)??[]})};
 });
 const ratings=removable.filter(id=>marked.get(id).rating!==null).length;
 await commit(db,[fence,
  // A mark learned or a viewing changed since the read refuses the whole chunk; the retry decides again.
  ["UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_fact WHERE film_id "+IN+" AND updated_at>=?) AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE (SELECT COUNT(*) FROM personal_viewing WHERE film_id=json_extract(j.value,'$.f'))<>json_extract(j.value,'$.n') OR (SELECT COALESCE(SUM(rev),0) FROM personal_viewing WHERE film_id=json_extract(j.value,'$.f'))<>json_extract(j.value,'$.r')) THEN 1 ELSE 0 END WHERE id=1",[JSON.stringify(removable),job.generated_at,viewed]],
  ...bulkFactStatements(states,items,{now:()=>at}).statements,
  ['DELETE FROM personal_viewing WHERE film_id '+IN,[JSON.stringify(removable)]],
  record(job.id,records),
  ['UPDATE letterboxd_import_watermark SET generated_at=? WHERE id=1 AND generated_at<?',[job.generated_at,job.generated_at]],
  ['UPDATE letterboxd_import_job SET paused_reason=NULL,ratings_removed=ratings_removed+?,updated_at=? WHERE id=?',[ratings,at,job.id]]]);
 return true;
}
