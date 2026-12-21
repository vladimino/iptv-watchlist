// AIR-907 (ADR 0246 G3, Stage B). Offline preparation of the Stage B cutover: a digest-bound delta
// catch-up from a later frozen Diary plan onto the imported G2 baseline, B-only parity, drain by the
// pinned ratings generation, and one atomic marker flip that opens the I4 rows. Nothing here runs in
// the Worker. No production apply, freeze, drain or flip is authorized by this module. Stages A and C
// are pinned and never updated; A must already be open. Stage C reservation documents stay under
// their previous authority.
//
// Before the flip the legacy Diary documents stay the only Stage B authority. Catch-up writes only
// while Stage B has no recorded flip (the same guard as the G2 import). Facts stay Stage A: this
// module writes no `personal_fact` row. Catch-up order is viewings, then the removal queue, then
// the cursor LAST. Vanished imported lookups and refs are fenced DELETEs (refs before lookups);
// added rows INSERT; overlapping mutable rows CAS. Vanished imported viewings still block.
// The flip records flip_generation and bumps the compat generation once, in that
// same batch, and pins the ratings generation it read so a legacy write that landed in the window
// aborts the flip. After a recorded flip the only lawful continuation is roll-forward: catch-up
// refuses, and a marker that is no longer open at its flip generation is not turned back into
// documents. The live Worker I4 route is not this delivery: after a flip the existing B slice fence
// refuses document writers, and a live flip remains held until that Worker route exists.
import {sectionDigest} from './personal-baseline.js';
import {CONTROL_SEED,GUARD_SQL,controlItem,cursorItem,lookupItem,planDiaryBaseline,planDiaryDelta,refItem,verifyPackage,viewingItem} from './personal-diary-import.js';
import {deltaFromVerifiedEvidence,loadRetainedCapture} from './personal-diary-recovery-delta.js';
import {ACCEPTED_AIR_906} from './personal-diary-recovery-capture.js';

export const SYNTHETIC=Symbol('stage-b-cutover-synthetic');
export const RECOVERED_TEST=Symbol('stage-b-cutover-recovered-test-envelope');
const acceptedFor=recovered=>{
 const accepted=recovered?.accepted;
 if(accepted===undefined)return ACCEPTED_AIR_906;
 if(accepted?.[RECOVERED_TEST]!==true)throw refuse('recovered_envelope_refused');
 return accepted;
};
const acceptedDigestOf=accepted=>sectionDigest({pins:accepted.pins,counts:accepted.counts});
async function verifiedRecovered(recovered,captureSha256,{refOrder}={}){
 if(!recovered||!(recovered.bytes instanceof Uint8Array))throw refuse('recovered_input_required');
 const accepted=acceptedFor(recovered);
 const loaded=await loadRetainedCapture(recovered.bytes,captureSha256,accepted,{refOrder});
 return {accepted,loaded};
}
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const COMPAT="UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?";
const GEN_PIN=["UPDATE personal_guard SET ok=0 WHERE id=1 AND NOT EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)"];

export class PersonalDiaryCutoverError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalDiaryCutoverError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalDiaryCutoverError(code,detail);
const same=a=>JSON.stringify(a);
const isNat=v=>typeof v==='number'&&Number.isInteger(v)&&v>=0;

function strictApproved(approved){
 const bad=()=>{throw refuse('approved_pins_malformed');};
 if(!approved||typeof approved!=='object'||!isNat(approved.ratingsGeneration))bad();
 const st=approved.stages;
 if(!st||typeof st!=='object')throw refuse('stage_pins_required');
 for(const key of ['A','C']){
  const r=st[key];
  if(!r||typeof r!=='object'||(r.n!==0&&r.n!==1)||typeof r.state!=='string'||!r.state||!isNat(r.generation)||!('flip' in r)||!(r.flip===null||isNat(r.flip)))bad();
 }
}
function stageOf(row){return row&&row.state?{n:Number(row.n),state:row.state,generation:Number(row.generation),flip:row.flip==null?null:Number(row.flip)}:null;}
function pinsOf(approved){
 if(!approved||typeof approved!=='object'||!isNat(approved.ratingsGeneration))throw refuse('generation_unpinned');
 const st=approved.stages;
 if(!st)throw refuse('stage_pins_required');
 return {ratingsGeneration:Number(approved.ratingsGeneration),stages:{A:stageOf(st.A),C:stageOf(st.C)}};
}

