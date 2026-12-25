// AIR-891 (ADR 0245 decision 16, node P11): the owner-gated operator of the CLOSURE steps of the cutover that already exist: preflight, acknowledging a tail of empty journal commits, the fence, its readback
// and the reopen. It composes the fence/reopen statements of the P18 contract and the acknowledgement statements of P8; it owns no mechanism of its own.
// It CANNOT flip the authority: there is no flip mode. `FLIP_BLOCKERS` names what is missing. Default invocation is inert; --status and --verify are SELECT only. Runbook: docs/runbooks/prediction-cutover-closure.md.
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import * as MC from '../src/prediction-migration-control.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readTarget} from './d1-adapter.mjs';

export const PRODUCTION_DATABASE_ID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
export const CONFIRM=Object.freeze({'advance-markers':'ack-advance',fence:'fence',reopen:'reopen'});
export const FLIP_BLOCKERS=Object.freeze([
 'no_film_id_marker: nothing persisted says "film_id serves"; the runner cutover seam and the Worker route seam have no provider',
 'new_writers_refused_under_fence: the film.id repository and the run writer require control state open and marker mode d1; a fenced control row and fenced markers refuse them',
 'runtime_not_assembled: the P5/P6 planner, runner and providers are not wired into the Worker or the MCP prediction tools',
 'final_parity_not_wired: scripts/prediction-shadow-final-parity.mjs produces the bound result, but no flip step runs it or calls completion()',
]);

export class CutoverStop extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='CutoverStop';this.code=code;}}
const stop=(code,detail)=>{throw new CutoverStop(code,detail);};
const cas=(sql,params=[])=>['UPDATE prediction_domain_cas SET ok=(SELECT '+sql+') WHERE id=1',params];
const rows=async(db,sql,...params)=>(await db.prepare(sql).bind(...params).all()).results||[];
const batch=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));

export function parseArgs(argv){
 const out={mode:'inert',target:null,confirm:null,epoch:null,journalHead:null,stageRows:0};
 for(let i=0;i<argv.length;i++){
  const arg=argv[i];
  if(['--status','--verify','--advance-markers','--fence','--reopen'].includes(arg)){if(out.mode!=='inert')stop('argument_conflict',arg);out.mode=arg.slice(2);}
  else if(arg==='--target')out.target=argv[++i];
  else if(arg==='--confirm')out.confirm=argv[++i];
  else if(['--epoch','--journal-head','--stage-rows'].includes(arg)){
   const raw=argv[++i],value=Number(raw);
   if(!/^\d+$/.test(raw??'')||!Number.isSafeInteger(value))stop('argument_invalid',arg);
   out[arg==='--epoch'?'epoch':arg==='--journal-head'?'journalHead':'stageRows']=value;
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
 return {control,passId,ack,head:head||{seq:0,kind:null},tail,liveLeases:Number(liveLeases),stage};
}

// What stands between the live state and the fence. An unacknowledged tail of commit markers is fixed by --advance-markers; any typed event needs the absorbing supplement.
export function fenceBlockers(seen,{stageRows=0}={}){
 const {control,ack,head,tail,liveLeases,stage}=seen,out=[];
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
 if(stage.length!==stageRows)out.push('stage_count_differs');
 return out;
}

const report=(mode,seen,extra)=>({kind:'prediction_cutover_'+mode,wrote:false,
 control:{state:seen.control.state,journalActive:seen.control.journalActive,fenceEpoch:seen.control.fenceEpoch,newCommits:seen.control.newCommits,modes:seen.control.modes,counters:seen.control.counters},
 journalHead:seen.head.seq,ack:seen.ack?{appliedSeq:seen.ack.appliedSeq,applied:seen.ack.applied}:null,tail:seen.tail,liveLeases:seen.liveLeases,stage:seen.stage,cutoverReady:false,flipBlockers:FLIP_BLOCKERS,...extra});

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
  ...MC.fenceStatements(epoch),
 ];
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

export async function runCutover({args,db,now=()=>Date.now()}){
 if(!args||args.mode==='inert')return {kind:'inert',wrote:false,detail:'default invocation reads and writes nothing'};
 if(args.target!=='iptv')stop('target_required','--target iptv');
 const {mode}=args;
 if(mode in CONFIRM&&args.confirm!==CONFIRM[mode])stop('go_required','--confirm '+CONFIRM[mode]);
 if((mode==='fence'||mode==='reopen'||mode==='verify')&&args.epoch===null)stop('go_required','--epoch');
 if(mode==='fence'&&args.journalHead===null)stop('go_required','--journal-head');
 // reopen is the way out of a fence: its statements carry their own guards and go first, so a failing preflight read cannot block it
 if(mode==='reopen'){
  await batch(db,MC.reopenStatements(args.epoch));
  return report(mode,await readBack(db,now(),'the reopen'),{wrote:true});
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
  db=createHttpD1Env({endpoint:target.endpoint,accountId:target.accountId,apiToken:target.apiToken,databaseId:target.databaseId}).env.DB;
 }
 process.stdout.write(JSON.stringify(await runCutover({args,db}),null,1)+'\n');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{process.stderr.write(String(error.code||'')+' '+String(error.message||error).slice(0,300)+'\n');process.exitCode=1;});
