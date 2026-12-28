// AIR-848 / ADR 0248 decisions 3 to 5, 9 and 12 (E1b). The ONE binder of a published show row to its canonical `film.id`: it resolves the typed source references of a row through the shared
// Film resolver (`resolveFilmIdentityBatch` with the shared AIR-624 pair veto), keeps the resolver's captured read-set, and builds the SQL that writes the survivor only while that read-set is still
// exactly current. Used by the EPG publish commit, by Discovery's guarded slot insert and replay, and by the Discovery binder. There is no second resolver, no Availability-only veto evaluator and no
// SQL re-implementation of a verdict: a guard is the SQL twin of `identityDigest` (`captureGuardSql` in src/film-aggregate-resolver.js), nothing here evaluates a verdict again.
//
// Every caller first probes for the typed columns of migration 0069 (the E1a predicate) and does nothing without them. It never creates a Film, never calls an external service, never guesses from a title, never writes NULL back over an attached row and never moves a generation (INV-2, INV-3, ADR 0248 decision 5).
//
// What a row attaches to. A row has up to two typed references: `source_lid` (a Letterboxd id) and `source_tmdb` (a TMDB movie id). Each is resolved on its own; BOTH must resolve to the SAME survivor
// (a lid/TMDB disagreement is no attachment), and each reference must be among the survivor's authorized claims of the very result (the same contract E1c validates a stored row with, so a row is never written
// attached and immediately stale). Any other outcome (absent, unverified, conflict, retired, cycle, fan-out, marker not open, budget, an unreadable capture) leaves the row NULL with its references intact.
//
// Identity movement is not an error. The write carries the guard; when identity moved between the read and the write the guard is false, the row is written (or left) with NULL, nothing aborts, and the binder
// attaches it later from a fresh read. A claim that moves A to B between the resolve and the write therefore never records a stale A.
import {readSchemaFact} from './schema-fact.js';
import {resolveFilmIdentityBatch,createStatementBudget,captureGuardPayload,captureGuardSql} from './film-aggregate-resolver.js';
import {database,many,one} from './film-person-authority.js';

// A tuning default, not a product constraint and not a gate: the identity statements ONE attachment pass may spend (a safety ceiling against a runaway pass, not a pace). A pass that exhausts it leaves the
// remaining references NULL (typed `budget_exceeded`); the publish or assignment is never blocked or weakened, and the binder attaches the rest from its next page.
// AIR-1005. It was 150 while a publish needed more: every publish left 40 to 50 % of its tuples to the binder. Measured on the migrated schema with three claims per Film: 290 tuples (575 ids, the volume of
// Dec 2026) take 177 statements, 600 tuples 322, 1 200 tuples 642. 800 is therefore more than four times today's need and still covers four times the volume. What a pass costs D1 is its round trips, not
// this number: the statements of a wave travel together, at most IDENTITY_SNAPSHOT_BATCH (50) per batch, so 290 tuples are 8 D1 queries and a fully spent budget is about 20, against the 1 000 queries one
// Worker invocation may send and next to the work the pass rides on. It runs before the publish commit batch, so it takes nothing from that batch.
export const ATTACH_STATEMENT_BUDGET=800;
// The bytes of one plan: a plan rides in ONE bound value of ONE statement, and D1 limits a statement (src/published-epg.js MAX_STATEMENT_BYTES, 90 000). The SQL text of the plan statements is about
// 9 000 bytes, so a plan stops well short of the limit; a larger set is several statements, never a truncated plan.
export const ATTACH_PLAN_BYTES=60000;

const TMDB_ID=/^[1-9]\d{0,11}$/;
const LID=/^[A-Za-z0-9]+$/;
// The typed resolver inputs of one tuple: a Letterboxd id as it is, a TMDB movie id as `tmdb_<n>`. A reference that is not of its grammar is no reference (the tuple then has nothing to resolve for it).
export function referenceId(kind,value){
 if(value==null)return null;
 const text=String(value);
 if(kind==='lid')return LID.test(text)?text:null;
 return TMDB_ID.test(text)?'tmdb_'+text:null;
}
export const tupleKey=(lid,tmdb)=>JSON.stringify([lid??null,tmdb??null]);

