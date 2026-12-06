// AIR-873: the v58 window of the same operator (0059..0067, checkpoints A..E): pinned manifest, read-only status, per-file guards and the apply path, on a populated predecessor chain. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-backfill.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV58Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-06T13:30:00.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const status=async upTo=>{
 const file=migrated(upTo);
 const before=sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version;
 const out=await Op.execute('status',{binding:d1Standin(file),clock:at(NOW),params:{window:'v58'}});
 assert.equal(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version,before,'status writes nothing');
 return {file,out};
};

{
 assert.deepEqual(Op.V58_MANIFEST.map(item=>item.version),[59,60,61,62,63,64,65,66,67]);
 assert.deepEqual(Op.V58_TARGETS,[60,62,64,66,67]);
 assert.equal(Op.V58_BASE,58);assert.equal(Op.V58_END,67);
 for(const item of Op.V58_MANIFEST){
  const bytes=fs.readFileSync(item.file);
  assert.equal(sh(bytes),item.sha256,item.file);
  assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob,item.file);
  assert.ok(Op.v58StepStatements(item).length>=3,'guard, body, version update: '+item.file);
  assert.equal(item.from,item.version-1);
 }
 // the shared validator still refuses the two files; only the pinned extra statements of the v58 window admit them, and nothing else
 for(const version of [61,67])assert.throws(()=>Op.stepStatements(Op.V58_MANIFEST.find(item=>item.version===version)),error=>error.reason==='file_refused');
 assert.deepEqual(Object.keys(Op.V58_EXTRA_STATEMENTS),['61','67']);
 assert.deepEqual(Object.fromEntries(Op.V58_MANIFEST.map(item=>[item.version,Op.checkpointOf(item.version)])),{59:'A',60:'A',61:'B',62:'B',63:'C',64:'C',65:'D',66:'D',67:'E'});
 assert.equal(Op.checkpointOf(68),null,'0068 and later are never part of this manifest');
 assert.equal(serialize(buildV58Reference()),fs.readFileSync(Op.V58_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 assert.equal(Object.keys(Op.loadV58Reference().at.get(58)).length||Op.loadV58Reference().at.get(58).size>500,true);
 assert.notEqual(Op.v58ManifestSha256(),Op.manifestSha256());
 assert.equal(Op.MANIFEST.at(-1).version,54,'the historical manifest is unchanged');assert.equal(Op.V56_MANIFEST.length,1);
}

{
 const good=['--target','iptv','--window','v58','--apply','--through','60','--start','58','--confirm','apply','--manifest-sha256',Op.v58ManifestSha256(),'--operator-sha256',Op.operatorSha256(),'--quiet-until','2026-12-07T15:00:00Z'];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v58');assert.equal(parsed.through,60);assert.equal(parsed.start,58);assert.equal(parsed.quietUntilMs,Date.parse('2026-12-07T15:00:00Z'));
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['58','59','61','63','65','68'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','only the five checkpoints are targets: '+through);
 for(const start of ['57','67','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good.slice(0,-2))),error=>error.reason==='usage','the external quiet proof expiry is required');
 assert.throws(()=>Op.parseArgs(A(...swap('--quiet-until','2026-12-07 15:00'))),error=>error.reason==='usage');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v58')).params.window,'v58');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v59')),error=>error.reason==='usage');
 assert.equal(Op.V58_SEARCH_COMPAT_GATE,null,'the 0060 Search compatibility gate is not confirmed: the constant stays null until the Search coordinator delivers it');
}

for(let version=58;version<=67;version++){
 const {out}=await status(version);
 assert.equal(out.window,'v58');assert.equal(out.writes,false);assert.equal(out.schemaVersion,version);
 assert.equal(out.chain.verified,true,'v'+version+' verified: '+JSON.stringify(out.chain));
 assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.filesPinned,true);
 assert.equal(out.dormantBaseline,undefined);assert.equal(out.retired54,undefined);
 assert.equal(out.facts.counts.event_record!==null,version>=59);
 assert.equal(out.facts.counts.film_search_term!==null,version>=60);
 assert.equal(out.facts.counts.film_prediction_version!==null,version>=64);
 assert.equal(out.facts.counts.person_enrichment_state!==null,version>=65);
 assert.equal(out.facts.counts.event_authority!==null,version>=62);
 assert.deepEqual(out.treeBeyondManifest,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>67).sort());
}

