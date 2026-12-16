// AIR-902 (ADR 0246 G2, Stage A). The create-only baseline IMPORT PACKAGE of the legacy Personal facts, built from ONE verified
// dry-run plan (src/personal-baseline.js, AIR-838), plus the readback classifier, the chunk runner and the baseline-to-baseline
// DELTA planner that G3 consumes. OFFLINE and INERT: nothing in the Worker imports this module and no script runs it against
// production; the only callers are tests (scratch D1 over the real migration chain) and a future owner-approved L3 operator.
// Building a package performs no I/O; running a chunk needs an explicit database handle and is exercised on scratch databases only.
//
// What a package is. A plan names, per Film, the effective fact of each kind, the floors (materialized through the retained
// comparator by the planner, parity zero), the append-only rating history under its occurrence identity, the source observations
// that are not (yet) attributable or are attributed but not effective, and the lineage rows. This module turns exactly those rows
// into ordered, bounded, CREATE-ONLY batches. It adds no ordering, resolver or comparator of its own: attribution, order and
// winners are the plan's (and so I3's, and so the retained legacy comparator's).
//
// Create-only. Every statement is a plain INSERT: a primary-key or identity collision aborts the whole batch (D1 batches are
// atomic), nothing is replaced, ignored or merged. Each batch starts with one guard that passes only while Personal stage A has
// no recorded flip (the marker row absent, or closed and never flipped), so an import cannot run into an authority that already
// serves rows (ADR 0246 decision 6.4; legacy documents stay the only authority throughout G2).
//
// No receipt table. The verifiable state of a chunk is the TARGET ROWS themselves: `classifyChunk` reads every row the chunk would
// create and answers `absent` (none exists), `applied` (every row exists with the planned content) or a typed refusal (`partial`,
// `conflict`). A lost reply is therefore classified by a readback, never retried blind, and re-running an applied chunk is a
// proven no-op. (The `personal_import_*` tables of Stage C are the archive chunk intent/receipt of a different slice and are not
// reused.) Timestamps (`updated_at`, `recorded_at`, `created_at`) are the package's `at`, are part of the package digest and are
// ignored by the readback comparison; every other column is compared, `status`, `reason` and `film_id` of an observation included. The one accepted
// divergence is a pending or conflict observation later ATTRIBUTED by an admission outcome, and only when the authoritative Film claims (trusted,
// non-conflicting) name that Film for the claimed id; anything else stops the run for reconciliation.
//
// Execution is bound to the approved package: `createImportRun(pkg, plan, {packageDigest})` regenerates the package from the pinned plan and refuses
// any difference (a rehashed chunk included), addresses chunks by number inside that verified copy and enforces order and resume.
//
// Not imported here: duplicates (collapsed, counted), excluded observations (accounted with their reason in the plan, kept in the
// frozen bundle), Diary viewings (Stage B) and Watchlist listing evidence (AIR-901). Stages B and C and the authority markers are untouched.
import {canonicalJson,sectionDigest} from './personal-baseline.js';
import {compareObservations,floorParity} from './personal-facts.js';

export const IMPORT_PACKAGE_VERSION=1;
// A provisional tuning default (not a provider limit, not a product constraint): statements per D1 batch. The largest statement binds
// 16 parameters (history), far below the 100-variable limit; the measured per-chunk bytes and statement counts are recorded in the
// AIR-902 offline evidence. The operator may lower it; it is part of the package digest, so a changed value is a different package.
export const DEFAULT_CHUNK_STATEMENTS=40;
export const MAX_CHUNK_STATEMENTS=90;

export class PersonalImportError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalImportError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalImportError(code,detail);
const text=(a,b)=>(a<b?-1:a>b?1:0);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const CHUNK_KINDS=['facts','history','source_observations','lineage'];

// Fail closed on a missing singleton: an UPDATE of an absent row changes nothing and the inserts would still run, so the guard is an upsert whose
// value is 0 (a CHECK failure that aborts the batch) when the singleton row is absent, Stage A has any recorded flip, or the legacy ratings authority is not d1/open (the generation is NOT pinned: ordinary legacy updates keep moving it). It never creates the row as 1.
export const GUARD_SQL="INSERT INTO personal_guard (id,ok) SELECT 1,CASE WHEN EXISTS (SELECT 1 FROM personal_guard WHERE id=1) AND NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND (state<>'closed' OR flip_generation IS NOT NULL)) AND EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open') THEN 1 ELSE 0 END WHERE true ON CONFLICT(id) DO UPDATE SET ok=excluded.ok";
const col=(kind,value)=>kind==='watched'?(value?1:0):value;

// ---- one planned row -> one create-only statement and the row it must read back as ----
const factItem=f=>({table:'personal_fact',key:{film_id:f.filmId,kind:f.kind},
 expect:{value:col(f.kind,f.value),observed_at:f.observedAt,source:f.source,source_ref:f.sourceRef??null,source_key:f.sourceKey,ingested_at:f.ingestedAt??null,observation_id:f.observationId,effective_on:f.effectiveOn??null,rev:1},
 sql:'INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?)',
 params:at=>[f.filmId,f.kind,col(f.kind,f.value),f.observedAt,f.source,f.sourceRef??null,f.sourceKey,f.ingestedAt??null,f.observationId,f.effectiveOn??null,at]});
