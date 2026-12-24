// AIR-839 (ADR 0246 node I4). Stage B of Personal: Diary viewings keyed by `(film_id, viewing_key)`, the Diary
// cursor and the removal-rating lookup queue. The Worker bundles this module after stripping the Node fs/vm loader
// and binding LetterboxdDiary. The retained document callers reach I4 rows through src/personal-stage-b-route.js.
// The schema lives in the I1+I4 section of migrations/0073_personal_facts_g1_candidate.sql. `ratings_document` /
// `ratings_view` are neither read nor written here.
// Stage B opens only through its `personal_stage` row ('B', open at its flip generation); before that every writer
// refuses `stage_not_open` and no legacy document is touched as a fallback (ADR 0246 decision 6.2d).
//
// The Diary MERGE RULES are not rewritten: `keyRows`, `dayGroups`, `mergeRows`, `mergeCursor` and `joinProgress`
// are loaded UNCHANGED from src/letterboxd-diary.js and run on one
// transient legacy entry at a time; this module only translates the decided entry to and from its relational row.
// Facts are written through the one fact writer of src/personal-facts.js by the CALLER (see `applyDiaryPage`): a
// viewing never derives a fact.
import fs from 'node:fs';
import vm from 'node:vm';
import {database} from './film-person-authority.js';
import {markerState,STAGE_OPEN_SQL,PersonalFactsError,validValue} from './personal-facts.js';

const diarySource=fs.readFileSync(new URL('./letterboxd-diary.js',import.meta.url),'utf8');
if(!diarySource.includes('return {KEYS,enabled,feedUrl'))throw new Error('personal-diary: retained Diary seam changed');
const retainedDiary=vm.runInNewContext(diarySource+'\n;LetterboxdDiary',{crypto:globalThis.crypto,TextEncoder});
const {keyRows,dayGroups,mergeRows,mergeCursor,emptyState}=retainedDiary;

export const STAGE_B='B';
export const WRITE_ATTEMPTS=5;
export const PAGE_MAX_ROWS=500;
// The removal queue bounds of the legacy queue (ADR 0060/0077), retained verbatim: three lookup attempts, twenty
// references per film, fourteen days of retention, one hundred finished entries.
export const REMOVAL_MAX_ATTEMPTS=3,REMOVAL_REFS_MAX=20,REMOVAL_KEEP_MS=14*86400000,REMOVAL_FINISHED_CAP=100;
export const REMOVAL_RETRY_MS=Object.freeze({claimed:3600000,failed:3600000,blocked:6*3600000,rate_limited:6*3600000,not_rated:24*3600000});

const refuse=(code,detail,cause)=>new PersonalFactsError(code,detail,cause);
const FILM_ID=/^film:[^\s]{1,190}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const CHECK_FAILED=/CHECK constraint failed/i;
const FOREIGN_KEY=/FOREIGN KEY constraint failed/i;
const NO_TABLE=/no such table|no such column/i;
const NAMED_ABORT=/\b(personal_viewing_holder_needs_ledger)\b/;
const message=error=>String(error?.cause?.message??error?.message??error);
const handle=env=>{const db=database(env);if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw refuse('personal_unavailable','no database binding');return db;};
const run=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));
const nowIso=()=>new Date().toISOString();
const checkFilm=filmId=>{if(typeof filmId!=='string'||!FILM_ID.test(filmId))throw refuse('invalid_film_id');};
const checkIso=(value,field)=>{if(typeof value!=='string'||!ISO.test(value)||Number.isNaN(Date.parse(value)))throw refuse('invalid_diary',field);};
const checkDate=(value,field)=>{if(value!==null&&value!==undefined&&(typeof value!=='string'||!DATE.test(value)||new Date(Date.parse(value+'T00:00:00Z')).toISOString().slice(0,10)!==value))throw refuse('invalid_viewing',field);};
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value??null);
const fitArray=(values,field)=>{const out=[...values];while(out.length>1&&JSON.stringify(out).length>4000)out.shift();if(JSON.stringify(out).length>4000)throw refuse('invalid_viewing',field);return out;};

// ---- stage B gate ----
// One read of the B marker (and, for cursor writes, the cursor row) in one batch. An absent schema is the typed
// `stage_not_open`/`schema_absent` refusal of I1; this module never falls back to the document authority.
async function readMarker(db,stage=STAGE_B){
 let out;
 try{out=await db.batch([db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage)]);}
 catch(error){if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);throw refuse('personal_unavailable','read',error);}
 return markerState(out[0].results?.[0]??null);
}
const guardStatement=(stage,marker,clauses=[],params=[])=>['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+(clauses.length?' AND '+clauses.join(' AND '):'')+' THEN 1 ELSE 0 END WHERE id=1',[stage,marker.generation,...params]];
// D1 allows 100 binds per statement, and an ordinary 50-row page expands past that in one guard (50 existing
// rows are 150 rev-guard binds). Guard clauses therefore travel as [clauseSql, params] items chunked into as
// many guard statements as needed (at most GUARD_BUDGET clause binds plus the marker binds per statement), all
// in the SAME atomic batch: any tripped guard aborts the whole batch exactly as one combined guard did.
const GUARD_BUDGET=90;
const chunkedGuards=(headSql,headParams,items)=>{
 const out=[];let clauses=[],params=[];
 const flush=()=>{if(clauses.length){out.push(['UPDATE personal_guard SET ok=CASE WHEN '+headSql+' AND '+clauses.join(' AND ')+' THEN 1 ELSE 0 END WHERE id=1',[...headParams,...params]]);clauses=[];params=[];}};
 for(const [clause,itemParams] of items){
  if(itemParams.length>GUARD_BUDGET)throw refuse('batch_too_large',clause);
  if(params.length+itemParams.length>GUARD_BUDGET)flush();
  clauses.push(clause);params.push(...itemParams);
 }
 flush();
 return out.length?out:[['UPDATE personal_guard SET ok=CASE WHEN '+headSql+' THEN 1 ELSE 0 END WHERE id=1',[...headParams]]];
};
const guardStatements=(stage,marker,items)=>chunkedGuards(STAGE_OPEN_SQL,[stage,marker.generation],items);
// The baseline (G2) seam guard: pinned pre-flip generation, stage NOT open yet, and NO flip recorded
// (flip_generation IS NULL). A flip once recorded closes the seam forever, even if the stage is later held or
// closed at the same generation (roll-forward only, ADR 0246 section 6.4): ordinary writers own the stage then.
const BASELINE_SQL="EXISTS (SELECT 1 FROM personal_stage WHERE stage=? AND state<>'open' AND generation=? AND flip_generation IS NULL)";
const baselineGuardStatements=(stage,generation,items)=>chunkedGuards(BASELINE_SQL,[stage,generation],items);
async function readBaselineMarker(db,stage,generation){
 if(!Number.isInteger(generation)||generation<1)throw refuse('invalid_diary','baselineGeneration');
 let out;
 try{out=await db.batch([db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage)]);}
 catch(error){if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);throw refuse('personal_unavailable','read',error);}
 const row=out[0].results?.[0]??null;
 if(!row)throw refuse('stage_not_open','absent');
 if(row.state==='open')throw refuse('stage_already_open',stage);
 if(row.flip_generation!=null)throw refuse('marker_generation_mismatch',stage);
 if(Number(row.generation)!==generation)throw refuse('marker_generation_mismatch',stage);
 return row;
}

