#!/usr/bin/env node
// AIR-901 (ADR 0246 7.1, G2 seed / G3 catch-up and seal): the owner-only operator of the Watchlist listing evidence. DORMANT, PREPARED OFFLINE: not run by the Worker, a deploy, a
// Task or a flag, and merging it authorizes nothing. Every write command needs its OWN exact owner L3 GO naming the operator digest, the manifest digest, the frozen legacy
// inventory digest and the pins below. The default is read-only `--status`.
//
// It composes, and does not re-implement, the delivered tooling (src/watchlist-listing-evidence.js: seedListingEvidence, catchUpListingEvidence, sealListingEvidence,
// listingParity, readListingEvidenceState): this file adds only the production transport, the pins, the preflight, the bounds, the write tracking and the readback verdicts.
//   * ONE COMMAND = ONE ENVELOPE. `--seed` runs the create-only seed (several fenced batches, restartable by construction: conflict-targeted inserts keep the first witness),
//     `--catch-up` advances the contiguous prefix in ONE fenced batch, `--seal` flips the capability in ONE fenced batch and arms the database fence. Nothing chains them.
//   * PINS. Each write names the pointer version V it is bound to, the capability generation G, the legacy inventory digest (`--legacy-digest`, the G2 seed receipt carries it)
//     and, for catch-up, the prefix it starts from. The digest is the pin of the FROZEN inventory file (scripts/watchlist-listing-inventory.mjs); a file whose own digest, or the
//     digest of its facts, differs refuses before anything is read or written. The seal re-presents the digest of the seed receipt; it never freshly generates one.
//   * NO RETRY, NO REPAIR. A lost reply, a mismatch or an unreadable readback STOPS with `write_uncertain`; nothing is retried or hand-repaired. The seed is idempotent, so the
//     Controller may authorize a fresh run after a read-only reconciliation (`--status`), as a NEW envelope; this operator never repeats a batch itself.
//   * BOUNDED. Statement size (100 KiB), batch statements/bytes and the 100-bind limit are enforced by the transport; the operator refuses before writing when the live counts
//     exceed the preflight bounds measured in the offline evidence (BOUNDS below).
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
// Preflight bounds. They are an operator safety valve measured on the offline scale fixture (docs/evidence/d1-migration/air-901-listing-evidence-offline-2026-12-10.md), not a
// product constraint: a live count above one of them refuses BEFORE any write (`bounds_exceeded`) and the owner decides whether to raise it in a new envelope.
export const BOUNDS={legacyDistinctKeys:100000,retainedRows:1000000,ledgerRows:1000000};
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

// The decision for one command against the live facts and the pins. Pure; the reasons are the typed stops of the runbook.
export function decide(command,facts,{pointerVersion=null,generation=null,capturedThrough=null}={}){
 if(facts.schemaVersion===null||facts.schemaVersion<73)return {decision:'schema_unexpected'};
 const state=capabilityState(facts);
 if(['schema_absent','capability_absent','capability_invalid'].includes(state.state))return {decision:state.state,...(state.detail?{detail:state.detail}:{})};
 if(!facts.authority||facts.authority.mode!=='d1')return {decision:'authority_not_d1'};
 if(!facts.pointer)return {decision:'state_unreadable'};
 const cap=facts.capability;
 if(command==='seal'&&cap.mode==='sealed'&&Number.isInteger(generation)&&cap.generation===generation+1)return {decision:'already_sealed'};
 if(cap.mode!=='capture')return {decision:'sealed'};
 if(cap.generation!==generation)return {decision:'generation_moved'};
 if(facts.pointer.version!==pointerVersion)return {decision:'pointer_moved'};
 if(command==='catch-up'){
  if(cap.capturedThrough!==capturedThrough)return {decision:'captured_moved'};
  if(capturedThrough>=pointerVersion)return {decision:'nothing_to_catch_up'};
 }
 if(command==='seal'&&cap.capturedThrough!==pointerVersion)return {decision:'lagged',detail:'captured_through:'+cap.capturedThrough};
 if(command==='seed'){
  const retainedRows=(facts.retained?.members??0)+(facts.retained?.changes??0);
  if(retainedRows>BOUNDS.retainedRows||(facts.retained?.ledger??0)>BOUNDS.ledgerRows)return {decision:'bounds_exceeded',detail:'retained_rows'};
 }
 return {decision:'proceed'};
}

