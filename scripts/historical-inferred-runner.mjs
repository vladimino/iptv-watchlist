#!/usr/bin/env node
// ADR 0255 / AIR-930: the OPERATOR contract of the `historical_inferred_v1` claims for the later H2 (dry run) and H3 (owner-gated apply) STAGES of AIR-930. DORMANT: merging H1 authorizes NOTHING. H1 never runs it on production; the H3 GO is a separate
// owner decision (not AIR-902's and not H1's). It calls no upstream and embeds no credential: the production binding is the existing strict, bounded, write-tracked D1 REST binding of scripts/letterboxd-claim-historical-production.mjs
// (`--binding production`, the owner's authorized session credentials per the iptv-credentials convention), or a module exporting `createEnv()` for an offline rehearsal.
//
// ONE IMMUTABLE MANIFEST, MANY BOUNDED INVOCATIONS (review P1.2). `build` (H2, read only) plans the whole sealed freeze, selects the `pass` items and writes ONE private manifest: the stable per-item key, the exact item pins (Film, basis, evidence
// key, source root, the two source-document etags and their record key, the Film revision and facts digest), the rule digest, the executable SHA, the authority pins and the freeze digest/cutoff. Its digest is what the owner approves. `execute` (H3)
// never re-selects: it re-verifies the manifest digest, the rule, the executable and the live authority pins, then walks the SAME manifest in order. For each item it first reads the EXACT state (this rule's claim with this evidence key, the accepted row
// in force, an applied receipt): `done` items are counted and never written again; an item that is not done is re-planned and must equal its approved pins exactly (any difference is `drift`, a STOP with zero writes for it) and is written through the
// one fenced unit. At most --limit (default and maximum 12) items are WRITTEN per invocation; the run is resumable under the original approval because completed items are recognized by their exact state, not by a plan that changed. STOP at the first
// drift, refusal or unknown outcome. The accounting always sums to the manifest total: done, written now, pending, unknown, drift. Aggregate output only (counts, digests); the per-item detail goes to the private `--detail-out` file (mode 0600).
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {HISTORICAL_INFERRED_ORIGIN,IMMUTABLE_PINS,HISTORICAL_RUN_CAP,validFreshPins,applyHistoricalInferredClaim,normalizePin,pairKeyOf,planHistoricalInferredClaim,pinsOf,readExactItem,ruleDigest,sealFreeze} from '../src/historical-inferred-claim.js';
import {normTitle} from '../src/letterboxd-match.js';
import {readYearWitness} from '../src/historical-inferred-ledger.js';
import {readAuthority,database,many,one} from '../src/film-person-authority.js';
import {readSchemaScope,schemaScopeHolds} from '../src/schema-scope.js';
import {fenced} from '../src/canonical-mutations.js';
import {abandonOrphanReceipt,digestOf} from '../src/canonical-receipts.js';
import {producerRequestId} from '../src/canonical-producer-adapters.js';
import {FILM_EXTERNAL_IDS_OPERATION} from '../src/canonical-film-external-ids-producer.js';

const HEX64=/^[0-9a-f]{64}$/;
const SHA=/^[0-9a-f]{40}$/;
const tally=(list,key)=>{const out={};for(const item of list){const k=key(item);out[k]=(out[k]||0)+1;}return Object.fromEntries(Object.entries(out).sort());};
const AUTHORITY=['filmPersonGeneration','schemaVersion','ownerReviewGeneration','ownerReviewWrites'];
const authorityOk=value=>!!value&&typeof value==='object'&&AUTHORITY.every(name=>name==='ownerReviewWrites'?typeof value[name]==='string':Number.isInteger(value[name]));

// The COMPLETE candidate index over the catalog the Worker owns: every Film with that stored year, by normalized original title (one bounded read per distinct year, cached). Only a complete answer proves uniqueness.
export function catalogCandidates(env){
 const cache=new Map();
 return async({name,year})=>{
  if(!cache.has(year)){
   // the witness is read FIRST: a Film arriving afterwards makes the planner's fresh witness differ (fail closed)
   const witness=await readYearWitness(database(env),year);
   const rows=await many(database(env),"SELECT e.value AS tmdb,f.original_title AS title FROM film f JOIN film_metadata m ON m.film_id=f.id JOIN film_external_id e ON e.film_id=f.id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 WHERE m.year=?",[year]);
   cache.set(year,{witness,rows:rows.filter(row=>typeof row.title==='string'&&normTitle(row.title)).map(row=>({tmdb:String(row.tmdb),title:normTitle(row.title)}))});
  }
  const hit=cache.get(year);
  return {complete:true,witness:hit.witness,ids:hit.rows.filter(row=>row.title===name).map(row=>row.tmdb)};
 };
}


// The FULL authority pins read from the live stores (not echoed from the CLI): Film/Person generation, schema contract version, owner-review generation and writes.
export async function liveAuthorityPins(env){
 const db=database(env);
 const row=await one(db,"SELECT (SELECT generation FROM film_person_authority WHERE id=1) AS fp,(SELECT version FROM schema_contract WHERE id=1) AS sv,(SELECT generation FROM owner_review_authority WHERE id=1) AS og,(SELECT writes FROM owner_review_authority WHERE id=1) AS ow");
 return row?{filmPersonGeneration:Number(row.fp),schemaVersion:Number(row.sv),ownerReviewGeneration:Number(row.og),ownerReviewWrites:String(row.ow)}:null;
}
const samePinSet=(a,b)=>!!a&&!!b&&AUTHORITY.every(name=>a[name]===b[name]);
// AIR-930: an authority pin set that carries a `schemaScope` replaces the exact global schema version by (a) a version FLOOR and (b) the exact footprint of the schema objects this operation reads and writes (see src/schema-scope.js). Every other pin stays exact.
// Without `schemaScope` this is exactly `samePinSet`.
export async function authorityHolds(env,pinned){
 const live=await liveAuthorityPins(env);
 if(!pinned||!pinned.schemaScope)return samePinSet(live,pinned);
 if(!live||AUTHORITY.some(name=>name!=='schemaVersion'&&live[name]!==pinned[name])||!(live.schemaVersion>=pinned.schemaVersion))return false;
 return (await schemaScopeHolds(env,pinned.schemaScope)).holds;
}

const itemKeyOf=(lid,tmdb)=>digestOf({v:1,lid,tmdb});
export const manifestDigestOf=m=>digestOf({v:1,rule:m.rule,executable:m.executable,authority:m.authority,freezeDigest:m.freezeDigest,frozenAt:m.frozenAt,...(m.attempt!==undefined?{attempt:m.attempt}:{}),items:m.items.map(item=>({key:item.key,pins:item.pins}))});

