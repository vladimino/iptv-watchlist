// The one-press Letterboxd archive import job (AIR-1078; ADR 0292 sections 3 to 5). POST stores the job and the parsed rows, a Workflow writes them in film chunks,
// the two-minute tick restarts a dead instance. The merge rules are the engine's (domain/letterboxd-archive-import.js), the writers are the set-based forms of the one
// fact writer and the viewing writer. Every chunk commits its facts, viewings, rows, counts and the watermark in ONE batch, so a repeated step writes nothing twice.
// Only films already identified are written here; the others are listed as not in the catalog (their admission is the next slice).
// Closed until the owner approves the first production import: LETTERBOXD_ARCHIVE_IMPORT must be exactly `on`, otherwise nothing is stored, started or restarted.
// Contract: docs/reference/integrations/letterboxd-export.md.
import {database} from './film-person-authority.js';
import {readImportArchive,planImport} from './domain/letterboxd-archive-import.js';
import {readFactStates,bulkFactStatements,rowObservation} from './personal-facts.js';
import {viewingMarker,bulkViewingStatements,viewingRowToEntry,VIEWING_COLUMNS} from './personal-diary.js';

export const CHUNK_FILMS=200;
// D1 statements one Workflow instance issues before it hands over to a successor (the pattern of ADR 0094), well under the 1,000 queries of one invocation.
export const INSTANCE_STATEMENT_BUDGET=600;
export const MAX_INSTANCES=60;
const ROWS_PER_STATEMENT=500;
const STALE_MS=120000;
const ALIVE=new Set(['queued','running','waiting','waitingForPause','paused']);
const ACTIVE="state IN ('running','paused')";

export const importEnabled=env=>env?.LETTERBOXD_ARCHIVE_IMPORT==='on';
const nowIso=now=>new Date(now??Date.now()).toISOString();

// Counts every statement handed to D1, for the instance budget.
function counted(env){
 const db=database(env),counter={statements:0};
 const wrap=statement=>({inner:statement,bind:(...params)=>wrap(statement.bind(...params)),first:()=>{counter.statements++;return statement.first();},all:()=>{counter.statements++;return statement.all();},run:()=>{counter.statements++;return statement.run();}});
 const handle={prepare:sql=>wrap(db.prepare(sql)),batch:list=>{counter.statements+=list.length;return db.batch(list.map(item=>item.inner));}};
 return {db:handle,env:{...env,DB:handle},counter};
}
const all=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results||[];
const one=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).first())??null;
const commit=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));
const chunks=(list,size)=>Array.from({length:Math.ceil(list.length/size)},(_,index)=>list.slice(index*size,(index+1)*size));
const j=name=>"json_extract(j.value,'$."+name+"')";
const UNRECOGNISED_SQL='INSERT OR IGNORE INTO letterboxd_import_unrecognised (job_id,item_key,reason,file,record,code,name,year) SELECT ?,'+['key','reason','file','record','code','name','year'].map(j).join(',')+' FROM json_each(?) j';
const unrecognisedStatements=(jobId,items)=>chunks(items,ROWS_PER_STATEMENT).map(part=>[UNRECOGNISED_SQL,[jobId,JSON.stringify(part)]]);

