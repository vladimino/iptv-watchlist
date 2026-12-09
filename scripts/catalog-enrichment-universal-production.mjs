#!/usr/bin/env node
// Owner-only production operator of the Catalog Enrichment UNIVERSAL lifecycle activation (D6, AIR-814; ADR 0244 decisions 8 and 9).
// THIN: it adds no write SQL of its own. `--enable`/`--disable` run the accepted `setUniversalEnabled` CAS of
// src/catalog-enrichment-store.js; `--open-catchup` runs its `openCatchup`; both over the existing strict D1 REST
// adapter pattern of scripts/catalog-enrichment-activation-production.mjs and scripts/published-epg-production.mjs:
// pinned account and database `iptv`, the owner's `D1_BACKFILL_*` credentials from the environment (never printed),
// zero retries, strict reads, one atomic D1 batch per write unit, a Time Travel bookmark before and after a write
// command, an independent readback inside the module itself. The catch-up PASS itself is not run by this operator:
// once the flag is on and the catch-up row is open, the ordinary drain (reconcile cron and wakes) advances one
// guarded page per loop iteration; no producer instance is started or forced here, and no upstream is fetched.
// DORMANT: merging it authorizes nothing. Each write command is one production write and needs its own recorded
// owner operation GO naming the exact bytes (the digest `--status` prints), in the ADR decision 9 order: enable
// the flag first, then open the catch-up. `--disable` is the rollback of `--enable` (flag first, then code).
//
//   --status        (default) strictly read-only. Prints the digest of the bytes that run (this operator and the
//                   store module whose code performs the writes), the schema version, the control row, the
//                   universal capability, the catch-up row, its residual, the Monitor facts (lease, due work) and
//                   the Film/present counts the pass size is estimated from. No write, no bookmark, no upstream.
//   --enable        --target iptv --by <operator id> --go <HTTPS link of the recorded owner GO> --confirm enable --operator-sha256 <digest printed by --status>
//   --disable       same shape with --confirm disable (the rollback; applied | noop | rejected | uncertain)
//   --open-catchup  same shape with --confirm open-catchup --predecessor <absent | closed:<pass>:<revision>> (the catch-up state the GO observed;
//                   requires the flag on, asserted inside the open statement itself; opened | reopened | already_applied | refused | uncertain)
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {catchupResidual,openCatchup,readCatchup,readControl,readMonitorFacts,readUniversal,setUniversalEnabled} from '../src/catalog-enrichment-store.js';

export const OPERATOR_PATH=fileURLToPath(import.meta.url);
const ROOT=path.resolve(path.dirname(OPERATOR_PATH),'..');
// The bytes that run: this operator and the store module whose functions perform the reads and writes. The pinned
// digest covers both, so a changed store changes the digest the owner approved.
export const PINNED_FILES=Object.freeze(['scripts/catalog-enrichment-universal-production.mjs','src/catalog-enrichment-store.js']);
export const COMMANDS=['status','enable','disable','open-catchup'];
const CONFIRM={enable:'enable',disable:'disable','open-catchup':'open-catchup'};
const OPTIONS={'--target':'target','--by':'by','--go':'go','--confirm':'confirm','--operator-sha256':'operatorSha256','--predecessor':'predecessor'};
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const fileDigests=()=>PINNED_FILES.map(file=>({file,sha256:sha256(fs.readFileSync(path.join(ROOT,file)))}));
export const operatorSha256=()=>sha256(fileDigests().map(item=>item.file+':'+item.sha256).join('\n'));

// Strict reads WITH parameters (same construction as the activation operator): `createPublishedBinding` reads
// through `adapter.all`, which turns a response without a result array into [] and would let a malformed answer
// pass for an absent row. Every read here goes through the adapter's `allStrict`.
export const strictBinding=(binding,adapter)=>({...binding,prepare:sql=>({bind:(...params)=>{
 const inner=binding.prepare(sql).bind(...params);
 return {...inner,async all(){return {results:await adapter.allStrict(sql,params)};},async first(){return (await adapter.allStrict(sql,params))[0]??null;}};
}})});

