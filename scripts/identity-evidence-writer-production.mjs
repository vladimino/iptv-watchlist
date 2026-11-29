#!/usr/bin/env node
// Owner-only production operator of the identity evidence writer control (AIR-622 handoff; ADR 0215 decision 4; runbook docs/runbooks/identity-evidence-writer-activation.md).
// THIN: it adds no SQL. Every transition is the accepted `changeWriter` of src/identity-evidence-writer.js (ONE statement: the change row, whose trigger applies the transition; the control row is never written
// directly, there is no raw INSERT here), over the strict D1 REST adapter pattern of scripts/catalog-enrichment-activation-production.mjs: pinned account and database `iptv`, the owner's `D1_BACKFILL_*`
// credentials from the environment (never printed), ZERO retries, one atomic D1 batch per transition, strict reads (a response without a result array is an error), an independent readback of the control row AND
// the change history that must show exactly the requested transition, and no blind re-run.
// The digest covers the files named in PINNED_FILES (this operator, the writer module, the D1 REST adapter, the target pins, the authority read helpers and the strict wiring); it is NOT a full dependency closure, so the GO
// must also name the exact reviewed CLEAN checkout commit, which `--status` prints (`checkout`) and which is verified before an apply. `--deployed-version` is a SUPPLIED evidence pin, not a Cloudflare version check: the short
// interval of a stage (no deployment, no schema change, no other control transition between `activate`, the drain read and `drain_complete`) is an external holdpoint of the GO.
// DORMANT: merging it authorizes nothing. Only a SEPARATE owner L3 GO naming this reviewed operator (its digest) and the exact pins may run an apply. It enables no flag, creates no Scheduled Task, starts no
// Workflow, Discovery, EPG or Letterboxd run, resets no lease, pauses nothing and creates no evidence row. Scope: the three Discovery/claim writers of the E2 package; every other writer is refused.
//
//   --status   (default) strictly read-only: schema version, control status, the control row and the FULL change history of each in-scope writer (every transition field, validated and reconciled with the control
//              row), the digest of the bytes that run and the checkout commit. No write, no bookmark.
//   --activate | --drain-complete | --deactivate | --break   (each ONE transition of ONE writer)
//        --target iptv --writer <name> --expected-generation <n> --expected-schema <n> --deployed-version <id> --go <HTTPS link of the recorded owner GO> --reason <text>
//        --confirm <the command word, e.g. activate> --operator-sha256 <64 hex printed by --status>
//        --drain-evidence <text>   (drain-complete only: the dated inventory read AFTER the activation, ids and times)
//        --break-from <UTC ISO>    (break only: the deployment time that broke the interval, from the deployment history)
//   The pins are compared with the live state BEFORE the call: wrong schema, generation, or a state the action does not start from is a refusal and nothing is written. `activate` is refused while the writer is
//   already `pending` (a repeat is a separate decision, never a silent no-op); `deactivate` and `break` are the explicit recovery and are never automatic. A lost or unreadable response ends the run as
//   `writeState: unknown`: reconcile with `--status` before anything else; the write is never repeated by this operator.
import {FENCED_WRITERS,readFenceDefinitions} from '../src/identity-evidence-fence.js';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-backfill.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {changeWriter,identityEvidenceControlStatus,CHANGE_KINDS,WRITER_STATES} from '../src/identity-evidence-writer.js';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
// The bytes that run: this operator, the writer module and the strict adapter wiring. A changed module changes the digest the owner approved.
export const PINNED_FILES=Object.freeze(['scripts/identity-evidence-writer-production.mjs','src/identity-evidence-writer.js','src/identity-evidence-fence.js','src/film-person-authority.js','scripts/d1-backfill.mjs','scripts/published-epg-production.mjs']);
export const IN_SCOPE=Object.freeze(['discovery_decision','discovery_owner','claim_alias_bridge']);
export const ACTIONS=Object.freeze({activate:{kind:'activate',from:'off',to:'pending'},'drain-complete':{kind:'drain_complete',from:'pending',to:'on'},deactivate:{kind:'deactivate',from:['pending','on'],to:'off'},break:{kind:'break',from:['pending','on'],to:'off'}});
export const COMMANDS=['status',...Object.keys(ACTIONS)];
const OPTIONS={'--target':'target','--writer':'writer','--expected-generation':'expectedGeneration','--expected-schema':'expectedSchema','--deployed-version':'deployedVersion','--go':'go','--reason':'reason','--confirm':'confirm','--operator-sha256':'operatorSha256','--drain-evidence':'drainEvidence','--break-from':'breakFrom','--checkout-commit':'checkoutCommit'};
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));
const from=action=>[].concat(ACTIONS[action].from);

