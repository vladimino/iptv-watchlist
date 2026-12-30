#!/usr/bin/env node
// AIR-984: read-only CI timing and flake telemetry for .github/workflows/ci.yml (method: docs/process/ci-telemetry.md).
// Reads recent runs through `gh api` (GitHub REST only), prints informational return-to-TIA triggers R1 and R2
// (docs/evidence/ci/air-669-tia-baseline-2026-12-21.md section 6). Not a required check, not a gate, writes nothing but --save-bundle.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

// Runs up to the four-shard change have the first three jobs only; the "of 3" names are kept because they are required checks.
export const CORE_JOBS=Object.freeze(['Test and build','Test shard 2 of 3','Test shard 3 of 3','Test shard 4 of 4']);
export const LEGACY_CORE_JOBS=Object.freeze(CORE_JOBS.slice(0,3));
const FOURTH=CORE_JOBS[3];
// Creation time of the oldest known run that has the fourth job. A later run without it lacks a shard; it is not an old three-shard run.
export function fourShardsSince(entries){
 const times=entries.filter(e=>(e.jobs||[]).some(j=>j.name===FOURTH)).map(e=>Date.parse(e.run.created_at));
 return times.length?Math.min(...times):null;
}

export const TEST_STEP='Run tests';
export const THRESHOLDS=Object.freeze({r1MaxShardMeanSeconds:600,r1MedianPrFeedbackSeconds:720,r2ShardSumSeconds:1600,window:20});

const sec=(from,to)=>from&&to?Math.round((Date.parse(to)-Date.parse(from))/1000):null;
const sum=a=>a.reduce((x,y)=>x+y,0);
const mean=a=>a.length?sum(a)/a.length:null;
const median=a=>{if(!a.length)return null;const s=[...a].sort((x,y)=>x-y),m=s.length>>1;return s.length%2?s[m]:(s[m-1]+s[m])/2;};
const fmt=(n,d=0)=>n===null||n===undefined?'n/a':Number(n).toFixed(d);
const mmss=s=>s===null||s===undefined?'n/a':`${Math.floor(s/60)}m${String(Math.round(s%60)).padStart(2,'0')}s`;

// Latest attempt of every core job (a failed-job rerun keeps earlier successful jobs at their own attempt).
export function latestJobs(jobs){
 const by=new Map();
 for(const job of jobs||[]){const prev=by.get(job.name);if(!prev||job.run_attempt>prev.run_attempt)by.set(job.name,job);}
 return by;
}
const testStep=job=>(job.steps||[]).find(step=>step.name===TEST_STEP);

// A "core run" for R1/R2: every core job's latest `Run tests` step finished with success (a failed or cancelled shard stops early and would understate time).
export function coreRun(entry,{since=null}={}){
 const {run,jobs}=entry;
 if(!jobs||run.conclusion!=='success')return null;
 const latest=latestJobs(jobs);
 const names=latest.has(FOURTH)?CORE_JOBS:LEGACY_CORE_JOBS;
 if(names===LEGACY_CORE_JOBS&&since!==null&&Date.parse(run.created_at)>=since)return null;
 const shards=[];
 for(const name of names){
  const job=latest.get(name),step=job&&testStep(job);
  if(!step||step.conclusion!=='success')return null;
  const seconds=sec(step.started_at,step.completed_at);
  if(seconds===null)return null;
  shards.push({name,job,seconds});
 }
 const attemptStart=run.run_started_at||run.created_at;
 const feedback=sec(attemptStart,names.map(n=>latest.get(n).completed_at).sort().at(-1));
 const queue=Math.max(...shards.map(s=>sec(s.job.created_at,s.job.started_at)??0));
 const pre=shards.map(s=>{const steps=s.job.steps||[];const i=steps.findIndex(x=>x.name===TEST_STEP);return sum(steps.slice(0,i).map(x=>sec(x.started_at,x.completed_at)??0));});
 return {id:run.id,event:run.event,branch:run.head_branch,attempt:run.run_attempt,url:run.html_url,created:run.created_at,shards:shards.map(s=>s.seconds),max:Math.max(...shards.map(s=>s.seconds)),sum:sum(shards.map(s=>s.seconds)),feedback,wall:sec(attemptStart,run.updated_at),queue,preTest:pre,shardJobs:shards.map(s=>s.job)};
}

