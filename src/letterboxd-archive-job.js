// The one-press Letterboxd archive import job (AIR-1078; ADR 0292 sections 3 to 5). POST stores the job and the parsed rows, a Workflow writes them in film chunks,
// the two-minute tick restarts a dead instance. The merge rules are the engine's (domain/letterboxd-archive-import.js), the writers are the set-based forms of the one
// fact writer and the viewing writer. Every chunk commits its facts, viewings, rows, counts and the watermark in ONE batch, so a repeated step writes nothing twice.
// Then the films not in the catalog are admitted one at a time (AIR-1079, section 6): the boxd.it code, the film page, TMDB, the one unified admission. A transport stop pauses the
// job; the tick resumes it. A film whose code is claimed but contested is listed, never admitted as new.
// Last, the Films the archive no longer holds lose their marks (AIR-1224, src/letterboxd-archive-reconcile.js): only a job that dealt with every film gets there.
// Closed until the owner approves the first production import: LETTERBOXD_ARCHIVE_IMPORT must be exactly `on`, otherwise nothing is stored, started or restarted.
// Contract: docs/reference/integrations/letterboxd-export.md.
import {database} from './film-person-authority.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {readImportArchive,planImport} from './domain/letterboxd-archive-import.js';
import {readFactStates,bulkFactStatements,rowObservation} from './personal-facts.js';
import {viewingMarker,bulkViewingStatements,viewingRowToEntry,VIEWING_COLUMNS} from './personal-diary.js';
import {pageEvidence} from './letterboxd-identity.js';
import {pageTmdbObservation,visibleTmdbLinks} from './domain/letterboxd-rated-admission.js';
import {admitRatedArchiveUnified} from './letterboxd-rated-archive-unified.js';
import {SYSTEMIC} from './film-admission-unified.js';
import {reconcileStep,MARKS_REMOVED,MARKS_KEPT,MARKS_UNCHECKED} from './letterboxd-archive-reconcile.js';

