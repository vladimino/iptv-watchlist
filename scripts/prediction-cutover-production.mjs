// AIR-891 (ADR 0245 decision 16, nodes P11 and P11a): the owner-gated operator of the cutover: preflight, acknowledging a tail of empty journal commits, the fence, its readback, the reopen,
// the flip of the serving marker (migration 0109) and its reversal. It composes the fence/reopen/completion statements of the P18 contract, the acknowledgement statements of P8 and the final parity
// producer; it owns no mechanism of its own. Default invocation is inert; --status and --verify are SELECT only. Runbook: docs/runbooks/prediction-cutover-closure.md.
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import * as MC from '../src/prediction-migration-control.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import {readServing} from '../src/film-prediction-serving.js';
import {isOpenForeignRun} from '../src/film-prediction-runner.js';
import {finalParity} from './prediction-shadow-final-parity.mjs';
import {PREDICTION_WIRING_LINE} from './bundle-scope.mjs';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readTarget} from './d1-adapter.mjs';

export const PRODUCTION_DATABASE_ID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
export const CONFIRM=Object.freeze({'advance-markers':'ack-advance',fence:'fence',reopen:'reopen',flip:'flip',unflip:'unflip'});
// What the repository itself still lacks for a flip. It empties when the runtime assembly of P11 lands: the bundle seam must read the marker and the runner, planner and providers must be wired.
export const RUNTIME_BLOCKERS=Object.freeze(PREDICTION_WIRING_LINE.includes('MARKER_SEAM')?[]:[
 'runtime_not_assembled: the Worker bundle still names the dormant route seam, and the P5/P6 planner, runner and providers are not wired into the Worker or the MCP prediction tools',
]);

// Documented D1 bounds the flip batch is checked against before it is sent (queries per invocation on Workers Paid, bound parameters per query, statement text, one value).
export const FLIP_LIMITS=Object.freeze({statements:1000,parametersPerStatement:100,sqlBytes:100000,valueBytes:2000000});
const bytes=text=>new TextEncoder().encode(text).length;
// Current owners (a present pointer's version and fingerprint generation) with no basis row. ADR 0245 decision 16 requires baseline coverage before the writers reopen; an owner whose current inputs cannot be proven
// gets no row (`counts.unproven` of the P10 dry run), so the flip names that reviewed number (--unbased-owners) and refuses any other.
export const UNBASED_OWNERS_SQL=`(SELECT COUNT(*) FROM film_prediction_pointer p WHERE p.state='present' AND p.version_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM film_prediction_basis b WHERE b.film_id=p.film_id AND b.version_id=p.version_id))
 +(SELECT COUNT(*) FROM film_prediction_pointer p WHERE p.state='present' AND p.current_fingerprint_generation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM film_prediction_basis b WHERE b.film_id=p.film_id AND b.generation_event_id=p.current_fingerprint_generation_id))`;

export function measureBatch(statements,limits=FLIP_LIMITS){
 const seen={statements:statements.length,parametersPerStatement:0,sqlBytes:0,valueBytes:0};
 for(const [sql,params=[]] of statements){
  seen.parametersPerStatement=Math.max(seen.parametersPerStatement,params.length);
  seen.sqlBytes=Math.max(seen.sqlBytes,bytes(sql));
  for(const value of params)if(typeof value==='string')seen.valueBytes=Math.max(seen.valueBytes,bytes(value));
 }
 return {...seen,over:Object.keys(limits).filter(name=>seen[name]>limits[name])};
}

export class CutoverStop extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='CutoverStop';this.code=code;}}
const stop=(code,detail)=>{throw new CutoverStop(code,detail);};
const cas=(sql,params=[])=>['UPDATE prediction_domain_cas SET ok=(SELECT '+sql+') WHERE id=1',params];
const rows=async(db,sql,...params)=>(await db.prepare(sql).bind(...params).all()).results||[];
const batch=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));

