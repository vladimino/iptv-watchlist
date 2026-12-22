import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-850: the v68 window of the same operator (0069 only, the availability typed source references E2 of ADR 0248; provisional package, admission pending Controller coordination and exact owner L3 GO): pinned manifest and reference, read-only status, the exact single-file apply with its Availability-only preflight (authority pointer/generation, stage presence, show/stage counts, reference counts, Discovery lease by real expiry, the flag-off attestation expiry), the accepted AIR-873 alternate and nothing broader, and every failure classification. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV68Reference,driftedMigrationTexts,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-07T14:23:25.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const params=(over={})=>({window:'v68',through:69,start:68,manifestSha256:Op.v68ManifestSha256(),operatorSha256:Op.operatorSha256(),quietUntilMs:NOW+3600000,flagOffUntilMs:NOW+3600000,...over});
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:d1Standin(file),clock,params:{window:'v68'}});

// A v68 database shaped like the populated predecessor: published authority d1/open at run-seed generation 7, two show rows of two generations, one stage row, a Discovery lease row.
const populated=({drift=false,lease='expired',stage=false,retained=false}={})=>{
 let file;
 if(drift){file=migrated(0);sqliteRun(file,driftedMigrationTexts(undefined,68).map(entry=>entry.text).join('\n'));}
 else file=migrated(68);
 sqliteRun(file,`
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-seed',generation=7 WHERE id=1;
INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason) VALUES
 ('run-old','abc1','c1',1000,2000,'One','Old','title_year',NULL),
 ('run-seed','tmdb_101','c2',3000,4000,'Two',NULL,'discovery','obs-1');
INSERT INTO published_epg_stage_row (programme_run_id, chunk_index, ordinal, kind, item_ordinal, film_id, channel_id, start_ms) VALUES ('stage-1',0,0,'show',0,'abc1','c1',3000);
${lease==='expired'?`UPDATE discovery_lease SET lease_id='tok-secret',expires_at=${NOW-1000},programme_run_id='run-seed' WHERE id=1;`:''}
${lease==='live'?`UPDATE discovery_lease SET lease_id='tok-secret',expires_at=${NOW+60000},programme_run_id='run-seed' WHERE id=1;`:''}
${stage?`INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_expires_at,claim_generation,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ('stage-run','stage-run','published','x','loading','owner',${stage==='future'?NOW+60000:stage==='expired'?NOW-1000:'NULL'},0,0,0,0,0,'2026-12-07T00:00:00Z','2026-12-07T00:00:00Z');`:''}
${retained?`INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_generation,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ('ret-1','ret-1','published','x','published','owner',0,0,0,0,0,'2026-12-07T00:00:00Z','2026-12-07T00:00:00Z'),('ret-2','ret-2','published','y','published','owner',0,0,0,0,0,'2026-12-07T00:00:00Z','2026-12-07T00:00:00Z'),('ret-3','ret-3','published','z','published','owner',0,0,0,0,0,'2026-12-07T00:00:00Z','2026-12-07T00:00:00Z');`:''}`);
 return file;
};
const OLD_SHOW='programme_run_id, film_id, channel_id, start_ms, end_ms, channel, epg_title, basis, match_reason';

