import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-814 (D6 preparation, ADR 0244 decisions 8 and 9): the thin production operator of the universal flag flip
// and the catch-up open (scripts/catalog-enrichment-universal-production.mjs) plus the `setUniversalEnabled` CAS
// of src/catalog-enrichment-store.js. Offline only: a sqlite D1 stand-in over the real migration chain (through
// 0071), synthetic Films, no production database, no network, no credential. The catch-up PASS semantics stay
// proven by tests/catalog-enrichment-universal.mjs; this file proves the operator boundary: exact arguments,
// the digest pin, flag CAS outcomes (applied/noop/rejected/uncertain shapes), the ADR order enforced at the
// open-catchup boundary, and the status readback the runbook's before/after tables are judged from.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/catalog-enrichment-universal-production.mjs';
import * as S from '../src/catalog-enrichment-store.js';

const AT='2026-12-08T10:00:00.000Z',NOW=Date.parse(AT);
const GO='https://trello.com/c/qW7SvUlp#comment-d6-go';
const SHA=Op.operatorSha256();
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
const oneRow=(file,text)=>rows(file,text)[0]||null;
const pad=n=>String(n).padStart(4,'0');
function world({controlState='active',films=3}={}){
 const file=migrated(71);// pinned through 0071: the operator proof targets v71 and a later numbered file (0072, AIR-727) guards version 71
 sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'${controlState}',1,2,'${AT}','seed');`);
 for(let i=0;i<films;i++)sql(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:u${pad(i)}',2,NULL,'U${i}','${AT}');`);
 return {file,db:d1Standin(file)};
}
const A=(...a)=>['node','x',...a];
const noFetch=async()=>{throw new Error('network forbidden in offline proof');};
const run=async(db,command,predecessor='absent')=>Op.runCatalogEnrichmentUniversalProduction({argv:A(`--${command}`,'--target','iptv','--by','operator:AIR-814','--go',GO,'--confirm',command,'--operator-sha256',SHA,...(command==='open-catchup'?['--predecessor',predecessor]:[])),fetchImpl:noFetch,now:()=>NOW,deps:{binding:db}});
const status=async(db)=>Op.execute('status',{binding:db,now:()=>NOW,ctx:{}});

