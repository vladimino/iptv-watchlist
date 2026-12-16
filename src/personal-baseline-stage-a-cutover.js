// AIR-903 (ADR 0246 G3, Stage A only). Offline preparation of the Stage A cutover: a digest-bound delta
// catch-up from a later frozen plan onto the imported baseline, exact parity, and one atomic marker flip
// that opens readers and the new fact writer together. Nothing here runs in the Worker. No production
// apply, freeze, drain or flip is authorized by this module.
//
// Before the flip the legacy Ratings documents stay the only authority. Catch-up writes only while Stage A
// has no recorded flip (the same guard as the G2 import). The flip records flip_generation and bumps the
// compat generation once, in that same batch, and pins the ratings generation it read so a legacy write
// that landed in the window aborts the flip. After a recorded flip the only lawful continuation is
// roll-forward: catch-up refuses, and a marker that is no longer open at its flip generation is not
// turned back into legacy. Stages B and C are asserted unchanged and are never updated. The sealed
// Watchlist listing capability must already show captured_through equal to the pointer version (AIR-901);
// this module does not seed or seal it.
import {planPersonalBaseline,sectionDigest} from './personal-baseline.js';
import {GUARD_SQL,planBaselineDelta,verifyPackage} from './personal-baseline-import.js';
import {floorParity} from './personal-facts.js';
import {listingParity} from './watchlist-listing-evidence.js';
import {deltaFromVerifiedEvidence,loadRetainedCapture} from './personal-baseline-recovery-delta.js';
import {ACCEPTED_AIR_902} from './personal-baseline-recovery-capture.js';

// Tests pass this symbol. JSON, the CLI and the production operator cannot construct it, so a production
// execution cannot opt into the synthetic path by setting a field.
export const SYNTHETIC=Symbol('stage-a-cutover-synthetic');

// Recovered base (AIR-903): the baseline is the RETAINED capture of the imported rows, never a plan or package that was lost. Production uses the one reviewed ACCEPTED_AIR_902 envelope.
// Only a test may substitute another, through this symbol; JSON, the CLI and the production operator cannot construct it.
export const RECOVERED_TEST=Symbol('stage-a-cutover-recovered-test-envelope');
const acceptedFor=recovered=>{
 const accepted=recovered?.accepted;
 if(accepted===undefined)return ACCEPTED_AIR_902;
 if(accepted?.[RECOVERED_TEST]!==true)throw refuse('recovered_envelope_refused');
 return accepted;
};
const acceptedDigestOf=accepted=>sectionDigest({pins:accepted.pins,counts:accepted.counts});
// Revalidate the ACTUAL retained bytes (never a parsed capture or a summary) against the externally pinned SHA-256 and the accepted commitment, at every execution boundary.
async function verifiedRecovered(recovered,captureSha256){
 if(!recovered||!(recovered.bytes instanceof Uint8Array))throw refuse('recovered_input_required');
 const accepted=acceptedFor(recovered);
 const loaded=await loadRetainedCapture(recovered.bytes,captureSha256,accepted);
 return {accepted,loaded};
}

const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const COMPAT="UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?";
const CHUNK=30;

export class PersonalCutoverError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalCutoverError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalCutoverError(code,detail);
const col=(kind,value)=>kind==='watched'?(value?1:0):value;
const same=a=>JSON.stringify(a);


// Raw pins are validated BEFORE any coercion: a missing, null, boolean, empty or non-integer field is refused, never turned into 0 or null.
const isNat=v=>typeof v==='number'&&Number.isInteger(v)&&v>=0;
function strictApproved(approved){
 const bad=()=>{throw refuse('approved_pins_malformed');};
 if(!approved||typeof approved!=='object')bad();
 if(!isNat(approved.ratingsGeneration))bad();
 const l=approved.listing;
 if(!l||typeof l!=='object'||!isNat(l.generation)||!isNat(l.capturedThrough)||!isNat(l.pointerVersion)||!Array.isArray(l.legacyFacts))bad();
 const st=approved.stages;
 if(!st||typeof st!=='object')throw refuse('stage_pins_required');
 for(const key of ['B','C']){
  const r=st[key];
  if(!r||typeof r!=='object'||(r.n!==0&&r.n!==1)||typeof r.state!=='string'||!r.state||!isNat(r.generation)||!('flip' in r)||!(r.flip===null||isNat(r.flip)))bad();
 }
}
function strictFreezeAuthority(authority){
 const bad=()=>{throw refuse('freeze_pins_malformed');};
 const c=authority?.claims;
 if(!c||typeof c.mode!=='string'||!c.mode||typeof c.cutover!=='string'||!c.cutover||!isNat(c.generation))bad();
 if(!isNat(authority?.watchlist?.version)||!isNat(authority?.ratings?.generation))bad();
}

async function pinsOf(approved){
 if(!approved||typeof approved!=='object')throw refuse('generation_unpinned');
 const generation=Number(approved.ratingsGeneration);
 if(!Number.isInteger(generation)||generation<0)throw refuse('generation_unpinned');
 const listing=approved.listing;
 if(!listing||!Number.isInteger(Number(listing.generation))||!Number.isInteger(Number(listing.capturedThrough))||!Number.isInteger(Number(listing.pointerVersion))||!Array.isArray(listing.legacyFacts))throw refuse('listing_inventory_required');
 const stageOf=row=>row&&row.state?{n:Number(row.n),state:row.state,generation:Number(row.generation),flip:row.flip==null?null:Number(row.flip)}:null;
 const stages=approved.stages?{B:stageOf(approved.stages.B),C:stageOf(approved.stages.C)}:null;
 return {ratingsGeneration:generation,listing:{generation:Number(listing.generation),capturedThrough:Number(listing.capturedThrough),pointerVersion:Number(listing.pointerVersion),legacyDigest:await sectionDigest({legacyFacts:listing.legacyFacts})},...(stages?{stages}:{})};
}