{
 assert.deepEqual(Op.V68_MANIFEST.map(item=>item.version),[69]);assert.deepEqual(Op.V68_TARGETS,[69]);
 assert.equal(Op.V68_BASE,68);assert.equal(Op.V68_END,69);
 const item=Op.V68_MANIFEST[0],bytes=fs.readFileSync(item.file);
 assert.equal(item.file,'migrations/0069_availability_source_refs.sql');
 assert.equal(sh(bytes),item.sha256);assert.equal(bytes.length,5157);
 assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
 // the unchanged shared validator admits the file as it is (no pinned extra statement): predecessor guard first, version update last, 13 statements
 assert.equal(Op.stepStatements(item).length,13);
 assert.equal(serialize(buildV68Reference()),fs.readFileSync(Op.V68_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 assert.notEqual(Op.v68ManifestSha256(),Op.v67ManifestSha256());assert.notEqual(Op.v68ManifestSha256(),Op.v58ManifestSha256());
 assert.equal(Op.V67_MANIFEST.at(-1).version,68,'the v67 manifest is unchanged and never takes 0069');
 assert.equal(Op.V58_MANIFEST.at(-1).version,67,'the v58 manifest is unchanged');
 const ref=Op.loadV68Reference();
 assert.equal(ref.at.get(69).has('published_epg_show_by_film'),true);assert.equal(ref.at.get(68).has('published_epg_show_by_film'),false);
 // the reference holds exactly the prior accepted alternate and no other
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.V68_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 // the staged file has moved into the numbered candidate: no staged copy remains
 assert.equal(fs.existsSync('migrations/staged/availability-source-refs.sql'),false);
}

{
 const good=['--target','iptv','--window','v68','--apply','--through','69','--start','68','--confirm','apply','--manifest-sha256',Op.v68ManifestSha256(),'--operator-sha256',Op.operatorSha256(),'--quiet-until','2026-12-07T15:00:00Z','--flag-off-until','2026-12-07T15:00:00Z'];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v68');assert.equal(parsed.through,69);assert.equal(parsed.start,68);
 assert.equal(parsed.quietUntilMs,Date.parse('2026-12-07T15:00:00Z'));assert.equal(parsed.flagOffUntilMs,Date.parse('2026-12-07T15:00:00Z'));
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['68','70','60'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','through '+through);
 for(const start of ['67','69','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good.slice(0,-4))),error=>error.reason==='usage','both external proof expiries are required');
 assert.throws(()=>Op.parseArgs(A(...good.slice(0,-2))),error=>error.reason==='usage','the flag-off proof expiry is required');
 assert.throws(()=>Op.parseArgs(A(...swap('--confirm','yes'))),error=>error.reason==='confirm');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v68')).params.window,'v68');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v99')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...swap('--window','v67'))),error=>error.reason==='usage','the flag-off proof belongs to v68 only');
 assert.throws(()=>Op.parseArgs(A(...swap('--target','other'))),error=>error.reason==='target_invalid');
}

// status: strictly read-only, counts and codes only, the plan decision, the lease judged by real expiry without its token
{
 const file=populated();const before=sql(file,"SELECT type,name FROM sqlite_master ORDER BY name");
 const out=await status(file);
 assert.equal(out.window,'v68');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.schemaVersion,68);
 assert.equal(out.chain.verified,true,JSON.stringify(out.chain));assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.filesPinned,true);
 assert.equal(out.plan[69].decision,'apply');assert.deepEqual(out.plan[69].remaining,[69]);
 assert.deepEqual(out.facts.authority,{programmeRunId:'run-seed',generation:7});
 assert.equal(out.facts.stageCount,0);assert.equal(out.facts.stageActive,0);assert.equal(out.facts.showRows,2);assert.equal(out.facts.stageRows,1);
 assert.equal(out.facts.discoveryLive,0);assert.equal(out.facts.discoveryLease.held,true);assert.equal(out.inert.ok,true);
 assert.equal(out.facts.refsProbe,0);assert.equal(out.facts.showRefs,null);
 assert.deepEqual(out.treeBeyondManifest,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>69).sort());
 assert.ok(!JSON.stringify(out).includes('tok-secret'),'no Discovery lease token leaves the operator');
 assert.deepEqual(sql(file,"SELECT type,name FROM sqlite_master ORDER BY name"),before,'status wrote nothing');
 // a v69 database is already at the target, a v67 one is not this window
 const done=migrated(69);const s69=await status(done);assert.equal(s69.chain.verified,true,JSON.stringify(s69.chain));assert.equal(s69.plan[69].decision,'already_at_target');assert.equal(s69.inert.ok,true,JSON.stringify(s69.inert));
 const s67=await status(migrated(67));assert.equal(s67.plan[69].decision,'schema_unexpected');
 // a live Discovery lease is busy, attributed by expiry only
 const sb=await status(populated({lease:'live'}));assert.equal(sb.plan[69].decision,'discovery_busy');assert.match(sb.plan[69].detail,/^discovery_lease@/);
 assert.ok(!JSON.stringify(sb).includes('tok-secret'),'no lease token in the busy status either');
 // a present stage row is a prepared or in-flight publication: wait for its natural completion
 const ss=await status(populated({stage:true}));assert.equal(ss.plan[69].decision,'publish_stage_present');
 const sf=await status(populated({stage:'future'}));assert.equal(sf.plan[69].decision,'publish_stage_present');assert.match(sf.plan[69].detail,/^activeStages=1$/);
 const se=await status(populated({stage:'expired'}));assert.equal(se.plan[69].decision,'apply');assert.equal(se.facts.stageActive,0);assert.equal(se.facts.stageCount,1);
 const sr=await status(populated({retained:true}));assert.equal(sr.plan[69].decision,'apply');assert.equal(sr.facts.stageCount,3);assert.equal(sr.facts.stageActive,0);
}