// ---- strict transport: exact one-successful-statement reads, singleton cardinality, zero-write accounting ----
// `adapter.allStrict(..., {exact:true})` is called on the adapter itself (the production write tracker drops options). `first()` is a singleton read: two rows are an error, never "row 0".
export const exactBinding=(binding,adapter)=>({...binding,prepare:sql=>({bind:(...params)=>{
 const inner=binding.prepare(sql).bind(...params);
 const rows=()=>adapter.allStrict(sql,params,{exact:true});
 return {...inner,async all(){return {results:await rows()};},async first(){const list=await rows();if(list.length>1)throw new OperatorStop('not_singleton',3);return list[0]??null;}};
}})});
// A read request whose answer states any written row (or no accounting) is an error: wraps the fetch under the adapter. Writes, describe and bookmark requests pass through untouched.
export const accountedFetch=fetchImpl=>async(url,init)=>{
 const response=await fetchImpl(url,init);
 let body=null;try{body=init?.body===undefined?null:JSON.parse(init.body);}catch{body=null;}
 if(!body||body.batch||typeof body.sql!=='string'||!/^\s*select\b/i.test(body.sql))return response;
 let payload=null;try{payload=await response.json();}catch{payload=null;}
 const results=Array.isArray(payload?.result)?payload.result:null;
 const bad=response.ok&&payload?.success!==false&&(!results||results.some(item=>item?.success===true&&item?.meta?.rows_written!==0));
 const out=bad?{success:false,errors:[{message:'read_accounting'}]}:payload;
 return {ok:bad?false:response.ok,status:bad?500:response.status,json:async()=>out};
};

const ISO_STRICT=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const isInt=value=>typeof value==='number'&&Number.isSafeInteger(value);
const isTime=value=>typeof value==='string'&&ISO_STRICT.test(value)&&Number.isFinite(Date.parse(value));
const CONTROL_SQL='SELECT writer,state,generation,coverage_from,updated_at FROM identity_evidence_writer WHERE writer=?';
const CHANGE_SQL='SELECT seq,writer,kind,from_state,to_state,generation,reason,deployed_version,evidence_link,drain_evidence,break_from,recorded_at FROM identity_evidence_writer_change WHERE writer=? ORDER BY seq';
const CHANGE_KEYS=['seq','writer','kind','from_state','to_state','generation','reason','deployed_version','evidence_link','drain_evidence','break_from','recorded_at'];
const stop=(reason,writer)=>new OperatorStop(reason,3,writer?{writer}:{});

// The RAW rows of one writer, validated BEFORE any coercion: legal states and kinds, integer generations equal to their position, increasing `seq`, valid timestamps, a coherent state chain, and a latest change that agrees with
// the control row (state, generation, updated_at = its recorded_at, coverage_from = that time on `on` and empty otherwise). Returns the normalized control and the full history.
export function validateWriter(writer,controlRows,changeRows){
 if(!Array.isArray(controlRows)||!Array.isArray(changeRows))throw stop('history_inconsistent',writer);
 if(controlRows.length>1)throw stop('not_singleton',writer);
 let previous=null;
 changeRows.forEach((row,index)=>{
  if(!row||typeof row!=='object'||CHANGE_KEYS.some(key=>!(key in row)))throw stop('history_inconsistent',writer);
  if(row.writer!==writer||!isInt(row.seq)||(previous&&row.seq<=previous.seq)||!isInt(row.generation)||row.generation!==index+1)throw stop('history_inconsistent',writer);
  if(!CHANGE_KINDS.includes(row.kind)||!WRITER_STATES.includes(row.from_state)||!WRITER_STATES.includes(row.to_state)||!isTime(row.recorded_at))throw stop('history_inconsistent',writer);
  if(row.from_state!==(previous?previous.to_state:'off')||(previous&&Date.parse(row.recorded_at)<Date.parse(previous.recorded_at)))throw stop('history_inconsistent',writer);
  previous=row;
 });
 const latest=previous;
 if(!controlRows.length){
  if(latest)throw stop('history_inconsistent',writer);
  return {control:{writer,state:'off',generation:0,coverageFrom:null,updatedAt:null,present:false},changes:[],latest:null,lastSeq:0};
 }
 const row=controlRows[0];
 if(!row||row.writer!==writer||!WRITER_STATES.includes(row.state)||!isInt(row.generation)||row.generation<1||!isTime(row.updated_at)||!(row.coverage_from===null||isTime(row.coverage_from)))throw stop('history_inconsistent',writer);
 if(!latest||latest.generation!==row.generation||latest.to_state!==row.state||latest.recorded_at!==row.updated_at||(row.state==='on'?row.coverage_from!==latest.recorded_at:row.coverage_from!==null))throw stop('history_inconsistent',writer);
 return {control:{writer,state:row.state,generation:row.generation,coverageFrom:row.coverage_from,updatedAt:row.updated_at,present:true},changes:changeRows.map(item=>({...item})),latest:{...latest},lastSeq:latest.seq};
}