export function parseArgs(argv){
 const out={mode:'inert',target:null,confirm:null,epoch:null,journalHead:null,generation:null,stageRows:0,unbasedOwners:0};
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(['--status','--verify','--advance-markers','--fence','--reopen','--flip','--unflip'].includes(arg)){if(out.mode!=='inert')stop('argument_conflict',arg);out.mode=arg.slice(2);}
  else if(arg==='--target')out.target=argv[++i];
  else if(arg==='--confirm')out.confirm=argv[++i];
  else if(['--epoch','--journal-head','--generation','--stage-rows','--unbased-owners'].includes(arg)){
   const raw=argv[++i],value=Number(raw);
   if(!/^\d+$/.test(raw??'')||!Number.isSafeInteger(value))stop('argument_invalid',arg);
   out[{'--epoch':'epoch','--journal-head':'journalHead','--generation':'generation','--stage-rows':'stageRows','--unbased-owners':'unbasedOwners'}[arg]]=value;
  }else stop('argument_unknown',arg);
 }
 return out;
}

async function observe(db,nowMs){
 const control=await MC.readControl(db);
 const passId=MC.passIdOf(control);
 const [stored]=await rows(db,'SELECT applied_seq, last_commit_id, applied_main, applied_aux, applied_recovery, binding_digest, baseline_receipt, coverage_json FROM prediction_shadow_ack WHERE pass_id=?',passId);
 const ack=stored?{passId,appliedSeq:stored.applied_seq,lastCommitId:stored.last_commit_id,applied:{main:stored.applied_main,aux:stored.applied_aux,recovery:stored.applied_recovery},bindingDigest:stored.binding_digest,baselineReceipt:stored.baseline_receipt,coverage:stored.coverage_json?JSON.parse(stored.coverage_json):undefined}:null;
 const [head]=await rows(db,'SELECT seq, kind FROM prediction_change_journal ORDER BY seq DESC LIMIT 1');
 const tail=ack?await rows(db,'SELECT family, COUNT(*) AS n FROM prediction_change_journal WHERE seq>? GROUP BY family ORDER BY family',ack.appliedSeq):[];
 const [{n:liveLeases}]=await rows(db,'SELECT COUNT(*) AS n FROM prediction_lease WHERE expires_at>?',nowMs);
 const stage=await rows(db,'SELECT film_id AS filmId, item_digest AS itemDigest, held_by_run_id AS heldByRunId FROM prediction_batch_stage ORDER BY position');
 const [latest]=await rows(db,'SELECT run_id AS runId, document_json AS document FROM prediction_run WHERE latest=1');
 const run=latest&&JSON.parse(latest.document);
 const openLegacyRun=run&&isOpenForeignRun(run)?{runId:latest.runId,status:run.status}:null;
 const [{n:unbasedOwners}]=await rows(db,'SELECT '+UNBASED_OWNERS_SQL+' AS n');
 return {control,passId,ack,head:head||{seq:0,kind:null},tail,liveLeases:Number(liveLeases),stage,openLegacyRun,unbasedOwners:Number(unbasedOwners),serving:await readServing(db)};
}

// What stands between the live state and the fence. An unacknowledged tail of commit markers is fixed by --advance-markers; any typed event needs the absorbing supplement.
export function fenceBlockers(seen,{stageRows=0}={}){
 const {control,ack,head,tail,liveLeases,stage}=seen,out=[];
 if(seen.serving.keyScheme!=='legacy')out.push('serving_film_id');
 if(!control.journalActive)out.push('journal_inactive');
 if(control.state!=='open')out.push('not_open');
 if(control.newCommits!==0)out.push('new_authority_already_committed');
 if(control.modes.main!=='d1'||control.modes.aux!=='d1')out.push('authority_not_d1');
 if(!ack)out.push('no_acknowledgement');
 else if(tail.some(row=>row.family!=='commit'))out.push('unabsorbed_events');
 else if(ack.appliedSeq!==head.seq)out.push('unacknowledged_commit_markers');
 // a stream counter that moved without its commit marker being acknowledged is not caught by the sequence alone
 else if(MC.STREAMS.some(k=>ack.applied[k]!==control.counters[k]))out.push('counters_past_acknowledgement');
 if(liveLeases)out.push('live_lease');
 if(seen.openLegacyRun)out.push('legacy_run_open');
 if(stage.length!==stageRows)out.push('stage_count_differs');
 return out;
}

const report=(mode,seen,extra)=>({kind:'prediction_cutover_'+mode,wrote:false,
 control:{state:seen.control.state,journalActive:seen.control.journalActive,fenceEpoch:seen.control.fenceEpoch,newCommits:seen.control.newCommits,modes:seen.control.modes,counters:seen.control.counters},
 journalHead:seen.head.seq,serving:seen.serving,ack:seen.ack?{appliedSeq:seen.ack.appliedSeq,applied:seen.ack.applied}:null,tail:seen.tail,liveLeases:seen.liveLeases,stage:seen.stage,openLegacyRun:seen.openLegacyRun,unbasedOwners:seen.unbasedOwners,flipBlockers:RUNTIME_BLOCKERS,...extra});