// the exact apply: one atomic batch, the bookmark first, readback; authority and rows preserved, every new reference NULL
{
 const file=populated();const db=d1Standin(file);
 const before={authority:sql(file,'SELECT * FROM published_epg_authority'),shows:sql(file,'SELECT '+OLD_SHOW+' FROM published_epg_show ORDER BY programme_run_id, start_ms'),stage:sql(file,'SELECT programme_run_id, chunk_index, ordinal, kind, item_ordinal, film_id, channel_id, start_ms FROM published_epg_stage_row ORDER BY ordinal'),lease:sql(file,'SELECT id, expires_at, programme_run_id FROM discovery_lease')};
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 const out=await run(db,params(),{ctx});
 assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),69);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 assert.equal(marks.length,1,'one recovery bookmark before the file');assert.deepEqual(Object.keys(ctx.bookmarks),['before69']);
 assert.deepEqual(sql(file,'SELECT * FROM published_epg_authority'),before.authority,'authority row preserved exactly');
 assert.deepEqual(sql(file,'SELECT '+OLD_SHOW+' FROM published_epg_show ORDER BY programme_run_id, start_ms'),before.shows,'every pre-existing show column preserved');
 assert.deepEqual(sql(file,'SELECT programme_run_id, chunk_index, ordinal, kind, item_ordinal, film_id, channel_id, start_ms FROM published_epg_stage_row ORDER BY ordinal'),before.stage,'every pre-existing stage column preserved');
 assert.deepEqual(sql(file,'SELECT id, expires_at, programme_run_id FROM discovery_lease'),before.lease,'Discovery lease row preserved (token column not read by the window)');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM published_epg_show WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL OR canonical_film_id IS NOT NULL')[0].n,0,'all pre-existing shows stay reference-less');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM published_epg_stage_row WHERE source_lid IS NOT NULL OR source_tmdb IS NOT NULL')[0].n,0,'all pre-existing stage rows stay reference-less');
 // a second run is refused (the pinned start no longer matches), never a re-apply; nothing is written
 const error=await stop(run(db,params(),{ctx:{track(){}}}),'start_mismatch');assert.equal(error.details.state.schemaVersion,69);assert.equal(version(file),69);
}

// retained published history and an expired interrupted stage never block: apply succeeds with every stage and stage row intact
{
 const file=populated({retained:true,stage:'expired'});
 const beforeStages=sql(file,'SELECT programme_run_id,state,target_programme_run_id FROM published_epg_stage ORDER BY programme_run_id');
 const beforeStageRows=sql(file,'SELECT programme_run_id,chunk_index,ordinal,kind FROM published_epg_stage_row ORDER BY ordinal');
 const out=await run(d1Standin(file));
 assert.equal(out.writeState,'committed');assert.equal(version(file),69);
 assert.deepEqual(sql(file,'SELECT programme_run_id,state,target_programme_run_id FROM published_epg_stage ORDER BY programme_run_id'),beforeStages,'retained and expired stages intact');
 assert.deepEqual(sql(file,'SELECT programme_run_id,chunk_index,ordinal,kind FROM published_epg_stage_row ORDER BY ordinal'),beforeStageRows,'stage rows intact');
 assert.equal(out.after.facts.stageCount,4);assert.equal(out.after.facts.stageActive,0);
 assert.equal(out.after.facts.showRefs,0);assert.equal(out.after.facts.stageRefs,0);
}