// Runs are newest first. The window is the newest `window` core runs; the sample span is every run from the newest back to the oldest window run.
export function analyze(bundle,{window=THRESHOLDS.window}={}){
 const runs=[...bundle.runs].sort((a,b)=>Date.parse(b.run.created_at)-Date.parse(a.run.created_at));
 const since=fourShardsSince(runs);
 const win=[];let spanEnd=-1;
 for(let i=0;i<runs.length&&win.length<window;i++){const c=coreRun(runs[i],{since});if(c){win.push(c);spanEnd=i;}}
 const span=spanEnd<0?[]:runs.slice(0,spanEnd+1);
 const counts={runs:span.length,success:0,failure:0,cancelled:0,other:0,rerunRuns:0,cancelledSuperseded:0,coreFailureRuns:0};
 for(const {run} of span){
  if(run.conclusion==='success')counts.success++;else if(run.conclusion==='failure')counts.failure++;else if(run.conclusion==='cancelled')counts.cancelled++;else counts.other++;
  if(run.run_attempt>1)counts.rerunRuns++;
  if(run.conclusion==='cancelled'){
   // Heuristic: a newer run of the same event and branch started before this one ended (concurrency supersession).
   const end=Date.parse(run.updated_at)+60000;
   if(runs.some(o=>o.run.id!==run.id&&o.run.event===run.event&&o.run.head_branch===run.head_branch&&Date.parse(o.run.created_at)>Date.parse(run.created_at)&&Date.parse(o.run.created_at)<=end))counts.cancelledSuperseded++;
  }
 }
 // Rerun-pass flakes: a core job whose earlier attempt failed and whose latest attempt passed, in a run that ended in success.
 const flakes=[];let rerunJobsPending=0;
 for(const {run,jobs} of span){
  if(run.run_attempt>1&&!jobs){rerunJobsPending++;continue;}
  if(!(run.run_attempt>1)||!jobs||run.conclusion!=='success')continue;
  const latest=latestJobs(jobs);
  for(const name of CORE_JOBS){
   const last=latest.get(name);if(!last||last.conclusion!=='success')continue;
   const earlier=jobs.filter(j=>j.name===name&&j.run_attempt<last.run_attempt&&j.conclusion==='failure');
   for(const job of earlier){const failed=(job.steps||[]).find(s=>s.conclusion==='failure');flakes.push({run:run.id,job:name,attempt:job.run_attempt,failedStep:failed?failed.name:'unknown',url:run.html_url});}
  }
 }
 const maxes=win.map(r=>r.max),sums=win.map(r=>r.sum);
 const prFeedback=win.filter(r=>r.event==='pull_request'&&r.feedback!==null).map(r=>r.feedback);
 const r1Shard=mean(maxes),r1Pr=median(prFeedback),r2=mean(sums);
 const triggers={
  complete:win.length>=window,
  r1ShardMean:{value:r1Shard,threshold:THRESHOLDS.r1MaxShardMeanSeconds,triggered:r1Shard!==null&&r1Shard>THRESHOLDS.r1MaxShardMeanSeconds},
  r1PrFeedbackMedian:{value:r1Pr,n:prFeedback.length,threshold:THRESHOLDS.r1MedianPrFeedbackSeconds,triggered:r1Pr!==null&&r1Pr>THRESHOLDS.r1MedianPrFeedbackSeconds},
  r2ShardSumMean:{value:r2,max:maxes.length?Math.max(...sums):null,median:median(sums),threshold:THRESHOLDS.r2ShardSumSeconds,triggered:r2!==null&&r2>THRESHOLDS.r2ShardSumSeconds}
 };
 // Steps: mean seconds per step name per core job.
 const stepAgg={};
 for(const r of win)r.shardJobs.forEach((job,i)=>{for(const s of job.steps||[]){const d=sec(s.started_at,s.completed_at);if(d===null)continue;((stepAgg[CORE_JOBS[i]]??={})[s.name]??=[]).push(d);}});
 const steps=Object.fromEntries(Object.entries(stepAgg).map(([job,o])=>[job,Object.fromEntries(Object.entries(o).map(([n,v])=>[n,{mean:mean(v),max:Math.max(...v),n:v.length}]))]));
 const logs=analyzeLogs(bundle,win);
 return {window:win.map(({shardJobs,...r})=>r),span:{from:span.at(-1)?.run.created_at??null,to:span[0]?.run.created_at??null},counts,flakes,rerunJobsPending,triggers,steps,logs,queue:{mean:mean(win.map(r=>r.queue)),max:win.length?Math.max(...win.map(r=>r.queue)):null},feedbackAll:{mean:mean(win.map(r=>r.feedback).filter(x=>x!==null)),median:median(win.map(r=>r.feedback).filter(x=>x!==null))},preTest:{mean:mean(win.flatMap(r=>r.preTest))}};
}