// ---- start ----
const answer=(status,body)=>({status,body});
export async function startImport(env,{fileName,bytes,now=Date.now()}){
 if(!importEnabled(env))return answer(503,{error:'import_closed'});
 const db=database(env);
 try{await readFactStates(env,[]);await viewingMarker(env);}
 catch(error){return answer(503,{error:'personal_unavailable',reason:error?.code??null});}
 const active=await one(db,'SELECT id FROM letterboxd_import_job WHERE '+ACTIVE);
 const watermark=await one(db,'SELECT generated_at FROM letterboxd_import_watermark WHERE id=1');
 const ratingsStored=!!await one(db,"SELECT 1 AS stored FROM personal_fact WHERE kind='rating' AND value IS NOT NULL LIMIT 1");
 const archive=await readImportArchive({fileName,bytes,lastImportedAt:watermark?.generated_at??null,activeJob:!!active,ratingsStored});
 if(archive.status!=='accepted')return answer(archive.code==='import_running'?409:422,{error:archive.code,detail:archive.detail});

 const jobId='lbi-'+crypto.randomUUID(),instanceId=jobId+'-0',at=nowIso(now);
 const byCode=new Map();
 for(const {code,...viewing} of archive.viewings){if(!byCode.has(code))byCode.set(code,[]);byCode.get(code).push(viewing);}
 const films=archive.films.map(film=>({code:film.code,uri:film.uri,name:film.name,year:film.year,watched:film.watched?1:0,watchedDate:film.watchedDate,rating:film.rating,viewings:byCode.get(film.code)??[]}));
 const skipped=archive.skipped.map((row,index)=>({key:'row:'+index,reason:row.reason,file:row.file??null,record:Number.isInteger(row.record)?row.record:null,code:null,name:row.name??null,year:row.year??null}));
 const statements=[['INSERT INTO letterboxd_import_job (id,archive_sha256,generated_at,state,phase,instance_id,films_total,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',[jobId,archive.sha256,archive.generatedAt,'running','identify',instanceId,films.length,at,at]]];
 for(const part of chunks(films,ROWS_PER_STATEMENT))statements.push(['INSERT INTO letterboxd_import_film (job_id,code,uri,name,year,watched,watched_date,rating,viewings_json) SELECT ?,'+['code','uri','name','year','watched','watchedDate','rating'].map(j).join(',')+",json_extract(j.value,'$.viewings') FROM json_each(?) j",[jobId,JSON.stringify(part)]]);
 statements.push(...unrecognisedStatements(jobId,skipped));
 try{await commit(db,statements);}
 catch(error){
  if(/UNIQUE constraint failed/i.test(String(error?.message||error))&&await one(db,'SELECT id FROM letterboxd_import_job WHERE '+ACTIVE))return answer(409,{error:'import_running',detail:null});
  throw error;
 }
 // A failed create leaves the job for the tick to start.
 try{await env.LETTERBOXD_IMPORT_WORKFLOW.create({id:instanceId,params:{jobId,instanceNo:0}});}catch{console.log(JSON.stringify({event:'letterboxd_import',step:'start',outcome:'create_failed'}));}
 return answer(202,{job:{id:jobId,state:'running',filmsTotal:films.length}});
}

// ---- the chunks ----
// The statement every write batch starts with: the job is running and this instance owns it, else the whole batch is refused by the check of personal_guard.
const fence=(jobId,instanceNo)=>["UPDATE personal_guard SET ok=CASE WHEN EXISTS (SELECT 1 FROM letterboxd_import_job WHERE id=? AND state='running' AND instance_no=?) THEN 1 ELSE 0 END WHERE id=1",[jobId,instanceNo]];

// The films whose identity is already known: a trusted, uncontested Letterboxd claim of the code, or a code an earlier import proved and no claim names.
async function identify({db},job,instanceNo,at){
 const claims="FROM film_external_id e WHERE e.scheme='letterboxd' AND e.value=letterboxd_import_film.code";
 await commit(db,[fence(job.id,instanceNo),
  ['UPDATE letterboxd_import_film SET film_id=(SELECT CASE WHEN COUNT(*)=1 AND MIN(e.trusted)=1 AND MAX(e.conflicting)=0 THEN MIN(e.film_id) END '+claims+") WHERE job_id=? AND state='pending'",[job.id]],
  ['UPDATE letterboxd_import_film SET film_id=(SELECT f.id FROM letterboxd_film_code c LEFT JOIN film_redirect r ON r.from_id=c.film_id JOIN film f ON f.id=COALESCE(r.to_film_id,c.film_id) WHERE c.code=letterboxd_import_film.code)'
   +" WHERE job_id=? AND state='pending' AND film_id IS NULL AND NOT EXISTS (SELECT 1 "+claims+')',[job.id]],
  ["INSERT INTO letterboxd_film_code (code,film_id,proved_at) SELECT code,film_id,? FROM letterboxd_import_film WHERE job_id=? AND film_id IS NOT NULL ON CONFLICT(code) DO UPDATE SET film_id=excluded.film_id,proved_at=excluded.proved_at WHERE letterboxd_film_code.film_id<>excluded.film_id",[at,job.id]],
  ["UPDATE letterboxd_import_job SET phase='write',new_films_total=(SELECT COUNT(*) FROM letterboxd_import_film WHERE job_id=? AND state='pending' AND film_id IS NULL),updated_at=? WHERE id=?",[job.id,at,job.id]]]);
}