// H2 (read only). -> {manifest (PRIVATE), aggregate}. The manifest holds ids and must stay outside GitHub; the aggregate holds counts and digests only.
export async function buildManifest(env,{freeze,pin,candidates,executable,actualExecutable,authority,excluded=[]}={}){
 if(!SHA.test(String(executable)))return {refused:'executable_invalid'};
 if(actualExecutable!==executable)return {refused:'executable_mismatch'};
 if(!authorityOk(authority))return {refused:'authority_pins_invalid'};
 const pinned=await normalizePin(pin,freeze);
 if(!pinned.ok)return {refused:pinned.reason};
 const live=await readAuthority(env);
 if(live.state!=='open'||!await authorityHolds(env,authority))return {refused:'authority_pin_mismatch'};
 const plans=[],items=[],dispositions=[];
 for(const [,entry] of [...freeze.entries].sort((a,b)=>a[0]<b[0]?-1:1)){
  const plan=await planHistoricalInferredClaim(env,{pair:{letterboxd:entry.letterboxd,tmdb:entry.tmdb},freeze,pin,candidates});
  plans.push(plan);
  dispositions.push({key:await itemKeyOf(entry.letterboxd,entry.tmdb),verdict:plan.verdict,reason:plan.reason,already:!!plan.already,basis:plan.basis??null,selected:plan.verdict==='pass'&&!plan.already});
  if(plan.verdict==='pass'&&!plan.already)items.push({key:await itemKeyOf(entry.letterboxd,entry.tmdb),lid:entry.letterboxd,tmdb:entry.tmdb,pins:pinsOf(plan)});
 }
 // pairs the bundle extraction left out (failed attempt, conflicting marks): accounted per pair, never selected
 for(const item of excluded)dispositions.push({key:await itemKeyOf(item.letterboxd,item.tmdb),verdict:item.verdict,reason:'excluded:'+item.reason,already:false,basis:null,selected:false});
 items.sort((a,b)=>a.key<b.key?-1:1);
 const manifest={v:1,rule:await ruleDigest(),executable,authority,freezeDigest:pinned.pin.freezeDigest,frozenAt:pinned.pin.frozenAt,items};
 manifest.digest=await manifestDigestOf(manifest);
 // PRIVATE per-pair H2 dispositions, selected or not (outside the digest: the approval pins the selected items; the dispositions are the evidence of what was left out and why).
 manifest.dispositions=dispositions.sort((a,b)=>a.key<b.key?-1:1);
 return {manifest,aggregate:{state:'dry_run',writes:0,freezeCount:freeze.count,manifestDigest:manifest.digest,ruleDigest:manifest.rule,freezeDigest:manifest.freezeDigest,selected:items.length,already:plans.filter(p=>p.already).length,
  excluded:excluded.length,excludedReasons:tally(excluded,item=>item.reason),verdicts:tally(plans,p=>p.verdict),reasons:tally(plans,p=>p.reason),bases:tally(items,item=>item.pins.basis),runCap:HISTORICAL_RUN_CAP}};
}

