import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-794: the v69 window of the same operator (0070 only, the Events history import manifest of ADR 0240 decision 8 H1; numbered package, admission pending the exact owner L3 GO): pinned manifest and reference, read-only status, the exact single-file apply with its Events-only preflight (authority marker r2/0, new-table counts, journal/record samples), the accepted AIR-873 alternate and nothing broader, and every failure classification. No quiet proof and no flag attestation: the file is compatible additive on new tables only. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV69Reference,driftedMigrationTexts,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-08T11:00:00.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const params=(over={})=>({window:'v69',through:70,start:69,manifestSha256:Op.v69ManifestSha256(),operatorSha256:Op.operatorSha256(),...over});
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:d1Standin(file),clock,params:{window:'v69'}});

const AT='2026-12-01T10:00:00.000Z';
const GEN='a'.repeat(64);
// The only valid way out of r2/0 (0062 chain trigger): the terminal switch to d1 with a raised generation.
const SWITCH="UPDATE event_authority SET mode='d1', generation=1, switched_at='2026-12-08T11:00:00.000Z' WHERE id=1;";
const seedPopulated=file=>sqliteRun(file,`
INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES
 ('film:seed-1', 1, 'tmdb:11', 'Seed One', '${AT}'),
 ('film:seed-2', 1, 'tmdb:12', 'Seed Two', '${AT}');
INSERT INTO event_publication (id, type, occurred_at, published_at, payload_key) VALUES
 ('legacy-1', 'watchlist', '${AT}', '${AT}', 'events/pub/legacy-1.json'),
 ('legacy-2', 'ratings', '${AT}', '${AT}', 'events/pub/legacy-2.json');
INSERT INTO event_record (seq, id, type, origin, origin_rank, occurred_at, published_at, sort_key, gen, rev, rev_digest, details)
VALUES (1, 'arch-seed-1', 'discovery', 'archive', 0, '${AT}', '${AT}',
 (SELECT printf('%013d', 9999999999999 - (CAST(strftime('%s', substr('${AT}', 1, 19)) AS INTEGER) * 1000 + CAST(substr('${AT}', 21, 3) AS INTEGER))) || '1' || 'arch-seed-1'),
 '${GEN}', 0, '${GEN}', '{}');`);

// A v69 database shaped like the populated predecessor: the Events authority at its applied r2/0 row, two film rows, two legacy journal rows, one archive Event.
const populated=({drift=false}={})=>{
 let file;
 if(drift){file=migrated(0);sqliteRun(file,driftedMigrationTexts(undefined,69).map(entry=>entry.text).join('\n'));}
 else file=migrated(69);
 seedPopulated(file);
 return file;
};

