import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-742 / AIR-770: the v56 window of the same operator (56 -> 57 only; the Watchlist handoff/ack, repair and episode files are on hold). Offline sqlite only. The historical 38-54 manifest is not the subject of these checks.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as ProducerEvents from '../src/canonical-producer-events.js';
import * as CatalogStore from '../src/catalog-enrichment-store.js';
import {buildV56Reference,serialize} from '../scripts/d1-migration-window-reference.mjs';

const MID=Date.parse('2026-11-30T13:30:00.000Z');
const at=ms=>()=>ms;
const tracker=()=>{const states=[];return {states,track:state=>states.push(state)};};
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason);return error;}assert.fail('expected '+reason);};
const A=(...args)=>['node','op',...args];
const sh=text=>createHash('sha256').update(text).digest('hex');
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const params=(through,start,over={})=>({window:'v56',through,start,manifestSha256:Op.v56ManifestSha256(),operatorSha256:Op.operatorSha256(),quietUntilMs:MID+24*3600000,...over});
const run=(binding,p,{ctx=tracker(),clock=at(MID)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const world=upTo=>{
 const file=migrated(upTo);
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 return {file,db:d1Standin(file)};
};

{
 assert.equal(Op.V56_MANIFEST.length,1);
 assert.deepEqual(Op.V56_MANIFEST.map(item=>item.version),[57]);
 assert.deepEqual(Op.V56_MANIFEST.map(item=>path.basename(item.file)),['0057_event_publication.sql']);
 assert.deepEqual(Op.V56_TARGETS,[57],'the window ends at 0057');
 assert.equal(Op.V56_END,57);
 for(const item of Op.V56_MANIFEST){
  const bytes=fs.readFileSync(item.file);
  assert.equal(sh(bytes),item.sha256);
  assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
  assert.ok(Op.stepStatements(item).length>=3);
 }
 assert.equal(serialize(buildV56Reference()),fs.readFileSync(Op.V56_REFERENCE_FILE,'utf8'));
 assert.ok(Op.loadV56Reference().at.get(56).size>100);
 assert.deepEqual(Op.MANIFEST.map(item=>item.version).at(-1),54,'the historical manifest still ends at 54');
}

{
 const good=['--target','iptv','--window','v56','--apply','--through','57','--start','56','--confirm','apply','--manifest-sha256',Op.v56ManifestSha256(),'--operator-sha256',Op.operatorSha256(),'--quiet-until','2026-12-02T15:00:00Z'];
 assert.equal(Op.parseArgs(A(...good)).params.window,'v56');
 assert.equal(Op.parseArgs(A(...good)).params.quietUntilMs,Date.parse('2026-12-02T15:00:00Z'));
 assert.equal(Op.parseArgs(A(...good)).params.through,57);
 for(const through of ['58','59','60','61'])assert.throws(()=>Op.parseArgs(A(...good.map(value=>value==='57'&&good[good.indexOf(value)-1]==='--through'?through:value))),error=>error.reason==='usage','the on-hold versions are not targets: '+through);
 assert.throws(()=>Op.parseArgs(A(...good.slice(0,-2))),error=>error.reason==='usage','the expiry of the external quiet proof is required');
 for(const bad of ['2026-12-02 15:00','2026-12-02T15:00:00+01:00','tomorrow'])assert.throws(()=>Op.parseArgs(A(...good.slice(0,-1),bad)),error=>error.reason==='usage');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v56')).params.window,'v56');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v38')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...good.map(value=>value==='57'&&good[good.indexOf(value)-1]==='--through'?'54':value))),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...good.map(value=>value==='56'?'38':value))),error=>error.reason==='usage');
}