const validManifest=async m=>!!m&&m.v===1&&(m.attempt===undefined||(Number.isInteger(m.attempt)&&m.attempt>=1))&&HEX64.test(String(m.digest))&&Array.isArray(m.items)&&m.digest===await manifestDigestOf(m)&&m.items.every(item=>HEX64.test(item.key));
// H3. ONE bounded invocation over the SAME approved manifest, resumable from a manifest-bound private PROGRESS record (AIR-930 operational fix: the cost of an invocation is bounded by its own write budget, never by the cohort). The items are processed in
// manifest order, strictly one after another, so the progress is a PREFIX: `done` items are confirmed by their strict readback and are never read again. -> {state:'complete'|'partial'|'stopped'|'refused', total, done, writtenNow, pending, unknown, drift, stopped,
// remaining, detail}. `partial` = a healthy invocation that reached its write budget (run it again); `stopped` = a terminal STOP (drift, unknown, unreadable, rate limit): nothing continues until it is understood. `done` counts items whose exact state is
// verified; the accounting always sums to the total (done + unknown + drift + pending). `limit` bounds the items WRITTEN in this invocation only.
//
// `progress` = {load(): record|null, save(record)} (the CLI keeps it in a private 0600 file outside the repository; it is NOT a store and is never read by the Worker). The record is {v:1, manifestDigest, executable, rule, done, inFlight}. `inFlight` is the key of
// the item whose write was started and whose readback is not yet confirmed; it is saved BEFORE the write and the checkpoint advances ONLY after the strict readback confirms the item. A resume reconciles the in-flight item exactly (one read): confirmed -> the
// checkpoint advances; not confirmed -> it is met again by the ordinary path, where the stable operation id and `noReplay` refuse an unsettled receipt (STOP, never a blind retry). The last confirmed item is re-read once per invocation so a progress file that
// disagrees with the store stops the run. Nothing here caches a write-time fence: each written item is freshly planned, compared with its approved pins, guarded atomically and read back.
const PROGRESS_V=1;
// Admission of the WHOLE cohort for a witness mode, pure and local (no store read): an unknown mode, or in `fresh` any item without complete, well-formed persisted_basis pins, refuses the entire manifest before any item is read, checkpointed or written.
export const witnessAdmission=(manifest,witnesses)=>{
 if(witnesses!=='pinned'&&witnesses!=='fresh')return 'witness_mode_invalid';
 if(witnesses==='fresh'&&!(Array.isArray(manifest?.items)&&manifest.items.length>0&&manifest.items.every(item=>validFreshPins(item?.pins))))return 'witness_mode_not_applicable';
 return null;
};
const reasonOf=error=>(error?.details?.status===429||error?.cause?.details?.status===429||/too many requests|rate limit/i.test(String(error?.cause?.message??error?.message??'')))?'rate_limited':String(error?.code||'error');
export async function executeManifest(env,{manifest,freeze,pin,candidates,expectedDigest,confirmGo=false,requestId=null,executable,limit=HISTORICAL_RUN_CAP,now,actualExecutable,progress=null,halted=null,witnesses='pinned'}={}){
 const refuse=reason=>({state:'refused',reason,writes:0});
 if(!confirmGo||typeof requestId!=='string'||!requestId.trim())return refuse('apply_gate_missing');
 if(!progress||typeof progress.load!=='function'||typeof progress.save!=='function')return refuse('progress_required');
 if(!await validManifest(manifest))return refuse('manifest_invalid');
 if(expectedDigest!==manifest.digest)return refuse('manifest_pin_mismatch');
 // AIR-930 owner-approved contract: `fresh` witnesses (the Film revision, title/year digest and the two document ETags are diagnostics, not approval pins) exist ONLY for persisted_basis items without a year witness. The mode is bound to this approved manifest
 // and executable, is part of the private progress record and can never change on a resume.
 {const reason=witnessAdmission(manifest,witnesses);if(reason)return refuse(reason);}
 if(manifest.rule!==await ruleDigest())return refuse('rule_pin_mismatch');
 if(executable!==manifest.executable||actualExecutable!==manifest.executable)return refuse('executable_mismatch');
 const pinned=await normalizePin(pin,freeze);
 if(!pinned.ok||pinned.pin.freezeDigest!==manifest.freezeDigest||pinned.pin.frozenAt!==manifest.frozenAt)return refuse('freeze_pin_mismatch');
 if(!Number.isInteger(limit)||limit<1||limit>HISTORICAL_RUN_CAP)return refuse('limit_invalid');
 const live=await readAuthority(env);
 if(live.state!=='open'||!await authorityHolds(env,manifest.authority))return refuse('authority_pin_mismatch');
 const total=manifest.items.length;
 let state;
 try{state=await progress.load();}catch{return refuse('progress_unreadable');}
 if(state==null)state={v:PROGRESS_V,manifestDigest:manifest.digest,executable:manifest.executable,rule:manifest.rule,witnesses,done:0,inFlight:null};
 if(!state||state.v!==PROGRESS_V||state.manifestDigest!==manifest.digest||state.executable!==manifest.executable||state.rule!==manifest.rule||(state.witnesses??'pinned')!==witnesses)return refuse('progress_mismatch');
 if(!Number.isInteger(state.done)||state.done<0||state.done>total||(state.inFlight!==null&&(typeof state.inFlight!=='string'||state.done>=total||manifest.items[state.done].key!==state.inFlight)))return refuse('progress_corrupt');
 const out={state:'partial',total,done:state.done,witnesses,witnessMoved:{items:0,fields:{}},writtenNow:0,pending:0,unknown:0,drift:0,stopped:null};
 const detail=[];
 let stop=false,budget=limit,checkpointBroken=false,at=null,unconfirmed=null,lastKey=null;
 const eventOf=item=>'historical-inferred:'+manifest.digest.slice(0,24)+':'+item.key.slice(0,24);
 const read=async item=>{try{return await readExactItem(env,{lid:item.lid,tmdb:item.tmdb,filmId:item.pins.filmId,evidenceKey:item.pins.evidenceKey});}catch(error){return {done:false,unreadable:reasonOf(error)};}};
 // AIR-930: a stop whose cause is an incompatible RELEVANT schema (scoped contract only) is typed, so it is never mistaken for a transport unknown. A read-only check, made only after a failure.
 const schemaReason=async reason=>{const scope=manifest.authority.schemaScope;if(!scope)return reason;try{return (await schemaScopeHolds(env,scope)).holds?reason:'schema_scope_incompatible';}catch{return reason;}};
 const stopAt=(item,reason,kind)=>{if(kind==='unknown')out.unknown++;else out.drift++;out.stopped={key:item.key,reason,state:kind};stop=true;detail.push({key:item.key,outcome:kind,reason});};
 // The in-memory state moves ONLY after the save succeeded: `state` is always the last DURABLE checkpoint, never a proposed one, so a failed save is attributed to the exact item and never counts the unsaved prefix as confirmed.
 const checkpoint=async(done,inFlight)=>{await progress.save({v:PROGRESS_V,manifestDigest:manifest.digest,executable:manifest.executable,rule:manifest.rule,witnesses,done,inFlight,...(state.lineage?{lineage:state.lineage}:{})});state.done=done;state.inFlight=inFlight;};
 // `halted()` is the transport-level signal of the production binding (an HTTP 429 or an unresolved write uncertainty): it ends the run AFTER the current item is settled and checkpointed; no further cohort item is started.
 const haltReason=()=>{try{return halted?halted()||null:null;}catch{return 'halt_check_failed';}};
 try{
  // 1. the last confirmed item must still read back (a progress file that disagrees with the store is a STOP, never trusted)
  if(state.done>0){
   const last=manifest.items[state.done-1],back=await read(last);lastKey=last.key;
   if(!back.done){stopAt(last,back.unreadable||'checkpoint_not_confirmed','unknown');checkpointBroken=true;}
  }
  // 2. an item whose write was started but not confirmed is reconciled exactly before anything else
  if(!stop&&state.inFlight!==null){
   const item=manifest.items[state.done],back=await read(item);at=item;lastKey=item.key;
   if(back.done){unconfirmed=item.key;await checkpoint(state.done+1,null);unconfirmed=null;detail.push({key:item.key,outcome:'done',recovered:true});}
   else if(back.unreadable)stopAt(item,back.unreadable,'unknown');
  }
  // 3. the next items, one after another, until the write budget or the first STOP
  while(!stop&&budget>0&&state.done<total){
   const item=manifest.items[state.done];at=item;
   // the stop is attributed to the item that ENCOUNTERED the signal (the last one touched), never to the next one
   const halt=haltReason();
   if(halt){out.stopped={key:lastKey,reason:halt,state:'halted'};stop=true;detail.push({key:lastKey,outcome:'halted',reason:halt});break;}
   lastKey=item.key;
   const before=await read(item);
   if(before.unreadable){stopAt(item,before.unreadable,'unknown');break;}
   if(before.done){unconfirmed=item.key;await checkpoint(state.done+1,null);unconfirmed=null;detail.push({key:item.key,outcome:'done'});continue;}
   await checkpoint(state.done,item.key);
   let result;
   try{
    result=await applyHistoricalInferredClaim(env,{event:eventOf(item),pair:{letterboxd:item.lid,tmdb:item.tmdb},freeze,pin,candidates,now,approvedPins:manifest.authority,expect:item.pins,noReplay:true,witnesses});
   }catch(error){stopAt(item,haltReason()||await schemaReason(reasonOf(error)),'unknown');break;}
   // aggregate-only diagnostic: WHICH witness fields moved since H2 (names and counts, no values)
   if(Array.isArray(result.witnessMoved)&&result.witnessMoved.length){out.witnessMoved.items++;for(const field of result.witnessMoved)out.witnessMoved.fields[field]=(out.witnessMoved.fields[field]||0)+1;}
   const reread=await read(item);
   if(reread.done){
    // the item IS committed and read back; until its checkpoint is durable it is reported as committed-but-checkpoint-unconfirmed
    unconfirmed=item.key;const wrote=result.state==='written';if(wrote){out.writtenNow++;budget--;}
    await checkpoint(state.done+1,null);unconfirmed=null;
    detail.push(wrote?{key:item.key,outcome:'written'}:{key:item.key,outcome:'done',recovered:true});
    continue;
   }
   if(result.state==='written'||result.state==='unknown'||result.state==='deferred'||reread.unreadable)stopAt(item,await schemaReason(reread.unreadable||result.reason||result.outcomeState||'readback_not_confirmed'),'unknown');
   else{await checkpoint(state.done,null);stopAt(item,await schemaReason(result.reason||'drift'),'drift');}
  }
 if(!stop&&!out.stopped){
  // the loop may end on the last item or the write budget without another turn: the latch is tested before any successful or partial terminal status
  const halt=haltReason();
  if(halt){out.stopped={key:lastKey,reason:halt,state:'halted'};detail.push({key:lastKey,outcome:'halted',reason:halt});}
 }
 }catch(error){
  // the progress record itself could not be saved: nothing after it is attempted
  if(!out.stopped)stopAt(at??manifest.items[Math.min(state.done,total-1)],'progress_unwritable','unknown');
  if(unconfirmed){out.committedUnconfirmed=1;detail.push({key:unconfirmed,outcome:'committed_checkpoint_unconfirmed'});}
 }
 out.done=checkpointBroken?state.done-1:state.done;
 out.committedUnconfirmed=out.committedUnconfirmed??0;
 out.pending=total-out.done-out.unknown-out.drift;
 out.remaining=total-out.done;
 out.state=out.stopped?'stopped':(out.remaining===0?'complete':'partial');
 return {...out,detail};
}

