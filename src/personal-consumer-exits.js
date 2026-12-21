// AIR-843 (ADR 0246 decisions 6.3 and 14, node I6b) adopted at AIR-915 G5. Consumer-exit seams for the
// consumers that used to pin the legacy ratings generation, reading the NEW authority (`personal_stage` /
// `personal_fact` / `personal_floor`). The Worker bundle now imports this module: handover uses I5b revs
// after Stage C is open, ZIP uses capturePreview/checkPreviewToken after Stage A is open, and the view-index
// token drops the leftover `r` segment after Stage A is open (COUNT+SUM(rev) is still not a token). Live
// writers no longer bump `ratings_domain_authority.generation`; a fact write must not trip the handover fence.
// The consumer inventory lives in scripts/personal-consumer-inventory.mjs (offline data; keeping path
// literals out of src/ keeps the inventory text scans over src/ at full strength).
//
// What lives here, honestly scoped (independent review P1.1-P1.3, G5 adoption):
//  - Handover status and fence: before Stage C is open, `readHandoverStatus` still reads the live proof
//    (Watchlist authority, Ratings authority, the mode/control/run document etags) plus the Stage A marker.
//    After C is open it skips `ratings_document`, pins I5b executor/orchestration/sync_run revs, and asserts
//    ratings `d1`/`open` without the generation. `combinedFenceStatements` matches that evidence. A control
//    write moves a rev (or etag, pre-C) and refuses; a fact write does not.
//  - ZIP preview: `capturePreview` reads the marker and the previewed Films' fact and floor rows in ONE D1 batch
//    and returns those very rows; `previewOutcomes` decides archive observations against the captured rows with
//    the retained comparator, and `checkPreviewToken` re-captures and compares marker triple and a canonical
//    digest. Identity/coverage resolution and the preview's other fences stay the caller's. Every read failure
//    answers typed unavailable, never a throw and never a legacy fallback.
//  - No version-token segment: a COUNT/SUM(rev) aggregate over `personal_fact` is NOT a change token (a merge
//    into an empty survivor moves a fact preserving its rev; a floor-only commit moves no fact rev). After Stage
//    A is open the view-index token omits leftover `r` rather than inventing a sequence.
import {database} from './film-person-authority.js';
import {markerState,STAGE_OPEN_SQL,rowObservation,applyObservation,compareObservations,observe,PersonalFactsError} from './personal-facts.js';

const refuse=(code,detail,cause)=>new PersonalFactsError(code,detail,cause);
const NO_TABLE=/no such table|no such column/i;
const message=error=>String(error?.cause?.message??error?.message??error);
const FILM_ID=/^film:[^\s]{1,190}$/; // the same shape the fact writer accepts
const STAGES=Object.freeze(['A','B','C']);
const KINDS=Object.freeze(['rating','watched']);

// The document keys the live handover proof pins, in the live read order (mode, control, run).
export const HANDOVER_KEYS=Object.freeze(['letterboxd/ratings/executor.json','letterboxd/ratings/orchestration.json','letterboxd/ratings/run.json']);

// The one marker predicate of AIR-836, wrapped as a typed status. Never throws for an absent schema or row.
export async function readStageStatus(env,{stage='A'}={}){
 if(!STAGES.includes(stage))throw refuse('invalid_stage',String(stage));
 const db=database(env);
 if(!db||typeof db.prepare!=='function')return {stage,state:'unavailable',reason:'personal_unavailable',detail:'no_database_binding'};
 let row;
 try{row=await db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage).first();}
 catch(error){
  if(NO_TABLE.test(message(error)))return {stage,state:'unavailable',reason:'stage_not_open',detail:'schema_absent'};
  return {stage,state:'unavailable',reason:'personal_unavailable',detail:'status_read'};
 }
 const marker=markerState(row??null);
 if(!marker.open)return {stage,state:'unavailable',reason:marker.reason,...(marker.detail!==undefined?{detail:marker.detail}:{}),...(marker.generation!==undefined?{generation:marker.generation}:{})};
 return {stage,state:'open',reason:null,generation:marker.generation,flipGeneration:Number(row.flip_generation)};
}

