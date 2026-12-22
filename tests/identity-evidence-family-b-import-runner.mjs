import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-622: the production import runner of family (b) (scripts/identity-evidence-family-b-import.mjs), offline: a scratch sqlite database from the real migration chain behind a fake D1 REST
// endpoint, the REAL runner `run`, the REAL ER operators, a manifest produced by the REAL dry-run pipeline. No network, no credential value, no production access.
//  - arguments (no echo), the manifest file (outside the repository, kind, family, the digest recomputed and equal to the file's AND the owner's), the production target pin;
//  - the preconditions of `apply` fail closed: writers not on, an authority that is not `d1`/`open`, a GAP between the cohort and a writer's live coverage; `check` writes nothing;
//  - `apply` is idempotent for one digest, bounded invocations resume, a moved source stops the run terminally (`source_moved`), the four counts and the ledger rows read back;
//  - the transport: only the statements the ER operators emit may be written, only in `apply`; anything else is refused before a request;
//  - the printed report holds counts, states and the digest only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {changeWriter} from '../src/identity-evidence-writer.js';
import {parseArgs,readManifest,run,guardedTransport,isAllowedWrite,isRead,preconditions,strictBinding,describeFailure} from '../scripts/identity-evidence-family-b-import.mjs';
import {acquireAndPlan} from '../scripts/identity-evidence-family-b-dry-run.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from '../scripts/published-epg-production.mjs';
import {ControlledError,UsageError} from '../scripts/letterboxd-claim-cohort-preflight-production.mjs';