export const CHUNK_FILMS=200;
// D1 statements one Workflow instance issues before it hands over to a successor (the pattern of ADR 0094), well under the 1,000 queries of one invocation.
export const INSTANCE_STATEMENT_BUDGET=600;
// Successive restarts of a dead instance with no completed step in between, after which the job fails. Hand-overs and resumes are not restarts.
export const MAX_RESTARTS=60;
// Between two admissions: one film at a time, with a pause (ADR 0292 section 6).
export const PACE_MS=3000;
export const PAUSE_BLOCKED_MS=15*60000;
export const PAUSE_SHORT_MS=5*60000;
export const PAUSE_RETRY_MS=60000;
export const FILM_ATTEMPTS=3;
// A film that keeps failing is listed once a source has answered since its first failure, so it is the film and not an outage, or after this long.
export const FILM_GIVE_UP_MS=3600000;
// Stops that say nothing about the film: the job waits for as long as they last.
const BLOCKED=new Set(['forbidden','challenge']);
const WAIT=new Set(['upstream_cooldown','forbidden','challenge','rate_limited','tmdb_unavailable']);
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
 // AIR-1224: an export of another account proves nothing about what is absent from this one.
 const owner=String(env.LETTERBOXD_USERNAME||'').trim().toLowerCase();
 const account=/^letterboxd-(.+)-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-utc/.exec(String(fileName))?.[1]?.toLowerCase();
 if(owner&&account!==owner)skipped.push({key:MARKS_UNCHECKED,reason:MARKS_UNCHECKED+':account',file:null,record:null,code:null,name:null,year:null});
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
  // A claimed but contested or untrusted code is not a new film.
  ["INSERT OR IGNORE INTO letterboxd_import_unrecognised (job_id,item_key,reason,file,record,code,name,year) SELECT job_id,'film:'||code,'identity_contested',NULL,NULL,code,name,year FROM letterboxd_import_film WHERE job_id=? AND state='pending' AND film_id IS NULL AND EXISTS (SELECT 1 "+claims+')',[job.id]],
  ["UPDATE letterboxd_import_film SET state='unrecognised' WHERE job_id=? AND state='pending' AND film_id IS NULL AND EXISTS (SELECT 1 "+claims+')',[job.id]],
  ["INSERT INTO letterboxd_film_code (code,film_id,proved_at) SELECT code,film_id,? FROM letterboxd_import_film WHERE job_id=? AND film_id IS NOT NULL ON CONFLICT(code) DO UPDATE SET film_id=excluded.film_id,proved_at=excluded.proved_at WHERE letterboxd_film_code.film_id<>excluded.film_id",[at,job.id]],
  ["UPDATE letterboxd_import_job SET phase='write',paused_reason=NULL,new_films_total=(SELECT COUNT(*) FROM letterboxd_import_film WHERE job_id=? AND state='pending' AND film_id IS NULL),updated_at=? WHERE id=?",[job.id,at,job.id]]]);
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
 // A day entry is keyed by the code. If the code's claim moved since an earlier import, the key stands under the other Film: a second row with it would make the whole history unreadable.
 const fresh=plan.viewings.filter(write=>!write.previous).map(write=>write.entry.key);
 const held=fresh.length?await all(db,'SELECT film_id,viewing_key FROM personal_viewing WHERE viewing_key IN (SELECT value FROM json_each(?))',[JSON.stringify(fresh)]):[];
 const taken=new Set(held.map(row=>row.viewing_key));
 const writes=plan.viewings.filter(write=>write.previous||!taken.has(write.entry.key));
 const elsewhere=plan.viewings.filter(write=>!write.previous&&taken.has(write.entry.key)).map(write=>{
  const code=write.entry.key.slice('day:code:'.length,write.entry.key.lastIndexOf('|'));
  return {key:'viewing:'+write.entry.key,reason:'viewing_on_other_film',file:'diary.csv',record:null,code,name:byCode.get(code).name,year:byCode.get(code).year,added:write.added};
 });
 await commit(db,[fence(job.id,instanceNo),
  ...bulkFactStatements(states,items,{now:()=>at}).statements,
  ...bulkViewingStatements({marker,now:()=>at,writes:writes.map(write=>({filmId:write.filmId,entry:write.entry,prior:write.previous?storedRows.get(write.filmId+'\u0000'+write.previous.key):null,
   // What this day held when it was counted: a viewing the feed stored since refuses the batch.
   known:(viewings[write.filmId]??[]).filter(entry=>entry.watchedDate===write.entry.watchedDate).reduce((sum,entry)=>sum+entry.viewings,0)}))}),
  ...unrecognisedStatements(job.id,[...conflicts,...elsewhere]),
  ["UPDATE letterboxd_import_film SET state='done' WHERE job_id=? AND code IN (SELECT value FROM json_each(?))",[job.id,JSON.stringify(rows.map(row=>row.code))]],
  ['UPDATE letterboxd_import_job SET paused_reason=NULL,ratings_added=ratings_added+?,ratings_changed=ratings_changed+?,ratings_removed=ratings_removed+?,watched_marked=watched_marked+?,viewings_added=viewings_added+?,write_started_at=COALESCE(write_started_at,?),updated_at=? WHERE id=?',
   [counts.ratingsAdded,counts.ratingsChanged,counts.ratingsRemoved,counts.watchedMarked,counts.viewingsAdded-elsewhere.reduce((sum,item)=>sum+item.added,0),at,at,job.id]],
  // "Last imported" is the newest export time of a job that started writing.
  ['UPDATE letterboxd_import_watermark SET generated_at=? WHERE id=1 AND generated_at<?',[job.generated_at,job.generated_at]]]);
 return true;
}

// ---- admission of the films not in the catalog (ADR 0292 section 6) ----
const pause=(db,job,instanceNo,at,reason,until,more=[])=>commit(db,[fence(job.id,instanceNo),...more,
 ["UPDATE letterboxd_import_job SET state='paused',paused_reason=?,resume_after=?,updated_at=? WHERE id=?",[reason,new Date(until).toISOString(),at,job.id]]]);

