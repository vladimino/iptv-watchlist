#!/usr/bin/env node
// Owner-only production operator of ONE schema change: migration 0056, the commit-time compatibility fence of the identity evidence writers (AIR-703; ADR 0227 Accepted; runbook
// docs/runbooks/identity-evidence-writer-activation.md). It is NOT a general migration runner and NOT a SQL parser: it knows exactly one pinned file.
// The file is sent UNCHANGED in meaning: its 14 statements, split by the trigger-aware rule below (a trigger body ends at a line `END;`, never at an inner `;` and never at a CASE ... END), as ONE explicit
// D1 REST `{batch:[...]}` over the strict D1 adapter pattern of scripts/identity-evidence-writer-production.mjs: pinned account and database `iptv`, the owner's `D1_BACKFILL_*` credentials from the environment
// (never printed), ZERO retries, no PRAGMA, no other SQL. The older `migrationStatements` splitters must not be used for this file (they cut trigger bodies).
//
//   --status   (default) strictly read-only: the schema version, the predecessor preconditions, the presence of every one of the 11 fence objects, the control tables, the authority markers, the SHA-256 and Git blob
//              of the file, the statement shape, the digest of the bytes that run and the checkout commit. No write, no bookmark.
//   --apply    --target iptv --expected-schema 55 --go <HTTPS link of the recorded owner L3 GO> --confirm apply-0056 --operator-sha256 <64 hex printed by --status> --checkout-commit <40 hex>
//              Refused BEFORE any write for: a wrong target or account, a wrong file digest or blob, a statement count, order or shape that is not the pinned one, a dirty or different checkout, a different operator digest,
//              a schema that is not exactly the expected predecessor, a missing predecessor object, ANY of the 11 fence objects already present (a second apply included), an active scoped writer.
//              A lost or unreadable response ends as `writeState: unknown`: reconcile with `--status`; the write is NEVER repeated by this operator. The batch is atomic, so the state is 55 with no fence object, or 56
//              with every object; anything else is a STOP and a forward-only repair under its own GO.
// DORMANT: merging it authorizes nothing. Only a SEPARATE owner L3 GO naming this operator digest, the checkout commit and the file digest may run an apply. It activates no writer, enables no flag, creates no
// Scheduled Task, starts no Workflow, Discovery, EPG or Letterboxd run, resets no lease and pauses nothing.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error} from './d1-backfill.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {FENCE_DEFINITIONS,FENCE_SCHEMA,readFenceDefinitions} from '../src/identity-evidence-fence.js';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
export const MIGRATION_FILE='migrations/0056_identity_evidence_commit_witness_fence.sql';
export const MIGRATION_SHA256='2a6cb4919b14981657d238fc8728d84333b7346df2e89a3cd805e78136cc1685';
export const MIGRATION_BLOB='8d210578ef9019d6ac133b6ccc22672a7b6f7395';
export const PREDECESSOR=55;
export const CONFIRM='apply-0056';
export const PINNED_FILES=Object.freeze(['scripts/identity-evidence-fence-0056-production.mjs',MIGRATION_FILE,'src/identity-evidence-fence.js','scripts/identity-evidence-writer-production.mjs','scripts/d1-backfill.mjs','scripts/published-epg-production.mjs']);
export const FENCE_OBJECTS=Object.freeze(Object.keys(FENCE_DEFINITIONS));
export const SCOPED_WRITERS=Object.freeze(['discovery_decision','discovery_owner','claim_alias_bridge']);
const PREDECESSOR_OBJECTS=Object.freeze([['index','ratings_view_fact_key'],['table','identity_evidence_writer'],['table','identity_evidence_writer_change'],['table','discovery_decision_history'],['table','film_external_id'],['trigger','schema_contract_no_downgrade']]);
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const gitBlob=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));
const isInt=value=>typeof value==='number'&&Number.isSafeInteger(value);
const OPTIONS={'--target':'target','--expected-schema':'expectedSchema','--go':'go','--confirm':'confirm','--operator-sha256':'operatorSha256','--checkout-commit':'checkoutCommit'};