const NEW='0044_identity_evidence_reconstruction_import.sql';
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const chain=files.slice(0,files.indexOf(NEW)+1);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-family-b-import-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text,json=false)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const ok=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqlite(file,text,true);assert.equal(r.status,0,r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
// AIR-988: no real waits. The lease expiry lives on the DATABASE clock (run assertion and 0044 triggers read sqlite 'now'), which cannot be injected without changing production SQL.
// "Time passes" moves the stored expiry earlier by `ms` (the guard triggers on the run table are lifted for that one fixture UPDATE and restored verbatim in the same session), so
// every later database-clock check runs on the real triggers and sees the elapsed time deterministically.
const elapse=(file,ms)=>{
 const triggers=rows(file,"SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='identity_evidence_import_run'");
 assert.ok(triggers.length>0,'the run table has its guard triggers');
 ok(file,triggers.map(item=>'DROP TRIGGER '+item.name+';').join('\n')+"\nUPDATE identity_evidence_import_run SET lease_expires_at=strftime('%Y-%m-%dT%H:%M:%fZ',lease_expires_at,'-"+(ms/1000).toFixed(3)+" seconds') WHERE state='running';\n"+triggers.map(item=>item.sql+';').join('\n'));
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='identity_evidence_import_run'")[0].n,triggers.length,'every guard trigger is restored');
};
const template=path.join(root,'template.sqlite');
ok(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
ok(template,"UPDATE discovery_authority SET mode='d1',cutover='open',generation=7 WHERE id=1");
const lit=value=>"'"+String(value).replace(/'/g,"''")+"'";
let n=0;
const database=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const argv=(...rest)=>['node','script',...rest];
const OBS=i=>'film secret-title-'+i+'|2000';
const history=(file,i,written='2026-11-02T00:00:00.000Z',payload={status:'verified',identitySource:'tmdb_detail',tmdbId:100+i,checkedAt:'2026-11-01T00:00:00.000Z'})=>
 ok(file,'INSERT INTO discovery_decision_history (observation_key,revision,generation,written_at,writer,payload_json) VALUES ('+[lit(OBS(i)),1,1,lit(written),lit('resolver_chunk'),lit(JSON.stringify(payload))].join(',')+')');
const seed=(file,count)=>{for(let i=1;i<=count;i++)history(file,i);};
const activate=async(file,{drainAt='2026-11-01T00:00:01.000Z'}={})=>{
 const env={DB:d1Standin(file)};
 for(const writer of ['discovery_decision','discovery_owner']){
  await changeWriter(env,{writer,kind:'activate',expectedGeneration:0,reason:'test',deployedVersion:'abc',evidenceLink:'https://example.test/e',now:'2026-11-01T00:00:00.000Z'});
  await changeWriter(env,{writer,kind:'drain_complete',expectedGeneration:1,reason:'test',deployedVersion:'abc',evidenceLink:'https://example.test/e',drainEvidence:'drained',now:drainAt});
 }
};
// The manifest the REAL dry-run pipeline produces from the seeded database, written as the private artifact.
const artifact=async(file,{runId='rb-run'}={})=>{
 const planned=await acquireAndPlan({db:d1Standin(file),source:{async list(){return [];},async read(){return {readError:'missing'};}},runId});
 assert.ok(planned.result.manifest,'the dry run produced a manifest');
 const target=path.join(root,'manifest-'+(n++)+'.json');
 fs.writeFileSync(target,JSON.stringify({kind:'family_b_import_manifest',digest:planned.result.digest,manifest:planned.result.manifest}),{mode:0o600});
 return {file:target,digest:planned.result.digest,manifest:planned.result.manifest,cohortAt:planned.cohortAt};
};

// ---- the fake D1 REST endpoint over sqlite ----
const ENV={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'token-not-real'};
// `delayAfterClaim` (AIR-948 CI-3): the artificial delay starts at the claim of the run (the `running` update) and stops after `delayBudgetMs` in total. The lease case needs the staged readback that follows the claim to outlast a 1000 ms lease, not every request of the run to be slow.
function world(file,{hook=null,delayMs=0,delayAfterClaim=false,delayBudgetMs=Infinity}={}){
 const counts={requests:0,reads:0,writes:0,statements:0,refused:0};let delayed=0,claimed=!delayAfterClaim;
 const fetchImpl=async(url,init={})=>{
  const method=String(init.method||'GET').toUpperCase();
  if(method==='GET')return new Response(JSON.stringify({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:PRODUCTION_DATABASE_NAME}}),{status:200});
  counts.requests++;
  const body=JSON.parse(init.body);
  const list=Array.isArray(body.batch)?body.batch.map(item=>item.sql):[body.sql];
  if(!claimed&&list.some(sql=>/^\s*UPDATE identity_evidence_import_run SET state='running'/.test(sql)))claimed=true;
  if(delayMs&&claimed&&delayed<delayBudgetMs){delayed+=delayMs;elapse(file,delayMs);}
  const custom=await hook?.(list,counts);if(custom)return custom;
  const isWrite=list.some(sql=>/^\s*(INSERT|UPDATE|DELETE)/i.test(sql));
  if(isWrite){
   counts.writes++;counts.statements+=list.length;
   const r=sqlite(file,'BEGIN;\n'+list.join('\n')+'\nCOMMIT;\nSELECT total_changes() AS n;',true);
   if(r.status!==0)return new Response(JSON.stringify({success:false,errors:[{message:String(r.stderr).slice(0,200)}]}),{status:400});
   const written=Number(JSON.parse(r.stdout.trim()).pop().n);
   return new Response(JSON.stringify({success:true,result:list.map((_,i)=>({success:true,results:[],meta:{rows_read:0,rows_written:i===0?written:0,changed_db:true}}))}),{status:200});
  }
  counts.reads++;
  const results=list.map(sql=>{const r=sqlite(file,sql.replace(/;\s*$/,'')+';',true);assert.equal(r.status,0,r.stderr);const out=r.stdout.trim()?JSON.parse(r.stdout):[];return {success:true,results:out,meta:{rows_read:out.length,rows_written:0,changed_db:false}};});
  return new Response(JSON.stringify({success:true,result:results}),{status:200});
 };
 return {fetchImpl,counts};
}
const exec=async(file,mode,art,{extra=[],env=ENV,w=null}={})=>{
 const world_=w||world(file);const logged=[];
 const report=await run({argv:argv(mode,'--manifest',art.file,'--digest',art.digest,...extra),env,fetchImpl:world_.fetchImpl,log:text=>logged.push(text)});
 return {report,counts:world_.counts,logged};
};
const ledger=file=>rows(file,"SELECT COUNT(*) AS n FROM film_identity_evidence WHERE origin='reconstruction'")[0].n;

// ---- 1. arguments ----
assert.throws(()=>parseArgs(argv()),/check\|apply\|readback/);
assert.throws(()=>parseArgs(argv('apply')),/--manifest/);
assert.throws(()=>parseArgs(argv('apply','--manifest','x')),/--digest/);
assert.throws(()=>parseArgs(argv('apply','--manifest','x','--digest','a'.repeat(64))),/apply needs --owner/);
assert.throws(()=>parseArgs(argv('check','--manifest','x','--digest','a'.repeat(64),'--owner','o')),/apply only/);
assert.throws(()=>parseArgs(argv('apply','--manifest','x','--digest','nothex','--owner','o')),/64-hex/);
assert.throws(()=>parseArgs(argv('apply','--manifest','x','--digest','a'.repeat(64),'--owner','o','--max-chunks','0')),/--max-chunks/);
assert.deepEqual(parseArgs(argv('apply','--manifest','x','--digest','a'.repeat(64),'--owner','o','--max-chunks','5')),{mode:'apply',manifest:'x',digest:'a'.repeat(64),owner:'o',maxChunks:5,leaseMs:null});
assert.equal(parseArgs(argv('apply','--manifest','x','--digest','a'.repeat(64),'--owner','o','--lease-ms','900000')).leaseMs,900000);
for(const bad of ['999','3600001','1.5','abc'])assert.throws(()=>parseArgs(argv('apply','--manifest','x','--digest','a'.repeat(64),'--owner','o','--lease-ms',bad)),/--lease-ms/);
assert.throws(()=>parseArgs(argv('apply','--manifest','x','--digest','a'.repeat(64),'--owner','o','--lease-ms')),/--lease-ms/);
assert.throws(()=>parseArgs(argv('readback','--manifest','x','--digest','a'.repeat(64),'--lease-ms','900000')),/apply only/);
{
 let error;try{parseArgs(argv('check','--manifest','x','--digest','a'.repeat(64),'--private-sentinel-token'));}catch(caught){error=caught;}
 assert.ok(error instanceof UsageError);assert.ok(!error.message.includes('sentinel'));assert.ok(!describeFailure(error).includes('sentinel'));
}

// ---- 2. the manifest file ----
{
 const file=database();seed(file,3);
 const art=await artifact(file);
 assert.equal((await readManifest(art.file,art.digest)).family,'b');
 await assert.rejects(()=>readManifest(art.file,'b'.repeat(64)),error=>error.code==='manifest_digest_mismatch','the digest named by the owner must equal the manifest');
 const raw=JSON.parse(fs.readFileSync(art.file,'utf8'));
 const wrongFile=path.join(root,'wrong-digest.json');fs.writeFileSync(wrongFile,JSON.stringify({...raw,digest:'c'.repeat(64)}));
 await assert.rejects(()=>readManifest(wrongFile,art.digest),error=>error.code==='manifest_digest_mismatch','the file digest must equal the recomputed one');
 const tampered=JSON.parse(JSON.stringify(raw));tampered.manifest.chunks[0].rows[0].objectValue='999';
 const tamperedFile=path.join(root,'tampered.json');fs.writeFileSync(tamperedFile,JSON.stringify(tampered));
 await assert.rejects(()=>readManifest(tamperedFile,art.digest),error=>['manifest_digest_mismatch','manifest_invalid'].includes(error.code),'a tampered manifest is refused');
 const wrongKind=path.join(root,'diagnostic.json');fs.writeFileSync(wrongKind,JSON.stringify({kind:'family_b_diagnostic_plan_not_importable',manifest:raw.manifest}));
 await assert.rejects(()=>readManifest(wrongKind,art.digest),error=>error.code==='manifest_not_an_import_artifact','a diagnostic plan is never importable');
 const wrongFamily=path.join(root,'family-c.json');fs.writeFileSync(wrongFamily,JSON.stringify({...raw,manifest:{...raw.manifest,family:'c'}}));
 await assert.rejects(()=>readManifest(wrongFamily,art.digest),error=>['manifest_wrong_family','manifest_invalid','manifest_digest_mismatch'].includes(error.code));
 await assert.rejects(()=>readManifest(path.join(root,'missing.json'),art.digest),/not readable/);
 await assert.rejects(()=>readManifest('docs/README.md',art.digest),/outside the repository/);
 fs.writeFileSync(path.join(root,'junk.json'),'not json');
 await assert.rejects(()=>readManifest(path.join(root,'junk.json'),art.digest),error=>error.code==='manifest_unreadable');
}

// ---- 3. the transport allowlist ----
{
 for(const sql of ['INSERT INTO film_identity_evidence (evidence_key) VALUES (1)','INSERT INTO identity_evidence_import_chunk (run_id) VALUES (1)','INSERT INTO identity_evidence_import_cas (id,ok) VALUES (1,(SELECT 1))','UPDATE identity_evidence_import_run SET state=\'stopped\' WHERE run_id=\'x\''])assert.ok(isAllowedWrite(sql),sql);
 for(const sql of ['INSERT INTO discovery_decision_history (observation_key) VALUES (1)','UPDATE discovery_decision SET status=1','UPDATE film SET x=1','DELETE FROM identity_evidence_import_row','DROP TABLE film_identity_evidence','PRAGMA writable_schema=1','CREATE TABLE x (a)','INSERT INTO identity_evidence_import_row (a) VALUES (1); DELETE FROM film','INSERT INTO identity_evidence_writer (writer) VALUES (1)','UPDATE identity_evidence_writer_change SET x=1'])assert.ok(!isAllowedWrite(sql),sql);
 assert.ok(isRead('SELECT 1')&&isRead("WITH a AS (SELECT 1) SELECT * FROM a")&&!isRead('SELECT 1; DELETE FROM film')&&!isRead('INSERT INTO identity_evidence_import_row VALUES (1)'));
 const stats={requests:0,writeRequests:0,rowsRead:0,rowsWritten:0};
 let sent=0;
 const post=(guard,body)=>guard('https://example.invalid/query',{method:'POST',body:JSON.stringify(body)});
 const echo=async()=>{sent++;return new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_read:1,rows_written:0,changed_db:false}}]}),{status:200});};
 const readOnly=guardedTransport(echo,{allowWrites:false,stats}),writer=guardedTransport(echo,{allowWrites:true,stats});
 await post(readOnly,{sql:'SELECT 1'});await post(readOnly,{batch:[{sql:'SELECT 1;'},{sql:'SELECT 2;'}]});
 await assert.rejects(()=>post(readOnly,{batch:[{sql:'INSERT INTO identity_evidence_import_row (a) VALUES (1);'}]}),error=>error.code==='write_refused_in_this_mode');
 for(const body of [{sql:'DROP TABLE film'},{batch:[{sql:'INSERT INTO identity_evidence_import_row (a) VALUES (1);'},{sql:'UPDATE film SET x=1;'}]},{batch:[{sql:'SELECT 1;'},{sql:'INSERT INTO identity_evidence_import_row (a) VALUES (1);'}]},{batch:[]},{}])
  await assert.rejects(()=>post(writer,body),error=>error.code==='statement_refused');
 await post(writer,{batch:[{sql:'INSERT INTO identity_evidence_import_row (a) VALUES (1);'},{sql:"UPDATE identity_evidence_import_run SET state='x' WHERE run_id='y';"}]});
 await assert.rejects(()=>guardedTransport(echo,{allowWrites:true,stats})('https://example.invalid/x',{method:'DELETE'}),error=>error.code==='statement_refused');
 assert.equal(sent,3,'only the two reads and the one allowed write reached the network');
 const lying=guardedTransport(async()=>new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_read:0,rows_written:3,changed_db:true}}]}),{status:200}),{allowWrites:false,stats:{requests:0,writeRequests:0,rowsRead:0,rowsWritten:0}});
 await assert.rejects(()=>post(lying,{sql:'SELECT 1'}),error=>error.code==='unexpected_write_reported','a read that reports a write stops the run');
}

