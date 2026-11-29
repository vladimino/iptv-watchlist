// AIR-630: shared by the start probes. `answer` is `full` (the labelled full-manifest start) or `envelope` (the production compact path, ADR 0205). For `envelope` the stored manifest is read back
// through the real MCP part reader and compared field for field with the parts the envelope names, so a probe cannot profile a start that did not deliver a usable manifest.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {auxManifest} from '../tests/prediction-d1-flow-lib.mjs';

export const SIZE=5;
export const startBody=(answer)=>({scope:'watchlist_all',mode:'queued',trigger:'scheduled',manifestSize:SIZE,...(answer==='envelope'?{taskId:'task00',answer:'envelope'}:{})});
const timing=w=>w.logs.map(l=>{try{return JSON.parse(l);}catch{return null;}}).filter(l=>l?.step==='batch_start').at(-1);

export async function checkStart(w,start,answer,refreshRounds=1){
 const line=timing(w);
 assert.equal(start.status,200,'start status');
 assert.ok(start.data.runId&&Number.isInteger(start.data.lease?.epoch),'a run with a lease epoch');
 assert.equal(line.notes.refreshRounds,refreshRounds,refreshRounds?'an actual refresh round (generation switch)':'no refresh round (current queue)');
 const names=line.stages.map(s=>s.stage);assert.ok((!refreshRounds||names.includes('queue_refresh'))&&names.includes('persist')&&names.includes('manifest_ready'),'stages to manifest_ready: '+names.join());
 let selected;
 if(answer==='envelope'){
  const e=start.data;
  assert.equal(e.kind,'envelope');assert.equal(e.answer,'envelope');assert.deepEqual(e.parts.map(p=>p.kind),['profile','contract',...Array(SIZE).fill('film')]);
  const stored=await auxManifest(w,e.runId);assert.ok(stored,'the manifest is stored before the envelope is answered');assert.equal(e.manifestHash,stored.manifestHash);
  vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace('export default','globalThis.mcpWorker=').replace(/^export /gm,''),w.ctx);
  const part=async(name,filmId)=>{w.ctx.__a={name:'prediction_batch_manifest',args:{taskId:'task00',runId:e.runId,part:name,...(filmId?{filmId}:{})}};w.ctx.__env=w.env;
   const r=(await vm.runInContext('mcpCallTool({name:__a.name,arguments:__a.args},"2025-06-18",__env,{waitUntil(){}})',w.ctx)).result;assert.equal(r.isError,undefined,'part '+name);return JSON.parse(r.content[0].text);};
  const films=[];for(const p of e.parts.filter(p=>p.kind==='film')){const f=await part('film',p.filmId);assert.equal(f.manifestHash,e.manifestHash);films.push(f.film);}
  assert.equal(JSON.stringify(films),JSON.stringify(stored.films),'the film parts equal the stored manifest films, in order');
  assert.equal(JSON.stringify((await part('profile')).profile),JSON.stringify(stored.profile));assert.equal(JSON.stringify((await part('contract')).contract),JSON.stringify(stored.contract));
  selected=stored.films.map(f=>f.filmId);
 }else{
  assert.equal(start.data.films?.length,SIZE,'five films selected');selected=start.data.films.map(f=>f.filmId);
 }
 return {selected,refreshRounds:line.notes.refreshRounds,r2:line.r2.n,d1:line.d1.n,manifestBytes:line.notes.manifestBytes,answerBytes:line.notes.answerBytes,stages:line.stages.map(s=>({stage:s.stage,ms:s.ms,r2:s.r2,d1:s.d1}))};
}