{
 const {file,db}=world(56);
 const before=version(file);
 const out=await Op.execute('status',{binding:db,clock:at(MID),params:{window:'v56'}});
 assert.equal(out.writes,false);assert.equal(out.window,'v56');assert.equal(out.schemaVersion,56);assert.equal(out.chain.verified,true);
 assert.equal(out.filesPinned,true);assert.equal(out.historicalManifestSha256,Op.manifestSha256());
 assert.deepEqual(out.plan[57].remaining,[57]);assert.equal(out.plan[57].decision,'apply');
 assert.equal(out.plan[58],undefined);assert.equal(out.plan[59],undefined);assert.equal(out.plan[61],undefined);
 assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.inert.ok,true);
 // AIR-770: the earlier 56 -> 61 and provisional 56 -> 58 manifests are historical. Their digests and the operator digests they were pinned with fail before any write.
 for(const old of ['8913e11f8279d28001933f7ea773c1bbfda7695b1efb7e646ac489c29ae4c478','380b9a4e687586af4fd4a0affb5be03ca87a0c419c6192b7e9935accc9e8cac6'])await stop(run(db,params(57,56,{manifestSha256:old})),'manifest_sha256_mismatch');
 for(const old of ['10efe6e7aee6ff1efe8e2665e16f9fd68280e3095340e08639be2c51afeb6ee2','8e0fb8777a5653fc2ec50d6528f0e7ac5512817fb79e5e514a3cc6661613898f'])await stop(run(db,params(57,56,{operatorSha256:old})),'operator_sha256_mismatch');
 await assert.rejects(()=>run(db,params(58,56)),'through 58 is not a target of this window');
 assert.equal(version(file),56);
 assert.ok(out.unobservable.some(item=>item.startsWith('EVENTS_PUBLICATION')));
 assert.equal(version(file),before);
 const applied=await run(db,params(57,56));
 assert.equal(version(file),57);assert.deepEqual(applied.applied.map(item=>item.version),[57]);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM event_publication')[0].n,0);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM letterboxd_slot WHERE pub_mode IS NOT NULL')[0].n,0);
 assert.equal((await Op.execute('status',{binding:db,clock:at(MID),params:{window:'v56'}})).plan[57].decision,'already_at_target');
 await stop(run(db,params(57,56)),'start_mismatch');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM pragma_table_info('projection_run') WHERE name IN ('reporting_baseline_gen','last_closed_gen','attempt_gen')")[0].n,0,'the episode carriers are on hold');
 // AIR-770: nothing of the on-hold work exists after the window. A higher number does not prove it.
 const absent=sql(file,"SELECT name FROM sqlite_master WHERE name IN ('watchlist_discovery_wake','watchlist_discovery_ack','watchlist_discovery_watermark')");
 assert.deepEqual(absent,[],'the Watchlist handoff and ack objects are on hold');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM pragma_table_info('canonical_producer_outcome') WHERE name='n_recovered_sources'")[0].n,0);
 assert.equal(sql(file,"SELECT COUNT(*) n FROM pragma_table_info('canonical_producer_unit_result') WHERE name IN ('resolved_target','repair_outcome_id')")[0].n,0);
}