// The acknowledgement moves over commits that carry no event at all (lease and queue-document saves): there is nothing to import, so no corpus pass is needed. One typed event anywhere past the position refuses it in the same batch.
async function advanceMarkers(db,seen,at){
 const {control,ack,head,tail,passId}=seen;
 if(!ack)stop('no_acknowledgement');
 if(tail.some(row=>row.family!=='commit'))stop('unabsorbed_events',tail.map(row=>row.family).join(','));
 if(ack.appliedSeq===head.seq)return {wrote:false,appliedSeq:ack.appliedSeq};
 if(head.kind!=='commit')stop('journal_head_incomplete');
 const [{commit_id:lastCommitId}]=await rows(db,'SELECT commit_id FROM prediction_change_journal WHERE seq=?',head.seq);
 // the token fields the acknowledgement guard pins, taken from the live control row; the stored binding and receipt are kept
 const token={passId,activatedSeq:control.activatedSeq,baselines:control.baselines,fenceEpoch:control.fenceEpoch,modes:control.modes};
 const applied=await SB.appliedVectorAudit(db,token,head.seq);
 await batch(db,[
  cas("COUNT(*)=0 FROM prediction_change_journal WHERE seq>? AND family<>'commit'",[ack.appliedSeq]),
  cas('COALESCE(MAX(seq),0)=? FROM prediction_change_journal',[head.seq]),
  ...SB.ackStatements({previous:ack,next:{passId,appliedSeq:head.seq,lastCommitId,applied},operation:{token,digest:ack.bindingDigest},baselineReceipt:ack.baselineReceipt,coverage:ack.coverage,at}),
 ]);
 return {wrote:true,appliedSeq:head.seq};
}

// The fence batch carries its own quiescence proof: a commit, a lease or a staged row that appeared after the preflight rolls the whole batch back.
function fenceBatch(seen,{epoch,journalHead,stageRows},nowMs){
 return [
  cas('COALESCE(MAX(seq),0)=? FROM prediction_change_journal',[journalHead]),
  cas('COUNT(*) FROM prediction_shadow_ack WHERE pass_id=? AND applied_seq=?',[seen.passId,journalHead]),
  cas('COUNT(*) FROM prediction_shadow_ack WHERE pass_id=? AND applied_main=(SELECT generation FROM prediction_domain_authority WHERE id=1) AND applied_aux=(SELECT generation FROM prediction_aux_authority WHERE id=1) AND applied_recovery=(SELECT revision FROM prediction_recovery_revision WHERE id=1)',[seen.passId]),
  cas('COUNT(*)=0 FROM prediction_lease WHERE expires_at>?',[nowMs]),
  cas('COUNT(*)=? FROM prediction_batch_stage',[stageRows]),
  ...(seen.serving.installed?[cas("COUNT(*) FROM prediction_serving WHERE id=1 AND key_scheme='legacy'")]:[]),
  ...MC.fenceStatements(epoch),
 ];
}