// ---- viewings: row <-> retained legacy entry ----
export const VIEWING_COLUMNS='film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at';
export function viewingRowToEntry(row){
 const entry={key:row.viewing_key,keyBasis:row.key_basis,viewingId:row.viewing_id,identity:row.identity_lid?{type:'letterboxd_lid',value:row.identity_lid}:null,aliases:JSON.parse(row.aliases_json),watchedDate:row.watched_date,viewings:row.viewings,viewingsCertain:Number(row.viewings_certain)===1,ratingAtEntry:row.rating_at_entry,ratingsAtEntry:JSON.parse(row.ratings_at_entry_json),rewatch:row.rewatch==='true'?true:row.rewatch==='false'?false:'unknown',firstObservedAt:row.first_observed_at,observedAt:row.observed_at,page:row.page,changes:JSON.parse(row.changes_json)};
 if(row.rewatch_rows!=null){entry.rewatchRows=row.rewatch_rows;entry.rewatchUnknownRows=row.rewatch_unknown_rows;}
 return entry;
}
function entryToColumns(entry){
 return {key_basis:entry.keyBasis,viewing_id:entry.viewingId??null,watched_date:entry.watchedDate??null,viewings:entry.viewings,viewings_certain:entry.viewingsCertain?1:0,rating_at_entry:entry.ratingAtEntry??null,ratings_at_entry_json:JSON.stringify(fitArray(entry.ratingsAtEntry??[entry.ratingAtEntry??null],'ratings_at_entry')),rewatch:entry.rewatch===true?'true':entry.rewatch===false?'false':'unknown',rewatch_rows:entry.rewatchRows??null,rewatch_unknown_rows:entry.rewatchUnknownRows??null,identity_lid:entry.identity?.value??null,aliases_json:JSON.stringify(fitArray(entry.aliases??[],'aliases')),changes_json:JSON.stringify(fitArray(entry.changes??[],'changes')),first_observed_at:entry.firstObservedAt,observed_at:entry.observedAt,page:entry.page};
}
const viewingParams=(filmId,entry,rev,at)=>{const c=entryToColumns(entry);return [filmId,entry.key,c.key_basis,c.viewing_id,c.watched_date,c.viewings,c.viewings_certain,c.rating_at_entry,c.ratings_at_entry_json,c.rewatch,c.rewatch_rows,c.rewatch_unknown_rows,c.identity_lid,c.aliases_json,c.changes_json,c.first_observed_at,c.observed_at,c.page,rev,at];};
const VIEWING_INSERT='INSERT INTO personal_viewing ('+VIEWING_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
const VIEWING_UPDATE='UPDATE personal_viewing SET key_basis=?,viewing_id=?,watched_date=?,viewings=?,viewings_certain=?,rating_at_entry=?,ratings_at_entry_json=?,rewatch=?,rewatch_rows=?,rewatch_unknown_rows=?,identity_lid=?,aliases_json=?,changes_json=?,first_observed_at=?,observed_at=?,page=?,rev=rev+1,updated_at=? WHERE film_id=? AND viewing_key=? AND rev=?';
function checkDiaryRow(row){
 if(!row||typeof row!=='object')throw refuse('invalid_viewing','row');
 if(row.lid!=null&&(typeof row.lid!=='string'||!LID.test(row.lid)))throw refuse('invalid_viewing','lid');
 if(row.slug!=null&&(typeof row.slug!=='string'||!row.slug.length||row.slug.length>100))throw refuse('invalid_viewing','slug');
 checkDate(row.watchedDate??null,'watchedDate');
 if(!(row.ratingAtEntry==null||validValue('rating',row.ratingAtEntry)))throw refuse('invalid_viewing','ratingAtEntry');
 if(![true,false,'unknown'].includes(row.rewatch))throw refuse('invalid_viewing','rewatch');
 if(row.viewingId!=null&&(typeof row.viewingId!=='string'||!/^\d{1,20}$/.test(row.viewingId)))throw refuse('invalid_viewing','viewingId');
}
function checkLegacyEntry(entry){
 if(!entry||typeof entry.key!=='string'||!entry.key.length||entry.key.length>400)throw refuse('invalid_viewing','key');
 if(!['viewing_id','identity_date'].includes(entry.keyBasis))throw refuse('invalid_viewing','keyBasis');
 checkDiaryRow({lid:entry.identity?.value??null,slug:entry.aliases?.[0]?.value??null,watchedDate:entry.watchedDate,ratingAtEntry:entry.ratingAtEntry,rewatch:entry.rewatch,viewingId:entry.viewingId});
 if(entry.keyBasis==='viewing_id'&&!entry.viewingId)throw refuse('invalid_viewing','viewingId');
 if(entry.keyBasis==='identity_date'&&!entry.watchedDate)throw refuse('invalid_viewing','watchedDate');
 checkIso(entry.firstObservedAt,'firstObservedAt');checkIso(entry.observedAt,'observedAt');
 if(!Number.isInteger(entry.page)||entry.page<1)throw refuse('invalid_viewing','page');
 if(!Array.isArray(entry.ratingsAtEntry))throw refuse('invalid_viewing','ratingsAtEntry');
}
async function loadViewings(db,pairs){
 const byFilm=new Map();
 for(const {filmId,key} of pairs){if(!byFilm.has(filmId))byFilm.set(filmId,[]);byFilm.get(filmId).push(key);}
 const stored=new Map();
 for(const [filmId,keys] of byFilm){
  let rows;
  try{rows=(await db.prepare('SELECT '+VIEWING_COLUMNS+' FROM personal_viewing WHERE film_id=? AND viewing_key IN (SELECT value FROM json_each(?))').bind(filmId,JSON.stringify([...new Set(keys)])).all()).results||[];}
  catch(error){if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);throw refuse('personal_unavailable','read',error);}
  for(const row of rows)stored.set(filmId+'\u0000'+row.viewing_key,row);
 }
 return stored;
}

export async function viewingMarker(env,{stage=STAGE_B}={}){
 const marker=await readMarker(handle(env),stage);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 return marker;
}
// The set-based form of the viewing writer (AIR-1078, ADR 0292 section 3): `writes` are {filmId,entry,prior} with `prior` the stored row the entry was decided from, or null.
// The rows of any number of Films are written in three statements, guarded by the rev of every stored row. The caller commits them in one batch.
export function bulkViewingStatements({marker,stage=STAGE_B,writes,now=nowIso}){
 if(!writes.length)return [];
 const at=now(),columns=VIEWING_COLUMNS.split(',');
 const guards=[],days=[],inserts=[],updates=[];
 for(const {filmId,entry,prior,known} of writes){
  checkFilm(filmId);checkLegacyEntry(entry);
  const values=viewingParams(filmId,entry,prior?Number(prior.rev)+1:1,at);
  guards.push({f:filmId,k:entry.key,rev:prior?Number(prior.rev):0});
  // `known`: the viewings the day of the entry held when `entry` was decided. A row added to the day since refuses the batch.
  if(known!==undefined)days.push({f:filmId,d:entry.watchedDate,n:known});
  (prior?updates:inserts).push(Object.fromEntries(columns.map((column,index)=>[column,values[index]])));
 }
 const j=name=>"json_extract(j.value,'$."+name+"')";
 const statements=[["UPDATE personal_guard SET ok=CASE WHEN "+STAGE_OPEN_SQL+" AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE COALESCE((SELECT rev FROM personal_viewing WHERE film_id="+j('f')+" AND viewing_key="+j('k')+"),0)<>"+j('rev')+") AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE COALESCE((SELECT SUM(viewings) FROM personal_viewing WHERE film_id="+j('f')+" AND watched_date="+j('d')+"),0)<>"+j('n')+") THEN 1 ELSE 0 END WHERE id=1",[stage,marker.generation,JSON.stringify(guards),JSON.stringify(days)]]];
 if(inserts.length)statements.push(['INSERT INTO personal_viewing ('+VIEWING_COLUMNS+') SELECT '+columns.map(j).join(',')+' FROM json_each(?) j',[JSON.stringify(inserts)]]);
 if(updates.length)statements.push(['UPDATE personal_viewing SET '+columns.filter(column=>column!=='film_id'&&column!=='viewing_key').map(column=>column+'='+j(column)).join(',')+' FROM json_each(?) j WHERE personal_viewing.film_id='+j('film_id')+' AND personal_viewing.viewing_key='+j('viewing_key'),[JSON.stringify(updates)]]);
 return statements;
}