{
 const {file,db}=world(56);
 const T='2026-11-30T12:00:00.000Z';
 sql(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-kept-e1-stopped','run-kept',1,'stopped',1,'"+T+"',0,'pending',0,'"+T+"','"+T+"')");
 const before=sql(file,'SELECT id, outcome, state FROM canonical_producer_outcome');
 assert.equal(before.length,1);
 await run(db,params(57,56));
 const after=sql(file,'SELECT id, outcome, state, pub_mode FROM canonical_producer_outcome');
 assert.equal(after.length,1);assert.equal(after[0].id,before[0].id);assert.equal(after[0].outcome,'stopped');assert.equal(after[0].pub_mode,null);
 assert.equal(version(file),57);
}

{
 // AIR-770: an object of the on-hold work, at 56 or at 57, is an unexpected extra, not an accepted predecessor: the window stops before any write and reports it.
 for(const [start,ddl] of [[57,'CREATE TABLE watchlist_discovery_wake (id INTEGER PRIMARY KEY, mode TEXT);'],[57,'CREATE TABLE watchlist_discovery_ack (id INTEGER PRIMARY KEY);'],[57,'ALTER TABLE canonical_producer_unit_result ADD COLUMN resolved_target TEXT;'],[57,'CREATE TABLE catalog_enrichment_episode_note (x INTEGER);'],[56,'CREATE TABLE catalog_enrichment_episode_report (x INTEGER);']]){
  const early=world(start);sql(early.file,ddl);
  const status=await Op.execute('status',{binding:early.db,clock:at(MID),params:{window:'v56'}});
  assert.notEqual(status.plan[57].decision,'apply','an on-hold object blocks the window: '+ddl);
  assert.equal(version(early.file),start);
 }
 // The episode carriers must be absent anywhere in the window.
 for(const ddl of ['ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER;','ALTER TABLE projection_run ADD COLUMN reporting_baseline_gen INTEGER;','ALTER TABLE catalog_enrichment_tick ADD COLUMN emission TEXT;']){
  const early=world(56);sql(early.file,ddl);
  const status=await Op.execute('status',{binding:early.db,clock:at(MID),params:{window:'v56'}});
  assert.notEqual(status.plan[57].decision,'apply','an episode column blocks the window: '+ddl);
 }
}

{
 const {file,db}=world(56);
 sql(file,"INSERT INTO projection_run (projection, lease_id, lease_until) VALUES ('catalog_enrichment','held','2026-11-30T14:00:00.000Z') ON CONFLICT(projection) DO UPDATE SET lease_id='held', lease_until='2026-11-30T14:00:00.000Z'");
 await stop(run(db,params(57,56)),'enrichment_lease_held');
 const busy=world(56);
 await stop(run(busy.db,params(57,56),{clock:at(Date.parse('2026-11-30T13:58:00.000Z'))}),'hourly_tick_window');
}

{
 const {db}=world(56);
 await stop(run(db,params(57,56,{manifestSha256:'0'.repeat(64)})),'manifest_sha256_mismatch');
 await stop(run(db,params(57,57)),'start_mismatch');
 const early=world(56);sql(early.file,Op.stepStatements(Op.V56_MANIFEST[0]).slice(1,2).map(text=>text+';').join(''));
 assert.equal((await Op.execute('status',{binding:early.db,clock:at(MID),params:{window:'v56'}})).plan[57].decision,'partial_schema');
 await stop(run(early.db,params(57,56)),'partial_schema');
}

{
 const {file,db}=world(56);
 const refusing={prepare:s=>db.prepare(s),async batch(){throw new D1Error('statement','refused');}};
 await stop(run(refusing,params(57,56)),'statement_failed');
 assert.equal(version(file),56);
 const lostDb=world(56);
 const lost={prepare:s=>lostDb.db.prepare(s),async batch(statements){await lostDb.db.batch(statements);throw new Error('lost');}};
 await stop(run(lost,params(57,56)),'write_uncertain');
 assert.equal(version(lostDb.file),57);
 await stop(run(lostDb.db,params(57,56)),'start_mismatch');
}

{
 const {file,db}=world(56);
 const master=sql(file,"SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");
 const row=master.find(item=>item.name==='canonical_producer_chain');
 const swapped=row.sql.replace("substr(updated_at, 11, 1) = 'T'","substr(created_at, 11, 1) = 'T'");
 assert.notEqual(swapped,row.sql);
 const withChain=(version,sqlText,extra=[])=>({schemaVersion:version,master:[...master.map(item=>item.name==='canonical_producer_chain'?{...item,sql:sqlText}:item),...extra]});
 // positive: the exact alternate is accepted at every pin 56..57 (the reference of each pin carries the same table text)
 for(const version of [56,57]){
  const accepted=Op.chainReportV56(withChain(version,swapped));
  assert.ok(accepted.acceptedAlternates.includes('table:canonical_producer_chain'),'pin '+version);
  assert.ok(!accepted.changed.includes('table:canonical_producer_chain'));
 }
 const report=Op.chainReportV56(withChain(56,swapped));
 assert.deepEqual(report.acceptedAlternates,['table:canonical_producer_chain']);
 const verdict=Op.decideV56({schemaVersion:56,chain:report,windowFacts:{},quiet:{},markers:{},control:{}},{through:57,nowMs:MID});
 assert.notEqual(verdict.decision,'predecessor_unverified');
 assert.deepEqual(Op.chainReportV56(withChain(56,row.sql)).acceptedAlternates,[]);
 // negative: any other text of the table, a wrong hash, a different table, a version outside 56..57
 const other=row.sql.replace("substr(updated_at, 11, 1) = 'T'","substr(created_at, 12, 1) = 'T'");
 const wrongHash=Op.chainReportV56(withChain(56,other));
 assert.equal(wrongHash.verified,false);assert.deepEqual(wrongHash.acceptedAlternates,[]);assert.deepEqual(wrongHash.changed,['table:canonical_producer_chain']);
 const extra=master.find(item=>item.name==='canonical_producer_outcome');
 const secondTable=Op.chainReportV56({schemaVersion:56,master:master.map(item=>item.name==='canonical_producer_chain'?{...item,sql:swapped}:item.name==='canonical_producer_outcome'?{...item,sql:extra.sql.replace('NOT NULL','')}:item)});
 assert.equal(secondTable.verified,false);assert.deepEqual(secondTable.changed,['table:canonical_producer_outcome']);
 const wrongType=Op.chainReportV56({schemaVersion:56,master:master.map(item=>item.name==='canonical_producer_chain'?{...item,type:'view',sql:swapped.replace('CREATE TABLE','CREATE VIEW')}:item)});
 assert.equal(wrongType.verified,false);assert.deepEqual(wrongType.acceptedAlternates,[]);
 for(const outside of [58,59,60,61,62])assert.equal(Op.chainReportV56({schemaVersion:outside,master}).verified,false,'version '+outside+' is outside the window');
 assert.equal(Op.chainReportV56({schemaVersion:55,master}).verified,false);
 // the historical window keeps its own range (38-54) and does not take the v56 acceptance
 assert.equal(Op.V56_ALTERNATE.fromVersion,56);assert.equal(Op.V56_ALTERNATE.toVersion,57);
 const live=await Op.execute('status',{binding:db,clock:at(MID),params:{window:'v56'}});
 assert.equal(live.chain.verified,true);assert.deepEqual(live.chain.acceptedAlternates,[],'a scratch chain built from the files is the canonical text');
 // the alternate is applied for real: scratch D1 carrying the observed text moves 56 to 57 and the table stays untouched
 const alt=world(56);
 const drifted=row.sql.replace("substr(updated_at, 11, 1) = 'T'","substr(created_at, 11, 1) = 'T'").replace(/'/g,"''");
 const patched=spawnSync('sqlite3',['-bail',alt.file],{input:".dbconfig defensive off\nPRAGMA writable_schema=ON;\nUPDATE sqlite_master SET sql='"+drifted+"' WHERE name='canonical_producer_chain';\n",encoding:'utf8'});
 assert.equal(patched.status,0,patched.stderr);
 const status=await Op.execute('status',{binding:alt.db,clock:at(MID),params:{window:'v56'}});
 assert.equal(status.chain.verified,true);assert.deepEqual(status.chain.acceptedAlternates,['table:canonical_producer_chain']);
 assert.equal(status.plan[57].decision,'apply');
 const after=await run(alt.db,params(57,56));
 assert.deepEqual(after.applied.map(item=>item.version),[57]);
 assert.deepEqual(after.after.chain.acceptedAlternates,['table:canonical_producer_chain']);
 assert.equal(sql(alt.file,"SELECT sql FROM sqlite_master WHERE name='canonical_producer_chain'")[0].sql.includes("substr(created_at, 11, 1) = 'T' AND substr(updated_at, 12, 8)"),true);
}

{
 const H='a'.repeat(64),T='2026-11-30T12:00:00.000Z';
 const {file,db}=world(56);
 sql(file,"INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('snap-kept','attempt-1',1,'"+H+"','"+T+"')");
 sql(file,"INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('snap-kept',1,'scan-1','"+T+"','"+T+"',1,'"+H+"',0)");
 sql(file,"INSERT INTO watchlist_effect (snapshot_id,effect,status,receipt,attempts,done_at) VALUES ('snap-kept','retention','done','kept',2,'"+T+"')");
 sql(file,"INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,created_at,updated_at) VALUES ('epg','epg:kept:1','g1',1,1,'"+H+"',1,'passing',2,'"+T+"','"+T+"')");
 sql(file,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,created_at,updated_at) VALUES ('epg','epg:kept:1',1,'film_identity','unit-kept','"+H+"','"+H+"','refused_permanent','unit','film_person_bounded',1,'"+T+"','"+T+"')");
 sql(file,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivered_at,delivery_attempts) VALUES ('tick-kept','"+T+"','"+T+"','finished','{\"films\":1}','"+T+"',1)");
 sql(file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at,finished_at,outcome,summary_json) VALUES ('catalog_enrichment',NULL,NULL,'"+T+"','"+T+"','idle','{\"kept\":true}')");
 const before={effect:sql(file,'SELECT * FROM watchlist_effect'),outcome:sql(file,'SELECT * FROM canonical_producer_outcome'),unit:sql(file,'SELECT * FROM canonical_producer_unit_result'),tick:sql(file,'SELECT * FROM catalog_enrichment_tick'),projection:sql(file,"SELECT * FROM projection_run WHERE projection='catalog_enrichment'")};
 assert.equal(before.effect.length,1);assert.equal(before.unit.length,1);assert.equal(before.tick.length,1);
await run(db,params(57,56));
 const same=(table,order)=>sql(file,'SELECT * FROM '+table+' ORDER BY '+order);
 assert.equal(sql(file,"PRAGMA foreign_key_check(watchlist_effect)").length,0);
 assert.deepEqual(sql(file,'SELECT snapshot_id,effect,status,receipt,attempts,done_at FROM watchlist_effect'),before.effect.map(row=>({snapshot_id:row.snapshot_id,effect:row.effect,status:row.status,receipt:row.receipt,attempts:row.attempts,done_at:row.done_at})));
 assert.equal(same('canonical_producer_unit_result','origin, run_key, pass_no, kind, unit_id')[0].unit_id,'unit-kept');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM pragma_table_info('catalog_enrichment_tick') WHERE name='emission'")[0].n,0,'the episode carriers are on hold');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM pragma_table_info('projection_run') WHERE name IN ('attempt_gen','reporting_baseline_gen','last_closed_gen','boundary_through','boundary_revision')")[0].n,0);
}

