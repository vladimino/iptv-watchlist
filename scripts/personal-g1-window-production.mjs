#!/usr/bin/env node
// AIR-900 (ADR 0246 G1): the owner-only operator of the Personal + Watchlist listing evidence schema apply AND the Watchlist listing capture, as ONE atomic D1 batch
// (ADR 0246 sections 6.4 and 7.1). DORMANT, PREPARED OFFLINE: this file is not run by the Worker, a deploy, a Task or a flag, and merging it authorizes nothing.
// `--apply` needs its own exact owner L3 GO naming the manifest digest, the operator digest, the number the owner assigns, the pointer pin and the Watchlist generation.
// Default is read-only `--status`.
//
// It composes, and does not modify, the existing window operator (scripts/d1-migration-window-production.mjs): the same pinned-file, statement-shape, reference-schema,
// strict-read, Time Travel bookmark and no-retry contracts, with its OWN manifest, reference and digest, so no earlier window's pins move. What differs, and why:
//   * PRODUCTION CONSUMES THE ADMITTED FILE ONLY. `apply` reads `migrations/<G1_ITEM.file>` from the tree, verifies its SHA-256 and git blob against the pins and sends exactly
//     those statements. There is no generator and no staged carrier on the production path: before admission (no numbered file) `apply` refuses `not_admitted` with zero
//     writes; `--status` still reports. The tentative number and its pins are replaced by the owner-assigned ones at admission (runbook section 11).
//   * ONE ATOMIC BATCH, NO PERSISTENT HOLD, THE ADR 0246 6.4 DRAIN/FENCE HONORED BY CONSTRUCTION AND PREFLIGHT (7.1 step 2). The batch is: a guard that aborts the whole batch unless the Watchlist
//     authority marker is `d1`/`open` at the pinned generation and the pointer is at the pinned version; the admitted file's statements verbatim (predecessor guard, 64 objects, two initial rows,
//     the version bump); and the capability INSERT in mode `capture`, `generation` 0, `captured_through` = the pinned pointer version. Schema and capture commit together or not at all, so
//     the "schema installed, capability empty" state cannot arise. The old-writer fence is the compatible publisher's own: every promotion batch of the deployed publisher re-asserts
//     `LISTING_ABSENT_GUARD` (no I7 object exists) inside the batch, so a publication PLANNED before the schema aborts whole if the batch lands first, and a promotion that commits first moves
//     the pointer and makes this batch refuse (both proven on the real schema with the real publisher). The drain is the verified compatible serving floor plus no nonterminal writer on an
//     older version (runbook section 5.3, recorded by the Controller): a KNOWN incompatible writer is not made acceptable by catch-up. Contention may still produce a typed refusal.
//   * A lost reply, a mismatch or an unreadable readback STOPS: nothing is retried, replayed or hand-repaired; the state is reconciled read-only first. Only two states are in
//     protocol: v72 untouched, or v73 with a valid capability. Anything else is reported, never "repaired" by this operator.
//   * No seed, no catch-up, no seal, no Personal stage row or marker, no flag, Task or Access change, no R2 write, no Watchlist hold.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error} from './d1-adapter.mjs';
import {createPublishedBinding,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites,normalize,STATEMENT_BYTES} from './published-epg-production.mjs';
import {stepStatements,objectFingerprint,ownedName,PREFLIGHT_MAX_MS,V58_ALTERNATE} from './d1-migration-window-production.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const gitBlob=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const num=value=>value===null||value===undefined?null:Number(value);
const stable=value=>JSON.stringify(value,(key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item);

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
export const operatorSha256=()=>sha256(fs.readFileSync(OPERATOR_PATH));
// The tentative number is a CANDIDATE, never a reservation. Changing it changes the guard, the bump, the pins and the reference.
export const G1_NUMBER=73;
export const G1_BASE=72;
export const G1_REFERENCE_FILE='scripts/d1-migration-window-v72-reference.json';
// The pins of the ADMITTED numbered file (SHA-256 and git blob). At admission the owner-assigned number replaces the tentative one and these pins are regenerated.
export const G1_ITEM={version:G1_NUMBER,from:G1_BASE,to:G1_NUMBER,file:'migrations/0073_personal_facts_g1_candidate.sql',
 blob:'caa27eda0c7d735d942913068ddef8832ea27b20',sha256:'09506c1e36a576049aa9255fb20755d024788265fbce97b79496f226b0d5f963',scope:'AIR-900 G1'};
export const referenceBytes=(root=ROOT)=>fs.readFileSync(path.join(root,G1_REFERENCE_FILE));
export const referenceSha256=(root=ROOT)=>sha256(referenceBytes(root));
// What the approval binds is the exact executable artifact, not two modules: the capability semantics (`src/watchlist-listing-evidence.js`, `src/watchlist-d1.js`) AND the transitive
// closure of the operator's own relative imports (statement parser and window helper, D1 adapter, production binding, ...), each by SHA-256, so the bytes reviewed at admission are the
// bytes that execute. The closure is computed from the tree under `root` by following static `import ... from './x'` / `'../x'` edges; Node built-ins are not files.
export const EXTRA_DEPENDENCIES=['src/watchlist-listing-evidence.js','src/watchlist-d1.js'];
const importsOf=text=>[...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map(match=>match[1]||match[2]);
export function executionClosure(root=ROOT){
 const rootDir=path.resolve(root),seen=new Map();
 const visit=file=>{
  const relative=path.relative(rootDir,file).split(path.sep).join('/');
  if(seen.has(relative))return;
  let bytes;try{bytes=fs.readFileSync(file);}catch{throw new OperatorStop('dependency_missing',3,{file:relative,applied:[]});}
  seen.set(relative,sha256(bytes));
  if(!/\.(?:m?js)$/.test(file))return;
  for(const target of importsOf(bytes.toString('utf8')))visit(path.resolve(path.dirname(file),target));
 };
 visit(path.join(rootDir,'scripts/personal-g1-window-production.mjs'));
 for(const file of EXTRA_DEPENDENCIES)visit(path.join(rootDir,file));
 return [...seen].sort(([a],[b])=>a<b?-1:1).map(([file,digest])=>file+' '+digest);
}
export const dependencyPins=(root=ROOT)=>executionClosure(root);
export const manifestText=(root=ROOT)=>G1_ITEM.version+' '+G1_ITEM.file+' '+G1_ITEM.sha256+' '+G1_ITEM.blob+'\nv72-reference '+referenceSha256(root)+'\n'+dependencyPins(root).map(line=>'dep '+line+'\n').join('');
export const manifestSha256=(root=ROOT)=>sha256(manifestText(root));

const cache=new Map();
export function loadReference(root=ROOT){
 const bytes=referenceBytes(root),key=sha256(bytes);
 if(cache.has(key))return cache.get(key);
 const data=JSON.parse(bytes.toString('utf8'));
 if(data.format!==1||data.window!=='v72'||data.baseVersion!==G1_BASE||data.endVersion!==G1_NUMBER)throw new OperatorStop('reference_invalid',3);
 const declared=data.acceptedAlternates||{},entry=declared[V58_ALTERNATE.name];
 if(Object.keys(declared).length!==1||!entry||entry.type!==V58_ALTERNATE.type||entry.derivedHash!==V58_ALTERNATE.derivedHash||entry.fromVersion!==G1_BASE||entry.toVersion!==G1_NUMBER)throw new OperatorStop('reference_invalid',3);
 const at=new Map();let current=new Map(Object.entries(data.base));at.set(G1_BASE,current);
 const delta=data.steps[String(G1_NUMBER)];
 if(!delta)throw new OperatorStop('reference_invalid',3);
 current=new Map(current);
 for(const name of delta.del)current.delete(name);
 for(const [name,value] of Object.entries(delta.set))current.set(name,value);
 at.set(G1_NUMBER,current);
 const loaded={at,sha256:key};
 cache.set(key,loaded);
 return loaded;
}
// The 64 object names the version adds, from the pinned reference (the same definitions the admitted file creates).
export function g1Objects(root=ROOT){
 const data=JSON.parse(referenceBytes(root).toString('utf8'));
 return Object.keys(data.steps[String(G1_NUMBER)].set).filter(name=>!Object.hasOwn(data.base,name)).sort();
}
// The ONLY source of the bytes sent in production: the numbered file in the tree, verified against the pins. Missing is `not_admitted`; other bytes are `file_not_pinned`.
export function admittedFile(root=ROOT){
 let bytes;
 try{bytes=fs.readFileSync(path.join(root,G1_ITEM.file));}catch{throw new OperatorStop('not_admitted',3,{file:G1_ITEM.file,applied:[]});}
 const found={sha256:sha256(bytes),blob:gitBlob(bytes)};
 if(found.sha256!==G1_ITEM.sha256||found.blob!==G1_ITEM.blob)throw new OperatorStop('file_not_pinned',3,{file:G1_ITEM.file,applied:[]});
 return {bytes,...found};
}
// The atomic batch around the admitted statements: the guard FIRST (the whole batch aborts through the id-0 CHECK, the pattern of the predecessor guard) and the capability
// INSERT LAST. Values are validated integers and an ISO stamp; nothing else is interpolated.
const GUARD_PREFIX="INSERT INTO schema_contract (id, version, note) SELECT 0, 0, 'refused' WHERE NOT (";
export function guardSql({pointerVersion,watchlistGeneration}){
 if(!Number.isInteger(pointerVersion)||pointerVersion<0||!Number.isInteger(watchlistGeneration)||watchlistGeneration<0)throw new OperatorStop('usage',2);
 return GUARD_PREFIX+"EXISTS (SELECT 1 FROM watchlist_authority WHERE id = 1 AND mode = 'd1' AND writes = 'open' AND generation = "+watchlistGeneration+") AND EXISTS (SELECT 1 FROM watchlist_current WHERE id = 1 AND version = "+pointerVersion+"))";
}
export function captureSql({pointerVersion,now}){
 const stamp=new Date(now).toISOString();
 if(!Number.isInteger(pointerVersion)||pointerVersion<0||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(stamp))throw new OperatorStop('usage',2);
 return "INSERT INTO watchlist_listing_capability (id, mode, generation, captured_through, updated_at) VALUES (1, 'capture', 0, "+pointerVersion+", '"+stamp+"')";
}
export const batchSql=(bytes,{pointerVersion,watchlistGeneration,now})=>[guardSql({pointerVersion,watchlistGeneration}),...stepStatements(G1_ITEM,bytes),captureSql({pointerVersion,now})];
// The accepted owner decision A (6 Dec 2026) for `canonical_producer_chain` is carried unchanged; nothing else is ever accepted.
export function chainReport(state,{root=ROOT,alternateDecision=true}={}){
 const version=state.schemaVersion;
 const empty={verified:false,missing:[],changed:[],extra:[],early:[],acceptedAlternates:[]};
 if(version===null||version<G1_BASE||version>G1_NUMBER)return empty;
 const {at}=loadReference(root);
 const reference=at.get(version);
 const actual=new Map(state.master.filter(row=>row.sql!==null&&row.sql!==undefined&&!ownedName(row.name)).map(row=>[row.name,objectFingerprint(row)]));
 const later=(name,found)=>{const spec=at.get(G1_NUMBER).get(name);return version<G1_NUMBER&&Boolean(spec)&&stable(spec)===stable(found);};
 const missing=[],changed=[],extra=[],early=[],accepted=[];
 for(const [name,spec] of reference){
  const found=actual.get(name);
  if(!found)missing.push(spec[0]+':'+name);
  else if(stable(found)!==stable(spec)&&name===V58_ALTERNATE.name&&found[0]===V58_ALTERNATE.type&&spec[0]===V58_ALTERNATE.type&&found[1]===spec[1]&&found[2]===V58_ALTERNATE.derivedHash){
   if(alternateDecision)accepted.push(spec[0]+':'+name);else changed.push(spec[0]+':'+name);
  }
  else if(stable(found)!==stable(spec)){changed.push(spec[0]+':'+name);if(later(name,found))early.push(spec[0]+':'+name);}
 }
 for(const [name,found] of actual)if(!reference.has(name)){extra.push(found[0]+':'+name);if(later(name,found)||at.get(G1_NUMBER).has(name))early.push(found[0]+':'+name);}
 return {verified:!missing.length&&!changed.length&&!extra.length,missing:missing.sort(),changed:changed.sort(),extra:extra.sort(),early:[...new Set(early)].sort(),acceptedAlternates:accepted.sort()};
}

// ---- reads: every answer must carry a result array; a malformed read is never "no rows" ----
const rowsOf=async(binding,sql)=>{
 const answer=await binding.prepare(sql).bind().all();
 if(!answer||!Array.isArray(answer.results))throw new OperatorStop('unknown_state',3,{reason:'malformed_read'});
 return answer.results;
};
const oneOf=async(binding,sql,...keys)=>{
 const rows=await rowsOf(binding,sql);
 if(rows.length!==1||keys.some(key=>!Number.isFinite(Number(rows[0]?.[key]))||rows[0][key]===null))throw new OperatorStop('unknown_state',3,{reason:'malformed_fact'});
 return Object.fromEntries(keys.map(key=>[key,Number(rows[0][key])]));
};
const q=names=>names.map(name=>"'"+name+"'").join(', ');
const WATCHLIST_COUNTED=['watchlist_snapshot','watchlist_member','watchlist_change','watchlist_effect','watchlist_admission_pending','watchlist_staging'];
// The facts of the window: what the Watchlist stream is observed to keep around the batch (pointer row, retained-row counts, the authority marker) and what must be absent/empty before
// and exactly present/empty after (the 64 objects, the stage marker, the capability, the evidence). Counts, digests and codes only.
export async function windowFacts(binding,state,{root=ROOT}={}){
 const objectNames=g1Objects(root);
 const tables=new Set(state.tables);
 const facts={objectsPresent:null,marker:null,pointer:null,watchlistCounts:null,markersDigest:null,stageRows:null,capabilityRows:null,capability:null,evidenceRows:null,guardRows:null,removalControlRows:null,personalRowsOutsideControls:null};
 facts.objectsPresent=(await oneOf(binding,'SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('+q(objectNames)+')','n')).n;
 if(tables.has('watchlist_authority')){
  const marker=await rowsOf(binding,'SELECT mode, generation, writes FROM watchlist_authority');
  facts.marker=marker.length===1?{mode:String(marker[0].mode),generation:num(marker[0].generation),writes:String(marker[0].writes)}:null;
 }
 if(tables.has('watchlist_current')){
  const pointer=await rowsOf(binding,'SELECT version, snapshot_id, list_sha256, film_count, revision, effects_drained_version FROM watchlist_current WHERE id = 1');
  facts.pointer=pointer.length===1?{version:num(pointer[0].version),snapshotId:pointer[0].snapshot_id,sha256:pointer[0].list_sha256,count:num(pointer[0].film_count),revision:num(pointer[0].revision),drained:num(pointer[0].effects_drained_version)}:null;
 }
 facts.watchlistCounts={};
 for(const name of WATCHLIST_COUNTED)facts.watchlistCounts[name]=tables.has(name)?(await oneOf(binding,'SELECT COUNT(*) AS n FROM '+name,'n')).n:null;
 // Every `*_authority` marker table, unchanged: the window may not move any authority, Personal legacy ones included.
 const markerTables=state.tables.filter(name=>name.endsWith('_authority')).sort();
 const markerRows={};
 for(const name of markerTables)markerRows[name]=await rowsOf(binding,'SELECT * FROM '+name);
 facts.markersDigest=sha256(stable(markerRows));
 const after=name=>tables.has(name);
 facts.stageRows=after('personal_stage')?(await oneOf(binding,'SELECT COUNT(*) AS n FROM personal_stage','n')).n:null;
 facts.capabilityRows=after('watchlist_listing_capability')?(await oneOf(binding,'SELECT COUNT(*) AS n FROM watchlist_listing_capability','n')).n:null;
 // ONE statement reads the capability together with the pointer, so the prefix is judged against a coherent observation, never against two reads a publication may fall between.
 if(facts.capabilityRows===1&&tables.has('watchlist_current')){const joined=await rowsOf(binding,'SELECT c.mode AS mode, c.generation AS generation, c.captured_through AS captured_through, p.version AS pointer_version FROM watchlist_listing_capability c JOIN watchlist_current p ON p.id = 1');facts.capability=joined.length===1?{mode:String(joined[0].mode),generation:num(joined[0].generation),capturedThrough:num(joined[0].captured_through),pointerVersion:num(joined[0].pointer_version)}:null;}
 facts.evidenceRows=after('watchlist_listing_evidence')?(await oneOf(binding,'SELECT COUNT(*) AS n FROM watchlist_listing_evidence','n')).n:null;
 facts.guardRows=after('personal_guard')?(await oneOf(binding,'SELECT COUNT(*) AS n FROM personal_guard','n')).n:null;
 facts.removalControlRows=after('personal_removal_control')?(await oneOf(binding,'SELECT COUNT(*) AS n FROM personal_removal_control','n')).n:null;
 if(facts.objectsPresent===objectNames.length){
  const others=state.tables.filter(name=>(name.startsWith('personal_')||name.startsWith('watchlist_listing_'))&&!['personal_guard','personal_removal_control','watchlist_listing_capability','watchlist_listing_evidence'].includes(name));
  let total=0;for(const name of others)total+=(await oneOf(binding,'SELECT COUNT(*) AS n FROM '+name,'n')).n;
  facts.personalRowsOutsideControls=total;
 }
 return facts;
}
async function readState(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version, typeof(version) AS kind FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version),kind:row.kind}));
  const master=await rowsOf(binding,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
  if(!master.length)throw new OperatorStop('unknown_state',3,{reason:'empty_schema'});
  const tables=master.filter(row=>row.type==='table').map(row=>row.name).sort();
  const schemaVersion=contract.length===1&&contract[0].id===1&&contract[0].kind==='integer'?contract[0].version:null;
  return {contract,schemaVersion,master,tables};
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
export async function read(binding,{root=ROOT}={}){
 const state=await readState(binding);
 state.windowFacts=await windowFacts(binding,state,{root});
 state.chain=chainReport(state,{root});
 return state;
}
// What the operation compares before the batch (reads around the bookmark) and what a clean statement rejection reports as drift: the marker, the pointer row, the retained Watchlist counts and every authority marker.
const imageOf=state=>({marker:state.windowFacts.marker,pointer:state.windowFacts.pointer,watchlistCounts:state.windowFacts.watchlistCounts,markersDigest:state.windowFacts.markersDigest});
const preservedProblems=(before,after)=>{
 const problems=[];
 for(const key of ['marker','pointer','watchlistCounts','markersDigest'])if(stable(before[key])!==stable(after[key]))problems.push(key);
 return problems;
};
// Before the batch: nothing of the candidate exists. After it: all 64 objects, the two initial rows, no other row, no stage row, no evidence and exactly one valid capability
// (`capture`, generation 0, captured_through = the pinned pointer version; checked by the caller). The batch is atomic, so a state with the objects and an EMPTY capability is
// out of protocol (reported as `schema_without_capture`, never produced by this operator).
export function inertProblems(state,{phase,root=ROOT}){
 const facts=state.windowFacts,problems=[],objects=g1Objects(root).length;
 if(!facts)return ['facts_unreadable'];
 if(phase==='before'){
  if(facts.objectsPresent!==0)problems.push('objects:present_early');
  return problems;
 }
 if(facts.objectsPresent!==objects)problems.push('objects:count');
 if(facts.stageRows!==0)problems.push('stage:not_empty');
 if(facts.guardRows!==1)problems.push('personal_guard:rows');
 if(facts.removalControlRows!==1)problems.push('personal_removal_control:rows');
 if(facts.personalRowsOutsideControls!==0)problems.push('personal:rows');
 if(facts.evidenceRows!==0)problems.push('evidence:not_empty');
 return problems;
}
// The lifecycle contract of the capability against the pointer, from ONE coherent observation. `pin` is the ORIGINAL operation pin V (the pointer version the batch captured at); without it
// the answer is only structural and never G1 acceptance.
//   capture: generation 0, V <= captured_through <= pointer.version. Lag behind the pointer is legitimate (an old-code publication, or a natural one before the next capture); a prefix AHEAD
//            of the pointer or below the pin is impossible and fails closed.
//   sealed (a later AIR-901 state): generation >= 1 and captured_through = pointer.version; reported as `sealed_after_g1`, never as G1 completion.
export function capabilityVerdict(facts,{pin=null}={}){
 if(!facts)return {verdict:'state_unreadable'};
 if(facts.capabilityRows===0)return {verdict:'schema_without_capture'};
 const cap=facts.capability;
 if(facts.capabilityRows!==1||!cap||!['capture','sealed'].includes(cap.mode)||![cap.generation,cap.capturedThrough,cap.pointerVersion].every(Number.isInteger)||cap.generation<0||cap.capturedThrough<0)return {verdict:'capability_invalid',detail:'malformed'};
 if(cap.capturedThrough>cap.pointerVersion)return {verdict:'capability_invalid',detail:'prefix_ahead_of_pointer'};
 if(cap.mode==='sealed')return cap.generation>=1&&cap.capturedThrough===cap.pointerVersion?{verdict:'sealed_after_g1'}:{verdict:'capability_invalid',detail:'sealed_state'};
 if(cap.generation!==0)return {verdict:'capability_invalid',detail:'capture_generation'};
 if(pin===null||pin===undefined)return {verdict:'installed_unverified',detail:'no_original_pin'};
 if(!Number.isInteger(pin)||cap.capturedThrough<pin||pin>cap.pointerVersion)return {verdict:'capability_invalid',detail:'prefix_before_pin'};
 return {verdict:'already_at_target'};
}
export function decide(state,{through,start=null,apply=false,pointerVersion=null,watchlistGeneration=null}={}){
 if(state.schemaVersion===null)return {decision:'schema_contract_unexpected'};
 const version=state.schemaVersion;
 if(version<G1_BASE||version>G1_NUMBER)return {decision:'schema_unexpected'};
 if(!state.chain?.verified)return {decision:state.chain?.early?.length?'partial_schema':'predecessor_unverified'};
 if(through!==G1_NUMBER)return {decision:'target_invalid'};
 if(apply&&start!==version)return {decision:'start_mismatch'};
 const facts=state.windowFacts;
 if(version===through){
  // At the target the schema alone is never completion: the capability must satisfy the lifecycle contract against the pointer and the ORIGINAL pin. Without the pin the answer is
  // structural (`installed_unverified`); out-of-protocol states are reported and never adopted (no repair operator exists).
  const verdict=capabilityVerdict(facts,{pin:pointerVersion});
  return {decision:verdict.verdict==='already_at_target'?'already_at_target':verdict.verdict,...(verdict.detail?{detail:verdict.detail}:{})};
 }
 if(!facts||facts.marker===null||facts.pointer===null)return {decision:'state_unreadable'};
 const inert=inertProblems(state,{phase:'before'});
 if(inert.length)return {decision:'baseline_not_inert',detail:inert.join(',')};
 // The guard the batch carries, judged now as well: the Watchlist authority is d1 and open at the pinned generation, and the pointer is at the pinned version.
 if(facts.marker.mode!=='d1')return {decision:'authority_not_d1',detail:'marker_mode:'+facts.marker.mode};
 if(facts.marker.writes!=='open')return {decision:'authority_held',detail:'writes:'+facts.marker.writes};
 if(apply&&facts.marker.generation!==watchlistGeneration)return {decision:'authority_moved'};
 if(apply&&facts.pointer.version!==pointerVersion)return {decision:'pointer_moved'};
 return {decision:'apply'};
}
const view=state=>state?{schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,window:'v72',chain:state.chain,facts:state.windowFacts,beforeImage:state.windowFacts?imageOf(state):null}:null;

export async function execute(command,{binding,ctx={track:()=>{}},params={},clock=Date.now,root=ROOT}={}){
 ctx.window='v72';
 ctx.applied=ctx.applied||[];
 const startedMs=clock();
 let current=await read(binding,{root});
 const digest=manifestSha256(root),opDigest=operatorSha256();
 if(command==='status'){
  let admitted=null;
  try{const file=admittedFile(root);admitted={sha256:file.sha256,gitBlob:file.blob,statements:stepStatements(G1_ITEM,file.bytes).length};}catch{admitted=null;}
  return {operation:'status',window:'v72',writes:false,writeState:'none',manifestSha256:digest,operatorSha256:opDigest,referenceSha256:referenceSha256(root),dependencies:dependencyPins(root),
   admitted:Boolean(admitted),candidate:{number:G1_NUMBER,tentative:true,file:G1_ITEM.file,pinnedSha256:G1_ITEM.sha256,pinnedGitBlob:G1_ITEM.blob,objects:g1Objects(root).length,...(admitted?{statements:admitted.statements}:{})},
   at:new Date(clock()).toISOString(),...view(current),
   plan:{[G1_NUMBER]:{...decide(current,{through:G1_NUMBER,pointerVersion:Number.isInteger(params.pointerVersion)?params.pointerVersion:null})}},
   unobservable:['Workflow instances and the Letterboxd Sync mode document','Scheduled Tasks','deployed Worker version, traffic routing and the rollout floor (old-code instances)','D1 account and UUID, checked by the transport'],
   externalValidity:'No hold: the batch is guarded by the Watchlist authority (d1/open at the pinned generation) and the pointer version, and the deployed publisher fences itself with LISTING_ABSENT_GUARD inside its promotion batch, so a publication that commits first aborts G1 cleanly and a planned one aborts whole if G1 lands first. The natural drain (one compatible Worker version, no nonterminal incompatible writer) is a Controller record, not an operator input.'};
 }
 if(params.manifestSha256!==digest)throw new OperatorStop('manifest_sha256_mismatch',3);
 if(params.operatorSha256!==opDigest)throw new OperatorStop('operator_sha256_mismatch',3);
 // Production sends only the admitted numbered file: absent is `not_admitted`, other bytes are `file_not_pinned`; both before any write.
 const candidate=admittedFile(root);
 const {through,start,pointerVersion,watchlistGeneration}=params;
 const verdict=decide(current,{through,start,apply:true,pointerVersion,watchlistGeneration});
 if(verdict.decision==='already_at_target')return {operation:'apply',window:'v72',writes:false,writeState:'none',through,applied:[],after:view(current)};
 if(verdict.decision!=='apply')throw new OperatorStop(verdict.decision,3,{applied:[],...(verdict.detail?{detail:verdict.detail}:{}),state:view(current)});
 const boundaryMs=clock();
 if(boundaryMs-startedMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:boundaryMs-startedMs});
 // A recovery bookmark first, then the final reread: the observation that justifies the send is the reread, judged on a clock taken after both.
 const freshStartMs=clock();
 if(ctx.readBookmark){const mark=await ctx.readBookmark();ctx.bookmarks={...(ctx.bookmarks||{}),before73:mark};}
 const fresh=await read(binding,{root});
 const sendMs=clock();
 if(fresh.schemaVersion!==G1_BASE)throw new OperatorStop('start_mismatch',3,{applied:[],state:view(fresh),beforeImage:imageOf(current)});
 const again=decide(fresh,{through,start:G1_BASE,apply:true,pointerVersion,watchlistGeneration});
 if(again.decision!=='apply')throw new OperatorStop(again.decision,3,{applied:[],...(again.detail?{detail:again.detail}:{}),state:view(fresh),beforeImage:imageOf(current)});
 if(sendMs-freshStartMs>PREFLIGHT_MAX_MS)throw new OperatorStop('preflight_stale',3,{applied:[],elapsedMs:sendMs-freshStartMs});
 if(preservedProblems(imageOf(current),imageOf(fresh)).length)throw new OperatorStop('intervening_write',3,{applied:[],state:view(fresh),beforeImage:imageOf(current)});
 current=fresh;
 ctx.beforeImage=imageOf(current);
 const sql=batchSql(candidate.bytes,{pointerVersion,watchlistGeneration,now:sendMs});
 const statements=sql.map(text=>binding.prepare(text).bind());
 ctx.submitted={version:G1_NUMBER,step:'schema+capture'};
 ctx.track('unknown');
 // ---- the ONE atomic batch: guard, the admitted statements, the capability ----
 try{await binding.batch(statements);}
 catch(error){
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await read(binding,{root});}catch{after=null;}
  // Only a PROVEN statement rejection whose readback equals the before-state may end as "not applied" (a guard that no longer held lands here too). Everything else is unknown;
  // nothing is retried or restored.
  // The batch is atomic: a statement rejection (the guard included) rolled the whole of it back. What another actor changed meanwhile (the marker, the pointer) is REPORTED as `drift`, not mistaken for our write.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===G1_BASE&&after.chain.verified&&inertProblems(after,{phase:'before',root}).length===0;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{step:'schema+capture',fileOutcome:clean?'not_applied':'unknown',applied:[],...(clean?{drift:preservedProblems(ctx.beforeImage,imageOf(after))}:{}),state:view(after),beforeImage:ctx.beforeImage});
 }
 let after;
 try{after=await read(binding,{root});}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{step:'schema+capture',fileOutcome:'unknown',reason:'readback_unreadable',applied:[]});}
 // No persistent hold: natural activity may legitimately run between the commit and this readback. What must hold regardless: the schema at the target, the chain, the authority markers
 // untouched, and a capability that satisfies the lifecycle contract against the pointer read in the SAME observation and the original pin V. While the pointer VERSION is still V
 // (a revision-only change is not a publication) the strict checks apply: captured_through = V and no evidence. After a publication moved the version, V <= captured_through <= pointer.
 const problems=[];
 if(after.schemaVersion!==G1_NUMBER||after.contract.length!==1)problems.push('schema_version');
 if(!after.chain.verified)problems.push('chain');
 const before=ctx.beforeImage,facts=after.windowFacts;
 if(stable(before.marker)!==stable(facts.marker))problems.push('marker');
 if(before.markersDigest!==facts.markersDigest)problems.push('markersDigest');
 const cap=facts.capability;
 const capCheck=capabilityVerdict(facts,{pin:pointerVersion});
 if(capCheck.verdict!=='already_at_target')problems.push('capability:'+capCheck.verdict+(capCheck.detail?':'+capCheck.detail:''));
 const quiet=Boolean(cap)&&cap.pointerVersion===pointerVersion;
 if(quiet&&cap.capturedThrough!==pointerVersion)problems.push('capability:prefix_not_pin');
 problems.push(...inertProblems(after,{phase:'capture',root}).filter(name=>quiet||name!=='evidence:not_empty').map(name=>'inert:'+name));
 if(cap&&cap.mode!=='capture')problems.push('capability:mode');
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{step:'schema+capture',fileOutcome:'unknown',reason:'readback_mismatch',problems,applied:[],state:view(after)});}
 ctx.track('committed');
 ctx.applied.push({version:G1_NUMBER,step:'schema+capture',sha256:candidate.sha256,capturedThrough:pointerVersion,at:new Date(clock()).toISOString()});
 ctx.submitted=null;
 return {operation:'apply',window:'v72',writes:true,writeState:'committed',manifestSha256:digest,operatorSha256:opDigest,through,applied:[...ctx.applied],
  nextStep:'independent readback by the Controller; AIR-901 (seed, catch-up, seal) is separate and not authorized here',after:view(after),capability:cap};
}