{
 assert.deepEqual(Op.V69_MANIFEST.map(item=>item.version),[70]);assert.deepEqual(Op.V69_TARGETS,[70]);
 assert.equal(Op.V69_BASE,69);assert.equal(Op.V69_END,70);
 const item=Op.V69_MANIFEST[0],bytes=fs.readFileSync(item.file);
 assert.equal(item.file,'migrations/0070_event_history_import.sql');
 assert.equal(sh(bytes),item.sha256);assert.equal(bytes.length,13651);
 assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
 // the unchanged shared validator admits the file as it is (no pinned extra statement): predecessor guard first, version update last, 20 statements
 assert.equal(Op.stepStatements(item).length,20);
 assert.equal(serialize(buildV69Reference()),fs.readFileSync(Op.V69_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 assert.notEqual(Op.v69ManifestSha256(),Op.v68ManifestSha256());assert.notEqual(Op.v69ManifestSha256(),Op.v67ManifestSha256());
 assert.equal(Op.V68_MANIFEST.at(-1).version,69,'the v68 manifest is unchanged and never takes 0070');
 assert.equal(Op.V67_MANIFEST.at(-1).version,68,'the v67 manifest is unchanged');
 const ref=Op.loadV69Reference();
 assert.equal(ref.at.get(70).has('event_import_manifest'),true);assert.equal(ref.at.get(69).has('event_import_manifest'),false);
 // the reference holds exactly the prior accepted alternate and no other
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.V69_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 // the staged AIR-793 carrier has moved into the numbered migration: no staged copy remains
 assert.equal(fs.existsSync('migrations/staged/event-history-import.sql'),false);
}

{
 const good=['--target','iptv','--window','v69','--apply','--through','70','--start','69','--confirm','apply','--manifest-sha256',Op.v69ManifestSha256(),'--operator-sha256',Op.operatorSha256()];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v69');assert.equal(parsed.through,70);assert.equal(parsed.start,69);
 assert.equal(parsed.quietUntilMs,undefined,'no quiet proof exists in this window');assert.equal(parsed.flagOffUntilMs,undefined,'no flag attestation exists in this window');
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['69','71','60'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','through '+through);
 for(const start of ['68','70','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good,'--quiet-until','2026-12-08T12:00:00Z')),error=>error.reason==='usage','the quiet proof belongs to earlier windows only');
 assert.throws(()=>Op.parseArgs(A(...good,'--flag-off-until','2026-12-08T12:00:00Z')),error=>error.reason==='usage','the flag-off proof belongs to v68 only');
 assert.throws(()=>Op.parseArgs(A(...swap('--confirm','yes'))),error=>error.reason==='confirm');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v69')).params.window,'v69');
 assert.throws(()=>Op.parseArgs(A('--target','iptv','--window','v99')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...swap('--window','v68'))),error=>error.reason==='usage','the v68 window still requires its own proofs');
 assert.throws(()=>Op.parseArgs(A(...swap('--target','other'))),error=>error.reason==='target_invalid');
}

// status: strictly read-only, counts and codes only, the plan decision, the marker judged r2/0
{
 const file=populated();const before=sql(file,"SELECT type,name FROM sqlite_master ORDER BY name");
 const out=await status(file);
 assert.equal(out.window,'v69');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.schemaVersion,69);
 assert.equal(out.chain.verified,true,JSON.stringify(out.chain));assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.filesPinned,true);
 assert.equal(out.plan[70].decision,'apply');assert.deepEqual(out.plan[70].remaining,[70]);
 assert.deepEqual(out.facts.authority,{mode:'r2',generation:0});
 assert.equal(out.facts.journalRows,2);assert.equal(out.facts.recordRows,1);
 assert.equal(out.facts.passRows,null);assert.equal(out.facts.manifestRows,null);assert.equal(out.inert.ok,true);
 assert.deepEqual(out.treeBeyondManifest,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>70).sort());
 assert.deepEqual(sql(file,"SELECT type,name FROM sqlite_master ORDER BY name"),before,'status wrote nothing');
 // a v70 database is already at the target, a v68 one is not this window
 const done=migrated(70);const s70=await status(done);assert.equal(s70.chain.verified,true,JSON.stringify(s70.chain));assert.equal(s70.plan[70].decision,'already_at_target');assert.equal(s70.inert.ok,true,JSON.stringify(s70.inert));
 assert.equal(s70.facts.manifestRows,0);assert.equal(s70.facts.passRows,0);
 const s68=await status(migrated(68));assert.equal(s68.plan[70].decision,'schema_unexpected');
 // a switched marker is not this window's baseline
 const sw=populated();sqliteRun(sw,SWITCH);
 const ss=await status(sw);assert.equal(ss.plan[70].decision,'authority_not_r2');assert.match(ss.plan[70].detail,/^mode=d1,generation=1$/);
 assert.equal(ss.inert.ok,false);
}

// the exact apply: one atomic batch, the bookmark first, readback; marker and seeded rows preserved, new tables empty
{
 const file=populated();const db=d1Standin(file);
 const before={authority:sql(file,'SELECT * FROM event_authority'),films:sql(file,'SELECT * FROM film ORDER BY id'),journal:sql(file,'SELECT * FROM event_publication ORDER BY id'),records:sql(file,'SELECT * FROM event_record ORDER BY seq')};
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 const out=await run(db,params(),{ctx});
 assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),70);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 assert.equal(marks.length,1,'one recovery bookmark before the file');assert.deepEqual(Object.keys(ctx.bookmarks),['before70']);
 assert.deepEqual(sql(file,'SELECT * FROM event_authority'),before.authority,'authority row preserved exactly');
 assert.deepEqual(sql(file,'SELECT * FROM film ORDER BY id'),before.films,'film rows preserved');
 assert.deepEqual(sql(file,'SELECT * FROM event_publication ORDER BY id'),before.journal,'legacy journal rows preserved');
 assert.deepEqual(sql(file,'SELECT * FROM event_record ORDER BY seq'),before.records,'archive rows preserved');
 for(const table of ['event_import_pass','event_import_manifest','event_import_exception','event_import_disposition'])assert.equal(sql(file,`SELECT COUNT(*) AS n FROM ${table}`)[0].n,0,table+' empty after apply');
 assert.deepEqual(sql(file,'PRAGMA foreign_key_check'),[],'foreign keys check clean');
 // a second run is refused (the pinned start no longer matches), never a re-apply; nothing is written
 const error=await stop(run(db,params(),{ctx:{track(){}}}),'start_mismatch');assert.equal(error.details.state.schemaVersion,70);assert.equal(version(file),70);
}