// Per-file times exist only when logs were collected (--logs N): the runner prints `ok   file (12.3s)` per file.
const OK_LINE=/^(?:\S+Z )?ok {3}(\S+\.mjs) \((\d+(?:\.\d+)?)s\)\s*$/;
export function parseJobLog(text){
 const files=[];let wall=null,summed=null;
 for(const line of String(text).split(/\r?\n/)){
  const m=OK_LINE.exec(line);if(m){files.push([m[1],Number(m[2])]);continue;}
  const w=/Wall (\d+(?:\.\d+)?)s, summed file time (\d+(?:\.\d+)?)s/.exec(line);if(w){wall=Number(w[1]);summed=Number(w[2]);}
 }
 return {files,wall,summed};
}
export const family=file=>file.replace(/\.mjs$/,'').split('-').slice(0,2).join('-');
function analyzeLogs(bundle,win){
 const logs=bundle.logs||{};const runs=win.filter(r=>r.shardJobs.every(j=>logs[j.id]));
 if(!runs.length)return null;
 const perFile={},perFamily={};
 for(const r of runs){
  const fam={};
  for(const job of r.shardJobs)for(const [file,s] of logs[job.id].files){(perFile[file]??=[]).push(s);fam[family(file)]=(fam[family(file)]??0)+s;}
  for(const [f,s] of Object.entries(fam))(perFamily[f]??=[]).push(s);
 }
 const top=(o,n)=>Object.entries(o).map(([k,v])=>({name:k,mean:mean(v),max:Math.max(...v),n:v.length})).sort((a,b)=>b.mean-a.mean).slice(0,n);
 const totals=runs.map(r=>sum(r.shardJobs.map(j=>sum(logs[j.id].files.map(f=>f[1])))));
 return {runs:runs.length,meanFileTimePerRun:mean(totals),topFiles:top(perFile,10),topFamilies:top(perFamily,10)};
}