// The full handover status. Before Stage C is open: Watchlist authority, Ratings authority, the three control
// document etags, plus the Stage A marker. After C is open: skip `ratings_document`, pin I5b revs, and treat
// ratings as d1/open without pinning generation. `ok` is the core conjunction over the segments that world uses.
// Any unreadable required segment stays null and `ok` false. `evidence` is the fence input (null unless `ok`).
export async function readHandoverStatus(env){
 const db=database(env);
 let watchlist=null,ratings=null,etags=null,control=null;
 if(db&&typeof db.prepare==='function'){
  try{
   const row=await db.prepare('SELECT mode,writes,generation FROM watchlist_authority WHERE id=1').bind().first();
   if(row&&Number.isInteger(Number(row.generation)))watchlist={mode:row.mode,writes:row.writes,generation:Number(row.generation)};
  }catch{/* an unreadable segment stays null */}
  try{
   const row=await db.prepare('SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1').bind().first();
   if(row&&Number.isInteger(Number(row.generation)))ratings={mode:row.mode,cutover:row.cutover,generation:Number(row.generation)};
  }catch{/* an unreadable segment stays null */}
 }
 const personal=await readStageStatus(env,{stage:'A'});
 const personalC=await readStageStatus(env,{stage:'C'});
 if(personalC.state==='open'){
  if(db&&typeof db.prepare==='function'){
   try{
    const exec=await db.prepare('SELECT rev FROM personal_executor WHERE id=1').bind().first();
    const orch=await db.prepare('SELECT rev FROM personal_orchestration WHERE id=1').bind().first();
    const run=await db.prepare('SELECT run_id AS runId, rev FROM personal_sync_run ORDER BY started_at DESC, run_id DESC LIMIT 1').bind().first();
    control={
     executorRev:exec&&Number.isInteger(Number(exec.rev))?Number(exec.rev):0,
     orchestrationRev:orch&&Number.isInteger(Number(orch.rev))?Number(orch.rev):0,
     runId:typeof run?.runId==='string'?run.runId:'',
     runRev:run&&Number.isInteger(Number(run.rev))?Number(run.rev):0,
    };
   }catch{control=null;}
  }
  const ok=watchlist?.mode==='d1'&&watchlist?.writes==='open'&&ratings?.mode==='d1'&&ratings?.cutover==='open'&&control!==null;
  const evidence=ok?{watchlistGeneration:watchlist.generation,control:{...control}}:null;
  return {watchlist,ratings,keys:[],etags:null,control,personal,personalC,ok,evidence};
 }
 if(db&&typeof db.prepare==='function'){
  try{
   const read=await db.prepare('SELECT key,etag FROM ratings_document WHERE part=0 AND key IN (?,?,?)').bind(...HANDOVER_KEYS).all();
   const byKey=new Map((read.results||[]).map(row=>[row.key,row.etag]));
   etags=HANDOVER_KEYS.map(key=>byKey.get(key)??'');
  }catch{/* an unreadable segment stays null */}
 }
 const ok=watchlist?.mode==='d1'&&watchlist?.writes==='open'&&ratings?.mode==='d1'&&ratings?.cutover==='open'&&etags!==null;
 const evidence=ok?{watchlistGeneration:watchlist.generation,ratingsGeneration:ratings.generation,keys:[...HANDOVER_KEYS],etags}:null;
 return {watchlist,ratings,keys:[...HANDOVER_KEYS],etags,control:null,personal,personalC,ok,evidence};
}

// Before/after equality of two captured evidences, the live proof's `sameFacts` discipline over the fence inputs.
export const sameHandoverEvidence=(a,b)=>!!a&&!!b&&JSON.stringify(a)===JSON.stringify(b);

