// AIR-843 (ADR 0246 decisions 6.3 and 14, node I6b) adopted at AIR-915 G5. Consumer-exit seams for the
// consumers that used to pin the legacy ratings generation, reading the NEW authority (`personal_stage` /
// `personal_fact` / `personal_floor`). The Worker bundle now imports this module: handover uses I5b revs
// after Stage C is open, and the view-index
// token drops the leftover `r` segment after Stage A is open (COUNT+SUM(rev) is still not a token). Live
// writers no longer bump `ratings_domain_authority.generation`; a fact write must not trip the handover fence.
// The consumer inventory lives in scripts/personal-consumer-inventory.mjs (offline data; keeping path
// literals out of src/ keeps the inventory text scans over src/ at full strength).
//
// What lives here, honestly scoped (independent review P1.1-P1.3, G5 adoption):
//  - Handover status and fence: only an open Stage C has a proof. `readHandoverStatus` reads the Watchlist and Ratings
//    authorities, the Stage A marker and the I5b executor/orchestration/sync_run revs; `combinedFenceStatements`
//    asserts the same evidence (ratings `d1`/`open` without the generation). A control write moves a rev and refuses;
//    a fact write does not. Before an open Stage C the status is `ok:false` with no evidence (AIR-1039).
//  - No version-token segment: a COUNT/SUM(rev) aggregate over `personal_fact` is NOT a change token (a merge
//    into an empty survivor moves a fact preserving its rev; a floor-only commit moves no fact rev). After Stage
//    A is open the view-index token omits leftover `r` rather than inventing a sequence.
import {database} from './film-person-authority.js';
import {markerState,STAGE_OPEN_SQL,PersonalFactsError} from './personal-facts.js';

const refuse=(code,detail,cause)=>new PersonalFactsError(code,detail,cause);
const NO_TABLE=/no such table|no such column/i;
const message=error=>String(error?.cause?.message??error?.message??error);
const STAGES=Object.freeze(['A','B','C']);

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

// The full handover status: Watchlist authority, Ratings authority (d1/open, generation not pinned), the Stage A marker and
// the I5b revs of an open Stage C. `evidence` is the fence input (null unless `ok`). Any unreadable segment, or a Stage C that
// is not open, leaves `ok` false.
export async function readHandoverStatus(env){
 const db=database(env);
 let watchlist=null,ratings=null,control=null;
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
  return {watchlist,ratings,control,personal,personalC,ok,evidence};
 }
 // AIR-1039: without an open Stage C there is no proof, never a fence over an absent control document.
 return {watchlist,ratings,control:null,personal,personalC,ok:false,evidence:null};
}

// Before/after equality of two captured evidences, the live proof's `sameFacts` discipline over the fence inputs.
export const sameHandoverEvidence=(a,b)=>!!a&&!!b&&JSON.stringify(a)===JSON.stringify(b);

// The composed combined fence: Watchlist generation, ratings d1/open without generation, and the I5b
// executor/orchestration/current-run revs, with the Stage A marker pin composed in when `personalGeneration` is given.
// A fact write does not trip it (no live bump). Null or malformed evidence: no proof, no unprotected transition.
export function combinedFenceStatements(evidence,personalGeneration=null){
 if(!evidence||!Number.isInteger(evidence.watchlistGeneration))return null;
 if(personalGeneration!==null&&!Number.isInteger(personalGeneration))return null;
 const c=evidence.control;
 if(!c)return null;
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

export const PERSONAL_CONSUMER_EXIT_NAMES=Object.freeze(['STAGES','readStageStatus','readHandoverStatus','sameHandoverEvidence','combinedFenceStatements']);
export {STAGES};