// One film. It is either given its Film (the next step writes its facts), listed, or left in place with the job paused. Answers whether a source was asked.
async function admitOne({db,env,counter},job,instanceNo,at,row,fetchImpl){
 const settle=(statements,added=0)=>commit(db,[fence(job.id,instanceNo),...statements,
  ['UPDATE letterboxd_import_job SET new_films_done=new_films_done+1,new_films_added=new_films_added+?,paused_reason=NULL,updated_at=? WHERE id=?',[added,at,job.id]]]);
 // A source answered about a film: what failed before this moment was not an outage (`identity_json` of a failed row is {firstAt,lastAt,answered}).
 const answered=["UPDATE letterboxd_import_film SET identity_json=json_set(identity_json,'$.answered',1) WHERE job_id=? AND state='pending' AND code<>? AND identity_json IS NOT NULL",[job.id,row.code]];
 const found=(filmId,added,more=[])=>settle([...more,
  ['UPDATE letterboxd_import_film SET film_id=? WHERE job_id=? AND code=?',[filmId,job.id,row.code]],
  ['INSERT INTO letterboxd_film_code (code,film_id,proved_at) VALUES (?,?,?) ON CONFLICT(code) DO UPDATE SET film_id=excluded.film_id,proved_at=excluded.proved_at',[row.code,filmId,at]]],added);
 let linked=[];
 const listed=(reason,more=[])=>settle([...more,...unrecognisedStatements(job.id,[{key:'film:'+row.code,reason,file:null,record:null,code:row.code,name:row.name,year:row.year}]),
  ["UPDATE letterboxd_import_film SET state='unrecognised',identity_json=? WHERE job_id=? AND code=?",[JSON.stringify({tmdb:linked}),job.id,row.code]]]);
 // A failure while asking about this film. Its turn comes again after the films never tried and those that failed longer ago.
 const again=(reason,wait)=>{
  const seen=row.identity_json?JSON.parse(row.identity_json):null,firstAt=seen?.firstAt??at;
  if(row.attempts+1>=FILM_ATTEMPTS&&(seen?.answered||Date.parse(at)-Date.parse(firstAt)>=FILM_GIVE_UP_MS))return listed('film_unavailable:'+(String(reason).startsWith('admission_')?'admission_failed':'no_answer'));
  return pause(db,job,instanceNo,at,reason,Date.parse(at)+wait,[['UPDATE letterboxd_import_film SET attempts=attempts+1,identity_json=? WHERE job_id=? AND code=?',[JSON.stringify({firstAt,lastAt:at,answered:seen?.answered??0}),job.id,row.code]]]);
 };

 // The film may have been admitted since it was counted (the feed, the Watchlist).
 const claims=await all(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[row.code]);
 if(claims.length){
  if(claims.length===1&&claims[0].trusted===1&&!claims[0].conflicting)await found(claims[0].film_id,0);else await listed('identity_contested');
  return false;
 }
 // The cooldown is shared with the RSS and Watchlist reads.
 const coordinator=UpstreamCooldown.createCoordinator(env,{caller:'letterboxd-identity:archive_import'});
 const net=coordinator.guard((url,init)=>{counter.statements++;return fetchImpl(url,init);});
 let out,until=null,noTmdbLink=false;
 try{
  const page=await LetterboxdRatedCandidates.follow(net,row.code);
  until=page.until??null;
  const fetched=page.html?{html:page.html,landing:page.landing,followCode:row.code}:page;
  // A whole page with no TMDB link and no TMDB id is told apart from a page whose links cannot be read as one work.
  noTmdbLink=!!page.html&&/<\/html\s*>\s*$/i.test(page.html)&&!visibleTmdbLinks(page.html).length&&!/data-tmdb-id="[^"]+"/.test(page.html);
  if(page.html)linked=[...new Set([...visibleTmdbLinks(page.html).map(link=>link.id),...[...page.html.matchAll(/data-tmdb-id="(\d+)"/g)].map(match=>match[1])])];
  const seen=page.html?pageTmdbObservation(fetched,pageEvidence(page.html,page.landing,letterboxdPageTools())):null;
  let detail;
  if(seen?.state==='page_movie'||seen?.state==='page_tv'){
   detail=await(seen.state==='page_tv'?LetterboxdRatedCandidates.tvDetail:LetterboxdRatedCandidates.movieDetail)(env,seen.tmdbId,net);
   until=detail.until??until;
   // A refused token says nothing about any film: the job waits.
   if(detail.status===401)detail={stop:'tmdb_unavailable',state:'tmdb_unavailable'};
  }
  out=await admitRatedArchiveUnified(env,{item:{code:row.code,archiveSha256:job.archive_sha256},check:{fetched,detail,observedAt:at},tools:letterboxdPageTools(),now:()=>at},{fenceOldWriter:async()=>true});
 }catch(error){
  if(SYSTEMIC.has(error?.code))await pause(db,job,instanceNo,at,'admission_unavailable',Date.parse(at)+PAUSE_BLOCKED_MS);
  else{console.log(JSON.stringify({event:'letterboxd_import',step:'admit',outcome:'error'}));await again('source_failed',PAUSE_SHORT_MS);}
  return true;
 }
 // The list keeps the coarse reason and, after a colon, the specific one; the log also has the detail and the TMDB id.
 const specific=out.reason==='page_unreadable'&&noTmdbLink?'no_tmdb_link':out.reason;
 const why=coarse=>specific?(coarse+':'+specific).slice(0,100):coarse;
 if(out.outcome==='conflict'||out.outcome==='refused')console.log(JSON.stringify({event:'letterboxd_import',step:'admit',outcome:out.outcome,code:row.code,reason:out.reason??null,detail:out.detail??null,tmdb:out.tmdb??null}));
 if((out.outcome==='admitted'||out.outcome==='attached'||out.outcome==='present')&&out.id)await found(out.id,out.outcome==='admitted'?1:0,[answered]);
 else if(out.outcome==='source_unavailable'){
  if(WAIT.has(out.reason))await pause(db,job,instanceNo,at,out.reason,Math.max(until??0,Date.parse(at)+(BLOCKED.has(out.reason)?PAUSE_BLOCKED_MS:PAUSE_SHORT_MS)));
  else await again(out.reason??'source_failed',PAUSE_SHORT_MS);
 }
 else if(out.outcome==='conflict')await listed(why('identity_ambiguous'),[answered]);
 else if(out.outcome==='refused'&&out.retryClass!=='transport')await listed(why(out.retryClass==='gone'?'film_unavailable':'identity_unproven'),[answered]);
 else await again('admission_'+out.outcome,PAUSE_RETRY_MS);
 return true;
}