export function render(a,{repo='',generated=''}={}){
 const L=[];const t=a.triggers;
 L.push(`# CI telemetry (informational, not a gate)`,'',`Repository ${repo||'(offline bundle)'}; generated ${generated||'n/a'}; workflow ci.yml; window ${a.window.length} of ${THRESHOLDS.window} core runs${t.complete?'':' (INCOMPLETE window, triggers are not comparable)'}; sample span ${a.span.from??'n/a'} to ${a.span.to??'n/a'} (run creation, UTC).`,'');
 L.push('## Return-to-TIA triggers (AIR-669 section 6; informational)','','| Trigger | Value | Threshold | Status |','| --- | --- | --- | --- |');
 const st=x=>x.triggered?'TRIGGERED (review, not a gate)':'not triggered';
 L.push(`| R1 mean of per-run max shard (${a.window.length} runs) | ${fmt(t.r1ShardMean.value)} s | > ${t.r1ShardMean.threshold} s | ${st(t.r1ShardMean)} |`);
 L.push(`| R1 median PR feedback (${t.r1PrFeedbackMedian.n} PR runs in window) | ${fmt(t.r1PrFeedbackMedian.value)} s (${mmss(t.r1PrFeedbackMedian.value)}) | > ${t.r1PrFeedbackMedian.threshold} s (12 min) | ${st(t.r1PrFeedbackMedian)} |`);
 L.push(`| R2 mean of per-run sum of the core shards | ${fmt(t.r2ShardSumMean.value)} s (median ${fmt(t.r2ShardSumMean.median)}, max ${fmt(t.r2ShardSumMean.max)}) | > ${t.r2ShardSumMean.threshold} s | ${st(t.r2ShardSumMean)} |`);
 L.push('','R3 (T1, T2 and T3 delivered or closed, and R1 or R2 holds) and R4 (owner reports latency) are not computable from CI data.','');
 L.push('## Window: `Run tests` step per shard (seconds)','','| Run | Event | Attempt | Shard 1 | Shard 2 | Shard 3 | Shard 4 | Max | Sum | PR/core feedback | Queue (max) |','| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
 for(const r of a.window)L.push(`| [${r.id}](${r.url}) | ${r.event} | ${r.attempt} | ${CORE_JOBS.map((_,i)=>r.shards[i]??'n/a').join(' | ')} | ${r.max} | ${r.sum} | ${mmss(r.feedback)} | ${r.queue} s |`);
 L.push('',`Mean per-run max ${fmt(t.r1ShardMean.value)} s; mean per-run sum ${fmt(t.r2ShardSumMean.value)} s; feedback (attempt start to last core job end) mean ${fmt(a.feedbackAll.mean)} s, median ${fmt(a.feedbackAll.median)} s over all window runs; queue (job created to started, worst shard) mean ${fmt(a.queue.mean,1)} s, max ${a.queue.max} s.`,'');
 L.push('## Setup and build steps (mean seconds over the window)','','| Job | Step | Mean | Max |','| --- | --- | --- | --- |');
 for(const [job,o] of Object.entries(a.steps))for(const [name,v] of Object.entries(o))if(name!==TEST_STEP&&v.mean>=1)L.push(`| ${job} | ${name} | ${fmt(v.mean,1)} | ${v.max} |`);
 L.push('',`Mean time before \`Run tests\` per shard job: ${fmt(a.preTest.mean,1)} s.`,'');
 const c=a.counts;
 L.push('## Runs, cancels, reruns (sample span of the window)','',`- Completed runs in span: ${c.runs}; success ${c.success}, failure ${c.failure}, cancelled ${c.cancelled} (of which ${c.cancelledSuperseded} look superseded by a newer run of the same branch and event; heuristic), other ${c.other}.`,`- Runs with more than one attempt (rerun): ${c.rerunRuns}${a.rerunJobsPending?` (${a.rerunJobsPending} without job data)`:''}.`,`- Rerun-pass flakes (a core job failed in an earlier attempt and passed in the final attempt of a successful run): ${a.flakes.length}.`);
 for(const f of a.flakes)L.push(`  - run ${f.run}, ${f.job}, attempt ${f.attempt} failed in step "${f.failedStep}"`);
 L.push('');
 L.push('## Stage and test-family breakdown','');
 if(a.logs){
  L.push(`From runner logs of ${a.logs.runs} window runs (mean summed file time per run ${fmt(a.logs.meanFileTimePerRun)} s; files run in parallel inside a shard, so this is CPU-like work, not wall). Family = first two dash tokens of the file name, a heuristic and not the test classification.`,'','| Top file | Mean s | Max s | n |','| --- | --- | --- | --- |');
  for(const f of a.logs.topFiles)L.push(`| ${f.name} | ${fmt(f.mean,1)} | ${fmt(f.max,1)} | ${f.n} |`);
  L.push('','| Top family | Mean s per run | Max s | n |','| --- | --- | --- | --- |');
  for(const f of a.logs.topFamilies)L.push(`| ${f.name} | ${fmt(f.mean,1)} | ${fmt(f.max,1)} | ${f.n} |`);
 }else L.push('Not collected (run with `--logs N`).');
 L.push('','## Not derivable','','- Stage inside a test file, mutation or performance split within a core file, and per-test (case) time: the runner prints one time per file only.','- Why a rerun happened, and whether a rerun was a pure flake or an infrastructure retry: only the failed step is recorded.','- Cancelled runs are counted; supersession is a heuristic and manual cancels are not separated.','- Runs older than GitHub log retention have no per-file times; timings of failed or cancelled core runs are excluded from R1 and R2 (a failed shard stops early).','- Runner hardware variance (shared GitHub runners): one sample per run.');
 return L.join('\n')+'\n';
}

// ---- collection (GitHub REST through the authenticated gh CLI) ----
const ghJson=path=>JSON.parse(execFileSync('gh',['api',path],{encoding:'utf8',maxBuffer:256<<20}));
const ghText=path=>execFileSync('gh',['api',path],{encoding:'utf8',maxBuffer:256<<20});
const slimRun=r=>({id:r.id,event:r.event,head_branch:r.head_branch,run_attempt:r.run_attempt,created_at:r.created_at,run_started_at:r.run_started_at,updated_at:r.updated_at,conclusion:r.conclusion,html_url:r.html_url});
const slimJob=j=>({id:j.id,name:j.name,run_attempt:j.run_attempt,conclusion:j.conclusion,created_at:j.created_at,started_at:j.started_at,completed_at:j.completed_at,steps:(j.steps||[]).map(s=>({name:s.name,conclusion:s.conclusion,started_at:s.started_at,completed_at:s.completed_at}))});

export function collect({repo,window,maxRuns,logsFor,api=ghJson,apiText=ghText}){
 const base=`repos/${repo}/actions/workflows/ci.yml/runs`;
 const list=[];
 for(const q of ['event=push&branch=main','event=pull_request']){
  let got=0;
  for(let page=1;got<maxRuns;page++){
   const res=api(`${base}?status=completed&per_page=100&page=${page}&${q}`).workflow_runs||[];
   list.push(...res.map(slimRun));got+=res.length;if(res.length<100)break;
   }
 }
 list.sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at));
 const bundle={repo,generated_at:new Date().toISOString(),runs:[],logs:{}};
 let qualified=0,logged=0;
 for(const run of list){
  const wantJobs=qualified<window&&(run.conclusion==='success'||run.run_attempt>1);
  const entry={run,jobs:null};
  if(wantJobs){entry.jobs=(api(`repos/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=100`).jobs||[]).map(slimJob);}
  bundle.runs.push(entry);
  const since=fourShardsSince(bundle.runs);
  if(entry.jobs&&coreRun(entry,{since})){
   // Recounted, not incremented: an older run with four shards can disqualify a newer one that lacks a shard.
   qualified=bundle.runs.filter(e=>e.jobs&&coreRun(e,{since})).length;
   if(logged<logsFor){logged++;for(const job of entry.jobs){if(!CORE_JOBS.includes(job.name))continue;try{const p=parseJobLog(apiText(`repos/${repo}/actions/jobs/${job.id}/logs`));bundle.logs[job.id]=p;}catch{/* log expired or unavailable */}}}
  }
  // keep one older run so the span ends exactly at the window edge
  if(qualified>=window)break;
 }
 return bundle;
}