// ordinary concurrent writes to pre-existing tables are not drift: a legacy journal insert between the observations never stops the window
{
 const file=populated();const base=d1Standin(file);let reads=0;
 const binding={prepare:text=>{const st=base.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)sqliteRun(file,`INSERT INTO event_publication (id, type, occurred_at, published_at, payload_key) VALUES ('legacy-3', 'epg', '${AT}', '${AT}', 'events/pub/legacy-3.json');`);}return bound.all();},first:()=>bound.first()};}};},batch:s=>base.batch(s)};
 const out=await run(binding);
 assert.equal(out.writeState,'committed');assert.equal(version(file),70);assert.equal(out.after.facts.journalRows,3,'the concurrent journal row is a reported sample, not drift');
}

// the accepted AIR-873 alternate (the drifted canonical_producer_chain) is accepted at v69 and v70, and only that
{
 const file=populated({drift:true});
 const out=await run(d1Standin(file));
 assert.deepEqual(out.after.chain.acceptedAlternates,['table:canonical_producer_chain']);assert.equal(version(file),70);
 const wrong=populated();sqliteRun(wrong,"CREATE INDEX stray_v69 ON film(updated_at); DROP TRIGGER schema_contract_no_downgrade; CREATE TRIGGER schema_contract_no_downgrade BEFORE UPDATE OF version ON schema_contract FOR EACH ROW WHEN NEW.version<OLD.version BEGIN SELECT RAISE(ABORT, 'x'); END;");
 const sw=await status(wrong);assert.equal(sw.chain.verified,false);assert.equal(sw.plan[70].decision,'predecessor_unverified','another difference is never accepted');
 // without the owner decision the same drift stays `changed`
 const f2=populated({drift:true});const state=await (async()=>{const rows=sql(f2,"SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')");return {schemaVersion:69,master:rows};})();
 const none=Op.chainReportV69(state,{alternateDecision:null});assert.equal(none.verified,false);assert.deepEqual(none.knownAlternateUnapproved,['table:canonical_producer_chain']);
}

// refusals before any write
{
 const stopped=async(mutate,reason,{p=params(),clock,v=69}={})=>{const file=populated();if(mutate)mutate(file);const before=sql(file,"SELECT name FROM sqlite_master ORDER BY name");const error=await stop(run(d1Standin(file),p,{clock}),reason);assert.equal(version(file),v);assert.deepEqual(sql(file,"SELECT name FROM sqlite_master ORDER BY name"),before,'nothing written: '+reason);return error;};
 await stopped(file=>sqliteRun(file,SWITCH),'authority_not_r2');
 await stopped(null,'manifest_sha256_mismatch',{p:params({manifestSha256:'0'.repeat(64)})});
 await stopped(null,'operator_sha256_mismatch',{p:params({operatorSha256:'0'.repeat(64)})});
 await stopped(null,'start_mismatch',{p:params({start:70})});
 await stopped(null,'target_invalid',{p:params({through:69})});
 await stopped(file=>sqliteRun(file,"CREATE INDEX stray_v69 ON film(updated_at);"),'predecessor_unverified');
 await stopped(file=>sqliteRun(file,"DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=68 WHERE id=1"),'schema_unexpected',{v:68});
}