// Resolves the distinct reference tuples [{lid, tmdb}] (each has at least one non-null reference) and decides each. Returns {attached, unattached, statements, budgetExhausted}:
// `attached` is [{lid, tmdb, survivor, captures:[JSON text of the guard payload, one or two], authorizedLids, authorizedTmdb}] — the survivor's exact authorized
// alias sets (after the resolver's per-scheme cap) intersected across the tuple's captures, so a consumer matches rows against the very sets the verdict returned —
// `unattached` is [{lid, tmdb, reason}]. Never throws: an unreadable resolver is every tuple `unavailable`.
export async function resolveAttachments(env,tuples,{budget=createStatementBudget(ATTACH_STATEMENT_BUDGET)}={}){
 const attached=[],unattached=[];
 const wanted=new Map();
 const list=[];
 for(const tuple of Array.isArray(tuples)?tuples:[]){
  const lid=tuple?.lid==null?null:String(tuple.lid),tmdb=tuple?.tmdb==null?null:String(tuple.tmdb);
  const ids={lid:referenceId('lid',lid),tmdb:referenceId('tmdb',tmdb)};
  // A reference that was given and is not of its grammar is no attachment: nothing is guessed from it.
  if((lid!==null&&ids.lid===null)||(tmdb!==null&&ids.tmdb===null)||(lid===null&&tmdb===null)){unattached.push({lid,tmdb,reason:'invalid_reference'});continue;}
  list.push({lid,tmdb,ids});
  for(const id of [ids.lid,ids.tmdb])if(id&&!wanted.has(id))wanted.set(id,null);
 }
 const typed=[...wanted.keys()];
 try{
  // One call for every distinct id: the resolver halves a group that passes its caps and sends the statements of one wave together, so the round trips grow with the depth of the split, not with the number of ids.
  // The other side of sharing them: a failed batch leaves every id it carried `unavailable` (NULL, for the binder), where it used to be the ids of one slice.
  const {results}=await resolveFilmIdentityBatch(env,typed,{budget,pairVeto:true});
  typed.forEach((id,index)=>wanted.set(id,results[index]??null));
 }catch{
  for(const id of typed)if(wanted.get(id)===null)wanted.set(id,{verdict:'unavailable',reason:'canonical_read_unavailable'});
 }
 const payloads=new Map();
 const payloadOf=capture=>{
  if(!payloads.has(capture.snapshot))payloads.set(capture.snapshot,JSON.stringify(captureGuardPayload(capture)));
  return payloads.get(capture.snapshot);
 };
 for(const {lid,tmdb,ids} of list){
  const parts=[['lid',lid,ids.lid,'letterboxd_lid'],['tmdb',tmdb,ids.tmdb,'tmdb_movie']].filter(part=>part[2]);
  let survivor=null,reason=null;
  const captures=[],lidSets=[],tmdbSets=[];
  for(const [,value,id,alias] of parts){
   const result=wanted.get(id);
   if(!result||(result.verdict!=='found'&&result.verdict!=='redirected')){reason=result?.reason||result?.verdict||'unavailable';survivor=null;break;}
   if(!result.capture||!Array.isArray(result.authorized?.[alias])||!result.authorized[alias].includes(value)){reason=!result.capture?'capture_missing':'reference_not_authorized';survivor=null;break;}
   if(survivor!==null&&survivor!==result.filmId){reason='reference_disagreement';survivor=null;break;}
   survivor=result.filmId;
   lidSets.push(new Set((result.authorized.letterboxd_lid||[]).map(String)));
   tmdbSets.push(new Set((result.authorized.tmdb_movie||[]).map(String)));
   try{const payload=payloadOf(result.capture);if(!captures.includes(payload))captures.push(payload);}catch{reason='capture_invalid';survivor=null;break;}
  }
  if(survivor===null)unattached.push({lid,tmdb,reason:reason||'unavailable'});
  else{
   const intersect=sets=>sets.length?[...sets.reduce((all,set)=>new Set([...all].filter(value=>set.has(value))),sets[0])].sort():[];
   attached.push({lid,tmdb,survivor,captures,authorizedLids:intersect(lidSets),authorizedTmdb:intersect(tmdbSets)});
  }
 }
 return {attached,unattached,statements:budget.used,budgetExhausted:budget.available<=0};
}