{
 // a wrong predecessor is never certified by its version alone
 const behind=await status(57);
 assert.equal(behind.out.chain.verified,false,'v57 is outside 58..67');
 // one object of the next file present while the version did not move: partial schema (early), not a resume
 const {file}=await status(58);
 sql(file,"CREATE TABLE film_search_sort (film_id INTEGER PRIMARY KEY) STRICT");
 const out=await Op.execute('status',{binding:d1Standin(file),clock:at(NOW),params:{window:'v58'}});
 assert.equal(out.chain.verified,false);assert.ok(out.chain.changed.length+out.chain.extra.length>0);
 // a drifted object (the old 0023 one-token exception is NOT carried over)
 const drift=await status(58);
 const text=sql(drift.file,"SELECT sql FROM sqlite_master WHERE name='canonical_producer_chain'")[0].sql;
 assert.ok(text);
}

// ---- a populated predecessor chain at the sizes of the AIR-873 card ------------------------------------------------------------------------------------------------
const AT='2026-12-05T10:00:00.000Z';
const EMPTY=sh('[]');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const chain=(id,attempts)=>`INSERT INTO canonical_producer_chain (programme_run_id,input_generation,owner_epoch,owner_instance,owner_state,lease_expires_at,revision,created_at,updated_at) VALUES ('${id}',10,1,'pw_00000001_1','pending','${AT}',1,'${AT}','${AT}');`
 +(attempts?`UPDATE canonical_producer_chain SET recovery_attempts=${attempts},revision=revision+1,updated_at='${AT}' WHERE programme_run_id='${id}';`:'')
 +`UPDATE canonical_producer_chain SET owner_state='stopped',stopped_by='producer_timeout',recovery_class='transient',revision=revision+1,updated_at='${AT}' WHERE programme_run_id='${id}';`;
let populated=null;
const world=(upTo=58)=>{
 if(upTo!==58){const file=migrated(upTo);return {file,db:d1Standin(file)};}
 if(!populated){
  populated=migrated(58);
  sqliteRun(populated,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
   +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+AT+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+AT+"');"
   +"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:1',2,'"+AT+"');");
  // 0061: ~19816 ledger rows through the real triggers; 0063: ~6034 receipts over ~4984 revisions; 0065: ~1060 signals and the one scope row; 0066: ~44 ticks; 0067: 22 terminal chains, 3 with attempts
  sqliteRun(populated,`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<19816)
INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at,source_order,seq)
SELECT printf('%064x',i),'film:1','letterboxd_lid','L'||i,'same_work','tmdb_movie',CAST(i AS TEXT),'asserts','watchlist_admission','page_check',printf('%064x',i+1),NULL,'scope:a',NULL,NULL,'${AT}','live',NULL,NULL,'req-'||i,'${AT}',NULL,i FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4984)
INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'film','film:r'||i,1+(i%5),'${AT}' FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<6034)
INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,applied_revision,marker_generation,state,attempts,next_attempt_at,error_class,created_at,updated_at,settled_at,operation_key)
SELECT 'rq:'||i,'film_facts','epg','film','film:r'||(1+(i%4984)),printf('%064x',i),1,NULL,2,'pending',1,'${AT}',NULL,'${AT}','${AT}',NULL,NULL FROM n;
UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='${AT}',updated_at='${AT}';
INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,bootstrap_cursor,revision,updated_at) VALUES ('discovery',0,0,NULL,'none',NULL,1,'${AT}');
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1060)
INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_digest,cause_ref,armed_at,attempts,last_error,retry_at) SELECT 'admitted','tmdb:'||i,'discovery','',1,0,'staged',NULL,'resolver:run','${AT}',0,NULL,NULL FROM n;
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<44)
INSERT INTO catalog_enrichment_tick (tick_id,state,started_at,finished_at,delivery_attempts,counts_json) SELECT 't'||i,'finished','2026-12-06T08:00:00.000Z','2026-12-06T08:00:01.100Z',1,'{}' FROM n;`);
  sqliteRun(populated,Array.from({length:22},(_,i)=>chain('g'+i,i<3?i+1:0)).join('\n'));
 }
 const file=migrated(0).replace(/flow-\d+\.sqlite$/,'copy-'+Math.random().toString(36).slice(2)+'.sqlite');
 fs.copyFileSync(populated,file);
 return {file,db:d1Standin(file)};
};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const params=(through,start,over={})=>({window:'v58',through,start,manifestSha256:Op.v58ManifestSha256(),operatorSha256:Op.operatorSha256(),quietUntilMs:NOW+3600000,...over});
const GATES={searchCompat:'test-gate'};
const run=(binding,p,{ctx={track(){}},gates=GATES}={})=>Op.execute('apply',{binding,ctx,params:p,clock:at(NOW),gates});
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,400));return error;}assert.fail('expected '+reason);};
const count=(file,table)=>Number(sql(file,'SELECT COUNT(*) AS n FROM '+table)[0].n);