// The flip is ONE batch: the completion token is re-proved fact by fact, the marker moves while the closure is still fenced, and the same batch reopens the writers. Any moved fact rolls all of it back.
export function flipBatch(token,{generation,stageRows,unbasedOwners=0},nowMs){
 return [
  ...MC.completionFence(token),
  cas("COUNT(*) FROM prediction_serving WHERE id=1 AND key_scheme='legacy' AND generation=? AND new_commits=0",[generation]),
  cas('COUNT(*)=0 FROM prediction_lease WHERE expires_at>?',[nowMs]),
  cas('COUNT(*)=? FROM prediction_batch_stage',[stageRows]),
  cas('('+UNBASED_OWNERS_SQL+')=?',[unbasedOwners]),
  ["UPDATE prediction_serving SET key_scheme='film_id', generation=generation+1 WHERE id=1 AND key_scheme='legacy' AND generation=?",[generation]],
  ...MC.reopenStatements(token.control.fenceEpoch),
  cas("COUNT(*) FROM prediction_serving WHERE id=1 AND key_scheme='film_id' AND generation=?",[generation+1]),
 ];
}
// The way back, while nothing was committed under film_id (the marker row and its trigger hold that fact). Legacy rows were not touched, so the legacy authority resumes as it was.
export function unflipBatch({generation,stageRows},nowMs){
 return [
  cas("COUNT(*) FROM prediction_serving WHERE id=1 AND key_scheme='film_id' AND generation=? AND new_commits=0",[generation]),
  cas("COUNT(*) FROM prediction_migration_control WHERE id=1 AND state='open' AND new_commits=0"),
  cas('COUNT(*)=0 FROM prediction_lease WHERE expires_at>?',[nowMs]),
  cas('COUNT(*)=? FROM prediction_batch_stage',[stageRows]),
  ["UPDATE prediction_serving SET key_scheme='legacy', generation=generation+1 WHERE id=1 AND key_scheme='film_id' AND generation=? AND new_commits=0",[generation]],
  cas("COUNT(*) FROM prediction_serving WHERE id=1 AND key_scheme='legacy' AND generation=?",[generation+1]),
 ];
}

// The completion() of the P18 contract over a FRESH final parity, the stored acknowledgement and a coverage walked now (never the stored checkpoint).
async function proveCompletion(db,seen){
 const parity=await finalParity(db);
 if(!parity.done)return {refused:'final_parity_not_done',blockers:parity.blockers};
 const control=await MC.readControl(db);
 const ack=seen.ack&&{passId:seen.ack.passId,appliedSeq:seen.ack.appliedSeq,lastCommitId:seen.ack.lastCommitId};
 const checkpoint=await MC.resumePass(db,MC.startPass(control),control,ack);
 let coverage=null,position;
 do{
  position=coverage&&JSON.stringify(coverage.checkpoint.verified);
  coverage=await MC.verifyCoverage(db,control,coverage?.checkpoint,{limit:MC.MAX_PAGE});
 }while(coverage.ok&&!coverage.complete&&position!==JSON.stringify(coverage.checkpoint.verified));
 const done=await MC.completion(db,checkpoint,{ack,coverage,finalParity:parity,films:parity.films,identityScope:parity.identityScope});
 if(!done.exact)return {refused:'completion_not_exact',blockers:done.reasons};
 return {token:done.completionToken,parityDigest:parity.digest,films:parity.films.length};
}

// A batch that committed is never reported as a plain failure: if the readback after it fails, say that the write may have landed.
async function readBack(db,nowMs,written){
 try{return await observe(db,nowMs);}
 catch(error){return stop('write_may_have_landed',written+' was sent and accepted; the readback failed ('+String(error?.message||error).slice(0,160)+'). Read --status before repeating anything');}
}

export function productionTarget(env){
 const target=readTarget(env);
 if(target.databaseId!==PRODUCTION_DATABASE_ID)stop('target_mismatch','production database iptv only');
 return target;
}

