import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-727 (ADR 0244 node D3): the measured receipt WRITER, exact settle and receipt-derived reports, on the real migration
// chain through the sqlite3-CLI D1 stand-in. Offline only: no Worker, R2, D1 or Cloudflare access, nothing applied, the
// measure gate stays `off` unless a section flips it on its scratch copy. Covered: final-plan counters in the applied tail
// for every scoped origin (EPG chain/retry attribution, C1 lease generation with and without the column, metadata_sync,
// dictionary unattributed), mode off -> unmeasured, the measured zero vector, the mode/revision fence under a race, the
// legacy byte-for-byte path on a pre-0063 schema, film_sync_state outside the scope under `require`, the exact settle
// through both reconcile paths (and its capability fallback), disjoint EPG lineage freezes with late residual and replay
// stability, the C1 episode seal freeze with late receipts, lifetime buckets (unknown is not zero) and the Admin view,
// plus EXPLAIN cost evidence for the three report reads.
import assert from 'node:assert/strict';
import {createGateReuse} from '../src/film-person-authority.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {migratedEpisodeD1} from './catalog-enrichment-episode-lib.mjs';
import {makeBucket} from './ratings-harness.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const {applyFilmFacts,producerRequestId,filmFactsDigest}=await load('canonical-producer-adapters.js');
const {writeFilmFacts,setFilmMembership}=await load('canonical-film-writers.js');
const {receiptedWrite,reconcileReceipts,defineOperation,operationRegistry}=await load('canonical-receipts.js');
const M=await load('canonical-receipt-measure.js');
const {applyFilmMetadata,applyFilmSyncState}=await load('canonical-metadata-sync-producer.js');
const U=await load('catalog-enrichment-units.js');
const E=await load('catalog-enrichment-episode-d1.js');
const {mutateFilm}=await load('canonical-mutations.js');
const CH=await load('canonical-producer-chain.js');
const EV=await load('canonical-producer-events.js');
const {runProducerWorkflow}=await load('canonical-producer-workflow.js');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-d3-measure-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const sqlOf=names=>names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const chainFiles=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
const templatePre63=path.join(root,'template-pre63.sqlite');
// AIR-727 (review P1.4): the payload proof (§8/§13) runs on an explicitly PINNED v71 predecessor fixture plus the numbered 0072 file — the file
// guards complete v71 -> 72 (the admitted number re-pins to the then-actual predecessor at Controller admission and the fixture stays pinned to
// the predecessor). Ordinary writer sections keep the actual chain head template above, which now includes 0072.
const template71=path.join(root,'template-v71.sqlite');
assert.equal(sqlite(template,sqlOf(chainFiles)).status,0,'the real chain applies');
assert.equal(sqlite(templatePre63,sqlOf(chainFiles.filter(name=>name<'0063_receipt_effect_measurement.sql'))).status,0,'the pre-0063 prefix applies');
assert.equal(sqlite(template71,sqlOf(chainFiles.filter(name=>name<='0071_catalog_enrichment_universal.sql'))).status,0,'the pinned v71 predecessor applies');
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
sqlite(templatePre63,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
sqlite(template71,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function world(source=template){
 const file=path.join(root,'db-'+(n++)+'.sqlite');
 fs.copyFileSync(source,file);
 assert.equal(sqlite(file,VERIFY).status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 return file;
}
// AIR-916: GATE_REUSE=1 runs the whole suite with the drain's operation scope on every env (see film-enrichment-d3-measured-writer-scoped.mjs).
const scope=()=>process.env.GATE_REUSE==='1'?{gateReuse:createGateReuse()}:{};
const envOf=(file,options)=>({DB:d1Standin(file,options),...scope()});
const run=file=>({DB:d1Standin(file),...scope()});
const setMode=(file,mode)=>assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='"+mode+"',revision=revision+1 WHERE id=1").status,0);
const setGate=(file,gate)=>assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET measure_gate='"+gate+"',measure_gate_revision=measure_gate_revision+1,revision=revision+1 WHERE id=1").status,0);
const control=file=>rows(file,'SELECT mode,revision,measure_gate AS gate,measure_gate_revision AS gateRevision FROM film_metadata_provenance_control WHERE id=1')[0];
const receipt=file=>requestId=>rows(file,'SELECT state,attempts,planned_revision,applied_revision,error_class,measure_state,measure_reason,measure_mode,measure_control_revision,measure_run_key,measure_gen FROM canonical_write_receipt WHERE request_id='+sqlString(requestId))[0];
const sqlString=value=>"'"+String(value).replace(/'/g,"''")+"'";
const countersOf=file=>requestId=>{const row=rows(file,'SELECT '+M.COUNTER_COLUMNS.join(',')+' FROM canonical_write_receipt WHERE request_id='+sqlString(requestId))[0];return row?M.COUNTER_COLUMNS.map(c=>row[c]):null;};
const T='2026-12-05T10:00:00.000Z';
const seedFilm=(file,...ids)=>{for(const id of ids)assert.equal(sqlite(file,"INSERT OR IGNORE INTO film (id,contract_version,updated_at) VALUES ("+sqlString(id)+",1,'"+T+"')").status,0);};
const at=iso=>iso;
const META=(over={})=>({schemaVersion:1,year:1999,runtime:136,synopsis:'A hacker learns the truth.',poster:'/p.jpg',url:'https://example.test/m',genres:['sci-fi'],peopleVersion:2,payload:{k:'v'},r2Key:null,contentSha256:null,updatedAt:T,...over});
const facts=(id,over={})=>({id,at:T,film:{contractVersion:1,originalTitle:'Title A',source:'tmdb'},metadata:META(),sync:{metadataAt:T},...over});
const seedAuthority=file=>assert.equal(sqlite(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-a',generation=7 WHERE id=1").status,0,'seed published_epg_authority');
const retryFence={kind:'retry',programmeRunId:'run-a',inputGeneration:7};
const chainFence={kind:'chain',programmeRunId:'run-a',inputGeneration:7,epoch:3,nonce:'abcdef01'};
const seedChain=file=>{
 assert.equal(sqlite(file,"INSERT INTO canonical_producer_chain (programme_run_id,input_generation,owner_state,owner_instance,owner_epoch,lease_expires_at,created_at,updated_at) VALUES ('run-a',7,'pending','pw_test0001',1,'2026-12-06T10:00:00.000Z','"+T+"','"+T+"')").status,0,'seed the pending chain row (the insert shape)');
 assert.equal(sqlite(file,"UPDATE canonical_producer_chain SET owner_state='active',owner_epoch=3,claim_nonce='abcdef01',revision=2,updated_at='"+T+"' WHERE programme_run_id='run-a'").status,0,'activate it as epoch 3');
};

// ---- 1. EPG retry write: measured, lineage-attributed, counters are the FINAL plan's ----
{
 const file=world();setMode(file,'enforce');seedAuthority(file);
 seedFilm(file,'film:tmdb:601');
 const env={...envOf(file),producerFence:retryFence};
 const out=await applyFilmFacts(env,{origin:'epg',event:'run-a-pass1',input:facts('film:tmdb:601'),now:()=>T});
 assert.equal(out.state,'applied',JSON.stringify(out));
 const row=receipt(file)(out.requestId);
 assert.deepEqual([row.state,row.measure_state,row.measure_mode,row.measure_run_key,row.measure_gen],['applied','measured','enforce','run-a:7',null]);
 // the stored counters are exactly the vector of the writer's own final-plan result
 assert.deepEqual(countersOf(file)(out.requestId),M.counterVector(out.result.provenance),'final guarded plan counts in appliedTail');
 assert.ok(M.counterVector(out.result.provenance).some(v=>v>0),'a fill was measured');
 // the witness row binds this request to the applied revision
 const rev=rows(file,"SELECT last_request_id,last_request_revision,revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:601'")[0];
 assert.deepEqual(rev,{last_request_id:out.requestId,last_request_revision:row.applied_revision,revision:row.applied_revision});
 // replay of the same event+content: the pre-plan sees the stored content and writes nothing new (no second receipt, no second measurement)
 const again=await applyFilmFacts(env,{origin:'epg',event:'run-a-pass1',input:facts('film:tmdb:601'),now:()=>T});
 assert.equal(again.state,'noop');
 assert.equal(again.requestId,out.requestId);
 assert.equal(one(file,'SELECT COUNT(*) FROM canonical_write_receipt'),1,'replay writes no second receipt');
}
// ---- 2. EPG chain write: epoch-proven lineage key, same lineage ----
{
 const file=world();setMode(file,'enforce');seedAuthority(file);seedChain(file);
 seedFilm(file,'film:tmdb:602');
 const env={...envOf(file),producerFence:chainFence};
 const out=await applyFilmFacts(env,{origin:'epg',event:'run-a-chain1',input:facts('film:tmdb:602'),now:()=>T});
 assert.equal(out.state,'applied',JSON.stringify(out));
 const row=receipt(file)(out.requestId);
 assert.equal(row.measure_run_key,'run-a:7:e3','chain attribution proves run + generation + epoch');
 assert.equal(M.lineageOfRunKey(row.measure_run_key),'run-a:7');
 assert.equal(M.epgLineageOf(chainFence),row.measure_run_key);
 assert.equal(M.epgLineageOf(retryFence),'run-a:7');
 assert.equal(M.epgLineageOf({kind:'dictionary'}),null);
 assert.equal(M.epgLineageOf({kind:'chain',programmeRunId:'run-a',inputGeneration:7}),null,'a chain fence without its epoch proves no lineage');
}
// ---- 3. Mode off -> unmeasured/mode_off (counters NULL, never zero); gate require refuses the legacy path atomically ----
{
 const file=world();seedAuthority(file); // mode shipped `off`
 seedFilm(file,'film:tmdb:603','film:tmdb:604','film:tmdb:605');
 const env={...envOf(file),producerFence:retryFence};
 await assert.rejects(()=>applyFilmFacts(env,{origin:'epg',event:'run-a-missing',input:facts('film:tmdb:699'),now:()=>T}),error=>error.code==='film_person_precondition');
 assert.equal(one(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:699'"),0);
 const out=await applyFilmFacts(env,{origin:'epg',event:'run-a-off',input:facts('film:tmdb:603'),now:()=>T});
 assert.equal(out.state,'applied');
 const row=receipt(file)(out.requestId);
 assert.deepEqual([row.measure_state,row.measure_reason,row.measure_mode],[ 'unmeasured','mode_off','off']);
 assert.deepEqual(countersOf(file)(out.requestId),Array(17).fill(null),'mode-off counters are unknown NULL, not the zero vector');
 // now require: a scoped write WITHOUT the measurement wiring (direct writer, no measureScope) is refused whole
 setGate(file,'require');setMode(file,'enforce');
 const legacyEnv=envOf(file);
 const requestId=await producerRequestId({origin:'epg',event:'run-a-legacy',target:{kind:'film',id:'film:tmdb:604'},digest:await filmFactsDigest(facts('film:tmdb:604'))});
 const digest=await filmFactsDigest(facts('film:tmdb:604'));
 const {digestOf}=await load('canonical-receipts.js');
 await receiptedWrite(legacyEnv,{requestId,operation:'film_facts',origin:'epg',target:{kind:'film',id:'film:tmdb:604'},expectedRevision:0,digest,now:()=>T},{atomic:true,readback:async()=>null,run:ctx=>writeFilmFacts(legacyEnv,{...facts('film:tmdb:604'),requestId,expectedRevision:ctx.currentRevision,receiptMark:{requestId:ctx.requestId,attempt:ctx.attempt,now:T,target:ctx.target}})})
  .then(()=>assert.fail('the legacy batch must be refused under require'),error=>assert.ok(/measure|precondition|unavailable/.test(error.code+error.message),error.code));
 const stuck=receipt(file)(requestId);
 assert.equal(stuck.state,'unknown','the whole old-code batch rolled back; the receipt is not applied (unknown outcome for the new code to retry)');
 assert.equal(stuck.measure_state,null);
 assert.equal(one(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:604'"),1,'the seeded Film remains; the refused batch did not mint');
 assert.equal(Number(one(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:604'")??0),0,'no partial effect: revision did not move');
 assert.equal(one(file,"SELECT original_title FROM film WHERE id='film:tmdb:604'"),null,'the refused batch did not rewrite the seeded Film');
 // and the measured path still applies under require
 const measured=await applyFilmFacts(env,{origin:'epg',event:'run-a-req',input:facts('film:tmdb:605'),now:()=>T});
 assert.equal(measured.state,'applied');
 assert.equal(receipt(file)(measured.requestId).measure_state,'measured');
 void digestOf;
}
// ---- 4. No-metadata call: measured zero vector, fenced; a control move mid-flight refuses the whole batch ----
{
 const file=world();setMode(file,'enforce');seedAuthority(file);
 seedFilm(file,'film:tmdb:606','film:tmdb:607');
 const env={...envOf(file),producerFence:retryFence};
 const syncOnly={id:'film:tmdb:606',at:T,film:{contractVersion:1},sync:{metadataAt:'2026-12-05T11:00:00.000Z'}};
 const out=await applyFilmFacts(env,{origin:'epg',event:'run-a-sync',input:syncOnly,now:()=>T});
 assert.equal(out.state,'applied',JSON.stringify(out));
 const row=receipt(file)(out.requestId);
 assert.deepEqual([row.measure_state,row.measure_reason],['measured','no_metadata'],'a plan without metadata input is the measured zero vector, tagged, never exempt');
 assert.deepEqual(countersOf(file)(out.requestId),Array(17).fill(0));
 // race: the control revision moves between the writer's snapshot and its batch -> the fence refuses everything
 let seen=0;
 const raced=envOf(file,{onBatch:async()=>{seen++;if(seen===2)assert.equal(sqlite(file,'UPDATE film_metadata_provenance_control SET revision=revision+1 WHERE id=1').status,0);}});
 const env2={...raced,producerFence:retryFence};
 await assert.rejects(()=>applyFilmFacts(env2,{origin:'epg',event:'run-a-raced',input:facts('film:tmdb:607'),now:()=>T}));
 const stuck=rows(file,"SELECT state,measure_state FROM canonical_write_receipt WHERE target_id='film:tmdb:607'")[0];
 assert.deepEqual([stuck.state,stuck.measure_state],['failed',null],'stale control revision: batch refused, receipt not measured');
}
// ---- 5. Scoped exclusions: film_sync_state and credits stay unmeasured under require; dictionary is measured unattributed ----
{
 const file=world();setMode(file,'enforce');setGate(file,'require');
 seedFilm(file,'film:tmdb:609');
 const syncFile=world();setMode(syncFile,'enforce');setGate(syncFile,'require');
 // a real film row for the sync unit (requireExisting)
 assert.equal(sqlite(syncFile,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:608',1,NULL,NULL,'"+T+"')").status,0);
 const syncOut=await applyFilmSyncState(envOf(syncFile),{origin:'metadata_sync',event:'sync-1',input:{id:'film:tmdb:608',at:T,requireExisting:true,film:{contractVersion:1},sync:{metadataAt:T}},now:()=>T});
 assert.equal(syncOut.state,'applied',JSON.stringify(syncOut));
 const syncRow=receipt(syncFile)(syncOut.requestId);
 assert.deepEqual([syncRow.state,syncRow.measure_state],['applied',null],'film_sync_state is outside D18: applied unmeasured under require, never blocked');
 // metadata_sync film_metadata is scoped and measured (unattributed: no run row exists to name)
 const metaOut=await applyFilmMetadata(envOf(syncFile),{origin:'metadata_sync',event:'meta-1',input:{id:'film:tmdb:608',at:T,requireExisting:true,film:{contractVersion:1},metadata:META({year:2001})},now:()=>T});
 assert.equal(metaOut.state,'applied',JSON.stringify(metaOut));
 const metaRow=receipt(syncFile)(metaOut.requestId);
 assert.deepEqual([metaRow.measure_state,metaRow.measure_run_key,metaRow.measure_gen],['measured',null,null],'metadata_sync measured and unattributed by design');
 // dictionary through the adapter: measured, unattributed
 const dictOut=await applyFilmFacts(envOf(file),{origin:'dictionary',event:'dict-1',input:facts('film:tmdb:609'),now:()=>T});
 assert.equal(dictOut.state,'applied');
 const dictRow=receipt(file)(dictOut.requestId);
 assert.deepEqual([dictRow.measure_state,dictRow.measure_run_key,dictRow.measure_gen],['measured',null,null]);
 // an unrelated writer (mutateFilm, no receipt) unaffected under require
 const creditEnv=envOf(file);
 await mutateFilm(creditEnv,{id:'film:tmdb:609',at:T,expectedRevision:Number(one(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:609'")??0),film:{contractVersion:1}});
 assert.equal(one(file,'SELECT COUNT(*) FROM canonical_write_receipt'),1,'mutateFilm wrote no receipt (the dictionary scoped receipt is the only one on this file)');
 void setFilmMembership;
}
// ---- 6. C1 facts unit: unattributed without attempt_gen; gen-attributed on the staged schema ----
{
 const seedC1=(file,id)=>{assert.equal(sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',2,NULL,'Kept','${T}');INSERT INTO film_external_id VALUES ('${id}','tmdb','${id.split(':').pop()}',1,0,NULL);`).status,0);};
 const {file,env}=(()=>{const f=world();return {file:f,env:envOf(f)};})();
 setMode(file,'enforce');seedC1(file,'film:tmdb:610');
 const inputs=()=>({id:'film:tmdb:610',at:T,film:{contractVersion:2},metadata:{updatedAt:T,year:1999},requireExisting:true,leaseId:'lease-c1'});
 const first=await U.runUnit(env,{kind:'facts',unitKey:U.unitKeys.core('film:tmdb:610'),input:inputs(),now:()=>T});
 assert.equal(first.state,'applied',JSON.stringify(first));
 const row=rows(file,"SELECT measure_state,measure_gen,measure_run_key FROM canonical_write_receipt WHERE origin='catalog_enrichment'")[0];
 assert.deepEqual([row.measure_state,row.measure_gen,row.measure_run_key],['measured',null,null],'no catalog_enrichment lease generation: measured and unattributed, never a failed write');
 // staged schema: the same lease now attributes by generation
 const stagedFile=(()=>{const src=migratedEpisodeD1();const copy=path.join(root,'db-staged-'+(n++)+'.sqlite');fs.copyFileSync(src,copy);
  assert.equal(sqlite(copy,VERIFY).status,0);
  assert.equal(sqlite(copy,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1").status,0);
  assert.equal(sqlite(copy,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
  assert.equal(sqlite(copy,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
  assert.equal(sqlite(copy,BASELINE).status,0);return copy;})();
 setMode(stagedFile,'enforce');seedC1(stagedFile,'film:tmdb:611');
 assert.equal(sqlite(stagedFile,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at,attempt_gen) VALUES ('catalog_enrichment','lease-c1','2026-12-07T10:00:00.000Z','"+T+"',5)").status,0);
 const staged=await U.runUnit(envOf(stagedFile),{kind:'facts',unitKey:U.unitKeys.core('film:tmdb:611'),input:{...inputs(),id:'film:tmdb:611'},now:()=>T});
 assert.equal(staged.state,'applied',JSON.stringify(staged));
 const srow=rows(stagedFile,"SELECT measure_state,measure_gen FROM canonical_write_receipt WHERE origin='catalog_enrichment'")[0];
 assert.deepEqual([srow.measure_state,srow.measure_gen],['measured',5],'with the staged column and this lease the receipt carries its generation');
}

// ---- 7. C1 episode seal: the frozen provenance is the disjoint interval SUM; late receipts stay residual; absent schema is honest ----
{
 const src=migratedEpisodeD1();
 const file=path.join(root,'db-episode-'+(n++)+'.sqlite');fs.copyFileSync(src,file);
 assert.equal(sqlite(file,VERIFY).status,0);
 assert.equal(sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 setMode(file,'enforce');
 const env=run(file);
 const opened=await E.openAdmission(env,{now:'2026-12-06T10:00:00.000Z'});
 assert.deepEqual([opened.opened,opened.lowerGen],[true,1]);
 const T0='2026-12-06T10:00:00.000Z';
 assert.equal(sqlite(file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at,attempt_gen) VALUES ('catalog_enrichment','lease-ep','2026-12-06T11:00:00.000Z','"+T0+"',1)").status,0);
 const c1Write=async(id,event)=>{seedFilm(file,id);return applyFilmFacts(env,{origin:'catalog_enrichment',event,input:{...facts(id),leaseId:'lease-ep'},now:()=>T0});};
 const first=await c1Write('film:tmdb:621','c1-g1');
 assert.equal(first.state,'applied',JSON.stringify(first));
 assert.equal(receipt(file)(first.requestId).measure_gen,1);
 assert.equal(sqlite(file,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen) VALUES ('t-g1','2026-12-06T10:00:00.000Z','2026-12-06T10:01:00.000Z','finished','{\"units\":1,\"steps\":1,\"errors\":0,\"failedStatements\":0,\"bySource\":{},\"stop\":\"idle\"}',1)").status,0);
 const sealed=await E.sealEpisode(env,{now:'2026-12-06T12:00:00.000Z'});
 assert.deepEqual([sealed.sealed,sealed.lowerGen,sealed.closedThrough],[true,1,1],JSON.stringify(sealed));
 const frozenRow=rows(file,'SELECT * FROM catalog_enrichment_episode WHERE lower_gen=1')[0];
 const frozenProv=JSON.parse(frozenRow.provenance_json);
 assert.deepEqual([frozenProv.complete,frozenProv.coverage,frozenProv.measured,frozenProv.attributed,frozenProv.unattributed,frozenProv.unknown],[false,'attributed_subset',1,1,0,0],'the seal freeze states its attributed-subset scope and never claims complete coverage');
 assert.ok(frozenProv.counts.fills>=1,'the sealed counts are the measured final-plan counters');
 assert.deepEqual(E.finalEventInput(frozenRow).details.provenance,frozenProv,'the final Event carries the frozen row provenance, not a rebuild');
 // a late receipt for the closed generation: the frozen row does not move; the live interval sum shows the residual
 const late=await c1Write('film:tmdb:622','c1-g1-late');
 assert.equal(late.state,'applied');
 assert.equal(receipt(file)(late.requestId).measure_gen,1);
 assert.equal(rows(file,'SELECT provenance_json FROM catalog_enrichment_episode WHERE lower_gen=1')[0].provenance_json,frozenRow.provenance_json,'frozen report immutable under a late effect');
 const live=await M.episodeProvenance(env.DB,{lower:1,upper:1});
 assert.deepEqual([live.receipts,live.measured],[2,2],'live interval grew by the late receipt (residual = live - frozen)');
 // the next generation is disjoint: gen 2 belongs to the next episode interval only
 assert.equal(sqlite(file,"UPDATE projection_run SET lease_id='lease-ep2',lease_until='2026-12-07T10:00:00.000Z',attempt_gen=2 WHERE projection='catalog_enrichment'").status,0);
 seedFilm(file,'film:tmdb:623');
 const next=await applyFilmFacts(env,{origin:'catalog_enrichment',event:'c1-g2',input:{...facts('film:tmdb:623'),leaseId:'lease-ep2'},now:()=>T0});
 assert.equal(next.state,'applied');
 assert.equal(receipt(file)(next.requestId).measure_gen,2);
 assert.equal((await M.episodeProvenance(env.DB,{lower:1,upper:1})).measured,2,'gen 2 never enters interval [1,1]');
 assert.equal((await M.episodeProvenance(env.DB,{lower:2,upper:2})).measured,1);
 // absent episode schema (complete v87, before 0088): the seal reports absent and writes nothing; the measurement reports stay available and honest
 const plainFile=migrated(87);
 const plainEnv=run(plainFile);
 assert.deepEqual(await E.sealEpisode(plainEnv,{now:'2026-12-06T12:00:00.000Z'}),{sealed:false,reason:'absent'});
 const absentProv=await M.episodeProvenance(plainEnv.DB,{lower:1,upper:1});
 assert.deepEqual([absentProv.available,absentProv.measured,absentProv.unknown],[true,0,0],'an empty interval over a measured schema is zero receipts, stated as counts of nothing measured');
}

// ---- 8. EPG lineage reports: stored freezes from the REAL outcome paths (workflow pass, stop/held), late pre-bound residual, replay refusal ----
{
 const STAGED8=fs.readFileSync('migrations/0072_canonical_producer_outcome_provenance.sql','utf8');
 const file=world(template71);
 assert.equal(sqlite(file,STAGED8).status,0,'the numbered outcome payload (0072) applies on the pinned predecessor');
 setMode(file,'enforce');
 const SHA8='a'.repeat(64);
 const publishRun=(P,g)=>assert.equal(sqlite(file,"INSERT OR IGNORE INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('"+P+"','published','"+T+"','"+SHA8+"','"+T+"');UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='"+P+"',generation="+g+" WHERE id=1").status,0);
 const seedDocs=(P,id)=>{
  const filmId='film:tmdb:'+String(id).replace(/^tmdb_/,'');
  const tmdb=String(id).replace(/^tmdb_/,'');
  assert.equal(sqlite(file,"INSERT OR IGNORE INTO film (id,contract_version,original_title,updated_at) VALUES ('"+filmId+"',1,'A','"+T+"');INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('"+filmId+"','tmdb','"+tmdb+"',1,0);INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('"+P+"','programme',0,'{\"films\":[{\"id\":\""+id+"\",\"title\":\"A\"}]}'),('"+P+"','watchlist',0,'{\"films\":[{\"id\":\""+id+"\",\"title\":\"A\"}]}');INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('"+P+"','watchlist',0,'"+id+"'),('"+P+"','programme',0,'"+id+"')").status,0);
 };
 const wfEnv=()=>({DB:d1Standin(file),BUCKET:makeBucket(),PRODUCER_WORKFLOW:{create:async()=>{}}});
 const step8=nonce=>({do:(name,fn)=>name==='nonce'?Promise.resolve(nonce):fn()});
 const db=envOf(file).DB;
 // run-a: the real Workflow pass; its passed outcome carries the stored cumulative freeze computed in its own batch
 publishRun('run-a',7);seedDocs('run-a','tmdb_1');
 // a payload-less legacy outcome inserted FIRST (insertion order): the staged pass after it has unproven history — its
 // stored `previous` stays NULL and its delta stays unknown, never a fabricated zero (review P1.1a legacy boundary)
 assert.equal(sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-oldstory-e1-stopped','run-a',7,'stopped',1,'2026-12-05T09:00:00.000Z',0,'pending',0,'2026-12-05T09:00:00.000Z','2026-12-05T09:00:00.000Z')").status,0);
 await CH.launchChain(wfEnv(),{programmeRunId:'run-a',generation:7,at:new Date().toISOString(),nowMs:Date.now()});
 const resA=await runProducerWorkflow(wfEnv(),{programmeRunId:'run-a',epoch:1},step8('33333333-3333-3333-3333-333333333333'),{hold:false});
 assert.equal(resA.state,'complete',JSON.stringify(resA));
 const rowsA=rows(file,"SELECT id,at,provenance_json FROM canonical_producer_outcome WHERE programme_run_id='run-a' AND outcome='passed'");
 assert.equal(rowsA.length,1);
 const payloadA=JSON.parse(rowsA[0].provenance_json);
 assert.ok(payloadA.cumulative.receipts>=1&&payloadA.cumulative.measured>=1,'the workflow pass froze its measured lineage receipts atomically: '+rowsA[0].provenance_json);
 assert.equal(payloadA.previous,null,'after a payload-less legacy outcome the previous baseline stays unknown (null), never a fabricated zero');
 let report=await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7});
 assert.deepEqual([report.available,report.payloadPresent,report.frozen.receipts,report.live.receipts,report.residual.receipts],[true,true,payloadA.cumulative.receipts,payloadA.cumulative.receipts,0]);
 assert.deepEqual(report.outcomes.map(o=>[o.outcome,o.delta]),[['stopped',null],['passed',null]],'the legacy payload-less outcome and the pass after it both keep unknown delta');
 const frozenBefore=report.frozen;
 // late repair with a PRE-BOUND clock earlier than the outcome's at: committed after the freeze batch, so it is residual only
 seedFilm(file,'film:tmdb:633');
 const late=await applyFilmFacts({...envOf(file),producerFence:retryFence},{origin:'epg',event:'a-late-prebound',input:facts('film:tmdb:633'),now:()=>'2026-12-05T10:00:00.000Z'});
 assert.equal(late.state,'applied',JSON.stringify(late));
 report=await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7});
 assert.deepEqual(report.frozen,frozenBefore,'a late commit with a pre-bound timestamp cannot rewrite the stored freeze');
 assert.deepEqual([report.live.receipts,report.residual.receipts,report.residual.measured],[frozenBefore.receipts+1,1,1]);
 // replay of the terminal transition refuses (CAS/chain already complete) and writes no second freeze
 await assert.rejects(()=>CH.completeChain(wfEnv(),{fence:{kind:'chain',programmeRunId:'run-a',epoch:1,nonce:'33333333-3333-3333-3333-333333333333',inputGeneration:7,revision:1,outcomes:true,outcomeProvenance:true},revision:1,at:'2026-12-08T10:00:00.000Z'}));
 assert.equal(rows(file,"SELECT COUNT(*) c FROM canonical_producer_outcome WHERE programme_run_id='run-a' AND outcome='passed'")[0].c,1,'replay wrote no second freeze');
 // the payload-less legacy outcome above (inserted first) poisons the pass delta: unknown, never recomputed
 report=await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7});
 assert.deepEqual(report.outcomes.map(o=>[o.outcome,o.cumulative===null,o.delta]),[['stopped',true,null],['passed',false,null]]);
 assert.deepEqual(report.frozen,frozenBefore,'the stored passed freeze still stands after a payload-less row appears');
 const throughOld=await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7,throughOutcomeId:'canonical_producer-oldstory-e1-stopped'});
 assert.deepEqual([throughOld.frozen,throughOld.residual],[null,null],'frozen through a payload-less outcome is unknown, never recomputed by timestamp');
 assert.deepEqual(await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7,throughOutcomeId:'canonical_producer-nope-00000001'}),{available:false,reason:'outcome_not_found',lineage:'run-a:7',payloadPresent:true});
 // run-b: the same real workflow on an interleaved lineage — independent freeze
 publishRun('run-b',7);seedDocs('run-b','tmdb_2');
 await CH.launchChain(wfEnv(),{programmeRunId:'run-b',generation:7,at:new Date().toISOString(),nowMs:Date.now()});
 const resB=await runProducerWorkflow(wfEnv(),{programmeRunId:'run-b',epoch:1},step8('44444444-4444-4444-4444-444444444444'),{hold:false});
 assert.equal(resB.state,'complete',JSON.stringify(resB));
 const reportB=await M.epgLineageReport(db,{programmeRunId:'run-b',inputGeneration:7});
 assert.ok(reportB.payloadPresent&&reportB.frozen.receipts>=1);
 assert.equal(reportB.outcomes[0].delta.receipts,reportB.frozen.receipts,'the first outcome of a lineage subtracts the empty sum (zero baseline): delta equals its cumulative');
 assert.deepEqual((await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7})).frozen,frozenBefore,'run-b never mixes into run-a');
 // run-c: three REAL stored outcomes at the SAME bound timestamp (stopped, held, stopped again after recovery) — each delta is its cumulative minus the previous stored cumulative in insertion order
 publishRun('run-c',7);
 const T8='2026-12-05T10:00:00.000Z';
 const launched=await CH.launchChain(wfEnv(),{programmeRunId:'run-c',generation:7,at:T8,nowMs:Date.parse(T8)});
 const nonceC='cccccccc-cccc-cccc-cccc-cccccccccccc';
 const claimed=await CH.claimChain(wfEnv(),{programmeRunId:'run-c',epoch:launched.chain.owner_epoch,instanceId:launched.chain.owner_instance,nonce:nonceC,generation:7,revision:launched.chain.revision,at:T8,nowMs:Date.parse(T8)});
 const fenceC={kind:'chain',programmeRunId:'run-c',epoch:claimed.chain.owner_epoch,nonce:nonceC,inputGeneration:7,revision:claimed.chain.revision,outcomes:true,outcomeProvenance:true};
 seedFilm(file,'film:tmdb:634');
 const c1=await applyFilmFacts({...envOf(file),producerFence:fenceC},{origin:'epg',event:'c-stop-1',input:facts('film:tmdb:634'),now:()=>T8});
 assert.equal(c1.state,'applied',JSON.stringify(c1));
 await CH.stopChain(wfEnv(),{fence:fenceC,revision:claimed.chain.revision,at:'2026-12-05T11:00:00.000Z',stoppedBy:'test_stop',recoveryClass:'transient',nowMs:Date.parse('2026-12-05T11:00:00.000Z')});
 // the lineage's FIRST stored freeze carries the explicit zero baseline (empty sum = 0), distinct from a payload-less prior
 const zeroAgg={receipts:0,measured:0,attributed:0,unattributed:0,settled:0,unmeasured:0,unknown:0,counts:{fills:0,adoptions:0,replacements:0,agreed:0,refusals:{owner_kept:0,stored_differs:0,disagreement:0,anchor_changed:0,attributed_kept:0,hold:0,language_kept:0},source_absent:0,same_rank_conflict:0,agreement_stale:0,provenance_mismatch:0,history:0,owner_actions:0}};
 assert.deepEqual(JSON.parse(rows(file,"SELECT provenance_json FROM canonical_producer_outcome WHERE programme_run_id='run-c' AND outcome='stopped' AND owner_epoch=1")[0].provenance_json).previous,zeroAgg,'no prior outcome stores the zero baseline, not NULL');
 seedFilm(file,'film:tmdb:635');
 const c2=await applyFilmFacts({...envOf(file),producerFence:{kind:'retry',programmeRunId:'run-c',inputGeneration:7}},{origin:'epg',event:'c-held-1',input:facts('film:tmdb:635'),now:()=>'2026-12-05T10:30:00.000Z'});
 assert.equal(c2.state,'applied',JSON.stringify(c2));
 const chainC=await CH.readChain(wfEnv(),'run-c');
 const held=await CH.recordHeldOutcome(wfEnv(),{chain:chainC,at:'2026-12-05T11:00:00.000Z',provenance:true});
 assert.equal(held.state,'recorded',JSON.stringify(held));
 // a THIRD outcome of the same lineage at the SAME bound timestamp as stopped+held: only durable insertion order
 // (rowid) sequences it after held — caller-clock/id order would subtract the wrong predecessor (review P1.1a)
 const recovered=await CH.recoverChain(wfEnv(),{chain:await CH.readChain(wfEnv(),'run-c'),generation:7,at:'2026-12-05T13:00:00.000Z',nowMs:Date.parse('2026-12-05T13:00:00.000Z')});
 assert.equal(recovered.state,'pending',JSON.stringify(recovered));
 const nonceC2='dddddddd-dddd-dddd-dddd-dddddddddddd';
 const claimed2=await CH.claimChain(wfEnv(),{programmeRunId:'run-c',epoch:recovered.chain.owner_epoch,instanceId:recovered.chain.owner_instance,nonce:nonceC2,generation:7,revision:recovered.chain.revision,at:'2026-12-05T13:00:00.000Z',nowMs:Date.parse('2026-12-05T13:00:00.000Z')});
 const fenceC2={kind:'chain',programmeRunId:'run-c',epoch:claimed2.chain.owner_epoch,nonce:nonceC2,inputGeneration:7,revision:claimed2.chain.revision,outcomes:true,outcomeProvenance:true};
 seedFilm(file,'film:tmdb:636');
 const c3=await applyFilmFacts({...envOf(file),producerFence:fenceC2},{origin:'epg',event:'c-held-2',input:facts('film:tmdb:636'),now:()=>'2026-12-05T13:00:00.000Z'});
 assert.equal(c3.state,'applied',JSON.stringify(c3));
 await CH.stopChain(wfEnv(),{fence:fenceC2,revision:claimed2.chain.revision,at:'2026-12-05T11:00:00.000Z',stoppedBy:'test_stop',recoveryClass:'transient',nowMs:Date.parse('2026-12-05T11:00:00.000Z')});
 const reportC=await M.epgLineageReport(db,{programmeRunId:'run-c',inputGeneration:7});
 assert.deepEqual(reportC.outcomes.map(o=>[o.outcome,o.cumulative?.receipts,o.delta?o.delta.receipts:null]),[['stopped',1,1],['held',2,1],['stopped',3,1]]);
 assert.deepEqual([reportC.frozen.receipts,reportC.live.receipts,reportC.residual.receipts],[3,3,0],'the last freeze in insertion order is the newest cumulative: nothing frozen twice, nothing left as phantom residual');
}

// ---- 9. Exact settle through reconcileReceipts (synthetic evidence only, F1) and its pre-0063 capability fallback ----
{
 const LATER='2026-12-05T12:00:00.000Z';
 const evidenceOf=row=>({requestId:row.requestId,target:{kind:row.target.kind,id:row.target.id},contentDigest:row.contentDigest,appliedRevision:row.plannedRevision+1});
 const ops=evidence=>operationRegistry([defineOperation({operation:'film_facts',atomic:true,readback:async(_e,_t,row)=>evidence?{evidence:evidence(row)}:{digest:row.contentDigest},replay:async()=>{throw new Error('not replayed');},revalidate:async()=>'stale'})]);
 const seedPending=(file,requestId,id,state='pending')=>{
  assert.equal(sqlite(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,error_class,created_at,updated_at) VALUES ('"+requestId+"','film_facts','epg','film','"+id+"','"+'b'.repeat(64)+"',0,2,'pending',1,'"+T+"',NULL,'"+T+"','"+T+"')").status,0);
  // the target already carries the planned effect's revision (a historical settle needs it), without a witness of this request
  assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+id+"',1,'"+T+"')").status,0);
  if(state!=='pending')assert.equal(sqlite(file,"UPDATE canonical_write_receipt SET state='"+state+"',error_class='film_person_unavailable' WHERE request_id='"+requestId+"'").status,0);
 };
 const file=world();setMode(file,'enforce');setGate(file,'require');
 seedPending(file,'settle-pending','film:tmdb:640');
 let res=await reconcileReceipts(envOf(file),{operations:ops(row=>evidenceOf(row)),now:()=>LATER,limit:5,settle:true});
 assert.deepEqual(res.applied,['settle-pending']);
 let row=receipt(file)('settle-pending');
 assert.deepEqual([row.state,row.measure_state,row.measure_run_key],[ 'applied','settled',null],'pending settled only through unknown, counters zero by shape');
 assert.deepEqual(countersOf(file)('settle-pending'),Array(17).fill(0));
 seedPending(file,'settle-failed','film:tmdb:641','failed');
 res=await reconcileReceipts(envOf(file),{operations:ops(row=>evidenceOf(row)),now:()=>LATER,limit:5,settle:true});
 assert.deepEqual(res.applied,['settle-failed'],'a failed receipt settles directly on exact proof');
 assert.equal(receipt(file)('settle-failed').measure_state,'settled');
 seedPending(file,'settle-unproven','film:tmdb:642');
 res=await reconcileReceipts(envOf(file),{operations:ops(null),now:()=>LATER,limit:5,settle:true});
 row=receipt(file)('settle-unproven');
 assert.deepEqual([row.state,row.error_class,row.measure_state],['abandoned','content_match_unproven',null],'digest-only readback (the real film_facts shape) settles nothing: no evidence producer was added');
 // pre-0063 schema: a requested settle is the legacy single transition, no measurement columns exist to write
 const legacy=world(templatePre63);
 seedPending(legacy,'settle-legacy','film:tmdb:643');
 res=await reconcileReceipts(envOf(legacy),{operations:ops(row=>evidenceOf(row)),now:()=>LATER,limit:5,settle:true});
 assert.deepEqual(res.applied,['settle-legacy'],'capability fallback: legacy transition on a pre-measurement schema');
 assert.equal(rows(legacy,"SELECT state FROM canonical_write_receipt WHERE request_id='settle-legacy'")[0].state,'applied');
}

// ---- 10. Legacy compatibility: pre-0063 schema, gate off, the scoped writer keeps the old batch ----
{
 const file=world(templatePre63);setMode(file,'enforce');
 seedFilm(file,'film:tmdb:650');
 const out=await applyFilmFacts(envOf(file),{origin:'epg',event:'legacy-1',input:facts('film:tmdb:650'),now:()=>T});
 assert.equal(out.state,'applied',JSON.stringify(out));
 assert.equal(rows(file,"SELECT name FROM pragma_table_info('canonical_write_receipt') WHERE name='measure_state'").length,0);
 assert.equal(rows(file,"SELECT state FROM canonical_write_receipt WHERE request_id="+sqlString(out.requestId))[0].state,'applied');
 assert.equal(await M.measureSchemaPresent(envOf(file).DB),false);
 assert.deepEqual(await M.receiptLifetime(envOf(file).DB),{available:false,reason:'schema_missing'});
}

// ---- 11. Lifetime buckets (unknown beside totals), the Admin view, and EXPLAIN cost evidence ----
{
 const file=world();setMode(file,'enforce');seedAuthority(file);
 seedFilm(file,'film:tmdb:660','film:tmdb:661','film:tmdb:662');
 // legacy applied row: plain writer, no scope -> measure_state NULL (unknown coverage)
 const legacyReq='legacy-null-0001';
 const digest=await filmFactsDigest(facts('film:tmdb:660'));
 await receiptedWrite(envOf(file),{requestId:legacyReq,operation:'film_facts',origin:'epg',target:{kind:'film',id:'film:tmdb:660'},expectedRevision:0,digest,now:()=>T},{atomic:true,readback:async()=>null,run:ctx=>writeFilmFacts(envOf(file),{...facts('film:tmdb:660'),requestId:legacyReq,expectedRevision:ctx.currentRevision,receiptMark:{requestId:ctx.requestId,attempt:ctx.attempt,now:T,target:ctx.target}})});
 const dictOut=await applyFilmFacts(envOf(file),{origin:'dictionary',event:'dict-life',input:facts('film:tmdb:661'),now:()=>T});
 assert.equal(dictOut.state,'applied');
 const epgOut=await applyFilmFacts({...envOf(file),producerFence:retryFence},{origin:'epg',event:'epg-life',input:facts('film:tmdb:662'),now:()=>T});
 assert.equal(epgOut.state,'applied');
 const db=envOf(file).DB;
 const life=await M.receiptLifetime(db);
 assert.equal(life.available,true);
 const byOrigin=Object.fromEntries(life.origins.map(r=>[r.origin,r]));
 assert.deepEqual([byOrigin.epg.receipts,byOrigin.epg.measured,byOrigin.epg.attributed,byOrigin.epg.unknown],[2,1,1,1],'unknown legacy coverage is counted beside the measured total, never inside it');
 assert.deepEqual([byOrigin.dictionary.measured,byOrigin.dictionary.unattributed],[1,1]);
 assert.ok(byOrigin.epg.counts.fills>=1);
 // the settings view renders the same buckets honestly
 const viewContext=vm.createContext({console});
 vm.runInContext(fs.readFileSync('src/admin/settings-view.js','utf8'),viewContext);
 const htmlOf=vm.runInContext('catalogSettingsReceiptsHtml',viewContext);
 const countsShape=(fills=0)=>({fills,adoptions:0,replacements:0,agreed:0,refusals:{owner_kept:0,stored_differs:0,disagreement:0,anchor_changed:0,attributed_kept:0,hold:0,language_kept:0},source_absent:0,same_rank_conflict:0,agreement_stale:0,provenance_mismatch:0,history:0,owner_actions:0});
 const read={configured:true,control:{state:'active',revision:1,generation:1},provenance:{receipts:{available:true,gate:{gate:'require',gateRevision:2,mode:'enforce',revision:3},origins:[{origin:'epg',measured:3,attributed:2,unattributed:1,settled:1,unmeasured:0,unknown:4,counts:{...countsShape(5),replacements:1,agreed:2,refusals:{owner_kept:1,stored_differs:0,disagreement:0,anchor_changed:0,attributed_kept:0,hold:0,language_kept:0}}}],
  epg:[{lineage:'run-a:7',payloadPresent:true,frozen:{receipts:9,measured:8,counts:countsShape(5)},live:{receipts:10},residual:{receipts:1},lastOutcome:{outcomeId:'x'}}],
  c1Episode:{lowerGen:1,closedThrough:2,frozen:{measured:4,counts:countsShape(3)},live:{measured:6},residual:{receipts:2}}}}};
 const rendered=htmlOf(read);
 assert.match(rendered,/epg/);assert.match(rendered,/измерено 3/);assert.match(rendered,/неизвестно \(старый код\) 4/);assert.match(rendered,/ворота «require»/);
 assert.match(rendered,/fills 5/);assert.match(rendered,/отказы 1/,'measured counters render beside the bucket counts');
 assert.match(rendered,/EPG run-a:7/);assert.match(rendered,/заморожено квитанций 9/);assert.match(rendered,/остаток 1/);
 assert.match(rendered,/эпизод \[1, 2\]/);assert.match(rendered,/сумма только по атрибутированным/,'episode scope is stated, never complete');
 assert.match(htmlOf({configured:true,control:{state:'active',revision:1,generation:1},provenance:{receipts:{unavailable:true}}}),/недоступны/);
 assert.match(htmlOf({configured:true,control:{state:'active',revision:1,generation:1},provenance:{receipts:{available:false,reason:'schema_missing'}}}),/ещё не применена/);
 assert.match(htmlOf({configured:true,control:{state:'active',revision:1,generation:1},provenance:{receipts:{available:false,reason:'unavailable'}}}),/недоступны/,'a failed probe reads unavailable, never schema absent');
 assert.match(htmlOf({}),/Неизвестно: состояние не прочитано/);
 // cost evidence: the three report reads run on their partial indexes (fixture of this section; plans recorded in the evidence doc)
 const explain=(sqlText)=>{const r=sqliteSync(['-list','-noheader','-bail',file],{input:'.explain off\nEXPLAIN QUERY PLAN '+sqlText+';',encoding:'utf8',maxBuffer:1<<24});assert.equal(r.status,0,r.stderr);return r.stdout;};
 const lifetimePlan=explain("SELECT origin,COUNT(*) FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_run WHERE origin IN ('epg','catalog_enrichment','metadata_sync','dictionary') AND operation IN ('film_facts','film_metadata') AND state='applied' GROUP BY origin");
 const episodePlan=explain("SELECT COUNT(*) FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_gen WHERE origin IN ('epg','catalog_enrichment','metadata_sync','dictionary') AND operation IN ('film_facts','film_metadata') AND state='applied' AND origin='catalog_enrichment' AND measure_gen BETWEEN 1 AND 9");
 const lineagePlan=explain("SELECT COUNT(*) FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_run WHERE origin IN ('epg','catalog_enrichment','metadata_sync','dictionary') AND operation IN ('film_facts','film_metadata') AND state='applied' AND origin='epg' AND measure_run_key IS NOT NULL AND substr(measure_run_key,1,6)='run-a:'");
 assert.match(lifetimePlan,/canonical_write_receipt_measure_run/);
 assert.match(episodePlan,/canonical_write_receipt_measure_gen/);
 assert.match(lineagePlan,/canonical_write_receipt_measure_run/);
 process.stdout.write('D3 plans:\n'+lifetimePlan+episodePlan+lineagePlan);
 // the production bundle carries the report SQL and the Admin reader
 const buildText=fs.readFileSync('build.mjs','utf8');
 assert.match(buildText,/src\/canonical-receipt-measure\.js/);
 assert.match(fs.readFileSync('src/admin/settings.js','utf8'),/CanonicalReceiptMeasure\.receiptLifetime/);
}

// ---- 11b. Capability states stay distinct; actual report-query cost on a bulk fixture (no quota, evidence only) ----
{
 const throwing={prepare:()=>{throw new Error('d1 down');}};
 assert.equal(await M.measureSchemaState(throwing),'unavailable','a failed probe is unavailable, never absent');
 assert.deepEqual(await M.receiptLifetime(throwing),{available:false,reason:'unavailable'});
 const file=world();setMode(file,'enforce');
 const ctrl=control(file);
 const digest='d'.repeat(64);
 const counterCols=M.COUNTER_COLUMNS;
 const zeroCounters=counterCols.map(name=>name+'=0').join(',');
 let script="INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES ('film','film:tmdb:900',1,'"+T+"',NULL,NULL);\nBEGIN;\n";
 for(let i=0;i<2000;i++){
  script+="INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('bulk-epg-"+i+"','film_facts','epg','film','film:tmdb:900','"+digest+"',"+i+",2,'pending',1,'"+T+"','"+T+"','"+T+"');"
   +"UPDATE canonical_revision SET revision="+(i+1)+",last_request_id='bulk-epg-"+i+"',last_request_revision="+(i+1)+" WHERE kind='film' AND id='film:tmdb:900';"
   +"UPDATE canonical_write_receipt SET state='applied',applied_revision="+(i+1)+",error_class=NULL,next_attempt_at=NULL,updated_at='"+T+"',settled_at='"+T+"',measure_state='measured',measure_mode='enforce',measure_control_revision="+ctrl.revision+",measure_run_key='bulk-run:7:e1',measure_fills=1,"+zeroCounters.replace('measure_fills=0,','')+" WHERE request_id='bulk-epg-"+i+"';\n";
 }
 for(let i=0;i<1000;i++){
  const planned=2000+i;
  script+="INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('bulk-c1-"+i+"','film_facts','catalog_enrichment','film','film:tmdb:900','"+digest+"',"+planned+",2,'pending',1,'"+T+"','"+T+"','"+T+"');"
   +"UPDATE canonical_revision SET revision="+(planned+1)+",last_request_id='bulk-c1-"+i+"',last_request_revision="+(planned+1)+" WHERE kind='film' AND id='film:tmdb:900';"
   +"UPDATE canonical_write_receipt SET state='applied',applied_revision="+(planned+1)+",error_class=NULL,next_attempt_at=NULL,updated_at='"+T+"',settled_at='"+T+"',measure_state='measured',measure_mode='enforce',measure_control_revision="+ctrl.revision+",measure_gen=1,measure_agreed=2,"+zeroCounters.replace('measure_agreed=0,','')+" WHERE request_id='bulk-c1-"+i+"';\n";
 }
 script+='COMMIT;\n';
 const seeded=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+script,encoding:'utf8',maxBuffer:1<<27});
 assert.equal(seeded.status,0,seeded.stderr);
 const db=envOf(file).DB;
 const timed=async(label,fn)=>{const t0=performance.now();const out=await fn();const ms=Math.round(performance.now()-t0);process.stdout.write('COST '+label+' '+ms+'ms\n');return out;};
 const life=await timed('receiptLifetime(3000 receipts)',()=>M.receiptLifetime(db));
 assert.deepEqual([life.origins.find(o=>o.origin==='epg').measured,life.origins.find(o=>o.origin==='catalog_enrichment').measured],[2000,1000]);
 const ep=await timed('episodeProvenance[1,1](1000)',()=>M.episodeProvenance(db,{lower:1,upper:1}));
 assert.deepEqual([ep.measured,ep.counts.agreed,ep.coverage],[1000,2000,'attributed_subset']);
 const payload=JSON.stringify({v:1,cumulative:{receipts:2000,measured:2000,attributed:2000,unattributed:0,settled:0,unmeasured:0,unknown:0,counts:{fills:2000,adoptions:0,replacements:0,agreed:0,refusals:{owner_kept:0,stored_differs:0,disagreement:0,anchor_changed:0,attributed_kept:0,hold:0,language_kept:0},source_absent:0,same_rank_conflict:0,agreement_stale:0,provenance_mismatch:0,history:0,owner_actions:0}},previous:null});
 assert.equal(sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-bulkrun7-passed','bulk-run',7,'passed',1,'"+T+"',0,'pending',0,'"+T+"','"+T+"')").status,0);
 // the numbered chain head carries the payload column (0072) and this row was inserted without a payload: the stored freeze reads unknown, live exact (the no-column shape is proven on the pinned v71 fixture in section 13)
 const rep=await timed('epgLineageReport(2000 live, payload column present, NULL payload)',()=>M.epgLineageReport(db,{programmeRunId:'bulk-run',inputGeneration:7}));
 assert.deepEqual([rep.payloadPresent,rep.frozen,rep.live.measured],[true,null,2000]);
}

// ---- 13. Staged outcome payload schema: additive, guarded, probe-verdict shapes (legacy and payload both active, partial invalid) ----
{
 const STAGED=fs.readFileSync('migrations/0072_canonical_producer_outcome_provenance.sql','utf8');
 const file=world(template71);
 assert.equal(sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-old-e1-stopped','run-old',7,'stopped',1,'"+T+"',0,'pending',0,'"+T+"','"+T+"')").status,0);
 // populated predecessor proof (AIR-727 preparation): 5,000 pre-existing outcome rows must survive the additive apply
 // identical (all pre-existing columns and rowid) with payload NULL (zero backfill) — measured on the pinned v71 fixture, not an empty template
 let bulkSql='BEGIN;\n';
 for(let i=0;i<5000;i++)bulkSql+="INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-bulk"+i+"-g7-stopped','bulk"+i+"',7,'stopped',1,'"+T+"',0,'pending',0,'"+T+"','"+T+"');\n";
 bulkSql+='COMMIT;\n';
 assert.equal(sqlite(file,bulkSql).status,0,'seed 5,000 populated outcome rows');
 // every pre-existing column plus rowid (the durable insertion order the lineage freeze sequences by), read from the live table definition
 const oldColumns=rows(file,"SELECT name FROM pragma_table_info('canonical_producer_outcome') ORDER BY cid").map(row=>row.name);
 assert.ok(!oldColumns.includes('provenance_json'),'the predecessor has no payload column');
 const preservedSql='SELECT rowid AS _rowid,'+oldColumns.join(',')+' FROM canonical_producer_outcome ORDER BY rowid';
 const beforeRows=rows(file,preservedSql);
 assert.equal(beforeRows.length,5001);
 // pre-#1364 code (aee5810b:src/canonical-producer-events.js:109-129) accepts ONLY a schema whose `canonical_producer_outcome%` objects number exactly
 // 8 (table, pending index, six triggers); any other count is the verdict `invalid`, which stops the EPG Producer chain (canonical-producer-workflow.js:855-859).
 const legacyObjectCount=()=>Number(rows(file,"SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'canonical_producer_outcome%'")[0].n);
 assert.equal(legacyObjectCount(),8,'the predecessor carries exactly the 8 objects the pre-#1364 probe requires');
 assert.deepEqual(await EV.readOutcomeSchemaDetail({DB:d1Standin(file)}),{verdict:'active',payload:false},'pinned v71 predecessor: active without payload');
 const legacyReport=await M.epgLineageReport(d1Standin(file),{programmeRunId:'bulk0',inputGeneration:7});
 assert.equal(legacyReport.payloadPresent,false,'no payload column: the report says so');assert.equal(legacyReport.frozen,null,'no payload column: the stored freeze reads unknown, never recomputed');
 const applyT0=performance.now();
 assert.equal(sqlite(file,STAGED).status,0,'the numbered payload (0072) applies on the populated pinned v71 predecessor');
 const applyMs=Math.round(performance.now()-applyT0);
 process.stdout.write('COST staged payload apply on 5,001 outcome rows '+applyMs+'ms\n');
 assert.equal(rows(file,"SELECT version FROM schema_contract WHERE id=1")[0].version,72);
 assert.deepEqual(rows(file,preservedSql),beforeRows,'every pre-existing outcome row (all pre-existing columns and rowid) preserved identical across the additive apply');
 assert.equal(legacyObjectCount(),10,'the apply adds two objects: a pre-#1364 serving version would read 10 != 8 as invalid, so the rollout floor is the #1364-compatible version');
 assert.equal(rows(file,'SELECT COUNT(*) n FROM canonical_producer_outcome WHERE provenance_json IS NOT NULL')[0].n,0,'zero backfill: every historical payload stays NULL');
 assert.equal(rows(file,"SELECT provenance_json FROM canonical_producer_outcome WHERE id='canonical_producer-old-e1-stopped'")[0].provenance_json,null,'pre-existing rows keep NULL payload (unknown), never backfilled');
 assert.deepEqual(await EV.readOutcomeSchemaDetail({DB:d1Standin(file)}),{verdict:'active',payload:true},'staged schema: the payload variant is proven active');
 // the Admin read path (settings.js) consumes the same report surface end to end: lifetime plus the bounded
 // latest-lineage window (here the payload-less old row reads frozen unknown, never recomputed), C1 honest null
 const settingsCtx=vm.createContext({console,CanonicalReceiptMeasure:M,CatalogEnrichmentEpisodeD1:E});
 vm.runInContext(fs.readFileSync('src/admin/settings.js','utf8'),settingsCtx);
 const readTotals=vm.runInContext('catalogProvenanceTotals',settingsCtx);
 const sdb=d1Standin(file);
 const totals=await readTotals(async(sql,params=[])=>await sdb.prepare(sql).bind(...params).first(),async(sql,params=[])=>((await sdb.prepare(sql).bind(...params).all())?.results||[]),sdb);
 assert.equal(totals.receipts.available,true,'Admin receipts read is available on the full schema');
 assert.deepEqual(JSON.parse(JSON.stringify(totals.receipts.epg.map(row=>[row.lineage,row.payloadPresent,row.frozen]))),[['bulk4999:7',true,null],['bulk4998:7',true,null],['bulk4997:7',true,null]],'the bounded EPG window shows the newest payload-less lineages with unknown frozen coverage');
 assert.equal(totals.receipts.c1Episode,null,'no episode schema yet: the C1 window is honest null, never a fabricated zero');
 assert.notEqual(sqlite(file,STAGED).status,0,'second apply refuses');
 const immutable=sqliteSync(['-bail',file],{input:"UPDATE canonical_producer_outcome SET provenance_json='{\"v\":1}' WHERE id='canonical_producer-old-e1-stopped';",encoding:'utf8'});
 assert.notEqual(immutable.status,0);assert.match(immutable.stderr||'',/canonical_producer_outcome_provenance_immutable/,'the payload is immutable once on the row');
 const wrong=migrated(68);
 const refused=sqliteSync(['-bail',wrong],{input:STAGED,encoding:'utf8'});
 assert.notEqual(refused.status,0,'a predecessor that is not the complete current version refuses before creating an object');
 assert.equal(rows(wrong,"SELECT COUNT(*) n FROM pragma_table_info('canonical_producer_outcome') WHERE name='provenance_json'")[0].n,0);
}

// ---- 12. Static enumeration: every scoped writeFilmFacts caller selects its scope; the writer owns bump+tail in one place ----
{
 const writerText=fs.readFileSync('src/canonical-film-writers.js','utf8');
 assert.match(writerText,/bumpFor\(\{/);
 assert.match(writerText,/measuredTail\(\{/);
 assert.match(writerText,/measureGate!==null/);
 for(const file of ['src/catalog-enrichment-units.js','src/canonical-producer-adapters.js','src/canonical-metadata-sync-producer.js']){
  const text=fs.readFileSync(file,'utf8');
  const calls=[...text.matchAll(/writeFilmFacts\(env,/g)].length;
  assert.ok(calls>=1,file+' writes film facts');
  const scoped=[...text.matchAll(/measureScope:\{/g)].length;
  assert.equal(scoped,calls,file+': every writeFilmFacts call passes measureScope ('+scoped+'/'+calls+')');
 }
 assert.match(fs.readFileSync('src/canonical-producer-adapters.js','utf8'),/settle:true/);
 assert.match(fs.readFileSync('src/catalog-enrichment-units.js','utf8'),/settle:true/);
 assert.match(fs.readFileSync('src/canonical-receipts.js','utf8'),/measureSchemaPresent\(database\(env\)\)/,'settle is capability-gated in the receipts module itself');
}

console.log('film enrichment D3 measured writer: ok');