export async function planDiaryCutover(basePlan,nextPlan,{approved,synthetic,baselinePackage,nextFreeze,recovered}={}){
 const isRecovered=recovered!==undefined&&recovered!==null;
 if(isRecovered){
  if(basePlan||baselinePackage)throw refuse('base_variant_mixed');
  if(synthetic!==undefined)throw refuse('recovered_synthetic_refused');
  if(!nextPlan?.digest)throw refuse('plan_unverified');
 }else if(!basePlan?.digest||!nextPlan?.digest)throw refuse('plan_unverified');
 const pins=pinsOf(approved);
 if(synthetic!==undefined&&synthetic!==SYNTHETIC)throw refuse('synthetic_refused');
 if(!isRecovered&&synthetic!==SYNTHETIC&&!baselinePackage)throw refuse('package_required');
 if(baselinePackage)await verifyPackage(baselinePackage,basePlan);
 if(synthetic!==SYNTHETIC){
  const frozen=Number(nextFreeze?.manifest?.freeze?.authority?.ratings?.generation);
  if(!Number.isInteger(frozen))throw refuse('freeze_required');
  if(frozen!==pins.ratingsGeneration)throw refuse('freeze_generation_mismatch');
  const regenerated=await planDiaryBaseline(nextFreeze);
  if(regenerated.digest!==nextPlan.digest)throw refuse('plan_not_from_freeze');
  if(!approved.stages?.A||!approved.stages?.C)throw refuse('stage_image_required');
 }
 let recoveredBase=null,delta;
 if(isRecovered){
  const captureSha256=recovered.captureSha256;
  const {accepted,loaded}=await verifiedRecovered(recovered,captureSha256,{refOrder:nextPlan.refs});
  delta=await deltaFromVerifiedEvidence(loaded.evidence,nextPlan,accepted);
  const p=accepted.pins;
  recoveredBase={kind:'recovered',captureSha256,acceptedDigest:await acceptedDigestOf(accepted),packageDigest:loaded.evidence.packageDigest,planDigest:p.planDigest,manifestId:p.manifestId,manifestDigest:p.manifestDigest,at:p.at,chunks:loaded.evidence.chunks,rows:loaded.evidence.rows,pendingRecovered:false,excludedRecovered:false};
 }else delta=await planDiaryDelta(basePlan,nextPlan);
 if(!delta.safeForCatchUp)throw refuse('delta_blocked',JSON.stringify(delta.blockers.slice(0,8)));
 const plan={
  tool:'personal-diary-cutover',version:isRecovered?2:1,readOnly:true,liveExecution:false,synthetic:synthetic===SYNTHETIC,
  stage:'B',basePlanDigest:isRecovered?null:basePlan.digest,nextPlanDigest:nextPlan.digest,deltaDigest:delta.digest,
  packageDigest:isRecovered?recoveredBase.packageDigest:(baselinePackage?.packageDigest??null),manifestDigest:isRecovered?recoveredBase.manifestDigest:(baselinePackage?.manifestDigest??null),
  ...(isRecovered?{base:recoveredBase}:{}),
  freezeGeneration:synthetic===SYNTHETIC?null:Number(nextFreeze.manifest.freeze.authority.ratings.generation),
  freezeManifestDigest:synthetic===SYNTHETIC?null:await sectionDigest(nextFreeze.manifest),
  freezeStageB:synthetic===SYNTHETIC?null:nextFreeze.manifest.freeze.authority.stageB??null,
  approved:pins,rows:delta.rows,holdpoints:['scoped_freeze','quiet_generation','worker_i4_route','l3_flip'],
 };
 plan.digest=await sectionDigest(plan);
 return {plan,delta,basePlan:basePlan??null,nextPlan,approved,baselinePackage:baselinePackage??null,nextFreeze:nextFreeze??null,...(isRecovered?{recovered:{bytes:recovered.bytes,captureSha256:recovered.captureSha256,...(recovered.accepted!==undefined?{accepted:recovered.accepted}:{})}}: {})};
}

const originalView=basePlan=>({kind:'original',viewings:basePlan.viewings,lookups:basePlan.lookups,refs:basePlan.refs,control:basePlan.control,cursor:basePlan.cursor});