// A plan is the JSON a statement carries in ONE bind: {"c":[capture payload, ...],"t":[[lid, tmdb, survivor, indexOfFirstCapture, indexOfSecondCapture|null], ...]}. Captures are deduplicated inside a plan.
// The size of a plan is its UTF-8 byte length, counted exactly while it is built (never `.length`, never a size taken before a flush): `buildPlansDetailed` packs the attached tuples into as few plans as fit
// `maxBytes` (a tuple never splits from its captures) and returns the tuples that cannot fit even ALONE in `oversize`; the caller leaves those references unattached (NULL), it never sends them.
const ENCODER=new TextEncoder();
export const utf8Bytes=text=>ENCODER.encode(String(text)).length;
// The actual size of a statement as D1 receives it: its SQL plus every string parameter (numbers and null are a few bytes each).
export const statementBytes=([sql,params])=>utf8Bytes(sql)+(params||[]).reduce((sum,value)=>sum+(typeof value==='string'?utf8Bytes(value):8),0);
// D1 caps one statement at 100 KB; the publisher's own cap (`MAX_STATEMENT_BYTES`) is 90 000. Every attached statement is checked against it before it is submitted.
export const ATTACH_STATEMENT_BYTES=90000;
const planBytes=(captureBytes,captureCount,tupleBytes,tupleCount)=>6+captureBytes+Math.max(0,captureCount-1)+6+2+tupleBytes+Math.max(0,tupleCount-1)+1;
export function buildPlansDetailed(attached,{maxBytes=ATTACH_PLAN_BYTES}={}){
 const plans=[],oversize=[];
 let captures=[],index=new Map(),tuples=[],captureBytes=0,tupleBytes=0;
 const flush=()=>{if(tuples.length)plans.push('{"c":['+captures.join(',')+'],"t":'+JSON.stringify(tuples)+'}');captures=[];index=new Map();tuples=[];captureBytes=0;tupleBytes=0;};
 // The tuple of `item` against the CURRENT index (empty after a flush), its fresh captures and the bytes the plan would have with it.
 const trial=item=>{
  const fresh=[...new Set(item.captures.filter(text=>!index.has(text)))];
  const at=text=>index.has(text)?index.get(text):captures.length+fresh.indexOf(text);
  const tuple=[item.lid??null,item.tmdb??null,item.survivor,at(item.captures[0]),item.captures[1]===undefined?null:at(item.captures[1])];
  const freshBytes=fresh.reduce((sum,text)=>sum+utf8Bytes(text),0),tupleSize=utf8Bytes(JSON.stringify(tuple));
  return {fresh,tuple,freshBytes,tupleSize,total:planBytes(captureBytes+freshBytes,captures.length+fresh.length,tupleBytes+tupleSize,tuples.length+1)};
 };
 for(const item of attached){
  let step=trial(item);
  if(tuples.length&&step.total>maxBytes){flush();step=trial(item);}
  if(step.total>maxBytes){oversize.push(item);continue;}
  for(const text of step.fresh){index.set(text,captures.length);captures.push(text);}
  captureBytes+=step.freshBytes;tupleBytes+=step.tupleSize;tuples.push(step.tuple);
 }
 flush();
 return {plans,oversize};
}
export const buildPlans=(attached,options)=>buildPlansDetailed(attached,options).plans;
// The plan of ONE tuple (Discovery's slot insert, the binder), or null when it cannot fit `maxBytes` alone.
export const singlePlan=(item,options)=>buildPlansDetailed([item],options).plans[0]??null;

