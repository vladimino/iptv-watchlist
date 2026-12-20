// AIR-912 (ADR 0246 G3, Stage C). Offline preparation of the Stage C cutover: a digest-bound delta
// catch-up from a later frozen control plan onto the imported G2 baseline, C-only parity, and one
// atomic marker flip that opens the I5b rows and re-points the reservation predicate together.
// Nothing here runs in the Worker. No production apply, freeze, drain or flip is authorized by this
// module. Stages A and B are pinned and never updated; A may already be open.
//
// Before the flip the legacy control documents stay the only Stage C authority. Catch-up writes only
// while Stage C has no recorded flip (the same guard as the G2 import). The flip records
// flip_generation and bumps the compat generation once, in that same batch, and pins the ratings
// generation it read so a legacy write that landed in the window aborts the flip. After a recorded
// flip the only lawful continuation is roll-forward: catch-up refuses, and a marker that is no
// longer open at its flip generation is not turned back into documents.
import {sectionDigest} from './personal-baseline.js';
import {GUARD_SQL,importSections,planControlBaseline,planControlDelta,verifyPackage} from './personal-control-import.js';

export const SYNTHETIC=Symbol('stage-c-cutover-synthetic');
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const COMPAT="UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?";

export class PersonalControlCutoverError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalControlCutoverError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalControlCutoverError(code,detail);
const same=a=>JSON.stringify(a);
const isNat=v=>typeof v==='number'&&Number.isInteger(v)&&v>=0;

function strictApproved(approved){
 const bad=()=>{throw refuse('approved_pins_malformed');};
 if(!approved||typeof approved!=='object'||!isNat(approved.ratingsGeneration))bad();
 const st=approved.stages;
 if(!st||typeof st!=='object')throw refuse('stage_pins_required');
 for(const key of ['A','B']){
  const r=st[key];
  if(!r||typeof r!=='object'||(r.n!==0&&r.n!==1)||typeof r.state!=='string'||!r.state||!isNat(r.generation)||!('flip' in r)||!(r.flip===null||isNat(r.flip)))bad();
 }
}
function stageOf(row){return row&&row.state?{n:Number(row.n),state:row.state,generation:Number(row.generation),flip:row.flip==null?null:Number(row.flip)}:null;}
function pinsOf(approved){
 if(!approved||typeof approved!=='object'||!isNat(approved.ratingsGeneration))throw refuse('generation_unpinned');
 const st=approved.stages;
 if(!st)throw refuse('stage_pins_required');
 return {ratingsGeneration:Number(approved.ratingsGeneration),stages:{A:stageOf(st.A),B:stageOf(st.B)}};
}

export async function planControlCutover(basePlan,nextPlan,{approved,synthetic,baselinePackage,nextFreeze}={}){
 if(!basePlan?.digest||!nextPlan?.digest)throw refuse('plan_unverified');
 const pins=pinsOf(approved);
 if(synthetic!==undefined&&synthetic!==SYNTHETIC)throw refuse('synthetic_refused');
 if(synthetic!==SYNTHETIC&&!baselinePackage)throw refuse('package_required');
 if(baselinePackage)await verifyPackage(baselinePackage,basePlan);
 if(synthetic!==SYNTHETIC){
  const frozen=Number(nextFreeze?.manifest?.freeze?.authority?.ratings?.generation);
  if(!Number.isInteger(frozen))throw refuse('freeze_required');
  if(frozen!==pins.ratingsGeneration)throw refuse('freeze_generation_mismatch');
  const regenerated=await planControlBaseline(nextFreeze);
  if(regenerated.digest!==nextPlan.digest)throw refuse('plan_not_from_freeze');
  if(!approved.stages?.A||!approved.stages?.B)throw refuse('stage_image_required');
 }
 const delta=await planControlDelta(basePlan,nextPlan);
 if(!delta.safeForCatchUp)throw refuse('delta_blocked',JSON.stringify(delta.blockers.slice(0,8)));
 const plan={
  tool:'personal-control-cutover',version:1,readOnly:true,liveExecution:false,synthetic:synthetic===SYNTHETIC,
  stage:'C',basePlanDigest:basePlan.digest,nextPlanDigest:nextPlan.digest,deltaDigest:delta.digest,
  packageDigest:baselinePackage?.packageDigest??null,manifestDigest:baselinePackage?.manifestDigest??null,
  freezeGeneration:synthetic===SYNTHETIC?null:Number(nextFreeze.manifest.freeze.authority.ratings.generation),
  freezeManifestDigest:synthetic===SYNTHETIC?null:await sectionDigest(nextFreeze.manifest),
  freezeStageC:synthetic===SYNTHETIC?null:nextFreeze.manifest.freeze.authority.stageC??null,
  approved:pins,rows:delta.rows,holdpoints:['scoped_freeze','quiet_generation','l3_flip'],
 };
 plan.digest=await sectionDigest(plan);
 return {plan,delta,basePlan,nextPlan,approved,baselinePackage:baselinePackage??null,nextFreeze:nextFreeze??null};
}

