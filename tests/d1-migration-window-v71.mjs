import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-727: the v71 window of the same operator (0072 only, the measured EPG outcome freeze payload carrier of ADR 0244 decision 20; numbered package, admission pending the Controller and the exact owner L3 GO): pinned manifest and reference, read-only status, the exact single-file apply with its outcome-only preflight (payload column/index/trigger presence, the measure gate row, the bounded retained-row sample by rowid and immutable columns), the accepted AIR-873 alternate and nothing broader, online-compatible behaviour (producer inserts and delivery updates around the atomic DDL are not drift) and every failure classification. No quiet proof, no flag attestation and no serving attestation: the file is compatible additive on one existing table. Offline sqlite only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/d1-migration-window-production.mjs';
import {buildV71Reference,driftedMigrationTexts,serialize} from '../scripts/d1-migration-window-reference.mjs';

const NOW=Date.parse('2026-12-09T08:00:00.000Z');
const at=ms=>()=>ms;
const A=(...args)=>['node','op',...args];
const sh=bytes=>createHash('sha256').update(bytes).digest('hex');
const sqliteRun=(file,input)=>{const r=spawnSync('sqlite3',['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+input,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason)+' '+JSON.stringify(error.details||{}).slice(0,500));return error;}assert.fail('expected '+reason);};
const params=(over={})=>({window:'v71',through:72,start:71,manifestSha256:Op.v71ManifestSha256(),operatorSha256:Op.operatorSha256(),...over});
const run=(binding,p=params(),{ctx={track(){}},clock=at(NOW)}={})=>Op.execute('apply',{binding,ctx,params:p,clock});
const status=(file,clock=at(NOW))=>Op.execute('status',{binding:d1Standin(file),clock,params:{window:'v71'}});

const T='2026-12-08T10:00:00.000Z';
const outcomeInsert=(id,run)=>`INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('${id}','${run}',7,'stopped',1,'${T}',0,'pending',0,'${T}','${T}');`;
const OPEN_FILM_PERSON="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const countObjects=file=>Number(sql(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'canonical_producer_outcome%'")[0].n);
// A v71 database shaped like the populated predecessor: the applied outcome table with rows (one already delivered), the gate row at its applied off/1.
const populated=({drift=false,rows=5}={})=>{
 let file;
 if(drift){file=migrated(0);sqliteRun(file,driftedMigrationTexts(undefined,71).map(entry=>entry.text).join('\n'));}
 else file=migrated(71);
 let seed=OPEN_FILM_PERSON;for(let i=0;i<rows;i++)seed+=outcomeInsert('canonical_producer-w'+i+'-g7-stopped','w'+i);
 sqliteRun(file,seed);
 return file;
};
const IMMUTABLE='id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,created_at';
const sample=file=>sql(file,`SELECT rowid AS r,${IMMUTABLE} FROM canonical_producer_outcome ORDER BY rowid`);
const GATE="UPDATE film_metadata_provenance_control SET measure_gate='require', measure_gate_revision=measure_gate_revision+1, revision=revision+1 WHERE id=1;";

{
 assert.deepEqual(Op.V71_MANIFEST.map(item=>item.version),[72]);assert.deepEqual(Op.V71_TARGETS,[72]);
 assert.equal(Op.V71_BASE,71);assert.equal(Op.V71_END,72);
 const item=Op.V71_MANIFEST[0],bytes=fs.readFileSync(item.file);
 assert.equal(item.file,'migrations/0072_canonical_producer_outcome_provenance.sql');
 assert.equal(sh(bytes),item.sha256);
 assert.equal(createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex'),item.blob);
 // the unchanged shared validator admits the file as it is: predecessor guard first, version update last, 5 statements
 assert.equal(Op.stepStatements(item).length,5);
 assert.equal(serialize(buildV71Reference()),fs.readFileSync(Op.V71_REFERENCE_FILE,'utf8'),'the committed reference equals the regenerated one');
 for(const earlier of ['v70','v69','v68','v67'])assert.notEqual(Op.v71ManifestSha256(),Op[earlier+'ManifestSha256']());
 assert.equal(Op.V70_MANIFEST.at(-1).version,71,'the v70 manifest is unchanged and never takes 0072');
 const ref=Op.loadV71Reference();
 assert.equal(ref.at.get(72).get('canonical_producer_outcome_lineage')[0],'index');assert.equal(ref.at.get(71).has('canonical_producer_outcome_lineage'),false);
 assert.equal(ref.at.get(71).size,722,'722 definitions at the predecessor, as read in production');
 assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(Op.V71_REFERENCE_FILE,'utf8')).acceptedAlternates),['canonical_producer_chain']);
 // the staged carrier has moved into the numbered migration: no staged copy remains
 assert.equal(fs.existsSync('migrations/staged/canonical-producer-outcome-provenance.sql'),false);
}