export async function planStageACutover(basePlan,nextPlan,{approved,synthetic,baselinePackage,nextFreeze,recovered}={}){
 const isRecovered=recovered!==undefined&&recovered!==null;
 if(isRecovered){
  if(basePlan||baselinePackage)throw refuse('base_variant_mixed');
  if(synthetic!==undefined)throw refuse('recovered_synthetic_refused');
  if(!nextPlan?.digest)throw refuse('plan_unverified');
 }else if(!basePlan?.digest||!nextPlan?.digest)throw refuse('plan_unverified');
 const pins=await pinsOf(approved);
 if(synthetic!==undefined&&synthetic!==SYNTHETIC)throw refuse('synthetic_refused');
 if(!isRecovered&&synthetic!==SYNTHETIC&&!baselinePackage)throw refuse('package_required');
 if(baselinePackage)await verifyPackage(baselinePackage,basePlan);
 if(synthetic!==SYNTHETIC){
  const frozen=Number(nextFreeze?.manifest?.freeze?.authority?.ratings?.generation);
  if(!Number.isInteger(frozen))throw refuse('freeze_required');
  if(frozen!==pins.ratingsGeneration)throw refuse('freeze_generation_mismatch');
  const regenerated=await planPersonalBaseline(nextFreeze);
  if(regenerated.digest!==nextPlan.digest)throw refuse('plan_not_from_freeze');
  if(!approved.stages?.B||!approved.stages?.C)throw refuse('stage_image_required');
  const claims=nextFreeze.manifest.freeze.authority.claims;
  const watchlist=nextFreeze.manifest.freeze.authority.watchlist;
  if(!claims||claims.mode==null||claims.cutover==null||claims.generation==null||!watchlist||watchlist.version==null)throw refuse('freeze_claims_required');
 }
 let recoveredBase=null,delta;
 if(isRecovered){
  const captureSha256=recovered.captureSha256;
  const {accepted,loaded}=await verifiedRecovered(recovered,captureSha256);
  delta=await deltaFromVerifiedEvidence(loaded.evidence,nextPlan,accepted);
  const p=accepted.pins;
  recoveredBase={kind:'recovered',captureSha256,acceptedDigest:await acceptedDigestOf(accepted),packageDigest:loaded.evidence.packageDigest,planDigest:p.planDigest,manifestId:p.manifestId,manifestDigest:p.manifestDigest,at:p.at,chunks:loaded.evidence.chunks,rows:loaded.evidence.rows};
 }else delta=await planBaselineDelta(basePlan,nextPlan);
 if(!delta.safeForCatchUp)throw refuse('delta_blocked',JSON.stringify(delta.blockers.slice(0,8)));
 const plan={
  tool:'personal-stage-a-cutover',version:isRecovered?3:2,readOnly:true,liveExecution:false,synthetic:synthetic===SYNTHETIC,
  stage:'A',basePlanDigest:isRecovered?null:basePlan.digest,nextPlanDigest:nextPlan.digest,deltaDigest:delta.digest,
  packageDigest:isRecovered?recoveredBase.packageDigest:(baselinePackage?.packageDigest??null),manifestDigest:isRecovered?recoveredBase.manifestDigest:(baselinePackage?.manifestDigest??null),
  ...(isRecovered?{base:recoveredBase}:{}),
  freezeGeneration:synthetic===SYNTHETIC?null:Number(nextFreeze.manifest.freeze.authority.ratings.generation),
  freezeManifestDigest:synthetic===SYNTHETIC?null:await sectionDigest(nextFreeze.manifest),
  freezeClaims:synthetic===SYNTHETIC?null:{mode:nextFreeze.manifest.freeze.authority.claims.mode,cutover:nextFreeze.manifest.freeze.authority.claims.cutover,generation:Number(nextFreeze.manifest.freeze.authority.claims.generation)},
  freezeWatchlistVersion:synthetic===SYNTHETIC?null:Number(nextFreeze.manifest.freeze.authority.watchlist.version),
  approved:pins,
  rows:delta.rows,holdpoints:['scoped_freeze','quiet_generation','l3_flip'],
 };
 plan.digest=await sectionDigest(plan);
 return {plan,delta,basePlan:basePlan??null,nextPlan,approved,baselinePackage:baselinePackage??null,nextFreeze:nextFreeze??null,recovered:isRecovered?{bytes:recovered.bytes,captureSha256:recovered.captureSha256,...(recovered.accepted!==undefined?{accepted:recovered.accepted}:{})}:null};
}

const originalView=basePlan=>({kind:'original',manifestId:basePlan.manifestId,facts:basePlan.plannedFacts,floors:basePlan.plannedFloors,evidence:[...(basePlan.sourceObservations||[]),...(basePlan.dispositions||[])]});