// One page: the retained `mergeRows` decides every entry; this function persists exactly those decisions in one
// guarded batch (Stage B open at its flip generation, plus the rev of every row it read). `rows` are attributed
// Diary rows of one page ({filmId,lid,slug,watchedDate,ratingAtEntry,rewatch,viewingId}); a row without a key is
// skipped, a keyed row the caller could not attribute to a Film is counted unattributed and never stored.
export async function applyDiaryViewings(env,{rows,observedAt,page=1,lastPage=true,now=nowIso,stage=STAGE_B}={}){
 if(!Array.isArray(rows)||rows.length>PAGE_MAX_ROWS)throw refuse('batch_too_large',String(rows?.length));
 checkIso(observedAt,'observedAt');
 if(!Number.isInteger(page)||page<1)throw refuse('invalid_viewing','page');
 for(const row of rows){checkDiaryRow(row);if(row.filmId!=null)checkFilm(row.filmId);}
 const db=handle(env);
 const keyed=keyRows(rows);
 const groups=dayGroups(keyed,{page,last:lastPage===true});
 const groupByKey=new Map(groups.map(group=>[group.key,group]));
 const entries=new Map();let skipped=0,unattributed=0;
 for(const row of keyed){
  if(!row.key){skipped++;continue;}
  if(row.filmId==null){unattributed++;continue;}
  const id=row.filmId+'\u0000'+row.key;
  if(!entries.has(id))entries.set(id,{filmId:row.filmId,key:row.key,rows:[],group:groupByKey.get(row.key)??null});
  entries.get(id).rows.push(row);
 }
 // A group is only merged through its own Film's entry; two Films never share one transient entry.
 let ambiguous=null;
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const marker=await readMarker(db,stage);
  if(!marker.open)throw refuse(marker.reason,marker.detail);
  const stored=await loadViewings(db,[...entries.values()].map(({filmId,key})=>({filmId,key})));
  const at=now();checkIso(at,'now');
  const tally={added:new Set(),updated:new Set(),conflicts:new Set()};
  const writes=[],items=[];
  for(const {filmId,key,rows:entryRows,group} of entries.values()){
   const prior=stored.get(filmId+'\u0000'+key)??null;
   const history={entries:{}};
   if(prior)history.entries[key]=JSON.parse(JSON.stringify(viewingRowToEntry(prior)));
   const local={seen:new Set(),added:new Set(),updated:new Set(),conflicts:new Set()};
   mergeRows(history,entryRows,group&&keyRows(entryRows).some(row=>row.keyBasis==='identity_date')?[group]:[],observedAt,page,local);
   for(const conflict of local.conflicts)tally.conflicts.add(key);
   if(local.conflicts.has(key))continue;
   const decided=history.entries[key];
   if(!decided)continue;
   for(const added of local.added)tally.added.add(key);
   for(const updated of local.updated)tally.updated.add(key);
   const columns=entryToColumns(decided);
   if(!prior){
    items.push(['NOT EXISTS (SELECT 1 FROM personal_viewing WHERE film_id=? AND viewing_key=?)',[filmId,key]]);
    writes.push([VIEWING_INSERT,viewingParams(filmId,decided,1,at)]);
    continue;
   }
   const unchanged=Object.entries(columns).every(([field,value])=>canonical(prior[field]??null)===canonical(value??null));
   items.push(['EXISTS (SELECT 1 FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?)',[filmId,key,Number(prior.rev)]]);
   if(!unchanged)writes.push([VIEWING_UPDATE,[...viewingParams(filmId,decided,Number(prior.rev)+1,at).slice(2,18),at,filmId,key,Number(prior.rev)]]);
  }
  const counts={added:tally.added.size,updated:tally.updated.size,unchanged:entries.size-tally.added.size-tally.updated.size-tally.conflicts.size,conflicts:tally.conflicts.size,skipped,unattributed};
  if(!writes.length){
   const replay=ambiguous!==null;
   return {written:false,...counts,...(replay?{replay:true}:{})};
  }
  try{
   await run(db,[...guardStatements(stage,marker,items),...writes]);
  }catch(error){
   const text=message(error);
   if(FOREIGN_KEY.test(text))throw refuse('film_unknown',undefined,error);
   const named=NAMED_ABORT.exec(text);
   if(named)throw refuse(named[1],undefined,error);
   if(CHECK_FAILED.test(text)){ambiguous=null;continue;}
   ambiguous=error;continue;
  }
  return {written:true,...counts};
 }
 if(ambiguous)throw refuse('personal_unavailable','write',ambiguous);
 throw refuse('write_contention');
}

// Baseline migration of legacy history entries (ADR 0246 G2: it lands BEFORE the Stage B flip, G3, so it runs
// only through the pinned pre-flip seam, never through the open marker): planned rows land whole or not at all;
// a row that is already there with different content is a counted conflict and is never overwritten by an import
// (pending coverage stays honest). Ordinary writers stay closed throughout.
export async function importViewingHistory(env,{filmId,entries,baselineGeneration,now=nowIso,stage=STAGE_B}={}){
 checkFilm(filmId);
 if(!Array.isArray(entries)||entries.length>2000)throw refuse('invalid_viewing','entries');
 for(const entry of entries)checkLegacyEntry(entry);
 const db=handle(env);
 let ambiguous=null;
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  await readBaselineMarker(db,stage,baselineGeneration);
  const stored=await loadViewings(db,entries.map(entry=>({filmId,key:entry.key})));
  const at=now();checkIso(at,'now');
  const writes=[],items=[];let inserted=0,unchanged=0,conflicts=0;
  for(const entry of entries){
   const prior=stored.get(filmId+'\u0000'+entry.key)??null;
   const columns=entryToColumns(entry);
   if(prior){
    if(Object.entries(columns).every(([field,value])=>canonical(prior[field]??null)===canonical(value??null))){
     unchanged++;items.push(['EXISTS (SELECT 1 FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?)',[filmId,entry.key,Number(prior.rev)]]);
    }else conflicts++;
    continue;
   }
   inserted++;items.push(['NOT EXISTS (SELECT 1 FROM personal_viewing WHERE film_id=? AND viewing_key=?)',[filmId,entry.key]]);
   writes.push([VIEWING_INSERT,viewingParams(filmId,entry,1,at)]);
  }
  if(!writes.length)return {planned:entries.length,inserted:0,unchanged,conflicts,written:false};
  try{await run(db,[...baselineGuardStatements(stage,baselineGeneration,items),...writes]);}
  catch(error){
   const text=message(error);
   if(FOREIGN_KEY.test(text))throw refuse('film_unknown',filmId,error);
   if(CHECK_FAILED.test(text)){ambiguous=null;continue;}
   ambiguous=error;continue;
  }
  return {planned:entries.length,inserted,unchanged,conflicts,written:true};
 }
 if(ambiguous)throw refuse('personal_unavailable','write',ambiguous);
 throw refuse('write_contention');
}

// Per-film read: entries of one Film through the date index, plus the summary the legacy `summarize` computes over
// confirmed entries (an uncertain count is a lower bound and says so in `*Exact`).
export function summarizeViewings(entries){
 const out={viewingCount:0,viewingCountExact:true,lastWatchedAt:null,rewatches:0,rewatchesExact:true};
 for(const entry of entries||[]){
  const day=entry.keyBasis==='identity_date';
  out.viewingCount+=entry.viewings||1;
  if(entry.viewingsCertain===false)out.viewingCountExact=false;
  out.rewatches+=day?entry.rewatchRows||0:entry.rewatch===true?1:0;
  if(entry.viewingsCertain===false||(day?entry.rewatchUnknownRows!==0:entry.rewatch==='unknown'))out.rewatchesExact=false;
  if(entry.watchedDate&&(!out.lastWatchedAt||entry.watchedDate>out.lastWatchedAt))out.lastWatchedAt=entry.watchedDate;
 }
 return out;
}
export async function readFilmViewings(env,filmId,{stage=STAGE_B}={}){
 checkFilm(filmId);
 const db=handle(env);
 let out;
 try{
  out=await db.batch([
   db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage),
   db.prepare('SELECT '+VIEWING_COLUMNS+' FROM personal_viewing WHERE film_id=? ORDER BY watched_date IS NULL, watched_date DESC, viewing_key').bind(filmId)]);
 }catch(error){
  if(NO_TABLE.test(message(error)))return {available:false,reason:'schema_absent',filmId,...summarizeViewings([]),entries:[]};
  throw refuse('personal_unavailable','read',error);
 }
 const marker=markerState(out[0].results?.[0]??null);
 if(!marker.open)return {available:false,reason:marker.reason,...(marker.detail?{detail:marker.detail}:{}),filmId,...summarizeViewings([]),entries:[]};
 const entries=(out[1].results||[]).map(viewingRowToEntry);
 return {available:true,filmId,...summarizeViewings(entries),entries};
}

