#!/usr/bin/env node
// AIR-901 (ADR 0246 7.1, G2 seed / G3 catch-up and seal): the owner-only operator of the Watchlist listing evidence. DORMANT, PREPARED OFFLINE: not run by the Worker, a deploy, a
// Task or a flag, and merging it authorizes nothing. Every write command needs its OWN exact owner L3 GO naming the operator digest, the manifest digest, the frozen legacy
// inventory digest and the pins below. The default is read-only `--status`.
//
// It composes, and does not re-implement, the delivered tooling (src/watchlist-listing-evidence.js: seedListingEvidence, catchUpListingEvidence, sealListingEvidence,
// listingParity, readListingEvidenceState): this file adds only the production transport, the pins, the preflight, the bounds, the write tracking and the readback verdicts.
//   * ONE COMMAND = ONE ENVELOPE. `--seed` runs the create-only seed (several fenced batches, restartable by construction: conflict-targeted inserts keep the first witness),
//     `--catch-up` advances the contiguous prefix in ONE fenced batch, `--seal` flips the capability in ONE fenced batch and arms the database fence. Nothing chains them.
//   * PINS. Each write names the pointer version V it is bound to, the capability generation G, the authority generation A, the legacy inventory digest (`--legacy-digest`, the G2 seed receipt
//     carries it), the SEMANTIC pin of the reviewed inventory (`--inventory-sha256`: format, bundle provenance with the shared manifest digest, legacy and frozen digests, counts; every other field is bound or refused) and, for catch-up, the prefix it
//     starts from. The inventory is the FROZEN acceptance set (scripts/watchlist-listing-inventory.mjs): the legacy facts and the frozen retained / ledger witnesses a later retention
//     prune could otherwise erase; a file whose own digests or counts differ refuses before anything is read or written. The seal re-presents the digest of the seed receipt; it never
//     freshly generates one. EVERY write batch re-asserts V, G, A (and the prefix) inside the batch: a pin is never adopted from a fresh read.
//   * NO RETRY, NO REPAIR. A lost reply, a mismatch or an unreadable readback STOPS with `write_uncertain`; nothing is retried or hand-repaired. The seed is idempotent, so the
//     Controller may authorize a fresh run after a read-only reconciliation (`--status`), as a NEW envelope; this operator never repeats a batch itself.
//   * BOUNDED. Statement size (100 KiB), batch statements/bytes and the 100-bind limit are enforced by the transport; for EVERY write command the operator refuses before writing when
//     the live counts exceed the preflight bounds exercised in the offline evidence (BOUNDS below), and the final read must still be fresh at the FIRST write send (later batches keep the atomic pins and stop only on the operation budget).
//   * STRICT VERDICT. A run is a committed PASS only with proven and reconciled counts, complete keyed parity and a coherent capability / pointer / authority readback; anything else is
//     `partial`, `write_uncertain` or (committed, recovery bookmark missing) exit 4, never retried.
//   * NO activateListingCapture (the capture row exists since G1), no schema change, no flag, Task or Access change, no R2 write, no Watchlist hold, no Personal write. After the seal
//     the path is roll-forward only; before it, legacy authority is intact.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error} from './d1-adapter.mjs';
import {OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,normalize,STATEMENT_BYTES,BATCH_STATEMENTS,BATCH_BYTES} from './published-epg-production.mjs';
import {readInventory} from './watchlist-listing-inventory-format.mjs';
import {seedListingEvidence,catchUpListingEvidence,sealListingEvidence,listingParity} from '../src/watchlist-listing-evidence.js';
import {LISTING_CATALOGUE_SQL,listingObjectsExact} from '../src/watchlist-d1.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const num=value=>value===null||value===undefined?null:Number(value);
const stable=value=>JSON.stringify(value,(key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item);

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
export const operatorSha256=()=>sha256(fs.readFileSync(OPERATOR_PATH));
export const COMMANDS=['status','seed','catch-up','seal'];
// Preflight bounds, one set for EVERY write command (the seed, the catch-up and the seal's parity and guards scan the same tables). A bound is the largest size the offline scale
// fixture actually EXERCISED with headroom (docs/evidence/d1-migration/air-901-listing-evidence-offline-2026-12-10.md: 20,000 legacy keys, 20,000 frozen witnesses, 41,975 retained
// member+change rows, 8,000 ledger rows), NOT a measured D1 execution limit: D1 timings are unverified and are the owner's to establish. A live count above a bound refuses BEFORE any
// write (`bounds_exceeded`); raising one is a code change, hence a new operator digest and a new envelope, after a larger fixture or a live measurement justifies it.
export const BOUNDS={legacyDistinctKeys:25000,frozenWitnesses:25000,retainedRows:50000,ledgerRows:10000};
// The operation budget of one seed: write batches actually sent (the fixture at the bounds needs ~205). Exceeding it is a proven breach, stopped BEFORE the next send.
export const MAX_WRITE_BATCHES=400;
// What the approval binds is the executable artifact: the operator and the transitive closure of its relative imports (the delivered evidence tooling and the Watchlist repository
// included), each by SHA-256, so the bytes reviewed at admission are the bytes that execute.
const importsOf=text=>[...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map(match=>match[1]||match[2]);
export function executionClosure(root=ROOT){
 const rootDir=path.resolve(root),seen=new Map();
 const visit=file=>{
  const relative=path.relative(rootDir,file).split(path.sep).join('/');
  if(seen.has(relative))return;
  let bytes;try{bytes=fs.readFileSync(file);}catch{throw new OperatorStop('dependency_missing',3,{file:relative});}
  seen.set(relative,sha256(bytes));
  if(!/\.(?:m?js)$/.test(file))return;
  for(const target of importsOf(bytes.toString('utf8')))visit(path.resolve(path.dirname(file),target));
 };
 visit(path.join(rootDir,'scripts/watchlist-listing-evidence-production.mjs'));
 return [...seen].sort(([a],[b])=>a<b?-1:1).map(([file,digest])=>file+' '+digest);
}
export const manifestText=(root=ROOT)=>executionClosure(root).map(line=>'dep '+line+'\n').join('');
export const manifestSha256=(root=ROOT)=>sha256(manifestText(root));

// ---- reads: every answer must carry a result array; a malformed read is never "no rows" ----
const rowsOf=async(binding,sql)=>{
 const answer=await binding.prepare(sql).bind().all();
 if(!answer||!Array.isArray(answer.results))throw new OperatorStop('unknown_state',3,{reason:'malformed_read'});
 return answer.results;
};
const oneOf=async(binding,sql,...keys)=>{
 const rows=await rowsOf(binding,sql);
 if(rows.length!==1||keys.some(key=>rows[0]?.[key]===null||rows[0]?.[key]===undefined||!Number.isFinite(Number(rows[0][key]))))throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return Object.fromEntries(keys.map(key=>[key,Number(rows[0][key])]));
};
const CAPABILITY_SQL='SELECT c.mode AS mode, c.generation AS generation, c.captured_through AS captured_through, p.version AS pointer_version FROM watchlist_listing_capability c JOIN watchlist_current p ON p.id = 1';
// The facts of the operation: counts, digests and codes only (no film, member or rating value is ever printed).
export async function readFacts(binding){
 const facts={schemaVersion:null,authority:null,pointer:null,catalogueExact:false,capabilityRows:null,capability:null,evidence:null,retained:null};
 const contract=await rowsOf(binding,'SELECT id, version FROM schema_contract ORDER BY id, version');
 facts.schemaVersion=contract.length===1&&Number(contract[0].id)===1&&Number.isInteger(Number(contract[0].version))?Number(contract[0].version):null;
 const authority=await rowsOf(binding,'SELECT mode, generation, writes FROM watchlist_authority');
 facts.authority=authority.length===1?{mode:String(authority[0].mode),generation:num(authority[0].generation),writes:String(authority[0].writes)}:null;
 const pointer=await rowsOf(binding,'SELECT version, snapshot_id, film_count, revision, effects_drained_version FROM watchlist_current WHERE id = 1');
 facts.pointer=pointer.length===1?{version:num(pointer[0].version),snapshotId:pointer[0].snapshot_id??null,count:num(pointer[0].film_count),revision:num(pointer[0].revision),drained:num(pointer[0].effects_drained_version)}:null;
 facts.catalogueExact=listingObjectsExact(await rowsOf(binding,LISTING_CATALOGUE_SQL));
 if(!facts.catalogueExact)return facts;
 facts.capabilityRows=(await oneOf(binding,'SELECT COUNT(*) AS n FROM watchlist_listing_capability','n')).n;
 if(facts.capabilityRows===1){
  const joined=await rowsOf(binding,CAPABILITY_SQL);
  facts.capability=joined.length===1?{mode:String(joined[0].mode),generation:num(joined[0].generation),capturedThrough:num(joined[0].captured_through),pointerVersion:num(joined[0].pointer_version)}:null;
 }
 const kinds=await rowsOf(binding,'SELECT witness_kind, COUNT(*) AS n, SUM(CASE WHEN witnessed_at IS NULL THEN 1 ELSE 0 END) AS unknown_time FROM watchlist_listing_evidence GROUP BY witness_kind ORDER BY witness_kind');
 const byKind={};let total=0,unknownTime=0;
 for(const row of kinds){byKind[String(row.witness_kind)]=Number(row.n);total+=Number(row.n);unknownTime+=Number(row.unknown_time);}
 facts.evidence={total,unknownTime,byKind};
 facts.retained={
  snapshots:(await oneOf(binding,'SELECT COUNT(*) AS n FROM watchlist_snapshot','n')).n,
  members:(await oneOf(binding,'SELECT COUNT(*) AS n FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id','n')).n,
  changes:(await oneOf(binding,'SELECT COUNT(*) AS n FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id','n')).n,
  ledger:(await oneOf(binding,'SELECT COUNT(*) AS n FROM watchlist_admission_pending','n')).n,
 };
 return facts;
}
const imageOf=facts=>({authority:facts.authority,pointer:facts.pointer?{version:facts.pointer.version,snapshotId:facts.pointer.snapshotId,revision:facts.pointer.revision}:null,capability:facts.capability});

// The lifecycle verdict of the capability against the pointer, from ONE coherent observation (the joined read).
export function capabilityState(facts){
 if(!facts.catalogueExact)return {state:'schema_absent'};
 if(facts.capabilityRows===0)return {state:'capability_absent'};
 const cap=facts.capability;
 if(facts.capabilityRows!==1||!cap||!['capture','sealed'].includes(cap.mode)||![cap.generation,cap.capturedThrough,cap.pointerVersion].every(Number.isInteger)||cap.generation<0||cap.capturedThrough<0)return {state:'capability_invalid',detail:'malformed'};
 if(cap.capturedThrough>cap.pointerVersion)return {state:'capability_invalid',detail:'prefix_ahead_of_pointer'};
 if(cap.mode==='sealed')return cap.capturedThrough===cap.pointerVersion?{state:'sealed'}:{state:'sealed_lagged'};
 return {state:cap.capturedThrough===cap.pointerVersion?'capture_at_pointer':'capture_lagging'};
}

// The decision for one command against the live facts and the pins. Pure; the reasons are the typed stops of the runbook. Every pin is compared, never adopted: the capability
// generation, the pointer version, the authority generation (d1, writes open) and, for the catch-up, the prefix. One coherent preflight: the joined capability/pointer read and the
// separately read pointer must agree, or a publication landed between the reads.
export function decide(command,facts,{pointerVersion=null,generation=null,capturedThrough=null,authorityGeneration=null,frozenPointerVersion=null}={}){
 if(facts.schemaVersion===null||facts.schemaVersion<73)return {decision:'schema_unexpected'};
 const state=capabilityState(facts);
 if(['schema_absent','capability_absent','capability_invalid'].includes(state.state))return {decision:state.state,...(state.detail?{detail:state.detail}:{})};
 if(!facts.authority||facts.authority.mode!=='d1')return {decision:'authority_not_d1'};
 if(!facts.pointer)return {decision:'state_unreadable'};
 const cap=facts.capability;
 if(cap.pointerVersion!==facts.pointer.version)return {decision:'state_incoherent'};
 if(Number.isInteger(frozenPointerVersion)&&frozenPointerVersion>facts.pointer.version)return {decision:'inventory_ahead_of_live'};
 if(command==='seal'&&cap.mode==='sealed'&&Number.isInteger(generation)&&cap.generation===generation+1)return {decision:'already_sealed'};
 if(cap.mode!=='capture')return {decision:'sealed'};
 if(facts.authority.writes!=='open')return {decision:'authority_held'};
 if(facts.authority.generation!==authorityGeneration)return {decision:'authority_moved'};
 if(cap.generation!==generation)return {decision:'generation_moved'};
 if(facts.pointer.version!==pointerVersion)return {decision:'pointer_moved'};
 if(command==='catch-up'){
  if(cap.capturedThrough!==capturedThrough)return {decision:'captured_moved'};
  if(capturedThrough>=pointerVersion)return {decision:'nothing_to_catch_up'};
 }
 if(command==='seal'&&cap.capturedThrough!==pointerVersion)return {decision:'lagged',detail:'captured_through:'+cap.capturedThrough};
 const retainedRows=(facts.retained?.members??0)+(facts.retained?.changes??0);
 if(retainedRows>BOUNDS.retainedRows)return {decision:'bounds_exceeded',detail:'retained_rows'};
 if((facts.retained?.ledger??0)>BOUNDS.ledgerRows)return {decision:'bounds_exceeded',detail:'ledger_rows'};
 return {decision:'proceed'};
}

const view=facts=>facts?{schemaVersion:facts.schemaVersion,authority:facts.authority,pointer:facts.pointer,capability:facts.capability,capabilityState:capabilityState(facts).state,evidence:facts.evidence,retained:facts.retained}:null;
const requireInventory=(params,{digestRequired})=>{
 if(!Array.isArray(params.legacyFacts)||typeof params.legacyDigest!=='string'||!Array.isArray(params.frozenWitnesses)||typeof params.frozenDigest!=='string'||typeof params.inventorySha256!=='string')throw new OperatorStop('legacy_inventory_required',2);
 if(digestRequired&&(typeof params.expectedLegacyDigest!=='string'||typeof params.expectedInventorySha256!=='string'))throw new OperatorStop('legacy_digest_required',2);
 if(typeof params.expectedLegacyDigest==='string'&&params.expectedLegacyDigest!==params.legacyDigest)throw new OperatorStop('legacy_inventory_mismatch',3);
 if(typeof params.expectedInventorySha256==='string'&&params.expectedInventorySha256!==params.inventorySha256)throw new OperatorStop('inventory_sha256_mismatch',3);
 if(params.legacyFacts.length>BOUNDS.legacyDistinctKeys*4||new Set(params.legacyFacts.map(entry=>entry?.sourceKey)).size>BOUNDS.legacyDistinctKeys)throw new OperatorStop('bounds_exceeded',3,{reason:'legacy_keys'});
 if(params.frozenWitnesses.length>BOUNDS.frozenWitnesses)throw new OperatorStop('bounds_exceeded',3,{reason:'frozen_witnesses'});
};

// The write tracker: a batch that was SENT and has not provably returned leaves the write state `unknown`; a returned batch is `committed`.
export function trackBatches(binding,ctx){
 return {...binding,
  prepare:sql=>binding.prepare(sql),
  async batch(statements){
   const texts=statements.map(item=>String(item?.text||''));
   const writes=texts.some(text=>!/^\s*select\b/i.test(text));
   if(writes)ctx.batches=(ctx.batches||0)+1;
   if(writes)ctx.largest={statements:Math.max(ctx.largest?.statements||0,texts.length),bytes:Math.max(ctx.largest?.bytes||0,texts.reduce((sum,text)=>sum+Buffer.byteLength(text,'utf8'),0)),statement:Math.max(ctx.largest?.statement||0,...texts.map(text=>Buffer.byteLength(text,'utf8')))};
   const was=ctx.writeState;
   // The gate sits at the FIRST WRITE SEND, after the module's own inventory reads (DISTINCT class scans, existing-key lookups): the observation must still be fresh THEN. Later batches
   // keep the atomic pins inside the batch and stop only on a proven operation budget breach, never on a blanket wall-clock limit for the whole multi-batch seed.
   if(writes&&ctx.gate){
    try{ctx.gate(ctx.batches-1);}
    catch(stop){ctx.stopped=stop;ctx.batches=(ctx.batches||0)-1;throw stop;}
   }
   if(writes)ctx.track('unknown');
   let out;
   try{out=await binding.batch(statements);}
   catch(error){
    // A statement the database REJECTED rolled the whole batch back (the transport proves it per statement): the write state is what it was. Anything else (a lost reply, a
    // transient status, a transport fault) leaves it `unknown` and is never retried.
    if(writes&&error instanceof D1Error&&error.kind==='statement')ctx.track(was);
    throw error;
   }
   if(writes)ctx.track('committed');
   return out;
  },
 };
}

// A coherent sealed observation: the joined capability/pointer read must agree with the separately read pointer (one scoped re-read absorbs a publication landing between the two
// reads), the capability must be sealed with its prefix at the joined pointer and not below the pin; then the keyed parity is read and the state is observed AGAIN, so a state that
// moved during the parity read is judged on its own. A natural advancement (a later publication carried through the seal fence) is accepted only with that proven sealed coverage;
// an unreadable or mixed state is a typed stop. The global catalogue and unrelated producers are never required to be quiet.
const coherentSealed=facts=>{
 if(!facts.capability||!facts.pointer)return 'state_unreadable';
 if(facts.capability.pointerVersion!==facts.pointer.version)return 'state_incoherent';
 const state=capabilityState(facts).state;
 return state==='sealed'?null:state;
};
export async function sealedObservation(binding,{legacyFacts,frozenWitnesses,pinnedPointerVersion,pinnedGeneration,first=null}){
 let facts=first??await readFacts(binding);
 let problem=coherentSealed(facts);
 if(problem==='state_incoherent'){facts=await readFacts(binding);problem=coherentSealed(facts);}
 if(problem)return {ok:false,reason:problem,state:facts};
 const check=state=>{
  const cap=state.capability;
  if(cap.mode!=='sealed'||cap.generation!==pinnedGeneration+1)return 'capability:not_sealed';
  if(cap.capturedThrough<pinnedPointerVersion||state.pointer.version<pinnedPointerVersion)return 'capability:prefix_below_pin';
  return null;
 };
 const early=check(facts);
 if(early)return {ok:false,reason:early,state:facts};
 const parity=await listingParity(binding,{legacyFacts,frozenWitnesses});
 const last=await readFacts(binding);
 const lastProblem=coherentSealed(last)||check(last);
 if(lastProblem)return {ok:false,reason:lastProblem,state:last,parity};
 if(last.capability.capturedThrough<facts.capability.capturedThrough)return {ok:false,reason:'sealed_state_regressed',state:last,parity};
 return {ok:true,state:last,parity,advanced:last.pointer.version>pinnedPointerVersion};
}

export async function execute(command,{binding,ctx={track:()=>{}},params={},clock=Date.now,root=ROOT}={}){
 const manifest=manifestSha256(root),opDigest=operatorSha256();
 let current=await readFacts(binding);
 const frozenArgs=()=>({frozenWitnesses:params.frozenWitnesses,frozenExcluded:params.frozenExcluded??[],expectedFrozenDigest:params.frozenDigest});
 if(command==='status'){
  const out={operation:'status',writes:false,writeState:'none',manifestSha256:manifest,operatorSha256:opDigest,dependencies:executionClosure(root),bounds:BOUNDS,at:new Date(clock()).toISOString(),...view(current),
   unobservable:['Workflow instances and the Letterboxd Sync mode document','deployed Worker version, traffic routing and old-code instances','Scheduled Tasks','D1 account and UUID (checked by the transport)']};
  if(Array.isArray(params.legacyFacts)){
   const parity=await listingParity(binding,{legacyFacts:params.legacyFacts,...(Array.isArray(params.frozenWitnesses)?{frozenWitnesses:params.frozenWitnesses}:{})});
   out.legacyDigest=params.legacyDigest;out.parity=parity;
   if(typeof params.inventorySha256==='string')out.inventory={sha256:params.inventorySha256,frozenDigest:params.frozenDigest,bundle:params.bundle,counts:params.counts,pinnedPointerVersion:params.frozenPointerVersion};
  }
  return out;
 }
 if(params.manifestSha256!==manifest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 requireInventory(params,{digestRequired:true});
 const pins={pointerVersion:params.pointerVersion,generation:params.generation,capturedThrough:params.capturedThrough??null,authorityGeneration:params.authorityGeneration,frozenPointerVersion:params.frozenPointerVersion};
 const verdict=decide(command,current,pins);
 if(verdict.decision==='already_sealed'){
  // A replay is a HISTORICAL read-only observation, not a current-authority acceptance: it proves the sealed coverage and parity and reports the authority it observed (`after.authority`),
  // and never claims the authority is open now. A replay is a read-only answer, but never on the generation alone: a coherent sealed observation (joined and separate reads agree, prefix at the pointer and not below the pin)
  // with complete keyed parity over the pinned inventory, and the state observed again after the parity read.
  const seen=await sealedObservation(binding,{legacyFacts:params.legacyFacts,frozenWitnesses:params.frozenWitnesses,pinnedPointerVersion:pins.pointerVersion,pinnedGeneration:pins.generation,first:current});
  if(!seen.ok)throw new OperatorStop(seen.reason==='sealed_lagged'?'sealed_lagged':'sealed_unverified',3,{reason:seen.reason,state:view(seen.state)});
  if(!seen.parity.ok||seen.parity.missing>0)throw new OperatorStop('sealed_unverified',3,{parity:seen.parity,state:view(seen.state)});
  return {operation:command,writes:false,writeState:'none',decision:'already_sealed',parity:seen.parity,advanced:seen.advanced,after:view(seen.state)};
 }
 if(verdict.decision!=='proceed')throw new OperatorStop(verdict.decision,3,{...(verdict.detail?{detail:verdict.detail}:{}),state:view(current)});
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread, and the freshness is checked AFTER it.
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before:mark};}
 const fresh=await readFacts(binding);
 const again=decide(command,fresh,pins);
 if(again.decision!=='proceed')throw new OperatorStop(again.decision,3,{state:view(fresh),beforeImage:imageOf(current)});
 if(stable(imageOf(current))!==stable(imageOf(fresh)))throw new OperatorStop('intervening_write',3,{state:view(fresh),beforeImage:imageOf(current)});
 const observedMs=clock();
 current=fresh;
 ctx.beforeImage=imageOf(current);
 ctx.gate=sent=>{
  if(sent===0&&clock()-observedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{at:'first_write'});
  if(sent>=MAX_WRITE_BATCHES)throw new OperatorStop('budget_exceeded',3,{batches:sent,max:MAX_WRITE_BATCHES});
 };
 const tracked=trackBatches(binding,ctx);
 const now=clock();
 let result;
 ctx.submitted={command};
 try{
  if(command==='seed')result=await seedListingEvidence(tracked,{legacyFacts:params.legacyFacts,expectedPointerVersion:params.pointerVersion,expectedLegacyDigest:params.expectedLegacyDigest,expectedGeneration:params.generation,expectedCapturedThrough:current.capability.capturedThrough,expectedAuthorityGeneration:params.authorityGeneration,...frozenArgs(),now});
  else if(command==='catch-up')result=await catchUpListingEvidence(tracked,{expectedCapturedThrough:params.capturedThrough,expectedPointerVersion:params.pointerVersion,expectedGeneration:params.generation,expectedAuthorityGeneration:params.authorityGeneration,legacyFacts:params.legacyFacts,expectedLegacyDigest:params.expectedLegacyDigest,...frozenArgs(),now});
  else result=await sealListingEvidence(tracked,{expectedGeneration:params.generation,expectedPointerVersion:params.pointerVersion,expectedAuthorityGeneration:params.authorityGeneration,legacyFacts:params.legacyFacts,expectedLegacyDigest:params.expectedLegacyDigest,...frozenArgs(),now});
 }catch(error){
  // The tooling returns typed answers and does not throw; a throw is an unexpected fault after a possible write.
  throw new OperatorStop(ctx.writeState==='none'?'tool_fault':'write_uncertain',3,{step:command,message:String(error?.message||error).slice(0,200)});
 }
 // A stop raised at a send boundary (stale first write, budget) is the typed answer, whatever the module made of the refused batch.
 const gated=ctx.stopped?(()=>{const state=ctx.writeState;return new OperatorStop(state==='none'?ctx.stopped.reason:state==='unknown'?'write_uncertain':'partial',3,{...(ctx.stopped.details||{}),step:command,reason:ctx.stopped.reason,beforeImage:ctx.beforeImage});})():null;
 let after;
 try{after=await readFacts(binding);}
 catch{ctx.track(ctx.writeState==='none'?'none':'unknown');throw new OperatorStop(ctx.writeState==='none'?'readback_unreadable':'write_uncertain',3,{step:command,reason:'readback_unreadable'});}
 if(gated)throw gated;
 if(!result.ok){
  // `none`: the tooling refused before any batch (digest, pins, shape, moved pointer) or a batch was proven rolled back, so nothing was written. `committed`: earlier batches of a
  // multi-batch seed landed and a later one was refused: a PARTIAL seed (create-only, so safe to continue under a new envelope after a read-only reconciliation). `unknown`: a
  // batch was sent and its outcome is not proven: reconciled read-only, never retried here.
  const state=ctx.writeState;
  throw new OperatorStop(state==='none'?'refused':state==='unknown'?'write_uncertain':'partial',3,{step:command,reason:result.reason,...(result.step?{failedPhase:result.step}:{}),...(result.counts?{counts:result.counts}:{}),...(state==='none'?{}:{evidenceBefore:current.evidence?.total,evidenceAfter:after.evidence?.total}),state:view(after),beforeImage:ctx.beforeImage});
 }
 // ---- the verdict: committed PASS only with proven counts, complete parity and a coherent capability/pointer/authority readback ----
 const problems=[];
 const cap=after.capability;
 const quiet=Boolean(cap)&&Boolean(after.pointer)&&after.pointer.version===pins.pointerVersion&&cap.pointerVersion===pins.pointerVersion;
 if(!after.authority||after.authority.mode!=='d1'||stable(after.authority)!==stable(current.authority))problems.push('authority');
 if(!cap)problems.push('capability_unreadable');
 else if(command==='seal'){
  // judged below by ONE coherent sealed observation (state, parity, state again)
 }else{
  if(cap.mode!=='capture'||cap.generation!==pins.generation)problems.push('capability:moved');
  if(quiet&&command==='catch-up'&&cap.capturedThrough!==pins.pointerVersion)problems.push('capability:prefix_not_at_pin');
  if(quiet&&command==='seed'&&cap.capturedThrough!==current.capability.capturedThrough)problems.push('capability:prefix_moved');
 }
 if(after.evidence.total<current.evidence.total)problems.push('evidence_regressed');
 if(command==='seal'){
  let seen;
  try{seen=await sealedObservation(binding,{legacyFacts:params.legacyFacts,frozenWitnesses:params.frozenWitnesses,pinnedPointerVersion:pins.pointerVersion,pinnedGeneration:pins.generation});}
  catch{seen={ok:false,reason:'readback_unreadable',state:after};}
  if(seen.parity)result={...result,parity:seen.parity};
  if(!seen.ok)problems.push(seen.reason);
  else if(!seen.parity.ok)problems.push('parity_unreadable');else if(seen.parity.missing>0)problems.push('parity:'+seen.parity.missing);
  if(seen.state)after=seen.state;
  // The state that is RETURNED is the state that is judged: its authority must still be the preflight authority (d1, the pinned generation, writes open), not only the earlier readback's.
  if(!after.authority||stable(after.authority)!==stable(current.authority))problems.push('authority_moved_at_final_read');
 }else{
  if(result.accountingProven!==true)problems.push('accounting_unproven');
  if(command==='seed'&&result.accounting?.reconciled===false)problems.push('accounting_unreconciled:'+result.accounting.inputDistinct+'!='+result.accounting.seeded+'+'+result.accounting.alreadyPresent);
  if(!result.parity||result.parity.ok!==true)problems.push('parity_unreadable');
  else if(result.parity.missing>0&&quiet)problems.push('parity:'+result.parity.missing);
  if(result.accountingProven===true&&quiet){
   const seeded=command==='seed'?result.accounting.seeded:Object.values(result.classes).reduce((sum,item)=>sum+item.seeded,0);
   if(after.evidence.total!==current.evidence.total+seeded)problems.push('evidence_count:'+current.evidence.total+'+'+seeded+'!='+after.evidence.total);
  }
 }
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{step:command,reason:'readback_mismatch',problems,result:summary(result),state:view(after),beforeImage:ctx.beforeImage});}
 // Every write of this run landed inside the approved envelope, but the pointer moved before the readback: a complete run for the pinned version, a stale one for the live version. Not a
 // PASS: the next envelope starts from a fresh status. (A sealed capability legitimately follows the pointer through the fence.)
 if(!quiet&&command!=='seal'){ctx.track('committed');throw new OperatorStop('partial',3,{step:command,reason:'pointer_moved_after_commit',result:summary(result),state:view(after),beforeImage:ctx.beforeImage});}
 ctx.track('committed');
 ctx.submitted=null;
 return {operation:command,writes:true,writeState:'committed',manifestSha256:manifest,operatorSha256:opDigest,pins,legacyDigest:params.legacyDigest,inventorySha256:params.inventorySha256,result:summary(result),before:view(current),after:view(after),batches:ctx.batches||0,largest:ctx.largest||null,
  nextStep:command==='seed'?'Controller independent readback; then catch-up and seal under their own envelopes (the seal needs the digest of THIS receipt)':command==='catch-up'?'Controller independent readback; the seal is a separate envelope':'Controller independent readback of the sealed capability, the fence trigger and the keyed parity; roll-forward only'};
}
// The receipt keeps counts, digests and codes: never the legacy facts, keys or lids.
const summary=result=>{
 const {legacyDigest,...rest}=result;
 const strip=value=>Array.isArray(value)?{count:value.length}:value;
 const legacy=rest.legacy?{...rest.legacy,degradedTime:strip(rest.legacy.degradedTime),excluded:strip(rest.legacy.excluded)}:undefined;
 return {...rest,...(legacy?{legacy}:{}),legacyDigest};
};
const PREFLIGHT_MAX_MS=5*60*1000;