// ---- the pinned file: bytes, then the 14 statements in their exact order ----
// A statement ends at a line whose last non-comment text is `;`; a CREATE TRIGGER ends only at a line that is exactly `END;`. Leading comment and blank lines are dropped; nothing inside a statement is changed.
export function splitStatements(text){
 const out=[];let current=[],trigger=false;
 for(const line of String(text).split('\n')){
  if(!current.length&&(/^\s*--/.test(line)||!line.trim()))continue;
  current.push(line);
  if(/^CREATE TRIGGER\b/i.test(current[0]))trigger=true;
  const ends=trigger?/^END;\s*$/.test(line):(/;\s*$/.test(line)&&!/^\s*--/.test(line));
  if(ends){out.push(current.join('\n').replace(/;\s*$/,''));current=[];trigger=false;}
 }
 if(current.length)throw new OperatorStop('file_refused',3);
 return out;
}
const SHAPE=[
 /^INSERT INTO schema_contract \(id, version, note\)\s+SELECT 0, 0, 'refused'\s+WHERE NOT \(/,
 /^CREATE TABLE identity_evidence_commit_guard \(/,
 /^CREATE TABLE identity_evidence_commit_witness \(/,
 /^CREATE TRIGGER identity_evidence_commit_witness_no_update\b/,
 /^CREATE TRIGGER identity_evidence_commit_guard_no_insert\b/,
 /^CREATE TRIGGER discovery_decision_history_commit_fence\b/,
 /^CREATE TRIGGER film_external_id_bridge_claim_commit_fence\b/,
 /^CREATE TRIGGER discovery_transfer_open_commit_fence\b/,
 /^CREATE TABLE identity_evidence_fence_pin \(/,
 /^INSERT INTO identity_evidence_fence_pin \(name, definition\)\s+SELECT name, sql FROM sqlite_master\s+WHERE type = 'trigger' AND name IN \(/,
 /^CREATE TRIGGER identity_evidence_fence_pin_no_update\b/,
 /^CREATE TRIGGER identity_evidence_fence_pin_no_delete\b/,
 /^CREATE TRIGGER identity_evidence_writer_change_fence_gate\b/,
 /^UPDATE schema_contract\s+SET version = 56,[\s\S]*\bWHERE id = 1 AND version = 55$/,
];
export function checkShape(statements){
 if(statements.length!==SHAPE.length||SHAPE.some((pattern,index)=>!pattern.test(statements[index])))throw new OperatorStop('file_refused',3);
 if(statements.some(sql=>sql.includes('?')||/\b(PRAGMA|COMMIT|ROLLBACK|ATTACH|DETACH|VACUUM|SAVEPOINT|RELEASE)\b/i.test(sql.replace(/'(?:[^']|'')*'/g,"''"))))throw new OperatorStop('file_refused',3);
 return statements;
}
export function fenceStatements(bytes=fs.readFileSync(path.join(ROOT,MIGRATION_FILE))){
 if(sha256(bytes)!==MIGRATION_SHA256||gitBlob(bytes)!==MIGRATION_BLOB)throw new OperatorStop('file_not_pinned',3);
 return checkShape(splitStatements(bytes.toString('utf8')));
}

// ---- strict observation (reads only) ----
const ALL_WRITERS=Object.freeze([...SCOPED_WRITERS,'tmdb_retirement_decision','tmdb_retirement_application','lid_tmdb_attach']);
const WRITER_STATES=['off','pending','on'];
const singleton=(rows,check)=>Array.isArray(rows)&&rows.length===1&&rows[0]&&typeof rows[0]==='object'&&check(rows[0]);
const authorityOk=row=>row.id===1&&typeof row.mode==='string'&&row.mode.length>0&&typeof row.cutover==='string'&&row.cutover.length>0&&isInt(row.generation)&&row.generation>=0;
// Semantic validation of what was read: a well-formed answer that is not the expected singleton (no row, two rows, a malformed row) is not proof of an intact marker or control table. Absence of
// scoped writer rows and of change rows is legitimate; a malformed one is not.
export function observationProblems(view){
 const problems=[];
 if(view.contract.length!==1||view.contract[0]?.id!==1||!isInt(view.contract[0]?.version))problems.push('schema_not_singleton');
 if(!singleton(view.markers.discovery,authorityOk))problems.push('discovery_marker_invalid');
 if(!singleton(view.markers.filmPerson,authorityOk))problems.push('film_person_marker_invalid');
 if(!singleton(view.markers.transfer,row=>row.id===1&&['idle','loading','committed'].includes(row.state)&&isInt(row.batches)&&row.batches>=0))problems.push('transfer_invalid');
 const seen=new Set();
 if(!Array.isArray(view.writers)||view.writers.some(row=>{const bad=!row||!ALL_WRITERS.includes(row.writer)||!WRITER_STATES.includes(row.state)||!isInt(row.generation)||row.generation<1||seen.has(row.writer);seen.add(row?.writer);return bad;}))problems.push('writer_rows_invalid');
 if(view.control){
  if(!singleton(view.changes,row=>isInt(row.n)&&row.n>=0&&(row.n===0?row.max_seq===null:isInt(row.max_seq)&&row.max_seq>=row.n)))problems.push('change_aggregate_invalid');
 }else if(view.changes.length)problems.push('change_aggregate_invalid');
 if(!(view.guardRows===null||isInt(view.guardRows))||!(view.pinRows===null||isInt(view.pinRows)))problems.push('fence_counts_invalid');
 return problems;
}
const rowsOf=async(binding,sql,...params)=>{const rows=(await binding.prepare(sql).bind(...params).all()).results;if(!Array.isArray(rows))throw new OperatorStop('read_malformed',3);return rows;};
const named=names=>names.map(()=>'?').join(',');
export async function observe(binding){
 const contract=await rowsOf(binding,'SELECT id,version FROM schema_contract');
 const present=new Set((await rowsOf(binding,'SELECT type,name FROM sqlite_master WHERE name IN ('+named([...PREDECESSOR_OBJECTS.map(o=>o[1]),...FENCE_OBJECTS])+')',...PREDECESSOR_OBJECTS.map(o=>o[1]),...FENCE_OBJECTS)).map(row=>row.type+':'+row.name));
 const control=present.has('table:identity_evidence_writer');
 const writers=control?await rowsOf(binding,'SELECT writer,state,generation,coverage_from,updated_at FROM identity_evidence_writer ORDER BY writer'):[];
 const changes=present.has('table:identity_evidence_writer_change')?await rowsOf(binding,'SELECT COUNT(*) AS n,MAX(seq) AS max_seq FROM identity_evidence_writer_change'):[];
 const markers={
  discovery:await rowsOf(binding,'SELECT id,mode,cutover,generation FROM discovery_authority'),
  filmPerson:await rowsOf(binding,'SELECT id,mode,cutover,generation FROM film_person_authority'),
  transfer:await rowsOf(binding,'SELECT id,state,batches FROM discovery_transfer'),
 };
 const missingPredecessor=PREDECESSOR_OBJECTS.filter(([type,name])=>!present.has(type+':'+name)).map(o=>o[1]);
 const fencePresent=FENCE_OBJECTS.filter(name=>[...present].some(key=>key.endsWith(':'+name)));
 let fence;
 try{const d=await readFenceDefinitions(binding);fence={schema:d.schema,ready:d.ready,missing:d.missing,altered:d.altered,witnessRows:d.witnessRows,pinsOk:d.pinsOk,gate:d.gate,error:null};}
 catch(error){fence={schema:null,ready:false,missing:[],altered:[],witnessRows:null,pinsOk:false,gate:false,error:error?.code||'fence_unreadable'};}
 const guardRows=present.has('table:identity_evidence_commit_guard')?Number((await rowsOf(binding,'SELECT COUNT(*) AS n FROM identity_evidence_commit_guard'))[0]?.n):null;
 const pinRows=present.has('table:identity_evidence_fence_pin')?Number((await rowsOf(binding,'SELECT COUNT(*) AS n FROM identity_evidence_fence_pin'))[0]?.n):null;
 return {contract,schema:contract.length===1&&isInt(contract[0].version)?contract[0].version:null,missingPredecessor,fencePresent,control,writers,changes,markers,fence,guardRows,pinRows};
}

// The refusals of the pins against one observation (pure). Nothing is written when any problem is returned.
export function pinProblems(params,view){
 const problems=observationProblems(view);
 if(problems.length)return problems;
 for(const rows of [view.markers.discovery,view.markers.filmPerson])if(rows[0].mode!=='d1'||rows[0].cutover!=='open')problems.push('authority_not_open');
 if(view.schema!==params.expectedSchema)problems.push('schema_pin_mismatch');
 if(view.schema!==PREDECESSOR)problems.push('predecessor_mismatch');
 if(view.missingPredecessor.length)problems.push('predecessor_object_missing');
 if(view.fencePresent.length)problems.push('fence_object_present');
 if(view.writers.some(row=>SCOPED_WRITERS.includes(row.writer)&&row.state!=='off'))problems.push('writer_active');
 return problems;
}

// What the ONE observation after the call must show: version 56, every one of the 11 objects present with its exact definition, the 5 pins, empty witness and guard, no writer or change row added or moved, the
// authority markers (mode, cutover, Film/Person generation) as before. The Discovery generation and normal producer activity are reported, never required to stay equal.
export function readbackProblems(before,after){
 const problems=observationProblems(after);
 if(problems.length)return ['observation_invalid',...problems];
 if(after.schema!==FENCE_SCHEMA)problems.push('schema_not_56');
 if(after.fencePresent.length!==FENCE_OBJECTS.length||after.fence.missing.length)problems.push('objects_missing');
 if(after.fence.altered.length)problems.push('definitions_altered');
 if(after.fence.ready!==true||after.fence.gate!==true)problems.push('fence_not_ready');
 if(after.pinRows!==5||after.fence.pinsOk!==true)problems.push('pins_mismatch');
 if(after.fence.witnessRows!==0||after.guardRows!==0)problems.push('witness_or_guard_not_empty');
 if(JSON.stringify(after.writers)!==JSON.stringify(before.writers)||JSON.stringify(after.changes)!==JSON.stringify(before.changes))problems.push('control_changed');
 if(after.writers.some(row=>SCOPED_WRITERS.includes(row.writer)&&row.state!=='off'))problems.push('writer_active');
 const key=rows=>JSON.stringify(rows.map(row=>[row.id,row.mode,row.cutover]));
 if(key(after.markers.discovery)!==key(before.markers.discovery)||key(after.markers.filmPerson)!==key(before.markers.filmPerson))problems.push('authority_changed');
 if(JSON.stringify(after.markers.filmPerson)!==JSON.stringify(before.markers.filmPerson))problems.push('film_person_generation_changed');
 return problems;
}

export function checkout(){
 const git=args=>{const r=spawnSync('git',args,{cwd:ROOT,encoding:'utf8'});return r.status===0?String(r.stdout).trim():null;};
 const commit=git(['rev-parse','HEAD']),porcelain=git(['status','--porcelain']);
 return {commit,clean:commit!==null&&porcelain===''};
}

const summary=view=>({schema:view.schema,missingPredecessor:view.missingPredecessor,fencePresent:view.fencePresent,writers:view.writers,changes:view.changes,markers:view.markers,fence:view.fence,guardRows:view.guardRows,pinRows:view.pinRows});

export async function execute(command,{binding,now,ctx={},params={}}){
 const at=new Date(typeof now==='function'?now():now).toISOString();
 const before=await observe(binding);
 if(command==='status'){
  let statements=null,fileProblem=null;
  try{statements=fenceStatements().length;}catch(error){fileProblem=error.reason||'file_refused';}
  return {operation:'status',writes:false,writeState:'none',at,operatorSha256:operatorSha256(),files:fileDigests(),migration:{file:MIGRATION_FILE,sha256:MIGRATION_SHA256,blob:MIGRATION_BLOB,statements,problem:fileProblem},checkout:(ctx.checkout||checkout)(),...summary(before)};
 }
 if(command!=='apply')throw new OperatorStop('usage',2);
 if(params.operatorSha256!==operatorSha256())throw new OperatorStop('operator_digest_mismatch',3);
 const here=(ctx.checkout||checkout)();
 if(!here.clean||here.commit!==params.checkoutCommit)throw new OperatorStop('checkout_mismatch',3);
 const statements=fenceStatements();
 const problems=pinProblems(params,before);
 if(problems.length)return {operation:'apply',outcome:'refused',problems,writes:false,writeState:'none',at,observed:summary(before)};
 const batch=statements.map(sql=>binding.prepare(sql).bind());
 if(ctx.track)ctx.track('unknown');
 const sentAt=new Date(typeof now==='function'?now():now).toISOString();
 try{await binding.batch(batch);}
 catch(error){
  if(error instanceof OperatorStop){if(ctx.track)ctx.track('none');throw error;}
  // Every dispatched failure is UNKNOWN, whatever the adapter calls it: the adapter maps any non-transient unsuccessful response (a malformed body, a status such as 408) to a statement error, which is not
  // proof that the request cannot still commit, and one later read showing 55 is not either. The observation is reported beside the outcome, never used to declare "not applied" or to allow a repeat.
  let after=null;try{after=await observe(binding);}catch{after=null;}
  if(ctx.track)ctx.track('unknown');
  throw Object.assign(new OperatorStop('write_uncertain',3,{attempted:true,sentAt,adapterError:error instanceof D1Error?error.kind:'transport',reconcile:after?{schema:after.schema,fencePresent:after.fencePresent,observationProblems:observationProblems(after)}:null}),{cause:error});
 }
 let after;
 try{after=await observe(binding);}catch(error){throw Object.assign(new OperatorStop(error?.reason||'readback_failed',3,{attempted:true,sentAt}),{cause:error});}
 const bad=readbackProblems(before,after);
 if(bad.length)throw new OperatorStop('readback_mismatch',3,{attempted:true,sentAt,problems:bad});
 return {operation:'apply',outcome:'applied',at,sentAt,operatorSha256:operatorSha256(),migration:{file:MIGRATION_FILE,sha256:MIGRATION_SHA256,blob:MIGRATION_BLOB,statements:statements.length},go:params.go,checkoutCommit:here.commit,schema:after.schema,fence:after.fence,guardRows:after.guardRows,pinRows:after.pinRows,writers:after.writers,changes:after.changes,markersBefore:before.markers,markersAfter:after.markers,verified:true};
}

// ---- CLI ----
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
 if(command==='status'){
  if(Object.keys(parsed).some(key=>key!=='target'))throw new OperatorStop('usage',2);
  return {command,params:{}};
 }
 if(parsed.confirm!==CONFIRM)throw new OperatorStop('confirm',2);
 if(!/^[1-9]\d{0,3}$/.test(parsed.expectedSchema||''))throw new OperatorStop('expected_schema_required',2);
 if(!/^https:\/\/[^\s]{8,300}$/.test(parsed.go||''))throw new OperatorStop('go_reference_required',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
 if(!/^[0-9a-f]{40}$/.test(parsed.checkoutCommit||''))throw new OperatorStop('checkout_commit_required',2);
 return {command,params:{expectedSchema:Number(parsed.expectedSchema),go:parsed.go,operatorSha256:parsed.operatorSha256,checkoutCommit:parsed.checkoutCommit}};
}

export async function runIdentityEvidenceFence0056Production({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,now=()=>Date.now(),deps=null,checkoutOf=checkout}={}){
 const ctx={writeState:'none',bookmark:null};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding,adapterTarget=null,tracked=null;
  if(deps)({binding}=deps);
  else{
   adapterTarget=productionTarget(env);
   if(adapterTarget.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   const adapter=createD1Adapter({target:adapterTarget,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(fetchImpl),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   tracked=trackProductionWrites(adapter,ctx);
   binding=exactBinding(createPublishedBinding(tracked),adapter);
   if(parsed.command!=='status')ctx.bookmark=await readBookmark(adapterTarget,fetchImpl);
  }
  const result=await execute(parsed.command,{binding,now,ctx:{checkout:checkoutOf,track:state=>{if(!tracked||state==='none')ctx.writeState=state;}},params:parsed.params});
  let after=null;
  if(parsed.command!=='status'&&result.outcome==='applied'&&adapterTarget)try{after=await readBookmark(adapterTarget,fetchImpl);}catch{after=null;}
  const bookmarks={...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})};
  if(parsed.command==='status')return {exit:0,result};
  if(result.outcome==='refused')return {exit:3,result:{...result,reason:result.problems[0],retry:false,...bookmarks}};
  return {exit:0,result:{...result,...bookmarks,writeState:'committed',writes:true,transport:{lastBatch:ctx.writeState}}};
 }catch(error){
  const stop=normalize(error);
  const attempted=ctx.writeState==='committed'||ctx.writeState==='unknown'||stop.details?.attempted===true;
  const details=stop.details&&Object.keys(stop.details).length?{...stop.details}:null;
  if(details)delete details.attempted;
  return {exit:stop.exit,result:{reason:stop.reason,writeState:attempted?'unknown':'none',writes:attempted?null:false,transport:{lastBatch:ctx.writeState},...(attempted?{retry:false,next:'reconcile with --status; do not repeat'}:{}),...(details&&Object.keys(details).length?{details}:{}),...(ctx.bookmark?{bookmark:ctx.bookmark}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runIdentityEvidenceFence0056Production();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