const floorItem=f=>({table:'personal_floor',key:{film_id:f.filmId,kind:f.kind},
 expect:{value:col(f.kind,f.value),observed_at:f.observedAt,source:f.source,source_ref:f.sourceRef??null,source_key:f.sourceKey,observation_id:f.observationId},
 sql:'INSERT INTO personal_floor (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
 params:at=>[f.filmId,f.kind,col(f.kind,f.value),f.observedAt,f.source,f.sourceRef??null,f.sourceKey,f.observationId,at]});
const historyItem=h=>({table:'personal_rating_history',key:{event_id:h.eventId},
 expect:{origin_film_id:h.originFilmId,film_id:h.filmId,entry_kind:h.kind,occurrence:h.occurrence,recorded_at:h.recordedAt,value:h.value,observed_at:h.observedAt,source:h.source,source_ref:h.sourceRef??null,observation_id:h.observationId,
  prev_present:h.previous?1:0,prev_value:h.previous?h.previous.value:null,prev_observed_at:h.previous?.observedAt??null,prev_source:h.previous?.source??null,prev_observation_id:h.previous?.observationId??null},
 sql:'INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
 params:()=>[h.eventId,h.originFilmId,h.filmId,h.kind,h.occurrence,h.recordedAt,h.value,h.observedAt,h.source,h.sourceRef??null,h.observationId,h.previous?1:0,h.previous?h.previous.value:null,h.previous?.observedAt??null,h.previous?.source??null,h.previous?.observationId??null]});
// A source observation row: EVERY intended column is compared on readback, status, reason and film_id included. A row whose status moved from pending or
// conflict to attributed is accepted only when `classifyChunk` verifies it against an authoritative trusted, non-conflicting Film claim of the claimed id
// (a legitimate admission outcome, reported as `settled`); anything else is a conflict that stops the run for reconciliation.
const observationItem=(o,manifestId)=>({table:'personal_source_observation',key:{source_key:o.sourceKey,kind:o.kind,observation_id:o.observationId},
 expect:{claimed_scheme:o.claimedScheme,claimed_value:o.claimedValue,status:o.status,reason:o.reason??null,film_id:o.filmId??null,manifest_id:manifestId,value:col(o.kind,o.value),observed_at:o.observedAt,source:o.source,source_ref:o.sourceRef??null,ingested_at:o.ingestedAt??null},
 sql:'INSERT INTO personal_source_observation (source_key,kind,observation_id,claimed_scheme,claimed_value,status,reason,film_id,manifest_id,value,observed_at,source,source_ref,ingested_at,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
 params:at=>[o.sourceKey,o.kind,o.observationId,o.claimedScheme,o.claimedValue,o.status,o.reason??null,o.filmId??null,manifestId,col(o.kind,o.value),o.observedAt,o.source,o.sourceRef??null,o.ingestedAt??null,at]});
const lineageItem=(l)=>({table:'personal_lineage',key:{legacy_key:l.legacyKey},
 expect:{film_id:l.filmId,manifest_id:l.manifestId},
 sql:'INSERT INTO personal_lineage (legacy_key,film_id,manifest_id,created_at) VALUES (?,?,?,?)',
 params:at=>[l.legacyKey,l.filmId,l.manifestId,at]});

// Attributed observations that did not become the effective fact keep their provenance as settled evidence rows, so no input is lost
// from the relational store (a disposition `attributed` with `effective: false`; duplicates collapse and are counted only).
// A floor observation that IS the planned floor row of its (film, kind) is already stored as that floor row; only a floor occurrence that lost
// to another floor of the same Film (two lids of one Film) needs its evidence row.
const settledEvidence=plan=>{
 const stored=new Set(plan.plannedFloors.map(f=>f.filmId+'|'+f.kind+'|'+f.observationId));
 return plan.dispositions.filter(d=>d.disposition==='attributed'&&d.effective===false&&!(d.origin==='floor'&&stored.has(d.filmId+'|'+d.kind+'|'+d.observationId))).map(settledRow);
};
const settledRow=d=>{
 const i=d.sourceKey.indexOf(':');
 return {sourceKey:d.sourceKey,kind:d.kind,observationId:d.observationId,status:'attributed',reason:null,filmId:d.filmId,claimedScheme:d.sourceKey.slice(0,i),claimedValue:d.sourceKey.slice(i+1),
  value:d.payload.value,observedAt:d.payload.observedAt,source:d.payload.source,sourceRef:d.payload.sourceRef??null,ingestedAt:d.payload.ingestedAt??null};
};
const openEvidence=plan=>plan.sourceObservations.map(o=>({...o,filmId:null}));