// failures of the one atomic batch: a proven rejection that leaves the before-state is "not applied"; anything else is unknown; nothing is retried or restored
{
 // the guard rejects the whole file atomically: modelled as a statement failure that rolls the batch back
 const w=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const atomic={prepare:text=>w.db.prepare(text),async batch(statements){try{await w.db.batch([...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message||error));}}};
 const error=await stop(run(atomic),'statement_failed');
 assert.equal(error.details.fileOutcome,'not_applied');assert.equal(version(w.file),69);
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='event_import_manifest'")[0].n,0,'the failed batch left no table');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='event_import_manifest_open'")[0].n,0,'the failed batch left no index');
 // the same batch that DID commit but whose response is lost is unknown, never retried
 const lost=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let sent=0;
 const e2=await stop(run({prepare:text=>lost.db.prepare(text),async batch(statements){sent++;await lost.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
 assert.equal(e2.details.fileOutcome,'unknown');assert.equal(sent,1,'one send, no retry');assert.equal(version(lost.file),70);
 // a batch that commits but is read back with a different marker is unknown (readback mismatch)
 const odd=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 const e3=await stop(run({prepare:text=>odd.db.prepare(text),async batch(statements){await odd.db.batch(statements);sqliteRun(odd.file,SWITCH);}}),'write_uncertain');
 assert.equal(e3.details.reason,'readback_mismatch');assert.ok(e3.details.problems.includes('authority'));assert.ok(e3.details.problems.includes('inert:authority:not_r2_0'));
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let jumped=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped?61000:0),ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),69);
 // an intervening marker switch between the first read and the final reread stops before the batch (the reread decides authority_not_r2, before any send)
 const racing=(()=>{const file=populated();return {file,db:d1Standin(file)};})();
 let reads=0;
 const binding={prepare:text=>{const st=racing.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)sqliteRun(racing.file,SWITCH);}return bound.all();},first:()=>bound.first()};}};},batch:s=>racing.db.batch(s)};
 await stop(run(binding),'authority_not_r2');assert.equal(version(racing.file),69);
}
// an unrelated authority marker changing between the observations, or after the batch, never stops the window and never makes a committed 0070 uncertain
{
 const unrelated=file=>sqliteRun(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1; UPDATE catalog_enrichment_scope SET revision=revision+1;");
 const mk=()=>{const file=populated();return {file,db:d1Standin(file)};};
 // 1. between the first read and the final reread
 const a=mk();let reads=0;
 const bindA={prepare:text=>{const st=a.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)unrelated(a.file);}return bound.all();},first:()=>bound.first()};}};},batch:s=>a.db.batch(s)};
 const outA=await run(bindA);assert.equal(outA.writeState,'committed');assert.equal(version(a.file),70);
 // 2. between the batch and the readback
 const b=mk();
 const outB=await run({prepare:text=>b.db.prepare(text),async batch(statements){await b.db.batch(statements);unrelated(b.file);}});
 assert.equal(outB.writeState,'committed');assert.equal(version(b.file),70);assert.equal(outB.after.inert.ok,true);
 // 3. the window never reads the unrelated markers: no query names them (event_authority is the window's own marker)
 const c=mk();const seen=[];
 await run({prepare:text=>{seen.push(String(text));return c.db.prepare(text);},batch:s=>c.db.batch(s)});
 const reads3=seen.filter(text=>/^\s*SELECT/i.test(text));
 for(const text of reads3){assert.ok(!/FROM\s+(?!event_authority\b)\w*_authority\b/i.test(text),'unrelated marker read: '+text.slice(0,80));assert.ok(!/FROM\s+(film|film_metadata|catalog_enrichment_scope|canonical_producer_chain|prediction_|published_epg)\w*\b/i.test(text),'unrelated table read: '+text.slice(0,80));}
}
// the digests the GO names are printed verbatim in the runbook and cannot drift from the files
{
 const runbook=fs.readFileSync('docs/runbooks/events-history-import.md','utf8');
 // The operator digest is NOT asserted here: extending the shared operator for a later window (v70, AIR-813) changes it, and this runbook keeps the digest of its own preparation; the window-own pins (manifest, reference, file) must still name verbatim.
 for(const value of [Op.v69ManifestSha256(),Op.v69ReferenceSha256(),Op.V69_MANIFEST[0].sha256,Op.V69_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
 assert.ok(runbook.includes('https://trello.com/c/LJzpZTIT'),'runbook links AIR-794');
}
console.log('d1-migration-window-v69 ok');
