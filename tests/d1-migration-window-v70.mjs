import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-813: the v70 window of the same operator (0071 only, the universal Film enrichment lifecycle objects of ADR 0244 node D5c; provisional package, admission pending Controller coordination and exact owner L3 GO): pinned manifest and reference, read-only status, the exact single-file apply with its Catalog-Enrichment-only preflight (control row, inbox digest excluding present rows, scope digest, state/member/Person-state counts, running ticks, the projection_run lease by real expiry, the quiet and serving attestation expiries), the accepted AIR-873 alternate and nothing broader, and every failure classification. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV70Reference,driftedMigrationTexts,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-08T10:00:00.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const params=(over={})=>({window:'v70',through:71,start:70,manifestSha256:Op.v70ManifestSha256(),operatorSha256:Op.operatorSha256(),quietUntilMs:NOW+3600000,servingUntilMs:NOW+3600000,...over});
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:d1Standin(file),clock,params:{window:'v70'}});
const T='2026-12-05T10:00:00.000Z';
const LIVE='2026-12-08T10:05:00.000Z',EXPIRED='2026-12-08T09:55:00.000Z';

// A v70 database shaped like the populated predecessor: active control at generation 3, rated and
// person scopes, one member/state/Person-state row each, inbox rows of Film and Person kinds, and
// a projection_run lease row (expired by default; its id must never leave the operator).
const populated=({drift=false,lease='expired',tick=false,control=true}={})=>{
 let file;
 if(drift){file=migrated(0);sqliteRun(file,driftedMigrationTexts(undefined,70).map(entry=>entry.text).join('\n'));}
 else file=migrated(70);
 sqliteRun(file,`
INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb:501',2,NULL,'Five O One','${T}');
INSERT INTO person (id, role_id, contract_version, updated_at) VALUES ('person:actor/mira','actor/mira',1,'${T}');
INSERT INTO catalog_enrichment_scope (scope, activated, enabled, cutoff_at, bootstrap_state, bootstrap_cursor, revision, updated_at) VALUES
 ('rated',1,1,NULL,'none',NULL,1,'${T}'), ('person',1,1,NULL,'none',NULL,1,'${T}');
${control?`INSERT INTO catalog_enrichment_control (id, state, generation, revision, updated_at, updated_by) VALUES (1,'active',3,2,'${T}','owner');`:''}
INSERT INTO catalog_enrichment_member (film_id, scope, admitted_at, signal_key) VALUES ('film:tmdb:501','rated','${T}','k1');
INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, reason, cohort, held, due_since, retry_at, updated_at, plan_epoch, film_json) VALUES
 ('film:tmdb:501','film','*',0,'active','check_anchors','live',0,'${T}',NULL,'${T}',0,NULL);
INSERT INTO person_enrichment_state (person_id, part, source, status, cohort, due_since, updated_at) VALUES
 ('person:actor/mira','name','tmdb','due','live','${T}','${T}');
INSERT INTO enrichment_signal (kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at) VALUES
 ('admitted','tmdb:501','rated','',1,0,'pending',NULL,'x','${T}',0,NULL,NULL),
 ('person_admitted','person:actor/mira','','',1,0,'pending',NULL,'person','${T}',0,NULL,NULL),
 ('person_changed','person:actor/mira','','',2,2,'consumed',NULL,'person_merge','${T}',0,NULL,NULL);
INSERT INTO projection_run (projection, lease_id, lease_until, started_at) VALUES ('catalog_enrichment','tok-secret','${lease==='live'?LIVE:EXPIRED}','${T}');
${tick?`INSERT INTO catalog_enrichment_tick (tick_id, started_at, finished_at, state, counts_json, delivered_at, delivery_attempts) VALUES ('tick-1','${T}',NULL,'started','{}',NULL,0);`:''}`);
 return file;
};
const SIGNAL_COLUMNS='kind, subject, source, part, version, acked_version, state, cause_digest, cause_ref, armed_at, attempts, last_error, retry_at';