// ---- 4. the production target pin ----
{
 const file=database();seed(file,2);const art=await artifact(file);
 let calls=0;
 await assert.rejects(()=>run({argv:argv('check','--manifest',art.file,'--digest',art.digest),env:{...ENV,D1_BACKFILL_ACCOUNT_ID:'a'.repeat(32)},fetchImpl:async()=>{calls++;throw new Error('network');},log:()=>{}}),error=>error.reason==='account_mismatch');
 await assert.rejects(()=>run({argv:argv('check','--manifest',art.file,'--digest',art.digest),env:{},fetchImpl:async()=>{calls++;throw new Error('network');},log:()=>{}}),error=>error.reason==='configuration');
 assert.equal(calls,0,'no request before the target validates');
 const w=world(file);
 const wrongName=async(url,init)=>{if(String(init?.method||'GET')==='GET')return new Response(JSON.stringify({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'other'}}),{status:200});return w.fetchImpl(url,init);};
 await assert.rejects(()=>run({argv:argv('check','--manifest',art.file,'--digest',art.digest),env:ENV,fetchImpl:wrongName,log:()=>{}}),error=>error.code==='target_identity_mismatch');
 assert.equal(w.counts.requests,0);
}

// ---- 5. the preconditions fail closed; `check` writes nothing ----
{
 const file=database();seed(file,3);const art=await artifact(file);
 // Writers off (never activated): refused.
 const off=await exec(file,'check',art);
 assert.equal(off.report.exitCode,1);assert.equal(off.report.preconditions.pass,false);
 assert.ok(off.report.preconditions.checks.filter(item=>item.name.startsWith('writer_on:')).every(item=>item.pass===false));
 assert.equal(off.counts.writes,0,'check writes nothing');
 const refused=await exec(file,'apply',art,{extra:['--owner','op-1']});
 assert.equal(refused.report.refused,'preconditions_failed');assert.equal(refused.report.exitCode,2);assert.equal(refused.counts.writes,0,'a refused apply sends no write request');assert.equal(ledger(file),0);
 // An authority that is not d1/open.
 await activate(file);
 ok(file,"UPDATE discovery_authority SET cutover='held' WHERE id=1");
 const held=await exec(file,'check',art);
 assert.equal(held.report.preconditions.checks.find(item=>item.name==='discovery_authority_d1_open').pass,false);assert.equal(held.report.exitCode,1);
 ok(file,"UPDATE discovery_authority SET cutover='open' WHERE id=1");
 // Writers on with live coverage beginning BEFORE the cohort: no gap, the check passes.
 const good=await exec(file,'check',art);
 assert.equal(good.report.preconditions.pass,true);assert.equal(good.report.exitCode,0);assert.equal(good.counts.writes,0);
 // Rows written after the cohort are covered live (coverage began before the cohort): still no gap.
 history(file,50,new Date(Date.parse(art.cohortAt)+60000).toISOString());
 const later=await exec(file,'check',art);
 assert.equal(later.report.preconditions.pass,true);assert.equal(later.report.preconditions.rowsAfterCohort,1);
}

