import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-863: the v67 window of the same operator (0068 only, the inert Predictions migration-control schema S1 of AIR-862): pinned manifest and reference, read-only status, the exact single-file apply with its
// Predictions-only preflight (live leases by real expiry, in-flight put intents, both markers), the accepted AIR-873 alternate and nothing broader, and every failure classification. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV67Reference,driftedMigrationTexts,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-07T14:23:25.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const params=(over={})=>({window:'v67',through:68,start:67,manifestSha256:Op.v67ManifestSha256(),operatorSha256:Op.operatorSha256(),quietUntilMs:NOW+3600000,...over});
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:d1Standin(file),clock,params:{window:'v67'}});

// A v67 database shaped like the 7 Dec 2026 production snapshot: domain d1 held with queue generation, aux d1, two lease rows (one expired), no new object.
const populated=({drift=false,leases=true}={})=>{
 let file;
 if(drift){file=migrated(0);sqliteRun(file,driftedMigrationTexts(undefined,67).map(entry=>entry.text).join('\n'));}
 else file=migrated(67);
 sqliteRun(file,`
UPDATE prediction_domain_authority SET mode='d1',generation=53395,queue_generation=4077,profile_generation=0,writes='held' WHERE id=1;
INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (0,'{}',4077),(1,'{}',4077);
${leases?`INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t1',${NOW-600000},'{"owner":"task-a"}'),('writer','t2',${NOW-1000},'{"instance":"w1"}');`:''}`);
 return file;
};

{
 assert.deepEqual(Op.V67_MANIFEST.map(item=>item.version),[68]);assert.deepEqual(Op.V67_TARGETS,[68]);
 assert.equal(Op.V67_BASE,67);assert.equal(Op.V67_END,68);
 const item=Op.V67_MANIFEST[0],bytes=fs.readFileSync(item.file);
 assert.equal(item.file,'migrations/0068_prediction_migration_control.sql');
 assert.equal(sh(bytes),item.sha256);assert.equal(bytes.length,21121);
 assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
 // the unchanged shared validator admits the file as it is (no pinned extra statement): guard first, version update last, 43 statements
 assert.equal(Op.stepStatements(item).length,43);
 assert.equal(serialize(buildV67Reference()),fs.readFileSync(Op.V67_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 assert.notEqual(Op.v67ManifestSha256(),Op.v58ManifestSha256());assert.notEqual(Op.v67ManifestSha256(),Op.v56ManifestSha256());
 assert.equal(Op.V58_MANIFEST.at(-1).version,67,'the v58 manifest is unchanged and never takes 0068');
 const ref=Op.loadV67Reference();assert.equal(ref.transient.has('prediction_domain_authority_save_v68'),true);
 // the reference holds exactly the prior accepted alternate and no other
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.V67_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
}

{
 const good=['--target','iptv','--window','v67','--apply','--through','68','--start','67','--confirm','apply','--manifest-sha256',Op.v67ManifestSha256(),'--operator-sha256',Op.operatorSha256(),'--quiet-until','2026-12-07T15:00:00Z'];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v67');assert.equal(parsed.through,68);assert.equal(parsed.start,67);assert.equal(parsed.quietUntilMs,Date.parse('2026-12-07T15:00:00Z'));
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['67','69','60'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','through '+through);
 for(const start of ['66','68','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good.slice(0,-2))),error=>error.reason==='usage','the external quiet proof expiry is required');
 assert.throws(()=>Op.parseArgs(A(...swap('--confirm','yes'))),error=>error.reason==='confirm');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v67')).params.window,'v67');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v99')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...swap('--target','other'))),error=>error.reason==='target_invalid');
}

// status: strictly read-only, counts and codes only, the plan decision, the lease attribution by real expiry
{
 const file=populated();const before=sql(file,"SELECT type,name FROM sqlite_master ORDER BY name");
 const out=await status(file);
 assert.equal(out.window,'v67');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.schemaVersion,67);
 assert.equal(out.chain.verified,true,JSON.stringify(out.chain));assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.filesPinned,true);
 assert.equal(out.plan[68].decision,'apply');assert.deepEqual(out.plan[68].remaining,[68]);
 assert.deepEqual(out.facts.leases.map(row=>[row.name,row.live,row.owner]),[['runner',false,'owner:task-a'],['writer',false,'instance:w1']],'two lease rows, both expired: attributed, not counted');
 assert.equal(out.facts.leasesLive,0);assert.equal(out.facts.intents,0);assert.equal(out.inert.ok,true);
 assert.equal(out.markers.prediction_domain_authority[0].mode,'d1');assert.equal(out.markers.prediction_domain_authority[0].writes,'held');
 assert.deepEqual(out.treeBeyondManifest,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>68).sort());
 assert.ok(!JSON.stringify(out).includes('"t1"')&&!JSON.stringify(out).includes('"t2"'),'no lease token leaves the operator');
 assert.deepEqual(sql(file,"SELECT type,name FROM sqlite_master ORDER BY name"),before,'status wrote nothing');
 // a v68 database is already at the target, a v66 one is not this window
 const done=migrated(68);const s68=await status(done);assert.equal(s68.chain.verified,true,JSON.stringify(s68.chain));assert.equal(s68.plan[68].decision,'already_at_target');assert.equal(s68.inert.ok,true,JSON.stringify(s68.inert));
 const s66=await status(migrated(66));assert.equal(s66.plan[68].decision,'schema_unexpected');
 // a live lease is busy, attributed by name and expiry, and the status says so
 const busy=populated({leases:false});sqliteRun(busy,`INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',${NOW+60000},'{"owner":"task-a"}')`);
 const sb=await status(busy);assert.equal(sb.plan[68].decision,'prediction_busy');assert.match(sb.plan[68].detail,/^runner@/);
}