const OPTIONS={'--target':'target','--confirm':'confirm','--through':'through','--start':'start','--manifest-sha256':'manifestSha256','--operator-sha256':'operatorSha256','--pointer-version':'pointerVersion','--watchlist-generation':'watchlistGeneration'};
export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>arg==='--status'||arg==='--apply');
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
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 // `--status` may carry the ORIGINAL operation pin so a reconciliation can judge the capability against it; without it a target-state answer is only structural.
 if(command==='status'){if(Object.keys(parsed).some(key=>!['target','pointerVersion'].includes(key)))throw new OperatorStop('usage',2);if(parsed.pointerVersion!==undefined&&!/^\d+$/.test(parsed.pointerVersion))throw new OperatorStop('usage',2);return {command,params:parsed.pointerVersion===undefined?{}:{pointerVersion:Number(parsed.pointerVersion)}};}
 if(parsed.confirm!=='apply')throw new OperatorStop('confirm',2);
 const digits=value=>/^\d+$/.test(value||'');
 if(!digits(parsed.through)||Number(parsed.through)!==G1_NUMBER||!digits(parsed.start)||Number(parsed.start)!==G1_BASE||!digits(parsed.pointerVersion)||!digits(parsed.watchlistGeneration))throw new OperatorStop('usage',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.manifestSha256||'')||!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
 return {command,params:{through:Number(parsed.through),start:Number(parsed.start),pointerVersion:Number(parsed.pointerVersion),watchlistGeneration:Number(parsed.watchlistGeneration),manifestSha256:parsed.manifestSha256,operatorSha256:parsed.operatorSha256}};
}
// Reads go through the strict binding (a response without a result array is an error); statements are sent exactly as written, with no bound parameters.
const strictBinding=(binding,adapter)=>({...binding,prepare:sql=>({bind:(...params)=>{
 if(params.length)throw new OperatorStop('usage',2,{reason:'window_binds_no_parameters'});
 if(Buffer.byteLength(sql,'utf8')>STATEMENT_BYTES)throw new OperatorStop('batch_too_large',3);
 return {text:sql,async all(){return {results:await adapter.allStrict(sql,[])};},async first(){return (await adapter.allStrict(sql,[]))[0]??null;}};
}})});
export async function runPersonalG1Window({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null,clock=Date.now,root=ROOT}={}){
 const ctx={writeState:'none',applied:[],submitted:null,bookmark:null,window:null,beforeImage:null,bookmarks:{},track(state){ctx.writeState=state;}};
 let binding=null,readBookmarkAfter=null;
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  if(deps){
   ({binding}=deps);
   if(parsed.command==='apply'&&deps.bookmark){ctx.bookmark=await deps.bookmark();readBookmarkAfter=deps.bookmark;ctx.readBookmark=deps.bookmark;}
  }else{
   const target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   const adapter=trackProductionWrites(createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl,retries:0}),{writeState:'none'});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   binding=strictBinding(createPublishedBinding(adapter),adapter);
   if(parsed.command==='apply'){ctx.bookmark=await readBookmark(target,fetchImpl);readBookmarkAfter=()=>readBookmark(target,fetchImpl);ctx.readBookmark=readBookmarkAfter;}
  }
  const result=await execute(parsed.command,{binding,ctx,params:parsed.params,clock,root});
  let after=null;
  if(parsed.command==='apply'&&readBookmarkAfter)try{after=await readBookmarkAfter();}catch{after=null;}
  return {exit:0,result:{...result,...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(Object.keys(ctx.bookmarks||{}).length?{bookmarks:ctx.bookmarks}:{}),...(after?{bookmarkAfter:after}:{})}};
 }catch(error){
  const stop=normalize(error);
  const applied=ctx.applied||[];
  const writeState=ctx.writeState==='unknown'?'unknown':applied.length?'committed':'none';
  const any=writeState!=='none';
  let postState=null;
  if(any){try{postState=view(await read(binding,{root}));}catch{postState={readable:false};}}
  const details={...(stop.details||{})};delete details.applied;
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:writeState==='none'?false:applied.length?true:null,
   ...(any?{retry:false,partial:applied.length>0&&stop.reason!=='usage',applied,...(ctx.submitted?{failedStep:ctx.submitted,failedStepOutcome:ctx.writeState==='unknown'?'unknown':'not_applied'}:{}),...(postState?{postState}:{}),...(ctx.beforeImage?{beforeImage:ctx.beforeImage}:{}),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(Object.keys(ctx.bookmarks||{}).length?{bookmarks:ctx.bookmarks}:{})}:{}),
   ...(Object.keys(details).length?{details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runPersonalG1Window();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