// ---- 6. the GAP between the cohort and the live coverage ----
{
 const file=database();seed(file,3);const art=await artifact(file);
 const cohortMs=Date.parse(art.cohortAt);
 const coverageAt=new Date(cohortMs+3600000).toISOString();
 await activate(file,{drainAt:coverageAt});
 // Coverage begins an hour AFTER the cohort and no row was written in between: the gap is empty.
 const empty=await exec(file,'check',art);
 assert.equal(empty.report.preconditions.pass,true,JSON.stringify(empty.report.preconditions.checks));
 // A row written inside the gap belongs to neither the manifest nor the live evidence: refused.
 history(file,60,new Date(cohortMs+600000).toISOString());
 const gap=await exec(file,'check',art);
 assert.equal(gap.report.preconditions.pass,false);
 assert.deepEqual(gap.report.preconditions.checks.filter(item=>item.name.startsWith('no_gap:')).map(item=>item.detail.gapRows),[1,1]);
 const refused=await exec(file,'apply',art,{extra:['--owner','op-1']});
 assert.equal(refused.report.refused,'preconditions_failed');assert.equal(refused.counts.writes,0);
}

// ---- 7. apply: a complete import, idempotent, counts and ledger rows read back ----
{
 const file=database();seed(file,3);await activate(file);const art=await artifact(file);
 const total=art.manifest.chunks.reduce((sum,chunk)=>sum+chunk.rows.length,0);
 assert.equal(total,3);
 const done=await exec(file,'apply',art,{extra:['--owner','op-1']});
 assert.equal(done.report.exitCode,0);assert.equal(done.report.apply.state,'complete');assert.equal(done.report.apply.failure,null);
 assert.deepEqual(done.report.apply.totals,{stagedKeys:3,inserted:3,alreadyImported:0,liveCovered:0,reconstructedEquivalent:0});
 assert.equal(ledger(file),3);assert.ok(done.counts.writes>0);assert.equal(done.report.transport.writeRequests,done.counts.writes);
 // The report is counts and states only.
 const text=JSON.stringify(done.report);
 for(const secret of ['secret-title','token-not-real','op-1x'])assert.ok(!text.includes(secret));
 // Idempotent: a second apply of the same digest changes nothing.
 const again=await exec(file,'apply',art,{extra:['--owner','op-1']});
 assert.equal(again.report.apply.state,'complete');assert.equal(ledger(file),3);assert.deepEqual(again.report.apply.failure,null);
 // Readback only reads.
 const back=await exec(file,'readback',art);
 assert.equal(back.report.exitCode,0);assert.equal(back.report.readback.accepted,true);assert.equal(back.report.readback.settled,true);assert.equal(back.report.readback.receiptedChunks,art.manifest.chunks.length);
 assert.deepEqual(back.report.readback.totals,{stagedKeys:3,inserted:3,alreadyImported:0,liveCovered:0,reconstructedEquivalent:0});assert.equal(back.counts.writes,0);
 assert.equal(done.report.apply.acceptance.accepted,true,'a complete run is reported only through the same bound acceptance');
 assert.equal(done.report.apply.writersUnchanged,true);assert.equal(done.report.apply.leaseMs,1200000,'the lease named by the L3 plan is reported');
}