export async function runCutover({args,db,now=()=>Date.now(),runtimeBlockers=RUNTIME_BLOCKERS,limits=FLIP_LIMITS}){
 if(!args||args.mode==='inert')return {kind:'inert',wrote:false,detail:'default invocation reads and writes nothing'};
 if(args.target!=='iptv')stop('target_required','--target iptv');
 const {mode}=args;
 if(mode in CONFIRM&&args.confirm!==CONFIRM[mode])stop('go_required','--confirm '+CONFIRM[mode]);
 if((mode==='fence'||mode==='reopen'||mode==='verify'||mode==='flip')&&args.epoch===null)stop('go_required','--epoch');
 if(mode==='fence'&&args.journalHead===null)stop('go_required','--journal-head');
 // reopen is the way out of a fence: its statements carry their own guards and go first, so a failing preflight read cannot block it
 if(mode==='reopen'){
  await batch(db,MC.reopenStatements(args.epoch));
  return report(mode,await readBack(db,now(),'the reopen'),{wrote:true});
 }
 if(mode==='unflip'){
  if(args.generation===null)stop('go_required','--generation');
  await batch(db,unflipBatch(args,now()));
  return report(mode,await readBack(db,now(),'the reversal'),{wrote:true});
 }
 const seen=await observe(db,now());
 if(mode==='status')return report(mode,seen,{fenceBlockers:fenceBlockers(seen,args)});
 if(mode==='verify'){
  // --epoch is the epoch the fence PRODUCED
  const problems=[];
  if(seen.control.state!=='fenced')problems.push('not_fenced');
  if(seen.control.fenceEpoch!==args.epoch)problems.push('epoch_differs');
  if(seen.control.modes.main!=='fenced'||seen.control.modes.aux!=='fenced')problems.push('markers_not_fenced');
  if(seen.control.newCommits!==0)problems.push('new_authority_already_committed');
  if(!seen.ack||seen.ack.appliedSeq!==seen.head.seq)problems.push('journal_past_acknowledgement');
  else if(['main','aux','recovery'].some(k=>seen.ack.applied[k]!==seen.control.counters[k]))problems.push('counters_past_acknowledgement');
  return report(mode,seen,{problems});
 }
 if(mode==='advance-markers'){
  if(seen.control.state!=='open')stop('not_open');
  const done=await advanceMarkers(db,seen,new Date(now()).toISOString());
  return report(mode,done.wrote?await readBack(db,now(),'the acknowledgement'):await observe(db,now()),done);
 }
// flip: --epoch is the epoch the fence PRODUCED
 if(mode==='flip'){
  const blockers=[...runtimeBlockers];
  if(!seen.serving.installed)blockers.push('serving_marker_missing');
  else if(seen.serving.keyScheme!=='legacy')blockers.push('already_film_id');
  if(seen.control.state!=='fenced')blockers.push('not_fenced');
  if(seen.control.fenceEpoch!==args.epoch)blockers.push('epoch_differs');
  if(seen.control.newCommits!==0)blockers.push('new_authority_already_committed');
  if(!seen.ack||seen.ack.appliedSeq!==seen.head.seq)blockers.push('journal_past_acknowledgement');
  else if(MC.STREAMS.some(k=>seen.ack.applied[k]!==seen.control.counters[k]))blockers.push('counters_past_acknowledgement');
  if(seen.liveLeases)blockers.push('live_lease');
  if(seen.stage.length!==args.stageRows)blockers.push('stage_count_differs');
  if(seen.openLegacyRun)blockers.push('legacy_run_open');
  if(seen.unbasedOwners!==args.unbasedOwners)blockers.push('unbased_owner_count_differs');
  if(blockers.length)return report(mode,seen,{problem:'flip_refused',blockers});
  const proof=await proveCompletion(db,seen);
  if(proof.refused)return report(mode,seen,{problem:proof.refused,blockers:proof.blockers});
  const statements=flipBatch(proof.token,{generation:seen.serving.generation,stageRows:args.stageRows,unbasedOwners:args.unbasedOwners},now());
  const measured=measureBatch(statements,limits);
  if(measured.over.length)return report(mode,seen,{problem:'batch_exceeds_limits',blockers:measured.over,batch:measured});
  await batch(db,statements);
  const after=await readBack(db,now(),'the flip');
  return report(mode,after,{wrote:true,batch:measured,parityDigest:proof.parityDigest,films:proof.films,revertWith:'--unflip --generation '+after.serving.generation+' (only while serving.newCommits is 0)'});
 }
 // fence
 const blockers=fenceBlockers(seen,args);
 if(seen.control.fenceEpoch!==args.epoch)blockers.push('epoch_differs');
 if(seen.head.seq!==args.journalHead)blockers.push('journal_head_differs');
 if(blockers.length)return report(mode,seen,{problem:'fence_refused',blockers});
 await batch(db,fenceBatch(seen,args,now()));
 return report(mode,await readBack(db,now(),'the fence'),{wrote:true,fenceEpoch:args.epoch+1,reopenWith:'--reopen --epoch '+(args.epoch+1)});
}

async function main(){
 const args=parseArgs(process.argv.slice(2));
 let db=null;
 if(args.mode!=='inert'){
  const target=productionTarget(process.env);
  // the final parity and the completion of a flip read the whole corpus in many pages
  db=createHttpD1Env({endpoint:target.endpoint,accountId:target.accountId,apiToken:target.apiToken,databaseId:target.databaseId,budget:{requests:2000,statements:20000}}).env.DB;
 }
 process.stdout.write(JSON.stringify(await runCutover({args,db}),null,1)+'\n');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{process.stderr.write(String(error.code||'')+' '+String(error.message||error).slice(0,300)+'\n');process.exitCode=1;});