{
 assert.deepEqual(Op.V70_MANIFEST.map(item=>item.version),[71]);assert.deepEqual(Op.V70_TARGETS,[71]);
 assert.equal(Op.V70_BASE,70);assert.equal(Op.V70_END,71);
 const item=Op.V70_MANIFEST[0],bytes=fs.readFileSync(item.file);
 assert.equal(item.file,'migrations/0071_catalog_enrichment_universal.sql');
 assert.equal(sh(bytes),item.sha256);assert.equal(bytes.length,8063);
 assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
 // the unchanged shared validator admits the file as it is (no pinned extra statement): predecessor guard first, version update last, 16 statements
 assert.equal(Op.stepStatements(item).length,16);
 assert.equal(serialize(buildV70Reference()),fs.readFileSync(Op.V70_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 assert.notEqual(Op.v70ManifestSha256(),Op.v68ManifestSha256());assert.notEqual(Op.v70ManifestSha256(),Op.v67ManifestSha256());
 assert.equal(Op.V68_MANIFEST.at(-1).version,69,'the v68 manifest is unchanged and never takes 0071');
 assert.equal(Op.V67_MANIFEST.at(-1).version,68,'the v67 manifest is unchanged');
 const ref=Op.loadV70Reference();
 assert.equal(ref.at.get(71).has('catalog_enrichment_catchup'),true);assert.equal(ref.at.get(70).has('catalog_enrichment_catchup'),false);
 assert.equal(ref.at.get(71).has('catalog_enrichment_film_present'),true);assert.equal(ref.at.get(70).has('catalog_enrichment_film_present'),false);
 // the reference holds exactly the prior accepted alternate and no other
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.V70_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 // the staged carrier has moved into the numbered candidate: no staged copy remains
 assert.equal(fs.existsSync('migrations/staged/catalog-enrichment-universal.sql'),false);
}

{
 const good=['--target','iptv','--window','v70','--apply','--through','71','--start','70','--confirm','apply','--manifest-sha256',Op.v70ManifestSha256(),'--operator-sha256',Op.operatorSha256(),'--quiet-until','2026-12-08T11:00:00Z','--serving-until','2026-12-08T11:00:00Z'];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v70');assert.equal(parsed.through,71);assert.equal(parsed.start,70);
 assert.equal(parsed.quietUntilMs,Date.parse('2026-12-08T11:00:00Z'));assert.equal(parsed.servingUntilMs,Date.parse('2026-12-08T11:00:00Z'));
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['70','72','60'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','through '+through);
 for(const start of ['69','71','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good.slice(0,-4))),error=>error.reason==='usage','both external proof expiries are required');
 assert.throws(()=>Op.parseArgs(A(...good.slice(0,-2))),error=>error.reason==='usage','the serving proof expiry is required');
 assert.throws(()=>Op.parseArgs(A(...swap('--confirm','yes'))),error=>error.reason==='confirm');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v70')).params.window,'v70');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v99')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...swap('--window','v68'))),error=>error.reason==='usage','the serving proof belongs to v70 only');
 assert.throws(()=>Op.parseArgs(A(...good,'--flag-off-until','2026-12-08T11:00:00Z')),error=>error.reason==='usage','the flag-off proof belongs to v68 only');
 assert.throws(()=>Op.parseArgs(A(...swap('--target','other'))),error=>error.reason==='target_invalid');
}

// status: strictly read-only, counts/digests/codes only, the plan decision, the lease judged by real expiry without its id
{
 const file=populated();const before=sql(file,"SELECT type,name FROM sqlite_master ORDER BY name");
 const out=await status(file);
 assert.equal(out.window,'v70');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.schemaVersion,70);
 assert.equal(out.chain.verified,true,JSON.stringify(out.chain));assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.filesPinned,true);
 assert.equal(out.plan[71].decision,'apply');assert.deepEqual(out.plan[71].remaining,[71]);
 assert.deepEqual(out.facts.control,{state:'active',generation:3,revision:2});assert.equal(out.facts.controlRows,1);
 assert.equal(out.facts.universalColumn,0);assert.equal(out.facts.universalEnabled,null);
 assert.equal(out.facts.signalRows,3);assert.equal(out.facts.presentRows,0);assert.equal(typeof out.facts.signalDigest,'string');
 assert.equal(out.facts.personScopeRows,1);assert.equal(out.facts.stateRows,1);assert.equal(out.facts.memberRows,1);assert.equal(out.facts.personStateRows,1);
 assert.equal(out.facts.catchupRows,null);assert.equal(out.facts.ticksRunning,0);assert.equal(out.facts.leaseLive,0);
 assert.equal(out.inert.ok,true);
 assert.ok(!JSON.stringify(out).includes('tok-secret'),'no enrichment lease id leaves the operator');
 assert.deepEqual(sql(file,"SELECT type,name FROM sqlite_master ORDER BY name"),before,'status wrote nothing');
 // no control row at all is the same inert predecessor shape, judged on the column's absence
 const bare=await status(populated({control:false}));assert.equal(bare.facts.controlRows,0);assert.equal(bare.plan[71].decision,'apply');
 // a v71 database is already at the target, a v69 one is not this window
 const done=migrated(71);const s71=await status(done);assert.equal(s71.chain.verified,true,JSON.stringify(s71.chain));assert.equal(s71.plan[71].decision,'already_at_target');assert.equal(s71.inert.ok,true,JSON.stringify(s71.inert));
 const s69=await status(migrated(69));assert.equal(s69.plan[71].decision,'schema_unexpected');
 // a live enrichment lease blocks, attributed by count only
 const sb=await status(populated({lease:'live'}));assert.equal(sb.plan[71].decision,'enrichment_lease_held');assert.match(sb.plan[71].detail,/^liveLeases=1$/);
 assert.ok(!JSON.stringify(sb).includes('tok-secret'),'no lease id in the held status either');
 // a tick still marked started with an expired lease is reported but does not block: every drain effect is fenced by the live lease
 const st=await status(populated({tick:true}));assert.equal(st.facts.ticksRunning,1);assert.equal(st.plan[71].decision,'apply');
}

