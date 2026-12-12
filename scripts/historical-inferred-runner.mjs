#!/usr/bin/env node
// ADR 0255 / AIR-930 (card H1): the OFFLINE, DORMANT operator contract of the `historical_inferred_v1` claims for the later H2 (dry run) and H3 (owner-gated apply). Merging it authorizes NOTHING: it is never run in H1, it holds no
// production binding and no credential, it calls no upstream and it reads or writes no production data. The H2/H3 executor supplies the live binding in its own authorized session (`--env-module`, a module exporting `createEnv()`),
// the private cohort file (`--cohort`, the pinned original pre-ADR freeze, kept outside GitHub) and the private pin file (`--pin`).
//
// CONTRACT (docs/runbooks/historical-inferred-claims.md):
//  * dry_run (default): plans every pair in the file with `planHistoricalInferredClaim`, writes nothing, prints counts by verdict/reason/basis and the digests an apply must pin. Never any lid, movie id or Film id.
//  * apply (`--apply --confirm-go --request-id <id>` plus `--expected-count`, `--expected-cohort-digest`, `--expected-plan-digest`): derives the plan again, refuses with ZERO writes on any difference, then writes ONE pair after another and
//    STOPS at the first pair that is not proved (`stopped`), after at most HISTORICAL_RUN_CAP pairs; the unprocessed remainder is reported as `remaining` (never dropped). A strict readback follows (`verifyHistoricalClaim` per written pair);
//    an unreadable readback is `unverified`, never `complete`.
//  * replay: a pair already written is `already` (a no-op); the same pinned plan is therefore safe to run again. A pair whose receipt is unsettled is never retried here (`noReplay`).
//  * the output is aggregate-only; the per-pair detail goes to the PRIVATE `--detail-out` file when given.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {HISTORICAL_RUN_CAP,applyHistoricalInferredClaim,cohortDigestOf,normalizeCohortEntry,normalizePin,planHistoricalInferredClaim,ruleDigest,verifyHistoricalClaim} from '../src/historical-inferred-claim.js';
import {digestOf} from '../src/canonical-receipts.js';

const tally=(list,key)=>{const out={};for(const item of list){const k=key(item);out[k]=(out[k]||0)+1;}return Object.fromEntries(Object.entries(out).sort());};
// The digest of a plan: the sorted per-pair (entry digest, verdict, reason, basis, evidence key) lines. An apply pins it, so any movement of a source between the dry run and the apply refuses the run.
async function planDigestOf(plans){
 const lines=plans.map(p=>[p.entryDigest,p.verdict,p.reason,p.basis||'',p.evidenceKey||''].join('|')).sort();
 return digestOf({v:1,lines});
}
async function planAll(env,entries,pin,candidates){
 const plans=[];
 for(const entry of entries){
  const plan=await planHistoricalInferredClaim(env,{entry,pin,candidates});
  const {guards:_guards,...rest}=plan;
  plans.push({...rest,entry,entryDigest:await digestOf({e:entry})});
 }
 return plans;
}
const summary=plans=>({count:plans.length,verdicts:tally(plans,p=>p.verdict),reasons:tally(plans,p=>p.reason),already:plans.filter(p=>p.already).length,bases:tally(plans.filter(p=>p.verdict==='pass'&&!p.already),p=>p.basis||'unknown')});