// One chunk of identified films, grouped by Film so that two codes of one Film are decided together. Answers false when none is left.
async function writeChunk({db,env},job,instanceNo,at,chunkFilms){
 const rows=await all(db,"SELECT code,uri,name,year,watched,watched_date,rating,viewings_json,film_id FROM letterboxd_import_film WHERE job_id=? AND state='pending' AND film_id IN "
  +"(SELECT DISTINCT film_id FROM letterboxd_import_film WHERE job_id=? AND state='pending' AND film_id IS NOT NULL ORDER BY film_id LIMIT ?) ORDER BY film_id,code",[job.id,job.id,chunkFilms]);
 if(!rows.length)return false;
 // A Film merged since it was identified is written under its survivor.
 const moved=new Map((await all(db,'SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))',[JSON.stringify([...new Set(rows.map(row=>row.film_id))])])).map(row=>[row.from_id,row.to_film_id]));
 const identities=Object.fromEntries(rows.map(row=>[row.code,moved.get(row.film_id)??row.film_id]));
 const filmIds=[...new Set(Object.values(identities))];
 const states=await readFactStates(env,filmIds);
 const facts={};
 for(const filmId of filmIds){
  const of=(map,kind)=>{const row=map.get(filmId+'\u0000'+kind);return row?rowObservation(kind,row):null;};
  facts[filmId]={rating:of(states.facts,'rating'),watched:of(states.facts,'watched'),ratingFloor:of(states.floors,'rating'),watchedFloor:of(states.floors,'watched')};
 }
 const marker=await viewingMarker(env);
 const storedRows=new Map(),viewings={};
 for(const row of await all(db,'SELECT '+VIEWING_COLUMNS+' FROM personal_viewing WHERE film_id IN (SELECT value FROM json_each(?))',[JSON.stringify(filmIds)])){
  storedRows.set(row.film_id+'\u0000'+row.viewing_key,row);
  (viewings[row.film_id]??=[]).push(viewingRowToEntry(row));
 }
 const archive={status:'accepted',generatedAt:job.generated_at,sha256:job.archive_sha256,skipped:[],
  films:rows.map(row=>({code:row.code,uri:row.uri,name:row.name,year:row.year,watched:row.watched===1,watchedDate:row.watched_date,rating:row.rating})),
  viewings:rows.flatMap(row=>JSON.parse(row.viewings_json).map(viewing=>({code:row.code,...viewing})))};
 const plan=await planImport({archive,identities,facts,viewings});
 const items=[...plan.changes,...plan.confirmations].map(({filmId,kind,observation})=>({filmId,kind,observation,sourceKey:'letterboxd_export:'+job.archive_sha256}));
 const byCode=new Map(rows.map(row=>[row.code,row]));
 const conflicts=plan.conflicts.flatMap(conflict=>conflict.codes.map(code=>({key:'film:'+code,reason:conflict.reason,file:'ratings.csv',record:null,code,name:byCode.get(code).name,year:byCode.get(code).year})));
 const counts=plan.counts;
 await commit(db,[fence(job.id,instanceNo),
  ...bulkFactStatements(states,items,{now:()=>at}).statements,
  ...bulkViewingStatements({marker,now:()=>at,writes:plan.viewings.map(write=>({filmId:write.filmId,entry:write.entry,prior:write.previous?storedRows.get(write.filmId+'\u0000'+write.previous.key):null}))}),
  ...unrecognisedStatements(job.id,conflicts),
  ["UPDATE letterboxd_import_film SET state='done' WHERE job_id=? AND code IN (SELECT value FROM json_each(?))",[job.id,JSON.stringify(rows.map(row=>row.code))]],
  ['UPDATE letterboxd_import_job SET ratings_added=ratings_added+?,ratings_changed=ratings_changed+?,ratings_removed=ratings_removed+?,watched_marked=watched_marked+?,viewings_added=viewings_added+?,write_started_at=COALESCE(write_started_at,?),updated_at=? WHERE id=?',
   [counts.ratingsAdded,counts.ratingsChanged,counts.ratingsRemoved,counts.watchedMarked,counts.viewingsAdded,at,at,job.id]],
  // "Last imported" is the newest export time of a job that started writing.
  ['UPDATE letterboxd_import_watermark SET generated_at=? WHERE id=1 AND generated_at<?',[job.generated_at,job.generated_at]]]);
 return true;
}