// the exact apply: one atomic batch, the bookmark first, readback; inbox (Person kinds included), scopes, member/state rows and the control row preserved exactly
{
 const file=populated();const db=d1Standin(file);
 const before={signals:sql(file,`SELECT ${SIGNAL_COLUMNS} FROM enrichment_signal ORDER BY kind, subject, source, part`),scope:sql(file,'SELECT * FROM catalog_enrichment_scope ORDER BY scope'),member:sql(file,'SELECT * FROM catalog_enrichment_member'),state:sql(file,'SELECT * FROM catalog_enrichment_state'),personState:sql(file,'SELECT * FROM person_enrichment_state'),control:sql(file,'SELECT id, state, generation, revision, updated_at, updated_by FROM catalog_enrichment_control')};
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 const out=await run(db,params(),{ctx});
 assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),71);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 assert.equal(marks.length,1,'one recovery bookmark before the file');assert.deepEqual(Object.keys(ctx.bookmarks),['before71']);
 assert.deepEqual(sql(file,`SELECT ${SIGNAL_COLUMNS} FROM enrichment_signal ORDER BY kind, subject, source, part`),before.signals,'every pre-existing inbox row preserved through the rebuild, Person kinds included');
 assert.deepEqual(sql(file,'SELECT * FROM catalog_enrichment_scope ORDER BY scope'),before.scope,'scope rows preserved');
 assert.deepEqual(sql(file,'SELECT * FROM catalog_enrichment_member'),before.member,'member rows preserved');
 assert.deepEqual(sql(file,'SELECT * FROM catalog_enrichment_state'),before.state,'state rows preserved');
 assert.deepEqual(sql(file,'SELECT * FROM person_enrichment_state'),before.personState,'Person state rows preserved');
 assert.deepEqual(sql(file,'SELECT id, state, generation, revision, updated_at, updated_by FROM catalog_enrichment_control'),before.control,'control row preserved exactly');
 assert.equal(sql(file,'SELECT universal_enabled FROM catalog_enrichment_control')[0].universal_enabled,0,'the flag reads off after the apply');
 assert.equal(sql(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup')[0].n,0,'the catch-up table is empty');
 // a second run is refused (the pinned start no longer matches), never a re-apply; nothing is written
 const error=await stop(run(db,params(),{ctx:{track(){}}}),'start_mismatch');assert.equal(error.details.state.schemaVersion,71);assert.equal(version(file),71);
}

// the accepted AIR-873 alternate (the drifted canonical_producer_chain) is accepted at v70 and v71, and only that
{
 const file=populated({drift:true});
 const out=await run(d1Standin(file));
 assert.deepEqual(out.after.chain.acceptedAlternates,['table:canonical_producer_chain']);assert.equal(version(file),71);
 const wrong=populated();sqliteRun(wrong,"CREATE INDEX stray_v70 ON film(original_title); DROP TRIGGER schema_contract_no_downgrade; CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version<OLD.version BEGIN SELECT RAISE(ABORT, 'x'); END;");
 const sw=await status(wrong);assert.equal(sw.chain.verified,false);assert.equal(sw.plan[71].decision,'predecessor_unverified','another difference is never accepted');
 // without the owner decision the same drift stays `changed`
 const f2=populated({drift:true});const state=await (async()=>{const rows=sql(f2,"SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");return {schemaVersion:70,master:rows};})();
 const none=Op.chainReportV70(state,{alternateDecision:null});assert.equal(none.verified,false);assert.deepEqual(none.knownAlternateUnapproved,['table:canonical_producer_chain']);
}

// refusals before any write
{
 const stopped=async(mutate,reason,{p=params(),clock,v=70}={})=>{const file=populated();if(mutate)mutate(file);const before=sql(file,"SELECT name FROM sqlite_master ORDER BY name");const error=await stop(run(d1Standin(file),p,{clock}),reason);assert.equal(version(file),v);assert.deepEqual(sql(file,"SELECT name FROM sqlite_master ORDER BY name"),before,'nothing written: '+reason);return error;};
 await stopped(file=>sqliteRun(file,`UPDATE projection_run SET lease_until='${LIVE}' WHERE projection='catalog_enrichment';`),'enrichment_lease_held');
 await stopped(null,'manifest_sha256_mismatch',{p:params({manifestSha256:'0'.repeat(64)})});
 await stopped(null,'operator_sha256_mismatch',{p:params({operatorSha256:'0'.repeat(64)})});
 await stopped(null,'start_mismatch',{p:params({start:71})});
 await stopped(null,'target_invalid',{p:params({through:70})});
 await stopped(null,'quiet_proof_expired',{p:params({quietUntilMs:NOW-1})});
 await stopped(null,'quiet_proof_expired',{p:params({quietUntilMs:null})});
 await stopped(null,'serving_proof_expired',{p:params({servingUntilMs:NOW-1})});
 await stopped(null,'serving_proof_expired',{p:params({servingUntilMs:null})});
 await stopped(file=>sqliteRun(file,"ALTER TABLE catalog_enrichment_control ADD COLUMN universal_enabled INTEGER NOT NULL DEFAULT 0;"),'predecessor_unverified');
 await stopped(file=>sqliteRun(file,"DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=69 WHERE id=1"),'schema_unexpected',{v:69});
}

// failures of the one atomic batch: a proven rejection that leaves the before-state is "not applied"; anything else is unknown; nothing is retried or restored
{
 // the guard rejects the whole file atomically: modelled as a statement failure that rolls the batch back
 const w=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const atomic={prepare:text=>w.db.prepare(text),async batch(statements){try{await w.db.batch([...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message||error));}}};
 const error=await stop(run(atomic),'statement_failed');
 assert.equal(error.details.fileOutcome,'not_applied');assert.equal(version(w.file),70);
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM pragma_table_info('catalog_enrichment_control') WHERE name='universal_enabled'")[0].n,0,'the failed batch left no column');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='catalog_enrichment_catchup'")[0].n,0,'the failed batch left no catch-up table');
 // the same batch that DID commit but whose response is lost is unknown, never retried
 const lost=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let sent=0;
 const e2=await stop(run({prepare:text=>lost.db.prepare(text),async batch(statements){sent++;await lost.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
 assert.equal(e2.details.fileOutcome,'unknown');assert.equal(sent,1,'one send, no retry');assert.equal(version(lost.file),71);
 // a batch that commits but is read back with a moved scope row is unknown (readback mismatch)
 const odd=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const e3=await stop(run({prepare:text=>odd.db.prepare(text),async batch(statements){await odd.db.batch(statements);sqliteRun(odd.file,"UPDATE catalog_enrichment_scope SET revision=revision+1 WHERE scope='rated'");}}),'write_uncertain');
 assert.equal(e3.details.reason,'readback_mismatch');assert.ok(e3.details.problems.includes('scope_digest'));
 // a quiet-proof expiry between the final read and the send stops before the batch
 const late=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let jumped=false;const clock=()=>NOW+(jumped?45000:0);
 await stop(run(late.db,params({quietUntilMs:NOW+30000}),{clock,ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'quiet_proof_expired');assert.equal(version(late.file),70);
 // a serving-proof expiry between the final read and the send stops before the batch, with the quiet proof still valid
 const flat=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let fjump=false;
 await stop(run(flat.db,params({servingUntilMs:NOW+30000}),{clock:()=>NOW+(fjump?45000:0),ctx:{track(){},readBookmark:async()=>{fjump=true;return {bookmark:'m'};}}}),'serving_proof_expired');assert.equal(version(flat.file),70);
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let jumped2=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped2?61000:0),ctx:{track(){},readBookmark:async()=>{jumped2=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),70);
 // an intervening inbox write between the first read and the final reread stops before the batch
 const racing=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let reads=0;
 const binding={prepare:text=>{const st=racing.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)sqliteRun(racing.file,"UPDATE enrichment_signal SET version=version+1 WHERE kind='admitted';");}return bound.all();},first:()=>bound.first()};}};},batch:s=>racing.db.batch(s)};
 await stop(run(binding),'intervening_write');assert.equal(version(racing.file),70);
}
// an unrelated authority marker or control row changing between the observations, or after the batch, never stops the window and never makes a committed 0071 uncertain
{
 const unrelated=file=>sqliteRun(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1; UPDATE published_epg_authority SET generation=generation+1 WHERE id=1;");
 const mk=()=>{const file=populated();return {file,db:d1Standin(file)};};
 // 1. between the first read and the final reread
 const a=mk();let reads=0;
 const bindA={prepare:text=>{const st=a.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)unrelated(a.file);}return bound.all();},first:()=>bound.first()};}};},batch:s=>a.db.batch(s)};
 const outA=await run(bindA);assert.equal(outA.writeState,'committed');assert.equal(version(a.file),71);
 // 2. between the batch and the readback
 const b=mk();
 const outB=await run({prepare:text=>b.db.prepare(text),async batch(statements){await b.db.batch(statements);unrelated(b.file);}});
 assert.equal(outB.writeState,'committed');assert.equal(version(b.file),71);assert.equal(outB.after.inert.ok,true);
 // 3. the window never reads the unrelated markers: no query names them
 const c=mk();const seen=[];
 await run({prepare:text=>{seen.push(String(text));return c.db.prepare(text);},batch:s=>c.db.batch(s)});
 const reads3=seen.filter(text=>/^\s*SELECT/i.test(text));
 for(const text of reads3){assert.ok(!/FROM\s+\w*_authority\b/i.test(text),'unrelated marker read: '+text.slice(0,80));assert.ok(!/FROM\s+(film|film_metadata|canonical_producer_chain|prediction_)\w*\b/i.test(text),'unrelated table read: '+text.slice(0,80));}
}
// the digests the GO names are printed verbatim in the runbook and cannot drift from the files
{
 const runbook=fs.readFileSync('docs/runbooks/catalog-enrichment-universal-apply.md','utf8');
 // The operator digest is NOT asserted here: extending the shared operator for a later window (v71, AIR-727) changes it, and this runbook keeps the digest of its own preparation; the window-own pins (manifest, reference, file) must still be named verbatim.
 for(const value of [Op.v70ManifestSha256(),Op.v70ReferenceSha256(),Op.V70_MANIFEST[0].sha256,Op.V70_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
 assert.ok(runbook.includes('https://trello.com/c/ZxwBAs6T'),'runbook links AIR-813');
}
console.log('d1-migration-window-v70 ok');