const OPTIONS={'--target':'target','--confirm':'confirm','--inventory':'inventory','--legacy-digest':'expectedLegacyDigest','--manifest-sha256':'manifestSha256','--operator-sha256':'operatorSha256','--pointer-version':'pointerVersion','--generation':'generation','--authority-generation':'authorityGeneration','--inventory-sha256':'inventorySha256','--captured-through':'capturedThrough'};
export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>['--status','--seed','--catch-up','--seal'].includes(arg));
 if(commands.length>1)throw new OperatorStop('usage',2);
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(commands.includes(arg))continue;
  if(!OPTIONS[arg])throw new OperatorStop('usage',2);
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new OperatorStop('usage',2);
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 if(parsed.target===undefined){
  if(command!=='status'||Object.keys(parsed).length)throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 const digits=value=>/^\d+$/.test(value||'');
 const hex=value=>/^[0-9a-f]{64}$/.test(value||'');
 if(command==='status'){
  if(Object.keys(parsed).some(key=>!['target','inventory'].includes(key)))throw new OperatorStop('usage',2);
  return {command,params:{},inventory:parsed.inventory};
 }
 if(parsed.confirm!==command)throw new OperatorStop('confirm',2);
 const allowed=['target','confirm','inventory','expectedLegacyDigest','inventorySha256','manifestSha256','operatorSha256','pointerVersion','generation','authorityGeneration',...(command==='catch-up'?['capturedThrough']:[])];
 if(Object.keys(parsed).some(key=>!allowed.includes(key)))throw new OperatorStop('usage',2);
 if(!digits(parsed.pointerVersion)||!digits(parsed.generation)||!digits(parsed.authorityGeneration)||(command==='catch-up'&&!digits(parsed.capturedThrough)))throw new OperatorStop('usage',2);
 if(!hex(parsed.manifestSha256)||!hex(parsed.operatorSha256)||!hex(parsed.expectedLegacyDigest)||!hex(parsed.inventorySha256)||!parsed.inventory)throw new OperatorStop('usage',2);
 return {command,inventory:parsed.inventory,params:{pointerVersion:Number(parsed.pointerVersion),generation:Number(parsed.generation),authorityGeneration:Number(parsed.authorityGeneration),expectedInventorySha256:parsed.inventorySha256,...(command==='catch-up'?{capturedThrough:Number(parsed.capturedThrough)}:{}),manifestSha256:parsed.manifestSha256,operatorSha256:parsed.operatorSha256,expectedLegacyDigest:parsed.expectedLegacyDigest}};
}