// The composed combined fence. Pre-C: Watchlist generation pin AND compat Ratings generation pin AND the three
// document etag pins, with the Stage A marker pin composed in when `personalGeneration` is given. After C:
// Watchlist generation, ratings d1/open without generation, and I5b executor/orchestration/current-run revs.
// A fact write does not trip either shape after G5 (no live bump). Null evidence: no proof, no unprotected transition.
export function combinedFenceStatements(evidence,personalGeneration=null){
 if(!evidence||!Number.isInteger(evidence.watchlistGeneration))return null;
 if(personalGeneration!==null&&!Number.isInteger(personalGeneration))return null;
 if(evidence.control){
  const c=evidence.control;
  if(!Number.isInteger(c.executorRev)||!Number.isInteger(c.orchestrationRev)||!Number.isInteger(c.runRev)||typeof c.runId!=='string')return null;
  let expression="(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1"
   +" AND (SELECT COUNT(*) FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open')=1"
   +" AND COALESCE((SELECT rev FROM personal_executor WHERE id=1),0)=?"
   +" AND COALESCE((SELECT rev FROM personal_orchestration WHERE id=1),0)=?"
   +" AND COALESCE((SELECT run_id FROM personal_sync_run ORDER BY started_at DESC, run_id DESC LIMIT 1),'')=?"
   +" AND COALESCE((SELECT rev FROM personal_sync_run ORDER BY started_at DESC, run_id DESC LIMIT 1),0)=?";
  const params=[evidence.watchlistGeneration,c.executorRev,c.orchestrationRev,c.runId,c.runRev];
  if(personalGeneration!==null){expression+=" AND "+STAGE_OPEN_SQL;params.push('A',personalGeneration);}
  return [["INSERT INTO letterboxd_sync_fence (id, ok) SELECT 1, CASE WHEN "+expression+" THEN 1 ELSE 0 END WHERE true ON CONFLICT (id) DO UPDATE SET ok = excluded.ok",params]];
 }
 if(!Number.isInteger(evidence.ratingsGeneration))return null;
 if(!Array.isArray(evidence.keys)||evidence.keys.length!==HANDOVER_KEYS.length||evidence.keys.some((key,index)=>key!==HANDOVER_KEYS[index]))return null;
 if(!Array.isArray(evidence.etags)||evidence.etags.length!==HANDOVER_KEYS.length||evidence.etags.some(etag=>typeof etag!=='string'))return null;
 let expression="(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)=1"
  +" AND (SELECT COUNT(*) FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)=1"
  +evidence.keys.map(()=> " AND COALESCE((SELECT etag FROM ratings_document WHERE key=? AND part=0),'')=?").join('');
 const params=[evidence.watchlistGeneration,evidence.ratingsGeneration,...evidence.keys.flatMap((key,index)=>[key,evidence.etags[index]])];
 if(personalGeneration!==null){expression+=" AND "+STAGE_OPEN_SQL;params.push('A',personalGeneration);}
 return [["INSERT INTO letterboxd_sync_fence (id, ok) SELECT 1, CASE WHEN "+expression+" THEN 1 ELSE 0 END WHERE true ON CONFLICT (id) DO UPDATE SET ok = excluded.ok",params]];
}

const checkFilmIds=filmIds=>{
 if(!Array.isArray(filmIds))throw refuse('invalid_film_id');
 const ids=[...new Set(filmIds)];
 for(const id of ids)if(typeof id!=='string'||!FILM_ID.test(id))throw refuse('invalid_film_id');
 return ids;
};
const CAPTURE_MARKER='SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?';
const CAPTURE_FACTS='SELECT film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev FROM personal_fact WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id,kind';
const CAPTURE_FLOORS='SELECT film_id,kind,value,observed_at,source,source_ref,source_key,observation_id FROM personal_floor WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id,kind';
// Canonical encoding of captured rows: JSON tuples in row order (the ORDER BY is part of the encoding), so null,
// 0 and numeric text can never alias. The digest binds the token to these very rows.
const canonicalRows=capture=>JSON.stringify({
 filmIds:[...(capture.filmIds||[])].sort(),
 facts:(capture.facts||[]).map(row=>[row.film_id,row.kind,row.value,row.observed_at,row.source,row.source_ref,row.source_key,row.ingested_at,row.observation_id,row.effective_on,row.rev]),
 floors:(capture.floors||[]).map(row=>[row.film_id,row.kind,row.value,row.observed_at,row.source,row.source_ref,row.source_key,row.observation_id]),
});
async function digestCapture(capture){
 const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalRows(capture)));
 return [...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}