// The decision of one status read. `blocked` names why an enable would refuse before anything is written; the
// catch-up states are observations for the runbook's progress readback, never readiness claims of their own.
export function decide({control,universal,catchup,stored=null}){
 const problems=[];
 // A paused control with the stored flag on is NOT an enabled lifecycle: `universal.enabled` is the effective predicate (active AND flag).
 if(stored===1&&!universal.enabled&&control.present&&control.state!=='active')problems.push('flag_stored_on_control_not_active');
 if(universal.schema!=='present')problems.push('universal_schema_'+universal.schema);
 if(!control.present)problems.push('control_absent');
 if(problems.length)return {decision:'blocked',problems};
 if(!universal.enabled){
  if(problems.length)return {decision:'blocked',problems};
  if(catchup.state==='open')return {decision:'catchup_open_flag_off',problems};
  return control.state==='active'?{decision:'ready',problems}:{decision:'blocked',problems:[...problems,'control_not_active']};
 }
 if(catchup.state==='open')return {decision:'catchup_open',problems};
 if(catchup.state==='closed')return {decision:'catchup_closed',problems};
 return {decision:'enabled_without_catchup',problems};
}

// The exit code and domain write state of one write outcome, judged from the module's own outcome and readback AND
// the transport's observed state (`sent`: a write batch was sent). Only `applied`/`opened`/`reopened` (and an exact
// idempotent `noop`/`already_applied`/`already_open`) are successes. A domain verdict of "nothing written" that
// contradicts a sent batch (no write is expected for those outcomes) is `unknown`, never a safe retry; `rejected`
// is a verdict PROVEN by the module's readback of an unchanged row, so a sent-and-rolled-back batch stays rejected.
const NO_BATCH=new Set(['noop','already_open','already_applied','predecessor_mismatch','flag_off','schema_missing','predecessor_required']);
export function judge(command,result,sent=false){
 const out=result.outcome;
 if(out==='applied'||out==='opened'||out==='reopened')return {exit:0,writeState:'committed',writes:true};
 if(out==='uncertain'||(sent&&NO_BATCH.has(out)))return {exit:3,writeState:'unknown',writes:null};
 if(out==='noop'||out==='already_open'||out==='already_applied')return {exit:0,writeState:'none',writes:false};
 return {exit:3,writeState:'none',writes:false};
}

export async function execute(command,{binding,now,ctx={},params={}}){
 const clock=typeof now==='function'?now():now;
 const at=new Date(clock).toISOString();
 if(command==='status'){
  const [control,universal,catchup,residual,monitor,schema,films,present]=await Promise.all([
   readControl(binding),
   readUniversal(binding),
   readCatchup(binding),
   catchupResidual(binding),
   readMonitorFacts(binding,{now:at}).catch(monitorError=>({unavailable:String(monitorError?.code||'monitor_unavailable')})),
   binding.prepare('SELECT version FROM schema_contract WHERE id=1').bind().first().catch(()=>null),
   binding.prepare('SELECT COUNT(*) AS n FROM film').bind().first().catch(()=>null),
   binding.prepare("SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='present' AND state='pending'").bind().first().catch(()=>null),
  ]);
  const stored=await binding.prepare('SELECT universal_enabled AS flag FROM catalog_enrichment_control WHERE id=1').bind().first().then(row=>row?Number(row.flag):null,()=>null);
  const verdict=decide({control,universal,catchup,stored});
  // The predecessor an open-catchup GO binds to, as observed now (a fresh ordinary preflight value, never a second approval).
  const predecessor=catchup.state==='absent'?'absent':catchup.state==='closed'?`closed:${catchup.pass}:${catchup.revision}`:null;
  return {operation:'status',writes:false,writeState:'none',at,operatorSha256:operatorSha256(),files:fileDigests(),decision:verdict.decision,problems:verdict.problems,storedFlag:stored,effectiveFlag:universal.enabled,predecessor,
   schemaVersion:schema?Number(schema.version):null,control,universal,catchup,residual,
   films:films?Number(films.n):null,presentPending:present?Number(present.n):null,
   leaseUntil:monitor.leaseUntil??null,dueFilms:monitor.due?.films??null,monitor};
 }
 if(params.operatorSha256!==operatorSha256())throw new OperatorStop('operator_digest_mismatch',3);
 if(ctx.track)ctx.track('none');
 // `setUniversalEnabled` re-reads the control itself; the revision handed to it is read here, immediately before
 // the call, and any movement in between refuses as `revision_moved` inside the module.
 if(command==='enable'||command==='disable'){
  const before=await readControl(binding);
  const result=await setUniversalEnabled(binding,{enabled:command==='enable',expectedRevision:before.revision,by:`${params.by} go:${params.go}`,at});
  return {operation:command,at,operatorSha256:operatorSha256(),...result};
 }
 if(command==='open-catchup'){
  // ADR decision 9 order: the catch-up opens only under the flag. This read is a FAST REFUSAL only; the authority is the
  // universal predicate inside the open statement itself, so a flag clear after this read writes nothing. Fail closed on
  // an unreadable or malformed capability (it never falls through to the write path).
  const universal=await readUniversal(binding);
  if(universal.schema!=='present')return {operation:command,at,operatorSha256:operatorSha256(),outcome:universal.schema==='absent'?'schema_missing':'rejected',reason:'universal_schema_'+universal.schema,catchup:null};
  if(!universal.enabled)return {operation:command,at,operatorSha256:operatorSha256(),outcome:'flag_off',catchup:await readCatchup(binding)};
  const predecessor=parsePredecessor(params.predecessor);
  const result=await openCatchup(binding,{now:at,predecessor});
  return {operation:command,at,operatorSha256:operatorSha256(),...result};
 }
 throw new OperatorStop('usage',2);
}