// entries: raw cohort entries (see normalizeCohortEntry). options: {apply, confirmGo, requestId, expected:{count,cohortDigest,planDigest}, candidates, now, event}.
export async function runHistoricalInferred(env,{entries,pin,candidates,apply=false,confirmGo=false,requestId=null,expected={},now,event}={}){
 const normalized=[];
 for(const raw of entries){const c=normalizeCohortEntry(raw);if(!c.ok)return {state:'refused',reason:'cohort_entry_'+c.reason};normalized.push(c.entry);}
 const pinned=await normalizePin(pin);
 if(!pinned.ok)return {state:'refused',reason:pinned.reason};
 const cohortDigest=await cohortDigestOf(normalized);
 if(cohortDigest!==pinned.pin.cohortDigest)return {state:'refused',reason:'cohort_digest_mismatch'};
 const plans=await planAll(env,normalized,pinned.pin,candidates);
 const planDigest=await planDigestOf(plans);
 const base={cohortDigest,planDigest,ruleDigest:await ruleDigest(),runCap:HISTORICAL_RUN_CAP,...summary(plans)};
 if(!apply)return {state:'dry_run',writes:0,...base};
 if(!confirmGo||typeof requestId!=='string'||!requestId.trim())return {state:'refused',reason:'apply_gate_missing',writes:0};
 if(expected.count!==plans.length||expected.cohortDigest!==cohortDigest||expected.planDigest!==planDigest)return {state:'refused',reason:'pin_mismatch',writes:0,...base};
 const todo=plans.filter(p=>p.verdict==='pass'&&!p.already);
 const batch=todo.slice(0,HISTORICAL_RUN_CAP);
 const out={written:0,already:plans.filter(p=>p.already).length,unknown:0,stopped:null};
 const detail=[];
 for(const plan of batch){
  const result=await applyHistoricalInferredClaim(env,{event:event||('historical-inferred:'+requestId),entry:plan.entry,pin:pinned.pin,candidates,now,expectedFilmId:plan.filmId,noReplay:true});
  detail.push({entryDigest:plan.entryDigest,state:result.state,reason:result.reason||null});
  if(result.state==='written')out.written++;
  else if(result.state==='already')out.already++;
  else{if(result.state==='unknown')out.unknown++;out.stopped={entryDigest:plan.entryDigest,state:result.state,reason:result.reason||null};break;}
 }
 // Strict readback of what was written in this run: any unverifiable pair makes the run `unverified`.
 let verified=0,unverified=0;
 for(const item of detail.filter(d=>d.state==='written')){
  const plan=plans.find(p=>p.entryDigest===item.entryDigest);
  let back;
  try{back=await verifyHistoricalClaim(env,{lid:plan.entry.letterboxd,tmdb:plan.entry.tmdb,filmId:plan.filmId,evidenceKey:plan.evidenceKey});}catch{back={ok:false};}
  if(back.ok)verified++;else unverified++;
 }
 const remaining=todo.length-out.written;
 const complete=!out.stopped&&unverified===0&&out.unknown===0&&remaining===0;
 return {state:complete?'complete':(out.stopped?'stopped':(unverified?'unverified':'partial')),...base,...out,verified,unverified,remaining,detail};
}

async function main(argv){
 const args=new Map();
 for(let i=0;i<argv.length;i++){const a=argv[i];if(!a.startsWith('--'))continue;const next=argv[i+1];if(next&&!next.startsWith('--')){args.set(a,next);i++;}else args.set(a,true);}
 const need=name=>{if(!args.get(name))throw new Error('missing '+name);return args.get(name);};
 const entries=JSON.parse(fs.readFileSync(need('--cohort'),'utf8'));
 const pin=JSON.parse(fs.readFileSync(need('--pin'),'utf8'));
 const mod=await import(pathToFileURL(need('--env-module')).href);
 const env=await mod.createEnv();
 const result=await runHistoricalInferred(env,{entries,pin,candidates:mod.candidates,apply:!!args.get('--apply'),confirmGo:!!args.get('--confirm-go'),requestId:args.get('--request-id')||null,
  expected:{count:args.has('--expected-count')?Number(args.get('--expected-count')):undefined,cohortDigest:args.get('--expected-cohort-digest'),planDigest:args.get('--expected-plan-digest')}});
 const {detail,...aggregate}=result;
 if(detail&&args.get('--detail-out'))fs.writeFileSync(args.get('--detail-out'),JSON.stringify(detail,null,1),{mode:0o600});
 console.log(JSON.stringify(aggregate,null,1));
 process.exit(['dry_run','complete'].includes(result.state)?0:2);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main(process.argv.slice(2)).catch(error=>{console.error('error:',error.code||error.message);process.exit(1);});