// ---- plan verification: a package is built only from a plan whose digest recomputes and whose parity reads zero ----
export async function verifyPlan(plan){
 if(!plan||typeof plan!=='object'||plan.tool!=='personal-baseline'||plan.readOnly!==true||plan.liveExecution!==false)throw refuse('plan_invalid','not a baseline dry-run plan');
 if(typeof plan.digest!=='string'||!/^[0-9a-f]{64}$/.test(plan.digest))throw refuse('plan_invalid','digest');
 const {digest,...rest}=plan;
 if(await sectionDigest(rest)!==digest)throw refuse('plan_digest_mismatch');
 const p=plan.accounting?.personal;
 if(!p||p.input!==p.attributed+p.duplicate+p.pending+p.conflict+p.excluded)throw refuse('plan_invalid','personal accounting');
 if(plan.floorParity?.missingFact!==0||plan.floorParity?.olderThanFloor!==0)throw refuse('floor_parity_nonzero',`missingFact=${plan.floorParity?.missingFact} olderThanFloor=${plan.floorParity?.olderThanFloor}`);
 for(const field of ['plannedFacts','plannedFloors','plannedHistory','sourceObservations','lineage','dispositions','excluded'])if(!Array.isArray(plan[field]))throw refuse('plan_invalid',field);
 return true;
}

// ---- shared packaging: used by the build from a verified plan AND by the baseline recovery from readback rows ----
// Plan-shaped rows -> ordered sections of create-only units. Rows arrive in the planner's order (facts, history, lineage); observations are ordered here.
export function importSections({facts,floors,history,observations,lineage},manifestId){
 // Units never split across batches: a Film's facts come with its floors, in the order the floor trigger needs (fact first).
 const floorsByKey=new Map(floors.map(f=>[f.filmId+'|'+f.kind,f]));
 const factUnits=[];
 const usedFloors=new Set();
 for(const f of facts){
  const unit=[factItem(f)];
  const floor=floorsByKey.get(f.filmId+'|'+f.kind);
  if(floor){unit.push(floorItem(floor));usedFloors.add(f.filmId+'|'+f.kind);}
  factUnits.push(unit);
 }
 if(usedFloors.size!==floorsByKey.size)throw refuse('plan_invalid','floor without a planned fact');
 return [
  ['facts',factUnits],
  ['history',history.map(h=>[historyItem(h)])],
  ['source_observations',[...observations].sort((a,b)=>text(a.sourceKey,b.sourceKey)||text(a.kind,b.kind)||text(a.observationId,b.observationId)).map(o=>[observationItem(o,manifestId)])],
  ['lineage',lineage.map(l=>[lineageItem(l)])],
 ];
}
export async function assembleChunks(sections,{at,chunkStatements}){
 const chunks=[];
 for(const [kind,units] of sections){
  let current=null;
  const flush=()=>{if(current&&current.items.length)chunks.push(current);current=null;};
  for(const unit of units){
   if(unit.length+1>chunkStatements)throw refuse('invalid_chunk_size','a unit exceeds the chunk size');
   if(!current||current.items.length+unit.length>chunkStatements-1){flush();current={kind,items:[]};}
   current.items.push(...unit);
  }
  flush();
 }
 const built=[];
 for(const [index,chunk] of chunks.entries()){
  const statements=[[GUARD_SQL,[]],...chunk.items.map(item=>[item.sql,item.params(at)])];
  const items=chunk.items.map(({table,key,expect})=>({table,key,expect}));
  const body={no:index,kind:chunk.kind,statements,items};
  built.push({...body,digest:await sectionDigest(body)});
 }
 return built;
}
export const packageCommitment=({planDigest,manifestId,manifestDigest,at,chunkStatements,chunks})=>
 sectionDigest({version:IMPORT_PACKAGE_VERSION,planDigest,manifestId,manifestDigest,at,chunkStatements,chunks:chunks.map(c=>({no:c.no,kind:c.kind,digest:c.digest}))});