// The production binding: strict reads (a response without a result array is an error, never an empty table) and write batches that RETURN their per-statement rows, so the
// `SELECT changes()` accounting of the tooling is proven rather than silently zero. Binds are rendered as literals by the transport.
export function strictProductionBinding(adapter){
 const checked=(sql,params)=>{
  if(params.length>100)throw new OperatorStop('batch_too_large',3);
  return renderCheck(sql,params);
 };
 const renderCheck=(sql,params)=>{
  let index=0;
  const text=sql.replace(/\?/g,()=>{if(index>=params.length)throw new OperatorStop('usage',2,{reason:'missing_parameter'});return literal(params[index++]);});
  if(index!==params.length)throw new OperatorStop('usage',2,{reason:'unused_parameter'});
  if(Buffer.byteLength(text,'utf8')>STATEMENT_BYTES)throw new OperatorStop('batch_too_large',3);
  return text;
 };
 return {
  prepare(sql){
   // A prepared statement answers `.bind(...).first()/.all()` and, like a D1 binding, `.first()/.all()` directly (the Watchlist repository reads its catalogue unbound).
   const bind=(...params)=>{
    const text=checked(sql,params);
    return {text,async first(){return (await adapter.allStrict(sql,params))[0]??null;},async all(){return {results:await adapter.allStrict(sql,params)};}};
   };
   return {bind,first:()=>bind().first(),all:()=>bind().all()};
  },
  async batch(statements){
   const texts=statements.map(item=>String(item?.text||''));
   let bytes=0;
   for(const text of texts){const size=Buffer.byteLength(text,'utf8');if(size>STATEMENT_BYTES)throw new OperatorStop('batch_too_large',3);bytes+=size;}
   if(!texts.length)return [];
   if(texts.length>BATCH_STATEMENTS||bytes>BATCH_BYTES)throw new OperatorStop('batch_too_large',3);
   if(texts.every(text=>/^\s*select\b/i.test(text)))return (await adapter.readBatch(texts)).map(results=>({success:true,results}));
   return adapter.executeRenderedResults(texts);
  },
 };
}
const literal=value=>{
 if(value===undefined)throw new OperatorStop('usage',2,{reason:'undefined_bind'});
 if(value===null)return 'NULL';
 if(typeof value==='number'){if(!Number.isFinite(value))throw new OperatorStop('usage',2);return String(value);}
 if(typeof value==='boolean')return value?'1':'0';
 return "'"+String(value).replace(/'/g,"''")+"'";
};

export async function runListingEvidenceOperation({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,clock=Date.now,root=ROOT,readFile=file=>fs.readFileSync(file,'utf8')}={}){
 const ctx={writeState:'none',submitted:null,bookmark:null,bookmarks:{},beforeImage:null,track(state){ctx.writeState=state;}};
 let binding=null,target=null;
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  const params={...parsed.params};
  if(parsed.inventory){
   let text;try{text=readFile(parsed.inventory);}catch{throw new OperatorStop('inventory_unreadable',2);}
   const inventory=await readInventory(text);
   if(!inventory.ok)throw new OperatorStop(inventory.reason,3);
   params.legacyFacts=inventory.legacyFacts;params.legacyDigest=inventory.legacyDigest;params.frozenWitnesses=inventory.frozenWitnesses;params.frozenExcluded=inventory.frozenExcluded;params.frozenDigest=inventory.frozenDigest;
   params.inventorySha256=inventory.inventorySha256;params.frozenPointerVersion=inventory.pinnedPointerVersion;params.bundle=inventory.bundle;params.counts=inventory.counts;
  }
  if(deps){
   ({binding}=deps);
   if(parsed.command!=='status'&&deps.bookmark)ctx.readBookmark=deps.bookmark;
  }else{
   target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl,retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   binding=strictProductionBinding(adapter);
   if(parsed.command!=='status')ctx.readBookmark=()=>readBookmark(target,fetchImpl);
  }
  if(ctx.readBookmark&&parsed.command!=='status'){ctx.bookmark=await ctx.readBookmark();}
  const result=await execute(parsed.command,{binding,ctx,params,clock,root});
  let after=null;
  const recovers=parsed.command!=='status'&&result.writes&&ctx.readBookmark;
  if(recovers)try{after=await ctx.readBookmark();}catch{after=null;}
  const receipt={...result,...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})};
  // The operation COMMITTED, but a recovery bookmark is missing: the runbook requires both. Distinct typed outcome (exit 4), never exit 0 and never a rerun: the Controller records the
  // recovery gap and reconciles read-only.
  if(recovers&&(!ctx.bookmark||!after))return {exit:4,result:{...receipt,reason:'recovery_evidence_incomplete',retry:false,recoveryEvidence:{before:Boolean(ctx.bookmark),after:Boolean(after)}}};
  return {exit:0,result:receipt};
 }catch(error){
  const stop=normalize(error);
  const writeState=stop.reason==='write_uncertain'?'unknown':ctx.writeState;
  const any=writeState!=='none';
  let postState=null;
  if(any&&binding){try{postState=view(await readFacts(binding));}catch{postState={readable:false};}}
  const details={...(stop.details||{})};
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:writeState==='none'?false:writeState==='committed'?true:null,
   ...(any?{retry:false,...(ctx.submitted?{failedStep:ctx.submitted}:{}),...(postState?{postState}:{}),...(ctx.beforeImage?{beforeImage:ctx.beforeImage}:{}),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{})}:{}),
   ...(Object.keys(details).length?{details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runListingEvidenceOperation();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