{
 const good=['--target','iptv','--window','v71','--apply','--through','72','--start','71','--confirm','apply','--manifest-sha256',Op.v71ManifestSha256(),'--operator-sha256',Op.operatorSha256()];
 const parsed=Op.parseArgs(A(...good)).params;
 assert.equal(parsed.window,'v71');assert.equal(parsed.through,72);assert.equal(parsed.start,71);
 assert.equal(parsed.quietUntilMs,undefined,'no quiet proof exists in this window');assert.equal(parsed.flagOffUntilMs,undefined);assert.equal(parsed.servingUntilMs,undefined,'no serving attestation exists in this window');
 const swap=(flag,value)=>good.map((entry,index)=>good[index-1]===flag?value:entry);
 for(const through of ['71','73','60'])assert.throws(()=>Op.parseArgs(A(...swap('--through',through))),error=>error.reason==='usage','through '+through);
 for(const start of ['70','72','x'])assert.throws(()=>Op.parseArgs(A(...swap('--start',start))),error=>error.reason==='usage','start '+start);
 assert.throws(()=>Op.parseArgs(A(...good,'--quiet-until','2026-12-09T12:00:00Z')),error=>error.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...good,'--serving-until','2026-12-09T12:00:00Z')),error=>error.reason==='usage','the serving proof belongs to v70 only');
 assert.throws(()=>Op.parseArgs(A(...swap('--confirm','yes'))),error=>error.reason==='confirm');
 assert.throws(()=>Op.parseArgs(A(...good.filter(entry=>entry!=='--migration-sha256'),'--migration-sha256','x')),error=>error.reason==='usage','there is no separate migration-hash flag');
 assert.equal(Op.parseArgs(A('--target','iptv','--window','v71')).params.window,'v71');
 assert.throws(()=>Op.parseArgs(A(...swap('--window','v70'))),error=>error.reason==='usage','the v70 window still requires its own proofs');
 assert.throws(()=>Op.parseArgs(A(...swap('--target','other'))),error=>error.reason==='target_invalid');
}

// status: strictly read-only, counts and codes only, the plan decision, the gate judged off
{
 const file=populated();const before=sql(file,"SELECT type,name FROM sqlite_master ORDER BY name");
 const out=await status(file);
 assert.equal(out.window,'v71');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.schemaVersion,71);
 assert.equal(out.chain.verified,true,JSON.stringify(out.chain));assert.deepEqual(out.chain.acceptedAlternates,[]);assert.equal(out.filesPinned,true);
 assert.equal(out.plan[72].decision,'apply');assert.deepEqual(out.plan[72].remaining,[72]);
 assert.deepEqual(out.facts.gate,{mode:'off',revision:1});
 assert.equal(out.facts.totalRows,5);assert.equal(out.facts.sampleRows,5);assert.equal(out.facts.payloadColumn,0);assert.equal(out.facts.lineageIndex,0);assert.equal(out.facts.immutableTrigger,0);assert.equal(out.inert.ok,true);
 assert.deepEqual(out.treeBeyondManifest,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))>72).sort());
 assert.deepEqual(sql(file,"SELECT type,name FROM sqlite_master ORDER BY name"),before,'status wrote nothing');
 // a v72 database is already at the target, a v70 one is not this window
 const done=migrated(72);const s72=await status(done);assert.equal(s72.chain.verified,true,JSON.stringify(s72.chain));assert.equal(s72.plan[72].decision,'already_at_target');assert.equal(s72.inert.ok,true,JSON.stringify(s72.inert));
 assert.equal(s72.facts.payloadColumn,1);
 const s70=await status(migrated(70));assert.equal(s70.plan[72].decision,'schema_unexpected');
 // an empty outcome table is a valid baseline (no sample)
 const empty=await status(populated({rows:0}));assert.equal(empty.plan[72].decision,'apply');assert.equal(empty.facts.sampleRows,0);
 // a gate that is not off is not this window's baseline (D4 is separate)
 const gated=populated();sqliteRun(gated,GATE);
 const sg=await status(gated);assert.equal(sg.plan[72].decision,'baseline_not_inert');assert.match(sg.plan[72].detail,/gate:not_off/);assert.equal(sg.inert.ok,false);
}

