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
 const file=migrated();
 sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'${controlState}',1,2,'${AT}','seed');`);
 for(let i=0;i<films;i++)sql(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:u${pad(i)}',2,NULL,'U${i}','${AT}');`);
 return {file,db:d1Standin(file)};
}
const A=(...a)=>['node','x',...a];
const noFetch=async()=>{throw new Error('network forbidden in offline proof');};
const run=async(db,command)=>Op.runCatalogEnrichmentUniversalProduction({argv:A(`--${command}`,'--target','iptv','--by','operator:AIR-814','--go',GO,'--confirm',command,'--operator-sha256',SHA),fetchImpl:noFetch,now:()=>NOW,deps:{binding:db}});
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
 assert.throws(()=>Op.parseArgs(A('--open-catchup','--target','iptv','--by','operator:AIR-814','--go',GO,'--confirm','open-catchup','--operator-sha256',SHA.slice(0,63))),e=>e.reason==='usage','the digest is 64 hex');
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
 assert.equal(again.result.outcome,'already_open');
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

// ===== 5. paused control: enable refuses, disable (rollback) still applies =====
{
 const {file,db}=world();
 await run(db,'enable');
 const paused=await S.pauseControl(db,{expectedRevision:3,by:'operator:AIR-814',at:AT});
 assert.equal(paused.outcome,'applied');
 const en=await run(db,'enable');
 assert.equal(en.result.outcome,'noop','the flag is already on: a noop is reported before the active-control requirement');
 const dis=await run(db,'disable');
 assert.equal(dis.exit,0,JSON.stringify(dis.result));
 assert.equal(dis.result.outcome,'applied','clearing the flag while paused is the rollback and stays available');
 assert.equal(oneRow(file,'SELECT universal_enabled FROM catalog_enrichment_control WHERE id=1').universal_enabled,0);
 const en2=await run(db,'enable');
 assert.equal(en2.exit,3);
 assert.equal(en2.result.outcome,'rejected');
 assert.equal(en2.result.reason,'control_not_active','enabling under a pause stores no unapproved promise');
}

// ===== 6. judge table =====
{
 assert.deepEqual(Op.judge('enable',{outcome:'applied'}),{exit:0,writeState:'committed',writes:true});
 assert.deepEqual(Op.judge('disable',{outcome:'noop'}),{exit:0,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('enable',{outcome:'uncertain'}),{exit:3,writeState:'unknown',writes:null});
 assert.deepEqual(Op.judge('enable',{outcome:'rejected'}),{exit:3,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'reopened'}),{exit:0,writeState:'committed',writes:true});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'already_open'}),{exit:0,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'flag_off'}),{exit:3,writeState:'none',writes:false});
 assert.deepEqual(Op.judge('open-catchup',{outcome:'schema_missing'}),{exit:3,writeState:'none',writes:false});
}

console.log('catalog-enrichment-universal-production: ok');