// the exact apply: one atomic batch, the bookmark first, readback; markers and Predictions data unchanged; control row inert
{
 const file=populated();const db=d1Standin(file);
 const before={domain:sql(file,'SELECT * FROM prediction_domain_authority'),aux:sql(file,'SELECT * FROM prediction_aux_authority'),queue:sql(file,'SELECT * FROM prediction_queue ORDER BY seq'),lease:sql(file,'SELECT * FROM prediction_lease ORDER BY name'),cas:sql(file,'SELECT * FROM prediction_domain_cas'),rev:sql(file,'SELECT * FROM prediction_recovery_revision')};
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 const out=await run(db,params(),{ctx});
 assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),68);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 assert.equal(marks.length,1,'one recovery bookmark before the file');assert.deepEqual(Object.keys(ctx.bookmarks),['before68']);
 assert.deepEqual(sql(file,'SELECT * FROM prediction_domain_authority'),before.domain,'domain marker values preserved exactly');
 assert.deepEqual(sql(file,'SELECT * FROM prediction_aux_authority'),before.aux,'aux marker values preserved exactly');
 for(const [key,table,order] of [['queue','prediction_queue','seq'],['lease','prediction_lease','name'],['cas','prediction_domain_cas','id'],['rev','prediction_recovery_revision','id']])assert.deepEqual(sql(file,'SELECT * FROM '+table+' ORDER BY '+order),before[key],table+' preserved');
 assert.deepEqual(sql(file,'SELECT state,journal_active,fence_epoch,new_commits FROM prediction_migration_control'),[{state:'open',journal_active:0,fence_epoch:0,new_commits:0}]);
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM prediction_change_journal')[0].n,0);assert.equal(sql(file,'SELECT COUNT(*) AS n FROM prediction_change_commit')[0].n,0);
 // a second run is refused (the pinned start no longer matches), never a re-apply; nothing is written
 const error=await stop(run(db,params(),{ctx:{track(){}}}),'start_mismatch');assert.equal(error.details.state.schemaVersion,68);assert.equal(version(file),68);
}