// the exact apply: one atomic batch, the bookmark first, readback; retained rows identical (rowid and every column), payload NULL, gate untouched
{
 const file=populated();const db=d1Standin(file);
 const before={rows:sql(file,'SELECT rowid AS r, * FROM canonical_producer_outcome ORDER BY rowid'),gate:sql(file,'SELECT * FROM film_metadata_provenance_control')};
 assert.equal(countObjects(file),8,'the predecessor carries the 8 objects a pre-#1364 probe requires');
 const marks=[];const ctx={track(){},readBookmark:async()=>({bookmark:'m'+marks.push(1)})};
 const out=await run(db,params(),{ctx});
 assert.equal(out.writes,true);assert.equal(out.writeState,'committed');assert.equal(version(file),72);assert.equal(out.after.chain.verified,true);assert.equal(out.after.inert.ok,true,JSON.stringify(out.after.inert));
 assert.equal(marks.length,1,'one recovery bookmark before the file');assert.deepEqual(Object.keys(ctx.bookmarks),['before72']);
 const after=sql(file,'SELECT rowid AS r, * FROM canonical_producer_outcome ORDER BY rowid');
 assert.deepEqual(after.map(row=>{const copy={...row};delete copy.provenance_json;return copy;}),before.rows,'every retained row identical across the apply (rowid and all pre-existing columns)');
 assert.ok(after.every(row=>row.provenance_json===null),'zero backfill: every historical payload is NULL');
 assert.deepEqual(sql(file,'SELECT * FROM film_metadata_provenance_control'),before.gate,'the measure gate row is untouched');
 assert.equal(countObjects(file),10,'a pre-#1364 serving version reads 10 != 8 outcome objects as invalid: the rollout floor is a #1364-compatible version');
 assert.deepEqual(sql(file,'PRAGMA foreign_key_check'),[],'foreign keys check clean');
 // a second run is refused (the pinned start no longer matches), never a re-apply; nothing is written
 const error=await stop(run(db,params(),{ctx:{track(){}}}),'start_mismatch');assert.equal(error.details.state.schemaVersion,72);assert.equal(version(file),72);
}

// ONLINE compatibility: natural producer inserts and delivery updates between the observations and after the batch are not drift, and the total row count is never compared
{
 const mk=()=>{const file=populated();return {file,db:d1Standin(file)};};
 const wrap=(w,onRead)=>{let reads=0;return {prepare:text=>{const st=w.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;onRead(reads);}return bound.all();},first:()=>bound.first()};}};},batch:s=>w.db.batch(s)};};
 const natural=file=>sqliteRun(file,outcomeInsert('canonical_producer-live-g7-stopped','live')+"UPDATE canonical_producer_outcome SET state='delivered', attempts=1, delivered_at='"+T+"' WHERE id='canonical_producer-w0-g7-stopped';");
 // 1. between the first read and the final reread (an append and a delivery of a RETAINED row)
 const a=mk();const outA=await run(wrap(a,reads=>{if(reads===2)natural(a.file);}));
 assert.equal(outA.writeState,'committed');assert.equal(version(a.file),72);assert.equal(outA.after.facts.totalRows,6,'the concurrent append is a reported fact, not drift');
 // 2. between the batch and the readback
 const b=mk();
 const outB=await run({prepare:text=>b.db.prepare(text),async batch(statements){await b.db.batch(statements);natural(b.file);}});
 assert.equal(outB.writeState,'committed');assert.equal(version(b.file),72);assert.equal(outB.after.inert.ok,true,JSON.stringify(outB.after.inert));
 // 3. a new row appended after the apply may carry a payload: only the retained sample must read NULL
 sqliteRun(b.file,"UPDATE canonical_producer_outcome SET provenance_json=provenance_json WHERE 0;");
 // 4. the window never reads unrelated tables: no query names them
 const c=mk();const seen=[];
 await run({prepare:text=>{seen.push(String(text));return c.db.prepare(text);},batch:s=>c.db.batch(s)});
 for(const text of seen.filter(entry=>/^\s*SELECT/i.test(entry))){
  assert.ok(!/FROM\s+(?!film_metadata_provenance_control\b)(film|catalog_enrichment|enrichment_signal|event_|prediction_|published_epg|canonical_write_receipt)\w*\b/i.test(text),'unrelated table read: '+text.slice(0,100));
  assert.ok(!/FROM\s+\w*_authority\b/i.test(text),'an authority marker is read: '+text.slice(0,100));
 }
}