// ---- package build ----
export async function buildImportPackage(plan,{at,chunkStatements=DEFAULT_CHUNK_STATEMENTS,manifestDigest=null}={}){
 await verifyPlan(plan);
 if(typeof at!=='string'||!ISO.test(at)||Number.isNaN(Date.parse(at)))throw refuse('invalid_at','an ISO instant is required (it is part of the package digest)');
 if(!Number.isInteger(chunkStatements)||chunkStatements<6||chunkStatements>MAX_CHUNK_STATEMENTS)throw refuse('invalid_chunk_size',`6..${MAX_CHUNK_STATEMENTS}`);
 if(manifestDigest!==null&&!/^[0-9a-f]{64}$/.test(manifestDigest))throw refuse('invalid_manifest_digest');
 const manifestId=plan.manifestId;
 const built=await assembleChunks(importSections({facts:plan.plannedFacts,floors:plan.plannedFloors,history:plan.plannedHistory,
  observations:[...openEvidence(plan),...settledEvidence(plan)],lineage:plan.lineage},manifestId),{at,chunkStatements});
 const counts={facts:plan.plannedFacts.length,floors:plan.plannedFloors.length,history:plan.plannedHistory.length,
  openObservations:plan.sourceObservations.length,settledEvidence:settledEvidence(plan).length,lineage:plan.lineage.length};
 const rows=built.reduce((n,c)=>n+c.items.length,0);
 if(rows!==counts.facts+counts.floors+counts.history+counts.openObservations+counts.settledEvidence+counts.lineage)throw refuse('package_accounting_mismatch','rows');
 const notImported={duplicates:plan.accounting.personal.duplicate,excluded:plan.accounting.personal.excluded,historyExcluded:plan.accounting.history.excluded,historyConflictHeld:plan.accounting.history.conflict,
  lineagePending:plan.accounting.lineage.pending,viewings:'stage_b',watchlistListingEvidence:'air_901'};
 const bytes=built.map(c=>canonicalJson(c.statements).length);
 const pkg={tool:'personal-baseline-import',version:IMPORT_PACKAGE_VERSION,createOnly:true,liveExecution:false,
  planDigest:plan.digest,manifestId,manifestDigest,at,chunkStatements,
  accounting:{personalInput:plan.accounting.personal,counts,rows,chunks:built.length,notImported,floorParity:plan.floorParity,
   budget:{maxStatementsPerChunk:Math.max(0,...built.map(c=>c.statements.length)),maxChunkBytes:Math.max(0,...bytes),totalBytes:bytes.reduce((a,b)=>a+b,0)}},
  chunks:built};
 pkg.packageDigest=await packageCommitment({planDigest:pkg.planDigest,manifestId,manifestDigest,at,chunkStatements,chunks:built});
 return pkg;
}
// A package is accepted ONLY against the plan it claims to come from: the package is regenerated from the verified plan with its own
// (at, chunkStatements, manifestDigest) and must be canonically identical (statements, params, items, accounting, order, digests). A rehashed
// altered chunk, a substituted statement (for example an INSERT ... ON CONFLICT), a foreign chunk or changed accounting all fail here.
export async function verifyPackage(pkg,plan){
 if(!pkg||pkg.tool!=='personal-baseline-import'||pkg.createOnly!==true||!Array.isArray(pkg.chunks))throw refuse('package_invalid');
 if(!plan)throw refuse('plan_required','a package is verified against the pinned plan it was built from');
 for(const chunk of pkg.chunks){
  const {digest,...body}=chunk;
  if(await sectionDigest(body)!==digest)throw refuse('chunk_digest_mismatch',String(chunk.no));
 }
 await verifyPlan(plan);
 if(plan.digest!==pkg.planDigest)throw refuse('package_plan_mismatch');
 let regenerated;
 try{regenerated=await buildImportPackage(plan,{at:pkg.at,chunkStatements:pkg.chunkStatements,manifestDigest:pkg.manifestDigest??null});}
 catch(error){throw refuse('package_invalid','parameters: '+error.message);}
 if(canonicalJson(regenerated)!==canonicalJson(pkg)){
  const bad=regenerated.chunks.findIndex((c,i)=>canonicalJson(c)!==canonicalJson(pkg.chunks[i]));
  throw refuse('package_content_mismatch',bad>=0?'chunk '+bad:'envelope');
 }
 return true;
}