export async function assertBound(cutover){
 const {plan,nextPlan}=cutover||{};
 if(!plan?.digest)throw refuse('plan_substituted');
 const recoveredPlan=plan.base!==undefined;
 let view;
 if(recoveredPlan){
  if(plan.base?.kind!=='recovered'||plan.version!==2||cutover.basePlan||cutover.baselinePackage||plan.basePlanDigest!==null)throw refuse('base_variant_mixed');
  if(plan.synthetic!==false)throw refuse('recovered_synthetic_refused');
  const copy={...plan};delete copy.digest;
  if(await sectionDigest(copy)!==plan.digest)throw refuse('cutover_digest_mismatch');
  if(!nextPlan?.digest||nextPlan.digest!==plan.nextPlanDigest)throw refuse('plan_substituted');
  const {accepted,loaded}=await verifiedRecovered(cutover.recovered,plan.base.captureSha256,{refOrder:nextPlan.refs});
  const ev=loaded.evidence,p=accepted.pins;
  if(await acceptedDigestOf(accepted)!==plan.base.acceptedDigest)throw refuse('envelope_substituted');
  if(ev.packageDigest!==plan.base.packageDigest||ev.packageDigest!==plan.packageDigest||p.manifestDigest!==plan.base.manifestDigest||p.manifestDigest!==plan.manifestDigest||p.planDigest!==plan.base.planDigest||p.manifestId!==plan.base.manifestId||p.at!==plan.base.at||ev.chunks!==plan.base.chunks||ev.rows!==plan.base.rows)throw refuse('base_substituted');
  if(plan.base.pendingRecovered!==false||plan.base.excludedRecovered!==false)throw refuse('base_substituted');
  const again=await deltaFromVerifiedEvidence(ev,nextPlan,accepted);
  if(again.digest!==plan.deltaDigest)throw refuse('delta_substituted');
  cutover.delta=again;
  const rows=ev.baselineRows;
  view={kind:'recovered',viewings:rows.viewings,lookups:rows.lookups,refs:rows.refs,control:rows.control,cursor:rows.cursor};
 }else{
  if(cutover.recovered)throw refuse('base_variant_mixed');
  const {basePlan}=cutover;
  if(basePlan?.digest!==plan.basePlanDigest||nextPlan?.digest!==plan.nextPlanDigest)throw refuse('plan_substituted');
  const again=await planDiaryDelta(basePlan,nextPlan);
  if(again.digest!==plan.deltaDigest)throw refuse('delta_substituted');
  cutover.delta=again;
  const copy={...plan};delete copy.digest;
  if(await sectionDigest(copy)!==plan.digest)throw refuse('cutover_digest_mismatch');
  view=originalView(basePlan);
 }
 if(plan.synthetic!==true&&plan.synthetic!==false)throw refuse('synthetic_refused');
 if(plan.synthetic!==true){
  if(!recoveredPlan){
   if(!cutover.baselinePackage)throw refuse('package_required');
   await verifyPackage(cutover.baselinePackage,cutover.basePlan);
   if(cutover.baselinePackage.packageDigest!==plan.packageDigest||cutover.baselinePackage.manifestDigest!==plan.manifestDigest)throw refuse('package_substituted');
  }
  if(!cutover.nextFreeze)throw refuse('freeze_required');
  if(await sectionDigest(cutover.nextFreeze.manifest)!==plan.freezeManifestDigest)throw refuse('freeze_substituted');
  const regenerated=await planDiaryBaseline(cutover.nextFreeze);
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
 return view;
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
async function stageB(db){return one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='B'");}
async function assertPreFlip(db){
 const row=await stageB(db);
 if(row&&row.flip_generation!=null)throw refuse('catchup_after_flip');
 if(row&&row.state!=='closed')throw refuse('stage_not_closed',String(row.state));
}
async function assertGeneration(db,approved){
 const ratings=await one(db,"SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1");
 if(!ratings||ratings.mode!=='d1'||ratings.cutover!=='open')throw refuse('ratings_authority_not_open');
 if(Number(ratings.generation)!==Number(approved.ratingsGeneration))throw refuse('ratings_generation_moved');
 return ratings;
}

const ATTEMPT_TABLES=new Set(['personal_viewing','personal_removal_lookup','personal_removal_ref','personal_removal_control','personal_diary_cursor']);
const ATTEMPT_COLUMNS=new Set(['film_id','viewing_key','key_basis','viewing_id','watched_date','viewings','viewings_certain','rating_at_entry','ratings_at_entry_json','rewatch','rewatch_rows','rewatch_unknown_rows','identity_lid','aliases_json','changes_json','first_observed_at','observed_at','page','rev','lid','url','state','attempts','enqueued_at','next_attempt_at','last_attempt_at','last_result','last_error','rating','checked_at','claim_token','claim_at','legacy','legacy_link_json','event_key','source_run_id','at','resolved','issue','id','dropped_refs','paused_until','paused_by','newest_watched_date','oldest_watched_date','reached_end','resume_page','window_recent','last_success_at','last_failure_at','last_outcome','stop_reason','counts_json','writer_run_id','writer_step']);
function attemptSelect(item){
 if(!item||!ATTEMPT_TABLES.has(item.table)||!item.key)return null;
 const keys=Object.keys(item.key);
 if(!keys.length||keys.some(k=>!ATTEMPT_COLUMNS.has(k)))return null;
 if(item.expect===null)return ['SELECT '+keys.join(',')+' FROM '+item.table+' WHERE '+keys.map(k=>k+'=?').join(' AND '),keys.map(k=>item.key[k])];
 if(!item.expect)return null;
 const cols=Object.keys(item.expect);
 if(!cols.length||cols.some(c=>!ATTEMPT_COLUMNS.has(c)))return null;
 return ['SELECT '+cols.join(',')+' FROM '+item.table+' WHERE '+keys.map(k=>k+'=?').join(' AND '),keys.map(k=>item.key[k])];
}
export async function classifyAttempt(db,intent){
 if(!intent||!Array.isArray(intent.items)||!intent.items.length)return 'unknown';
 let applied=0,prior=0;
 const equal=(left,right)=>(left==null?null:left)===(right==null?null:right)||typeof left==='number'&&typeof right==='number'&&left===right;
 for(const item of intent.items){
  const select=attemptSelect(item);
  if(!select)return 'unknown';
  let row;
  try{row=await one(db,select[0],select[1]);}
  catch{return 'unknown';}
  if(item.expect===null){if(!row)applied++;}
  else{
   const cols=Object.keys(item.expect);
   if(row&&cols.every(c=>equal(row[c],item.expect[c])))applied++;
  }
  if(item.preimage==null){if(!row)prior++;}
  else if(row&&Object.keys(item.preimage).every(c=>equal(row[c],item.preimage[c])))prior++;
 }
 if(applied===intent.items.length)return 'applied_after_error';
 if(intent.provedNoncommit===true&&prior===intent.items.length)return 'not_applied';
 return 'unknown';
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
const viewingKey=r=>r.filmId+'|'+r.viewingKey;
const refKey=r=>r.lid+'|'+r.eventKey;
const byViewing=plan=>new Map(plan.viewings.map(r=>[viewingKey(r),r]));
const byLookup=plan=>new Map(plan.lookups.map(r=>[r.lid,r]));
const byRef=plan=>new Map(plan.refs.map(r=>[refKey(r),r]));

export async function applyCatchUp(db,cutover,{at,onBatch}={}){
 if(typeof at!=='string'||!ISO.test(at))throw refuse('invalid_at');
 const view=await assertBound(cutover);
 const {delta,nextPlan,approved}=cutover;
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
  await run(db,[[GUARD_SQL,[]],[GEN_PIN[0],[Number(approved.ratingsGeneration)]],...statements.flatMap(statement=>[statement,effect])]);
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

 const nextViewing=byViewing(nextPlan),baseViewing=byViewing(view);
 const nextLookup=byLookup(nextPlan),baseLookup=byLookup(view);
 const nextRef=byRef(nextPlan),baseRef=byRef(view);

 const deleteRef=async key=>{
  const row=baseRef.get(key);
  if(!row)throw refuse('catchup_conflict','ref '+key);
  const prior=refItem(row).expect;
  const live=await one(db,'SELECT * FROM personal_removal_ref WHERE lid=? AND event_key=?',[row.lid,row.eventKey]);
  if(!live){counts.replay++;return;}
  if(!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','ref '+key);
  await touch([['DELETE FROM personal_removal_ref WHERE lid=? AND event_key=?',[row.lid,row.eventKey]]],
   [{table:'personal_removal_ref',key:{lid:row.lid,event_key:row.eventKey},expect:null,preimage:liveExpect(live,prior)}]);
 };
 const deleteLookup=async lid=>{
  const row=baseLookup.get(lid);
  if(!row)throw refuse('catchup_conflict','lookup '+lid);
  const prior=lookupItem(row).expect;
  const live=await one(db,'SELECT * FROM personal_removal_lookup WHERE lid=?',[lid]);
  if(!live){counts.replay++;return;}
  if(!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','lookup '+lid);
  await touch([['DELETE FROM personal_removal_lookup WHERE lid=? AND rev=?',[lid,Number(live.rev)]]],
   [{table:'personal_removal_lookup',key:{lid},expect:null,preimage:liveExpect(live,prior)}]);
 };

 const insertViewing=async key=>{
  const row=nextViewing.get(key);
  if(!row)throw refuse('catchup_conflict','viewing '+key);
  const it=viewingItem(row);
  noteFilm(row.filmId);
  const live=await one(db,'SELECT * FROM personal_viewing WHERE film_id=? AND viewing_key=?',[row.filmId,row.viewingKey]);
  if(live){
   if(!eqContent(liveExpect(live,it.expect),it.expect))throw refuse('catchup_conflict','viewing '+key);
   counts.replay++;return;
  }
  await missing();
  await touch([[it.sql,it.params(at)]],[{table:it.table,key:it.key,expect:dropRev(it.expect),preimage:null}]);
 };
 for(const key of delta.detail.viewings.added)await insertViewing(key);
 for(const key of delta.detail.viewings.changed){
  const row=nextViewing.get(key),priorRow=baseViewing.get(key);
  const want=viewingItem(row).expect,prior=priorRow?viewingItem(priorRow).expect:null;
  const live=await one(db,'SELECT * FROM personal_viewing WHERE film_id=? AND viewing_key=?',[row.filmId,row.viewingKey]);
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','viewing '+key);
  await touch([['UPDATE personal_viewing SET key_basis=?,viewing_id=?,watched_date=?,viewings=?,viewings_certain=?,rating_at_entry=?,ratings_at_entry_json=?,rewatch=?,rewatch_rows=?,rewatch_unknown_rows=?,identity_lid=?,aliases_json=?,changes_json=?,first_observed_at=?,observed_at=?,page=?,rev=rev+1,updated_at=? WHERE film_id=? AND viewing_key=? AND rev=?',
   [row.keyBasis,row.viewingId,row.watchedDate,row.viewings,row.viewingsCertain,row.ratingAtEntry,row.ratingsAtEntryJson,row.rewatch,row.rewatchRows,row.rewatchUnknownRows,row.identityLid,row.aliasesJson,row.changesJson,row.firstObservedAt,row.observedAt,row.page,at,row.filmId,row.viewingKey,Number(live.rev)]]],
   [{table:'personal_viewing',key:{film_id:row.filmId,viewing_key:row.viewingKey},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }

 for(const key of delta.detail.refs.removed)await deleteRef(key);
 for(const lid of delta.detail.lookups.removed)await deleteLookup(lid);

 const insertLookup=async lid=>{
  const row=nextLookup.get(lid);
  if(!row)throw refuse('catchup_conflict','lookup '+lid);
  const it=lookupItem(row);
  noteFilm(row.filmId);
  const live=await one(db,'SELECT * FROM personal_removal_lookup WHERE lid=?',[lid]);
  if(live){
   if(!eqContent(liveExpect(live,it.expect),it.expect))throw refuse('catchup_conflict','lookup '+lid);
   counts.replay++;
  }else{
   await missing();
   await touch([[it.sql,it.params(at)]],[{table:it.table,key:it.key,expect:dropRev(it.expect),preimage:null}]);
  }
  for(const ref of nextPlan.refs.filter(r=>r.lid===lid)){
   const key=refKey(ref);
   if(!delta.detail.refs.added.includes(key))continue;
   const unit=refItem(ref);
   const existing=await one(db,'SELECT * FROM personal_removal_ref WHERE lid=? AND event_key=?',[ref.lid,ref.eventKey]);
   if(existing){
    if(!eqContent(liveExpect(existing,unit.expect),unit.expect))throw refuse('catchup_conflict','ref '+key);
    counts.replay++;continue;
   }
   await touch([[unit.sql,unit.params(at)]],[{table:unit.table,key:unit.key,expect:unit.expect,preimage:null}]);
  }
 };
 for(const lid of delta.detail.lookups.added)await insertLookup(lid);
 for(const key of delta.detail.refs.added){
  const lid=key.slice(0,key.indexOf('|'));
  if(delta.detail.lookups.added.includes(lid))continue;
  const row=nextRef.get(key);
  if(!row)throw refuse('catchup_conflict','ref '+key);
  const it=refItem(row);
  const live=await one(db,'SELECT * FROM personal_removal_ref WHERE lid=? AND event_key=?',[row.lid,row.eventKey]);
  if(live){
   if(!eqContent(liveExpect(live,it.expect),it.expect))throw refuse('catchup_conflict','ref '+key);
   counts.replay++;continue;
  }
  await touch([[it.sql,it.params(at)]],[{table:it.table,key:it.key,expect:it.expect,preimage:null}]);
 }
 for(const lid of delta.detail.lookups.changed){
  const row=nextLookup.get(lid),priorRow=baseLookup.get(lid);
  const want=lookupItem(row).expect,prior=priorRow?lookupItem(priorRow).expect:null;
  noteFilm(row.filmId);
  await missing();
  const live=await one(db,'SELECT * FROM personal_removal_lookup WHERE lid=?',[lid]);
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','lookup '+lid);
  await touch([['UPDATE personal_removal_lookup SET film_id=?,url=?,state=?,attempts=?,enqueued_at=?,next_attempt_at=?,last_attempt_at=?,last_result=?,last_error=?,rating=?,checked_at=?,claim_token=?,claim_at=?,legacy=?,legacy_link_json=?,rev=rev+1,updated_at=? WHERE lid=? AND rev=?',
   [row.filmId,row.url,row.state,row.attempts,row.enqueuedAt,row.nextAttemptAt,row.lastAttemptAt,row.lastResult,row.lastError,row.rating,row.checkedAt,row.claimToken,row.claimAt,row.legacy,row.legacyLinkJson,at,lid,Number(live.rev)]]],
   [{table:'personal_removal_lookup',key:{lid},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
 }
 for(const key of delta.detail.refs.changed){
  const row=nextRef.get(key),priorRow=baseRef.get(key);
  const want=refItem(row).expect,prior=priorRow?refItem(priorRow).expect:null;
  const live=await one(db,'SELECT * FROM personal_removal_ref WHERE lid=? AND event_key=?',[row.lid,row.eventKey]);
  if(live&&eqContent(liveExpect(live,want),want)){counts.replay++;continue;}
  if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','ref '+key);
  await touch([['UPDATE personal_removal_ref SET source_run_id=?,at=?,resolved=?,checked_at=?,issue=? WHERE lid=? AND event_key=?',
   [row.sourceRunId,row.at,row.resolved,row.checkedAt,row.issue,row.lid,row.eventKey]]],
   [{table:'personal_removal_ref',key:{lid:row.lid,event_key:row.eventKey},expect:want,preimage:liveExpect(live,prior)}]);
 }

 if(delta.detail.control.added.includes('1')&&nextPlan.control){
  const it=controlItem(nextPlan.control);
  const live=await one(db,'SELECT * FROM personal_removal_control WHERE id=1');
  if(live&&eqContent(liveExpect(live,it.expect),it.expect))counts.replay++;
  else if(!live||!Object.keys(CONTROL_SEED).every(c=>(live[c]??null)===(CONTROL_SEED[c]??null)))throw refuse('catchup_conflict','control');
  else await touch([[it.sql,it.params(at)]],[{table:'personal_removal_control',key:{id:1},expect:dropRev(it.expect),preimage:{...CONTROL_SEED}}]);
 }
 if(delta.detail.control.changed.includes('1')&&nextPlan.control){
  const next=nextPlan.control,want=controlItem(next).expect;
  const prior=view.control?{rev:2,dropped_refs:view.control.droppedRefs,paused_until:view.control.pausedUntil,paused_by:view.control.pausedBy,legacy_link_json:view.control.legacyLinkJson}:null;
  const live=await one(db,'SELECT * FROM personal_removal_control WHERE id=1');
  if(live&&eqContent(liveExpect(live,want),{dropped_refs:next.droppedRefs,paused_until:next.pausedUntil,paused_by:next.pausedBy,legacy_link_json:next.legacyLinkJson})){counts.replay++;}
  else if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','control');
  else await touch([['UPDATE personal_removal_control SET rev=rev+1,dropped_refs=?,paused_until=?,paused_by=?,legacy_link_json=?,updated_at=? WHERE id=1 AND rev=?',
   [next.droppedRefs,next.pausedUntil,next.pausedBy,next.legacyLinkJson,at,Number(live.rev)]]],
   [{table:'personal_removal_control',key:{id:1},expect:{dropped_refs:next.droppedRefs,paused_until:next.pausedUntil,paused_by:next.pausedBy,legacy_link_json:next.legacyLinkJson},preimage:liveExpect(live,prior)}]);
 }

 // Cursor last: progress is committed only after viewings and the removal queue.
 if(delta.detail.cursor.added.includes('1')&&nextPlan.cursor){
  const it=cursorItem(nextPlan.cursor);
  const live=await one(db,'SELECT * FROM personal_diary_cursor WHERE id=1');
  if(live&&eqContent(liveExpect(live,it.expect),it.expect))counts.replay++;
  else if(live)throw refuse('catchup_conflict','cursor');
  else await touch([[it.sql,it.params(at)]],[{table:'personal_diary_cursor',key:{id:1},expect:dropRev(it.expect),preimage:null}]);
 }
 if(delta.detail.cursor.changed.includes('1')&&nextPlan.cursor){
  const next=nextPlan.cursor,want=cursorItem(next).expect,prior=view.cursor?cursorItem(view.cursor).expect:null;
  const live=await one(db,'SELECT * FROM personal_diary_cursor WHERE id=1');
  if(live&&eqContent(liveExpect(live,want),want))counts.replay++;
  else if(!live||!prior||!eqContent(liveExpect(live,prior),prior))throw refuse('catchup_conflict','cursor');
  else await touch([['UPDATE personal_diary_cursor SET rev=rev+1,newest_watched_date=?,oldest_watched_date=?,reached_end=?,resume_page=?,window_recent=?,last_attempt_at=?,last_success_at=?,last_failure_at=?,last_outcome=?,stop_reason=?,counts_json=?,writer_run_id=?,writer_step=?,updated_at=? WHERE id=1 AND rev=?',
   [next.newestWatchedDate,next.oldestWatchedDate,next.reachedEnd,next.resumePage,next.windowRecent,next.lastAttemptAt,next.lastSuccessAt,next.lastFailureAt,next.lastOutcome,next.stopReason,next.countsJson,next.writerRunId,next.writerStep,at,Number(live.rev)]]],
   [{table:'personal_diary_cursor',key:{id:1},expect:dropRev(want),preimage:liveExpect(live,prior)}]);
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
 const viewings=await page(db,"SELECT film_id||'|'||viewing_key AS cursor, key_basis, viewing_id, watched_date, viewings, viewings_certain, rating_at_entry, ratings_at_entry_json, rewatch, rewatch_rows, rewatch_unknown_rows, identity_lid, aliases_json, changes_json, first_observed_at, observed_at, page FROM personal_viewing WHERE film_id||'|'||viewing_key > ? ORDER BY 1 LIMIT ?");
 check('viewing',viewings,new Map(nextPlan.viewings.map(r=>[viewingKey(r),dropRev(viewingItem(r).expect)])));
 const lookups=await page(db,'SELECT lid AS cursor, film_id, url, state, attempts, enqueued_at, next_attempt_at, last_attempt_at, last_result, last_error, rating, checked_at, claim_token, claim_at, legacy, legacy_link_json FROM personal_removal_lookup WHERE lid > ? ORDER BY 1 LIMIT ?');
 check('lookup',lookups,new Map(nextPlan.lookups.map(r=>[r.lid,dropRev(lookupItem(r).expect)])));
 const refs=await page(db,"SELECT lid||'|'||event_key AS cursor, source_run_id, at, resolved, checked_at, issue FROM personal_removal_ref WHERE lid||'|'||event_key > ? ORDER BY 1 LIMIT ?");
 check('ref',refs,new Map(nextPlan.refs.map(r=>[refKey(r),refItem(r).expect])));
 const control=await one(db,'SELECT * FROM personal_removal_control WHERE id=1');
 if(!!nextPlan.control){
  const want={dropped_refs:nextPlan.control.droppedRefs,paused_until:nextPlan.control.pausedUntil,paused_by:nextPlan.control.pausedBy,legacy_link_json:nextPlan.control.legacyLinkJson};
  if(!control||!eqContent(liveExpect(control,want),want))mismatches.push('control');
 }else if(!control||Number(control.rev)!==CONTROL_SEED.rev||Number(control.dropped_refs)!==0)mismatches.push('control');
 const cursor=await one(db,'SELECT * FROM personal_diary_cursor WHERE id=1');
 if(!!cursor!==!!nextPlan.cursor)mismatches.push('cursor');
 else if(cursor&&!cmp(cursor,cursorItem(nextPlan.cursor).expect))mismatches.push('cursor');
 return {ok:mismatches.length===0,mismatches:mismatches.slice(0,20)};
}

const otherPin=row=>row?{n:1,state:row.state,generation:Number(row.generation),flip:row.flip_generation==null?-1:Number(row.flip_generation)}:{n:0,state:'closed',generation:0,flip:-1};

export async function flipStageB(db,cutover,{at}={}){
 if(typeof at!=='string'||!ISO.test(at))throw refuse('invalid_at');
 await assertBound(cutover);
 const approved=cutover.approved;
 if(Number(approved?.ratingsGeneration)!==Number(cutover.plan?.approved?.ratingsGeneration))throw refuse('generation_unpinned');
 const beforeB=await stageB(db);
 if(beforeB&&beforeB.flip_generation!=null){
  if(beforeB.state==='open'&&Number(beforeB.generation)===Number(beforeB.flip_generation))return {outcome:'already_open',generation:Number(beforeB.generation)};
  throw refuse('roll_forward_only',String(beforeB.state));
 }
 const liveA=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'"));
 const liveC=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='C'"));
 const pinned=(name,live)=>{
  const want=cutover.plan.approved.stages?.[name];
  if(!want)throw refuse('stage_pins_required',name);
  const flip=want.flip==null?-1:Number(want.flip);
  if(live.state!==want.state||live.generation!==Number(want.generation)||live.flip!==flip||live.n!==Number(want.n))throw refuse('other_stage_moved',name);
  return live;
 };
 const a=pinned('A',liveA);
 if(a.n!==1||a.state!=='open'||a.flip<0)throw refuse('stage_a_not_open');
 const c=pinned('C',liveC);
 const parity=await proveParity(db,cutover);
 if(!parity.ok)throw refuse('parity_failed',parity.mismatches.join(','));
 if(beforeB&&beforeB.state!=='closed')throw refuse('stage_not_closed',String(beforeB.state));
 const ratings=await assertGeneration(db,approved);
 const guard="INSERT INTO personal_guard (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM personal_guard WHERE id=1) AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?) AND (SELECT COUNT(*) FROM personal_stage WHERE stage='A')=? AND (SELECT COUNT(*) FROM personal_stage WHERE stage='C')=? AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND (state<>? OR generation<>? OR IFNULL(flip_generation,-1)<>?)) AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND (state<>? OR generation<>? OR IFNULL(flip_generation,-1)<>?)) AND "+(beforeB?"EXISTS (SELECT 1 FROM personal_stage WHERE stage='B' AND state='closed' AND generation=? AND flip_generation IS NULL)":"NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='B')")+" THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok";
 const params=[Number(ratings.generation),a.n,c.n,a.state,a.generation,a.flip,c.state,c.generation,c.flip];
 if(beforeB)params.push(Number(beforeB.generation));
 const flip=beforeB
  ?['UPDATE personal_stage SET state=\'open\', generation=generation+1, flip_generation=generation+1, updated_at=? WHERE stage=\'B\' AND state=\'closed\' AND generation=? AND flip_generation IS NULL',[at,Number(beforeB.generation)]]
  :['INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES (\'B\',\'open\',1,1,?)',[at]];
 try{await run(db,[[guard,params],flip,[COMPAT,[Number(ratings.generation)]]]);}
 catch(error){
  if(error.code!=='guard_failed')throw error;
  const now=await stageB(db);
  if(now&&now.flip_generation!=null)throw refuse('roll_forward_only');
  throw refuse('ratings_generation_moved');
 }
 const after=await stageB(db);
 const a2=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'"));
 const c2=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='C'"));
 if(a2.n!==a.n||a2.state!==a.state||a2.generation!==a.generation||a2.flip!==a.flip)throw refuse('other_stage_moved','A');
 if(c2.n!==c.n||c2.state!==c.state||c2.generation!==c.generation||c2.flip!==c.flip)throw refuse('other_stage_moved','C');
 if(!after||after.state!=='open'||Number(after.generation)!==Number(after.flip_generation))throw refuse('flip_unproven');
 return {outcome:'flipped',generation:Number(after.generation),parity};
}