// the accepted AIR-873 alternate (the drifted canonical_producer_chain) is accepted at v67 and v68, and only that
{
 const file=populated({drift:true});
 const out=await run(d1Standin(file));
 assert.deepEqual(out.after.chain.acceptedAlternates,['table:canonical_producer_chain']);assert.equal(version(file),68);
 const wrong=populated();sqliteRun(wrong,"CREATE INDEX stray_v67 ON prediction_queue(generation); DROP TRIGGER prediction_recovery_cohort_insert_open");
 const sw=await status(wrong);assert.equal(sw.chain.verified,false);assert.equal(sw.plan[68].decision,'predecessor_unverified','another difference is never accepted');
 // without the owner decision the same drift stays `changed`
 const f2=populated({drift:true});const state=await (async()=>{const rows=sql(f2,"SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");return {schemaVersion:67,master:rows};})();
 const none=Op.chainReportV67(state,{alternateDecision:null});assert.equal(none.verified,false);assert.deepEqual(none.knownAlternateUnapproved,['table:canonical_producer_chain']);
}

// refusals before any write
{
 const stopped=async(mutate,reason,{p=params(),clock,v=67}={})=>{const file=populated();if(mutate)mutate(file);const before=sql(file,"SELECT name FROM sqlite_master ORDER BY name");const error=await stop(run(d1Standin(file),p,{clock}),reason);assert.equal(version(file),v);assert.deepEqual(sql(file,"SELECT name FROM sqlite_master ORDER BY name"),before,'nothing written: '+reason);return error;};
 await stopped(file=>sqliteRun(file,`INSERT OR REPLACE INTO prediction_lease (name,token,expires_at,document_json) VALUES ('writer','t',${NOW+5000},'{"instance":"w1"}')`),'prediction_busy');
 await stopped(file=>sqliteRun(file,"INSERT INTO prediction_domain_intent (key,token,generation,body_sha256) VALUES ('k','t',1,'x')"),'prediction_intent_in_flight');
 await stopped(null,'manifest_sha256_mismatch',{p:params({manifestSha256:'0'.repeat(64)})});
 await stopped(null,'operator_sha256_mismatch',{p:params({operatorSha256:'0'.repeat(64)})});
 await stopped(null,'start_mismatch',{p:params({start:68})});
 await stopped(null,'target_invalid',{p:params({through:67})});
 await stopped(null,'quiet_proof_expired',{p:params({quietUntilMs:NOW-1})});
 await stopped(null,'quiet_proof_expired',{p:params({quietUntilMs:null})});
 await stopped(file=>sqliteRun(file,"CREATE TABLE prediction_migration_control (id INTEGER)"),'predecessor_unverified');
 await stopped(file=>sqliteRun(file,"DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=66 WHERE id=1"),'schema_unexpected',{v:66});
}