// ---- the Diary cursor ----
const CURSOR_COLUMNS='id,rev,newest_watched_date,oldest_watched_date,reached_end,resume_page,window_recent,last_attempt_at,last_success_at,last_failure_at,last_outcome,stop_reason,counts_json,writer_run_id,writer_step,updated_at';
function cursorRowToState(row){
 if(!row)return null;
 return {schemaVersion:2,coverage:{newestWatchedDate:row.newest_watched_date,oldestWatchedDate:row.oldest_watched_date,reachedEnd:Number(row.reached_end)===1,...(Number(row.window_recent)===1?{window:'recent'}:{})},resumePage:row.resume_page,lastAttemptAt:row.last_attempt_at,lastSuccessAt:row.last_success_at,lastFailureAt:row.last_failure_at,lastOutcome:row.last_outcome,stopReason:row.stop_reason,counts:row.counts_json?JSON.parse(row.counts_json):null,writer:row.writer_run_id||row.writer_step?{runId:row.writer_run_id,step:row.writer_step}:null};
}
function cursorParams(state,rev,at){
 const coverage=state?.coverage||{};
 const counts=state?.counts??null;
 if(counts!==null&&(typeof counts!=='object'||JSON.stringify(counts).length>4000))throw refuse('invalid_cursor','counts');
 return [1,rev,coverage.newestWatchedDate??null,coverage.oldestWatchedDate??null,coverage.reachedEnd?1:0,coverage.reachedEnd?null:(state?.resumePage??null),coverage.window==='recent'?1:0,state?.lastAttemptAt??null,state?.lastSuccessAt??null,state?.lastFailureAt??null,state?.lastOutcome??null,state?.stopReason??null,counts?JSON.stringify(counts):null,state?.writer?.runId??null,state?.writer?.step??null,at];
}
function checkCursorState(state){
 if(!state||typeof state!=='object')throw refuse('invalid_cursor','state');
 const coverage=state.coverage||{};
 checkDate(coverage.newestWatchedDate??null,'coverage.newestWatchedDate');
 checkDate(coverage.oldestWatchedDate??null,'coverage.oldestWatchedDate');
 if(state.resumePage!=null&&(!Number.isInteger(state.resumePage)||state.resumePage<2))throw refuse('invalid_cursor','resumePage');
 for(const [field,value] of [['lastAttemptAt',state.lastAttemptAt],['lastSuccessAt',state.lastSuccessAt],['lastFailureAt',state.lastFailureAt]])if(value!=null)checkIso(value,field);
 if(state.lastOutcome!=null&&(typeof state.lastOutcome!=='string'||!state.lastOutcome.length||state.lastOutcome.length>40))throw refuse('invalid_cursor','lastOutcome');
 if(state.stopReason!=null&&(typeof state.stopReason!=='string'||!state.stopReason.length||state.stopReason.length>200))throw refuse('invalid_cursor','stopReason');
}
async function readCursorRow(db,stage){
 let out;
 try{
  out=await db.batch([
   db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage),
   db.prepare('SELECT '+CURSOR_COLUMNS+' FROM personal_diary_cursor WHERE id=1').bind()]);
 }catch(error){
  if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);
  throw refuse('personal_unavailable','read',error);
 }
 return {marker:markerState(out[0].results?.[0]??null),row:out[1].results?.[0]??null};
}
export async function readDiaryCursor(env,{stage=STAGE_B}={}){
 const db=handle(env);
 let read;
 try{read=await readCursorRow(db,stage);}
 catch(error){if(error instanceof PersonalFactsError&&error.code==='stage_not_open')return {available:false,reason:'schema_absent',cursor:null};throw error;}
 if(!read.marker.open)return {available:false,reason:read.marker.reason,...(read.marker.detail?{detail:read.marker.detail}:{}),cursor:null};
 return {available:true,cursor:cursorRowToState(read.row)};
}
// Commits through the retained `mergeCursor` (progress join, diagnostic winner) guarded by the stored rev.
// `progressOnly` carries progress without diagnostics, exactly the legacy per-page checkpoint (ADR 0060 decision 6).
export async function commitDiaryCursor(env,{state,writer=null,progressOnly=false,now=nowIso,stage=STAGE_B}={}){
 checkCursorState(state);
 const stamp={runId:String(writer?.runId||'unknown'),step:String(writer?.step||'inline')};
 if(stamp.runId.length>100||stamp.step.length>100)throw refuse('invalid_cursor','writer');
 const db=handle(env);
 let ambiguous=null;
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const {marker,row}=await readCursorRow(db,stage);
  if(!marker.open)throw refuse(marker.reason,marker.detail);
  const storedState=cursorRowToState(row);
  // A progress-only checkpoint merges progress alone: no diagnostic field and no writer stamp of its own, exactly
  // the legacy per-page checkpoint, so it can never win the diagnostic record.
  const merged=mergeCursor(storedState??emptyState(),progressOnly?{coverage:state.coverage||{},resumePage:state.resumePage??null}:{...state,writer:stamp});
  if(storedState&&canonical(merged)===canonical(storedState))return {outcome:'unchanged',cursor:merged,rev:Number(row.rev),...(ambiguous!==null?{replay:true}:{})};
  const at=now();checkIso(at,'now');
  const rev=row?Number(row.rev)+1:1;
  const clause=row?'EXISTS (SELECT 1 FROM personal_diary_cursor WHERE id=1 AND rev=?)':'NOT EXISTS (SELECT 1 FROM personal_diary_cursor WHERE id=1)';
  const params=row?[Number(row.rev)]:[];
  const write=row
   ? ['UPDATE personal_diary_cursor SET rev=?,newest_watched_date=?,oldest_watched_date=?,reached_end=?,resume_page=?,window_recent=?,last_attempt_at=?,last_success_at=?,last_failure_at=?,last_outcome=?,stop_reason=?,counts_json=?,writer_run_id=?,writer_step=?,updated_at=? WHERE id=1 AND rev=?',[...cursorParams(merged,rev,at).slice(1),Number(row.rev)]]
   : ['INSERT INTO personal_diary_cursor ('+CURSOR_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',cursorParams(merged,rev,at)];
  try{await run(db,[guardStatement(stage,marker,[clause],params),write]);}
  catch(error){
   const text=message(error);
   if(CHECK_FAILED.test(text)){ambiguous=null;continue;}
   ambiguous=error;continue;
  }
  return {outcome:row?'updated':'created',cursor:merged,rev};
 }
 if(ambiguous)throw refuse('personal_unavailable','write',ambiguous);
 throw refuse('write_contention');
}
// One-time baseline import of the legacy cursor document (G2, before the flip, through the same pinned pre-flip
// seam as the history import): progress and diagnostics land verbatim, once. A second import is refused rather
// than merged, so a baseline cannot silently move a cursor the new authority already owns.
export async function importDiaryCursor(env,{state,baselineGeneration,now=nowIso,stage=STAGE_B}={}){
 checkCursorState(state);
 const db=handle(env);
 await readBaselineMarker(db,stage,baselineGeneration);
 const {row}=await readCursorRow(db,stage);
 if(row)throw refuse('cursor_exists','personal_diary_cursor');
 const at=now();checkIso(at,'now');
 const local={...state,writer:state.writer??null};
 try{await run(db,[...baselineGuardStatements(stage,baselineGeneration,[['NOT EXISTS (SELECT 1 FROM personal_diary_cursor WHERE id=1)',[]]]),['INSERT INTO personal_diary_cursor ('+CURSOR_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',cursorParams(local,1,at)]]);}
 catch(error){if(CHECK_FAILED.test(message(error)))throw refuse('cursor_exists','personal_diary_cursor',error);throw refuse('personal_unavailable','write',error);}
 return {outcome:'imported',rev:1,cursor:cursorRowToState({...Object.fromEntries(CURSOR_COLUMNS.split(',').map((name,i)=>[name,cursorParams(local,1,at)[i]]))})};
}

// The ordered page commit of ADR 0246 decisions 6.1/8: history (viewings) first, then the page's fact effects
// through the one fact writer, then the cursor LAST and only when both predecessors succeeded. A cursor-bearing
// page REQUIRES the explicit fact step: omitting `factEffects` (or a step that settles with no explicit result)
// refuses `fact_step_missing` before the cursor can move; an explicit no-effects result is a successful step. A
// fact failure leaves the merged viewings in place (a retry of the same page is idempotent) and the cursor untouched.
// successful fact-step completions: the retained writer outcomes (new/replaces write the fact; older,
// older_floor and unchanged complete with no write, the successful no-write replay included) and the explicit
// caller-declared no-effects result. Anything else — omitted, null, false, or a returned failure such as
// {outcome:'refused'} — is not a completed fact step and never commits the cursor.
const FACT_STEP_SUCCESS=new Set(['new','replaces','older','older_floor','unchanged','no_effects']);
export async function applyDiaryPage(env,{rows,observedAt,page=1,lastPage=true,factEffects=null,cursor=null,writer=null,progressOnlyCursor=false,now=nowIso,stage=STAGE_B}={}){
 if(cursor&&typeof factEffects!=='function')throw refuse('fact_step_missing','cursor');
 const viewings=await applyDiaryViewings(env,{rows,observedAt,page,lastPage,now,stage});
 let facts=null;
 if(factEffects){
  try{facts=await factEffects(env);}
  catch(error){throw refuse('fact_effects_failed',String(error?.code||error?.message||'fact_effects').slice(0,200),error);}
  if(!facts||typeof facts!=='object'||typeof facts.outcome!=='string'||!FACT_STEP_SUCCESS.has(facts.outcome))
   throw refuse('fact_step_missing',facts&&typeof facts==='object'&&typeof facts.outcome==='string'?facts.outcome:'result');
 }
 const committed=cursor?await commitDiaryCursor(env,{state:cursor,writer,progressOnly:progressOnlyCursor,now,stage}):null;
 return {viewings,facts,cursor:committed};
}

// ---- the removal queue ----
const LOOKUP_COLUMNS='lid,film_id,url,state,attempts,enqueued_at,next_attempt_at,last_attempt_at,last_result,last_error,rating,checked_at,claim_token,claim_at,legacy,legacy_link_json,rev,updated_at';
const CONTROL_COLUMNS='id,rev,dropped_refs,paused_until,paused_by,legacy_link_json,updated_at';
const EVENT_KEY=/^(?:events\/items\/\d{13}-[A-Za-z0-9_-]{1,160}|events\/pub\/[A-Za-z0-9_.:-]{1,120})\.json$/;
const REF_ISSUES=['event_missing','film_not_in_event','event_unrated','event_identity'];
function removalRef(ref){
 const eventKey=String(ref?.eventKey||'');
 if(!EVENT_KEY.test(eventKey))return null;
 return {eventKey,sourceRunId:typeof ref.sourceRunId==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(ref.sourceRunId)?ref.sourceRunId:null,at:typeof ref.at==='string'&&ISO.test(ref.at)?ref.at:null,resolved:false};
}
const halfStar=value=>value!=null&&validValue('rating',value)?Number(value):null;
function lookupRowToEntry(row,refs){
 return {lid:row.lid,filmId:row.film_id,url:row.url,state:row.state,attempts:Number(row.attempts),enqueuedAt:row.enqueued_at,nextAttemptAt:row.next_attempt_at,lastAttemptAt:row.last_attempt_at,lastResult:row.last_result,lastError:row.last_error,rating:row.rating,checkedAt:row.checked_at,claimToken:row.claim_token,claimAt:row.claim_at,legacy:Number(row.legacy)===1,legacyLink:row.legacy_link_json?JSON.parse(row.legacy_link_json):null,rev:Number(row.rev),refs:(refs||[]).map(ref=>({eventKey:ref.event_key,sourceRunId:ref.source_run_id,at:ref.at,resolved:Number(ref.resolved)===1,checkedAt:ref.checked_at,issue:ref.issue}))};
}
async function readQueue(db,lids,stage=STAGE_B){
 const marker=await readMarker(db,stage);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 const unique=[...new Set(lids)];
 let lookups=[],refs=[],control=null;
 try{
  const statements=[db.prepare('SELECT '+CONTROL_COLUMNS+' FROM personal_removal_control WHERE id=1').bind()];
  if(unique.length)statements.push(db.prepare('SELECT '+LOOKUP_COLUMNS+' FROM personal_removal_lookup WHERE lid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(unique)));
  if(unique.length)statements.push(db.prepare('SELECT lid,event_key,source_run_id,at,resolved,checked_at,issue FROM personal_removal_ref WHERE lid IN (SELECT value FROM json_each(?)) ORDER BY at,event_key').bind(JSON.stringify(unique)));
  const out=await db.batch(statements);
  control=out[0].results?.[0]??null;
  lookups=out[1]?.results||[];refs=out[2]?.results||[];
 }catch(error){
  if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);
  throw refuse('personal_unavailable','read',error);
 }
 const byLid=new Map();
 for(const row of lookups)byLid.set(row.lid,lookupRowToEntry(row,refs.filter(ref=>ref.lid===row.lid)));
 return {marker,control,byLid};
}
const refCap=(refs,control)=>{
 const next=[...refs];
 let dropped=0;
 while(next.length>REMOVAL_REFS_MAX){
  const order=(a,b)=>String(a.at||'')<String(b.at||'')?-1:String(a.at||'')>String(b.at||'')?1:a.eventKey<b.eventKey?-1:a.eventKey>b.eventKey?1:0;
  const victim=(next.filter(item=>item.resolved===true).sort(order).length?next.filter(item=>item.resolved===true).sort(order):[...next].sort(order))[0];
  next.splice(next.indexOf(victim),1);dropped++;
 }
 if(dropped&&control)control.dropped_refs=Number(control.dropped_refs)+dropped;
 return {refs:next,dropped,victims:refs.filter(ref=>!next.includes(ref))};
};
function lookupParams(entry,rev,at){
 return [entry.lid,entry.filmId??null,entry.url,entry.state,entry.attempts,entry.enqueuedAt,entry.nextAttemptAt??null,entry.lastAttemptAt??null,entry.lastResult??null,entry.lastError??null,entry.rating??null,entry.checkedAt??null,entry.claimToken??null,entry.claimAt??null,entry.legacy?1:0,entry.legacyLink?JSON.stringify(entry.legacyLink):null,rev,at];
}
const LOOKUP_INSERT='INSERT INTO personal_removal_lookup ('+LOOKUP_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
const LOOKUP_UPDATE='UPDATE personal_removal_lookup SET film_id=?,url=?,state=?,attempts=?,enqueued_at=?,next_attempt_at=?,last_attempt_at=?,last_result=?,last_error=?,rating=?,checked_at=?,claim_token=?,claim_at=?,legacy=?,legacy_link_json=?,rev=?,updated_at=? WHERE lid=? AND rev=?';
const lookupUpdateParams=(entry,rev,at)=>[...lookupParams(entry,rev,at).slice(1),entry.lid,rev-1];
async function queueBatch(db,stage,marker,controlBefore,controlAfter,items,statements,at){
 const all=[...guardStatements(stage,marker,items)];
 if(controlAfter&&canonical(controlAfter)!==canonical(controlBefore))all.push(['UPDATE personal_removal_control SET rev=?,dropped_refs=?,paused_until=?,paused_by=?,legacy_link_json=?,updated_at=? WHERE id=1 AND rev=?',[Number(controlBefore.rev)+1,controlAfter.dropped_refs,controlAfter.paused_until,controlAfter.paused_by,controlAfter.legacy_link_json,at,Number(controlBefore.rev)]]);
 all.push(...statements);
 await run(db,all);
}
// Enqueue by the retained `addRemovalRef` rules: a replayed (film,event) pair adds nothing, a new reference on a
// finished entry reopens it (pending, no attempts, fresh enqueue time, no claim), past twenty references the oldest
// resolved (else oldest unresolved) is dropped and counted. Without a reference an absent film becomes `legacy`.
export async function enqueueRemovalLookups(env,{films,ref=null,at,now=nowIso,stage=STAGE_B}={}){
 if(!Array.isArray(films)||films.length>500)throw refuse('batch_too_large',String(films?.length));
 checkIso(at,'at');
 const wanted=[];
 for(const film of films){
  const lid=String(film?.id??film?.lid??''),url=String(film?.url||'');
  if(!LID.test(lid)||!/^https:\/\/letterboxd\.com\/film\/[a-z0-9-]+\/$/.test(url))continue;
  if(film.filmId!=null)checkFilm(film.filmId);
  wanted.push({lid,url,filmId:film.filmId??null});
 }
 const reference=removalRef(ref);
 const db=handle(env);
 let ambiguous=null;
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const atNow=now();checkIso(atNow,'now');
  const {marker,control,byLid}=await readQueue(db,wanted.map(film=>film.lid),stage);
  if(!control)throw refuse('stage_not_open','schema_absent');
  const controlAfter={...control};
  const statements=[],items=[];let enqueued=0,changed=0;
  for(const film of wanted){
   const existing=byLid.get(film.lid);
   if(!existing){
    const entry={lid:film.lid,filmId:film.filmId,url:film.url,state:'pending',attempts:0,enqueuedAt:at,nextAttemptAt:at,lastAttemptAt:null,lastResult:null,lastError:null,rating:null,checkedAt:null,claimToken:null,claimAt:null,legacy:!reference,legacyLink:null,refs:reference?[{...reference}]:[]};
    statements.push([LOOKUP_INSERT,lookupParams(entry,1,atNow)]);
    if(reference)statements.push(['INSERT INTO personal_removal_ref (lid,event_key,source_run_id,at,resolved,checked_at,issue) VALUES (?,?,?,?,0,NULL,NULL)',[film.lid,reference.eventKey,reference.sourceRunId,reference.at]]);
    items.push(['NOT EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=?)',[film.lid]]);
    enqueued++;changed++;
    continue;
   }
   items.push(['EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=? AND rev=?)',[film.lid,existing.rev]]);
   if(!reference){
    if(!existing.filmId&&film.filmId){const updated={...existing,filmId:film.filmId};statements.push([LOOKUP_UPDATE,lookupUpdateParams(updated,existing.rev+1,atNow)]);changed++;}
    continue;
   }
   if(existing.refs.some(item=>item.eventKey===reference.eventKey)){
    if(!existing.filmId&&film.filmId){const updated={...existing,filmId:film.filmId};statements.push([LOOKUP_UPDATE,lookupUpdateParams(updated,existing.rev+1,atNow)]);changed++;}
    continue;
   }
   const capped=refCap([...existing.refs,{...reference}],controlAfter);
   const updated={...existing,url:existing.url||film.url,filmId:existing.filmId??film.filmId,refs:capped.refs,legacy:false};
   if(existing.state!=='pending')Object.assign(updated,{state:'pending',attempts:0,enqueuedAt:at,nextAttemptAt:at,claimToken:null,claimAt:null});
   statements.push([LOOKUP_UPDATE,lookupUpdateParams(updated,existing.rev+1,atNow)]);
   for(const victim of capped.victims)statements.push(['DELETE FROM personal_removal_ref WHERE lid=? AND event_key=?',[film.lid,victim.eventKey]]);
   // The incoming reference itself can be the cap victim (the oldest when it arrives out of order): it is counted
   // dropped and never inserted, exactly as the legacy queue keeps `refs` without it.
   if(capped.refs.some(item=>item.eventKey===reference.eventKey))statements.push(['INSERT INTO personal_removal_ref (lid,event_key,source_run_id,at,resolved,checked_at,issue) VALUES (?,?,?,?,0,NULL,NULL)',[film.lid,reference.eventKey,reference.sourceRunId,reference.at]]);
   changed++;
  }
  const dropped=Number(controlAfter.dropped_refs)-Number(control.dropped_refs);
  if(!statements.length)return {enqueued:0,changed:0,droppedRefs:0,at,...(ambiguous!==null?{replay:true}:{})};
  items.push(['EXISTS (SELECT 1 FROM personal_removal_control WHERE id=1 AND rev=?)',[Number(control.rev)]]);
  try{await queueBatch(db,stage,marker,control,controlAfter,items,statements,atNow);}
  catch(error){
   const text=message(error);
   if(FOREIGN_KEY.test(text))throw refuse('film_unknown',undefined,error);
   if(CHECK_FAILED.test(text)){ambiguous=null;continue;}
   ambiguous=error;continue;
  }
  return {enqueued,changed,droppedRefs:dropped,at};
 }
 if(ambiguous)throw refuse('personal_unavailable','enqueue',ambiguous);
 throw refuse('write_contention');
}
export async function readRemovalLookup(env,lid,{stage=STAGE_B}={}){
 if(!LID.test(String(lid)))throw refuse('invalid_lid');
 const {byLid}=await readQueue(handle(env),[lid],stage);
 return byLid.get(lid)??null;
}
export async function readRemovalControl(env,{stage=STAGE_B}={}){
 const {control}=await readQueue(handle(env),[],stage);
 if(!control)return null;
 return {droppedRefs:Number(control.dropped_refs),pausedUntil:control.paused_until,pausedBy:control.paused_by,legacyLink:control.legacy_link_json?JSON.parse(control.legacy_link_json):null,rev:Number(control.rev)};
}
export async function dueRemovalLookups(env,{now=Date.now(),limit=5,stage=STAGE_B}={}){
 const atMs=typeof now==='number'?now:Date.parse(now);
 if(!Number.isFinite(atMs))throw refuse('invalid_diary','now');
 const db=handle(env);
 // The queue pause is enforced at this boundary, exactly as the legacy ratings step stops claiming while
 // `pausedUntil` is in the future: nothing is due during a block or rate-limit pause.
 const {control}=await readQueue(db,[],stage);
 if(control?.paused_until&&Date.parse(control.paused_until)>atMs)return [];
 let rows;
 try{rows=(await db.prepare(`SELECT lid FROM personal_removal_lookup WHERE state='pending' AND attempts<${REMOVAL_MAX_ATTEMPTS} AND next_attempt_at<=? ORDER BY enqueued_at,lid LIMIT ?`).bind(new Date(atMs).toISOString(),Math.max(1,Math.min(Number(limit)||5,500))).all()).results||[];}
 catch(error){if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);throw refuse('personal_unavailable','read',error);}
 return rows.map(row=>row.lid);
}
// The claim before a request: recorded before any upstream call, so a killed request cannot loop. A second claim
// while the entry is not due, exhausted or finished refuses `not_due`.
export async function claimRemovalLookup(env,{lid,token,at,now,stage=STAGE_B}={}){
 if(!LID.test(String(lid)))throw refuse('invalid_lid');
 if(typeof token!=='string'||!token.length||token.length>100)throw refuse('invalid_diary','token');
 checkIso(at,'at');
 const nowMs=typeof now==='number'?now:Date.parse(at);
 const db=handle(env);
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const {marker,control,byLid}=await readQueue(db,[lid],stage);
  const entry=byLid.get(lid);
  if(!entry)throw refuse('removal_unknown',lid);
  if(control?.paused_until&&Date.parse(control.paused_until)>nowMs)throw refuse('queue_paused',control.paused_by||'blocked');
  if(entry.state!=='pending'||entry.attempts>=REMOVAL_MAX_ATTEMPTS||entry.nextAttemptAt==null||Date.parse(entry.nextAttemptAt)>nowMs)throw refuse('not_due',entry.state);
  const updated={...entry,attempts:entry.attempts+1,lastAttemptAt:at,nextAttemptAt:new Date(nowMs+REMOVAL_RETRY_MS.claimed).toISOString(),lastResult:'claimed',claimToken:token,claimAt:at};
  try{
   // The control rev rides in the claim batch itself: a concurrent settlement on another film that pauses the
   // queue (and bumps the control rev) between this read and the batch trips the guard, and the retry rereads
   // the pause and refuses queue_paused instead of charging an attempt against a paused queue.
   await run(db,[...guardStatements(stage,marker,[['EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=? AND rev=? AND state=\'pending\' AND attempts<? AND claim_token IS NOT ?)',[lid,entry.rev,REMOVAL_MAX_ATTEMPTS,token]],['EXISTS (SELECT 1 FROM personal_removal_control WHERE id=1 AND rev=?)',[Number(control.rev)]]]),[LOOKUP_UPDATE,lookupUpdateParams(updated,entry.rev+1,at)]]);
  }catch(error){
   if(CHECK_FAILED.test(message(error)))continue;
   throw refuse('personal_unavailable','write',error);
  }
  return {outcome:'claimed',lid,attempts:updated.attempts,nextAttemptAt:updated.nextAttemptAt};
 }
 throw refuse('write_contention');
}
function removalOutcomeFields(entry,result,error,at){
 const later=kind=>new Date(Date.parse(at)+REMOVAL_RETRY_MS[kind]).toISOString(),last=entry.attempts>=REMOVAL_MAX_ATTEMPTS;
 if(error){
  const code=/HTTP 403\b/.test(error)?'blocked':/HTTP 429\b/.test(error)?'rate_limited':'failed';
  return {...entry,state:last?'gave_up':'pending',lastResult:code,lastError:String(error).slice(0,120),nextAttemptAt:last?null:later(code),claimToken:null,claimAt:null};
 }
 if(result?.status==='saved'||result?.status==='unchanged'){
  const rating=halfStar(result.rating);
  if(rating==null)throw refuse('invalid_rating','result.rating');
  return {...entry,state:'rated',rating,lastResult:result.status,checkedAt:at,nextAttemptAt:null,lastError:null,claimToken:null,claimAt:null};
 }
 if(result?.status==='not_rated')return {...entry,state:last?'not_rated':'pending',lastResult:'not_rated',checkedAt:at,nextAttemptAt:last?null:later('not_rated'),lastError:null,claimToken:null,claimAt:null};
 const status=result?.status||'not_found';
 return {...entry,state:status==='identity_conflict'?'conflict':'not_found',lastResult:status,checkedAt:at,nextAttemptAt:null,lastError:null,claimToken:null,claimAt:null};
}
// The outcome of a claimed request, accepted only while the caller's token is still the entry's claim (a late
// outcome of an earlier lookup is refused `claim_moved` and changes nothing). A blocked or rate-limited outcome
// pauses the whole queue, as the legacy writer does.
export async function applyRemovalOutcome(env,{lid,result=null,error=null,token,at,now,stage=STAGE_B}={}){
 if(!LID.test(String(lid)))throw refuse('invalid_lid');
 checkIso(at,'at');
 const nowMs=typeof now==='number'?now:Date.parse(at);
 const db=handle(env);
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const {marker,control,byLid}=await readQueue(db,[lid],stage);
  const entry=byLid.get(lid);
  if(!entry)throw refuse('removal_unknown',lid);
  if(entry.state!=='pending'||entry.claimToken!==token)throw refuse('claim_moved',lid);
  const updated=removalOutcomeFields(entry,result,error,at);
  const controlAfter={...control};
  if(updated.lastResult==='blocked'||updated.lastResult==='rate_limited'){
   controlAfter.paused_until=new Date(nowMs+REMOVAL_RETRY_MS[updated.lastResult]).toISOString();
   controlAfter.paused_by=updated.lastResult;
  }
  try{await queueBatch(db,stage,marker,control,controlAfter,[['EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=? AND rev=? AND state=\'pending\' AND claim_token=?)',[lid,entry.rev,token]],['EXISTS (SELECT 1 FROM personal_removal_control WHERE id=1 AND rev=?)',[Number(control.rev)]]],[[LOOKUP_UPDATE,lookupUpdateParams(updated,entry.rev+1,at)]],at);}
  catch(error2){
   if(CHECK_FAILED.test(message(error2)))continue;
   throw refuse('personal_unavailable','write',error2);
  }
  return {outcome:'applied',lid,state:updated.state,lastResult:updated.lastResult,rating:updated.rating??null,nextAttemptAt:updated.nextAttemptAt};
 }
 throw refuse('write_contention');
}
// A confirmed rating resolves the entry on the spot: `fact` only from pending (ADR 0077), `diary` from any
// non-rated state. Null and absence resolve nothing.
export async function resolveRemovalByConfirmedRating(env,{lid,rating,at,via='fact',stage=STAGE_B}={}){
 if(!LID.test(String(lid)))throw refuse('invalid_lid');
 checkIso(at,'at');
 if(via!=='fact'&&via!=='diary')throw refuse('invalid_diary','via');
 const confirmed=halfStar(rating);
 if(rating!=null&&confirmed==null)throw refuse('invalid_rating','rating');
 if(confirmed==null)return {outcome:'unchanged'};
 const db=handle(env);
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const {marker,byLid}=await readQueue(db,[lid],stage);
  const entry=byLid.get(lid);
  if(!entry||(via==='fact'?entry.state!=='pending':entry.state==='rated'))return {outcome:'unchanged'};
  const updated={...entry,state:'rated',rating:confirmed,lastResult:via,checkedAt:at,nextAttemptAt:null,claimToken:null,claimAt:null,lastError:null};
  try{await run(db,[guardStatement(stage,marker,['EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=? AND rev=?)'],[lid,entry.rev]),[LOOKUP_UPDATE,lookupUpdateParams(updated,entry.rev+1,at)]]);}
  catch(error){if(CHECK_FAILED.test(message(error)))continue;throw refuse('personal_unavailable','write',error);}
  return {outcome:'resolved',lid,state:'rated',lastResult:via,rating:confirmed};
 }
 throw refuse('write_contention');
}
// The queue half of settling one reference: stamp the check, resolve it or record why it cannot settle yet. The
// event write itself stays with the Events writer; this module never writes an event.
export async function settleRemovalRef(env,{lid,eventKey,issue=null,at,stage=STAGE_B}={}){
 if(!LID.test(String(lid))||!EVENT_KEY.test(String(eventKey)))throw refuse('invalid_ref');
 if(issue!==null&&!REF_ISSUES.includes(issue))throw refuse('invalid_ref','issue');
 checkIso(at,'at');
 const db=handle(env);
 const marker=await readMarker(db,stage);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 let out;
 try{
  out=await db.batch([
   db.prepare('UPDATE personal_removal_ref SET checked_at=?,resolved=?,issue=? WHERE lid=? AND event_key=? AND resolved=0 AND EXISTS (SELECT 1 FROM personal_stage WHERE stage=? AND state=\'open\' AND generation=flip_generation AND generation=?)').bind(at,issue?0:1,issue,lid,eventKey,stage,marker.generation),
   db.prepare('SELECT changes() AS n').bind()]);
 }catch(error){throw refuse('personal_unavailable','write',error);}
 if(Number(out[1]?.results?.[0]?.n)!==1)return {outcome:'unchanged',lid,eventKey};
 return {outcome:'applied',lid,eventKey,resolved:!issue,issue};
}
// Attach a removal event to a rated legacy entry without reopening it and without a request (the legacy link scan
// of ADR 0060 decision 3): the reference lands unresolved for the settler, the rating is never replaced.
export async function attachLegacyRemovalRef(env,{lid,ref,at,now=nowIso,stage=STAGE_B}={}){
 if(!LID.test(String(lid)))throw refuse('invalid_lid');
 const reference=removalRef(ref);
 if(!reference)throw refuse('invalid_ref');
 checkIso(at,'at');
 const db=handle(env);
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const atNow=now();checkIso(atNow,'now');
  const {marker,control,byLid}=await readQueue(db,[lid],stage);
  const entry=byLid.get(lid);
  const candidate=entry&&entry.legacy===true&&entry.state==='rated'&&halfStar(entry.rating)!=null&&entry.legacyLink?.done!==true;
  if(!candidate||entry.refs.some(item=>item.eventKey===reference.eventKey))return {outcome:'unchanged',lid};
  const controlAfter={...control};
  const capped=refCap([...entry.refs,{...reference}],controlAfter);
  const updated={...entry,refs:capped.refs,legacy:false};
  const statements=[[LOOKUP_UPDATE,lookupUpdateParams(updated,entry.rev+1,atNow)]];
  for(const victim of capped.victims)statements.push(['DELETE FROM personal_removal_ref WHERE lid=? AND event_key=?',[lid,victim.eventKey]]);
  if(capped.refs.some(item=>item.eventKey===reference.eventKey))statements.push(['INSERT INTO personal_removal_ref (lid,event_key,source_run_id,at,resolved,checked_at,issue) VALUES (?,?,?,?,0,NULL,NULL)',[lid,reference.eventKey,reference.sourceRunId,reference.at]]);
  try{await queueBatch(db,stage,marker,control,controlAfter,[['EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=? AND rev=?)',[lid,entry.rev]],['EXISTS (SELECT 1 FROM personal_removal_control WHERE id=1 AND rev=?)',[Number(control.rev)]]],statements,atNow);}
  catch(error){if(CHECK_FAILED.test(message(error)))continue;throw refuse('personal_unavailable','write',error);}
  return {outcome:'attached',lid,state:'rated',droppedRefs:capped.dropped};
 }
 throw refuse('write_contention');
}
// The legacy-link scan cursor on the control row, compare-and-swap on the scan value the caller read.
export async function setRemovalLegacyScan(env,{scan,expected=undefined,now=nowIso,stage=STAGE_B}={}){
 const db=handle(env);
 for(let attempt=0;attempt<WRITE_ATTEMPTS;attempt++){
  const atNow=now();checkIso(atNow,'now');
  const {marker,control}=await readQueue(db,[],stage);
  if(!control)throw refuse('stage_not_open','schema_absent');
  const current=control.legacy_link_json?JSON.parse(control.legacy_link_json):null;
  if(expected!==undefined&&canonical(current)!==canonical(expected??null))throw refuse('scan_moved');
  let next=null;
  if(scan!==null){
   if(!scan||!Array.isArray(scan.ids)||scan.ids.length>500||scan.ids.some(id=>!LID.test(String(id)))||!(scan.cursor==null||(typeof scan.cursor==='string'&&scan.cursor.length<=400)))throw refuse('invalid_ref','scan');
   if(scan.startedAt!=null)checkIso(scan.startedAt,'scan.startedAt');
   next={ids:scan.ids,cursor:scan.cursor??null,startedAt:scan.startedAt??null};
   if(JSON.stringify(next).length>4000)throw refuse('invalid_ref','scan');
  }
  if(canonical(next)===canonical(current))return {outcome:next?'stored':'cleared',rev:Number(control.rev)};
  const controlAfter={...control,legacy_link_json:next?JSON.stringify(next):null};
  try{await queueBatch(db,stage,marker,control,controlAfter,[['EXISTS (SELECT 1 FROM personal_removal_control WHERE id=1 AND rev=?)',[Number(control.rev)]]],[],atNow);}
  catch(error){if(CHECK_FAILED.test(message(error)))continue;throw refuse('personal_unavailable','write',error);}
  return {outcome:next?'stored':'cleared',rev:Number(control.rev)+1};
 }
 throw refuse('write_contention');
}
// Version-2 retention, retained: an entry with an unresolved reference is never deleted by age or by the cap; a
// pending entry expires after the keep window; only fully resolved finished entries are deleted, oldest first.
export async function pruneRemovalLookups(env,{now=Date.now(),at=null,stage=STAGE_B}={}){
 const nowMs=typeof now==='number'?now:Date.parse(now);
 if(!Number.isFinite(nowMs))throw refuse('invalid_diary','now');
 const atIso=at||new Date(nowMs).toISOString();
 const db=handle(env);
 const marker=await readMarker(db,stage);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 let rows,refs,control;
 try{
  const out=await db.batch([
   db.prepare('SELECT '+LOOKUP_COLUMNS+' FROM personal_removal_lookup').bind(),
   db.prepare('SELECT lid,event_key,source_run_id,at,resolved,checked_at,issue FROM personal_removal_ref').bind(),
   db.prepare('SELECT '+CONTROL_COLUMNS+' FROM personal_removal_control WHERE id=1').bind()]);
  rows=out[0].results||[];refs=out[1].results||[];control=out[2].results?.[0]??null;
 }catch(error){if(NO_TABLE.test(message(error)))throw refuse('stage_not_open','schema_absent',error);throw refuse('personal_unavailable','read',error);}
 if(!control)throw refuse('stage_not_open','schema_absent');
 const entries=rows.map(row=>lookupRowToEntry(row,refs.filter(ref=>ref.lid===row.lid)));
 const old=entry=>!(nowMs-Date.parse(entry.enqueuedAt)<=REMOVAL_KEEP_MS);
 const veryOld=entry=>!(nowMs-Date.parse(entry.enqueuedAt)<=2*REMOVAL_KEEP_MS);
 const expired=[],deleted=[];
 const planned=new Map(entries.map(entry=>[entry.lid,{...entry}]));
 for(const entry of entries){
  const plan=planned.get(entry.lid);
  if(entry.state==='pending'){if(old(entry)){plan.state='expired';plan.nextAttemptAt=null;plan.claimToken=null;plan.claimAt=null;expired.push(entry.lid);}continue;}
  if(!entry.refs.every(ref=>ref.resolved===true))continue;
  if(entry.state!=='expired'&&old(entry)||entry.state==='expired'&&veryOld(entry)){deleted.push(entry.lid);plan.deleted=true;}
 }
 const finished=entries.map(entry=>planned.get(entry.lid)).filter(entry=>!entry.deleted&&entry.state!=='pending'&&entry.refs.every(ref=>ref.resolved===true));
 if(finished.length>REMOVAL_FINISHED_CAP){
  const excess=finished.sort((a,b)=>Date.parse(a.enqueuedAt)-Date.parse(b.enqueuedAt)||(a.lid<b.lid?-1:1)).slice(0,finished.length-REMOVAL_FINISHED_CAP);
  for(const entry of excess){deleted.push(entry.lid);planned.get(entry.lid).deleted=true;}
 }
 const statements=[],clauses=[],params=[];
 for(const lid of expired){
  const entry=planned.get(lid),before=entries.find(item=>item.lid===lid);
  statements.push([LOOKUP_UPDATE,lookupUpdateParams(entry,before.rev+1,atIso)]);
  clauses.push('EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=? AND rev=?)');params.push(lid,before.rev);
 }
 for(const lid of deleted){
  const before=entries.find(item=>item.lid===lid);
  statements.push(['DELETE FROM personal_removal_lookup WHERE lid=? AND rev=?',[lid,before.rev]]);
  clauses.push('EXISTS (SELECT 1 FROM personal_removal_lookup WHERE lid=? AND rev=?)');params.push(lid,before.rev);
 }
 if(!statements.length)return {expired,deleted};
 if(params.length>90)throw refuse('batch_too_large',String(params.length));
 try{await run(db,[guardStatement(stage,marker,clauses,params),...statements]);}
 catch(error){if(CHECK_FAILED.test(message(error)))throw refuse('write_contention');throw refuse('personal_unavailable','write',error);}
 return {expired,deleted};
}