// The one FINAL independent full-cohort readback (read only, once, after `complete`): every approved item is read back exactly through the strict binding. -> {state:'verified'|'incomplete'|'refused', total, verified, notDone, unreadable}.
export async function verifyManifest(env,{manifest,expectedDigest}={}){
 if(!await validManifest(manifest))return {state:'refused',reason:'manifest_invalid'};
 if(expectedDigest!==manifest.digest)return {state:'refused',reason:'manifest_pin_mismatch'};
 const out={state:'incomplete',total:manifest.items.length,verified:0,notDone:0,unreadable:0,unexamined:0,firstProblem:null};
 let examined=0;
 for(const item of manifest.items){
  examined++;
  let back;
  try{back=await readExactItem(env,{lid:item.lid,tmdb:item.tmdb,filmId:item.pins.filmId,evidenceKey:item.pins.evidenceKey});}catch(error){back={done:false,unreadable:reasonOf(error)};}
  if(back.done)out.verified++;else{if(back.unreadable)out.unreadable++;else out.notDone++;out.firstProblem=out.firstProblem||{key:item.key,reason:back.unreadable||back.reason||'not_done'};if(back.unreadable)break;}
 }
 out.unexamined=out.total-examined;
 out.state=out.verified===out.total?'verified':'incomplete';
 return out;
}