// One coherent capture of marker + facts + floors in a single D1 batch (never three independent reads, never a
// legacy fallback). Typed unavailable on any failure: schema absent, marker not open at its flip generation, or a
// read error — the preview refuses on each, exactly as it refuses on a broken legacy marker.
export async function capturePreview(env,filmIds){
 const ids=checkFilmIds(filmIds);
 const db=database(env);
 if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')return {state:'unavailable',reason:'personal_unavailable',detail:'no_database_binding'};
 let out;
 try{
  const json=JSON.stringify(ids);
  out=await db.batch([
   db.prepare(CAPTURE_MARKER).bind('A'),
   db.prepare(CAPTURE_FACTS).bind(json),
   db.prepare(CAPTURE_FLOORS).bind(json),
  ]);
 }catch(error){
  if(NO_TABLE.test(message(error)))return {state:'unavailable',reason:'stage_not_open',detail:'schema_absent'};
  return {state:'unavailable',reason:'personal_unavailable',detail:'preview_capture'};
 }
 const marker=markerState(out[0].results?.[0]??null);
 if(!marker.open)return {state:'unavailable',reason:marker.reason,...(marker.detail!==undefined?{detail:marker.detail}:{})};
 const capture={state:'captured',stage:'A',generation:marker.generation,flipGeneration:Number(out[0].results[0].flip_generation),filmIds:ids,facts:out[1].results||[],floors:out[2].results||[]};
 return {...capture,films:ids.length,factRows:capture.facts.length,floorRows:capture.floors.length,digest:await digestCapture(capture)};
}

// The archive observation construction of the live preview, through the retained `observation()` the writer uses:
// an export observation of one fact of one incoming archive item.
export const archivePreviewObservation=({factKey,fact,value,observedAt,sourceRef=null,effectiveOn=null})=>
 observe({factKey,fact,value,observedAt,source:'letterboxd_export',sourceRef,effectiveOn});

// Decide archive observations against CAPTURED rows with the retained comparator — the same record/floor/effective
// construction and outcome vocabulary as the live preview outcomes and the AIR-836 writer decision, over the rows
// this capture returned (never a re-read). Identity resolution stays the caller's: items name the resolved film.id.
export function previewOutcomes(capture,items){
 if(!capture||capture.state!=='captured')throw refuse(capture?.reason||'stage_not_open',capture?.detail);
 if(!Array.isArray(items))throw refuse('invalid_film_id');
 const captured=new Set(capture.filmIds||[]);
 const facts=new Map((capture.facts||[]).map(row=>[row.film_id+'|'+row.kind,row]));
 const floors=new Map((capture.floors||[]).map(row=>[row.film_id+'|'+row.kind,row]));
 return items.map(item=>{
  const {filmId,kind,observation}=item??{};
  if(typeof filmId!=='string'||!FILM_ID.test(filmId))throw refuse('invalid_film_id');
  if(!captured.has(filmId))throw refuse('film_not_captured',filmId);
  if(!KINDS.includes(kind))throw refuse('invalid_kind',String(kind));
  const storedRow=facts.get(filmId+'|'+kind),floorRow=floors.get(filmId+'|'+kind);
  const stored=storedRow?rowObservation(kind,storedRow):null;
  const floor=floorRow?rowObservation(kind,floorRow):null;
  const effective=!stored?floor:!floor?stored:compareObservations(stored,floor)>=0?stored:floor;
  const record={};
  if(stored)record[kind]=stored;
  if(kind==='rating')record.ratingHistory=[];
  const {outcome,tie}=applyObservation(record,kind,observation,{floor});
  return {filmId,kind,outcome,tie:tie===true,current:effective?{value:effective.value,observedAt:effective.observedAt,source:effective.source}:null};
 });
}

// Validate a captured token after the outcomes were computed: re-capture in one batch and compare the marker
// triple and the canonical digest. Typed unavailable (never a throw) when the re-capture cannot prove stability.
export async function checkPreviewToken(env,token){
 if(!token||token.state!=='captured'||!Array.isArray(token.filmIds)||typeof token.digest!=='string'||!Number.isInteger(token.generation)||!Number.isInteger(token.flipGeneration))
  return {status:'unavailable',changed:['personal_preview_token_invalid']};
 const again=await capturePreview(env,token.filmIds);
 if(again.state!=='captured')return {status:'unavailable',changed:[again.reason==='personal_unavailable'?'personal_unavailable':'personal_stage_unavailable']};
 const changed=[];
 if(again.generation!==token.generation||again.flipGeneration!==token.flipGeneration)changed.push('personal_stage_generation');
 if(again.digest!==token.digest)changed.push('personal_facts_revision');
 return {status:changed.length?'drift':'stable',changed};
}

export const PERSONAL_CONSUMER_EXIT_NAMES=Object.freeze(['STAGES','HANDOVER_KEYS','readStageStatus','readHandoverStatus','sameHandoverEvidence','combinedFenceStatements','archivePreviewObservation','capturePreview','previewOutcomes','checkPreviewToken']);
export {STAGES};