// a change of a RETAINED row between the observations is an intervening write, and a sample that moves at readback is unknown. The immutability and no-delete triggers make such a change impossible on the real table (and dropping them would change the chain), so the sample read itself is intercepted: from the Nth read of the sample digest on, one retained row reads differently.
{
 const mk=()=>{const file=populated();return {file,db:d1Standin(file)};};
 const intercept=(w,fromRead,{after=null}={})=>{let reads=0;return {prepare:text=>{const st=w.db.prepare(text);const isSample=String(text).includes('SELECT rowid AS _rowid');return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){const rows=await bound.all();if(!isSample)return rows;reads++;if(reads<fromRead)return rows;const list=Array.isArray(rows)?rows:rows.results;const changed=list.map((row,index)=>index===0?{...row,at:'1999-01-01T00:00:00.000Z'}:row);return Array.isArray(rows)?changed:{...rows,results:changed};},first:()=>bound.first()};}};},batch:async statements=>{await w.db.batch(statements);if(after)after();}};};
 const racing=mk();
 await stop(run(intercept(racing,2)),'intervening_write');assert.equal(version(racing.file),71,'nothing sent');
 const odd=mk();
 const e=await stop(run(intercept(odd,3)),'write_uncertain');
 assert.equal(e.details.reason,'readback_mismatch');assert.ok(e.details.problems.includes('sample_digest'));
}

// the accepted AIR-873 alternate (the drifted canonical_producer_chain) is accepted at v71 and v72, and only that
{
 const file=populated({drift:true});
 const out=await run(d1Standin(file));
 assert.deepEqual(out.after.chain.acceptedAlternates,['table:canonical_producer_chain']);assert.equal(version(file),72);
 const wrong=populated();sqliteRun(wrong,"CREATE INDEX stray_v71 ON film(updated_at);");
 const sw=await status(wrong);assert.equal(sw.chain.verified,false);assert.equal(sw.plan[72].decision,'predecessor_unverified','another difference is never accepted');
 const f2=populated({drift:true});const state={schemaVersion:71,master:sql(f2,"SELECT type,name,tbl_name AS tbl,sql FROM sqlite_master WHERE type IN ('table','index','trigger','view')")};
 const none=Op.chainReportV71(state,{alternateDecision:null});assert.equal(none.verified,false);assert.deepEqual(none.knownAlternateUnapproved,['table:canonical_producer_chain']);
}

// refusals before any write
{
 const stopped=async(mutate,reason,{p=params(),clock,v=71}={})=>{const file=populated();if(mutate)mutate(file);const before=sql(file,"SELECT name FROM sqlite_master ORDER BY name");await stop(run(d1Standin(file),p,{clock}),reason);assert.equal(version(file),v);assert.deepEqual(sql(file,"SELECT name FROM sqlite_master ORDER BY name"),before,'nothing written: '+reason);};
 await stopped(file=>sqliteRun(file,GATE),'baseline_not_inert');
 await stopped(null,'manifest_sha256_mismatch',{p:params({manifestSha256:'0'.repeat(64)})});
 await stopped(null,'operator_sha256_mismatch',{p:params({operatorSha256:'0'.repeat(64)})});
 await stopped(null,'start_mismatch',{p:params({start:72})});
 await stopped(null,'target_invalid',{p:params({through:71})});
 await stopped(file=>sqliteRun(file,"CREATE INDEX stray_v71 ON film(updated_at);"),'predecessor_unverified');
 // a partial schema (the lineage index exists before the file) is refused as such, never completed by hand
 await stopped(file=>sqliteRun(file,'CREATE INDEX canonical_producer_outcome_lineage ON canonical_producer_outcome (programme_run_id, input_generation, at, id);'),'partial_schema');
 await stopped(file=>sqliteRun(file,"DROP TRIGGER schema_contract_no_downgrade; UPDATE schema_contract SET version=70 WHERE id=1"),'schema_unexpected',{v:70});
}