// ---- SQL ----
// The validity of a plan that holds ONE tuple (Discovery's slot insert, the binder): every capture of the plan still passes its full read-set guard.
export const singlePlanValiditySql=plan=>'NOT EXISTS (SELECT 1 FROM json_each(json_extract('+plan+",'$.c')) k WHERE NOT "+captureGuardSql('k.value')+')';

// The publish copy of the show rows that have an attachment candidate in this plan, in ONE statement per plan: `INSERT … SELECT` with `canonical_film_id` = the survivor of the row's tuple only while every
// capture of that tuple still passes its guard (the CTE evaluates each capture once; a tuple whose guard is false is not in `plan`, so its rows are not copied here and the remainder statement copies them
// with NULL). Binds: the plan, the target run, the stage run. The stage rows are read by their existing `programme_run_id` index; the plan CTEs are materialized once.
export const PLAN_COPY_SQL='WITH a(j) AS (SELECT ?), cap(i,ok) AS MATERIALIZED (SELECT k.key, CASE WHEN '+captureGuardSql('k.value')+" THEN 1 ELSE 0 END FROM a, json_each(json_extract(a.j,'$.c')) k), "
 +"plan(lid,tmdb,survivor) AS MATERIALIZED (SELECT json_extract(t.value,'$[0]'), json_extract(t.value,'$[1]'), json_extract(t.value,'$[2]') FROM a, json_each(json_extract(a.j,'$.t')) t "
 +"WHERE (json_extract(t.value,'$[3]') IS NULL OR (SELECT ok FROM cap WHERE i=json_extract(t.value,'$[3]'))=1) AND (json_extract(t.value,'$[4]') IS NULL OR (SELECT ok FROM cap WHERE i=json_extract(t.value,'$[4]'))=1)) "
 +"INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) "
 +"SELECT ?,s.film_id,s.channel_id,s.start_ms,s.end_ms,s.channel,s.epg_title,s.basis,s.match_reason,s.source_lid,s.source_tmdb,p.survivor FROM published_epg_stage_row s INNER JOIN plan p ON p.lid IS s.source_lid AND p.tmdb IS s.source_tmdb "
 +"WHERE s.programme_run_id=? AND s.kind='show'";
// The remainder: every stage show row no plan statement copied, with canonical_film_id NULL (the E1a copy plus an anti-join on the show primary key (programme_run_id, film_id, channel_id, start_ms)).
// Binds: the target run, the stage run, the target run.
export const REMAINDER_COPY_SQL="INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb) SELECT ?,s.film_id,s.channel_id,s.start_ms,s.end_ms,s.channel,s.epg_title,s.basis,s.match_reason,s.source_lid,s.source_tmdb FROM published_epg_stage_row s WHERE s.programme_run_id=? AND s.kind='show' "
 +"AND NOT EXISTS (SELECT 1 FROM published_epg_show t WHERE t.programme_run_id=? AND t.film_id=s.film_id AND t.channel_id=s.channel_id AND t.start_ms=s.start_ms)";
// The statements of the show copy of one publish: one per plan, then the remainder. `plans` empty is the caller's cue to use the E1a copy unchanged.
export function attachedCopyStatements(target,stageId,plans){
 return [...plans.map(plan=>[PLAN_COPY_SQL,[plan,target,stageId]]),[REMAINDER_COPY_SQL,[target,stageId,target]]];
}