// The terminal batch: the list and the summary stay, the parsed rows are deleted (ADR 0292 section 3).
function closing(jobId,state,failureCode,at){
 return [['DELETE FROM letterboxd_import_film WHERE job_id=?',[jobId]],
  ["UPDATE letterboxd_import_job SET state=?,phase='done',failure_code=?,finished_at=?,updated_at=? WHERE id=?",[state,failureCode,at,at,jobId]]];
}
async function finish({db},job,instanceNo,at){
 await commit(db,[fence(job.id,instanceNo),
  ["INSERT OR IGNORE INTO letterboxd_import_unrecognised (job_id,item_key,reason,file,record,code,name,year) SELECT job_id,'film:'||code,'not_in_catalog',NULL,NULL,code,name,year FROM letterboxd_import_film WHERE job_id=? AND state='pending' AND film_id IS NULL",[job.id]],
  ...closing(job.id,'completed',null,at)]);
}

// One Workflow step. Answers {done} and the statements it issued.
export async function importStep(env,{jobId,instanceNo},{now,chunkFilms=CHUNK_FILMS}={}){
 const scope=counted(env),{db,counter}=scope,at=nowIso(now);
 const job=await one(db,'SELECT id,state,phase,instance_no,archive_sha256,generated_at FROM letterboxd_import_job WHERE id=?',[jobId]);
 if(!job||job.state!=='running'||job.instance_no!==instanceNo)return {done:true,outcome:'superseded',statements:counter.statements};
 let done=false;
 if(job.phase==='identify')await identify(scope,job,instanceNo,at);
 else if(!await writeChunk(scope,job,instanceNo,at,chunkFilms)){await finish(scope,job,instanceNo,at);done=true;}
 await db.prepare('UPDATE letterboxd_import_job SET d1_statements=d1_statements+? WHERE id=?').bind(counter.statements+1,jobId).run();
 return {done,outcome:done?'completed':'continue',statements:counter.statements};
}

// Moves the job to a successor instance (compare-and-swap on the instance number) and creates it.
async function succeed(env,job,at){
 const next=job.instance_no+1,instanceId=job.id+'-'+next,db=database(env);
 if(next>=MAX_INSTANCES){
  await commit(db,[fence(job.id,job.instance_no),...closing(job.id,'failed','restarts_exhausted',at)]);
  return 'failed';
 }
 const out=await db.prepare("UPDATE letterboxd_import_job SET instance_no=?,instance_id=?,updated_at=? WHERE id=? AND instance_no=? AND state='running' RETURNING id").bind(next,instanceId,at,job.id,job.instance_no).first();
 if(!out)return 'superseded';
 await env.LETTERBOXD_IMPORT_WORKFLOW.create({id:instanceId,params:{jobId:job.id,instanceNo:next}});
 return 'started';
}

