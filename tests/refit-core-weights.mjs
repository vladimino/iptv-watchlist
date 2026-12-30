// Offline check of scripts/refit-core-weights.mjs on a synthetic telemetry bundle.
import assert from 'node:assert/strict';
import {CORE_JOBS} from '../scripts/ci-telemetry.mjs';
import {refit} from '../scripts/refit-core-weights.mjs';

const at=s=>new Date(Date.UTC(2026,0,1)+s*1000).toISOString();
const bundle={runs:[],logs:{}};
const add=(n,files,names=CORE_JOBS)=>{
 const jobs=names.map((name,i)=>({id:n*10+i,name,run_attempt:1,created_at:at(n*1000),started_at:at(n*1000),completed_at:at(n*1000+60),
  steps:[{name:'Run tests',conclusion:'success',started_at:at(n*1000),completed_at:at(n*1000+50)}]}));
 bundle.runs.push({run:{id:n,event:'push',conclusion:'success',created_at:at(n*1000),run_started_at:at(n*1000),run_attempt:1},jobs});
 jobs.forEach((job,i)=>{bundle.logs[job.id]={files:i===0?files:[[`other-${i}.mjs`,1]]};});
};
add(1,[['slow.mjs',10],['light.mjs',1.2],['serial.mjs',9],['gone.mjs',50]],CORE_JOBS.slice(0,3));
add(2,[['slow.mjs',21],['light.mjs',1.4],['serial.mjs',9]]);
add(3,[['slow.mjs',900]],CORE_JOBS.slice(0,3));
const options={core:['light.mjs','serial.mjs','slow.mjs','unseen.mjs','new.mjs'],serial:['serial.mjs'],current:{'slow.mjs':3,'light.mjs':7,'serial.mjs':32,'unseen.mjs':4},minRuns:2};
const result=refit(bundle,options);
assert.equal(result.runs,2,'the old three-shard run counts; the later run without the fourth shard does not');
assert.deepEqual(Object.entries(result.weights),[['serial.mjs',32],['slow.mjs',16],['unseen.mjs',4]],'rounded mean, heaviest first; serial-only and unmeasured files keep their weight; light and removed files have none');
assert.deepEqual(result.unmeasured,['unseen.mjs','new.mjs']);
assert.throws(()=>refit(bundle,{...options,minRuns:3}),/2 complete runs/,'too few runs are refused');
bundle.logs[20].files=[];
assert.equal(refit(bundle,{...options,minRuns:1}).runs,1,'a run with an empty shard log is not used');
console.log('refit-core-weights: ok');