// The terminal batch: the list and the summary stay, the parsed rows are deleted (ADR 0292 section 3). A failed job keeps in `phase` how many films it had dealt with.
function closing(jobId,state,failureCode,at){
 return [["UPDATE letterboxd_import_job SET state=?,phase=CASE WHEN ?='failed' THEN 'done:'||(SELECT COUNT(*) FROM letterboxd_import_film WHERE job_id=? AND state<>'pending') ELSE 'done' END,failure_code=?,paused_reason=NULL,resume_after=NULL,finished_at=?,updated_at=? WHERE id=?",[state,state,jobId,failureCode,at,at,jobId]],
  ['DELETE FROM letterboxd_import_film WHERE job_id=?',[jobId]]];
}
// The watermark moves here too: an archive of which no film was identified has still been compared.
const finish=({db},job,instanceNo,at)=>commit(db,[fence(job.id,instanceNo),
 ['UPDATE letterboxd_import_watermark SET generated_at=? WHERE id=1 AND generated_at<?',[job.generated_at,job.generated_at]],
 ...closing(job.id,'completed',null,at)]);

// One Workflow step. Answers {done}, the statements and requests it issued and, after an admission, the pause before the next one.
export async function importStep(env,{jobId,instanceNo},{now,chunkFilms=CHUNK_FILMS,fetchImpl=(url,init)=>fetch(url,init)}={}){
 // The flag closed while a job runs: its next step does nothing.
 if(!importEnabled(env))return {done:true,outcome:'closed',statements:0};
 const scope=counted(env),{db,counter}=scope,at=nowIso(now);
 const job=await one(db,'SELECT id,state,phase,instance_no,archive_sha256,generated_at FROM letterboxd_import_job WHERE id=?',[jobId]);
 if(!job||job.state!=='running'||job.instance_no!==instanceNo)return {done:true,outcome:'superseded',statements:counter.statements};
 let outcome='continue',sleep=0;
 if(job.phase==='identify')await identify(scope,job,instanceNo,at);
 else if(!await writeChunk(scope,job,instanceNo,at,chunkFilms)){
  const row=await one(db,"SELECT code,name,year,attempts,identity_json FROM letterboxd_import_film WHERE job_id=? AND state='pending' AND film_id IS NULL ORDER BY json_extract(identity_json,'$.lastAt'),code LIMIT 1",[jobId]);
  if(!row){
   if(!await reconcileStep(scope,job,at,fence(jobId,instanceNo))){await finish(scope,job,instanceNo,at);outcome='completed';}
  }
  else{
   if(job.phase!=='admit')await commit(db,[fence(jobId,instanceNo),["UPDATE letterboxd_import_job SET phase='admit' WHERE id=?",[jobId]]]);
   if(await admitOne(scope,job,instanceNo,at,row,fetchImpl))sleep=PACE_MS;
   if((await one(db,'SELECT state FROM letterboxd_import_job WHERE id=?',[jobId])).state==='paused')outcome='paused';
  }
 }
 await db.prepare('UPDATE letterboxd_import_job SET d1_statements=d1_statements+? WHERE id=?').bind(counter.statements+1,jobId).run();
 return {done:outcome!=='continue',outcome,statements:counter.statements,...(sleep&&outcome==='continue'?{sleep}:{})};
}

