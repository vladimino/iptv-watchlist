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
// ignored by the readback comparison, as are the status fields a later admission outcome may legitimately settle on an open
// source observation (`status`, `reason`, `film_id`).
//
// Not imported here: duplicates (collapsed, counted), excluded observations (accounted with their reason in the plan, kept in the
// frozen bundle), Diary viewings (Stage B) and Watchlist listing evidence (AIR-901). Stages B and C and the authority markers are untouched.
import {canonicalJson,sectionDigest} from './personal-baseline.js';
import {compareObservations} from './personal-facts.js';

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

const GUARD_SQL="UPDATE personal_guard SET ok=CASE WHEN NOT EXISTS (SELECT 1 FROM personal_stage WHERE stage='A' AND (state<>'closed' OR flip_generation IS NOT NULL)) THEN 1 ELSE 0 END WHERE id=1";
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
// A source observation row: the immutable evidence is compared on readback; `status`, `reason` and `film_id` are the fields a later
// admission outcome (ADR 0241 S9/S10) settles, so a legitimately settled row is still "applied".
const observationItem=(o,manifestId)=>({table:'personal_source_observation',key:{source_key:o.sourceKey,kind:o.kind,observation_id:o.observationId},
 expect:{claimed_scheme:o.claimedScheme,claimed_value:o.claimedValue,manifest_id:manifestId,value:col(o.kind,o.value),observed_at:o.observedAt,source:o.source,source_ref:o.sourceRef??null,ingested_at:o.ingestedAt??null},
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

// ---- package build ----
export async function buildImportPackage(plan,{at,chunkStatements=DEFAULT_CHUNK_STATEMENTS,manifestDigest=null}={}){
 await verifyPlan(plan);
 if(typeof at!=='string'||!ISO.test(at)||Number.isNaN(Date.parse(at)))throw refuse('invalid_at','an ISO instant is required (it is part of the package digest)');
 if(!Number.isInteger(chunkStatements)||chunkStatements<6||chunkStatements>MAX_CHUNK_STATEMENTS)throw refuse('invalid_chunk_size',`6..${MAX_CHUNK_STATEMENTS}`);
 if(manifestDigest!==null&&!/^[0-9a-f]{64}$/.test(manifestDigest))throw refuse('invalid_manifest_digest');
 const manifestId=plan.manifestId;

 // Units never split across batches: a Film's facts come with its floors, in the order the floor trigger needs (fact first).
 const floorsByKey=new Map(plan.plannedFloors.map(f=>[f.filmId+'|'+f.kind,f]));
 const factUnits=[];
 const usedFloors=new Set();
 for(const f of plan.plannedFacts){ // sorted by (film, kind) by the planner
  const unit=[factItem(f)];
  const floor=floorsByKey.get(f.filmId+'|'+f.kind);
  if(floor){unit.push(floorItem(floor));usedFloors.add(f.filmId+'|'+f.kind);}
  factUnits.push(unit);
 }
 if(usedFloors.size!==floorsByKey.size)throw refuse('plan_invalid','floor without a planned fact');
 const sections=[
  ['facts',factUnits],
  ['history',plan.plannedHistory.map(h=>[historyItem(h)])],
  ['source_observations',[...openEvidence(plan),...settledEvidence(plan)].sort((a,b)=>text(a.sourceKey,b.sourceKey)||text(a.kind,b.kind)||text(a.observationId,b.observationId)).map(o=>[observationItem(o,manifestId)])],
  ['lineage',plan.lineage.map(l=>[lineageItem(l)])],
 ];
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
 pkg.packageDigest=await sectionDigest({version:IMPORT_PACKAGE_VERSION,planDigest:pkg.planDigest,manifestId,manifestDigest,at,chunkStatements,chunks:built.map(c=>({no:c.no,kind:c.kind,digest:c.digest}))});
 return pkg;
}
export async function verifyPackage(pkg,plan=null){
 if(!pkg||pkg.tool!=='personal-baseline-import'||pkg.createOnly!==true)throw refuse('package_invalid');
 for(const chunk of pkg.chunks){
  const {digest,...body}=chunk;
  if(await sectionDigest(body)!==digest)throw refuse('chunk_digest_mismatch',String(chunk.no));
  if(!CHUNK_KINDS.includes(chunk.kind)||chunk.statements[0]?.[0]!==GUARD_SQL)throw refuse('package_invalid','chunk '+chunk.no);
  for(const [sql] of chunk.statements.slice(1))if(!/^INSERT INTO personal_(fact|floor|rating_history|source_observation|lineage) /.test(sql))throw refuse('package_invalid','non create-only statement in chunk '+chunk.no);
 }
 const expected=await sectionDigest({version:pkg.version,planDigest:pkg.planDigest,manifestId:pkg.manifestId,manifestDigest:pkg.manifestDigest,at:pkg.at,chunkStatements:pkg.chunkStatements,chunks:pkg.chunks.map(c=>({no:c.no,kind:c.kind,digest:c.digest}))});
 if(expected!==pkg.packageDigest)throw refuse('package_digest_mismatch');
 if(plan){await verifyPlan(plan);if(plan.digest!==pkg.planDigest)throw refuse('package_plan_mismatch');}
 return true;
}

// ---- readback classification (the receipt of a chunk is its rows) ----
const same=(a,b)=>(a===null||a===undefined?null:a)===(b===null||b===undefined?null:b);
const selectFor=item=>{
 const cols=Object.keys(item.expect),keys=Object.keys(item.key);
 return ['SELECT '+cols.join(',')+' FROM '+item.table+' WHERE '+keys.map(k=>k+'=?').join(' AND '),keys.map(k=>item.key[k])];
};
export async function classifyChunk(db,chunk){
 const out=await db.batch(chunk.items.map(item=>{const [sql,params]=selectFor(item);return db.prepare(sql).bind(...params);}));
 let present=0,absent=0;const conflicts=[];
 chunk.items.forEach((item,i)=>{
  const row=out[i]?.results?.[0]??null;
  if(!row){absent++;return;}
  const different=Object.keys(item.expect).filter(c=>!same(row[c],item.expect[c]));
  if(different.length)conflicts.push({table:item.table,key:item.key,columns:different});else present++;
 });
 const state=conflicts.length?'conflict':present===chunk.items.length?'applied':absent===chunk.items.length?'absent':'partial';
 return {state,present,absent,conflicts};
}
async function missingFilms(db,chunk){
 const ids=[...new Set(chunk.items.flatMap(i=>[i.key.film_id,i.expect.film_id,i.expect.origin_film_id]).filter(Boolean))];
 if(!ids.length)return [];
 const rows=(await db.prepare('SELECT id FROM film WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all()).results||[];
 const have=new Set(rows.map(r=>r.id));
 return ids.filter(id=>!have.has(id)).sort(text);
}
// Runs ONE chunk. Readback first (an applied chunk is a no-op), then one atomic batch; a failed or lost batch is classified by a
// readback and never retried here. A caller sequences chunks in order and stops on any thrown refusal (stop on mismatch).
export async function runImportChunk(db,chunk){
 const {digest,...body}=chunk;
 if(await sectionDigest(body)!==digest)throw refuse('chunk_digest_mismatch',String(chunk.no));
 const before=await classifyChunk(db,chunk);
 if(before.state==='applied')return {chunk:chunk.no,digest,outcome:'already_applied',rows:chunk.items.length};
 if(before.state!=='absent')throw refuse('chunk_'+before.state,JSON.stringify({chunk:chunk.no,present:before.present,absent:before.absent,conflicts:before.conflicts.slice(0,5)}));
 const missing=await missingFilms(db,chunk);
 if(missing.length)throw refuse('film_missing',missing.slice(0,5).join(','));
 let failure=null;
 try{await db.batch(chunk.statements.map(([sql,params])=>db.prepare(sql).bind(...params)));}catch(error){failure=error;}
 const after=await classifyChunk(db,chunk);
 if(after.state==='applied')return {chunk:chunk.no,digest,outcome:failure?'applied_after_error':'applied',rows:chunk.items.length};
 if(failure&&after.state==='absent')throw refuse('chunk_failed',String(failure?.cause?.message??failure?.message??failure));
 throw refuse('chunk_'+after.state,JSON.stringify({chunk:chunk.no,present:after.present,absent:after.absent,conflicts:after.conflicts.slice(0,5)}));
}

// Whole-package readback for the post-import accounting: every chunk must read `applied`; returns counts per table.
export async function verifyImported(db,pkg){
 const counts={};let applied=0;const bad=[];
 for(const chunk of pkg.chunks){
  const state=await classifyChunk(db,chunk);
  if(state.state==='applied'){applied++;for(const item of chunk.items)counts[item.table]=(counts[item.table]||0)+1;}
  else bad.push({chunk:chunk.no,state:state.state,present:state.present,absent:state.absent});
 }
 return {complete:bad.length===0,chunks:pkg.chunks.length,applied,counts,bad};
}

// ---- delta planning (G3 input): baseline plan -> later frozen plan, classified per keyed row; plans and applies nothing ----
const keyed=(list,keyOf)=>new Map(list.map(x=>[keyOf(x),x]));
const obsOf=f=>({value:f.value,observedAt:f.observedAt,source:f.source,sourceRef:f.sourceRef??null,observationId:f.observationId,effectiveOn:f.effectiveOn??null,...(f.ingestedAt?{ingestedAt:f.ingestedAt}:{})});
function diffRows(base,next,keyOf,{ordered=null}={}){
 const a=keyed(base,keyOf),b=keyed(next,keyOf);
 const out={unchanged:0,added:[],changed:[],regressed:[],removed:[]};
 for(const [key,row] of b){
  const old=a.get(key);
  if(!old){out.added.push(key);continue;}
  if(canonicalJson(old)===canonicalJson(row)){out.unchanged++;continue;}
  if(ordered&&ordered(old,row)>0){out.regressed.push(key);continue;}
  out.changed.push(key);
 }
 for(const key of a.keys())if(!b.has(key))out.removed.push(key);
 for(const k of ['added','changed','regressed','removed'])out[k].sort(text);
 return out;
}
// Safe to hand to G3 only when nothing already imported disappeared or moved backwards and no append-only or identity row changed.
export async function planBaselineDelta(basePlan,nextPlan){
 await verifyPlan(basePlan);await verifyPlan(nextPlan);
 const rows={
  facts:diffRows(basePlan.plannedFacts,nextPlan.plannedFacts,f=>f.filmId+'|'+f.kind,{ordered:(o,n)=>o.observationId!==n.observationId&&compareObservations(obsOf(n),obsOf(o))<0?1:0}),
  floors:diffRows(basePlan.plannedFloors,nextPlan.plannedFloors,f=>f.filmId+'|'+f.kind,{ordered:(o,n)=>o.observationId!==n.observationId&&compareObservations(obsOf(n),obsOf(o))<0?1:0}),
  history:diffRows(basePlan.plannedHistory,nextPlan.plannedHistory,h=>h.eventId),
  sourceObservations:diffRows(basePlan.sourceObservations,nextPlan.sourceObservations,o=>o.sourceKey+'|'+o.kind+'|'+o.observationId),
  // the manifest id is the freeze's provenance, not the row's content: a later freeze names itself
  lineage:diffRows(basePlan.lineage.map(l=>({legacyKey:l.legacyKey,filmId:l.filmId})),nextPlan.lineage.map(l=>({legacyKey:l.legacyKey,filmId:l.filmId})),l=>l.legacyKey),
 };
 const blockers=[];
 // A source observation that left the open set because a later freeze attributes it is a legitimate settlement, not a removal.
 const nextAttributed=new Set(nextPlan.dispositions.filter(d=>d.disposition==='attributed').map(d=>d.sourceKey+'|'+d.kind+'|'+d.observationId));
 const settled=rows.sourceObservations.removed.filter(k=>nextAttributed.has(k));
 rows.sourceObservations.removed=rows.sourceObservations.removed.filter(k=>!nextAttributed.has(k));
 rows.sourceObservations.settled=settled;
 for(const [name,d] of Object.entries(rows)){
  if(d.removed.length)blockers.push({table:name,reason:'removed_since_baseline',keys:d.removed.slice(0,20)});
  if(d.regressed.length)blockers.push({table:name,reason:'moved_backwards',keys:d.regressed.slice(0,20)});
 }
 for(const name of ['history','lineage'])if(rows[name].changed.length)blockers.push({table:name,reason:'immutable_row_changed',keys:rows[name].changed.slice(0,20)});
 const delta={tool:'personal-baseline-delta',version:1,readOnly:true,liveExecution:false,basePlanDigest:basePlan.digest,nextPlanDigest:nextPlan.digest,
  manifests:{base:basePlan.manifestId,next:nextPlan.manifestId},rows:Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,{unchanged:v.unchanged,added:v.added.length,changed:v.changed.length,regressed:v.regressed.length,removed:v.removed.length,...(v.settled?{settled:v.settled.length}:{})}])),
  detail:rows,blockers,safeForCatchUp:blockers.length===0};
 delta.digest=await sectionDigest(delta);
 return delta;
}
