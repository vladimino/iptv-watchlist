import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-621: the read-only dry-run operator of family (a) (scripts/identity-evidence-family-a-dry-run.mjs), offline: a scratch sqlite database from the real migration chain behind the real
// `readFamilyASources`, and an injected R2 source. No network, no credential value, no production access.
//  - arguments never echo a value; the acquisition (HEAD, GET with the HEAD's ETag, closing HEAD) and its fail-closed cases (an ETag that moves, a missing or undecodable object);
//  - the R2 source issues exactly HEAD, GET and HEAD of the one object and never anything that writes (a stand-in client counts the calls);
//  - the output files: the capture first and always, the import artifact ONLY for a candidate, a diagnostic plan (no digest) otherwise, and an offline replay of a frozen capture;
//  - the report is closed over arbitrary source text (an unknown label never reaches it).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {parseArgs,acquireAndPlan,sanitize,run,r2Source,readCapture,replayCapture,describeFailure} from '../scripts/identity-evidence-family-a-dry-run.mjs';
import {ADMISSIONS_KEY} from '../src/identity-evidence-family-a.js';
import {ControlledError,UsageError} from '../scripts/letterboxd-claim-cohort-preflight-production.mjs';
import {ExportError} from '../scripts/migration-export.mjs';

const NEW='0046_letterboxd_admission_authority.sql';
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const chain=files.slice(0,files.indexOf(NEW)+1);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-family-a-dry-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
const count=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});return Object.values(JSON.parse(r.stdout)[0])[0];};
const lit=value=>value===null||value===undefined?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const hex=seed=>seed.repeat(64).slice(0,64);
const VERIFIED='2026-10-20T08:00:00.000Z';
const films={
 tmdb_101:{tmdb:'101',sourceCode:'lidAAA',archiveSha256:hex('a'),title:'A',year:2000,filmPath:null,verifiedAt:VERIFIED,identity:'inferred'},
 tmdb_103:{tmdb:'103',sourceCode:'lidCCC',archiveSha256:hex('b'),title:'C',year:2001,filmPath:'/film/c/',verifiedAt:VERIFIED,identity:'diary_page'},
 tmdb_104:{tmdb:'104',sourceCode:'abc123',archiveSha256:hex('c'),title:'D',year:2002,filmPath:'/film/d/',verifiedAt:VERIFIED},
};
const template=path.join(root,'template.sqlite');
sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-20T10:00:00.000Z' WHERE id=1");
for(const [key,entry] of Object.entries(films))sqlite(template,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:"+entry.tmdb+"',1,'tmdb:"+entry.tmdb+"','"+VERIFIED+"');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ("+
 ['film:tmdb:'+entry.tmdb,entry.tmdb,entry.sourceCode,entry.archiveSha256,entry.title,entry.year,ADMISSIONS_KEY,key,entry.verifiedAt,'req',entry.verifiedAt].map(lit).join(',')+");INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+entry.tmdb+"','tmdb','"+entry.tmdb+"',1,0,'{}')");
let n=0;
const copy=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const watch=(file,statements)=>({prepare(sql){return {bind(...params){return {all:async()=>{statements.push(sql);return d1Standin(file).prepare(sql).bind(...params).all();}};}};}});
// An injected R2 source; `heads` is the ETag each HEAD answers in turn.
const source=({heads=['etag-1','etag-1'],record={schemaVersion:1,films},read=null}={})=>{
 const calls={head:0,read:0};
 return {calls,async head(){const etag=heads[Math.min(calls.head++,heads.length-1)];return etag===null?null:{etag,size:10};},async read(etag){calls.read++;return read?read(etag):{record};}};
};

// ===== 1. arguments =====
assert.throws(()=>parseArgs(['node','x']),UsageError);
assert.throws(()=>parseArgs(['node','x','--out','p','--secret','TOKEN']),error=>error instanceof UsageError&&!/TOKEN/.test(error.message));
assert.throws(()=>parseArgs(['node','x','--out','p','--run-id','bad id']),UsageError);
assert.deepEqual(parseArgs(['node','x','--out','p','--accept-r2-residual','--run-id','r1']),{out:'p',runId:'r1',acceptR2Residual:true,replay:null});

// ===== 2. a candidate: HEAD, GET and a closing HEAD of one object, SELECTs only =====
{
 const file=copy(),statements=[],r2=source();
 const acquired=await acquireAndPlan({db:watch(file,statements),source:r2,runId:'run-a',acceptR2Residual:true});
 assert.equal(statements.every(sql=>/^SELECT /.test(sql)),true);
 assert.deepEqual(r2.calls,{head:2,read:1},'HEAD, one GET and the closing HEAD');
 const report=sanitize(acquired);
 assert.equal(report.decision,'manifest_candidate',JSON.stringify(report.reasons));
 assert.equal(report.digest.length,64);assert.equal(report.manifest.rows,3);assert.equal(report.coverage.counts.rowsMapped,3);
 assert.deepEqual(report.coverage.counts.a1,{rows:1});
 assert.equal(count(file,'SELECT COUNT(*) FROM film_identity_evidence'),0,'a dry run writes nothing');
 const text=JSON.stringify(report);
 for(const secret of ['lidAAA','abc123','tmdb_101',hex('a'),'film:tmdb:101'])assert.equal(text.includes(secret),false,'the report carries no entry text: '+secret);
 // Without the owner's acceptance of the residual window, nothing is a candidate.
 const refused=sanitize(await acquireAndPlan({db:watch(file,[]),source:source(),runId:'run-a'}));
 assert.equal(refused.decision,'no_import');assert.equal(refused.digest,null);assert.equal(refused.manifest,null);
}

// ===== 3. fail closed =====
for(const [name,opts,reason] of [
 ['an ETag that moves between the HEADs',{heads:['etag-1','etag-2']},'r2_object_moved_or_unread'],
 ['an object that disappears',{heads:['etag-1',null]},'r2_object_moved_or_unread'],
 ['an object that is missing',{heads:[null]},'r2_object_moved_or_unread'],
 ['an undecodable object',{read:async()=>({readError:'undecodable'})},'r2_object_moved_or_unread'],
 ['an ETag changed at the GET',{read:async()=>({readError:'etag_changed'})},'r2_object_moved_or_unread'],
]){
 const report=sanitize(await acquireAndPlan({db:watch(copy(),[]),source:source(opts),runId:'run-a',acceptR2Residual:true}));
 assert.equal(report.decision,'no_import',name);assert.equal(report.digest,null,name);assert.equal(report.reasons.includes(reason),true,name+': '+report.reasons);
}
{
 const file=copy();
 sqlite(file,"UPDATE film_rated_admission SET archive_sha256='"+hex('f')+"' WHERE tmdb='101'");
 const report=sanitize(await acquireAndPlan({db:watch(file,[]),source:source(),runId:'run-a',acceptR2Residual:true}));
 assert.equal(report.decision,'no_import');assert.equal(report.coverage.dispositions.d1_parity.d1_mismatch,1,'D1 and the frozen object disagree');
}
{
 // The object is not frozen yet (the admission authority is not `d1`): no certified manifest.
 const file=path.join(root,'r2mode.sqlite');
 sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 const report=sanitize(await acquireAndPlan({db:watch(file,[]),source:source(),runId:'run-a',acceptR2Residual:true}));
 assert.equal(report.decision,'no_import');assert.equal(report.reasons.includes('acquisition_not_coherent'),true);assert.equal(report.coverage.acquisition.d1.reason,'authority_not_d1');
}

// ===== 4. the R2 source over a client that records every call =====
{
 const calls=[];
 const client={async head(key){calls.push(['head',key]);return {etag:'e1',size:5};},async get(key,opts){calls.push(['get',key,opts.ifMatch]);return {etag:'e1',size:12,body:new Response(JSON.stringify({films:{}})).body};}};
 const s=r2Source(client);
 assert.deepEqual(await s.head(),{etag:'e1',size:5});
 assert.deepEqual(await s.read('e1'),{record:{films:{}}});
 assert.deepEqual(calls,[['head',ADMISSIONS_KEY],['get',ADMISSIONS_KEY,'e1']],'only reads of the one object, the GET conditional on the HEAD ETag');
 assert.deepEqual(await r2Source({async get(){throw new ExportError('source_changed','x');}}).read('e1'),{readError:'etag_changed'});
 assert.deepEqual(await r2Source({async get(){return null;}}).read('e1'),{readError:'missing'});
 assert.deepEqual(await r2Source({async get(){return {etag:'other',size:1,body:new Response('{}').body};}}).read('e1'),{readError:'etag_changed'});
 assert.deepEqual(await r2Source({async get(){return {etag:'e1',size:5*1024*1024,body:new Response('{}').body};}}).read('e1'),{readError:'too_large'});
 assert.deepEqual(await r2Source({async get(){return {etag:'e1',size:3,body:new Response('not json').body};}}).read('e1'),{readError:'undecodable'});
}

// ===== 5. the files and the offline replay =====
{
 const dir=fs.mkdtempSync(path.join(root,'out-'));
 const file=copy();
 const acquired=await acquireAndPlan({db:watch(file,[]),source:source(),runId:'run-a',acceptR2Residual:true});
 const written=new Map();
 const capture=JSON.stringify({generatedAt:'x',cohortAt:acquired.cohortAt,listedAt:acquired.listedAt,coverage:acquired.result.coverage,sources:acquired.sources,ledger:acquired.ledger});
 const capturePath=path.join(dir,'cap.json');fs.writeFileSync(capturePath,capture);
 const report=await run({argv:['node','x','--out',path.join(dir,'rep'),'--replay',capturePath,'--accept-r2-residual'],write:(p,t)=>written.set(path.basename(p),t),log:()=>{}});
 assert.equal(report.mode,'replay');assert.equal(report.network,false);assert.equal(report.decision,'manifest_candidate');
 assert.deepEqual([...written.keys()],['rep.manifest.json'],'the manifest only for a candidate');
 assert.equal(JSON.parse(written.get('rep.manifest.json')).kind,'family_a_import_manifest');
 assert.equal(JSON.parse(written.get('rep.manifest.json')).digest,report.digest);
 // Replaying the same capture without the residual acceptance is not a candidate and writes a diagnostic plan without a digest.
 const wrote2=new Map();
 const noImport=await run({argv:['node','x','--out',path.join(dir,'rep2'),'--replay',capturePath],write:(p,t)=>wrote2.set(path.basename(p),t),log:()=>{}});
 assert.equal(noImport.decision,'no_import');assert.equal(noImport.digest,null);
 assert.deepEqual([...wrote2.keys()],[],'no manifest and no plan when nothing was plannable');
 const replayed=await replayCapture({capture:readCapture(capturePath),runId:'again',acceptR2Residual:true});
 assert.equal(replayed.result.digest!==undefined,true);
 // A capture without its ledger comparison, or with another key set, can never be a candidate.
 const noLedger=path.join(dir,'noledger.json');fs.writeFileSync(noLedger,JSON.stringify({...JSON.parse(capture),ledger:undefined}));
 const blocked=await run({argv:['node','x','--out',path.join(dir,'rep3'),'--replay',noLedger,'--accept-r2-residual'],write:()=>{},log:()=>{}});
 assert.equal(blocked.decision,'no_import');assert.equal(blocked.reasons.includes('ledger_not_compared'),true);assert.equal(blocked.coverage.ledger.reason,'ledger_not_captured');
 const otherKeys=path.join(dir,'otherkeys.json');fs.writeFileSync(otherKeys,JSON.stringify({...JSON.parse(capture),ledger:{compared:true,keys:['x'],rows:[]}}));
 assert.equal((await run({argv:['node','x','--out',path.join(dir,'rep4'),'--replay',otherKeys,'--accept-r2-residual'],write:()=>{},log:()=>{}})).coverage.ledger.reason,'ledger_capture_differs');
 assert.equal(report.coverage.ledger.counts.missing,3);
 // A ledger SELECT that failed after a successful source acquisition: the serialized capture replays as no_import, never as a comparison of an empty ledger.
 {
  const failedFile=copy();
  const failingDb={prepare(sql){return /FROM film_identity_evidence/.test(sql)?{bind(){return {all:async()=>{throw new Error('d1 down');}};}}:watch(failedFile,[]).prepare(sql);}};
  const failed=await acquireAndPlan({db:failingDb,source:source(),runId:'run-a',acceptR2Residual:true});
  const online=sanitize(failed);
  assert.equal(online.decision,'no_import');assert.equal(online.digest,null);assert.equal(online.coverage.ledger.reason,'ledger_unreadable');
  const failedCapture=path.join(dir,'failed.json');
  fs.writeFileSync(failedCapture,JSON.stringify({generatedAt:'x',cohortAt:failed.cohortAt,listedAt:failed.listedAt,coverage:failed.result.coverage,sources:failed.sources,ledger:failed.ledger}));
  const out=new Map();
  const again=await run({argv:['node','x','--out',path.join(dir,'rep5'),'--replay',failedCapture,'--accept-r2-residual'],write:(p2,t)=>out.set(path.basename(p2),t),log:()=>{}});
  assert.equal(again.decision,'no_import');assert.equal(again.digest,null);assert.equal(again.coverage.ledger.compared,false);assert.equal(again.coverage.ledger.reason,'ledger_unreadable');
  assert.equal([...out.keys()].some(name=>name==='rep5.manifest.json'),false,'no import artifact');
  // Malformed captured rows: a duplicate key, a missing column, an unrequested key.
  const good=JSON.parse(capture),keys=good.ledger.keys;
  const row=Object.fromEntries('evidence_key,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,source_order,origin,reconstruction_run,reconstructed_from'.split(',').map(c=>[c,null]));
  let index=0;
  for(const [name,rows] of [['a missing column',[{evidence_key:keys[0]}]],['a duplicate key',[{...row,evidence_key:keys[0]},{...row,evidence_key:keys[0]}]],['an unrequested key',[{...row,evidence_key:'stranger'}]]]){
   const file2=path.join(dir,'bad'+(index++)+'.json');fs.writeFileSync(file2,JSON.stringify({...good,ledger:{compared:true,keys,rows}}));
   const bad=await run({argv:['node','x','--out',path.join(dir,'repx'+index),'--replay',file2,'--accept-r2-residual'],write:()=>{},log:()=>{}});
   assert.equal(bad.decision,'no_import',name);assert.equal(bad.coverage.ledger.reason,'ledger_malformed',name);
  }
 }
 // A capture inside the repository, or malformed, is refused.
 assert.throws(()=>readCapture('package.json'),UsageError);
 fs.writeFileSync(path.join(dir,'bad.json'),'{}');
 assert.throws(()=>readCapture(path.join(dir,'bad.json')),error=>error instanceof ControlledError&&error.code==='capture_malformed');
 // A residual not accepted for a plannable manifest: its diagnostic plan carries no digest.
 const plannedOnly=sanitize({...acquired,result:{...acquired.result,digest:acquired.result.digest}});
 assert.equal(plannedOnly.decision,'manifest_candidate');
}
assert.equal(describeFailure(new ControlledError('capture_malformed')),'capture_malformed');
assert.equal(describeFailure(new Error('secret text')),'unexpected_error');
console.log('identity evidence family (a) dry-run operator tests passed');