// Moves the job to a successor instance (compare-and-swap on the instance number) and creates it. `restarts` counts dead instances since the last completed step.
async function succeed(env,job,at,restarts=null){
 const next=job.instance_no+1,instanceId=job.id+'-'+next,db=database(env);
 if(restarts>MAX_RESTARTS){
  await commit(db,[fence(job.id,job.instance_no),...closing(job.id,'failed','restarts_exhausted',at)]);
  return 'failed';
 }
 const out=await db.prepare("UPDATE letterboxd_import_job SET instance_no=?,instance_id=?,paused_reason=COALESCE(?,paused_reason),updated_at=? WHERE id=? AND instance_no=? AND state='running' RETURNING id")
  .bind(next,instanceId,restarts===null?null:'restarts:'+restarts,at,job.id,job.instance_no).first();
 if(!out)return 'superseded';
 await env.LETTERBOXD_IMPORT_WORKFLOW.create({id:instanceId,params:{jobId:job.id,instanceNo:next}});
 return 'started';
}

export async function runImport(env,payload,step,{budget=INSTANCE_STATEMENT_BUDGET,chunkFilms=CHUNK_FILMS,fetchImpl}={}){
 let used=0;
 for(let n=0;;n++){
  const out=await step.do('chunk-'+n,()=>importStep(env,payload,{chunkFilms,fetchImpl}));
  if(out.done)return out;
  used+=out.statements;
  // Before the hand-over too: the successor asks for the next film at once.
  if(out.sleep)await step.sleep('pace-'+n,out.sleep);
  if(used>=budget)return step.do('handover',async()=>{
   const job=await one(database(env),'SELECT id,instance_no FROM letterboxd_import_job WHERE id=?',[payload.jobId]);
   return {done:true,outcome:job?.instance_no===payload.instanceNo?await succeed(env,job,nowIso()):'superseded',statements:used};
  });
 }
}

// The two-minute tick: a paused job whose wait is over and a running job whose instance is gone get a successor. Closed import reads nothing.
export async function ensureImport(env,{now=Date.now()}={}){
 if(!importEnabled(env)||!env.LETTERBOXD_IMPORT_WORKFLOW)return 'disabled';
 const db=database(env);
 const job=await one(db,'SELECT id,state,instance_id,instance_no,paused_reason,resume_after,updated_at FROM letterboxd_import_job WHERE '+ACTIVE);
 if(!job)return 'idle';
 if(job.state==='paused'){
  if(Date.parse(job.resume_after)>now)return 'paused';
  const resumed=await db.prepare("UPDATE letterboxd_import_job SET state='running',paused_reason=NULL,resume_after=NULL,updated_at=? WHERE id=? AND state='paused' RETURNING id").bind(nowIso(now),job.id).first();
  return resumed?succeed(env,job,nowIso(now)):'superseded';
 }
 if(now-Date.parse(job.updated_at)<STALE_MS)return 'fresh';
 let status=null;
 try{status=(await(await env.LETTERBOXD_IMPORT_WORKFLOW.get(job.instance_id)).status())?.status??null;}catch{/* no such instance */}
 if(ALIVE.has(status))return 'alive';
 return succeed(env,job,nowIso(now),Number(/^restarts:(\d+)$/.exec(job.paused_reason??'')?.[1]??0)+1);
}