// ===== 1. arguments =====
{
 const full=['--enable','--target','iptv','--by','operator:AIR-814','--go',GO,'--confirm','enable','--operator-sha256',SHA];
 const without=(...names)=>{const out=[...full];for(const n of names){const i=out.indexOf(n);out.splice(i,2);}return out;};
 assert.deepEqual(Op.parseArgs(A()).report,{configured:false,writes:false,writeState:'none'});
 assert.throws(()=>Op.parseArgs(A('--enable')),e=>e.reason==='target_required');
 assert.throws(()=>Op.parseArgs(A('--status','--target','other')),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(A(...without('--confirm'))),e=>e.reason==='confirm');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x==='enable'?'disable':x))),e=>e.reason==='confirm','the confirmation word is the command itself');
 assert.throws(()=>Op.parseArgs(A(...without('--go'))),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x===GO?'owner said yes':x))),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x===GO?'http://trello.com/c/qW7SvUlp#x':x))),e=>e.reason==='go_reference_required','HTTPS only');
 assert.throws(()=>Op.parseArgs(A(...without('--by'))),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...full,'--sha256','x')),e=>e.reason==='usage','no unknown option');
 assert.throws(()=>Op.parseArgs(A(...full,'--by','operator:again')),e=>e.reason==='usage','no repeated option');
 assert.throws(()=>Op.parseArgs(A('--status','--enable',...full.slice(1))),e=>e.reason==='usage','one command only');
 assert.throws(()=>Op.parseArgs(A('--status','--target','iptv','--by','operator:AIR-814')),e=>e.reason==='usage','status takes only the target');
 assert.throws(()=>Op.parseArgs(A('--open-catchup','--target','iptv','--by','operator:AIR-814','--go',GO,'--confirm','open-catchup','--operator-sha256',SHA.slice(0,63),'--predecessor','absent')),e=>e.reason==='usage','the digest is 64 hex');
 const open=['--open-catchup','--target','iptv','--by','operator:AIR-814','--go',GO,'--confirm','open-catchup','--operator-sha256',SHA];
 assert.throws(()=>Op.parseArgs(A(...open)),e=>e.reason==='predecessor_required','GO-B binds the observed predecessor');
 assert.throws(()=>Op.parseArgs(A(...open,'--predecessor','closed:1')),e=>e.reason==='predecessor_required');
 assert.deepEqual(Op.parseArgs(A(...open,'--predecessor','closed:2:7')).params.predecessor,'closed:2:7');
 assert.throws(()=>Op.parseArgs(A(...full,'--predecessor','absent')),e=>e.reason==='usage','only open-catchup takes a predecessor');
 assert.deepEqual(Op.parseArgs(A(...full)),{command:'enable',params:{by:'operator:AIR-814',go:GO,operatorSha256:SHA}});
 assert.deepEqual(Op.parseArgs(A('--status','--target','iptv')),{command:'status',params:{}});
 assert.deepEqual(Op.PINNED_FILES,['scripts/catalog-enrichment-universal-production.mjs','src/catalog-enrichment-store.js']);
 assert.match(SHA,/^[0-9a-f]{64}$/);
 const r=spawnSync(process.execPath,['scripts/catalog-enrichment-universal-production.mjs'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(r.status,0,r.stderr);
 assert.deepEqual(JSON.parse(String(r.stdout).trim()),{configured:false,writes:false,writeState:'none'});
}

// ===== 2. status, then enable (applied, then noop), stale revision, disable =====
{
 const {file,db}=world();
 const before=status(db);
 const st=await before;
 assert.equal(st.decision,'ready',JSON.stringify(st.problems));
 assert.equal(st.schemaVersion,71);
 assert.deepEqual([st.universal.schema,st.universal.enabled,st.universal.state],['present',false,'active']);
 assert.equal(st.catchup.state,'absent');
 assert.equal(st.residual.unavailable,undefined);
 assert.equal(st.films,3);
 assert.equal(st.residual.noFilmRow,3,'every seeded Film lacks its film state row before the pass');
 assert.equal(st.presentPending,3,'the 0071 trigger armed one present signal per Film insert');
 assert.equal(st.writes,false);

 const wrong=await Op.execute('enable',{binding:db,now:()=>NOW,ctx:{},params:{by:'operator:AIR-814',go:GO,operatorSha256:'0'.repeat(64)}}).catch(e=>e);
 assert.equal(wrong.reason,'operator_digest_mismatch','the digest pin refuses before any read of the write path');

 const en=await run(db,'enable');
 assert.equal(en.exit,0,JSON.stringify(en.result));
 assert.equal(en.result.outcome,'applied');
 assert.equal(en.result.writes,true);
 let row=oneRow(file,'SELECT universal_enabled,generation,revision,updated_by FROM catalog_enrichment_control WHERE id=1');
 assert.deepEqual([row.universal_enabled,row.generation,row.revision],[1,2,3],'the flip bumps generation and revision exactly once (the 0047 trigger shape)');
 assert.equal(row.updated_by,`operator:AIR-814 go:${GO}`);

 const again=await run(db,'enable');
 assert.equal(again.exit,0);
 assert.equal(again.result.outcome,'noop');
 assert.equal(again.result.writes,false);
 row=oneRow(file,'SELECT generation,revision FROM catalog_enrichment_control WHERE id=1');
 assert.deepEqual([row.generation,row.revision],[2,3],'a noop enable changes nothing');

 const stale=await S.setUniversalEnabled(db,{enabled:false,expectedRevision:2,by:'operator:AIR-814',at:AT});
 assert.deepEqual([stale.outcome,stale.reason],['rejected','revision_moved']);
 row=oneRow(file,'SELECT universal_enabled,revision FROM catalog_enrichment_control WHERE id=1');
 assert.deepEqual([row.universal_enabled,row.revision],[1,3],'a stale revision writes nothing');

 const dis=await run(db,'disable');
 assert.equal(dis.exit,0,JSON.stringify(dis.result));
 assert.equal(dis.result.outcome,'applied');
 row=oneRow(file,'SELECT universal_enabled,generation,revision FROM catalog_enrichment_control WHERE id=1');
 assert.deepEqual([row.universal_enabled,row.generation,row.revision],[0,3,4]);
 const stOff=await status(db);
 assert.equal(stOff.universal.enabled,false);
 assert.equal(stOff.decision,'ready');
}

// ===== 3. ADR order at the operator boundary: open-catchup refuses while the flag is off =====
{
 const {file,db}=world();
 const refused=await run(db,'open-catchup');
 assert.equal(refused.exit,3);
 assert.equal(refused.result.outcome,'flag_off');
 assert.equal(oneRow(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup').n,0,'no catch-up row was created under the flag-off refusal');

 assert.equal((await run(db,'enable')).result.outcome,'applied');
 const opened=await run(db,'open-catchup');
 assert.equal(opened.exit,0,JSON.stringify(opened.result));
 assert.equal(opened.result.outcome,'opened');
 assert.equal(opened.result.writes,true);
 const cu=oneRow(file,'SELECT cursor,pass,trigger_witness_at,pass_started_at,closed_at,revision FROM catalog_enrichment_catchup WHERE id=1');
 assert.deepEqual([cu.cursor,cu.pass,cu.closed_at],[ '',1,null]);
 assert.equal(cu.trigger_witness_at,cu.pass_started_at,'the witness is taken in the open statement: the 0071 trigger was active before the pass');

 const again=await run(db,'open-catchup');
 assert.equal(again.exit,0);
 assert.equal(again.result.outcome,'already_applied','the approved first opening already exists (open or progressed)');
 assert.equal(again.result.writes,false);

 const st=await status(db);
 assert.equal(st.decision,'catchup_open');
 assert.equal(st.catchup.state,'open');
}

// ===== 4. the pass advances under the drain's lease and cannot close over un-planned Films =====
{
 const {file,db}=world({films:5});
 await run(db,'enable');
 await run(db,'open-catchup');
 const lease=await S.acquireLease(db,{leaseId:'d6-test-lease-1',now:AT});
 assert.equal(lease.acquired,true);
 const control=await S.readControl(db);
 const page=await S.catchupStep(db,{generation:control.generation,leaseId:lease.leaseId,now:AT,window:2});
 assert.equal(page.progress,true);
 assert.equal(page.state,'open');
 assert.equal(page.films,2);
 const after=await S.readCatchup(db);
 assert.equal(after.cursor,page.cursor);
 assert.equal(after.state,'open');
 const residual=await S.catchupResidual(db);
 assert.ok(residual.marked>=2,'seeded Films still carry the check_anchors marker: the pass cannot close before the drain plans them');
 assert.equal(oneRow(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_state').n,2);
 // flag cleared mid-pass: the guard stops every further page without moving the cursor
 await S.setUniversalEnabled(db,{enabled:false,expectedRevision:control.revision,by:'operator:AIR-814',at:AT});
 const stopped=await S.catchupStep(db,{generation:control.generation+1,leaseId:lease.leaseId,now:AT,window:2});
 assert.equal(stopped.progress,false,'with the flag off the page guard writes nothing');
 assert.equal((await S.readCatchup(db)).cursor,page.cursor,'the cursor stands where the rollback left it (resume re-reads it)');
 await S.releaseLease(db,{leaseId:lease.leaseId,now:AT});
}

// ===== 5. paused control: raw vs effective flag, enable under a pause is not a success, disable proves raw=0 =====
{
 const {file,db}=world();
 await run(db,'enable');
 const paused=await S.pauseControl(db,{expectedRevision:3,by:'operator:AIR-814',at:AT});
 assert.equal(paused.outcome,'applied');
 const st=await status(db);
 assert.deepEqual([st.storedFlag,st.effectiveFlag],[1,false],'stored on, effective off while paused');
 assert.equal(st.decision,'blocked');
 assert.ok(st.problems.includes('flag_stored_on_control_not_active'));
 const en=await run(db,'enable');
 assert.equal(en.exit,3,'a paused control with the stored flag on is not an operational enable');
 assert.deepEqual([en.result.outcome,en.result.reason,en.result.writes],['rejected','control_not_active',false]);
 const dis=await run(db,'disable');
 assert.equal(dis.exit,0,JSON.stringify(dis.result));
 assert.equal(dis.result.outcome,'applied','clearing the flag while paused is the rollback and stays available');
 assert.equal(dis.result.stored,0,'the rollback proves the RAW flag, not merely effective=false');
 assert.equal(oneRow(file,'SELECT universal_enabled FROM catalog_enrichment_control WHERE id=1').universal_enabled,0);
 const en2=await run(db,'enable');
 assert.equal(en2.exit,3);
 assert.equal(en2.result.reason,'control_not_active','enabling under a pause stores no unapproved promise');
 assert.equal(oneRow(file,'SELECT universal_enabled FROM catalog_enrichment_control WHERE id=1').universal_enabled,0);
}

// ===== 5b. P1.1: a committed flip whose readback fails or whose control moves on is uncertain, never rejected/no-writes =====
{
 const {file,db:_}=world();
 let broken=false;
 const lost=d1Standin(file,{onQuery:async text=>{if(broken&&/SELECT state,generation,revision,updated_by,universal_enabled FROM/.test(text))throw new Error('D1 read unavailable');}});
 const wrapped={...lost,async batch(statements){const out=await lost.batch(statements);broken=true;return out;}};
 const r=await S.setUniversalEnabled(wrapped,{enabled:true,expectedRevision:2,by:'operator:AIR-814',at:AT});
 assert.equal(r.outcome,'uncertain','the write was sent, its readback failed');
 assert.equal(oneRow(file,'SELECT universal_enabled FROM catalog_enrichment_control WHERE id=1').universal_enabled,1,'the write did commit');
 assert.deepEqual(Op.judge('enable',r,true),{exit:3,writeState:'unknown',writes:null});
}
{
 const {file}=world();
 let armed=false;
 const standin=d1Standin(file,{onQuery:async text=>{if(armed&&/SELECT state,generation,revision,updated_by,universal_enabled FROM/.test(text)){armed=false;sql(file,`UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1,updated_by='intervening' WHERE id=1;`);}}});
 const wrapped={...standin,async batch(statements){const out=await standin.batch(statements);armed=true;return out;}};
 const r=await S.setUniversalEnabled(wrapped,{enabled:true,expectedRevision:2,by:'operator:AIR-814',at:AT});
 assert.equal(r.outcome,'uncertain','an intervening pause after the committed enable is not an exact +1 proof and not a refusal');
}
{
 // a proven no-effect refusal is rejected: the stale revision loses the CAS inside the statement
 const {file}=world();
 const standin=d1Standin(file,{onBatch:async()=>{sql(file,`UPDATE catalog_enrichment_control SET generation=generation+1,revision=revision+1,updated_by='intervening' WHERE id=1;`);}});
 const r=await S.setUniversalEnabled(standin,{enabled:true,expectedRevision:2,by:'operator:AIR-814',at:AT});
 assert.equal(r.outcome,'uncertain','the row moved (an intervening update): neither applied nor a proven no-effect refusal');
 const {file:f2}=world();
 const none=d1Standin(f2,{onBatch:async()=>{sql(f2,`UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1 WHERE id=1;`);}});
 const lostRace=await S.setUniversalEnabled(none,{enabled:true,expectedRevision:2,by:'operator:AIR-814',at:AT});
 assert.equal(lostRace.outcome,'uncertain','another writer set the flag first: the row moved, not our proven flip');
}

// ===== 5c. P1.2: GO-B is atomic with the flag, bound to its predecessor, and replay-safe =====
{
 // flag cleared between the read and the open batch: the open statement itself refuses, nothing is created
 const {file}=world();
 await S.setUniversalEnabled(d1Standin(file),{enabled:true,expectedRevision:2,by:'operator:AIR-814',at:AT});
 const racing=d1Standin(file,{onBatch:async()=>{sql(file,`UPDATE catalog_enrichment_control SET universal_enabled=0,generation=generation+1,revision=revision+1 WHERE id=1;`);}});
 const raced=await S.openCatchup(racing,{now:AT,predecessor:{state:'absent'}});
 assert.deepEqual([raced.outcome,raced.reason],['rejected','not_opened_flag_or_control']);
 assert.equal(oneRow(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup').n,0,'no pass under a cleared flag');
 // a paused control refuses the open statement too
 sql(file,`UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1 WHERE id=1;`);
 const pausing=d1Standin(file,{onBatch:async()=>{sql(file,`UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1 WHERE id=1;`);}});
 assert.equal((await S.openCatchup(pausing,{now:AT,predecessor:{state:'absent'}})).outcome,'rejected');
 assert.equal(oneRow(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup').n,0);
}
{
 // the pass closes naturally between the open commit and its readback: still the approved opening, not a failure
 const {file,db}=world();
 await run(db,'enable');
 let armed=false;
 const standin=d1Standin(file,{onQuery:async text=>{if(armed&&/FROM catalog_enrichment_catchup WHERE id=1/.test(text)){armed=false;sql(file,`UPDATE catalog_enrichment_catchup SET cursor='film:u0002',closed_at='${AT}',last_residual=0,revision=revision+1 WHERE id=1;`);}}});
 const wrapped={...standin,async batch(statements){const out=await standin.batch(statements);armed=true;return out;}};
 const r=await S.openCatchup(wrapped,{now:AT,predecessor:{state:'absent'}});
 assert.equal(r.outcome,'opened','natural progress/closure after the commit is evidence of the opening');
 assert.equal(Op.judge('open-catchup',r,true).writes,true);
}
{
 // replay of the same approved opening after closure writes nothing; a deliberate reopen is bound to the exact closed pass
 const {file,db}=world();
 await run(db,'enable');
 assert.equal((await run(db,'open-catchup','absent')).result.outcome,'opened');
 sql(file,`UPDATE catalog_enrichment_catchup SET closed_at='${AT}',last_residual=0,revision=revision+1 WHERE id=1;`);
 const replay=await run(db,'open-catchup','absent');
 assert.deepEqual([replay.exit,replay.result.outcome,replay.result.writes],[0,'already_applied',false],'the approved first opening already happened: no second pass');
 assert.equal(oneRow(file,'SELECT pass FROM catalog_enrichment_catchup WHERE id=1').pass,1);
 const wrongRev=await run(db,'open-catchup','closed:1:99');
 assert.deepEqual([wrongRev.exit,wrongRev.result.outcome],[3,'predecessor_mismatch']);
 const rev=oneRow(file,'SELECT revision FROM catalog_enrichment_catchup WHERE id=1').revision;
 const reopen=await run(db,'open-catchup',`closed:1:${rev}`);
 assert.deepEqual([reopen.exit,reopen.result.outcome],[0,'reopened']);
 assert.equal(oneRow(file,'SELECT pass FROM catalog_enrichment_catchup WHERE id=1').pass,2);
 sql(file,`UPDATE catalog_enrichment_catchup SET closed_at='${AT}',last_residual=0,revision=revision+1 WHERE id=1;`);
 const again=await run(db,'open-catchup',`closed:1:${rev}`);
 assert.deepEqual([again.exit,again.result.outcome,again.result.writes],[0,'already_applied',false],'replaying the same approved reopen after its pass closed opens no third pass');
 assert.equal(oneRow(file,'SELECT pass FROM catalog_enrichment_catchup WHERE id=1').pass,2);
 const st=await status(db);
 assert.match(st.predecessor,/^closed:2:\d+$/,'status prints the predecessor the next GO binds to');
}
{
 // fail closed on an unreadable capability: the operator never falls through to the write path
 const {file}=world();
 const down=d1Standin(file,{onQuery:async text=>{if(/pragma_table_info\('catalog_enrichment_control'\)/.test(text))throw new Error('D1 read unavailable');}});
 const r=await Op.runCatalogEnrichmentUniversalProduction({argv:A('--open-catchup','--target','iptv','--by','operator:AIR-814','--go',GO,'--confirm','open-catchup','--operator-sha256',SHA,'--predecessor','absent'),fetchImpl:noFetch,now:()=>NOW,deps:{binding:down}});
 assert.equal(r.exit,3);
 assert.equal(r.result.outcome,'rejected');
 assert.equal(oneRow(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup').n,0);
}

// ===== 6. judge table =====
{
 assert.deepEqual(Op.judge('enable',{outcome:'applied'}),{exit:0,writeState:'committed',writes:true});
 assert.deepEqual(Op.judge('disable',{outcome:'noop'}),{exit:0,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('enable',{outcome:'uncertain'}),{exit:3,writeState:'unknown',writes:null});
 assert.deepEqual(Op.judge('enable',{outcome:'rejected'}),{exit:3,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'reopened'}),{exit:0,writeState:'committed',writes:true});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'already_open'}),{exit:0,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'already_applied'}),{exit:0,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'uncertain'}),{exit:3,writeState:'unknown',writes:null});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'already_applied'},true),{exit:3,writeState:'unknown',writes:null},'a no-write verdict that contradicts a sent batch is never a safe retry');
 assert.deepEqual(Op.judge('enable',{outcome:'rejected'},true),{exit:3,writeState:'none',writes:false},'a rejection proven by an unchanged readback stays rejected');
 assert.deepEqual(Op.judge('open-catchup',{outcome:'flag_off'}),{exit:3,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'schema_missing'}),{exit:3,writeState:'none',writes:false});
}

console.log('catalog-enrichment-universal-production: ok');