export async function observe(binding){
 const status=await identityEvidenceControlStatus(binding); // throws film_person_unavailable for a damaged schema
 const versions=(await binding.prepare('SELECT version FROM schema_contract').bind().all()).results;
 if(!Array.isArray(versions)||versions.length!==1)throw new OperatorStop('not_singleton',3);
 const schema=versions[0]?.version;
 if(!isInt(schema))throw new OperatorStop('schema_unreadable',3);
 const writers={};
 for(const writer of IN_SCOPE){
  if(status==='absent'){writers[writer]=validateWriter(writer,[],[]);continue;}
  const controlRows=(await binding.prepare(CONTROL_SQL).bind(writer).all()).results;
  const changeRows=(await binding.prepare(CHANGE_SQL).bind(writer).all()).results;
  writers[writer]=validateWriter(writer,controlRows,changeRows);
 }
 // Fence diagnostics are separate from the strict control/history observation: a damaged or missing enforcement object is REPORTED (not ready) and never blocks a safe transition.
 let fence;
 try{const d=await readFenceDefinitions(binding);fence={schema:d.schema,ready:d.ready,missing:d.missing,altered:d.altered,witnessRows:d.witnessRows,pinsOk:d.pinsOk,gate:d.gate,error:null};}
 catch(error){fence={schema:null,ready:false,missing:[],altered:[],witnessRows:null,pinsOk:false,gate:false,error:error?.code||'fence_unreadable'};}
 return {schema,control:status,fence,writers};
}

// The refusals of the pins against one observation (pure). Nothing is written when any problem is returned.
export function pinProblems(action,params,view){
 const problems=[];
 if(!IN_SCOPE.includes(params.writer))return ['writer_not_in_scope'];
 if(view.control!=='ready')problems.push('control_not_ready');
 if(view.schema!==params.expectedSchema)problems.push('schema_pin_mismatch');
 // ADR 0227: activate and drain_complete of a fenced writer need the commit-time fence installed with its exact definitions and an empty witness table; break and deactivate never do.
 if((action==='activate'||action==='drain-complete')&&FENCED_WRITERS.includes(params.writer)){
  if(view.fence?.schema===false)problems.push('fence_schema_absent');
  else if(view.fence?.schema!==true)problems.push('fence_unreadable');
  else if(!view.fence.ready)problems.push('fence_definition');
 }
 const live=view.writers[params.writer]?.control;
 if(!live)return [...problems,'writer_unreadable'];
 if(live.generation!==params.expectedGeneration)problems.push('generation_pin_mismatch');
 if(!from(action).includes(live.state))problems.push(live.state==='pending'&&action==='activate'?'already_pending':'state_not_allowed');
 return problems;
}

// What the ONE observation after the call must show (pure; the same history that validated, never a second unbound read): the earlier history byte for byte, exactly one new change row (the requested writer, exact
// generation, a later seq, kind, states, reason, version, link, drain evidence or break time, and `recorded_at` equal to the transition timestamp passed to the call), the control row at the new state with
// `updatedAt` equal to that time and coverage empty for `pending` and `off` and the flip time for `on`, and no other writer or the schema moved.
export function readbackProblems(action,params,before,after,transitionAt){
 const rule=ACTIONS[action];
 const problems=[];
 const prev=before.writers[params.writer],next=after.writers[params.writer];
 const generation=params.expectedGeneration+1;
 if(next.changes.length!==prev.changes.length+1||JSON.stringify(next.changes.slice(0,prev.changes.length))!==JSON.stringify(prev.changes))problems.push('history_changed');
 const row=next.changes.find(item=>item.generation===generation);
 if(!row||row.seq<=prev.lastSeq||row!==next.latest&&JSON.stringify(row)!==JSON.stringify(next.latest))problems.push('change_missing');
 else{
  const expect={writer:params.writer,kind:rule.kind,from_state:prev.control.state,to_state:rule.to,reason:params.reason,deployed_version:params.deployedVersion,evidence_link:params.go,drain_evidence:action==='drain-complete'?params.drainEvidence:null,break_from:action==='break'?new Date(Date.parse(params.breakFrom)).toISOString():null,recorded_at:transitionAt};
  for(const [key,value] of Object.entries(expect))if((row[key]??null)!==value)problems.push('change_'+key);
 }
 const control=next.control;
 if(control.generation!==generation||control.state!==rule.to||control.updatedAt!==transitionAt)problems.push('control_mismatch');
 if(control.coverageFrom!==(rule.to==='on'?transitionAt:null))problems.push('coverage_from');
 for(const writer of IN_SCOPE)if(writer!==params.writer&&JSON.stringify(after.writers[writer])!==JSON.stringify(before.writers[writer]))problems.push('other_writer_changed');
 if(after.schema!==before.schema||after.control!==before.control)problems.push('schema_changed');
 // ADR 0227: an activation that left the fence not exactly healthy (it drifted between the transition and the readback) is stopped for reconciliation, never reported as verified.
 if((action==='activate'||action==='drain-complete')&&FENCED_WRITERS.includes(params.writer)&&after.fence?.ready!==true)problems.push('fence_not_ready_after');
 return problems;
}