// the accepted AIR-873 alternate (the drifted canonical_producer_chain) is accepted at v68 and v69, and only that
{
 const file=populated({drift:true});
 const out=await run(d1Standin(file));
 assert.deepEqual(out.after.chain.acceptedAlternates,['table:canonical_producer_chain']);assert.equal(version(file),69);
 const wrong=populated();sqliteRun(wrong,"CREATE INDEX stray_v68 ON published_epg_show(channel_id); DROP TRIGGER schema_contract_no_downgrade; CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version<OLD.version BEGIN SELECT RAISE(ABORT, 'x'); END;");
 const sw=await status(wrong);assert.equal(sw.chain.verified,false);assert.equal(sw.plan[69].decision,'predecessor_unverified','another difference is never accepted');
 // without the owner decision the same drift stays `changed`
 const f2=populated({drift:true});const state=await (async()=>{const rows=sql(f2,"SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");return {schemaVersion:68,master:rows};})();
 const none=Op.chainReportV68(state,{alternateDecision:null});assert.equal(none.verified,false);assert.deepEqual(none.knownAlternateUnapproved,['table:canonical_producer_chain']);
}

// refusals before any write
{
 const stopped=async(mutate,reason,{p=params(),clock,v=68}={})=>{const file=populated();if(mutate)mutate(file);const before=sql(file,"SELECT name FROM sqlite_master ORDER BY name");const error=await stop(run(d1Standin(file),p,{clock}),reason);assert.equal(version(file),v);assert.deepEqual(sql(file,"SELECT name FROM sqlite_master ORDER BY name"),before,'nothing written: '+reason);return error;};
 await stopped(file=>sqliteRun(file,`UPDATE discovery_lease SET lease_id='t',expires_at=${NOW+60000} WHERE id=1;`),'discovery_busy');
 await stopped(file=>sqliteRun(file,"INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_generation,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ('s','s','published','x','loading','o',0,0,0,0,0,'2026-12-07T00:00:00Z','2026-12-07T00:00:00Z');"),'publish_stage_present');
 await stopped(null,'manifest_sha256_mismatch',{p:params({manifestSha256:'0'.repeat(64)})});
 await stopped(null,'operator_sha256_mismatch',{p:params({operatorSha256:'0'.repeat(64)})});
 await stopped(null,'start_mismatch',{p:params({start:69})});
 await stopped(null,'target_invalid',{p:params({through:68})});
 await stopped(null,'quiet_proof_expired',{p:params({quietUntilMs:NOW-1})});
 await stopped(null,'quiet_proof_expired',{p:params({quietUntilMs:null})});
 await stopped(null,'flag_proof_expired',{p:params({flagOffUntilMs:NOW-1})});
 await stopped(null,'flag_proof_expired',{p:params({flagOffUntilMs:null})});
 await stopped(file=>sqliteRun(file,"ALTER TABLE published_epg_show ADD COLUMN source_lid TEXT;"),'predecessor_unverified');
 await stopped(file=>sqliteRun(file,"DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=67 WHERE id=1"),'schema_unexpected',{v:67});
}