// ---- readback classification (the receipt of a chunk is its rows) ----
const same=(a,b)=>(a===null||a===undefined?null:a)===(b===null||b===undefined?null:b);
const selectFor=item=>{
 const cols=Object.keys(item.expect),keys=Object.keys(item.key);
 return ['SELECT '+cols.join(',')+' FROM '+item.table+' WHERE '+keys.map(k=>k+'=?').join(' AND '),keys.map(k=>item.key[k])];
};
// A source observation that was open (pending or conflict) at import may later be attributed by an admission outcome. That is accepted ONLY when every
// immutable column still matches AND the authoritative Film claims (trusted, non-conflicting) say the claimed id belongs to the Film now named;
// anything else (a wrong Film, a status change without a claim, a changed reason) is a conflict that stops the run for reconciliation.
const SETTLEABLE=new Set(['pending','conflict']);
// The authoritative claim contract is conservative: a settlement is accepted only when the claimed id has EXACTLY ONE claim row of any trust state
// and that row is this Film, trusted and non-conflicting. Several rows for one id (another Film's claim, an untrusted or conflicting one) refuse for reconciliation.
const claimSql="SELECT COUNT(*) AS n,COALESCE(SUM(CASE WHEN film_id=? AND trusted=1 AND conflicting=0 THEN 1 ELSE 0 END),0) AS ok FROM film_external_id WHERE scheme=? AND value=?";
// A readback must come back whole: exact response cardinality, a successful slot with a result array and at most one row per keyed read.
// Anything else is a typed `readback_malformed` (an UNKNOWN state, never treated as absence).
function slots(out,count,what){
 if(!Array.isArray(out)||out.length!==count)throw refuse('readback_malformed',what+': response cardinality');
 return out.map((slot,i)=>{
  if(!slot||typeof slot!=='object'||slot.success===false||!Array.isArray(slot.results)||slot.results.length>1)throw refuse('readback_malformed',what+': response slot '+i);
  const row=slot.results[0]??null;
  if(row!==null&&(typeof row!=='object'||Array.isArray(row)))throw refuse('readback_malformed',what+': row '+i);
  return row;
 });
}
export async function classifyChunk(db,chunk){
 const out=slots(await db.batch(chunk.items.map(item=>{const [sql,params]=selectFor(item);return db.prepare(sql).bind(...params);})),chunk.items.length,'chunk '+chunk.no);
 const settleCandidates=[];
 let present=0,absent=0;const conflicts=[];
 chunk.items.forEach((item,i)=>{
  const row=out[i];
  if(!row){absent++;return;}
  const different=Object.keys(item.expect).filter(c=>!same(row[c],item.expect[c]));
  if(!different.length){present++;return;}
  const settleable=item.table==='personal_source_observation'&&SETTLEABLE.has(item.expect.status)&&row.status==='attributed'&&row.film_id&&(same(row.reason,null)||same(row.reason,item.expect.reason))
   &&different.every(c=>c==='status'||c==='reason'||c==='film_id');
  if(settleable){settleCandidates.push({item,row});return;}
  conflicts.push({table:item.table,key:item.key,columns:different});
 });
 let settled=0;
 if(settleCandidates.length){
  const claims=slots(await db.batch(settleCandidates.map(({item,row})=>db.prepare(claimSql).bind(row.film_id,item.expect.claimed_scheme,item.expect.claimed_value))),settleCandidates.length,'settlement claims');
  settleCandidates.forEach(({item},i)=>{
   const c=claims[i];
   if(c&&Number.isInteger(c.n)&&Number.isInteger(c.ok)&&c.n===1&&c.ok===1)settled++;
   else conflicts.push({table:item.table,key:item.key,columns:['status','film_id'],reason:'settlement_without_exclusive_authoritative_claim'});
  });
  present+=settled;
 }
 const state=conflicts.length?'conflict':present===chunk.items.length?'applied':absent===chunk.items.length?'absent':'partial';
 return {state,present,absent,settled,conflicts};
}
async function missingFilms(db,chunk){
 const ids=[...new Set(chunk.items.flatMap(i=>[i.key.film_id,i.expect.film_id,i.expect.origin_film_id]).filter(Boolean))];
 if(!ids.length)return [];
 const rows=(await db.prepare('SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all()).results||[];
 const have=new Set(rows.map(r=>r.id));
 return ids.filter(id=>!have.has(id)).sort(text);
}

// ---- the import run: execution is bound to the exact approved package, manifest and plan ----
// There is no free "run this chunk object" entry point: a run is created from the package, the plan it must regenerate from and the
// approved package digest pin, and a chunk is addressed by its NUMBER inside that verified package. Chunks run strictly in order; a
// later chunk is refused while an earlier one does not read `applied`.
export async function createImportRun(pkg,plan,{packageDigest}={}){
 if(typeof packageDigest!=='string'||!/^[0-9a-f]{64}$/.test(packageDigest))throw refuse('approved_digest_required','the approved package digest pin');
 if(!pkg||pkg.packageDigest!==packageDigest)throw refuse('package_digest_mismatch','not the approved package');
 await verifyPackage(pkg,plan);
 const verified=JSON.parse(canonicalJson(pkg)); // a private copy: later mutation of the caller's object cannot change what runs
 const count=verified.chunks.length;
 const refusal=(chunk,state)=>refuse('chunk_'+state.state,JSON.stringify({chunk:chunk.no,present:state.present,absent:state.absent,conflicts:state.conflicts.slice(0,5)}));
 const done=(no,outcome)=>({chunk:no,digest:verified.chunks[no].digest,outcome,rows:verified.chunks[no].items.length});
 // The classification of EVERY chunk, before any write. The only admissible shape is applied chunks, then absent chunks. A partial or conflicting chunk,
 // a gap or an applied chunk behind an absent one refuses here, so a refusal never follows a write. A malformed readback is an unknown state and refuses too.
 async function preflight(db){
  const states=[];let firstAbsent=count;
  for(let no=0;no<count;no++){
   const state=await classifyChunk(db,verified.chunks[no]);
   if(state.state==='applied'){if(firstAbsent<count)throw refuse('out_of_order',JSON.stringify({chunk:no,state:'applied_after_absent',firstAbsent}));}
   else if(state.state==='absent'){if(firstAbsent===count)firstAbsent=no;}
   else throw refusal(verified.chunks[no],state);
   states.push(state.state);
  }
  return {states,firstAbsent};
 }
 // Writes ONE chunk whose own state (and whose prefix) the caller has already proven. A readback that cannot be trusted after the write is an
 // UNKNOWN outcome (`chunk_outcome_unknown`): neither proven applied nor proven absent, never retried here.
 async function write(db,no,onReceipt=null){
  const chunk=verified.chunks[no];
  const missing=await missingFilms(db,chunk);
  if(missing.length)throw refuse('film_missing',missing.slice(0,5).join(','));
  let failure=null;
  try{await db.batch(chunk.statements.map(([sql,params])=>db.prepare(sql).bind(...params)));}catch(error){failure=error;}
  // Every write attempt ends in exactly one receipt, reported the moment it is known (`onReceipt`): applied, applied_after_error (an errored or lost reply that the
  // readback proved applied), or a refusal (chunk_failed = proven not applied; chunk_outcome_unknown; partial; conflict). A receipt carries no row payload.
  const receipt=outcome=>{if(onReceipt)onReceipt({chunk:no,digest:chunk.digest,outcome,rows:chunk.items.length});};
  let after;
  try{after=await classifyChunk(db,chunk);}
  catch(error){receipt('chunk_outcome_unknown');throw refuse('chunk_outcome_unknown',JSON.stringify({chunk:no,write:failure?'errored':'returned',readback:error.code??String(error?.message??error)}));}
  if(after.state==='applied'){const outcome=failure?'applied_after_error':'applied';receipt(outcome);return done(no,outcome);}
  // An errored write followed by absent rows proves "not applied" only when the failure itself was a REJECTION (a statement refusal, a refusal before the request was sent). A transport failure whose request may
  // still be in flight (the caller marks it `outcomeUncertain`) followed by an absent readback proves nothing: the outcome stays unknown until an independent reconciliation, never implied as a rollback.
  if(failure&&after.state==='absent'&&failure.outcomeUncertain===true){receipt('chunk_outcome_unknown');throw refuse('chunk_outcome_unknown',JSON.stringify({chunk:no,write:'errored',readback:'absent_after_uncertain_transport'}));}
  if(failure&&after.state==='absent'){receipt('chunk_failed');throw refuse('chunk_failed',String(failure?.cause?.message??failure?.message??failure));}
  receipt('chunk_'+after.state);
  throw refusal(chunk,after);
 }
 // One chunk by number. The WHOLE prefix must read applied and the whole suffix absent, classified before the write.
 async function runChunk(db,no,{onReceipt=null}={}){
  if(!Number.isInteger(no)||no<0||no>=count)throw refuse('chunk_out_of_range',String(no));
  const {states}=await preflight(db);
  for(let i=0;i<no;i++)if(states[i]!=='applied')throw refuse('out_of_order',JSON.stringify({chunk:no,prefix:i,state:states[i]}));
  if(states[no]==='applied')return done(no,'already_applied');
  return write(db,no,onReceipt);
 }
 // Resume: preflight the entire package first; then write from the first absent chunk, in order.
 async function resume(db,{stopAfter=Infinity,onReceipt=null}={}){
  const {states,firstAbsent}=await preflight(db);
  const results=states.slice(0,firstAbsent).map((_,no)=>done(no,'already_applied'));
  let written=0;
  for(let no=firstAbsent;no<count&&written<stopAfter;no++){results.push(await write(db,no,onReceipt));written++;}
  return results;
 }
 return {packageDigest,chunks:count,runChunk,resume,runAll:db=>resume(db)};
}

// Whole-package acceptance. Every chunk reads applied (a settled observation only through the claim check), the tables hold NO extra rows
// beyond the package, and the floor parity is read over EVERY floor row of the table (keyset pages, terminal page) and must equal the plan.
const TABLES={personal_fact:'facts',personal_floor:'floors',personal_rating_history:'history',personal_source_observation:'observations',personal_lineage:'lineage'};
const countRow=async(db,table)=>{
 const row=await db.prepare('SELECT COUNT(*) AS n FROM '+table).first();
 if(!row||typeof row!=='object'||!Number.isInteger(row.n)||row.n<0)throw refuse('readback_malformed','count of '+table);
 return row.n;
};
export async function verifyImported(db,pkg,{pageSize=500}={}){
 if(!pkg||!Array.isArray(pkg.chunks)||!Number.isInteger(pkg.accounting?.counts?.floors))throw refuse('package_invalid','chunks and the planned floor count are required');
 const counts={};let applied=0,settled=0;const bad=[];
 for(const chunk of pkg.chunks){
  const state=await classifyChunk(db,chunk);
  if(state.state==='applied'){applied++;settled+=state.settled;for(const item of chunk.items)counts[item.table]=(counts[item.table]||0)+1;}
  else bad.push({chunk:chunk.no,state:state.state,present:state.present,absent:state.absent,conflicts:state.conflicts.slice(0,5)});
 }
 const extraRows={};
 for(const table of Object.keys(TABLES)){
  const n=await countRow(db,table);
  if(n!==(counts[table]||0))extraRows[table]=n-(counts[table]||0);
 }
 let checked=0,missing=0,older=0,after=null;
 for(;;){
  const page=await floorParity({DB:db},{after,limit:pageSize});
  if(!page||![page.checked,page.missing,page.older].every(v=>Number.isInteger(v)&&v>=0))throw refuse('readback_malformed','floor parity page');
  checked+=page.checked;missing+=page.missing;older+=page.older;
  if(!page.next)break;
  if(page.checked===0||page.next===after)throw refuse('readback_malformed','floor parity cursor did not advance');
  after=page.next;
 }
 const floorsExpected=pkg.accounting.counts.floors;
 const parity={checked,expected:floorsExpected,missingFact:missing,olderThanFloor:older};
 const complete=bad.length===0&&Object.keys(extraRows).length===0&&checked===floorsExpected&&missing===0&&older===0;
 return {complete,chunks:pkg.chunks.length,applied,settled,counts,extraRows,parity,bad};
}

// ---- delta planning (G3 input): baseline plan -> later frozen plan, classified per keyed row; plans and applies nothing ----
const keyed=(list,keyOf)=>new Map(list.map(x=>[keyOf(x),x]));
const obsOf=f=>({value:f.value,observedAt:f.observedAt,source:f.source,sourceRef:f.sourceRef??null,observationId:f.observationId,effectiveOn:f.effectiveOn??null,...(f.ingestedAt?{ingestedAt:f.ingestedAt}:{})});
const evKey=o=>o.sourceKey+'|'+o.kind+'|'+o.observationId;
const IMMUTABLE_EVIDENCE=['claimedScheme','claimedValue','value','observedAt','source','sourceRef','ingestedAt'];
const evImmutable=o=>Object.fromEntries(IMMUTABLE_EVIDENCE.map(k=>[k,o[k]??null]));
// A fact or floor keyed (film, kind): the SAME observation id with any other differing field is an immutable-payload change (never an
// ordinary update, whatever the comparator says); a different observation id is compared through the retained comparator.
function diffRows(base,next,keyOf,{ordered=null,identity=null}={}){
 const a=keyed(base,keyOf),b=keyed(next,keyOf);
 const out={unchanged:0,added:[],changed:[],regressed:[],removed:[],immutableChanged:[]};
 for(const [key,row] of b){
  const old=a.get(key);
  if(!old){out.added.push(key);continue;}
  if(canonicalJson(old)===canonicalJson(row)){out.unchanged++;continue;}
  if(identity&&identity(old)===identity(row)){out.immutableChanged.push(key);continue;}
  if(ordered&&ordered(old,row)>0){out.regressed.push(key);continue;}
  out.changed.push(key);
 }
 for(const key of a.keys())if(!b.has(key))out.removed.push(key);
 for(const k of ['added','changed','regressed','removed','immutableChanged'])out[k].sort(text);
 return out;
}
// Safe to hand to G3 only when nothing already imported disappeared, moved backwards or was rewritten under the same identity, and the
// whole imported source-evidence set (open AND settled evidence) is still present with its immutable payload.
export async function planBaselineDelta(basePlan,nextPlan){
 await verifyPlan(basePlan);await verifyPlan(nextPlan);
 return deltaAgainst({facts:basePlan.plannedFacts,floors:basePlan.plannedFloors,history:basePlan.plannedHistory,lineage:basePlan.lineage,evidence:[...openEvidence(basePlan),...settledEvidence(basePlan)]},nextPlan,
  {basePlanDigest:basePlan.digest,baseManifest:basePlan.manifestId});
}
// The delta core. `base` is the imported side as plain rows ({facts, floors, history, lineage, evidence}); `nextPlan` is a later frozen plan that THE CALLER has verified (`verifyPlan`).
// A plan is one source of `base` (`planBaselineDelta`); rows recovered from the target tables are another (the recovered-baseline delta consumer). `extra` is merged into the delta header.
export async function deltaAgainst(base,nextPlan,{basePlanDigest,baseManifest,extra={}}){
 const order=(o,n)=>(o.observationId!==n.observationId&&compareObservations(obsOf(n),obsOf(o))<0?1:0);
 const factId=r=>r.observationId;
 const blockers=[];
 const rows={
  facts:diffRows(base.facts,nextPlan.plannedFacts,f=>f.filmId+'|'+f.kind,{ordered:order,identity:factId}),
  floors:diffRows(base.floors,nextPlan.plannedFloors,f=>f.filmId+'|'+f.kind,{ordered:order,identity:factId}),
  history:diffRows(base.history,nextPlan.plannedHistory,h=>h.eventId),
  // the manifest id is the freeze's provenance, not the row's content: a later freeze names itself
  lineage:diffRows(base.lineage.map(l=>({legacyKey:l.legacyKey,filmId:l.filmId})),nextPlan.lineage.map(l=>({legacyKey:l.legacyKey,filmId:l.filmId})),l=>l.legacyKey),
 };
 // The full imported source-evidence set: open observations and the settled evidence rows of attributed, non-effective observations.
 const baseEvidence=keyed(base.evidence,evKey);
 const nextEvidence=keyed([...openEvidence(nextPlan),...settledEvidence(nextPlan)],evKey);
 const payloadKey=o=>canonicalJson({value:o.value,observedAt:o.observedAt,source:o.source,sourceRef:o.sourceRef??null,ingestedAt:o.ingestedAt??null});
 const nextRowsById=new Map();
 for(const f of [...nextPlan.plannedFacts,...nextPlan.plannedFloors]){if(!nextRowsById.has(f.observationId))nextRowsById.set(f.observationId,[]);nextRowsById.get(f.observationId).push(f);}
 // A promotion is matched on the EXACT source identity, kind and immutable payload, and on a justified Film attribution (the later plan attributes
 // the same observation to that Film, and a settled row keeps its Film); an id match alone certifies nothing.
 const promotedBy=old=>(nextRowsById.get(old.observationId)||[]).find(f=>f.sourceKey===old.sourceKey&&f.kind===old.kind&&payloadKey(f)===payloadKey(old)&&(old.filmId==null||old.filmId===f.filmId)
  &&nextPlan.dispositions.some(d=>d.sourceKey===old.sourceKey&&d.kind===old.kind&&d.observationId===old.observationId&&d.disposition==='attributed'&&d.filmId===f.filmId));
 const evidence={unchanged:0,added:[],settled:[],promoted:[],removed:[],promotionMismatch:[],immutableChanged:[],attributionChanged:[]};
 for(const [key,row] of nextEvidence){
  const old=baseEvidence.get(key);
  if(!old){evidence.added.push(key);continue;}
  if(canonicalJson(evImmutable(old))!==canonicalJson(evImmutable(row))){evidence.immutableChanged.push(key);continue;}
  if(old.status===row.status&&same(old.filmId,row.filmId)&&same(old.reason,row.reason)){evidence.unchanged++;continue;}
  // pending/conflict -> attributed (with a Film) is a settlement of the same evidence; everything else is a changed attribution.
  if(SETTLEABLE.has(old.status)&&row.status==='attributed'&&row.filmId)evidence.settled.push(key);
  else evidence.attributionChanged.push(key);
 }
 for(const [key,old] of baseEvidence)if(!nextEvidence.has(key)){
  if(promotedBy(old))evidence.promoted.push(key);
  else if(nextRowsById.has(old.observationId))evidence.promotionMismatch.push(key);
  else evidence.removed.push(key);
 }
 for(const k of ['added','settled','promoted','removed','promotionMismatch','immutableChanged','attributionChanged'])evidence[k].sort(text);
 // An effective fact or floor that was superseded must still be accounted by the later plan (as evidence, a recorded disposition or, for a rating, its history entry).
 const histEq=(a,b)=>canonicalJson({value:a.value,observedAt:a.observedAt,source:a.source})===canonicalJson({value:b.value,observedAt:b.observedAt,source:b.source});
 // retained = the later plan still holds the SAME observation, for the SAME source identity, Film and kind, with the same immutable payload, as a recorded
 // disposition; or (for a rating) as a history entry or its `previous`. The history schema carries no source key, so that fallback is bound only to the
 // retained occurrence identity (observation id, Film, value, observed instant and source), a limitation recorded rather than papered over with an invented field.
 const retained=old=>nextPlan.dispositions.some(d=>d.sourceKey===old.sourceKey&&d.filmId===old.filmId&&d.kind===old.kind&&d.observationId===old.observationId&&d.payload&&payloadKey(d.payload)===payloadKey(old))
  ||(old.kind==='rating'&&nextPlan.plannedHistory.some(h=>h.filmId===old.filmId&&((h.observationId===old.observationId&&histEq(h,old))||(h.previous&&h.previous.observationId===old.observationId&&histEq(h.previous,old)))));
 const evidenceLost=[];
 for(const name of ['facts','floors']){
  const baseRows=keyed(name==='facts'?base.facts:base.floors,f=>f.filmId+'|'+f.kind);
  const nextRows=keyed(name==='facts'?nextPlan.plannedFacts:nextPlan.plannedFloors,f=>f.filmId+'|'+f.kind);
  for(const [key,old] of baseRows){
   const now=nextRows.get(key);
   if(now&&now.observationId!==old.observationId&&!retained(old))evidenceLost.push(name+':'+key);
  }
 }
 evidenceLost.sort(text);
 for(const [name,d] of Object.entries(rows)){
  if(d.removed.length)blockers.push({table:name,reason:'removed_since_baseline',keys:d.removed.slice(0,20)});
  if(d.regressed.length)blockers.push({table:name,reason:'moved_backwards',keys:d.regressed.slice(0,20)});
  if(d.immutableChanged?.length)blockers.push({table:name,reason:'immutable_payload_changed',keys:d.immutableChanged.slice(0,20)});
 }
 for(const name of ['history','lineage'])if(rows[name].changed.length)blockers.push({table:name,reason:'immutable_row_changed',keys:rows[name].changed.slice(0,20)});
 if(evidence.removed.length)blockers.push({table:'sourceObservations',reason:'evidence_removed_since_baseline',keys:evidence.removed.slice(0,20)});
 if(evidence.promotionMismatch.length)blockers.push({table:'sourceObservations',reason:'promotion_mismatch',keys:evidence.promotionMismatch.slice(0,20)});
 if(evidence.immutableChanged.length)blockers.push({table:'sourceObservations',reason:'immutable_payload_changed',keys:evidence.immutableChanged.slice(0,20)});
 if(evidence.attributionChanged.length)blockers.push({table:'sourceObservations',reason:'attribution_changed',keys:evidence.attributionChanged.slice(0,20)});
 if(evidenceLost.length)blockers.push({table:'evidence',reason:'superseded_without_evidence',keys:evidenceLost.slice(0,20)});
 const summary=Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,{unchanged:v.unchanged,added:v.added.length,changed:v.changed.length,regressed:v.regressed.length,removed:v.removed.length,immutableChanged:v.immutableChanged.length}]));
 summary.sourceObservations={unchanged:evidence.unchanged,added:evidence.added.length,settled:evidence.settled.length,promoted:evidence.promoted.length,removed:evidence.removed.length,promotionMismatch:evidence.promotionMismatch.length,immutableChanged:evidence.immutableChanged.length,attributionChanged:evidence.attributionChanged.length};
 const delta={tool:'personal-baseline-delta',version:2,readOnly:true,liveExecution:false,basePlanDigest,nextPlanDigest:nextPlan.digest,
  manifests:{base:baseManifest,next:nextPlan.manifestId},rows:summary,detail:{...rows,sourceObservations:evidence},blockers,safeForCatchUp:blockers.length===0,...extra};
 delta.digest=await sectionDigest(delta);
 return delta;
}