// Verifies the cutover against its own digest and base BEFORE any database or bookmark access, and returns the verified base view every later step reads.
// original: the plan and package the run was planned from. recovered: the retained bytes, re-verified here from the externally pinned SHA-256 and the accepted commitment.
// The two variants never mix.
export async function assertBound(cutover){
 const {plan,nextPlan}=cutover||{};
 if(!plan?.digest)throw refuse('plan_substituted');
 const recoveredPlan=plan.base!==undefined;
 let view;
 if(recoveredPlan){
  if(plan.base?.kind!=='recovered'||plan.version!==3||cutover.basePlan||cutover.baselinePackage||plan.basePlanDigest!==null)throw refuse('base_variant_mixed');
  if(plan.synthetic!==false)throw refuse('recovered_synthetic_refused');
  const copy={...plan};delete copy.digest;
  if(await sectionDigest(copy)!==plan.digest)throw refuse('cutover_digest_mismatch');
  if(!nextPlan?.digest||nextPlan.digest!==plan.nextPlanDigest)throw refuse('plan_substituted');
  const {accepted,loaded}=await verifiedRecovered(cutover.recovered,plan.base.captureSha256);
  const ev=loaded.evidence,p=accepted.pins;
  if(await acceptedDigestOf(accepted)!==plan.base.acceptedDigest)throw refuse('envelope_substituted');
  if(ev.packageDigest!==plan.base.packageDigest||ev.packageDigest!==plan.packageDigest||p.manifestDigest!==plan.base.manifestDigest||p.manifestDigest!==plan.manifestDigest||p.planDigest!==plan.base.planDigest||p.manifestId!==plan.base.manifestId||p.at!==plan.base.at||ev.chunks!==plan.base.chunks||ev.rows!==plan.base.rows)throw refuse('base_substituted');
  const again=await deltaFromVerifiedEvidence(ev,nextPlan,accepted);
  if(again.digest!==plan.deltaDigest)throw refuse('delta_substituted');
  cutover.delta=again;
  const rows=ev.baselineRows;
  view={kind:'recovered',manifestId:p.manifestId,facts:rows.facts,floors:rows.floors,evidence:rows.observations};
 }else{
  if(cutover.recovered)throw refuse('base_variant_mixed');
  const {basePlan}=cutover;
  if(basePlan?.digest!==plan.basePlanDigest||nextPlan?.digest!==plan.nextPlanDigest)throw refuse('plan_substituted');
  const again=await planBaselineDelta(basePlan,nextPlan);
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
  const regenerated=await planPersonalBaseline(cutover.nextFreeze);
  if(regenerated.digest!==nextPlan.digest)throw refuse('plan_not_from_freeze');
  const authority=cutover.nextFreeze.manifest?.freeze?.authority;
  strictFreezeAuthority(authority);
  strictApproved(cutover.approved);
  if(Number(authority?.ratings?.generation)!==Number(plan.freezeGeneration))throw refuse('freeze_generation_mismatch');
  // Mandatory fences are derived from the verified freeze, never trusted from the (re-signable) plan.
  const claims=authority?.claims;
  const wantClaims=claims?{mode:claims.mode,cutover:claims.cutover,generation:Number(claims.generation)}:null;
  if(!wantClaims||same(plan.freezeClaims)!==same(wantClaims))throw refuse('freeze_claims_unbound');
  const wantVersion=Number(authority?.watchlist?.version);
  if(!Number.isInteger(wantVersion)||plan.freezeWatchlistVersion!==wantVersion)throw refuse('freeze_watchlist_unbound');
  const stages=plan.approved?.stages;
  for(const key of ['B','C']){const row=stages?.[key];if(!row||typeof row.state!=='string'||![row.n,row.generation].every(Number.isInteger))throw refuse('stage_pins_required');}
  if(!cutover.approved?.stages)throw refuse('stage_pins_required');
  if(Number(plan.approved.ratingsGeneration)!==Number(plan.freezeGeneration))throw refuse('generation_unpinned');
  if(!cutover.delta?.safeForCatchUp)throw refuse('delta_blocked');
 }
 if(Number(cutover.approved?.ratingsGeneration)!==Number(plan.approved.ratingsGeneration))throw refuse('generation_unpinned');
 const legacyDigest=await sectionDigest({legacyFacts:cutover.approved?.listing?.legacyFacts});
 if(legacyDigest!==plan.approved.listing.legacyDigest)throw refuse('listing_inventory_required');
 if(plan.synthetic!==true&&same(await pinsOf(cutover.approved))!==same(plan.approved))throw refuse('approved_image_mismatch');
 return view;
}

async function assertGeneration(db,approved){
 const ratings=await one(db,"SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1");
 if(!ratings||ratings.mode!=='d1'||ratings.cutover!=='open')throw refuse('ratings_authority_not_open');
 if(Number(ratings.generation)!==Number(approved.ratingsGeneration))throw refuse('ratings_generation_moved');
 return ratings;
}

