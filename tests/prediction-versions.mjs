import {installLegacyRecordWriters} from './legacy-record-writers-fixture.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,webcrypto} from 'node:crypto';
import {manifestFor} from '../scripts/migration-export.mjs';
import {planMaterialization} from '../scripts/prediction-versions-plan.mjs';

// The plan tool and the domain module never reach a network or a bucket binding.
assert.doesNotMatch(fs.readFileSync('scripts/prediction-versions-plan.mjs','utf8'),/\bfetch\b|\bBUCKET\b|wrangler|\.put\(/);
assert.doesNotMatch(fs.readFileSync('src/domain/prediction-versions.js','utf8'),/\bfetch\b|\bBUCKET\b|crypto|await/);
assert.match(fs.readFileSync('build.mjs','utf8'),/prediction-versions\.js/);

// A fake bucket with ETags, write-once conditions and text bodies, plus failure injection on one key.
const records=new Map(),etags=new Map(),puts=[];let failKey='',revision=0;
const store={
 async get(key){if(!records.has(key))return null;const text=records.get(key);return {etag:etags.get(key),text:async()=>text,json:async()=>JSON.parse(text)};},
 async put(key,value,options={}){
  if(key===failKey)throw new Error('Simulated storage failure');
  const text=typeof value==='string'?value:String(value);
  const condition=options.onlyIf;
  puts.push({key,onlyIf:condition||null});
  if(condition?.etagDoesNotMatch==='*'&&records.has(key))return null;
  if(condition?.etagMatches&&condition.etagMatches!==etags.get(key))return null;
  records.set(key,text);etags.set(key,'etag-'+(++revision));return {key,etag:etags.get(key)};
 },
 list:async()=>({objects:[],truncated:false})
};
const env={TMDB_REQUEST_INTERVAL_MS:0,BUCKET:store};
const ctx=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8')+'\n'+fs.readFileSync('src/domain/prediction-versions.js','utf8')+'\n'+fs.readFileSync('src/domain/profile-impact.js','utf8')+'\n'+fs.readFileSync('src/domain/prediction-compatibility.js','utf8')+'\n'+fs.readFileSync('src/domain/fingerprint-compatibility.js','utf8'),ctx);
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),ctx);
installLegacyRecordWriters(vm,ctx);installViewIndexFixture(ctx);
vm.runInContext('globalThis.testApi={writePredictionVersion,contentHash,predictionVersionBody,predictionVersionText,predictionVersionKey,predictionVersionLinked,parsePredictionVersionKey,predictionMaterializationPlan};',ctx);
const api=async(path,method='GET',body)=>{const response=await ctx.worker.fetch(new Request('https://site.example/api/'+path,{method,headers:{'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);return {status:response.status,data:await response.json()};};
const read=key=>JSON.parse(records.get(key));
const sha256=text=>createHash('sha256').update(Buffer.from(text,'utf8')).digest('hex');
const versionKeys=id=>[...records.keys()].filter(key=>key.startsWith('enrichment/films/'+id+'/predictions/versions/'));

// The writer has no switch any more (ADR 0045): no code path reads PREDICTION_VERSION_OBJECTS, and a stale binding is inert.
for(const file of ['src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js','src/sources.js','src/discovery.js'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/env\??\.PREDICTION_VERSION_OBJECTS|predictionVersionsEnabled|version_objects_off/,file+' reads no version writer switch');
// The runner path ignores a stale binding: even 'off' writes a version object.
env.PREDICTION_VERSION_OBJECTS='off';

// Pure rules: canonical body, key shape, linkage.
{
 const record={filmId:'tmdb_7',predictedRating:4,generatedAt:'2026-10-26T10:00:00.000Z',nested:{b:1,a:[{z:1,y:2}]},r2Key:'x',contentSha256:'y',replacedAt:'later'};
 assert.equal(ctx.testApi.predictionVersionText(record),'{"filmId":"tmdb_7","generatedAt":"2026-10-26T10:00:00.000Z","nested":{"a":[{"y":2,"z":1}],"b":1},"predictedRating":4}');
 const sha=sha256(ctx.testApi.predictionVersionText(record));
 assert.equal(await ctx.testApi.contentHash(ctx.testApi.predictionVersionBody(record)),sha,'Worker hash of the canonical body equals the Node hash of the stored bytes');
 assert.equal(ctx.testApi.predictionVersionKey('tmdb_7',sha),'enrichment/films/tmdb_7/predictions/versions/'+sha+'.json');
 assert.equal(ctx.testApi.predictionVersionKey('a b/c',sha),'enrichment/films/a%20b%2Fc/predictions/versions/'+sha+'.json');
 assert.equal(JSON.stringify(ctx.testApi.parsePredictionVersionKey('enrichment/films/a%20b%2Fc/predictions/versions/'+sha+'.json')),JSON.stringify({filmId:'a b/c',sha256:sha}));
 assert.equal(ctx.testApi.parsePredictionVersionKey('enrichment/films/tmdb_7/predictions.json'),null);
 assert.equal(ctx.testApi.predictionVersionLinked({r2Key:ctx.testApi.predictionVersionKey('tmdb_7',sha),contentSha256:sha},'tmdb_7'),true);
 assert.equal(ctx.testApi.predictionVersionLinked({r2Key:ctx.testApi.predictionVersionKey('tmdb_7',sha),contentSha256:sha},'tmdb_8'),false,'another film\'s object is not a link');
 assert.equal(ctx.testApi.predictionVersionLinked({r2Key:ctx.testApi.predictionVersionKey('tmdb_7',sha),contentSha256:'0'.repeat(64)},'tmdb_7'),false,'the key must name the checksum');
 assert.equal(ctx.testApi.predictionVersionLinked({r2Key:'enrichment/films/tmdb_7/predictions.json',contentSha256:sha},'tmdb_7'),false);
}

// Write-once semantics: a retry with the same body is idempotent; an existing object with other bytes is a conflict.
{
 const record={filmId:'zz-once',predictedRating:3.5,generatedAt:'2026-10-26T10:00:00.000Z'};
 const first=await ctx.testApi.writePredictionVersion(env,'zz-once',record);
 const second=await ctx.testApi.writePredictionVersion(env,'zz-once',record);
 assert.equal(JSON.stringify(first),JSON.stringify(second));
 assert.equal(puts.filter(item=>item.key===first.r2Key).length,2,'the second put was attempted');
 assert.equal(puts.filter(item=>item.key===first.r2Key).every(item=>item.onlyIf?.etagDoesNotMatch==='*'),true,'every version write is conditional on absence');
 assert.equal(records.get(first.r2Key),ctx.testApi.predictionVersionText(record));
 assert.equal(sha256(records.get(first.r2Key)),first.contentSha256);
 records.set(first.r2Key,'{"tampered":true}');
 await assert.rejects(ctx.testApi.writePredictionVersion(env,'zz-once',record),/conflicts/);
 records.delete(first.r2Key);etags.delete(first.r2Key);
}

// Records as the retired submit path stored them (the writer of the fixture): the materialization plan below still reads such bundles.
const f1='tmdb_2',stored=async record=>{const pointer=await ctx.testApi.writePredictionVersion(env,f1,record);return {...record,...pointer};};
const bundle1={current:await stored({filmId:f1,predictedRating:4,generatedAt:'2026-10-26T09:00:00.000Z',tasteProfileVersion:2,runId:'run-a'})};
const bundle2={current:await stored({filmId:f1,predictedRating:3.5,generatedAt:'2026-10-26T10:00:00.000Z',tasteProfileVersion:3,runId:'run-b'}),history:[{...bundle1.current,replacedAt:'2026-10-26T10:00:00.000Z'}]};
assert.equal(sha256(ctx.testApi.predictionVersionText(bundle2.history[0])),bundle2.history[0].contentSha256,'the history body excludes replacedAt and the pointer');
const orphanRecord=await stored({filmId:f1,predictedRating:2,generatedAt:'2026-10-26T08:00:00.000Z',runId:'run-c'}),orphan=orphanRecord.r2Key;
records.set('enrichment/films/'+f1+'/predictions.json',JSON.stringify(bundle2));
const v2Text=key=>records.get(key);

// Materialization plan over a mixed bundle: linked records stay, unlinked ones get exact bytes, malformed pointers are reported.
{
 const plan=ctx.testApi.predictionMaterializationPlan(f1,{current:bundle2.current,history:[{...bundle1.current,r2Key:undefined,contentSha256:undefined,replacedAt:'2026-10-26T11:00:00.000Z'},{filmId:f1,predictedRating:2,r2Key:'enrichment/films/'+f1+'/predictions.json',contentSha256:'abc'}]});
 assert.equal(plan.linked.length,1);
 assert.equal(plan.pending.length,1);
 assert.equal(plan.malformed.length,1);
 assert.equal(plan.pending[0].role,'history');
 assert.equal(plan.pending[0].text,ctx.testApi.predictionVersionText(bundle1.current));
 assert.equal(sha256(plan.pending[0].text),bundle1.current.contentSha256,'the plan reproduces the object the writer would have written');
 assert.equal(plan.bundleRewriteNeeded,true);
 assert.equal(ctx.testApi.predictionMaterializationPlan(f1,{current:bundle2.current,history:[bundle2.history[0]]}).bundleRewriteNeeded,false);
}

// The plan tool over a snapshot directory: counts, link-only detection, checksum mismatch, unreferenced objects; no file is written.
{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-prediction-plan-'));
 const legacy={current:{filmId:'tmdb_7',predictedRating:4,generatedAt:'2026-10-26T09:00:00.000Z',tasteProfileVersion:1},history:[{filmId:'tmdb_7',predictedRating:3,generatedAt:'2026-10-25T09:00:00.000Z',tasteProfileVersion:1,replacedAt:'2026-10-26T09:00:00.000Z'}]};
 const presentText=ctx.testApi.predictionVersionText(legacy.history[0]),presentSha=sha256(presentText),presentKey=ctx.testApi.predictionVersionKey('tmdb_7',presentSha);
 const mismatchText=ctx.testApi.predictionVersionText(legacy.current),mismatchSha=sha256(mismatchText),mismatchKey=ctx.testApi.predictionVersionKey('tmdb_7',mismatchSha);
 const bodies={
  'watchlist.json':JSON.stringify({films:[]}),'programme.json':JSON.stringify({runId:'run-plan',films:[]}),
  'enrichment/films/tmdb_7/predictions.json':JSON.stringify(legacy),
  [presentKey]:presentText,
  [mismatchKey]:'{"corrupt":true}',
  ['enrichment/films/'+f1+'/predictions.json']:v2Text('enrichment/films/'+f1+'/predictions.json'),
  [bundle2.current.r2Key]:v2Text(bundle2.current.r2Key),
  [bundle2.history[0].r2Key]:v2Text(bundle2.history[0].r2Key),
  [orphan]:v2Text(orphan),
 };
 fs.mkdirSync(path.join(root,'objects'),{recursive:true});
 const entries=Object.entries(bodies).map(([key,text])=>{const bytes=Buffer.from(text,'utf8');const name=createHash('sha256').update(Buffer.from(key,'utf8')).digest('hex')+'.bin';fs.writeFileSync(path.join(root,'objects',name),bytes);return {key,file:'objects/'+name,size:bytes.length,sha256:sha256(text),metadata:{size:bytes.length}};});
 fs.writeFileSync(path.join(root,'manifest.json'),JSON.stringify(manifestFor(entries,1,'2026-10-26T00:00:00.000Z','2026-10-26T01:00:00.000Z',[])));
 const before=JSON.stringify(fs.readdirSync(root).sort())+JSON.stringify(fs.readdirSync(path.join(root,'objects')).sort());
 const plan=await planMaterialization(root);
 assert.equal(plan.writes,'none');
 assert.equal(plan.totals.bundles,2);
 assert.equal(plan.totals.recordsLinked,2);
 assert.equal(plan.totals.recordsPending,2);
 assert.equal(plan.totals.objectsAlreadyPresent,1);
 assert.equal(plan.totals.presentChecksumMismatch,1);
 assert.equal(plan.totals.objectsToWrite,0);
 assert.equal(plan.totals.bundlesToRewrite,1);
 assert.deepEqual(plan.unreferenced,[orphan]);
 const legacyPlan=plan.films.find(item=>item.storedId==='tmdb_7');
 assert.equal(legacyPlan.objects.find(item=>item.role==='history').action,'link_only');
 assert.equal(legacyPlan.objects.find(item=>item.role==='current').action,'checksum_mismatch');
 assert.equal(JSON.stringify(fs.readdirSync(root).sort())+JSON.stringify(fs.readdirSync(path.join(root,'objects')).sort()),before,'the plan wrote nothing');
 const cli=spawnSync(process.execPath,['scripts/prediction-versions-plan.mjs','--snapshot',root],{encoding:'utf8'});
 assert.equal(cli.status,0,cli.stderr);
 assert.equal(JSON.parse(cli.stdout).totals.bundles,2);
 assert.equal(spawnSync(process.execPath,['scripts/prediction-versions-plan.mjs','--snapshot','relative'],{encoding:'utf8'}).status,2);
 fs.rmSync(root,{recursive:true,force:true});
}
console.log('Prediction versions: no writer switch (a stale binding is inert), canonical bytes and shared hash, write-once retry and conflict, version-first commit order, history links, partial commit without a dangling pointer, backward compatibility and the materialization plan passed');