// The git commit and the cleanliness of the checkout that runs this operator: the GO names the exact reviewed commit, and an apply refuses a different or dirty checkout.
export function checkout(){
 const git=args=>{const r=spawnSync('git',args,{cwd:ROOT,encoding:'utf8'});return r.status===0?String(r.stdout).trim():null;};
 const commit=git(['rev-parse','HEAD']),porcelain=git(['status','--porcelain']);
 return {commit,clean:commit!==null&&porcelain==='' };
}

export async function execute(command,{binding,now,ctx={},params={}}){
 const clock=()=>new Date(typeof now==='function'?now():now).toISOString();
 const at=clock();
 const before=await observe(binding);
 if(command==='status')return {operation:'status',writes:false,writeState:'none',at,operatorSha256:operatorSha256(),files:fileDigests(),checkout:(ctx.checkout||checkout)(),schema:before.schema,control:before.control,fence:before.fence,writers:before.writers};
 if(!ACTIONS[command])throw new OperatorStop('usage',2);
 if(params.operatorSha256!==operatorSha256())throw new OperatorStop('operator_digest_mismatch',3);
 if(params.checkoutCommit!==undefined){const here=(ctx.checkout||checkout)();if(!here.clean||here.commit!==params.checkoutCommit)throw new OperatorStop('checkout_mismatch',3);}
 const problems=pinProblems(command,params,before);
 if(problems.length)return {operation:command,outcome:'refused',problems,writes:false,writeState:'none',at,observed:before.writers[params.writer]??null};
 // ONE call of the accepted operator, with a FRESH clock taken immediately before it (the single timestamp of the change row); the call is never repeated.
 if(ctx.track)ctx.track('none');
 const transitionAt=clock();
 const input={writer:params.writer,kind:ACTIONS[command].kind,expectedGeneration:params.expectedGeneration,reason:params.reason,deployedVersion:params.deployedVersion,evidenceLink:params.go,now:transitionAt};
 if(command==='drain-complete')input.drainEvidence=params.drainEvidence;
 if(command==='break')input.breakFrom=params.breakFrom;
 let result;
 try{result=await changeWriter(binding,input);}
 catch(error){
  // Only a refusal raised BEFORE the statement (invalid input, a transition the state does not allow, a stale compare-and-swap) is known to have written nothing.
  const none=['identity_evidence_writer_invalid','identity_evidence_writer_transition','identity_evidence_writer_stale'].includes(error?.code);
  throw Object.assign(new OperatorStop(error?.code==='identity_evidence_writer_stale'?'stale_generation':(error?.code||'transition_failed'),3,none?{}:{attempted:true,transitionAt}),{cause:error});
 }
 const calledAt=clock();
 if(result.noop)throw new OperatorStop('unexpected_noop',3,{attempted:true,transitionAt});
 // The readback is ONE coherent observation, validated, and judged against the requested transition: a mismatch ends the run and is never retried.
 let after;
 try{after=await observe(binding);}catch(error){throw Object.assign(new OperatorStop(error?.reason||'readback_failed',3,{attempted:true,transitionAt}),{cause:error});}
 const readbackAt=clock();
 const bad=readbackProblems(command,params,before,after,transitionAt);
 if(bad.length)throw new OperatorStop('readback_mismatch',3,{attempted:true,transitionAt,problems:bad});
 const row=after.writers[params.writer].latest;
 return {operation:command,outcome:'applied',fence:after.fence,at,operatorSha256:operatorSha256(),writer:params.writer,kind:row.kind,from:row.from_state,state:after.writers[params.writer].control.state,generation:after.writers[params.writer].control.generation,coverageFrom:after.writers[params.writer].control.coverageFrom,seq:row.seq,recordedAt:row.recorded_at,bounds:{transitionAt,calledAt,readbackAt},verified:true};
}