// ---- 8. bounded invocations resume; a moved source stops the run terminally ----
{
 const file=database();seed(file,120);await activate(file);const art=await artifact(file);
 assert.ok(art.manifest.chunks.length>=3,'120 sources are at least three chunks of 50');
 const first=await exec(file,'apply',art,{extra:['--owner','op-1','--max-chunks','1']});
 assert.equal(first.report.exitCode,1,'a bounded invocation that left chunks');assert.equal(first.report.apply.state,'running');assert.equal(first.report.apply.receiptedChunks,1);
 const resumed=await exec(file,'apply',art,{extra:['--owner','op-1']});
 assert.equal(resumed.report.exitCode,0);assert.equal(resumed.report.apply.state,'complete');assert.equal(ledger(file),120);
 assert.equal(resumed.report.apply.totals.inserted,120,'the resumed run reports every chunk once');
}
{
 const file=database();seed(file,120);await activate(file);const art=await artifact(file);
 const first=await exec(file,'apply',art,{extra:['--owner','op-1','--max-chunks','1']});
 assert.equal(first.report.apply.receiptedChunks,1);
 // A source of a LATER chunk changes after the dry run: the chunk's atomic batch stops the run as source_moved, and nothing of that chunk commits.
 const lastChunk=art.manifest.chunks.at(-1),movedSource=lastChunk.sources[0].key.observation_key;
 ok(file,"UPDATE discovery_decision_history SET payload_json=json_set(payload_json,'$.tmdbId',999999) WHERE observation_key="+lit(movedSource));
 const stopped=await exec(file,'apply',art,{extra:['--owner','op-1']});
 // With `retries: 0` (no chunk is ever re-sent) ER does not run its re-send diagnosis, so the failure surfaces bare and the RUNNER classifies it read-only from the approved manifest's guards.
 assert.equal(stopped.report.exitCode,2);assert.ok(stopped.report.apply.failure);assert.equal(stopped.report.apply.diagnosis,'source_moved');assert.equal(stopped.report.apply.state,'running','the run is left running: nothing stopped it');
 const before=ledger(file);assert.ok(before<120,'the moved chunk did not commit');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM identity_evidence_import_receipt")[0].n,art.manifest.chunks.length-1,'every other chunk is receipted, the moved one is not');
 // A rerun fails the same way and commits nothing more (the owner abandons this run and re-runs the dry run: a new cohort and digest).
 const rerun=await exec(file,'apply',art,{extra:['--owner','op-1']});
 assert.equal(rerun.report.exitCode,2);assert.equal(ledger(file),before);
}