// The binder's statement for ONE tuple of ONE page: `SET canonical_film_id = survivor WHERE canonical_film_id IS NULL` on the pinned run, only for rows that carry exactly this reference tuple (a partial unbound
// index seeks it, proved by tests/availability-binding.mjs), only while the published authority is still `d1`/`open` on that run, and only while every capture of the plan passes its guard. It never writes a coordinate, a decision or a title, never
// reassigns an attached row (the `IS NULL` is the compare-and-set) and never writes NULL (ADR 0248 decision 5). Binds: survivor, run, tmdb, lid, run (the authority), plan.
export function binderSql(tuple){
 const seek=tuple.tmdb!==null?'source_tmdb=? AND source_tmdb IS NOT NULL AND source_lid IS ?':'source_lid=? AND source_lid IS NOT NULL AND source_tmdb IS NULL';
 return 'UPDATE published_epg_show SET canonical_film_id=? WHERE programme_run_id=? AND canonical_film_id IS NULL AND '+seek
  +" AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id=?) AND "+singlePlanValiditySql('?');
}
export function binderStatement(run,item,options){
 const plan=singlePlan(item,options);
 if(plan===null)return null;
 const params=item.tmdb!==null?[item.survivor,run,item.tmdb,item.lid,run,plan]:[item.survivor,run,item.lid,run,plan];
 const statement=[binderSql({lid:item.lid,tmdb:item.tmdb}),params];
 return statementBytes(statement)<=ATTACH_STATEMENT_BYTES?statement:null;
}

// ---- AIR-849 / ADR 0248 decision 6 (E1c, review P1.4): the named correction statement ----
// The ONE statement that moves an already-attached row from its old Film to the corrected survivor, called by the owner-gated identity correction route after its own
// fenced batch (never a scanner): `SET canonical_film_id = <corrected> WHERE canonical_film_id = <old> AND programme_run_id = <pinned run> AND <captured-read-set guard>`.
// The run AND generation are pinned by the caller from the evidence its fenced decision was addressed to (read before that batch) and re-required at commit inside
// the statement: a generation that moved since the decision leaves every row untouched, and a newer run is never corrected under an older decision's authority.
// A row moves only while EVERY typed reference it carries is in the survivor's exact authorized sets from the SAME capture
// (`authorizedLids`/`authorizedTmdb` of the resolved attachment, after the resolver's per-scheme alias cap — so a ninth LID alias or a retired movie alias the
// resolver removes from `authorized.tmdb_movie` never transfers, whatever its stored claim row says; there is no second authorization predicate here), and only
// while the caller's already-held Discovery lease still stands at commit (lease id + expiry re-required inside the statement, so a slow invocation that lost
// its lease after its fenced batch moves nothing). Slot coordinates are not in the SET list and are preserved; earlier generations are
// not rewritten (the run pin); a repeated call matches no row (canonical_film_id is no longer the old Film), so it is idempotent.
// Binds: corrected, pinnedRun, pinnedRun, pinnedGeneration, old, authorizedLidsJson, authorizedTmdbJson, leaseId, nowMs, plan.
export const AVAILABILITY_CORRECTION_SQL='UPDATE published_epg_show SET canonical_film_id=? '
 +'WHERE programme_run_id=? AND EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode=\'d1\' AND cutover=\'open\' AND programme_run_id=? AND generation=?) AND canonical_film_id=? '
 +'AND (source_lid IS NOT NULL OR source_tmdb IS NOT NULL) '
 +'AND (source_lid IS NULL OR source_lid IN (SELECT value FROM json_each(?))) '
 +'AND (source_tmdb IS NULL OR source_tmdb IN (SELECT value FROM json_each(?))) '
 +'AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?) '
 +'AND '+singlePlanValiditySql('?')+' RETURNING canonical_film_id';