// failures of the one atomic batch: a proven rejection that leaves the before-state is "not applied"; anything else is unknown; nothing is retried or restored
{
 // the guard rejects the whole file atomically: here the control table already exists in the middle of the file's run (a racing creator), modelled as a statement failure that rolls the batch back
 const w=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const atomic={prepare:text=>w.db.prepare(text),async batch(statements){try{await w.db.batch([...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message||error));}}};
 const error=await stop(run(atomic),'statement_failed');
 assert.equal(error.details.fileOutcome,'not_applied');assert.equal(version(w.file),67);assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'prediction_change_%' OR name='prediction_migration_control'")[0].n,0,'the failed batch left no object');
 // the same batch that DID commit but whose response is lost is unknown, never retried
 const lost=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let sent=0;
 const e2=await stop(run({prepare:text=>lost.db.prepare(text),async batch(statements){sent++;await lost.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
 assert.equal(e2.details.fileOutcome,'unknown');assert.equal(sent,1,'one send, no retry');assert.equal(version(lost.file),68);
 // a batch that commits but is read back with a different marker is unknown (readback mismatch)
 const odd=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const e3=await stop(run({prepare:text=>odd.db.prepare(text),async batch(statements){await odd.db.batch(statements);sqliteRun(odd.file,"UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1");}}),'write_uncertain');
 assert.equal(e3.details.reason,'readback_mismatch');assert.ok(e3.details.problems.includes('markers'));
 // a quiet-proof expiry between the final read and the send stops before the batch
 const late=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let jumped=false;const clock=()=>NOW+(jumped?45000:0);
 await stop(run(late.db,params({quietUntilMs:NOW+30000}),{clock,ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'quiet_proof_expired');assert.equal(version(late.file),67);
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let jumped2=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped2?61000:0),ctx:{track(){},readBookmark:async()=>{jumped2=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),67);
 // an intervening Predictions write between the first read and the final reread stops before the batch
 const racing=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let reads=0;
 const binding={prepare:text=>{const st=racing.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)sqliteRun(racing.file,"UPDATE prediction_domain_cas SET ok=1");if(reads===2)sqliteRun(racing.file,"UPDATE prediction_recovery_revision SET revision=revision+1");}return bound.all();},first:()=>bound.first()};}};},batch:s=>racing.db.batch(s)};
 await stop(run(binding),'intervening_write');assert.equal(version(racing.file),67);
}
// AIR-863 review P1: an unrelated authority marker or control row changing between the observations, or after the batch, never stops the window and never makes a committed 0068 uncertain
{
 const unrelated=file=>sqliteRun(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1; UPDATE catalog_enrichment_scope SET revision=revision+1;");
 const mk=()=>{const file=populated();return {file,db:d1Standin(file)};};
 // 1. between the first read and the final reread
 const a=mk();let reads=0;
 const bindA={prepare:text=>{const st=a.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)unrelated(a.file);}return bound.all();},first:()=>bound.first()};}};},batch:s=>a.db.batch(s)};
 const outA=await run(bindA);assert.equal(outA.writeState,'committed');assert.equal(version(a.file),68);
 // 2. between the batch and the readback
 const b=mk();
 const outB=await run({prepare:text=>b.db.prepare(text),async batch(statements){await b.db.batch(statements);unrelated(b.file);}});
 assert.equal(outB.writeState,'committed');assert.equal(version(b.file),68);assert.equal(outB.after.inert.ok,true);
 // 3. the window never reads the unrelated markers: no query names them
 const c=mk();const seen=[];
 await run({prepare:text=>{seen.push(String(text));return c.db.prepare(text);},batch:s=>c.db.batch(s)});
 const reads3=seen.filter(text=>/^\s*SELECT/i.test(text));
 for(const text of reads3){assert.ok(!/FROM\s+(?!prediction_|schema_contract|sqlite_master|pragma_)\w*_authority\b/i.test(text),'unrelated marker read: '+text.slice(0,80));assert.ok(!/FROM\s+(film|film_metadata|catalog_enrichment_scope|canonical_producer_chain)\b/i.test(text),'unrelated table read: '+text.slice(0,80));}
 // the Predictions mutation negative is retained: a marker change between the observations still stops
 const d=mk();let r4=0;
 const bindD={prepare:text=>{const st=d.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){r4++;if(r4===2)sqliteRun(d.file,"UPDATE prediction_aux_authority SET generation=generation+1 WHERE id=1");}return bound.all();},first:()=>bound.first()};}};},batch:s=>d.db.batch(s)};
 await stop(run(bindD),'intervening_write');assert.equal(version(d.file),67);
}
// the historical GO digests are printed verbatim in the runbook and equal the immutable apply evidence; the operator's current digest is deliberately not
// asserted against the runbook, because the shared operator file legitimately grows with later windows (v68), while the 0068 runbook records the
// operator digest as it was at that apply. The window's own manifest, reference and file pins are immutable and stay asserted.
{
 const runbook=fs.readFileSync('docs/runbooks/prediction-migration-control-0068-apply.md','utf8');
 const evidence=fs.readFileSync('docs/evidence/prediction/air-863-p18-s1-apply-2026-12-07.md','utf8');
 const historicalOperator=/\|\s*Operator\s*\|\s*`([0-9a-f]{64})`/.exec(evidence)?.[1];
 assert.ok(historicalOperator,'the apply evidence names the historical operator pin');
 for(const value of [Op.v67ManifestSha256(),historicalOperator,Op.v67ReferenceSha256(),Op.V67_MANIFEST[0].sha256,Op.V67_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
 assert.ok(runbook.includes('https://trello.com/c/bSQOfx7l'));assert.ok(!runbook.includes('xGwo1ZKa'),'AIR-863 links to its own card');
}
console.log('d1-migration-window-v67 ok');