// ---- status (a pure read) ----
export const REASON_TEXT=Object.freeze({
 identity_contested:'Код фильма в каталоге спорный: фильм не тронут.',
 identity_ambiguous:'Фильм неоднозначно совпадает с записями каталога: не заведён.',
 identity_unproven:'Не удалось подтвердить, что это за фильм: не заведён.',
 film_unavailable:'Страница фильма недоступна: не заведён.',
 viewing_on_other_film:'Просмотр за эту дату уже записан у другого фильма: здесь он не записан.',
 ratings_disagree:'Две записи одного фильма с разными оценками: оценка не записана.',
 conflict:'Противоречивые строки об одном фильме.',
 film_not_in_archive:'Просмотр из дневника не удалось сопоставить с фильмом архива.',
 film_ambiguous:'Просмотр из дневника подходит к нескольким фильмам с таким названием и годом.',
 watched_date_missing:'У просмотра в дневнике нет даты.',
});
// The specific reason of a film that was not admitted (the part after the colon). A code without its own text keeps the coarse one.
const NOT_ADMITTED=text=>text+' Не заведён.';
const CODE_MISMATCH=NOT_ADMITTED('Код boxd.it не совпадает с тем, что указано на странице фильма.');
const ADDRESS_MISMATCH=NOT_ADMITTED('Адреса на странице фильма в Letterboxd противоречат друг другу.');
export const DETAIL_TEXT=Object.freeze({
 no_tmdb_link:NOT_ADMITTED('На странице фильма в Letterboxd нет ссылки на TMDB.'),
 page_unreadable:NOT_ADMITTED('Ссылки на TMDB на странице Letterboxd противоречат друг другу или не читаются.'),
 title_missing:NOT_ADMITTED('На странице Letterboxd не удалось прочитать название.'),
 page_year_missing:NOT_ADMITTED('Это сериал, а на странице Letterboxd не указан год.'),
 page_year_inconsistent:NOT_ADMITTED('На странице Letterboxd указаны два разных года.'),
 tmdb_contradiction:NOT_ADMITTED('Ссылка со страницы Letterboxd ведёт на запись, которой в TMDB нет.'),
 tmdb_fetch_failed:NOT_ADMITTED('TMDB не отдал запись по ссылке со страницы Letterboxd.'),
 tmdb_not_movie:NOT_ADMITTED('Letterboxd называет это фильмом, а TMDB отвечает сериалом.'),
 tmdb_not_tv:NOT_ADMITTED('Letterboxd называет это сериалом, а TMDB отвечает фильмом.'),
 detail_id_mismatch:NOT_ADMITTED('TMDB ответил другой записью, не той, на которую ведёт ссылка.'),
 original_code_mismatch:CODE_MISMATCH,code_conflict:CODE_MISMATCH,code_invalid:CODE_MISMATCH,code_foreign:CODE_MISMATCH,
 canonical_mismatch:ADDRESS_MISMATCH,og_url_conflict:ADDRESS_MISMATCH,og_url_invalid:ADDRESS_MISMATCH,og_url_foreign:ADDRESS_MISMATCH,og_url_disagrees_with_landing:ADDRESS_MISMATCH,
 fetch_failed:NOT_ADMITTED('Letterboxd не отдал страницу фильма.'),
 blocked_redirect:NOT_ADMITTED('Короткая ссылка boxd.it ведёт не на страницу фильма.'),
 not_film_page:NOT_ADMITTED('Короткая ссылка boxd.it ведёт не на страницу фильма.'),
 not_found:NOT_ADMITTED('Страницы фильма в Letterboxd нет.'),
 no_answer:NOT_ADMITTED('Letterboxd или TMDB так и не ответили по этому фильму после нескольких попыток.'),
 admission_failed:NOT_ADMITTED('Фильм проверен, но записать его в каталог после нескольких попыток не удалось.'),
 code_on_other_film:NOT_ADMITTED('Этот код Letterboxd уже записан у другого фильма каталога.'),
 other_code_on_film:NOT_ADMITTED('У этого фильма в каталоге уже другой код Letterboxd.'),
 second_trusted_value:NOT_ADMITTED('У этого фильма в каталоге уже другой идентификатор.'),
 split_owners:NOT_ADMITTED('Код Letterboxd и ссылка TMDB ведут на разные фильмы каталога.'),
 claim_held_untrusted_or_conflicting:NOT_ADMITTED('Идентификатор этого фильма в каталоге спорный.'),
 film_has_untrusted_claim:NOT_ADMITTED('Идентификатор этого фильма в каталоге спорный.'),
 tmdb_retired:NOT_ADMITTED('TMDB убрал эту запись.'),
 ledger_refuted:NOT_ADMITTED('Раньше эта связь уже была отклонена как неверная.'),
});
const UNREADABLE_ROW='Строку файла не удалось прочитать.';
// ADR 0311 decision 14: the Films of this archive that are removed now (their facts are stored, they stay hidden), apart from «Не удалось распознать». One statement with that list, so no read is added.
export const LISTED_SQL="SELECT reason,file,record,code,name,year,item_key FROM letterboxd_import_unrecognised WHERE job_id=? UNION ALL SELECT 'removed_film',NULL,NULL,f.code,f.name,f.year,f.code FROM letterboxd_import_film f WHERE f.job_id=? AND f.film_id IS NOT NULL AND NOT "+notRemoved('f.film_id')+' ORDER BY reason,name,item_key';
// One stored row of the list. A link only where the archive gave the film's own boxd.it code.
function listedRow({code,reason,...row}){
 const [coarse,detail]=String(reason).split(':');
 return {...row,reason:coarse,message:DETAIL_TEXT[detail]??REASON_TEXT[coarse]??UNREADABLE_ROW,url:/^[A-Za-z0-9]{1,16}$/.test(code??'')?'https://boxd.it/'+code:null};
}
// What the reconciliation did (AIR-1224): the Films that lost marks, those left because an entry of the archive was not recognised, and why nothing was compared.
function marksSummary(rows){
 const film=({name,year,code})=>({name,year,url:/^[A-Za-z0-9]{1,16}$/.test(code??'')?'https://boxd.it/'+code:null});
 const cleared=rows.filter(row=>row.reason===MARKS_REMOVED).map(row=>{const prior=JSON.parse(row.file);return {...film(row),rating:prior.rating,watched:prior.watched,viewings:prior.viewings.reduce((sum,item)=>sum+item.viewings,0)};});
 const kept=rows.filter(row=>row.reason===MARKS_KEPT).map(film);
 const [,unchecked,count]=rows.find(row=>String(row.reason).startsWith(MARKS_UNCHECKED))?.reason.split(':')??[];
 return {...(cleared.length?{marksRemoved:cleared}:{}),...(kept.length?{marksKept:kept}:{}),...(unchecked?{marksUnchecked:unchecked}:{}),...(count?{marksUncheckedCount:Number(count)}:{})};
}
export async function readImportStatus(env){
 const db=database(env),closed={enabled:importEnabled(env),lastImportedAt:null,job:null};
 let watermark,job;
 try{
  watermark=await one(db,'SELECT generated_at FROM letterboxd_import_watermark WHERE id=1');
  job=await one(db,'SELECT * FROM letterboxd_import_job ORDER BY created_at DESC,id DESC LIMIT 1');
 }catch(error){if(/no such table/i.test(String(error?.message||error)))return closed;throw error;}
 closed.lastImportedAt=watermark?.generated_at??null;
 if(!job)return closed;
 const done=await one(db,"SELECT COUNT(*) AS n FROM letterboxd_import_film WHERE job_id=? AND state<>'pending'",[job.id]);
 const stored=(await removalAware(sql=>all(db,sql(LISTED_SQL),[job.id,job.id]))).map(({item_key,...row})=>row);
 const marks=stored.filter(row=>String(row.reason).startsWith('marks_'));
 const list=stored.filter(row=>row.reason!=='removed_film'&&!marks.includes(row)),removed=stored.filter(row=>row.reason==='removed_film').map(({code,name,year})=>({name,year,url:/^[A-Za-z0-9]{1,16}$/.test(code)?'https://boxd.it/'+code:null}));
 return {...closed,job:{id:job.id,state:job.state,phase:job.phase.split(':')[0],pausedReason:job.state==='paused'?job.paused_reason:null,resumeAfter:job.state==='paused'?job.resume_after:null,generatedAt:job.generated_at,failureCode:job.failure_code,createdAt:job.created_at,finishedAt:job.finished_at,
  filmsTotal:job.films_total,filmsDone:job.state==='completed'?job.films_total:job.state==='failed'?Number(job.phase.split(':')[1]??0):done.n,newFilms:{total:job.new_films_total,done:job.new_films_done,added:job.new_films_added},
  counts:{ratingsAdded:job.ratings_added,ratingsChanged:job.ratings_changed,ratingsRemoved:job.ratings_removed,watchedMarked:job.watched_marked,viewingsAdded:job.viewings_added},
  unrecognised:list.map(listedRow),...(removed.length?{removed}:{}),...marksSummary(marks)}};
}