// `absent` or `closed:<pass>:<revision>`: the catch-up row state the GO was given (printed by `--status` as `predecessor`).
export function parsePredecessor(text){
 if(text==='absent')return {state:'absent'};
 const match=/^closed:(\d{1,9}):(\d{1,9})$/.exec(text||'');
 if(!match)throw new OperatorStop('predecessor_required',2);
 return {state:'closed',pass:Number(match[1]),revision:Number(match[2])};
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
 if(parsed.confirm!==CONFIRM[command])throw new OperatorStop('confirm',2);
 if(!/^[A-Za-z0-9._:@+-]{1,120}$/.test(parsed.by||''))throw new OperatorStop('usage',2);
 if(!/^https:\/\/[^\s]{8,300}$/.test(parsed.go||''))throw new OperatorStop('go_reference_required',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))throw new OperatorStop('usage',2);
 if(command==='open-catchup')parsePredecessor(parsed.predecessor);
 else if(parsed.predecessor!==undefined)throw new OperatorStop('usage',2);
 // The actor string written to the control is `<by> go:<link>`; the column refuses over 200 characters.
 if(parsed.by.length+4+parsed.go.length>200)throw new OperatorStop('usage',2);
 return {command,params:{by:parsed.by,go:parsed.go,operatorSha256:parsed.operatorSha256,...(command==='open-catchup'?{predecessor:parsed.predecessor}:{})}};
}

export async function runCatalogEnrichmentUniversalProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,now=()=>Date.now(),deps=null}={}){
 const ctx={writeState:'none',bookmark:null};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding,adapterTarget=null,tracked=null;
  if(deps)({binding}=deps);
  else{
   adapterTarget=productionTarget(env);
   if(adapterTarget.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   const adapter=createD1Adapter({target:adapterTarget,databaseId:PRODUCTION_DATABASE_ID,fetchImpl,retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   tracked=trackProductionWrites(adapter,ctx);
   binding=strictBinding(createPublishedBinding(tracked),adapter);
   // The Time Travel bookmark before the write is the recovery point; no restore without a separate GO.
   if(parsed.command!=='status')ctx.bookmark=await readBookmark(adapterTarget,fetchImpl);
  }
  const result=await execute(parsed.command,{binding,now,ctx:{track:state=>{if(!tracked)ctx.writeState=state;}},params:parsed.params});
  let after=null;
  if(parsed.command!=='status'&&adapterTarget)try{after=await readBookmark(adapterTarget,fetchImpl);}catch{after=null;}
  const bookmarks={...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})};
  if(parsed.command==='status')return {exit:0,result:{...result,...bookmarks}};
  const verdict=judge(parsed.command,result,ctx.writeState==='committed'||ctx.writeState==='unknown');
  return {exit:verdict.exit,result:{...result,...bookmarks,writeState:verdict.writeState,writes:verdict.writes,transport:{lastBatch:ctx.writeState},...(verdict.exit?{reason:result.reason||result.outcome,retry:false}:{})}};
 }catch(error){
  const stop=normalize(error);
  const sent=ctx.writeState==='committed'||ctx.writeState==='unknown';
  const writeState=sent?'unknown':'none';
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:sent?null:false,transport:{lastBatch:ctx.writeState},...(sent?{retry:false}:{}),...(stop.details&&Object.keys(stop.details).length?{details:stop.details}:{}),...(ctx.bookmark?{bookmark:ctx.bookmark}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCatalogEnrichmentUniversalProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
