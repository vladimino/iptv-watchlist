#!/usr/bin/env node
// Refits tests/support/core-weights.json from a telemetry bundle (method: docs/process/ci-telemetry.md, "Refit the core shard weights").
// A weight is the mean CI file time in seconds, rounded; entries below 2 are dropped and fall back to DEFAULT_WEIGHT.
// The serial-only files keep their weight: it stands for the tail they add after the parallel phase, not for their file time.
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {CORE_WEIGHTS,planTests} from './run-tests.mjs';
import {coreRun,fourShardsSince} from './ci-telemetry.mjs';

export const MIN_WEIGHT=2;
export const MIN_RUNS=10;

// `core` is the current core file list; times of files outside it are ignored. A core file without a time keeps its present weight.
export function refit(bundle,{core,serial,current,minRuns=MIN_RUNS}){
 const since=fourShardsSince(bundle.runs),times=new Map();
 let runs=0;
 for(const entry of bundle.runs){
  const run=entry.jobs&&coreRun(entry,{since});
  if(!run||!run.shardJobs.every(job=>bundle.logs[job.id]?.files.length))continue;
  runs++;
  for(const job of run.shardJobs)for(const [file,seconds] of bundle.logs[job.id].files)(times.get(file)??times.set(file,[]).get(file)).push(seconds);
 }
 if(runs<minRuns)throw new Error(`${runs} complete runs with logs, at least ${minRuns} are needed`);
 const weights=[];
 for(const file of core){
  const seen=times.get(file);
  const weight=serial.includes(file)||!seen?current[file]:Math.round(seen.reduce((a,b)=>a+b,0)/seen.length);
  if(weight>=MIN_WEIGHT)weights.push([file,weight]);
 }
 weights.sort((a,b)=>b[1]-a[1]||(a[0]<b[0]?-1:1));
 return {runs,weights:Object.fromEntries(weights),unmeasured:core.filter(file=>!times.has(file))};
}

export function main(argv){
 const write=argv.includes('--write'),input=argv.find(arg=>!arg.startsWith('--'));
 if(!input||argv.some(arg=>arg.startsWith('--')&&arg!=='--write')){console.error('Usage: node scripts/refit-core-weights.mjs bundle.json [--write]');return 2;}
 const plan=planTests({suite:'core'});
 const result=refit(JSON.parse(readFileSync(input,'utf8')),{core:[...plan.parallel,...plan.serial],serial:plan.serial,current:CORE_WEIGHTS});
 const json=JSON.stringify(result.weights,null,1)+'\n';
 if(write)writeFileSync(fileURLToPath(new URL('../tests/support/core-weights.json',import.meta.url)),json);
 else process.stdout.write(json);
 console.error(`${result.runs} runs, ${Object.keys(result.weights).length} weights, ${result.unmeasured.length} core files without a time${write?'; written':''}`);
 return 0;
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 try{process.exitCode=main(process.argv.slice(2));}catch(error){console.error('refit-core-weights: '+error.message);process.exitCode=1;}
}