{
 const {readPublicationSchema}=await import('../src/event-publication.js');
 const {readEpisodeSchema}=await import('../src/catalog-enrichment-episode.js');
 globalThis.readPublicationSchema=(await import('../src/event-publication.js')).readPublicationSchema;
 for(const version of [56,57]){
  const {file}=world(version);
  const publication=await readPublicationSchema({DB:d1Standin(file)});
  assert.equal(publication,version===56?'absent':'active','publication probe at '+version);
  const episode=await readEpisodeSchema({DB:d1Standin(file)});
  assert.equal(episode.verdict,'absent','the episode probe is a proven absence at '+version);
  assert.equal(episode.gateActive,false);
 }
}

{
 const released=world(56);
 sql(released.file,"INSERT INTO canonical_producer_chain (programme_run_id,input_generation,owner_epoch,owner_instance,owner_state,lease_expires_at,revision,created_at,updated_at) VALUES ('run-r',1,1,'pw_1_1','pending','2026-11-30T12:00:00.000Z',1,'2026-11-30T12:00:00.000Z','2026-11-30T12:00:00.000Z'); UPDATE canonical_producer_chain SET owner_state='released', revision=2, updated_at='2026-11-30T12:01:00.000Z' WHERE programme_run_id='run-r'");
 await stop(run(released.db,params(57,56)),'producer_released');
 assert.equal(version(released.file),56);
}