export async function assertBound(cutover){
 const {plan,basePlan,nextPlan}=cutover||{};
 if(!plan?.digest||basePlan?.digest!==plan.basePlanDigest||nextPlan?.digest!==plan.nextPlanDigest)throw refuse('plan_substituted');
 const again=await planControlDelta(basePlan,nextPlan);
 if(again.digest!==plan.deltaDigest)throw refuse('delta_substituted');
 cutover.delta=again;
 const copy={...plan};delete copy.digest;
 if(await sectionDigest(copy)!==plan.digest)throw refuse('cutover_digest_mismatch');
 if(plan.synthetic!==true&&plan.synthetic!==false)throw refuse('synthetic_refused');
 if(plan.synthetic!==true){
  if(!cutover.baselinePackage)throw refuse('package_required');
  await verifyPackage(cutover.baselinePackage,cutover.basePlan);
  if(cutover.baselinePackage.packageDigest!==plan.packageDigest||cutover.baselinePackage.manifestDigest!==plan.manifestDigest)throw refuse('package_substituted');
  if(!cutover.nextFreeze)throw refuse('freeze_required');
  if(await sectionDigest(cutover.nextFreeze.manifest)!==plan.freezeManifestDigest)throw refuse('freeze_substituted');
  const regenerated=await planControlBaseline(cutover.nextFreeze);
  if(regenerated.digest!==nextPlan.digest)throw refuse('plan_not_from_freeze');
  const ratings=cutover.nextFreeze.manifest?.freeze?.authority?.ratings;
  if(!ratings||typeof ratings.mode!=='string'||typeof ratings.cutover!=='string'||!isNat(Number(ratings.generation)))throw refuse('freeze_pins_malformed');
  strictApproved(cutover.approved);
  if(Number(ratings.generation)!==Number(plan.freezeGeneration))throw refuse('freeze_generation_mismatch');
  if(Number(plan.approved.ratingsGeneration)!==Number(plan.freezeGeneration))throw refuse('generation_unpinned');
  if(!cutover.delta?.safeForCatchUp)throw refuse('delta_blocked');
 }
 if(Number(cutover.approved?.ratingsGeneration)!==Number(plan.approved.ratingsGeneration))throw refuse('generation_unpinned');
 if(plan.synthetic!==true&&same(pinsOf(cutover.approved))!==same(plan.approved))throw refuse('approved_image_mismatch');
 return true;
}