// OFFLINE (no store read): the approved H2 manifest re-issued for a new executable SHA. The items, their pins, the rule, the authority pins and the freeze are COPIED unchanged; only `executable` and the derived manifest digest change. The equality of the
// item/pin set is proven (`itemsDigest` of both sides) and the original digest is kept as `rebasedFrom` (outside the digest, like the dispositions). It is not a new selection and re-pins nothing.
export async function rebaseManifest(manifest,{executable,attempt}={}){
 if(!SHA.test(String(executable)))return {refused:'executable_invalid'};
 if(!await validManifest(manifest))return {refused:'manifest_invalid'};
 // AIR-930: a separately approved NEW ATTEMPT IDENTITY for the same executable. `attempt` is part of the digest (only when present, so every existing digest is unchanged), hence of every item's event and request id, and it must be strictly newer.
 if(attempt!==undefined&&(!Number.isInteger(attempt)||attempt<1))return {refused:'attempt_invalid'};
 if(attempt!==undefined&&attempt<=(manifest.attempt||0))return {refused:'attempt_not_newer'};
 const nextAttempt=attempt===undefined?manifest.attempt:attempt;
 if(executable===manifest.executable&&nextAttempt===manifest.attempt)return {refused:'executable_unchanged'};
 const next={...manifest,executable};
 delete next.rebasedFrom;delete next.attempt;
 if(nextAttempt!==undefined)next.attempt=nextAttempt;
 next.digest=await manifestDigestOf(next);
 next.rebasedFrom=manifest.digest;
 const itemsOf=m=>digestOf({v:1,items:m.items.map(item=>({key:item.key,pins:item.pins}))});
 const same=await itemsOf(manifest)===await itemsOf(next)&&next.rule===manifest.rule&&next.freezeDigest===manifest.freezeDigest&&next.frozenAt===manifest.frozenAt&&canonical(next.authority)===canonical(manifest.authority)&&next.items.length===manifest.items.length;
 if(!same)return {refused:'rebase_not_equal'};
 return {manifest:next,aggregate:{state:'rebased',writes:0,items:next.items.length,itemsDigest:await itemsOf(next),previousManifestDigest:manifest.digest,manifestDigest:next.digest,previousExecutable:manifest.executable,executable,...(next.attempt!==undefined?{attempt:next.attempt}:{}),ruleDigest:next.rule,freezeDigest:next.freezeDigest,equalItemsAndPins:true}};
}
const canonical=value=>JSON.stringify(value,Object.keys(value).sort());
// AIR-930 (owner decision 13.12): continue the SAME approved cohort, on a NEW delivered executable, under a scoped schema compatibility contract instead of the exact global schema version. Pure and composed from the existing primitives: `rebaseManifest` re-issues the
// approved manifest for the new executable (items, pins, rule, freeze, attempt and the original authority pins copied; the old digest kept as `rebasedFrom`), then the scoped authority is added and the digest derived once more by `manifestDigestOf`. The old manifest is
// never modified and the full ordered item set is proven equal.
export async function scopeManifest(manifest,scope,{executable}={}){
 if(!await validManifest(manifest))return {refused:'manifest_invalid'};
 let checked;try{checked=fenced.schemaScopeOf(scope);}catch{return {refused:'scope_invalid'};}
 // AIR-930 re-scope: an already scoped manifest may be re-issued ONLY with a strict EXTENSION of its own approved footprint: the same tables, every approved object present and byte-identical, and at least one NEW object (a migration may add an object, never remove or alter one).
 if(manifest.authority.schemaScope!==undefined){
  const before=manifest.authority.schemaScope,keyOf=entry=>JSON.stringify(entry);
  if(JSON.stringify([...before.tables].sort())!==JSON.stringify([...checked.tables].sort()))return {refused:'scope_not_extension'};
  const now=new Set(checked.objects.map(keyOf));
  if(!before.objects.every(entry=>now.has(keyOf(entry))))return {refused:'scope_not_extension'};
  // at least ONE new object: an identical footprint needs no re-scope and is not a new approval
  if(checked.objects.length<=before.objects.length)return {refused:'scope_unchanged'};
 }
 const rebased=await rebaseManifest(manifest,{executable});
 if(rebased.refused)return {refused:rebased.refused};
 const next={...rebased.manifest,authority:{...manifest.authority,schemaScope:{tables:[...checked.tables],objects:checked.objects.map(entry=>[...entry])}}};
 delete next.scopedFrom;
 next.digest=await manifestDigestOf(next);next.scopedFrom=manifest.digest;
 const itemsOf=m=>digestOf({v:1,items:m.items.map(item=>({key:item.key,pins:item.pins}))});
 if(await itemsOf(next)!==await itemsOf(manifest)||JSON.stringify(next.items)!==JSON.stringify(manifest.items)||next.rule!==manifest.rule||next.freezeDigest!==manifest.freezeDigest||next.frozenAt!==manifest.frozenAt||next.attempt!==manifest.attempt||next.digest===manifest.digest)return {refused:'scope_not_equal'};
 return {manifest:next,aggregate:{previousManifestDigest:manifest.digest,manifestDigest:next.digest,previousExecutable:manifest.executable,executable:next.executable,items:next.items.length,itemsDigest:await itemsOf(next),schemaFloor:next.authority.schemaVersion,scopeTables:checked.tables.length,scopeObjects:checked.objects.length,equalItemsAndPins:true}};
}
// The proof and the new private progress. READ ONLY against the store. The OLD manifest and OLD private progress are validated against THEIR OWN executable and digest; the NEW executable is pinned separately to the binary actually running. The original bundle freeze and
// rule are bound to the manifest. For the item that stopped: the last confirmed item reads back; NO effect (the exact claim read must say `claim_absent`, any other reason is a partial or contradictory state; no evidence row under its key or for the Film under this rule;
// no letterboxd claim of this provenance) and NO receipt (any state, for the Film); a fresh FULL plan passes with `already=false` and equal immutable pins; the origin accounting is exact. Only then is the new progress built (done kept, no in-flight item, the whole
// lineage); an existing different new progress is refused. Everything else fails closed with zero writes.
export async function scopeContinuation(env,{oldManifest,oldProgress,newProgress,freeze,pin,candidates,executable,actualExecutable,witnesses='fresh',tables}={}){
 const refuse=(reason,extra={})=>({state:'refused',reason,writes:0,...extra});
 if(!await validManifest(oldManifest))return refuse('manifest_invalid');
 if(!SHA.test(String(executable))||actualExecutable!==executable)return refuse('executable_mismatch');
 if(executable===oldManifest.executable)return refuse('executable_unchanged');
 {const reason=witnessAdmission(oldManifest,witnesses);if(reason)return refuse(reason);}
 if(oldManifest.rule!==await ruleDigest())return refuse('rule_pin_mismatch');
 const pinned=await normalizePin(pin,freeze);
 if(!pinned.ok||pinned.pin.freezeDigest!==oldManifest.freezeDigest||pinned.pin.frozenAt!==oldManifest.frozenAt)return refuse('freeze_pin_mismatch');
 const old=await oldProgress.load();
 if(!old||old.v!==PROGRESS_V||old.manifestDigest!==oldManifest.digest||old.executable!==oldManifest.executable||old.rule!==oldManifest.rule||(old.witnesses??'pinned')!==witnesses)return refuse('progress_mismatch');
 const D=old.done,total=oldManifest.items.length;
 if(!Number.isInteger(D)||D<0||D>=total||(old.inFlight!==null&&old.inFlight!==oldManifest.items[D].key))return refuse('progress_corrupt');
 const settledBefore=old.lineage==null?[]:old.lineage.settled;
 if(!Array.isArray(settledBefore)||!settledBefore.every(id=>typeof id==='string'&&id))return refuse('progress_corrupt');
 const live=await readAuthority(env);
 if(live.state!=='open')return refuse('authority_not_open');
 const pins=await liveAuthorityPins(env);
 if(!pins||AUTHORITY.some(name=>name!=='schemaVersion'&&pins[name]!==oldManifest.authority[name])||!(pins.schemaVersion>=oldManifest.authority.schemaVersion))return refuse('authority_pin_mismatch');
 const read=entry=>readExactItem(env,{lid:entry.lid,tmdb:entry.tmdb,filmId:entry.pins.filmId,evidenceKey:entry.pins.evidenceKey}).catch(error=>({done:false,unreadable:reasonOf(error)}));
 if(D>0){const last=await read(oldManifest.items[D-1]);if(!last.done)return refuse(last.unreadable||'checkpoint_not_confirmed');}
 const item=oldManifest.items[D],back=await read(item);
 if(back.unreadable)return refuse(back.unreadable);
 if(back.done)return refuse('effect_exists');
 if(back.reason!=='claim_absent')return refuse('partial_or_contradictory_effect',{observed:String(back.reason||'unknown').slice(0,40)});
 const db=database(env),settled=new Set(settledBefore);
 // the absence of EVERY trace of the item: the accepted evidence row (by its key and by the Film under this rule), the claim of this provenance, and any receipt of the Film
 const trace=await one(db,"SELECT (SELECT COUNT(*) FROM film_identity_evidence WHERE evidence_key=? OR (film_id=? AND source_scope=?)) AS ev,(SELECT COUNT(*) FROM film_external_id WHERE scheme='letterboxd' AND value=? AND provenance_json LIKE ?) AS claim",[item.pins.evidenceKey,item.pins.filmId,'historical_inferred_v1',item.lid,'%'+item.pins.evidenceKey+'%']);
 if(Number(trace?.ev)!==0||Number(trace?.claim)!==0)return refuse('partial_effect');
 const rows=await many(db,'SELECT request_id AS requestId,state,error_class AS errorClass,target_id AS targetId FROM canonical_write_receipt WHERE origin=?',[HISTORICAL_INFERRED_ORIGIN]);
 if(rows.some(row=>row.targetId===item.pins.filmId&&!settled.has(row.requestId)))return refuse('receipt_exists');
 if(rows.filter(row=>row.state==='applied').length!==D)return refuse('accounting_mismatch');
 for(const row of rows.filter(r=>r.state!=='applied')){if(!settled.has(row.requestId)||row.state!=='abandoned'||row.errorClass!=='operator_orphan_attempt')return refuse('unresolved_receipt');}
 if(settledBefore.some(id=>!rows.some(row=>row.requestId===id)))return refuse('settled_receipt_missing');
 // a fresh FULL plan of the stopped item: it passes, nothing is stored yet, and its immutable pins are the approved ones
 let plan;
 try{plan=await planHistoricalInferredClaim(env,{pair:{letterboxd:item.lid,tmdb:item.tmdb},freeze,pin,candidates:candidates||catalogCandidates(env)});}catch(error){return refuse(reasonOf(error));}
 if(plan.verdict!=='pass'||plan.already)return refuse('plan_not_pass',{verdict:plan.verdict});
 const now=pinsOf(plan);
 if(!IMMUTABLE_PINS.every(name=>now[name]===item.pins[name]))return refuse('immutable_pin_mismatch');
 const read2=await readSchemaScope(env,tables);
 if(read2.refused)return refuse(read2.refused);
 const scoped=await scopeManifest(oldManifest,read2.scope,{executable});
 if(scoped.refused)return refuse(scoped.refused);
 const record={v:PROGRESS_V,manifestDigest:scoped.manifest.digest,executable:scoped.manifest.executable,rule:scoped.manifest.rule,witnesses,done:D,inFlight:null,...(old.lineage?{lineage:old.lineage}:{})};
 const existing=await newProgress.load();
 if(existing!=null&&JSON.stringify(existing)!==JSON.stringify(record))return refuse('new_progress_contradicts');
 return {state:'scoped',total,done:D,writes:0,manifest:scoped.manifest,aggregate:scoped.aggregate,progress:record,write:async()=>{if(existing==null)await newProgress.save(record);}};
}
// AIR-930 (Controller decision B1): exact-item RECOVERY of the one attempt a killed operator left in flight, and the continuation of the SAME ordered cohort under a rebased manifest. Reviewed offline code; it runs only inside a separately
// approved owner envelope and never by the ordinary loop. It is neither a sweep nor a replay.
// Admission (`recoverAdmission`, pure, run BEFORE the production binding is opened): both manifests valid, the new one EXACTLY the offline rebase of the old (a new executable and/or a strictly newer `attempt`), the approved digest, the approved executable equal to
// the manifest's AND to the binary actually running, the witness mode, and (to act) the explicitly approved receipt identity and marker generation.
// Without `confirmGo` it is a READ-ONLY PROOF: it reports the exact receipt (`proved`) for the owner envelope to pin and writes nothing. With it, the branch is decided from the store: (A) the in-flight item already has its exact effect -> only the checkpoint is
// reconciled, and the applied receipt must be exactly the old attempt's; (B) no effect -> that attempt's single unresolved receipt is moved to `abandoned` by the existing fenced exact CAS (the dead attempt can never commit afterwards) and read back. The NEW private progress
// is written LAST, only when absent or already exactly the record of the OBSERVED branch (a record of the other branch is a contradiction refused before any abandon), keeps the confirmed prefix, clears `inFlight` and carries the proven recovery `lineage`
// (`settled`: the ids of the orphan receipts proven and abandoned so far), which every later checkpoint preserves. A later recovery treats ONLY those exact ids (abandoned, class `operator_orphan_attempt`) as settled history; any other non-applied row is a STOP.
export async function recoverAdmission({oldManifest,newManifest,expectedDigest,executable,actualExecutable,witnesses='pinned',confirmGo=false,approvedReceipt=null}={}){
 if(!await validManifest(oldManifest)||!await validManifest(newManifest))return 'manifest_invalid';
 if(expectedDigest!==newManifest.digest)return 'manifest_pin_mismatch';
 {const reason=witnessAdmission(newManifest,witnesses);if(reason)return reason;}
 const attempt=newManifest.attempt!==oldManifest.attempt?newManifest.attempt:undefined;
 const rebased=await rebaseManifest(oldManifest,{executable:newManifest.executable,attempt});
 if(rebased.refused||rebased.manifest.digest!==newManifest.digest||newManifest.rebasedFrom!==oldManifest.digest)return 'rebase_not_equal';
 if(executable!==newManifest.executable||actualExecutable!==newManifest.executable)return 'executable_mismatch';
 if(confirmGo&&!(approvedReceipt&&typeof approvedReceipt.requestId==='string'&&approvedReceipt.requestId&&Number.isInteger(approvedReceipt.markerGeneration)&&approvedReceipt.markerGeneration>=0))return 'approved_receipt_required';
 return null;
}
export async function recoverInFlight(env,{oldManifest,newManifest,oldProgress,newProgress,freeze,pin,expectedDigest,executable,actualExecutable,approvedReceipt=null,confirmGo=false,witnesses='pinned',now}={}){
 const refuse=reason=>({state:'refused',reason,writes:0});
 const stop=(reason,extra={})=>({state:'stopped',reason,writes:0,...extra});
 if(!oldProgress||!newProgress||typeof oldProgress.load!=='function'||typeof newProgress.load!=='function'||typeof newProgress.save!=='function')return refuse('progress_required');
 {const reason=await recoverAdmission({oldManifest,newManifest,expectedDigest,executable,actualExecutable,witnesses,confirmGo,approvedReceipt});if(reason)return refuse(reason);}
 if(newManifest.rule!==await ruleDigest())return refuse('rule_pin_mismatch');
 const pinned=await normalizePin(pin,freeze);
 if(!pinned.ok||pinned.pin.freezeDigest!==newManifest.freezeDigest||pinned.pin.frozenAt!==newManifest.frozenAt)return refuse('freeze_pin_mismatch');
 const clock=typeof now==='function'?now:()=>now||new Date().toISOString();
 const live=await readAuthority(env);
 if(live.state!=='open'||!await authorityHolds(env,newManifest.authority))return refuse('authority_pin_mismatch');
 let old,fresh;
 try{old=await oldProgress.load();fresh=await newProgress.load();}catch{return refuse('progress_unreadable');}
 const total=oldManifest.items.length;
 if(!old||old.v!==PROGRESS_V||old.manifestDigest!==oldManifest.digest||old.executable!==oldManifest.executable||old.rule!==oldManifest.rule||(old.witnesses??'pinned')!==witnesses)return refuse('progress_mismatch');
 if(!Number.isInteger(old.done)||old.done<0||old.done>=total||typeof old.inFlight!=='string'||oldManifest.items[old.done].key!==old.inFlight)return refuse('no_inflight_item');
 const settledBefore=old.lineage==null?[]:old.lineage.settled;
 if(!Array.isArray(settledBefore)||settledBefore.length>64||!settledBefore.every(id=>typeof id==='string'&&id))return refuse('progress_corrupt');
 const D=old.done,item=oldManifest.items[D];
 const record=(done,settled)=>({v:PROGRESS_V,manifestDigest:newManifest.digest,executable:newManifest.executable,rule:newManifest.rule,witnesses,done,inFlight:null,lineage:{from:oldManifest.digest,doneAtRecovery:D,settled}});
 const sameRecord=(a,b)=>!!a&&canonical(a)===canonical(b)&&JSON.stringify(a.lineage)===JSON.stringify(b.lineage);
 const read=entry=>readExactItem(env,{lid:entry.lid,tmdb:entry.tmdb,filmId:entry.pins.filmId,evidenceKey:entry.pins.evidenceKey}).catch(error=>({done:false,unreadable:reasonOf(error)}));
 const out={state:'recovered',total,done:D,writes:0,receipt:null};
 // continuity: the last confirmed item of the old prefix must still read back
 if(D>0){const last=await read(oldManifest.items[D-1]);if(!last.done)return stop(last.unreadable||'checkpoint_not_confirmed',{key:oldManifest.items[D-1].key});}
 const back=await read(item);
 if(back.unreadable)return stop(back.unreadable,{key:item.key});
 // The receipts: the origin's accounting is exact (applied == the prefix being confirmed, every other row is a proven settled orphan of an earlier recovery or THE ONE receipt of this attempt), and that one is derived from the OLD manifest event of this item and its own digest.
 const db=database(env),target={kind:'film',id:item.pins.filmId};
 const all=await many(db,"SELECT request_id AS requestId,content_digest AS digest,state,error_class AS errorClass,marker_generation AS generation,attempts FROM canonical_write_receipt WHERE origin=?",[HISTORICAL_INFERRED_ORIGIN]);
 const settledSet=new Set(settledBefore);
 for(const id of settledSet){const row=all.find(r=>r.requestId===id);if(row&&(row.state!=='abandoned'||row.errorClass!=='operator_orphan_attempt'))return stop('settled_receipt_mismatch',{key:item.key});}
 const strangers=all.filter(r=>r.state!=='applied'&&!settledSet.has(r.requestId));
 const forFilm=await many(db,"SELECT request_id AS requestId FROM canonical_write_receipt WHERE origin=? AND target_kind='film' AND target_id=?",[HISTORICAL_INFERRED_ORIGIN,item.pins.filmId]);
 const current=forFilm.map(r=>all.find(a=>a.requestId===r.requestId)).filter(r=>r&&!settledSet.has(r.requestId));
 if(current.length!==1)return stop('receipt_not_exact',{key:item.key,receipts:current.length});
 const row=current[0];
 const oldEvent='historical-inferred:'+oldManifest.digest.slice(0,24)+':'+item.key.slice(0,24);
 let expectedId=null;
 try{expectedId=await producerRequestId({origin:HISTORICAL_INFERRED_ORIGIN,operation:FILM_EXTERNAL_IDS_OPERATION,event:oldEvent,target,digest:row.digest});}catch{return stop('receipt_not_exact',{key:item.key});}
 if(row.requestId!==expectedId)return stop('receipt_not_exact',{key:item.key});
 const appliedCount=all.filter(r=>r.state==='applied').length;
 const orphanDone=row.state==='abandoned'&&row.errorClass==='operator_orphan_attempt';
 let branch;
 if(back.done){
  // (A) the exact effect exists: the owning receipt must be exactly this attempt's, applied, with nothing else unresolved
  if(row.state!=='applied'||appliedCount!==D+1||strangers.length!==0)return stop('accounting_mismatch',{key:item.key,applied:appliedCount,unresolved:strangers.length});
  branch='applied';
 }else{
  // (B) no effect: this attempt's receipt is the ONE unresolved row (or already abandoned by an interrupted earlier run of this very recovery)
  if(row.state==='applied')return stop('receipt_applied_without_evidence',{key:item.key});
  if(appliedCount!==D||!(orphanDone?strangers.length===1:strangers.length===1&&strangers[0].requestId===row.requestId))return stop('accounting_mismatch',{key:item.key,applied:appliedCount,unresolved:strangers.length});
  branch='orphan';
 }
 const settledAfter=branch==='orphan'?[...settledBefore,expectedId]:settledBefore;
 const expectedRecord=branch==='applied'?record(D+1,settledBefore):record(D,settledAfter);
 // an existing new progress file is acceptable ONLY as the exact record of the OBSERVED branch; the other branch's record is a contradiction, refused before anything is abandoned
 const have=fresh!=null;
 if(have&&!sameRecord(fresh,expectedRecord))return refuse('new_progress_contradicts');
 if(confirmGo&&(approvedReceipt.requestId!==expectedId||approvedReceipt.markerGeneration!==row.generation))return refuse('receipt_pin_mismatch');
 if(branch==='orphan'){
  const plan=await planHistoricalInferredClaim(env,{pair:{letterboxd:item.lid,tmdb:item.tmdb},freeze,pin,candidates:catalogCandidates(env)});
  if(plan.verdict!=='pass'||plan.already||plan.basis!=='persisted_basis'||plan.yearWitness||!IMMUTABLE_PINS.every(field=>pinsOf(plan)[field]===item.pins[field]))return stop('plan_not_pass',{key:item.key});
 }
 const shown={requestId:expectedId,markerGeneration:row.generation,attempts:row.attempts,state:row.state};
 if(!confirmGo)return {state:'proved',total,done:D,writes:0,branch,receipt:shown,newProgress:have?'exact':'absent'};
 if(branch==='applied'){if(!have)await newProgress.save(expectedRecord);return {...out,state:'reconciled',done:D+1,receipt:{...shown,state:'applied'}};}
 const result=await abandonOrphanReceipt(env,{requestId:expectedId,expect:{operation:FILM_EXTERNAL_IDS_OPERATION,origin:HISTORICAL_INFERRED_ORIGIN,target,digest:row.digest,attempts:row.attempts,markerGeneration:row.generation},now:clock});
 if(result.state==='applied'){
  // the dead attempt committed just before the CAS: only the checkpoint is reconciled, and only when no record of the other branch exists
  const again=await read(item);
  if(!again.done||result.receipt?.requestId!==expectedId)return stop('receipt_applied_without_evidence',{key:item.key});
  if(have)return stop('new_progress_contradicts',{key:item.key});
  await newProgress.save(record(D+1,settledBefore));
  return {...out,state:'reconciled',done:D+1,receipt:{...shown,state:'applied'}};
 }
 if(result.state!=='abandoned')return stop(result.reason||result.state,{key:item.key});
 // the abandon is read back inside the call; the item must STILL have no effect, then the new progress is written LAST
 const late=await read(item);
 if(late.done||late.unreadable)return stop(late.unreadable||'effect_after_abandon',{key:item.key,writes:result.already?0:1});
 if(!have)await newProgress.save(expectedRecord);
 return {...out,writes:result.already?0:1,receipt:{requestId:expectedId,state:'abandoned',already:!!result.already}};
}
// The progress record lives in ONE private file outside the repository (mode 0600), written atomically (temp file, fsync, rename) so an interrupted save never leaves a half record. It is the operator's own resume state, not a store.
export function fileProgress(file){
 return {
  load:async()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}},
  save:async record=>{const tmp=file+'.tmp';const fd=fs.openSync(tmp,'w',0o600);try{fs.writeFileSync(fd,JSON.stringify(record));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(tmp,file);},
 };
}
// Exit codes: a healthy `partial` (budget reached, run again) is NOT a STOP. 0 dry_run/complete/verified/rebased; 3 partial (continue); 4 stopped or incomplete verification (do not continue); 2 refused.
export const EXIT={scoped:0,dry_run:0,complete:0,verified:0,rebased:0,recovered:0,reconciled:0,proved:0,partial:3,stopped:4,incomplete:4,refused:2};