{
 const {file,db}=world(56);
 let seen=0;
 const late={prepare(text){const statement=db.prepare(text);return {bind(...args){const bound=statement.bind(...args);return {async all(){if(String(text).includes('owner_state')){seen++;if(seen===3)sql(file,"INSERT INTO canonical_producer_chain (programme_run_id,input_generation,owner_epoch,owner_instance,owner_state,lease_expires_at,revision,created_at,updated_at) VALUES ('run-late',1,1,'pw_1_1','pending','2026-11-30T12:00:00.000Z',1,'2026-11-30T12:00:00.000Z','2026-11-30T12:00:00.000Z'); UPDATE canonical_producer_chain SET owner_state='released', revision=2, updated_at='2026-11-30T12:01:00.000Z' WHERE programme_run_id='run-late'");}return bound.all();},async first(){return bound.first();}};}};},async batch(){assert.fail('the boundary re-read must refuse before the batch');}};
 await stop(run(late,params(57,56)),'producer_released');
 assert.equal(version(file),56);
}

{
 const {file,db}=world(56);
 const atomic={prepare:s=>db.prepare(s),async batch(statements){try{await db.batch([...statements,db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message||error));}}};
 await stop(run(atomic,params(57,56)),'statement_failed');
 assert.equal(version(file),56);
 assert.equal(sql(file,"SELECT COUNT(*) n FROM sqlite_master WHERE name='event_publication'")[0].n,0,'a statement error inside the scratch batch rolls the file back');
 const beforeSend=world(56);
 await stop(run({prepare:s=>beforeSend.db.prepare(s),async batch(){throw new D1Error('statement','not sent');}},params(57,56)),'statement_failed');
 assert.equal(version(beforeSend.file),56);
 const uncertain=world(56);
 await stop(run({prepare:s=>uncertain.db.prepare(s),async batch(){throw new Error('lost before commit');}},params(57,56)),'write_uncertain');
 assert.equal(version(uncertain.file),56);
}