const factOf=f=>({value:col(f.kind,f.value),observed_at:f.observedAt,source:f.source,source_ref:f.sourceRef??null,source_key:f.sourceKey,ingested_at:f.ingestedAt??null,observation_id:f.observationId,effective_on:f.effectiveOn??null});
const floorOf=f=>({value:col(f.kind,f.value),observed_at:f.observedAt,source:f.source,source_ref:f.sourceRef??null,source_key:f.sourceKey,observation_id:f.observationId});
const liveFact=r=>factOf({kind:r.kind,value:r.value,observedAt:r.observed_at,source:r.source,sourceRef:r.source_ref,sourceKey:r.source_key,ingestedAt:r.ingested_at,observationId:r.observation_id,effectiveOn:r.effective_on});
const liveFloor=r=>floorOf({kind:r.kind,value:r.value,observedAt:r.observed_at,source:r.source,sourceRef:r.source_ref,sourceKey:r.source_key,observationId:r.observation_id});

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
async function stageA(db){return one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'");}
async function assertPreFlip(db){
 const row=await stageA(db);
 if(row&&row.flip_generation!=null)throw refuse('catchup_after_flip');
 if(row&&row.state!=='closed')throw refuse('stage_not_closed',String(row.state));
}

function filmKey(key){const i=key.lastIndexOf('|');return {filmId:key.slice(0,i),kind:key.slice(i+1)};}

const ATTEMPT_TABLES=new Set(['personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage']);
const ATTEMPT_COLUMNS=new Set(['film_id','kind','value','observed_at','source','source_ref','source_key','ingested_at','observation_id','effective_on','event_id','origin_film_id','entry_kind','occurrence','recorded_at','prev_present','prev_value','prev_observed_at','prev_source','prev_observation_id','status','reason','claimed_scheme','claimed_value','manifest_id','legacy_key']);
function attemptSelect(item){
 if(!item||!ATTEMPT_TABLES.has(item.table)||!item.key||!item.expect)return null;
 const cols=Object.keys(item.expect),keys=Object.keys(item.key);
 if(!cols.length||cols.some(c=>!ATTEMPT_COLUMNS.has(c))||keys.some(k=>!ATTEMPT_COLUMNS.has(k)))return null;
 return ['SELECT '+cols.join(',')+' FROM '+item.table+' WHERE '+keys.map(k=>k+'=?').join(' AND '),keys.map(k=>item.key[k])];
}
// The same full-row comparison the G2 import uses. A primary key that already existed before an UPDATE is not proof the
// attempt committed. Every row of the atomic unit must match its expected image. A preimage match is `not_applied` only
// when the caller proved the request never left the process. A lost reply with absent or old rows stays `unknown`.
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

export async function applyCatchUp(db,cutover,{at,onBatch}={}){
 if(typeof at!=='string'||!ISO.test(at))throw refuse('invalid_at');
 const view=await assertBound(cutover);
 const {delta,nextPlan,approved}=cutover;
 if(!delta?.safeForCatchUp)throw refuse('delta_blocked');
 await assertPreFlip(db);
 await assertGeneration(db,approved);
 const baseFacts=new Map(view.facts.map(f=>[f.filmId+'|'+f.kind,f]));
 const nextFacts=new Map(nextPlan.plannedFacts.map(f=>[f.filmId+'|'+f.kind,f]));
 const baseFloors=new Map(view.floors.map(f=>[f.filmId+'|'+f.kind,f]));
 const nextFloors=new Map(nextPlan.plannedFloors.map(f=>[f.filmId+'|'+f.kind,f]));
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
  const claims=cutover.plan.freezeClaims;
  const pins=claims==null?[]:[
   ["UPDATE personal_guard SET ok=0 WHERE id=1 AND NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode=? AND cutover=? AND generation=?)",[claims.mode,claims.cutover,claims.generation]],
   ["UPDATE personal_guard SET ok=0 WHERE id=1 AND NOT EXISTS (SELECT 1 FROM watchlist_current WHERE id=1 AND version=?)",[Number(cutover.plan.freezeWatchlistVersion)]],
  ];
  if(onBatch)await onBatch({batch,phase:'intent',statements:statements.length,digest,items});
  await run(db,[[GUARD_SQL,[]],["UPDATE personal_guard SET ok=0 WHERE id=1 AND NOT EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)",[Number(approved.ratingsGeneration)]],...pins,...statements.flatMap(statement=>[statement,effect])]);
  counts.written+=statements.length;
  if(onBatch)await onBatch({batch,phase:'committed',statements:statements.length,written:counts.written});
 };
 const factSql=(key,mode)=>{
  const next=nextFacts.get(key),base=baseFacts.get(key);
  const {filmId,kind}=filmKey(key);
  const content=factOf(next);
  if(mode==='added')return ['INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?)',
   [filmId,kind,content.value,content.observed_at,content.source,content.source_ref,content.source_key,content.ingested_at,content.observation_id,content.effective_on,at]];
  const prior=col(base.kind,base.value);
  return ['UPDATE personal_fact SET value=?,observed_at=?,source=?,source_ref=?,source_key=?,ingested_at=?,observation_id=?,effective_on=?,rev=rev+1,updated_at=? WHERE film_id=? AND kind=? AND observation_id=? AND rev=? AND (value=? OR (value IS NULL AND ? IS NULL)) AND observed_at=? AND source=?',
   [content.value,content.observed_at,content.source,content.source_ref,content.source_key,content.ingested_at,content.observation_id,content.effective_on,at,filmId,kind,base.observationId,Number(base.rev??1),prior,prior,base.observedAt,base.source]];
 };
 const floorSql=(key,mode)=>{
  const next=nextFloors.get(key);
  const {filmId,kind}=filmKey(key);
  const content=floorOf(next);
  const params=[filmId,kind,content.value,content.observed_at,content.source,content.source_ref,content.source_key,content.observation_id,at];
  if(mode==='added')return ['INSERT INTO personal_floor (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',params];
  const prior=baseFloors.get(key);
  return ['UPDATE personal_floor SET value=?,observed_at=?,source=?,source_ref=?,source_key=?,observation_id=?,updated_at=? WHERE film_id=? AND kind=? AND observation_id=?',
   [content.value,content.observed_at,content.source,content.source_ref,content.source_key,content.observation_id,at,filmId,kind,prior.observationId]];
 };
 const keys=new Set([...delta.detail.facts.added,...delta.detail.facts.changed,...delta.detail.floors.added,...delta.detail.floors.changed]);
 for(const key of [...keys].sort()){
  const factMode=delta.detail.facts.added.includes(key)?'added':delta.detail.facts.changed.includes(key)?'changed':null;
  const floorMode=delta.detail.floors.added.includes(key)?'added':delta.detail.floors.changed.includes(key)?'changed':null;
  const {filmId,kind}=filmKey(key);
  const fact=await one(db,'SELECT * FROM personal_fact WHERE film_id=? AND kind=?',[filmId,kind]);
  const floor=await one(db,'SELECT * FROM personal_floor WHERE film_id=? AND kind=?',[filmId,kind]);
  const statements=[],items=[];
  const factItem=(mode,prior)=>({table:'personal_fact',key:{film_id:filmId,kind},expect:factOf(nextFacts.get(key)),preimage:mode==='added'?null:liveFact({...prior,kind})});
  const floorItem=(mode,prior)=>({table:'personal_floor',key:{film_id:filmId,kind},expect:floorOf(nextFloors.get(key)),preimage:mode==='added'?null:liveFloor({...prior,kind})});
  if(factMode){
   const want=factOf(nextFacts.get(key));
   if(!fact){if(factMode!=='added')throw refuse('catchup_conflict',key);statements.push(factSql(key,'added'));items.push(factItem('added'));}
   else if(same(liveFact({...fact,kind}))===same(want))counts.replay++;
   else if(factMode==='changed'&&fact.observation_id===baseFacts.get(key).observationId&&Number(fact.rev)===Number(baseFacts.get(key).rev??fact.rev)&&same(liveFact({...fact,kind}))!==same(want)){statements.push(factSql(key,'changed'));items.push(factItem('changed',fact));}
   else throw refuse('catchup_conflict',key);
  }
  if(floorMode){
   const want=floorOf(nextFloors.get(key));
   if(!floor){if(floorMode!=='added')throw refuse('catchup_conflict','floor '+key);statements.push(floorSql(key,'added'));items.push(floorItem('added'));}
   else if(same(liveFloor({...floor,kind}))===same(want))counts.replay++;
   else if(baseFloors.get(key)&&floor.observation_id===baseFloors.get(key).observationId){statements.push(floorSql(key,'changed'));items.push(floorItem('changed',floor));}
   else throw refuse('catchup_conflict','floor '+key);
  }
  await touch(statements,items);
 }
 const historyById=new Map(nextPlan.plannedHistory.map(h=>[h.eventId,h]));
 const historyContent=h=>{
 const prev=h.previous?{present:1,value:h.previous.value,observedAt:h.previous.observedAt,source:h.previous.source,observationId:h.previous.observationId}:{present:Number(h.prev_present)||0,value:h.prev_value??null,observedAt:h.prev_observed_at??null,source:h.prev_source??null,observationId:h.prev_observation_id??null};
 return {origin:h.originFilmId||h.origin_film_id,kind:h.kind||h.entry_kind,occurrence:h.occurrence==null?null:Number(h.occurrence),recordedAt:h.recordedAt||h.recorded_at,value:h.value,observedAt:h.observedAt||h.observed_at,source:h.source,sourceRef:h.sourceRef??h.source_ref??null,observationId:h.observationId||h.observation_id,filmId:h.filmId||h.film_id,prev};
};
 const history=[];
 for(const id of delta.detail.history.added){
  const row=await one(db,'SELECT event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id FROM personal_rating_history WHERE event_id=?',[id]);
  if(row){
   const want=historyById.get(id);
   if(same(historyContent(row))!==same(historyContent(want)))throw refuse('catchup_conflict','history '+id);
   counts.replay++;continue;
  }
  const h=historyById.get(id);
  const content=historyContent(h);
  history.push({statement:['INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [h.eventId,h.originFilmId,h.filmId,h.kind,h.occurrence,h.recordedAt,h.value,h.observedAt,h.source,h.sourceRef??null,h.observationId,h.previous?1:0,h.previous?h.previous.value:null,h.previous?.observedAt??null,h.previous?.source??null,h.previous?.observationId??null]],
   item:{table:'personal_rating_history',key:{event_id:h.eventId},expect:{origin_film_id:content.origin,film_id:content.filmId,entry_kind:content.kind,occurrence:content.occurrence,recorded_at:content.recordedAt,value:content.value,observed_at:content.observedAt,source:content.source,source_ref:content.sourceRef,observation_id:content.observationId,prev_present:content.prev.present,prev_value:content.prev.value,prev_observed_at:content.prev.observedAt,prev_source:content.prev.source,prev_observation_id:content.prev.observationId},preimage:null}});
 }
 for(let i=0;i<history.length;i+=CHUNK)await touch(history.slice(i,i+CHUNK).map(row=>row.statement),history.slice(i,i+CHUNK).map(row=>row.item));
 const obsKey=o=>o.sourceKey+'|'+o.kind+'|'+o.observationId;
 const open=new Map(nextPlan.sourceObservations.map(o=>[obsKey(o),o]));
 const settled=new Map();
 for(const d of nextPlan.dispositions)if(d.disposition==='attributed'&&d.effective===false)settled.set(obsKey(d),d);
 const evidence=[];
 for(const key of delta.detail.sourceObservations.added){
  const o=open.get(key)||settled.get(key);
  if(!o)throw refuse('catchup_conflict','observation '+key);
  const existing=await one(db,'SELECT status,film_id,value,observed_at,source,source_ref,ingested_at,claimed_scheme,claimed_value,reason,manifest_id FROM personal_source_observation WHERE source_key=? AND kind=? AND observation_id=?',[o.sourceKey,o.kind,o.observationId]);
  if(existing){
   const payload=o.payload||o;
   const eqNum=(a,b)=>a==null&&b==null||a!=null&&b!=null&&Number(a)===Number(b);
   const eq=(a,b)=>(a==null?null:a)===(b==null?null:b);
   const scheme=o.claimedScheme||o.sourceKey.slice(0,o.sourceKey.indexOf(':'));
   const claimed=o.claimedValue||o.sourceKey.slice(o.sourceKey.indexOf(':')+1);
   if(existing.status!==(o.status||'attributed')||!eq(existing.film_id,o.filmId??null)||!eqNum(existing.value,col(o.kind,payload.value))||!eq(existing.observed_at,payload.observedAt)||!eq(existing.source,payload.source)||!eq(existing.source_ref,payload.sourceRef??null)||!eq(existing.ingested_at,payload.ingestedAt??null)||!eq(existing.claimed_scheme,scheme)||!eq(existing.claimed_value,claimed)||!eq(existing.reason,o.reason??null))throw refuse('catchup_conflict','observation '+key);
   counts.replay++;continue;
  }
  const scheme=o.claimedScheme||o.sourceKey.slice(0,o.sourceKey.indexOf(':'));
  const value=o.claimedValue||o.sourceKey.slice(o.sourceKey.indexOf(':')+1);
  const status=o.status||'attributed';
  const filmId=o.filmId??null;
  const payload=o.payload||o;
  evidence.push({statement:['INSERT INTO personal_source_observation (source_key,kind,observation_id,claimed_scheme,claimed_value,status,reason,film_id,manifest_id,value,observed_at,source,source_ref,ingested_at,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   [o.sourceKey,o.kind,o.observationId,scheme,value,status,o.reason??null,filmId,nextPlan.manifestId,col(o.kind,payload.value),payload.observedAt,payload.source,payload.sourceRef??null,payload.ingestedAt??null,at]],
   item:{table:'personal_source_observation',key:{source_key:o.sourceKey,kind:o.kind,observation_id:o.observationId},expect:{status,film_id:filmId,value:col(o.kind,payload.value),observed_at:payload.observedAt,source:payload.source,source_ref:payload.sourceRef??null,ingested_at:payload.ingestedAt??null,manifest_id:nextPlan.manifestId,claimed_scheme:scheme,claimed_value:value,reason:o.reason??null},preimage:null}});
 }
 const settleOne=async(key,filmId)=>{
  const [sourceKey,kind,observationId]=[key.split('|')[0],key.split('|')[1],key.split('|').slice(2).join('|')];
  const row=await one(db,'SELECT status,film_id,reason FROM personal_source_observation WHERE source_key=? AND kind=? AND observation_id=?',[sourceKey,kind,observationId]);
  if(!row)throw refuse('catchup_conflict','settle '+key);
  if(row.status==='attributed'&&row.film_id===filmId){counts.replay++;return;}
  if(row.status!=='pending'&&row.status!=='conflict')throw refuse('catchup_conflict','settle '+key);
  evidence.push({statement:['UPDATE personal_source_observation SET status=?,reason=NULL,film_id=? WHERE source_key=? AND kind=? AND observation_id=? AND status=?',['attributed',filmId,sourceKey,kind,observationId,row.status]],
   item:{table:'personal_source_observation',key:{source_key:sourceKey,kind,observation_id:observationId},expect:{status:'attributed',film_id:filmId,reason:null},preimage:{status:row.status,film_id:row.film_id,reason:row.reason??null}}});
 };
 for(const key of delta.detail.sourceObservations.settled){
  const d=settled.get(key);
  await settleOne(key,d?d.filmId:null);
 }
 for(const key of delta.detail.sourceObservations.promoted){
  const id=key.split('|').slice(2).join('|');
  const fact=[...nextPlan.plannedFacts,...nextPlan.plannedFloors].find(f=>f.observationId===id);
  await settleOne(key,fact?fact.filmId:null);
 }
 for(let i=0;i<evidence.length;i+=CHUNK)await touch(evidence.slice(i,i+CHUNK).map(row=>row.statement),evidence.slice(i,i+CHUNK).map(row=>row.item));
 const lineage=[];
 const lineageBy=new Map(nextPlan.lineage.map(l=>[l.legacyKey,l]));
 for(const key of delta.detail.lineage.added){
  const row=await one(db,'SELECT film_id FROM personal_lineage WHERE legacy_key=?',[key]);
  const want=lineageBy.get(key);
  if(row){if(row.film_id!==want.filmId)throw refuse('catchup_conflict','lineage '+key);counts.replay++;continue;}
  lineage.push({statement:['INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES (?,?,?,?)',[want.legacyKey,want.filmId,want.manifestId,at]],
   item:{table:'personal_lineage',key:{legacy_key:want.legacyKey},expect:{film_id:want.filmId,manifest_id:want.manifestId},preimage:null}});
 }
 for(let i=0;i<lineage.length;i+=CHUNK)await touch(lineage.slice(i,i+CHUNK).map(row=>row.statement),lineage.slice(i,i+CHUNK).map(row=>row.item));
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

export async function proveParity(db,cutover){
 const view=await assertBound(cutover);
 await assertGeneration(db,cutover.approved);
 const {nextPlan}=cutover;
 const facts=await page(db,'SELECT film_id||\'|\'||kind AS cursor, kind, value, observed_at, source, source_ref, source_key, ingested_at, observation_id, effective_on FROM personal_fact WHERE film_id||\'|\'||kind > ? ORDER BY 1 LIMIT ?');
 const floors=await page(db,'SELECT film_id||\'|\'||kind AS cursor, kind, value, observed_at, source, source_ref, source_key, observation_id FROM personal_floor WHERE film_id||\'|\'||kind > ? ORDER BY 1 LIMIT ?');
 const history=await page(db,'SELECT event_id AS cursor, origin_film_id, film_id, entry_kind, occurrence, recorded_at, value, observed_at, source, source_ref, observation_id, prev_present, prev_value, prev_observed_at, prev_source, prev_observation_id FROM personal_rating_history WHERE event_id > ? ORDER BY 1 LIMIT ?');
 const lineage=await page(db,'SELECT legacy_key AS cursor, film_id FROM personal_lineage WHERE legacy_key > ? ORDER BY 1 LIMIT ?');
 const observations=await page(db,"SELECT source_key||'|'||kind||'|'||observation_id AS cursor, status, film_id, value, observed_at, source, source_ref, ingested_at, claimed_scheme, claimed_value, reason, manifest_id FROM personal_source_observation WHERE source_key||'|'||kind||'|'||observation_id > ? ORDER BY 1 LIMIT ?");
 const mismatches=[];
 const wantFacts=new Map(nextPlan.plannedFacts.map(f=>[f.filmId+'|'+f.kind,factOf(f)]));
 if(facts.length!==wantFacts.size)mismatches.push('fact_count');
 for(const row of facts){
  const want=wantFacts.get(row.cursor);
  if(!want||same(liveFact(row))!==same(want))mismatches.push('fact:'+row.cursor);
 }
 const wantFloors=new Map(nextPlan.plannedFloors.map(f=>[f.filmId+'|'+f.kind,floorOf(f)]));
 if(floors.length!==wantFloors.size)mismatches.push('floor_count');
 for(const row of floors){
  const want=wantFloors.get(row.cursor);
  if(!want||same(liveFloor(row))!==same(want))mismatches.push('floor:'+row.cursor);
 }
 const historyContent=h=>{
 const prev=h.previous?{present:1,value:h.previous.value,observedAt:h.previous.observedAt,source:h.previous.source,observationId:h.previous.observationId}:{present:Number(h.prev_present)||0,value:h.prev_value??null,observedAt:h.prev_observed_at??null,source:h.prev_source??null,observationId:h.prev_observation_id??null};
 return {origin:h.originFilmId||h.origin_film_id,kind:h.kind||h.entry_kind,occurrence:h.occurrence==null?null:Number(h.occurrence),recordedAt:h.recordedAt||h.recorded_at,value:h.value,observedAt:h.observedAt||h.observed_at,source:h.source,sourceRef:h.sourceRef??h.source_ref??null,observationId:h.observationId||h.observation_id,filmId:h.filmId||h.film_id,prev};
};
 const wantHistory=new Map(nextPlan.plannedHistory.map(h=>[h.eventId,historyContent(h)]));
 if(history.length!==wantHistory.size)mismatches.push('history_count');
 for(const row of history){
  const want=wantHistory.get(row.cursor);
  if(!want||same(historyContent(row))!==same(want))mismatches.push('history:'+row.cursor);
 }
 const wantLineage=new Map(nextPlan.lineage.map(l=>[l.legacyKey,l.filmId]));
 if(lineage.length!==wantLineage.size||lineage.some(r=>wantLineage.get(r.cursor)!==r.film_id))mismatches.push('lineage');
 const floorIds=new Set(nextPlan.plannedFloors.map(f=>f.filmId+'|'+f.kind+'|'+f.observationId));
 const eq=(a,b)=>(a==null?null:a)===(b==null?null:b);
 const eqNum=(a,b)=>a==null&&b==null||a!=null&&b!=null&&Number(a)===Number(b);
 const addedObs=new Set(cutover.delta?.detail?.sourceObservations?.added||[]);
 const obsShape=(row,payload,status,filmId)=>{
  const key=row.sourceKey+'|'+row.kind+'|'+row.observationId;
  return {status,filmId:filmId??null,value:col(row.kind,payload.value),observedAt:payload.observedAt,source:payload.source,sourceRef:payload.sourceRef??null,ingestedAt:payload.ingestedAt??null,claimedScheme:row.claimedScheme||row.sourceKey.slice(0,row.sourceKey.indexOf(':')),claimedValue:row.claimedValue||row.sourceKey.slice(row.sourceKey.indexOf(':')+1),reason:row.reason??null,manifestId:row.manifestId??(addedObs.has(key)?nextPlan.manifestId:view.manifestId)??null};
 };
 const expectedObs=new Map();
 for(const o of nextPlan.sourceObservations)expectedObs.set(o.sourceKey+'|'+o.kind+'|'+o.observationId,obsShape(o,o,o.status||'pending',null));
 for(const d of nextPlan.dispositions){
  if(d.disposition!=='attributed'||d.effective!==false)continue;
  if(d.origin==='floor'&&floorIds.has(d.filmId+'|'+d.kind+'|'+d.observationId))continue;
  expectedObs.set(d.sourceKey+'|'+d.kind+'|'+d.observationId,obsShape(d,d.payload||{},'attributed',d.filmId));
 }
 const baseEvidence=new Map();
 for(const row of view.evidence)baseEvidence.set(row.sourceKey+'|'+row.kind+'|'+row.observationId,row);
 for(const key of cutover.delta?.detail?.sourceObservations?.promoted||[]){
  const old=baseEvidence.get(key);
  if(!old){mismatches.push('observation:'+key);continue;}
  const id=key.split('|').slice(2).join('|');
  const dest=[...nextPlan.plannedFacts,...nextPlan.plannedFloors].find(f=>f.observationId===id&&f.sourceKey===old.sourceKey&&f.kind===old.kind);
  expectedObs.set(key,{...obsShape(old,old.payload||old,'attributed',dest?dest.filmId:null),reason:null});
 }
 if(observations.length!==expectedObs.size)mismatches.push('observation_count');
 for(const row of observations){
  const want=expectedObs.get(row.cursor);
  if(!want||want.status!==row.status||!eq(want.filmId,row.film_id)||!eqNum(want.value,row.value)||!eq(want.observedAt,row.observed_at)||!eq(want.source,row.source)||!eq(want.sourceRef,row.source_ref)||!eq(want.ingestedAt,row.ingested_at)||!eq(want.claimedScheme,row.claimed_scheme)||!eq(want.claimedValue,row.claimed_value)||!eq(want.reason,row.reason)||!eq(want.manifestId,row.manifest_id))mismatches.push('observation:'+row.cursor);
 }
 let floorAfter=null;
 for(;;){
  const floorsOk=await floorParity({DB:db},{after:floorAfter,limit:500});
  if(floorsOk.missing||floorsOk.older){mismatches.push('floor_parity');break;}
  if(!floorsOk.next)break;
  floorAfter=floorsOk.next;
 }
 return {ok:mismatches.length===0,mismatches:mismatches.slice(0,20)};
}

const otherPin=row=>row?{n:1,state:row.state,generation:Number(row.generation),flip:row.flip_generation==null?-1:Number(row.flip_generation)}:{n:0,state:'closed',generation:0,flip:-1};

export async function flipStageA(db,cutover,{at}={}){
 if(typeof at!=='string'||!ISO.test(at))throw refuse('invalid_at');
 await assertBound(cutover);
 const approved=cutover.approved;
 if(Number(approved?.ratingsGeneration)!==Number(cutover.plan?.approved?.ratingsGeneration))throw refuse('generation_unpinned');
 const beforeA=await stageA(db);
 if(beforeA&&beforeA.flip_generation!=null){
  if(beforeA.state==='open'&&Number(beforeA.generation)===Number(beforeA.flip_generation))return {outcome:'already_open',generation:Number(beforeA.generation)};
  throw refuse('roll_forward_only',String(beforeA.state));
 }
 const liveB=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='B'"));
 const liveC=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='C'"));
 const pinned=(name,live)=>{
  const want=cutover.plan.approved.stages?.[name];
  if(!want)return live;
  const flip=want.flip==null?-1:Number(want.flip);
  if(live.state!==want.state||live.generation!==Number(want.generation)||live.flip!==flip||live.n!==Number(want.n))throw refuse('other_stage_moved',name);
  return live;
 };
 const b=pinned('B',liveB);
 const c=pinned('C',liveC);
 if(b.n&&(b.state==='open'||b.flip!==-1))throw refuse('other_stage_open','B');
 if(c.n&&(c.state==='open'||c.flip!==-1))throw refuse('other_stage_open','C');
 const parity=await proveParity(db,cutover);
 if(!parity.ok)throw refuse('parity_failed',parity.mismatches.join(','));
 if(beforeA&&beforeA.state!=='closed')throw refuse('stage_not_closed',String(beforeA.state));
 const ratings=await assertGeneration(db,approved);
 const pinnedListing=cutover.plan.approved.listing;
 let listing=null,pointer=null;
 try{
  listing=await one(db,'SELECT mode,generation,captured_through FROM watchlist_listing_capability WHERE id=1');
  pointer=await one(db,'SELECT version FROM watchlist_current WHERE id=1');
 }catch(error){
  if(/no such table/i.test(String(error?.message||error)))throw refuse('listing_not_sealed');
  throw error;
 }
 if(!listing||listing.mode!=='sealed'||!pointer||Number(listing.captured_through)!==Number(pointer.version))throw refuse('listing_not_sealed');
 if(Number(listing.generation)!==pinnedListing.generation||Number(listing.captured_through)!==pinnedListing.capturedThrough||Number(pointer.version)!==pinnedListing.pointerVersion)throw refuse('listing_not_sealed');
 const claims=cutover.plan.freezeClaims;
 if(claims){
  const liveClaims=await one(db,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1');
  if(!liveClaims||liveClaims.mode!==claims.mode||liveClaims.cutover!==claims.cutover||Number(liveClaims.generation)!==Number(claims.generation))throw refuse('claims_moved');
  if(Number(pointer.version)!==Number(cutover.plan.freezeWatchlistVersion))throw refuse('freeze_watchlist_moved');
 }
 const keyed=await listingParity({DB:db},{legacyFacts:approved.listing.legacyFacts});
 if(!keyed.ok||Number(keyed.missing)!==0)throw refuse('listing_not_sealed',keyed.reason||'keyed');
 const claimSql=claims?" AND EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode=? AND cutover=? AND generation=?)":"";
 const guard="INSERT INTO personal_guard (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM personal_guard WHERE id=1) AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?) AND EXISTS (SELECT 1 FROM watchlist_listing_capability WHERE id=1 AND mode='sealed' AND generation=? AND captured_through=?) AND EXISTS (SELECT 1 FROM watchlist_current WHERE id=1 AND version=?) AND (SELECT COUNT(*) FROM personal_stage WHERE stage='B')=? AND (SELECT COUNT(*) FROM personal_stage WHERE stage='C')=? AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='B' AND (state<>? OR generation<>? OR IFNULL(flip_generation,-1)<>?)) AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='C' AND (state<>? OR generation<>? OR IFNULL(flip_generation,-1)<>?)) AND "+(beforeA?"EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND state='closed' AND generation=? AND flip_generation IS NULL)":"NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='A')")+claimSql+" THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok";
 const params=[Number(ratings.generation),Number(listing.generation),Number(listing.captured_through),Number(pointer.version),b.n,c.n,b.state,b.generation,b.flip,c.state,c.generation,c.flip];
 if(beforeA)params.push(Number(beforeA.generation));
 if(claims)params.push(claims.mode,claims.cutover,claims.generation);
 const flip=beforeA
  ?['UPDATE personal_stage SET state=\'open\', generation=generation+1, flip_generation=generation+1, updated_at=? WHERE stage=\'A\' AND state=\'closed\' AND generation=? AND flip_generation IS NULL',[at,Number(beforeA.generation)]]
  :['INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES (\'A\',\'open\',1,1,?)',[at]];
 try{await run(db,[[guard,params],flip,[COMPAT,[Number(ratings.generation)]]]);}
 catch(error){
  if(error.code!=='guard_failed')throw error;
  const now=await stageA(db);
  if(now&&now.flip_generation!=null)throw refuse('roll_forward_only');
  throw refuse('ratings_generation_moved');
 }
 const after=await stageA(db);
 const b2=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='B'"));
 const c2=otherPin(await one(db,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='C'"));
 if(b2.n!==b.n||b2.state!==b.state||b2.generation!==b.generation||b2.flip!==b.flip)throw refuse('other_stage_moved','B');
 if(c2.n!==c.n||c2.state!==c.state||c2.generation!==c.generation||c2.flip!==c.flip)throw refuse('other_stage_moved','C');
 if(!after||after.state!=='open'||Number(after.generation)!==Number(after.flip_generation))throw refuse('flip_unproven');
 return {outcome:'flipped',generation:Number(after.generation),parity};
}