const CORRECTION_GENERATION_SQL="UPDATE discovery_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open' AND EXISTS (SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=? AND expires_at>?) RETURNING generation";
const validPin=pin=>pin&&typeof pin.programmeRunId==='string'&&pin.programmeRunId.length>0&&Number.isSafeInteger(pin.generation);
const validLease=lease=>lease&&typeof lease.id==='string'&&lease.id.length>0;
export function correctionStatement(oldFilmId,item,{pin,lease,nowMs=Date.now()}={}){
 if(!validPin(pin)||!validLease(lease)||!Number.isSafeInteger(nowMs))return null;
 const plan=singlePlan(item);
 if(plan===null)return null;
 const statement=[AVAILABILITY_CORRECTION_SQL,[item.survivor,pin.programmeRunId,pin.programmeRunId,pin.generation,oldFilmId,JSON.stringify(item.authorizedLids||[]),JSON.stringify(item.authorizedTmdb||[]),lease.id,nowMs,plan]];
 return statementBytes(statement)<=ATTACH_STATEMENT_BYTES?statement:null;
}
// The inert-schema probe (same text as the E1a predicate in published-epg.js / discovery-authority.js).
export const AVAILABILITY_COLUMNS_PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
// Corrects the rows attached to `oldFilmId` whose typed references all resolve to one corrected survivor, pinned to the caller's `{programmeRunId, generation}`
// from its fenced decision and to the caller's already-held Discovery `lease` ({id}), re-required at commit. `tuples` are the corrected Film's typed references
// ([{lid, tmdb}]); they are resolved through the shared resolver with the same contract as attachment.
// Returns {moved, survivor, reason?, skipped} and never throws: inert (columns absent), an invalid pin or lease and every refusal
// are typed outcomes with moved=0, so a caller that already applied its own batch keeps its receipt.
export async function correctAvailabilityBinding(env,{oldFilmId,tuples,pin,lease,nowMs,budget}={}){
 if(typeof oldFilmId!=='string'||!/^film:[\x21-\x7e]{1,200}$/.test(oldFilmId))return {moved:0,survivor:null,reason:'invalid_old_film'};
 if(!validPin(pin))return {moved:0,survivor:null,reason:'invalid_pin'};
 if(!validLease(lease))return {moved:0,survivor:null,reason:'invalid_lease'};
 const db=database(env);
 if(!db)return {moved:0,survivor:null,reason:'canonical_read_unavailable'};
 let probe;
 try{probe=await readSchemaFact(db,'published_epg.source_refs',async()=>Number((await one(db,AVAILABILITY_COLUMNS_PROBE_SQL))?.n),n=>n===2);}
 catch{return {moved:0,survivor:null,reason:'canonical_read_unavailable'};}
 if(probe!==2)return {moved:0,survivor:null,reason:'inert_schema_absent'};
 const {attached,unattached}=await resolveAttachments(env,tuples,budget?{budget}: {});
 if(!attached.length)return {moved:0,survivor:null,reason:unattached[0]?.reason||'unattached'};
 const survivors=new Set(attached.map(item=>item.survivor));
 if(survivors.size>1)return {moved:0,survivor:null,reason:'reference_disagreement'};
 const survivor=attached[0].survivor;
 if(survivor===oldFilmId)return {moved:0,survivor,reason:'already_current'};
 let moved=0,skipped=0,failure=null;
 for(const item of attached){
  const statement=correctionStatement(oldFilmId,item,{pin,lease,nowMs});
  if(statement===null){skipped++;continue;}
  try{moved+=(await many(db,statement[0],statement[1])).length;}
  catch{failure='correction_failed';break;}
 }
 // A moved row moves the Discovery generation too, after the rows, so a reader that keeps rows by it (the programme's Discovery rows) reads again. A failure here leaves the correction applied.
 if(moved){try{await many(db,CORRECTION_GENERATION_SQL,[lease.id,nowMs??Date.now()]);}catch{console.log(JSON.stringify({event:'availability_correction_generation_failed'}));}}
 return failure?{moved,survivor,reason:failure,skipped}:{moved,survivor,skipped};
}