// ---- CLI ----
export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>arg.startsWith('--')&&COMMANDS.includes(arg.slice(2)));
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
 if(parsed.confirm!==command)throw new OperatorStop('confirm',2);
 if(!IN_SCOPE.includes(parsed.writer))throw new OperatorStop('writer_not_in_scope',2);
 if(!/^(0|[1-9]\d{0,8})$/.test(parsed.expectedGeneration||''))throw new OperatorStop('expected_generation_required',2);
 if(!/^[1-9]\d{0,3}$/.test(parsed.expectedSchema||''))throw new OperatorStop('expected_schema_required',2);
 if(!/^[\x21-\x7e]{1,100}$/.test(parsed.deployedVersion||''))throw new OperatorStop('deployed_version_required',2);
 if(!/^https:\/\/[^\s]{8,300}$/.test(parsed.go||''))throw new OperatorStop('go_reference_required',2);
 if(typeof parsed.reason!=='string'||!/^[^\x00-\x1f\x7f]{1,500}$/u.test(parsed.reason))throw new OperatorStop('reason_required',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
 if(!/^[0-9a-f]{40}$/.test(parsed.checkoutCommit||''))throw new OperatorStop('checkout_commit_required',2);
 if(command==='drain-complete'){
  if(!parsed.drainEvidence||!parsed.drainEvidence.trim()||parsed.drainEvidence.length>1000||/[\x00-\x08\x0b-\x1f\x7f]/.test(parsed.drainEvidence))throw new OperatorStop('drain_evidence_required',2);
 }else if(parsed.drainEvidence!==undefined)throw new OperatorStop('usage',2);
 if(command==='break'){
  if(!ISO.test(parsed.breakFrom||'')||!Number.isFinite(Date.parse(parsed.breakFrom)))throw new OperatorStop('break_from_required',2);
 }else if(parsed.breakFrom!==undefined)throw new OperatorStop('usage',2);
 return {command,params:{writer:parsed.writer,expectedGeneration:Number(parsed.expectedGeneration),expectedSchema:Number(parsed.expectedSchema),deployedVersion:parsed.deployedVersion,go:parsed.go,reason:parsed.reason,operatorSha256:parsed.operatorSha256,checkoutCommit:parsed.checkoutCommit,...(parsed.drainEvidence!==undefined?{drainEvidence:parsed.drainEvidence}:{}),...(parsed.breakFrom!==undefined?{breakFrom:parsed.breakFrom}:{})}};
}

export async function runIdentityEvidenceWriterProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,now=()=>Date.now(),deps=null,checkoutOf=checkout}={}){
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
   // The Time Travel bookmark before the write is the recovery point; no restore without a separate GO.
   if(parsed.command!=='status')ctx.bookmark=await readBookmark(adapterTarget,fetchImpl);
  }
  const result=await execute(parsed.command,{binding,now,ctx:{checkout:checkoutOf,track:state=>{if(!tracked)ctx.writeState=state;}},params:parsed.params});
  let after=null;
  if(parsed.command!=='status'&&result.outcome==='applied'&&adapterTarget)try{after=await readBookmark(adapterTarget,fetchImpl);}catch{after=null;}
  const bookmarks={...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})};
  if(parsed.command==='status')return {exit:0,result};
  if(result.outcome==='refused')return {exit:3,result:{...result,reason:result.problems[0],retry:false,...bookmarks}};
  return {exit:0,result:{...result,...bookmarks,writeState:'committed',writes:true,transport:{lastBatch:ctx.writeState}}};
 }catch(error){
  const stop=normalize(error);
  // A transition was attempted (the batch was sent or the module's call began): what it did cannot be established from the exception, so the state is unknown and the write is never repeated here.
  const attempted=ctx.writeState==='committed'||ctx.writeState==='unknown'||stop.details?.attempted===true;
  const details=stop.details&&Object.keys(stop.details).length?{...stop.details}:null;
  if(details)delete details.attempted;
  return {exit:stop.exit,result:{reason:stop.reason,writeState:attempted?'unknown':'none',writes:attempted?null:false,transport:{lastBatch:ctx.writeState},...(attempted?{retry:false,next:'reconcile with --status; do not repeat'}:{}),...(details&&Object.keys(details).length?{details}:{}),...(ctx.bookmark?{bookmark:ctx.bookmark}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runIdentityEvidenceWriterProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