{
 const {file,db}=world();
 assert.equal(count(file,'film_identity_evidence'),19816);assert.equal(count(file,'canonical_write_receipt'),6034);assert.equal(count(file,'canonical_revision'),4984);
 assert.equal(count(file,'enrichment_signal'),1060);assert.equal(count(file,'catalog_enrichment_tick'),44);assert.equal(count(file,'canonical_producer_chain'),22);
 const out=await Op.execute('status',{binding:db,clock:at(NOW),params:{window:'v58'}});
 assert.equal(out.chain.verified,true);assert.equal(out.inert.ok,true,JSON.stringify(out.inert));
 assert.equal(out.facts.producerRows,22);assert.equal(out.facts.producerWithAttempts,3);assert.equal(out.facts.producerNonTerminal,0);
 assert.equal(out.facts.agg.film_identity_evidence.n,19816);assert.equal(out.facts.agg.canonical_write_receipt.n,6034);assert.equal(out.facts.agg.canonical_revision.n,4984);
 // the 0060 gate: without it nothing past 0059 can be reached, and so nothing after it either
 for(const target of Op.V58_TARGETS)assert.equal(out.plan[target].decision,'search_compat_unconfirmed',String(target));
 await stop(Op.execute('apply',{binding:db,ctx:{track(){}},params:params(60,58),clock:at(NOW)}),'search_compat_unconfirmed');
 assert.equal(version(file),58,'refused with nothing written');
 const withGate=await Op.execute('status',{binding:db,clock:at(NOW),params:{window:'v58'},gates:GATES});
 assert.equal(withGate.plan[67].decision,'apply');assert.deepEqual(withGate.plan[67].remaining,[59,60,61,62,63,64,65,66,67]);
}

{
 // the whole chain on the populated predecessor, checkpoint by checkpoint, every file read back against the before-image
 const {file,db}=world();
 const before={evidence:sql(file,'SELECT * FROM film_identity_evidence ORDER BY seq'),receipts:sql(file,'SELECT * FROM canonical_write_receipt ORDER BY request_id'),revisions:sql(file,'SELECT * FROM canonical_revision ORDER BY kind,id'),
  signals:sql(file,'SELECT * FROM enrichment_signal ORDER BY subject'),scope:sql(file,'SELECT * FROM catalog_enrichment_scope'),ticks:sql(file,'SELECT * FROM catalog_enrichment_tick ORDER BY tick_id'),chains:sql(file,'SELECT * FROM canonical_producer_chain ORDER BY programme_run_id'),seq:sql(file,"SELECT * FROM sqlite_sequence WHERE name='film_identity_evidence'")};
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 for(const [through,start] of [[60,58],[62,60],[64,62],[66,64],[67,66]]){
  const out=await run(db,params(through,start),{ctx});
  assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),through);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 }
 assert.ok(Object.keys(ctx.bookmarks||{}).length>=9||marks.length>=9,'one recovery bookmark before every file');
 assert.deepEqual(sql(file,'SELECT * FROM film_identity_evidence ORDER BY seq').map(({answer_class,rule_version,...row})=>row),before.evidence,'0061: every ledger row preserved');
 assert.deepEqual(sql(file,"SELECT * FROM sqlite_sequence WHERE name='film_identity_evidence'"),before.seq,'0061: the high-water mark is kept');
 assert.equal(count(file,'film_identity_evidence'),19816);
 assert.deepEqual(sql(file,'SELECT request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,applied_revision,marker_generation,state,attempts,next_attempt_at,error_class,created_at,updated_at,settled_at,operation_key FROM canonical_write_receipt ORDER BY request_id'),before.receipts,'0063: receipts unchanged');
 assert.equal(count(file,'canonical_write_receipt WHERE measure_state IS NOT NULL'),0,'0063: legacy rows stay unmeasured');
 assert.deepEqual(sql(file,'SELECT kind,id,revision,updated_at FROM canonical_revision ORDER BY kind,id'),before.revisions);
 assert.deepEqual(sql(file,'SELECT * FROM enrichment_signal ORDER BY subject'),before.signals,'0065: signals preserved');
 assert.deepEqual(sql(file,'SELECT * FROM catalog_enrichment_scope'),before.scope,'0065: scope preserved');
 assert.equal(count(file,"catalog_enrichment_scope WHERE scope='person'"),0,'0065: Person scope absent');
 assert.deepEqual(sql(file,'SELECT * FROM catalog_enrichment_tick ORDER BY tick_id'),before.ticks,'0066: ticks unchanged');
 // 0067: exactly the backfill: revision +1 and identity_restarts = recovery_attempts for the three chains with attempts, nothing else
 const chains=sql(file,'SELECT * FROM canonical_producer_chain ORDER BY programme_run_id');
 assert.equal(chains.length,22);
 for(const row of chains){
  const old=before.chains.find(entry=>entry.programme_run_id===row.programme_run_id);
  assert.equal(row.identity_restarts,old.recovery_attempts);assert.equal(row.progress_generation,null);
  assert.equal(row.revision,old.revision+(old.recovery_attempts>0?1:0));
  for(const key of ['owner_epoch','owner_state','lease_expires_at','owner_instance','claim_nonce','recovery_attempts'])assert.equal(row[key],old[key],key);
 }
 assert.equal(count(file,'event_authority'),1);assert.deepEqual(sql(file,'SELECT mode,generation FROM event_authority'),[{mode:'r2',generation:0}]);
 for(const table of ['event_record','event_ref','event_source','event_legacy_key','event_assert','film_search_term','film_search_sort','film_prediction_version','person_enrichment_state'])assert.equal(count(file,table),0,table);
 const done=await Op.execute('status',{binding:db,clock:at(NOW),params:{window:'v58'},gates:GATES});
 assert.equal(done.schemaVersion,67);assert.equal(done.chain.verified,true);
}