// ---- 9. the readback is bound to the approved manifest (P1-A) ----
{
 const file=database();seed(file,3);await activate(file);const art=await artifact(file);
 await exec(file,'apply',art,{extra:['--owner','op-1']});
 // A different manifest of the SAME run id (another digest): the settled run is not accepted, nothing is written.
 const other=database();seed(other,4);const art2=await artifact(other);
 assert.notEqual(art2.digest,art.digest);assert.equal(art2.manifest.runId,art.manifest.runId);
 const wrong=await exec(file,'readback',art2);
 assert.equal(wrong.report.exitCode,1);assert.equal(wrong.report.readback.accepted,false);assert.ok(wrong.report.readback.failures[0].startsWith('run_matches_manifest:'));assert.equal(wrong.counts.writes,0);
 const checkWrong=await exec(file,'check',art2);
 assert.equal(checkWrong.report.preconditions.pass,false);assert.equal(checkWrong.report.preconditions.checks.find(item=>item.name==='run_matches_manifest').pass,false);assert.equal(checkWrong.report.preconditions.readiness,'mismatch');
 const refusedApply=await exec(file,'apply',art2,{extra:['--owner','op-1']});
 assert.equal(refusedApply.report.refused,'preconditions_failed');assert.equal(refusedApply.counts.writes,0);
 // `check` distinguishes a settled run from readiness to start a new one.
 const settled=await exec(file,'check',art);assert.equal(settled.report.preconditions.readiness,'settled');
 const fresh=database();seed(fresh,3);await activate(fresh);assert.equal((await exec(fresh,'check',art)).report.preconditions.readiness,'absent');
 // Inconsistent evidence on a complete run: every one is refused (triggers are dropped in the scratch copy only to forge the evidence).
 const forge=(change,expected)=>async()=>{
  const f=database();seed(f,3);await activate(f);const a=await artifact(f);
  await exec(f,'apply',a,{extra:['--owner','op-1']});
  const triggers=rows(f,"SELECT name FROM sqlite_master WHERE type='trigger'").map(row=>row.name);
  ok(f,triggers.map(name=>'DROP TRIGGER '+name+';').join('\n')+'\n'+change);
  const verdict=await exec(f,'readback',a);
  assert.equal(verdict.report.exitCode,1,change);assert.equal(verdict.report.readback.accepted,false);assert.ok(verdict.report.readback.failures.some(item=>item.startsWith(expected)),change+' -> '+JSON.stringify(verdict.report.readback.failures));assert.equal(verdict.counts.writes,0);
 };
 await forge("DELETE FROM identity_evidence_import_receipt WHERE chunk_no=1","receipt_chunk_coverage")();
 await forge("UPDATE identity_evidence_import_receipt SET inserted=inserted-1,already_imported=already_imported+1","ledger_inserted_by_this_run")();
 await forge("UPDATE identity_evidence_import_receipt SET staged_keys=staged_keys+1,inserted=inserted+1","receipt_staged_keys")();
 await forge("DELETE FROM film_identity_evidence WHERE origin='reconstruction'","ledger_has_every_staged_key")();
 await forge("UPDATE identity_evidence_import_row SET subject_value='tampered' WHERE ordinal=1","staging_digest")();
}