function parseArgs(argv){
 const o={repo:null,window:THRESHOLDS.window,maxRuns:80,logs:0,input:null,saveBundle:null,json:false};
 for(let i=0;i<argv.length;i++){
  const a=argv[i],v=()=>argv[++i];
  if(a==='--repo')o.repo=v();else if(a==='--window')o.window=Number(v());else if(a==='--max-runs')o.maxRuns=Number(v());else if(a==='--logs')o.logs=Number(v());
  else if(a==='--input')o.input=v();else if(a==='--save-bundle')o.saveBundle=v();else if(a==='--json')o.json=true;
  else if(a==='--help'||a==='-h'){o.help=true;}else throw new Error('Unknown argument '+a);
 }
 return o;
}
const USAGE=`Usage: node scripts/ci-telemetry.mjs [--repo owner/name] [--window 20] [--max-runs 80] [--logs N] [--json] [--save-bundle file] [--input bundle.json]
Read-only. Needs an authenticated gh CLI unless --input is given. Prints Markdown (or JSON). R1/R2 are informational triggers, not gates.`;

// REST only: the repository comes from the origin remote (gh repo view would use GraphQL).
function originRepo(){
 const url=execFileSync('git',['remote','get-url','origin'],{encoding:'utf8'}).trim();
 const m=/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
 if(!m)throw new Error('Cannot derive owner/name from the origin remote; pass --repo');
 return m[1];
}

export function main(argv){
 const o=parseArgs(argv);
 if(o.help){console.log(USAGE);return 0;}
 let bundle;
 if(o.input)bundle=JSON.parse(readFileSync(o.input,'utf8'));
 else{
  const repo=o.repo||originRepo();
  bundle=collect({repo,window:o.window,maxRuns:o.maxRuns,logsFor:o.logs});
 }
 if(o.saveBundle)writeFileSync(o.saveBundle,JSON.stringify(bundle));
 const a=analyze(bundle,{window:o.window});
 process.stdout.write(o.json?JSON.stringify(a,null,1)+'\n':render(a,{repo:bundle.repo,generated:bundle.generated_at}));
 return 0;
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 try{process.exitCode=main(process.argv.slice(2));}catch(e){console.error('ci-telemetry: '+e.message);process.exitCode=1;}
}