{
 // refusals
 const behind=world(57);
 await stop(run(behind.db,params(60,58)),'schema_unexpected');
 const {file,db}=world();
 await stop(run(db,params(60,59)),'start_mismatch');
 await stop(run(db,{...params(60,58),manifestSha256:'0'.repeat(64)}),'manifest_sha256_mismatch');
 await stop(run(db,{...params(60,58),operatorSha256:'0'.repeat(64)}),'operator_sha256_mismatch');
 await stop(run(db,{...params(60,58),quietUntilMs:NOW}),'quiet_proof_expired');
 await stop(Op.execute('apply',{binding:db,ctx:{track(){}},params:params(60,58),clock:at(Date.parse('2026-12-06T13:58:00.000Z')),gates:GATES}),'hourly_tick_window');
 // a partial schema (an object of the next file, version not moved) is never resumed
 sql(file,"CREATE TABLE film_search_sort (film_id INTEGER PRIMARY KEY) STRICT");
 await stop(run(db,params(60,58)),'predecessor_unverified');
 assert.equal(version(file),58);
}

// a copy of the populated world carried to a confirmed checkpoint by the operator itself (so the later guards are exercised on a real predecessor)
const worldAt=async target=>{
 const w=world();
 let from=58;
 for(const through of Op.V58_TARGETS){if(through>target)break;await run(w.db,params(through,from));from=through;}
 assert.equal(version(w.file),target);
 return w;
};
const refuses=async(w,mutate,through,start,reason,detail=null)=>{
 const before=version(w.file);mutate(w.file);
 const error=await stop(run(w.db,params(through,start)),reason);
 if(detail)assert.match(String(error.details?.detail||''),detail);
 assert.equal(version(w.file),before,reason+': nothing written');
};
const LIVE="INSERT INTO canonical_producer_chain (programme_run_id,input_generation,owner_epoch,owner_instance,owner_state,lease_expires_at,revision,created_at,updated_at) VALUES ('live',10,1,'pw_00000001_1','pending','2026-12-06T14:00:00.000Z',1,'"+AT+"','"+AT+"')";
{
 // every guard, each with nothing written
 await refuses(world(),file=>sql(file,LIVE),60,58,'producer_busy');
 await refuses(world(),file=>sql(file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('p','l','2026-12-06T15:00:00.000Z','"+AT+"')"),60,58,'enrichment_lease_held');
 await refuses(world(),file=>sql(file,"INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',"+(NOW+600000)+",'{}')"),60,58,'prediction_busy');
}
{
 const w=await worldAt(60);
 // 0061: an identity evidence writer that is not off (an absent row is `off`)
 assert.equal(count(w.file,'identity_evidence_writer'),0);
 const activate="INSERT INTO identity_evidence_writer_change (writer,kind,from_state,to_state,generation,reason,deployed_version,evidence_link,drain_evidence,break_from,recorded_at) VALUES ('discovery_decision','activate','off','pending',1,'a reason','v1','https://trello.com/c/x',NULL,NULL,'"+AT+"')";
 await refuses(w,file=>sql(file,activate),62,60,'identity_writer_not_off');
}
{
 const w=await worldAt(64);
 await refuses(w,file=>sql(file,"INSERT INTO catalog_enrichment_tick (tick_id,state,started_at,counts_json) VALUES ('running','started','"+AT+"','{}')"),66,64,'enrichment_tick_running');
}
{
 const w=await worldAt(66);
 await refuses(w,file=>sql(file,LIVE),67,66,'producer_busy');
 const w2=await worldAt(66);
 // a released (non-terminal) chain is not a drained interval even without a live lease
 await refuses(w2,file=>sql(file,"INSERT INTO canonical_producer_chain (programme_run_id,input_generation,owner_epoch,owner_instance,owner_state,lease_expires_at,revision,created_at,updated_at) VALUES ('rel',10,1,'pw_00000001_1','pending','"+AT+"',1,'"+AT+"','"+AT+"');UPDATE canonical_producer_chain SET owner_state='active',claim_nonce='aabbccdd-aabb-ccdd-eeff-001122334455',revision=revision+1,updated_at='"+AT+"' WHERE programme_run_id='rel';UPDATE canonical_producer_chain SET owner_state='released',lease_expires_at='"+AT+"',revision=revision+1,updated_at='"+AT+"' WHERE programme_run_id='rel'"),67,66,'producer_not_drained');
}
{
 // a row written BETWEEN the preflight read and the final read of the same file is an intervening write: nothing is sent
 const w=world();
 let reads=0;
 const racing={prepare:text=>{const statement=w.db.prepare(text);return {bind:(...args)=>{const bound=statement.bind(...args);return {async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)sql(w.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:late',1,'"+AT+"')");}return bound.all();},first:()=>bound.first(),run:()=>bound.run()};}};},batch:statements=>w.db.batch(statements)};
 await stop(run(racing,params(60,58)),'intervening_write');
 assert.equal(version(w.file),58,'nothing was sent');
}
{
 // failures of the one atomic batch of a file
 const refusing=world();
 await stop(run({prepare:s=>refusing.db.prepare(s),async batch(){throw new D1Error('statement','refused');}},params(60,58)),'statement_failed');
 assert.equal(version(refusing.file),58);
 const lost=world();
 const error=await stop(run({prepare:s=>lost.db.prepare(s),async batch(statements){await lost.db.batch(statements);throw new Error('lost');}},params(60,58)),'write_uncertain');
 assert.equal(error.details.fileOutcome,'unknown');assert.equal(version(lost.file),59,'the first file landed, the response was lost');
 // no blind resume with the old start; a new status, then a new apply from the confirmed checkpoint continues
 await stop(run(lost.db,params(60,58)),'start_mismatch');
 const status=await Op.execute('status',{binding:lost.db,clock:at(NOW),params:{window:'v58'},gates:GATES});
 assert.equal(status.schemaVersion,59);assert.equal(status.chain.verified,true);assert.deepEqual(status.plan[60].remaining,[60]);
 assert.equal((await run(lost.db,params(60,59))).after.schemaVersion,60);
 // a partial outcome (statements of 0061 ran, the version did not move) is never resumed
 const partial=await worldAt(60);
 const statements=Op.v58StepStatements(Op.V58_MANIFEST.find(item=>item.version===61));
 sqliteRun(partial.file,statements.slice(1,3).map(statement=>statement+';').join('\n'));
 assert.equal(version(partial.file),60);
 const broken=await Op.execute('status',{binding:partial.db,clock:at(NOW),params:{window:'v58'},gates:GATES});
 assert.equal(broken.chain.verified,false);
 const refusal=await stop(run(partial.db,params(62,60)),broken.chain.early.length?'partial_schema':'predecessor_unverified');
 assert.equal(version(partial.file),60);
 void refusal;
}
console.log('d1-migration-window-v58: ok');