// ---- 10. the lease envelope and the retry policy (P1-B) ----
{
 // A slow staging readback: the claim, then the whole staged manifest is read back BEFORE the first renewal. With a short lease and a slow endpoint the attempt loses its lease; with the
 // lease the L3 plan names the same import completes. (No change to the ER lease contract, no automatic reset.)
 const slow=async lease=>{
  const file=database();seed(file,120);await activate(file);const art=await artifact(file);
  const w=world(file,{delayMs:120,delayAfterClaim:true,delayBudgetMs:3000});
  const result=await exec(file,'apply',art,{extra:['--owner','op-1','--lease-ms',String(lease)],w});
  return {result,file,art};
 };
 const tight=await slow(1000);
 assert.equal(tight.result.report.exitCode,2);assert.ok(tight.result.report.apply.failure);assert.equal(tight.result.report.apply.diagnosis,'lease_expired','a lease shorter than the staged readback ends before the first chunk commits (the chunk batch asserts it at commit)');
 assert.equal(rows(tight.file,"SELECT COUNT(*) AS n FROM identity_evidence_import_receipt")[0].n,0,'nothing was imported');
 // Same elapsed virtual time (3 s) on a 60 s lease: not past expiry, still held, the run completes (a 1000 ms lease on real time would itself race the runner, so the pair is 1 s vs 60 s).
 const roomy=await slow(60000);
 assert.equal(roomy.result.report.exitCode,0);assert.equal(roomy.result.report.apply.state,'complete');assert.equal(roomy.result.report.apply.leaseMs,60000);
 // The short lease has expired (virtual elapsed time above): a new attempt takes the run over: it is not stranded (the lease is not reset by this runner).
 const takeover=await exec(tight.file,'apply',tight.art,{extra:['--owner','op-2','--lease-ms','60000']});
 assert.equal(takeover.report.apply.state,'complete');assert.equal(takeover.report.exitCode,0);
 // `retries: 0`: a chunk batch that fails without a receipt is NOT re-sent within the invocation.
 const file=database();seed(file,3);await activate(file);const art=await artifact(file);
 let chunkBatches=0;
 const failing=world(file,{hook:list=>{if(list.some(sql=>/^\s*INSERT INTO film_identity_evidence/.test(sql))){chunkBatches++;return new Response('{}',{status:503});}return null;}});
 const attempt=await exec(file,'apply',art,{extra:['--owner','op-1'],w:failing});
 assert.equal(attempt.report.exitCode,2);assert.ok(attempt.report.apply.failure);assert.equal(chunkBatches,1,'one send only: the ER default of two re-sends is switched off');
}