const view=facts=>facts?{schemaVersion:facts.schemaVersion,authority:facts.authority,pointer:facts.pointer,capability:facts.capability,capabilityState:capabilityState(facts).state,evidence:facts.evidence,retained:facts.retained}:null;
const requireInventory=(params,{digestRequired})=>{
 if(!Array.isArray(params.legacyFacts)||typeof params.legacyDigest!=='string')throw new OperatorStop('legacy_inventory_required',2);
 if(digestRequired&&typeof params.expectedLegacyDigest!=='string')throw new OperatorStop('legacy_digest_required',2);
 if(typeof params.expectedLegacyDigest==='string'&&params.expectedLegacyDigest!==params.legacyDigest)throw new OperatorStop('legacy_inventory_mismatch',3);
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

export async function execute(command,{binding,ctx={track:()=>{}},params={},clock=Date.now,root=ROOT}={}){
 const startedMs=clock();
 const manifest=manifestSha256(root),opDigest=operatorSha256();
 let current=await readFacts(binding);
 if(command==='status'){
  const out={operation:'status',writes:false,writeState:'none',manifestSha256:manifest,operatorSha256:opDigest,dependencies:executionClosure(root),bounds:BOUNDS,at:new Date(clock()).toISOString(),...view(current),
   unobservable:['Workflow instances and the Letterboxd Sync mode document','deployed Worker version, traffic routing and old-code instances','Scheduled Tasks','D1 account and UUID (checked by the transport)']};
  if(Array.isArray(params.legacyFacts)){
   const parity=await listingParity(binding,{legacyFacts:params.legacyFacts});
   out.legacyDigest=params.legacyDigest;out.parity=parity;
  }
  return out;
 }
 if(params.manifestSha256!==manifest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 requireInventory(params,{digestRequired:true});
 const pins={pointerVersion:params.pointerVersion,generation:params.generation,capturedThrough:params.capturedThrough??null};
 if(command==='seed'){
  const retained=(current.retained?.members??0)+(current.retained?.changes??0);
  const keys=new Set(params.legacyFacts.map(entry=>entry?.sourceKey)).size;
  if(keys>BOUNDS.legacyDistinctKeys)throw new OperatorStop('bounds_exceeded',3,{reason:'legacy_keys',keys,retained});
 }
 const verdict=decide(command,current,pins);
 if(verdict.decision==='already_sealed')return {operation:command,writes:false,writeState:'none',decision:'already_sealed',after:view(current)};
 if(verdict.decision!=='proceed')throw new OperatorStop(verdict.decision,3,{...(verdict.detail?{detail:verdict.detail}:{}),state:view(current)});
 if(clock()-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3);
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread.
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before:mark};}
 const fresh=await readFacts(binding);
 const again=decide(command,fresh,pins);
 if(again.decision!=='proceed')throw new OperatorStop(again.decision,3,{state:view(fresh),beforeImage:imageOf(current)});
 if(stable(imageOf(current))!==stable(imageOf(fresh)))throw new OperatorStop('intervening_write',3,{state:view(fresh),beforeImage:imageOf(current)});
 current=fresh;
 ctx.beforeImage=imageOf(current);
 const tracked=trackBatches(binding,ctx);
 const now=clock();
 let result;
 ctx.submitted={command};
 try{
  if(command==='seed')result=await seedListingEvidence(tracked,{legacyFacts:params.legacyFacts,expectedPointerVersion:params.pointerVersion,expectedLegacyDigest:params.expectedLegacyDigest,now});
  else if(command==='catch-up')result=await catchUpListingEvidence(tracked,{expectedCapturedThrough:params.capturedThrough,expectedPointerVersion:params.pointerVersion,expectedGeneration:params.generation,legacyFacts:params.legacyFacts,expectedLegacyDigest:params.expectedLegacyDigest,now});
  else result=await sealListingEvidence(tracked,{expectedGeneration:params.generation,expectedPointerVersion:params.pointerVersion,legacyFacts:params.legacyFacts,expectedLegacyDigest:params.expectedLegacyDigest,now});
 }catch(error){
  // The tooling returns typed answers and does not throw; a throw is an unexpected fault after a possible write.
  throw new OperatorStop(ctx.writeState==='none'?'tool_fault':'write_uncertain',3,{step:command,message:String(error?.message||error).slice(0,200)});
 }
 let after;
 try{after=await readFacts(binding);}
 catch{ctx.track(ctx.writeState==='none'?'none':'unknown');throw new OperatorStop(ctx.writeState==='none'?'readback_unreadable':'write_uncertain',3,{step:command,reason:'readback_unreadable'});}
 if(!result.ok){
  // `none`: the tooling refused before any batch (digest, pins, shape, moved pointer) or a batch was proven rolled back, so nothing was written. `committed`: earlier batches of a
  // multi-batch seed landed and a later one was refused: a PARTIAL seed (create-only, so safe to continue under a new envelope after a read-only reconciliation). `unknown`: a
  // batch was sent and its outcome is not proven: reconciled read-only, never retried here.
  const state=ctx.writeState;
  throw new OperatorStop(state==='none'?'refused':state==='unknown'?'write_uncertain':'partial',3,{step:command,reason:result.reason,...(result.counts?{counts:result.counts}:{}),...(state==='none'?{}:{evidenceBefore:current.evidence?.total,evidenceAfter:after.evidence?.total}),state:view(after),beforeImage:ctx.beforeImage});
 }
 const problems=[];
 const cap=after.capability;
 const quiet=Boolean(cap)&&cap.pointerVersion===pins.pointerVersion;
 if(!after.authority||after.authority.mode!=='d1'||stable(after.authority)!==stable(current.authority))problems.push('authority');
 if(!cap)problems.push('capability_unreadable');
 else if(command==='seal'){
  if(cap.mode!=='sealed'||cap.generation!==pins.generation+1)problems.push('capability:not_sealed');
  if(cap.capturedThrough<pins.pointerVersion)problems.push('capability:prefix_below_pin');
 }else{
  if(cap.mode!=='capture'||cap.generation!==pins.generation)problems.push('capability:moved');
  if(command==='catch-up'&&cap.capturedThrough<pins.pointerVersion)problems.push('capability:prefix_below_pin');
  if(command==='seed'&&cap.capturedThrough<(current.capability?.capturedThrough??0))problems.push('capability:prefix_regressed');
 }
 if(command!=='seal'&&result.accountingProven===false)problems.push('accounting_unproven');
 if(command==='seed'&&result.accountingProven&&quiet&&after.evidence.total!==current.evidence.total+result.accounting.seeded)problems.push('evidence_count:'+current.evidence.total+'+'+result.accounting.seeded+'!='+after.evidence.total);
 if(command!=='seal'&&result.parity&&result.parity.ok&&result.parity.missing>0&&quiet)problems.push('parity:'+result.parity.missing);
 if(after.evidence.total<current.evidence.total)problems.push('evidence_regressed');
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{step:command,reason:'readback_mismatch',problems,result:summary(result),state:view(after),beforeImage:ctx.beforeImage});}
 ctx.track('committed');
 ctx.submitted=null;
 return {operation:command,writes:true,writeState:'committed',manifestSha256:manifest,operatorSha256:opDigest,pins,legacyDigest:params.legacyDigest,result:summary(result),before:view(current),after:view(after),batches:ctx.batches||0,largest:ctx.largest||null,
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

const OPTIONS={'--target':'target','--confirm':'confirm','--inventory':'inventory','--legacy-digest':'expectedLegacyDigest','--manifest-sha256':'manifestSha256','--operator-sha256':'operatorSha256','--pointer-version':'pointerVersion','--generation':'generation','--captured-through':'capturedThrough'};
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
 const allowed=['target','confirm','inventory','expectedLegacyDigest','manifestSha256','operatorSha256','pointerVersion','generation',...(command==='catch-up'?['capturedThrough']:[])];
 if(Object.keys(parsed).some(key=>!allowed.includes(key)))throw new OperatorStop('usage',2);
 if(!digits(parsed.pointerVersion)||!digits(parsed.generation)||(command==='catch-up'&&!digits(parsed.capturedThrough)))throw new OperatorStop('usage',2);
 if(!hex(parsed.manifestSha256)||!hex(parsed.operatorSha256)||!hex(parsed.expectedLegacyDigest)||!parsed.inventory)throw new OperatorStop('usage',2);
 return {command,inventory:parsed.inventory,params:{pointerVersion:Number(parsed.pointerVersion),generation:Number(parsed.generation),...(command==='catch-up'?{capturedThrough:Number(parsed.capturedThrough)}:{}),manifestSha256:parsed.manifestSha256,operatorSha256:parsed.operatorSha256,expectedLegacyDigest:parsed.expectedLegacyDigest}};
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
   params.legacyFacts=inventory.legacyFacts;params.legacyDigest=inventory.legacyDigest;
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
  if(parsed.command!=='status'&&result.writes&&ctx.readBookmark)try{after=await ctx.readBookmark();}catch{after=null;}
  return {exit:0,result:{...result,...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})}};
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