// failures of the one atomic batch: a proven rejection that leaves the before-state is "not applied"; anything else is unknown; nothing is retried or restored
{
 // the guard rejects the whole file atomically: modelled as a statement failure that rolls the batch back
 const w=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const atomic={prepare:text=>w.db.prepare(text),async batch(statements){try{await w.db.batch([...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message||error));}}};
 const error=await stop(run(atomic),'statement_failed');
 assert.equal(error.details.fileOutcome,'not_applied');assert.equal(version(w.file),68);
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM pragma_table_info('published_epg_show') WHERE name='source_lid'")[0].n,0,'the failed batch left no column');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='published_epg_show_reference_less'")[0].n,0,'the failed batch left no index');
 // the same batch that DID commit but whose response is lost is unknown, never retried
 const lost=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let sent=0;
 const e2=await stop(run({prepare:text=>lost.db.prepare(text),async batch(statements){sent++;await lost.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
 assert.equal(e2.details.fileOutcome,'unknown');assert.equal(sent,1,'one send, no retry');assert.equal(version(lost.file),69);
 // a batch that commits but is read back with a different authority is unknown (readback mismatch)
 const odd=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const e3=await stop(run({prepare:text=>odd.db.prepare(text),async batch(statements){await odd.db.batch(statements);sqliteRun(odd.file,"UPDATE published_epg_authority SET generation=generation+1 WHERE id=1");}}),'write_uncertain');
 assert.equal(e3.details.reason,'readback_mismatch');assert.ok(e3.details.problems.includes('authority'));
 // a quiet-proof expiry between the final read and the send stops before the batch
 const late=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let jumped=false;const clock=()=>NOW+(jumped?45000:0);
 await stop(run(late.db,params({quietUntilMs:NOW+30000}),{clock,ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'quiet_proof_expired');assert.equal(version(late.file),68);
 // a flag-proof expiry between the final read and the send stops before the batch, with the quiet proof still valid
 const flat=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let fjump=false;
 await stop(run(flat.db,params({flagOffUntilMs:NOW+30000}),{clock:()=>NOW+(fjump?45000:0),ctx:{track(){},readBookmark:async()=>{fjump=true;return {bookmark:'m'};}}}),'flag_proof_expired');assert.equal(version(flat.file),68);
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let jumped2=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped2?61000:0),ctx:{track(){},readBookmark:async()=>{jumped2=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),68);
 // an intervening Availability write between the first read and the final reread stops before the batch
 const racing=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let reads=0;
 const binding={prepare:text=>{const st=racing.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)sqliteRun(racing.file,"UPDATE published_epg_authority SET generation=generation+1 WHERE id=1");}return bound.all();},first:()=>bound.first()};}};},batch:s=>racing.db.batch(s)};
 await stop(run(binding),'intervening_write');assert.equal(version(racing.file),68);
}
// an unrelated authority marker or control row changing between the observations, or after the batch, never stops the window and never makes a committed 0069 uncertain
{
 const unrelated=file=>sqliteRun(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1; UPDATE catalog_enrichment_scope SET revision=revision+1;");
 const mk=()=>{const file=populated();return {file,db:d1Standin(file)};};
 // 1. between the first read and the final reread
 const a=mk();let reads=0;
 const bindA={prepare:text=>{const st=a.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)unrelated(a.file);}return bound.all();},first:()=>bound.first()};}};},batch:s=>a.db.batch(s)};
 const outA=await run(bindA);assert.equal(outA.writeState,'committed');assert.equal(version(a.file),69);
 // 2. between the batch and the readback
 const b=mk();
 const outB=await run({prepare:text=>b.db.prepare(text),async batch(statements){await b.db.batch(statements);unrelated(b.file);}});
 assert.equal(outB.writeState,'committed');assert.equal(version(b.file),69);assert.equal(outB.after.inert.ok,true);
 // 3. the window never reads the unrelated markers: no query names them
 const c=mk();const seen=[];
 await run({prepare:text=>{seen.push(String(text));return c.db.prepare(text);},batch:s=>c.db.batch(s)});
 const reads3=seen.filter(text=>/^\s*SELECT/i.test(text));
 for(const text of reads3){assert.ok(!/FROM\s+(?!published_epg_authority\b)\w*_authority\b/i.test(text),'unrelated marker read: '+text.slice(0,80));assert.ok(!/FROM\s+(film|film_metadata|catalog_enrichment_scope|canonical_producer_chain|prediction_)\w*\b/i.test(text),'unrelated table read: '+text.slice(0,80));}
}
// the digests the GO names are printed verbatim in the runbook and cannot drift from the files
{
 const runbook=fs.readFileSync('docs/runbooks/availability-source-refs-apply.md','utf8');
 // The operator digest is NOT asserted here: extending the shared operator for a later window changes it, and this runbook keeps the digest of the 0069 apply time (the historical record). The window-own pins (manifest, reference, file) must still name verbatim.
 for(const value of [Op.v68ManifestSha256(),Op.v68ReferenceSha256(),Op.V68_MANIFEST[0].sha256,Op.V68_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
 assert.ok(runbook.includes('https://trello.com/c/s1l6mDEw'),'runbook links AIR-850');
}
console.log('d1-migration-window-v68 ok');