// failures of the one atomic batch: a proven rejection that leaves the before-state is "not applied"; anything else is unknown; nothing is retried or restored
{
 const mk=()=>{const file=populated();return {file,db:d1Standin(file)};};
 const w=mk();
 const atomic={prepare:text=>w.db.prepare(text),async batch(statements){try{await w.db.batch([...statements,w.db.prepare("INSERT INTO schema_contract (id, version, note) VALUES (0,0,'x')").bind()]);}catch(error){throw new D1Error('statement',String(error.message||error));}}};
 const error=await stop(run(atomic),'statement_failed');
 assert.equal(error.details.fileOutcome,'not_applied');assert.equal(version(w.file),71);
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM pragma_table_info('canonical_producer_outcome') WHERE name='provenance_json'")[0].n,0,'the failed batch left no column');
 assert.equal(sql(w.file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='canonical_producer_outcome_lineage'")[0].n,0,'the failed batch left no index');
 // the same batch that DID commit but whose response is lost is unknown, never retried
 const lost=mk();let sent=0;
 const e2=await stop(run({prepare:text=>lost.db.prepare(text),async batch(statements){sent++;await lost.db.batch(statements);throw new Error('lost');}}),'write_uncertain');
 assert.equal(e2.details.fileOutcome,'unknown');assert.equal(sent,1,'one send, no retry');assert.equal(version(lost.file),72);
 // a batch that commits but is read back with the gate changed is unknown (readback mismatch)
 const odd=mk();
 const e3=await stop(run({prepare:text=>odd.db.prepare(text),async batch(statements){await odd.db.batch(statements);sqliteRun(odd.file,GATE);}}),'write_uncertain');
 assert.equal(e3.details.reason,'readback_mismatch');assert.ok(e3.details.problems.includes('gate'));
 // a slow preflight (the observation older than 60 s at the send) is stale, not sent
 const slow=mk();let jumped=false;
 await stop(run(slow.db,params(),{clock:()=>NOW+(jumped?61000:0),ctx:{track(){},readBookmark:async()=>{jumped=true;return {bookmark:'m'};}}}),'preflight_stale');assert.equal(version(slow.file),71);
 // a gate flip between the first read and the final reread stops before the batch
 const racing=mk();let reads=0;
 const binding={prepare:text=>{const st=racing.db.prepare(text);return {bind:(...args)=>{const bound=st.bind(...args);return {...bound,async all(){if(String(text).includes('FROM schema_contract ORDER BY')){reads++;if(reads===2)sqliteRun(racing.file,GATE);}return bound.all();},first:()=>bound.first()};}};},batch:s=>racing.db.batch(s)};
 await stop(run(binding),'baseline_not_inert');assert.equal(version(racing.file),71);
}

// the pins the GO names are printed verbatim in the runbook and cannot drift from the files
{
 const runbook=fs.readFileSync('docs/runbooks/canonical-producer-outcome-provenance-apply.md','utf8');
 // The operator digest is NOT asserted here: extending the shared operator for a later window changes it; the window-own pins (manifest, reference, file) must still be named verbatim.
 for(const value of [Op.v71ManifestSha256(),Op.v71ReferenceSha256(),Op.V71_MANIFEST[0].sha256,Op.V71_MANIFEST[0].blob])assert.ok(runbook.includes(value),'runbook names '+value);
 assert.ok(runbook.includes('https://trello.com/c/Cm3N2hHa'),'runbook links AIR-727');
}
console.log('d1-migration-window-v71 ok');