async function one(db,sql,params=[]){return (await db.prepare(sql).bind(...params).first())??null;}
async function many(db,sql,params=[]){return (await db.prepare(sql).bind(...params).all()).results||[];}
async function run(db,statements){
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));}
 catch(error){
  const text=String(error?.message||error);
  if(/CHECK constraint failed/i.test(text))throw refuse('guard_failed',text.slice(0,180));
  throw refuse('outcome_unknown',text.slice(0,180));
 }
}
async function stageC(db){return one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='C'");}
async function assertPreFlip(db){
 const row=await stageC(db);
 if(row&&row.flip_generation!=null)throw refuse('catchup_after_flip');
 if(row&&row.state!=='closed')throw refuse('stage_not_closed',String(row.state));
}
async function assertGeneration(db,approved){
 const ratings=await one(db,"SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1");
 if(!ratings||ratings.mode!=='d1'||ratings.cutover!=='open')throw refuse('ratings_authority_not_open');
 if(Number(ratings.generation)!==Number(approved.ratingsGeneration))throw refuse('ratings_generation_moved');
 return ratings;
}

const ATTEMPT_TABLES=new Set(['personal_diary_identity','personal_diary_backlog','personal_rated_archive','personal_rated_candidate','personal_import_intent','personal_import_chunk_item','personal_import_chunk_item_fact','personal_import_receipt','personal_documents_manifest','personal_documents_manifest_key','personal_executor','personal_orchestration','personal_sync_run']);
const ATTEMPT_COLUMNS=new Set(['lid','slug','tmdb','reason','class','attempts','streak','queued_at','next_attempt_at','last_attempt_at','route','requeued_by','requeued_at','requeued_why','check_id','reservation_check_id','reservation_until','rev','archive_sha256','generated_at','revision','checkpoint_cursor','checkpoint_stopped_json','code','state','rating','observed_at','name','year','historical_tmdb','intended_tmdb','film_id','film_path','kind','proof_digest','chunk','registered_at','source_attempts','source_reason','enrichment_json','chunk_no','items_hash','origin_generated_at','origin_generated_source','item_count','opened_at','identity_kind','admit','verdict','planned_json','item_digest','outcome','fact_kind','observation_id','committed_at','conflict_count','manifest_id','schema_version','complete','document_count','inventory_sha256','document_key','id','mode','from_mode','target_mode','epoch','drain','drain_checked_at','changed_at','completed_at','run_key','series','instance_id','phase','run_id','checkpoint_json','budget_consecutive','budget_total','budget_fingerprint','budget_last_failure_at','cooldown_until','quarantine_json','failure_json','last_durable_progress_at','next_wake_at','last_step','done_at','trigger','lease_step','lease_expires_at','publication_mode','diary_pages_read','checkpoint_diary_next_page','checkpoint_diary_mode','cause','interrupted_phase','isolation_json','last_error_at','last_error_phase','last_error_message','started_at','finished_at','closed_at']);
function attemptSelect(item){
 if(!item||!ATTEMPT_TABLES.has(item.table)||!item.key||!item.expect)return null;
 const cols=Object.keys(item.expect),keys=Object.keys(item.key);
 if(!cols.length||cols.some(c=>!ATTEMPT_COLUMNS.has(c))||keys.some(k=>!ATTEMPT_COLUMNS.has(k)))return null;
 return ['SELECT '+cols.join(',')+' FROM '+item.table+' WHERE '+keys.map(k=>k+'=?').join(' AND '),keys.map(k=>item.key[k])];
}
export async function classifyAttempt(db,intent){
 if(!intent||!Array.isArray(intent.items)||!intent.items.length)return 'unknown';
 let applied=0,prior=0;
 for(const item of intent.items){
  const select=attemptSelect(item);
  if(!select)return 'unknown';
  let row;
  try{row=await one(db,select[0],select[1]);}
  catch{return 'unknown';}
  const cols=Object.keys(item.expect);
  const equal=(left,right)=>(left==null?null:left)===(right==null?null:right)||typeof left==='number'&&typeof right==='number'&&left===right;
  if(row&&cols.every(c=>equal(row[c],item.expect[c])))applied++;
  if(item.preimage==null){if(!row)prior++;}
  else if(row&&Object.keys(item.preimage).every(c=>equal(row[c],item.preimage[c])))prior++;
 }
 if(applied===intent.items.length)return 'applied_after_error';
 if(intent.provedNoncommit===true&&prior===intent.items.length)return 'not_applied';
 return 'unknown';
}

function findItem(plan,table,match){
 for(const [,units] of importSections(plan)){
  for(const unit of units){
   const hit=unit.find(it=>it.table===table&&Object.entries(match).every(([k,v])=>it.key[k]===v));
   if(hit)return hit;
  }
 }
 return null;
}
const dropRev=expect=>{const {rev,...rest}=expect||{};return rest;};
const liveExpect=(row,expect)=>{
 if(!row||!expect)return null;
 const out={};
 for(const k of Object.keys(expect))out[k]=row[k]??null;
 return out;
};
function eqContent(left,right){
 const a=dropRev(left),b=dropRev(right);
 return same(a)===same(b);
}

export async function applyCatchUp(db,cutover,{at,onBatch}={}){
 if(typeof at!=='string'||!ISO.test(at))throw refuse('invalid_at');
 await assertBound(cutover);
 const {delta,nextPlan,basePlan,approved}=cutover;
 if(!delta?.safeForCatchUp)throw refuse('delta_blocked');
 await assertPreFlip(db);
 await assertGeneration(db,approved);
 const counts={written:0,replay:0};
 const touch=async(statements,items)=>{
  if(!statements.length)return;
  if(!Array.isArray(items)||items.length!==statements.length)throw refuse('attempt_identity_missing');
  await assertPreFlip(db);
  await assertGeneration(db,approved);
  const effect=["UPDATE personal_guard SET ok=CASE WHEN changes()>=1 THEN ok ELSE 0 END WHERE id=1",[]];
  counts.batches=(counts.batches||0)+1;
  const batch=counts.batches;
  const digest=await sectionDigest({statements,items});
  if(onBatch)await onBatch({batch,phase:'intent',statements:statements.length,digest,items});
  await run(db,[[GUARD_SQL,[]],["UPDATE personal_guard SET ok=0 WHERE id=1 AND NOT EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)",[Number(approved.ratingsGeneration)]],...statements.flatMap(statement=>[statement,effect])]);
  counts.written+=statements.length;
  if(onBatch)await onBatch({batch,phase:'committed',statements:statements.length,written:counts.written});
 };
 const filmIds=new Set();
 const noteFilm=id=>{if(id)filmIds.add(id);};
 const missing=async()=>{
  if(!filmIds.size)return;
  const ids=[...filmIds];
  const rows=await many(db,'SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
  const have=new Set(rows.map(r=>r.id));
  const lost=ids.filter(id=>!have.has(id));
  if(lost.length)throw refuse('film_missing',lost.slice(0,5).join(','));
 };

 const diaryBy=new Map(nextPlan.diaryIdentity.map(r=>[r.lid,r]));
 const diaryBase=new Map(basePlan.diaryIdentity.map(r=>[r.lid,r]));
 const backlogBy=new Map(nextPlan.diaryBacklog.map(r=>[r.lid,r]));
 const backlogBase=new Map(basePlan.diaryBacklog.map(r=>[r.lid,r]));
 const archiveBy=new Map(nextPlan.archives.map(r=>[r.archiveSha256,r]));
 const archiveBase=new Map(basePlan.archives.map(r=>[r.archiveSha256,r]));
 const candBy=new Map(nextPlan.candidates.map(r=>[r.archiveSha256+'|'+r.code,r]));
 const candBase=new Map(basePlan.candidates.map(r=>[r.archiveSha256+'|'+r.code,r]));
 const execNext=nextPlan.executor||null;
 const orchNext=nextPlan.orchestration||null;
 const runBy=new Map(nextPlan.runs.map(r=>[r.runId,r]));
 const manNext=nextPlan.manifest||null,manBase=basePlan.manifest||null;

 const insertUnit=async(unit,label)=>{
  const statements=[],items=[];
  for(const it of unit){
   noteFilm(it.expect.film_id);
   const live=await one(db,'SELECT * FROM '+it.table+' WHERE '+Object.keys(it.key).map(k=>k+'=?').join(' AND '),Object.values(it.key));
   if(live){
    if(!eqContent(liveExpect(live,it.expect),it.expect))throw refuse('catchup_conflict',label);
    counts.replay++;continue;
   }
   statements.push([it.sql,it.params(at)]);
   items.push({table:it.table,key:it.key,expect:dropRev(it.expect),preimage:null});
  }
  await missing();
  await touch(statements,items);
 };

 // Added rows reuse the G2 INSERT units (FK order is the section order).
 const addedOf={
  archives:'archives',candidates:'candidates',intents:'intents',items:'items',receipts:'receipts',
  diary_identity:'diaryIdentity',diary_backlog:'diaryBacklog',documents_manifest:'manifestKeys',
  executor:'executor',orchestration:'orchestration',sync_run:'runs',
 };
 for(const [kind,units] of importSections(nextPlan)){
  const added=new Set(delta.detail[addedOf[kind]]?.added||[]);
  const manifestRow=kind==='documents_manifest'&&delta.detail.manifest?.added?.includes('1');
  for(const unit of units){
   const it=unit[0];
   if(it.table==='personal_documents_manifest'){
    if(manifestRow)await insertUnit(unit,'manifest');
    continue;
   }
   const unitKey=it.table==='personal_diary_identity'||it.table==='personal_diary_backlog'?it.key.lid
    :it.table==='personal_rated_archive'?it.key.archive_sha256
    :it.table==='personal_rated_candidate'?it.key.archive_sha256+'|'+it.key.code
    :it.table==='personal_import_intent'||it.table==='personal_import_receipt'?it.key.archive_sha256+'|'+it.key.chunk_no
    :it.table==='personal_import_chunk_item'?it.key.archive_sha256+'|'+it.key.chunk_no+'|'+it.key.lid
    :it.table==='personal_documents_manifest_key'?it.key.manifest_id+'|'+it.key.document_key
    :it.table==='personal_executor'||it.table==='personal_orchestration'?'1'
    :it.table==='personal_sync_run'?it.key.run_id
    :null;
   if(unitKey!=null&&added.has(unitKey))await insertUnit(unit,kind+' '+unitKey);
  }
 }

 const diaryExpect=r=>findItem(nextPlan,'personal_diary_identity',{lid:r.lid})?.expect||{};
 const backlogExpect=r=>findItem(nextPlan,'personal_diary_backlog',{lid:r.lid})?.expect||{};
 const archiveExpect=r=>findItem(nextPlan,'personal_rated_archive',{archive_sha256:r.archiveSha256})?.expect||{};
 const candExpect=r=>findItem(nextPlan,'personal_rated_candidate',{archive_sha256:r.archiveSha256,code:r.code})?.expect||{};
 const execExpect=()=>findItem(nextPlan,'personal_executor',{id:1})?.expect||null;
 const orchExpect=()=>findItem(nextPlan,'personal_orchestration',{id:1})?.expect||null;
 const runExpect=r=>findItem(nextPlan,'personal_sync_run',{run_id:r.runId})?.expect||{};
 const manExpect=()=>findItem(nextPlan,'personal_documents_manifest',{manifest_id:nextPlan.manifest?.manifestId})?.expect||null;

 for(const lid of delta.detail.diaryIdentity.changed){
  const next=diaryBy.get(lid),base=diaryBase.get(lid);
  const want=diaryExpect(next),prior=findItem(basePlan,'personal_diary_identity',{lid})?.expect;
  const live=await one(db,'SELECT * FROM personal_diary_identity WHERE lid=?',[lid]);
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','diary '+lid);
  await touch([['UPDATE personal_diary_identity SET slug=?,tmdb=?,reason=?,class=?,attempts=?,streak=?,queued_at=?,next_attempt_at=?,last_attempt_at=?,route=?,requeued_by=?,requeued_at=?,requeued_why=?,check_id=?,reservation_check_id=?,reservation_until=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',
   [next.slug,next.tmdb,next.reason,next.class,next.attempts,next.streak,next.queuedAt,next.nextAttemptAt,next.lastAttemptAt,next.route,next.requeuedBy,next.requeuedAt,next.requeuedWhy,next.checkId,next.reservationCheckId,next.reservationUntil,at,lid,Number(live.rev)]]],
   [{table:'personal_diary_identity',key:{lid},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 for(const lid of delta.detail.diaryBacklog.changed){
  const next=backlogBy.get(lid);
  const want=backlogExpect(next),prior=findItem(basePlan,'personal_diary_backlog',{lid})?.expect;
  const live=await one(db,'SELECT * FROM personal_diary_backlog WHERE lid=?',[lid]);
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','backlog '+lid);
  await touch([['UPDATE personal_diary_backlog SET slug=?,queued_at=?,attempts=?,requeued_by=?,requeued_at=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',
   [next.slug,next.queuedAt,next.attempts,next.requeuedBy,next.requeuedAt,at,lid,Number(live.rev)]]],
   [{table:'personal_diary_backlog',key:{lid},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 for(const sha of delta.detail.archives.changed){
  const next=archiveBy.get(sha);
  const want=archiveExpect(next),prior=findItem(basePlan,'personal_rated_archive',{archive_sha256:sha})?.expect;
  const live=await one(db,'SELECT * FROM personal_rated_archive WHERE archive_sha256=?',[sha]);
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','archive '+sha);
  await touch([['UPDATE personal_rated_archive SET generated_at=?,revision=?,checkpoint_cursor=?,checkpoint_stopped_json=?,updated_at=? WHERE archive_sha256=? AND revision=?',
   [next.generatedAt,next.revision,next.checkpointCursor,next.checkpointStoppedJson,at,sha,Number(live.revision)]]],
   [{table:'personal_rated_archive',key:{archive_sha256:sha},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 for(const key of delta.detail.candidates.changed){
  const next=candBy.get(key);
  const want=candExpect(next),prior=findItem(basePlan,'personal_rated_candidate',{archive_sha256:next.archiveSha256,code:next.code})?.expect;
  const live=await one(db,'SELECT * FROM personal_rated_candidate WHERE archive_sha256=? AND code=?',[next.archiveSha256,next.code]);
  noteFilm(next.filmId);
  await missing();
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','candidate '+key);
  await touch([['UPDATE personal_rated_candidate SET state=?,reason=?,rating=?,observed_at=?,name=?,year=?,historical_tmdb=?,tmdb=?,intended_tmdb=?,film_id=?,film_path=?,kind=?,proof_digest=?,chunk=?,registered_at=?,source_attempts=?,source_reason=?,enrichment_json=?,rev=rev+1,updated_at=? WHERE archive_sha256=? AND code=? AND rev=?',
   [next.state,next.reason,next.rating,next.observedAt,next.name,next.year,next.historicalTmdb,next.tmdb,next.intendedTmdb,next.filmId,next.filmPath,next.kind,next.proofDigest,next.chunk,next.registeredAt,next.sourceAttempts,next.sourceReason,next.enrichmentJson,at,next.archiveSha256,next.code,Number(live.rev)]]],
   [{table:'personal_rated_candidate',key:{archive_sha256:next.archiveSha256,code:next.code},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 for(const name of ['intents','items','itemFacts','receipts']){
  for(const key of delta.detail[name].changed){
   throw refuse('catchup_conflict',name+' '+key);
  }
 }
 if(delta.detail.executor.changed.includes('1')&&execNext){
  const want=execExpect(),prior=findItem(basePlan,'personal_executor',{id:1})?.expect;
  const live=await one(db,'SELECT * FROM personal_executor WHERE id=1');
  if(live&&eqContent(liveExpect(live,want),want))counts.replay++;
  else if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','executor');
  else await touch([['UPDATE personal_executor SET mode=?,from_mode=?,target_mode=?,epoch=?,drain=?,drain_checked_at=?,changed_at=?,completed_at=?,rev=rev+1 WHERE id=1 AND rev=?',
   [execNext.mode,execNext.fromMode,execNext.targetMode,execNext.epoch,execNext.drain,execNext.drainCheckedAt,execNext.changedAt,execNext.completedAt,Number(live.rev)]]],
   [{table:'personal_executor',key:{id:1},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 if(delta.detail.orchestration.changed.includes('1')&&orchNext){
  const want=orchExpect(),prior=findItem(basePlan,'personal_orchestration',{id:1})?.expect;
  const live=await one(db,'SELECT * FROM personal_orchestration WHERE id=1');
  if(live&&eqContent(liveExpect(live,want),want))counts.replay++;
  else if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','orchestration');
  else await touch([['UPDATE personal_orchestration SET run_key=?,series=?,instance_id=?,epoch=?,phase=?,run_id=?,checkpoint_json=?,budget_consecutive=?,budget_total=?,budget_fingerprint=?,budget_last_failure_at=?,cooldown_until=?,quarantine_json=?,failure_json=?,last_durable_progress_at=?,next_wake_at=?,last_step=?,done_at=?,rev=rev+1,updated_at=? WHERE id=1 AND rev=?',
   [orchNext.runKey,orchNext.series,orchNext.instanceId,orchNext.epoch,orchNext.phase,orchNext.runId,orchNext.checkpointJson,orchNext.budgetConsecutive,orchNext.budgetTotal,orchNext.budgetFingerprint,orchNext.budgetLastFailureAt,orchNext.cooldownUntil,orchNext.quarantineJson,orchNext.failureJson,orchNext.lastDurableProgressAt,orchNext.nextWakeAt,orchNext.lastStep,orchNext.doneAt,at,Number(live.rev)]]],
   [{table:'personal_orchestration',key:{id:1},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 for(const id of delta.detail.runs.changed){
  const next=runBy.get(id);
  const want=runExpect(next),prior=findItem(basePlan,'personal_sync_run',{run_id:id})?.expect;
  const live=await one(db,'SELECT * FROM personal_sync_run WHERE run_id=?',[id]);
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','run '+id);
  await touch([['UPDATE personal_sync_run SET trigger=?,state=?,phase=?,epoch=?,lease_step=?,lease_expires_at=?,publication_mode=?,diary_pages_read=?,checkpoint_diary_next_page=?,checkpoint_diary_mode=?,outcome=?,cause=?,interrupted_phase=?,isolation_json=?,last_error_at=?,last_error_phase=?,last_error_message=?,started_at=?,updated_at=?,finished_at=?,closed_at=?,rev=rev+1 WHERE run_id=? AND rev=?',
   [next.trigger,next.state,next.phase,next.epoch,next.leaseStep,next.leaseExpiresAt,next.publicationMode,next.diaryPagesRead,next.checkpointDiaryNextPage,next.checkpointDiaryMode,next.outcome,next.cause,next.interruptedPhase,next.isolationJson,next.lastErrorAt,next.lastErrorPhase,next.lastErrorMessage,next.startedAt,at,next.finishedAt,next.closedAt,id,Number(live.rev)]]],
   [{table:'personal_sync_run',key:{run_id:id},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 if(delta.detail.manifest?.changed?.includes('1')&&manNext){
  const want=manExpect(),prior=findItem(basePlan,'personal_documents_manifest',{manifest_id:manBase?.manifestId})?.expect;
  const live=await one(db,'SELECT * FROM personal_documents_manifest WHERE manifest_id=?',[manNext.manifestId]);
  if(live&&eqContent(liveExpect(live,want),want))counts.replay++;
  else if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','manifest');
  else await touch([['UPDATE personal_documents_manifest SET schema_version=?,complete=?,document_count=?,inventory_sha256=?,rev=rev+1 WHERE manifest_id=? AND rev=?',
   [manNext.schemaVersion,manNext.complete,manNext.documentCount,manNext.inventorySha256,manNext.manifestId,Number(live.rev)]]],
   [{table:'personal_documents_manifest',key:{manifest_id:manNext.manifestId},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 return counts;
}

async function page(db,sql,params=[]){
 const out=[];let after='';
 for(;;){
  const rows=await many(db,sql,[...params,after,200]);
  if(rows.some(row=>typeof row.cursor!=='string'||row.cursor<=after))throw refuse('parity_page_malformed');
  out.push(...rows);
  if(rows.length<200)return out;
  const next=rows.at(-1).cursor;
  if(next===after)throw refuse('parity_page_stalled');
  after=next;
 }
}

const cmp=(row,want)=>{
 if(!want)return false;
 const expect=dropRev(want);
 return eqContent(liveExpect(row,expect),expect);
};

export async function proveParity(db,cutover){
 await assertBound(cutover);
 await assertGeneration(db,cutover.approved);
 const {nextPlan}=cutover;
 const mismatches=[];
 const check=(name,live,wantMap)=>{
  if(live.length!==wantMap.size)mismatches.push(name+'_count');
  for(const row of live){
   const want=wantMap.get(row.cursor);
   if(!want||!cmp(row,want))mismatches.push(name+':'+row.cursor);
  }
 };
 const diary=await page(db,'SELECT lid AS cursor, slug, tmdb, reason, class, attempts, streak, queued_at, next_attempt_at, last_attempt_at, route, requeued_by, requeued_at, requeued_why, check_id, reservation_check_id, reservation_until FROM personal_diary_identity WHERE lid > ? ORDER BY 1 LIMIT ?');
 check('diary',diary,new Map(nextPlan.diaryIdentity.map(r=>[r.lid,findItem(nextPlan,'personal_diary_identity',{lid:r.lid})?.expect])));
 const backlog=await page(db,'SELECT lid AS cursor, slug, queued_at, attempts, requeued_by, requeued_at FROM personal_diary_backlog WHERE lid > ? ORDER BY 1 LIMIT ?');
 check('backlog',backlog,new Map(nextPlan.diaryBacklog.map(r=>[r.lid,findItem(nextPlan,'personal_diary_backlog',{lid:r.lid})?.expect])));
 const archives=await page(db,'SELECT archive_sha256 AS cursor, generated_at, revision, checkpoint_cursor, checkpoint_stopped_json FROM personal_rated_archive WHERE archive_sha256 > ? ORDER BY 1 LIMIT ?');
 check('archive',archives,new Map(nextPlan.archives.map(r=>[r.archiveSha256,findItem(nextPlan,'personal_rated_archive',{archive_sha256:r.archiveSha256})?.expect])));
 const cands=await page(db,"SELECT archive_sha256||'|'||code AS cursor, state, reason, rating, observed_at, name, year, historical_tmdb, tmdb, intended_tmdb, film_id, film_path, kind, proof_digest, chunk, registered_at, source_attempts, source_reason, enrichment_json FROM personal_rated_candidate WHERE archive_sha256||'|'||code > ? ORDER BY 1 LIMIT ?");
 check('candidate',cands,new Map(nextPlan.candidates.map(r=>[r.archiveSha256+'|'+r.code,findItem(nextPlan,'personal_rated_candidate',{archive_sha256:r.archiveSha256,code:r.code})?.expect])));
 const intents=await page(db,"SELECT archive_sha256||'|'||chunk_no AS cursor, items_hash, origin_generated_at, origin_generated_source, item_count, opened_at FROM personal_import_intent WHERE archive_sha256||'|'||chunk_no > ? ORDER BY 1 LIMIT ?");
 check('intent',intents,new Map(nextPlan.intents.map(r=>[r.archiveSha256+'|'+r.chunkNo,findItem(nextPlan,'personal_import_intent',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo})?.expect])));
 const items=await page(db,"SELECT archive_sha256||'|'||chunk_no||'|'||lid AS cursor, tmdb, identity_kind, admit, film_id, verdict, planned_json, item_digest, state, outcome FROM personal_import_chunk_item WHERE archive_sha256||'|'||chunk_no||'|'||lid > ? ORDER BY 1 LIMIT ?");
 check('item',items,new Map(nextPlan.items.map(r=>[r.archiveSha256+'|'+r.chunkNo+'|'+r.lid,findItem(nextPlan,'personal_import_chunk_item',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo,lid:r.lid})?.expect])));
 const facts=await page(db,"SELECT archive_sha256||'|'||chunk_no||'|'||lid||'|'||fact_kind AS cursor, observation_id, outcome FROM personal_import_chunk_item_fact WHERE archive_sha256||'|'||chunk_no||'|'||lid||'|'||fact_kind > ? ORDER BY 1 LIMIT ?");
 check('itemFact',facts,new Map(nextPlan.itemFacts.map(r=>[r.archiveSha256+'|'+r.chunkNo+'|'+r.lid+'|'+r.factKind,findItem(nextPlan,'personal_import_chunk_item_fact',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo,lid:r.lid,fact_kind:r.factKind})?.expect])));
 const receipts=await page(db,"SELECT archive_sha256||'|'||chunk_no AS cursor, items_hash, committed_at, item_count, conflict_count FROM personal_import_receipt WHERE archive_sha256||'|'||chunk_no > ? ORDER BY 1 LIMIT ?");
 check('receipt',receipts,new Map(nextPlan.receipts.map(r=>[r.archiveSha256+'|'+r.chunkNo,findItem(nextPlan,'personal_import_receipt',{archive_sha256:r.archiveSha256,chunk_no:r.chunkNo})?.expect])));
 const keys=await page(db,"SELECT manifest_id||'|'||document_key AS cursor FROM personal_documents_manifest_key WHERE manifest_id||'|'||document_key > ? ORDER BY 1 LIMIT ?");
 if(keys.length!==nextPlan.manifestKeys.length)mismatches.push('manifest_key_count');
 const wantKeys=new Set(nextPlan.manifestKeys.map(k=>k.manifestId+'|'+k.documentKey));
 for(const row of keys)if(!wantKeys.has(row.cursor))mismatches.push('manifest_key:'+row.cursor);
 const exec=await one(db,'SELECT * FROM personal_executor WHERE id=1');
 if(!!exec!==!!nextPlan.executor)mismatches.push('executor');
 else if(exec&&!cmp(exec,findItem(nextPlan,'personal_executor',{id:1})?.expect))mismatches.push('executor');
 const orch=await one(db,'SELECT * FROM personal_orchestration WHERE id=1');
 if(!!orch!==!!nextPlan.orchestration)mismatches.push('orchestration');
 else if(orch&&!cmp(orch,findItem(nextPlan,'personal_orchestration',{id:1})?.expect))mismatches.push('orchestration');
 const runs=await page(db,'SELECT run_id AS cursor, trigger, state, phase, epoch, lease_step, lease_expires_at, publication_mode, diary_pages_read, checkpoint_diary_next_page, checkpoint_diary_mode, outcome, cause, interrupted_phase, isolation_json, last_error_at, last_error_phase, last_error_message, started_at, finished_at, closed_at FROM personal_sync_run WHERE run_id > ? ORDER BY 1 LIMIT ?');
 check('run',runs,new Map(nextPlan.runs.map(r=>[r.runId,findItem(nextPlan,'personal_sync_run',{run_id:r.runId})?.expect])));
 return {ok:mismatches.length===0,mismatches:mismatches.slice(0,20)};
}

const otherPin=row=>row?{n:1,state:row.state,generation:Number(row.generation),flip:row.flip_generation==null?-1:Number(row.flip_generation)}:{n:0,state:'closed',generation:0,flip:-1};

export async function flipStageC(db,cutover,{at}={}){
 if(typeof at!=='string'||!ISO.test(at))throw refuse('invalid_at');
 await assertBound(cutover);
 const approved=cutover.approved;
 if(Number(approved?.ratingsGeneration)!==Number(cutover.plan?.approved?.ratingsGeneration))throw refuse('generation_unpinned');
 const beforeC=await stageC(db);
 if(beforeC&&beforeC.flip_generation!=null){
  if(beforeC.state==='open'&&Number(beforeC.generation)===Number(beforeC.flip_generation))return {outcome:'already_open',generation:Number(beforeC.generation)};
  throw refuse('roll_forward_only',String(beforeC.state));
 }
 const liveA=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'"));
 const liveB=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='B'"));
 const pinned=(name,live)=>{
  const want=cutover.plan.approved.stages?.[name];
  if(!want)throw refuse('stage_pins_required',name);
  const flip=want.flip==null?-1:Number(want.flip);
  if(live.state!==want.state||live.generation!==Number(want.generation)||live.flip!==flip||live.n!==Number(want.n))throw refuse('other_stage_moved',name);
  return live;
 };
 const a=pinned('A',liveA);
 const b=pinned('B',liveB);
 const parity=await proveParity(db,cutover);
 if(!parity.ok)throw refuse('parity_failed',parity.mismatches.join(','));
 if(beforeC&&beforeC.state!=='closed')throw refuse('stage_not_closed',String(beforeC.state));
 const ratings=await assertGeneration(db,approved);
 const guard="INSERT INTO personal_guard (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM personal_guard WHERE id=1) AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?) AND (SELECT COUNT(*) FROM personal_stage WHERE stage='A')=? AND (SELECT COUNT(*) FROM personal_stage WHERE stage='B')=? AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND (state<>? OR generation<>? OR IFNULL(flip_generation,-1)<>?)) AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='B' AND (state<>? OR generation<>? OR IFNULL(flip_generation,-1)<>?)) AND "+(beforeC?"EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND state='closed' AND generation=? AND flip_generation IS NULL)":"NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='C')")+" THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok";
 const params=[Number(ratings.generation),a.n,b.n,a.state,a.generation,a.flip,b.state,b.generation,b.flip];
 if(beforeC)params.push(Number(beforeC.generation));
 const flip=beforeC
  ?['UPDATE personal_stage SET state=\'open\', generation=generation+1, flip_generation=generation+1, updated_at=? WHERE stage=\'C\' AND state=\'closed\' AND generation=? AND flip_generation IS NULL',[at,Number(beforeC.generation)]]
  :['INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES (\'C\',\'open\',1,1,?)',[at]];
 try{await run(db,[[guard,params],flip,[COMPAT,[Number(ratings.generation)]]]);}
 catch(error){
  if(error.code!=='guard_failed')throw error;
  const now=await stageC(db);
  if(now&&now.flip_generation!=null)throw refuse('roll_forward_only');
  throw refuse('ratings_generation_moved');
 }
 const after=await stageC(db);
 const a2=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'"));
 const b2=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='B'"));
 if(a2.n!==a.n||a2.state!==a.state||a2.generation!==a.generation||a2.flip!==a.flip)throw refuse('other_stage_moved','A');
 if(b2.n!==b.n||b2.state!==b.state||b2.generation!==b.generation||b2.flip!==b.flip)throw refuse('other_stage_moved','B');
 if(!after||after.state!=='open'||Number(after.generation)!==Number(after.flip_generation))throw refuse('flip_unproven');
 return {outcome:'flipped',generation:Number(after.generation),parity};
}