{
 const T='2026-11-30T12:00:00.000Z';
 // a write that lands in the same batch window and leaves a published row behind is a readback mismatch, not a success
 const seededWorld=world(56);
 const dirty={prepare:s=>seededWorld.db.prepare(s),async batch(statements){await seededWorld.db.batch(statements);sql(seededWorld.file,"INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('head','epg','"+T+"','"+T+"','events/pub/head.json')");}};
 const error=await stop(run(dirty,params(57,56)),'write_uncertain');
 assert.equal(error.details.reason,'readback_mismatch');
 assert.ok(error.details.problems.some(item=>item.includes('event_publication')));
 assert.equal(version(seededWorld.file),57);
}

// AIR-742 P1-C: the real legacy/off writers and readers of the repository, run on the real migrated databases, with the full old rows compared.
{
 const T='2026-11-30T12:00:00.000Z',H='c'.repeat(64),NOW0=Date.parse(T);
 const bucket=()=>{const objects=new Map();return {objects,async put(key,body){objects.set(key,body);}};};
 const columns=(file,table)=>sql(file,'PRAGMA table_info('+table+')').map(column=>column.name);
 const TABLES={watchlist_effect:'snapshot_id, effect',watchlist_snapshot:'snapshot_id',watchlist_member:'snapshot_id, lid',watchlist_current:'id',canonical_producer_outcome:'id',canonical_producer_run:'origin, run_key, pass_no',canonical_producer_unit_result:'origin, run_key, pass_no, kind, unit_id',catalog_enrichment_tick:'tick_id',projection_run:'projection'};
 const image=(file,old)=>Object.fromEntries(Object.entries(TABLES).map(([table,order])=>[table,sql(file,'SELECT '+(old?old[table]:columns(file,table)).join(', ')+' FROM '+table+' ORDER BY '+order)]));
 const {file,db}=world(56);
 sql(file,"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1");
 const films=Array.from({length:3},(_,i)=>({id:'lb'+i,title:'Film '+i,year:2001+i,url:'https://letterboxd.com/film/film-'+i+'/'}));
 const pub=await Watchlist.publishSnapshot(db,films,{scanId:'scan-1',observedAt:T,runId:'run-1',slotKey:'20261130-1030'},{now:NOW0});
 assert.equal(pub.ok,true,JSON.stringify(pub));
 sql(file,"INSERT INTO canonical_producer_run (origin,run_key,source_generation,pass_no,plan_version,fingerprint,unit_count,pass_state,marker_generation,created_at,updated_at) VALUES ('epg','epg:kept:1','g1',1,1,'"+H+"',1,'passing',2,'"+T+"','"+T+"')");
 sql(file,"INSERT INTO canonical_producer_unit_result (origin,run_key,pass_no,kind,unit_id,fingerprint,unit_digest,state,retry_owner,code,attempts,created_at,updated_at) VALUES ('epg','epg:kept:1',1,'film_identity','unit-kept','"+H+"','"+H+"','refused_permanent','unit','film_person_bounded',2,'"+T+"','"+T+"')");
 sql(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,pass_no,unit_count,n_applied,n_noop,n_kept,n_failed,open_at_completion,run_created_at,stopped_by,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-kept-e1-passed','run-kept',1,'passed',1,'"+T+"',1,1,4,1,1,1,1,0,'"+T+"',NULL,'pending',0,'"+T+"','"+T+"')");
 sql(file,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,delivery_attempts) VALUES ('ce-tick-kept','"+T+"','"+T+"','finished','{\"films\":2,\"stop\":\"idle\"}',0)");
 sql(file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at,finished_at,outcome,summary_json) VALUES ('catalog_enrichment',NULL,NULL,'"+T+"','"+T+"','idle','{\"kept\":true}') ON CONFLICT(projection) DO UPDATE SET started_at='"+T+"', finished_at='"+T+"', outcome='idle', summary_json='{\"kept\":true}'");
 const old=Object.fromEntries(Object.keys(TABLES).map(table=>[table,columns(file,table)]));
 const before=image(file,old);
 assert.equal(before.watchlist_effect.length,2,'the real publish wrote its live effects (scan_facts retired)');
 assert.ok(before.watchlist_member.length===3&&before.canonical_producer_unit_result.length===1&&before.canonical_producer_outcome.length===1&&before.catalog_enrichment_tick.length===1);
 await run(db,params(57,56));
 assert.deepEqual(image(file,old),before,'every historical column of every seeded row is byte-equal after 0057');
 assert.equal(sql(file,'PRAGMA foreign_key_check(watchlist_effect)').length,0);
 // the legacy Watchlist writer at schema 57, with no handoff object (on hold): drains the pre-existing effects in order, then publishes a second snapshot
 for(;;){
  const todo=await Watchlist.pendingEffects(db);
  assert.equal(todo.ok,true,JSON.stringify(todo));
  if(!todo.effects.length)break;
  const e=todo.effects[0];
  const done=await Watchlist.completeEffect(db,{snapshotId:e.snapshotId,effect:e.effect,receipt:'r:'+e.version+':'+e.effect},{now:NOW0});
  assert.equal(done.ok,true,JSON.stringify(done));
 }
 assert.equal(sql(file,"SELECT COUNT(*) n FROM watchlist_effect WHERE status='pending'")[0].n,0);
 const second=await Watchlist.publishSnapshot(db,films.slice(0,2),{scanId:'scan-2',observedAt:T,runId:'run-2',slotKey:'20261130-1130'},{now:NOW0+3600000});
 assert.equal(second.ok,true,JSON.stringify(second));
 assert.equal(sql(file,"SELECT COUNT(*) n FROM watchlist_effect WHERE effect='discovery_handoff'")[0].n,0,'no handoff effect is written without the handoff object');
 assert.deepEqual(sql(file,"SELECT name FROM sqlite_master WHERE name LIKE 'watchlist_discovery_%'"),[],'no on-hold object appears');
 // the legacy Producer outcome drain and the legacy Catalog tick delivery on the migrated schema (publication gate off: no pub_mode is written or read as 2)
 const r2=bucket(),env={DB:db,BUCKET:r2};
 assert.deepEqual(await ProducerEvents.drainOutcomes(env,{nowMs:NOW0+3600000}),{taken:1,delivered:1,failed:0,conflicts:0});
 assert.equal(CatalogStore.deliverTicks,undefined,'AIR-927: no per-tick delivery exists any more');
 assert.equal(r2.objects.size,1,'only the Producer outcome reached R2; the tick published nothing');
 const outcome=sql(file,"SELECT * FROM canonical_producer_outcome WHERE id='canonical_producer-kept-e1-passed'")[0];
 assert.equal(outcome.state,'delivered');
 for(const key of Object.keys(before.canonical_producer_outcome[0]))if(!['state','attempts','delivered_at'].includes(key))assert.equal(outcome[key],before.canonical_producer_outcome[0][key],'outcome column '+key);
 assert.equal(outcome.pub_mode,null);
 const tick=sql(file,"SELECT * FROM catalog_enrichment_tick WHERE tick_id='ce-tick-kept'")[0];
 assert.equal(tick.delivered_at,null,'AIR-927: the tick is not marked delivered, it simply owes nothing');assert.equal(tick.emission,undefined,'no emission column on hold');assert.equal(tick.pub_mode,null);
 assert.equal(tick.counts_json,before.catalog_enrichment_tick[0].counts_json);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM event_publication')[0].n,0);
 assert.deepEqual(sql(file,'SELECT * FROM canonical_producer_unit_result')[0].attempts,2);
}

// AIR-742 review: the send boundary is judged after the last read.
{
 const seq=(...values)=>{let i=0;return ()=>values[Math.min(i++,values.length-1)];};
 // Every clock() call advances by `step` ms from `from`, so a slow read can carry the operator across :55.
 const ticking=(from,step)=>{let t=from;return ()=>{const v=t;t+=step;return v;};};
 const T54=Date.parse('2026-11-30T13:54:59.000Z');
 const {file,db}=world(56);
 await stop(run(db,params(57,56),{clock:ticking(T54,400)}),'hourly_tick_window');
 assert.equal(version(file),56,'a clock that crosses :55 during the final read sends nothing');
 const stale=world(56);
 await stop(run(stale.db,params(57,56),{clock:ticking(MID,25000)}),'preflight_stale');
 assert.equal(version(stale.file),56,'a final read older than 60 s at the send boundary sends nothing');
 // another operation advances the pin between the first decision and the fresh read: the old file is not sent
 const moved=world(56);
 let calls=0;
 const advancing={prepare:text=>{const statement=moved.db.prepare(text);return {bind:(...a)=>{const bound=statement.bind(...a);return {async all(){if(String(text).includes('FROM schema_contract ORDER BY')){calls++;if(calls===2)sql(moved.file,Op.stepStatements(Op.V56_MANIFEST[0]).map(item=>item+';').join(''));}return bound.all();},async first(){return bound.first();}};}};},async batch(){assert.fail('the changed predecessor must be refused before any batch');}};
 const error=await stop(run(advancing,params(57,56)),'start_mismatch');
 assert.equal(version(moved.file),57);
 assert.ok(error.details.beforeImage.markersDigest&&error.details.beforeImage.controlDigest,'the before-image keeps the authority/control digests');
 // a lease renewed by another writer between the first and the boundary read
 const leased=world(56);
 let seen=0;
 const renewing={prepare:text=>{const statement=leased.db.prepare(text);return {bind:(...a)=>{const bound=statement.bind(...a);return {async all(){if(String(text).includes('projection_run')&&String(text).includes('lease')){seen++;if(seen===2)sql(leased.file,"INSERT INTO projection_run (projection, lease_id, lease_until) VALUES ('catalog_enrichment','late','2026-11-30T14:30:00.000Z') ON CONFLICT(projection) DO UPDATE SET lease_id='late', lease_until='2026-11-30T14:30:00.000Z'");}return bound.all();},async first(){return bound.first();}};}};},async batch(){assert.fail('a lease taken after the first read must stop the file');}};
 await stop(run(renewing,params(57,56)),'enrichment_lease_held');
 assert.equal(version(leased.file),56);
}

// AIR-742 review: the CLI wrapper reports the per-file bookmark on success and on failure, and the v56 view carries no historical dormant verdict.
{
 const {file,db}=world(56);
 let n=0;
 const argv=A('--target','iptv','--window','v56','--apply','--through','57','--start','56','--confirm','apply','--manifest-sha256',Op.v56ManifestSha256(),'--operator-sha256',Op.operatorSha256(),'--quiet-until','2026-11-30T23:00:00Z');
 const deps={binding:db,bookmark:async()=>({bookmark:'bm-'+(++n)})};
 const {exit,result}=await Op.runD1MigrationWindowProduction({argv,deps,clock:at(MID)});
 assert.equal(exit,0);assert.equal(version(file),57,'the operator stops after 57');
 assert.ok(result.bookmarkBefore&&result.bookmarks?.before57&&result.bookmarkAfter,'success carries bookmarkBefore, the before57 bookmark and bookmarkAfter');
 assert.equal(result.after.dormantBaseline,undefined);assert.match(result.after.baselineNote,/does not apply/);
 assert.deepEqual(result.applied.map(item=>item.version),[57]);
 const failing=world(56);
 const lost={prepare:s=>failing.db.prepare(s),async batch(statements){await failing.db.batch(statements);throw new Error('lost');}};
 let m=0;
 const out=await Op.runD1MigrationWindowProduction({argv,deps:{binding:lost,bookmark:async()=>({bookmark:'f-'+(++m)})},clock:at(MID)});
 assert.equal(out.result.reason,'write_uncertain');
 assert.ok(out.result.bookmarks?.before57,'a failure that sent 0057 keeps its bookmark');
 assert.ok(out.result.beforeImage.markersDigest&&out.result.beforeImage.controlDigest&&out.result.beforeImage.effect);
 assert.equal(out.result.postState.dormantBaseline,undefined);
}

console.log('d1-migration-window-v56: ok');

{
 const {file,db}=world(56);
 await stop(run(db,params(57,56,{quietUntilMs:MID})),'quiet_proof_expired');
 await stop(run(db,params(57,56,{quietUntilMs:undefined})),'quiet_proof_expired');
 assert.equal(version(file),56);
 // the one file of the window is sent inside the proof with its own bookmark
 let calls=0;
 const ctx=tracker();ctx.bookmarks={};
 ctx.readBookmark=async()=>'bm'+(++calls);
 const sent=await run(db,params(57,56,{quietUntilMs:MID+300000}),{ctx,clock:()=>MID});
 assert.equal(version(file),57);
 assert.deepEqual(sent.applied.map(item=>item.version),[57]);
 assert.deepEqual(Object.keys(ctx.bookmarks),['before57'],'the file has its own bookmark before the final reread');
}