async function main(argv){
 const args=new Map();
 for(let i=0;i<argv.length;i++){const a=argv[i];if(!a.startsWith('--'))continue;const next=argv[i+1];if(next&&!next.startsWith('--')){args.set(a,next);i++;}else args.set(a,true);}
 const need=name=>{if(!args.get(name))throw new Error('missing '+name);return args.get(name);};
 const readJson=name=>JSON.parse(fs.readFileSync(need(name),'utf8'));
 if(args.get('--mode')==='rebase'){
  const done=await rebaseManifest(readJson('--manifest'),{executable:need('--executable'),...(args.has('--attempt')?{attempt:Number(args.get('--attempt'))}:{})});
  if(done.refused){console.log(JSON.stringify({state:'refused',reason:done.refused}));process.exit(2);}
  fs.writeFileSync(need('--manifest-out'),JSON.stringify(done.manifest,null,1),{mode:0o600});
  console.log(JSON.stringify(done.aggregate,null,1));process.exit(0);
 }
 // local inputs are admitted BEFORE any connection (the production binding identifies its target first): an invalid witness mode or fresh manifest never opens it
 if(args.get('--mode')==='execute'){const reason=witnessAdmission(readJson('--manifest'),args.get('--witnesses')||'pinned');if(reason){console.log(JSON.stringify({state:'refused',reason}));process.exit(2);}}
 if(args.get('--mode')==='recover'){
  // every local approval input is validated BEFORE the production binding is opened: manifests, rebase equality, approved digest, executable (the one approved AND the one actually running) and the pinned receipt
  const reason=await recoverAdmission({oldManifest:readJson('--manifest'),newManifest:readJson('--manifest-new'),expectedDigest:need('--expected-manifest-digest'),executable:need('--executable'),actualExecutable:(await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),witnesses:args.get('--witnesses')||'pinned',confirmGo:!!args.get('--confirm-go'),approvedReceipt:args.get('--confirm-go')?{requestId:need('--receipt-id'),markerGeneration:Number(need('--receipt-generation'))}:null});
  if(reason){console.log(JSON.stringify({state:'refused',reason}));process.exit(2);}
 }
 let env,close=()=>{},candidatesOf=catalogCandidates,transport=null,halted=null;
 if(args.get('--binding')==='production'){
  const {openProductionBinding}=await import('./letterboxd-claim-historical-production.mjs');
  // optional pacing below the measured account rate: requests leave the process at least `--pace-ms` apart (one serial operator loop)
  const paceMs=args.has('--pace-ms')?Number(args.get('--pace-ms')):0;let nextAt=0;
  const paced=paceMs>0?async(...a)=>{const wait=Math.max(0,nextAt-Date.now());nextAt=Math.max(nextAt,Date.now())+paceMs;if(wait)await new Promise(r=>setTimeout(r,wait));return globalThis.fetch(...a);}:globalThis.fetch;
  const opened=await openProductionBinding(process.env,paced);
  env={DB:opened.binding};transport=opened.ctx?.transport??null;
  const {writeStateOf}=await import('./letterboxd-claim-historical-production.mjs');
  halted=()=>transport?.halted?'rate_limited':(writeStateOf(opened.ctx)==='unknown'?'write_uncertain':null);
 }else{
  const mod=await import(pathToFileURL(need('--env-module')).href);
  env=await mod.createEnv();if(mod.candidates)candidatesOf=()=>mod.candidates;
 }
 // The cohort is extracted from the ORIGINAL AIR-902 Personal baseline bundle (private file), verified against its section pins and the canonical manifest digest the owner-reviewed H2 pinned.
 const {freezeFromBundle}=await import('../src/historical-inferred-bundle.js');
 const sealed=await freezeFromBundle(readJson('--bundle'),{expectedManifestDigest:need('--expected-bundle-digest'),rawByRecord:args.get('--raw-by-record')?readJson('--raw-by-record'):null});
 if(!sealed.ok){console.log(JSON.stringify({state:'refused',reason:sealed.reason,section:sealed.section}));process.exit(2);}
 const pin=readJson('--pin'),candidates=candidatesOf(env);
 const mode=need('--mode');
 let result,detail=null;
 if(mode==='build'){
  const built=await buildManifest(env,{freeze:sealed.freeze,excluded:sealed.excluded,pin,candidates,executable:need('--executable'),actualExecutable:(await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),authority:readJson('--authority')});
  if(built.refused){console.log(JSON.stringify({state:'refused',reason:built.refused}));process.exit(2);}
  fs.writeFileSync(need('--manifest-out'),JSON.stringify(built.manifest,null,1),{mode:0o600});
  result=built.aggregate;
 }else if(mode==='execute'){
  const manifest=readJson('--manifest');
  const run=await executeManifest(env,{manifest,freeze:sealed.freeze,pin,candidates,expectedDigest:need('--expected-manifest-digest'),confirmGo:!!args.get('--confirm-go'),requestId:args.get('--request-id')||null,actualExecutable:(await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),executable:need('--executable'),limit:args.has('--limit')?Number(args.get('--limit')):HISTORICAL_RUN_CAP,progress:fileProgress(need('--progress')),halted,witnesses:args.get('--witnesses')||'pinned'});
  ({detail,...result}=run);
 }else if(mode==='recover'){
  // owner-approved recovery envelope only: old approval + old private progress -> the rebased manifest's NEW private progress (see recoverInFlight)
  result=await recoverInFlight(env,{oldManifest:readJson('--manifest'),newManifest:readJson('--manifest-new'),oldProgress:fileProgress(need('--progress')),newProgress:fileProgress(need('--progress-new')),freeze:sealed.freeze,pin,expectedDigest:need('--expected-manifest-digest'),executable:need('--executable'),actualExecutable:(await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),approvedReceipt:args.get('--confirm-go')?{requestId:need('--receipt-id'),markerGeneration:Number(need('--receipt-generation'))}:null,confirmGo:!!args.get('--confirm-go'),witnesses:args.get('--witnesses')||'pinned'});
}else if(mode==='scope'){
  // AIR-930: read-only proof, then the scoped manifest (private, 0600) and its new private progress; the old files are never modified.
  const oldManifest=readJson('--manifest');
  const out=await scopeContinuation(env,{oldManifest,oldProgress:fileProgress(need('--progress')),newProgress:fileProgress(need('--progress-new')),freeze:sealed.freeze,pin,candidates,executable:need('--executable'),actualExecutable:(await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),witnesses:args.get('--witnesses')||'pinned'});
  if(out.state==='scoped'){
   const target=need('--manifest-out');
   if(fs.existsSync(target)&&fs.readFileSync(target,'utf8')!==JSON.stringify(out.manifest,null,1)){result={state:'refused',reason:'manifest_out_exists',writes:0};}
   else{if(!fs.existsSync(target))fs.writeFileSync(target,JSON.stringify(out.manifest,null,1),{mode:0o600});await out.write();result={state:'scoped',total:out.total,done:out.done,writes:0,...out.aggregate};}
  }else result=out;
 }else if(mode==='verify'){
  result=await verifyManifest(env,{manifest:readJson('--manifest'),expectedDigest:need('--expected-manifest-digest')});
 }else throw new Error('unknown --mode');
 if(transport)result.transport={requests:transport.requests,rowsRead:transport.rowsRead,rowsWritten:transport.rowsWritten,rateLimited:transport.rateLimited||0,halted:!!transport.halted};
 if(args.get('--result-log'))fs.appendFileSync(args.get('--result-log'),JSON.stringify({at:new Date().toISOString(),mode,...result})+'\n',{mode:0o600});
 if(detail&&args.get('--detail-out'))fs.writeFileSync(args.get('--detail-out'),JSON.stringify(detail,null,1),{mode:0o600});
 close();
 console.log(JSON.stringify(result,null,1));
 process.exit(EXIT[result.state]??2);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main(process.argv.slice(2)).catch(error=>{console.error('error:',error.code||error.message);process.exit(1);});