// ---- 11. fail-closed readiness (P1-C): malformed REST answers and invalid stored values, through apply ----
{
 const envelope=results=>new Response(JSON.stringify({success:true,result:results}),{status:200});
 const meta={rows_read:1,rows_written:0,changed_db:false};
 const rowsOf=rowsList=>envelope([{success:true,results:rowsList,meta}]);
 const refuse=async(name,hook,{writersOn=true,expect='precheck'}={})=>{
  const file=database();seed(file,3);if(writersOn)await activate(file);const art=await artifact(file);
  const w=world(file,{hook});
  let report=null,error=null;
  try{report=(await exec(file,'apply',art,{extra:['--owner','op-1'],w})).report;}catch(caught){error=caught;}
  assert.equal(w.counts.writes,0,name+': no write request');
  assert.equal(ledger(file),0,name);
  assert.ok(error||report.refused==='preconditions_failed',name+': refused or an error');
 };
 const cohortGap=list=>/FROM discovery_decision_history WHERE written_at >/.test(list[0]);
 await refuse('count null',list=>cohortGap(list)?rowsOf([{n:null}]):null);
 await refuse('count false',list=>cohortGap(list)?rowsOf([{n:false}]):null);
 await refuse('count empty string',list=>cohortGap(list)?rowsOf([{n:''}]):null);
 await refuse('count string number',list=>cohortGap(list)?rowsOf([{n:'0'}]):null);
 await refuse('count negative',list=>cohortGap(list)?rowsOf([{n:-1}]):null);
 await refuse('count two rows',list=>cohortGap(list)?rowsOf([{n:0},{n:0}]):null);
 await refuse('count no rows',list=>cohortGap(list)?rowsOf([]):null);
 const writersQuery=list=>/FROM identity_evidence_writer WHERE writer IN/.test(list[0]);
 const good={writer:'discovery_decision',state:'on',generation:2,coverage_from:'2026-11-01T00:00:01.000Z'};
 const other={...good,writer:'discovery_owner'};
 await refuse('writer row missing',list=>writersQuery(list)?rowsOf([good]):null);
 await refuse('writer row duplicated',list=>writersQuery(list)?rowsOf([good,good,other]):null);
 await refuse('writer on without a coverage date',list=>writersQuery(list)?rowsOf([{...good,coverage_from:null},other]):null);
 await refuse('writer coverage date not canonical',list=>writersQuery(list)?rowsOf([{...good,coverage_from:'yesterday'},other]):null);
 await refuse('writer generation string',list=>writersQuery(list)?rowsOf([{...good,generation:'2'},other]):null);
 await refuse('writer generation boolean',list=>writersQuery(list)?rowsOf([{...good,generation:true},other]):null);
 await refuse('authority generation text',list=>/FROM discovery_authority/.test(list[0])?rowsOf([{mode:'d1',cutover:'open',generation:'7'}]):null);
 await refuse('authority two rows',list=>/FROM discovery_authority/.test(list[0])?rowsOf([{mode:'d1',cutover:'open',generation:7},{mode:'d1',cutover:'open',generation:7}]):null);
 // A writer whose last recorded transition is not the flip that began the coverage is not unbroken.
 await refuse('last transition is not the flip',list=>/FROM identity_evidence_writer_change/.test(list[0])?rowsOf([{seq:99,to_state:'off',generation:3,recorded_at:'2026-11-02T00:00:00.000Z'}]):null);
 // Accounting is required: an answer without numeric row counts is an error, never zero (reads and writes alike).
 {
  const file=database();seed(file,3);await activate(file);const art=await artifact(file);
  const w=world(file,{hook:list=>/FROM discovery_authority/.test(list[0])?envelope([{success:true,results:[{mode:'d1',cutover:'open',generation:7}]}]):null});
  // (the D1 adapter reports a transport-level refusal as a network failure, a write as write_uncertain)
  await assert.rejects(()=>exec(file,'check',art,{w}),error=>error.kind==='network');
  const noWriteAccounting=world(file,{hook:list=>list.some(sql=>/^\s*INSERT INTO identity_evidence_import_run/.test(sql))?envelope([{success:true,results:[],meta:{}}]):null});
  const unaccounted=await exec(file,'apply',art,{extra:['--owner','op-1'],w:noWriteAccounting});
  assert.equal(unaccounted.report.exitCode,2);assert.ok(unaccounted.report.apply.failure,'a write answer without row accounting fails the invocation');assert.equal(ledger(file),0);
 }
 // A writer control change DURING the invocation: the report says so and the exit code is 2.
 {
  const file=database();seed(file,120);await activate(file);const art=await artifact(file);
  let changed=false;
  const w=world(file,{hook:async list=>{
   if(!changed&&list.some(sql=>/^\s*INSERT INTO film_identity_evidence/.test(sql))){
    changed=true;
    await changeWriter({DB:d1Standin(file)},{writer:'discovery_owner',kind:'break',expectedGeneration:2,reason:'test',deployedVersion:'abc',evidenceLink:'https://example.test/e',breakFrom:'2026-11-01T00:00:02.000Z',now:'2026-11-28T10:00:00.000Z'});
   }
   return null;
  }});
  const result=await exec(file,'apply',art,{extra:['--owner','op-1'],w});
  assert.equal(result.report.apply.writersUnchanged,false);assert.equal(result.report.exitCode,2);
 }
}

// ---- 12. a D1-only runner refuses a manifest with an R2 object before any request (P1-C) ----
{
 const file=database();seed(file,1);
 const evidence={subject:{kind:'discovery_observation',value:OBS(1)},relation:'candidate_for',object:{kind:'tmdb_movie',value:'101'},polarity:'asserts',route:'discovery_scan',method:'tmdb_detail_check',sourceRoot:OBS(1),observedAt:'2026-11-01T00:00:00.000Z'};
 const {planManifest}=await import('../src/identity-evidence-import.js');
 const planned=await planManifest({runId:'rb-r2',family:'b',cohortAt:'2026-11-28T00:00:00.000Z',records:[{source:{kind:'r2_object',key:'admin/actions/discovery_identity_correct/v1/a.json',record:'whole',etag:'etag-1',r2:'admin_action_applied',residualAccepted:true},rows:[{evidence}]}]});
 assert.ok(planned.manifest);
 const target=path.join(root,'r2-manifest.json');fs.writeFileSync(target,JSON.stringify({kind:'family_b_import_manifest',digest:planned.digest,manifest:planned.manifest}));
 const w=world(file);
 await assert.rejects(()=>run({argv:argv('apply','--manifest',target,'--digest',planned.digest,'--owner','op-1'),env:ENV,fetchImpl:w.fetchImpl,log:()=>{}}),error=>error.code==='manifest_has_r2_objects');
 assert.equal(w.counts.requests,0,'refused before any request');
}

console.log('identity evidence family (b) import runner tests passed');