export async function runImport(env,payload,step,{budget=INSTANCE_STATEMENT_BUDGET,chunkFilms=CHUNK_FILMS}={}){
 let used=0;
 for(let n=0;;n++){
  const out=await step.do('chunk-'+n,()=>importStep(env,payload,{chunkFilms}));
  if(out.done)return out;
  used+=out.statements;
  if(used>=budget)return step.do('handover',async()=>{
   const job=await one(database(env),'SELECT id,instance_no FROM letterboxd_import_job WHERE id=?',[payload.jobId]);
   return {done:true,outcome:job?.instance_no===payload.instanceNo?await succeed(env,job,nowIso()):'superseded',statements:used};
  });
 }
}

// The two-minute tick: a running job whose instance is gone gets a successor. Closed import reads nothing.
export async function ensureImport(env,{now=Date.now()}={}){
 if(!importEnabled(env)||!env.LETTERBOXD_IMPORT_WORKFLOW)return 'disabled';
 const job=await one(database(env),'SELECT id,state,instance_id,instance_no,updated_at FROM letterboxd_import_job WHERE '+ACTIVE);
 if(!job||job.state!=='running')return 'idle';
 if(now-Date.parse(job.updated_at)<STALE_MS)return 'fresh';
 let status=null;
 try{status=(await(await env.LETTERBOXD_IMPORT_WORKFLOW.get(job.instance_id)).status())?.status??null;}catch{/* no such instance */}
 if(ALIVE.has(status))return 'alive';
 return succeed(env,job,nowIso(now));
}

// ---- status (a pure read) ----
export const REASON_TEXT=Object.freeze({
 not_in_catalog:'Фильма ещё нет в каталоге.',
 ratings_disagree:'Две записи одного фильма с разными оценками: оценка не записана.',
 conflict:'Противоречивые строки об одном фильме.',
 film_not_in_archive:'Просмотр из дневника не удалось сопоставить с фильмом архива.',
 film_ambiguous:'Просмотр из дневника подходит к нескольким фильмам с таким названием и годом.',
 watched_date_missing:'У просмотра в дневнике нет даты.',
});
const UNREADABLE_ROW='Строку файла не удалось прочитать.';
export async function readImportStatus(env){
 const db=database(env),closed={enabled:importEnabled(env),lastImportedAt:null,job:null};
 let watermark,job;
 try{
  watermark=await one(db,'SELECT generated_at FROM letterboxd_import_watermark WHERE id=1');
  job=await one(db,'SELECT * FROM letterboxd_import_job ORDER BY created_at DESC,id DESC LIMIT 1');
 }catch(error){if(/no such table/i.test(String(error?.message||error)))return closed;throw error;}
 closed.lastImportedAt=watermark?.generated_at??null;
 if(!job)return closed;
 const done=await one(db,"SELECT COUNT(*) AS n FROM letterboxd_import_film WHERE job_id=? AND state='done'",[job.id]);
 const list=await all(db,'SELECT reason,file,record,name,year FROM letterboxd_import_unrecognised WHERE job_id=? ORDER BY reason,name,item_key',[job.id]);
 return {...closed,job:{id:job.id,state:job.state,phase:job.phase,generatedAt:job.generated_at,failureCode:job.failure_code,createdAt:job.created_at,finishedAt:job.finished_at,
  filmsTotal:job.films_total,filmsDone:job.state==='completed'?job.films_total-job.new_films_total:done.n,newFilms:{total:job.new_films_total,added:job.new_films_added},
  counts:{ratingsAdded:job.ratings_added,ratingsChanged:job.ratings_changed,ratingsRemoved:job.ratings_removed,watchedMarked:job.watched_marked,viewingsAdded:job.viewings_added},
  unrecognised:list.map(row=>({...row,message:REASON_TEXT[row.reason]??UNREADABLE_ROW}))}};
}
