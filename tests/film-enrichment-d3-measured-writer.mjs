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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {migratedEpisodeD1} from './catalog-enrichment-episode-lib.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const {applyFilmFacts,producerRequestId,filmFactsDigest}=await load('canonical-producer-adapters.js');
const {writeFilmFacts,setFilmMembership}=await load('canonical-film-writers.js');
const {receiptedWrite,reconcileReceipts,defineOperation,operationRegistry}=await load('canonical-receipts.js');
const M=await load('canonical-receipt-measure.js');
const {applyFilmMetadata,applyFilmSyncState}=await load('canonical-metadata-sync-producer.js');
const U=await load('catalog-enrichment-units.js');
const E=await load('catalog-enrichment-episode-d1.js');
const {mutateFilm}=await load('canonical-mutations.js');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-d3-measure-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const sqlOf=names=>names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const chainFiles=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
const templatePre63=path.join(root,'template-pre63.sqlite');
assert.equal(sqlite(template,sqlOf(chainFiles)).status,0,'the real chain applies');
assert.equal(sqlite(templatePre63,sqlOf(chainFiles.filter(name=>name<'0063_receipt_effect_measurement.sql'))).status,0,'the pre-0063 prefix applies');
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
sqlite(templatePre63,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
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
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const run=file=>({DB:d1Standin(file)});
const setMode=(file,mode)=>assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='"+mode+"',revision=revision+1 WHERE id=1").status,0);
const setGate=(file,gate)=>assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET measure_gate='"+gate+"',measure_gate_revision=measure_gate_revision+1,revision=revision+1 WHERE id=1").status,0);
const control=file=>rows(file,'SELECT mode,revision,measure_gate AS gate,measure_gate_revision AS gateRevision FROM film_metadata_provenance_control WHERE id=1')[0];
const receipt=file=>requestId=>rows(file,'SELECT state,attempts,planned_revision,applied_revision,error_class,measure_state,measure_reason,measure_mode,measure_control_revision,measure_run_key,measure_gen FROM canonical_write_receipt WHERE request_id='+sqlString(requestId))[0];
const sqlString=value=>"'"+String(value).replace(/'/g,"''")+"'";
const countersOf=file=>requestId=>{const row=rows(file,'SELECT '+M.COUNTER_COLUMNS.join(',')+' FROM canonical_write_receipt WHERE request_id='+sqlString(requestId))[0];return row?M.COUNTER_COLUMNS.map(c=>row[c]):null;};
const T='2026-12-05T10:00:00.000Z';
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
 const env={...envOf(file),producerFence:retryFence};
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
 assert.equal(one(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:604'"),0,'no partial effect committed');
 // and the measured path still applies under require
 const measured=await applyFilmFacts(env,{origin:'epg',event:'run-a-req',input:facts('film:tmdb:605'),now:()=>T});
 assert.equal(measured.state,'applied');
 assert.equal(receipt(file)(measured.requestId).measure_state,'measured');
 void digestOf;
}
// ---- 4. No-metadata call: measured zero vector, fenced; a control move mid-flight refuses the whole batch ----
{
 const file=world();setMode(file,'enforce');seedAuthority(file);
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
 assert.deepEqual([row.measure_state,row.measure_gen,row.measure_run_key],['measured',null,null],'no attempt_gen column in the active chain (yet): measured and unattributed, never a failed write');
 // staged schema: the same lease now attributes by generation
 const stagedFile=(()=>{const src=migratedEpisodeD1();const copy=path.join(root,'db-staged-'+(n++)+'.sqlite');fs.copyFileSync(src,copy);
  assert.equal(sqlite(copy,VERIFY).status,0);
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
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 setMode(file,'enforce');
 const env=run(file);
 const opened=await E.openAdmission(env,{now:'2026-12-06T10:00:00.000Z'});
 assert.deepEqual([opened.opened,opened.lowerGen],[true,1]);
 const T0='2026-12-06T10:00:00.000Z';
 assert.equal(sqlite(file,"INSERT INTO projection_run (projection,lease_id,lease_until,started_at,attempt_gen) VALUES ('catalog_enrichment','lease-ep','2026-12-06T11:00:00.000Z','"+T0+"',1)").status,0);
 const c1Write=async(id,event)=>applyFilmFacts(env,{origin:'catalog_enrichment',event,input:{...facts(id),leaseId:'lease-ep'},now:()=>T0});
 const first=await c1Write('film:tmdb:621','c1-g1');
 assert.equal(first.state,'applied',JSON.stringify(first));
 assert.equal(receipt(file)(first.requestId).measure_gen,1);
 assert.equal(sqlite(file,"INSERT INTO catalog_enrichment_tick (tick_id,started_at,finished_at,state,counts_json,attempt_gen) VALUES ('t-g1','2026-12-06T10:00:00.000Z','2026-12-06T10:01:00.000Z','finished','{\"units\":1,\"steps\":1,\"errors\":0,\"failedStatements\":0,\"bySource\":{},\"stop\":\"idle\"}',1)").status,0);
 const sealed=await E.sealEpisode(env,{now:'2026-12-06T12:00:00.000Z'});
 assert.deepEqual([sealed.sealed,sealed.lowerGen,sealed.closedThrough],[true,1,1],JSON.stringify(sealed));
 const frozenRow=rows(file,'SELECT * FROM catalog_enrichment_episode WHERE lower_gen=1')[0];
 const frozenProv=JSON.parse(frozenRow.provenance_json);
 assert.deepEqual([frozenProv.complete,frozenProv.measured,frozenProv.attributed,frozenProv.unattributed,frozenProv.unknown],[true,1,1,0,0]);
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
 const next=await applyFilmFacts(env,{origin:'catalog_enrichment',event:'c1-g2',input:{...facts('film:tmdb:623'),leaseId:'lease-ep2'},now:()=>T0});
 assert.equal(next.state,'applied');
 assert.equal(receipt(file)(next.requestId).measure_gen,2);
 assert.equal((await M.episodeProvenance(env.DB,{lower:1,upper:1})).measured,2,'gen 2 never enters interval [1,1]');
 assert.equal((await M.episodeProvenance(env.DB,{lower:2,upper:2})).measured,1);
 // absent episode schema: the seal reports absent and writes nothing; the measurement reports stay available and honest
 const plainFile=migrated();
 const plainEnv=run(plainFile);
 assert.deepEqual(await E.sealEpisode(plainEnv,{now:'2026-12-06T12:00:00.000Z'}),{sealed:false,reason:'absent'});
 const absentProv=await M.episodeProvenance(plainEnv.DB,{lower:1,upper:1});
 assert.deepEqual([absentProv.available,absentProv.measured,absentProv.unknown],[true,0,0],'an empty interval over a measured schema is zero receipts, stated as counts of nothing measured');
}

// ---- 8. EPG lineage reports: disjoint freezes per run, late residual, replay stability ----
{
 const file=world();setMode(file,'enforce');seedAuthority(file);seedChain(file);
 const T1='2026-12-05T10:00:00.000Z',T2='2026-12-05T12:00:00.000Z',T3='2026-12-05T14:00:00.000Z',T4='2026-12-05T16:00:00.000Z',T5='2026-12-05T18:00:00.000Z';
 const outcome=(id,runId,at,epoch=1)=>assert.equal(sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('"+id+"','"+runId+"',7,'passed',"+epoch+",'"+at+"',0,'pending',0,'"+at+"','"+at+"')").status,0,'seed outcome '+id);
 const chainEnv={...envOf(file),producerFence:chainFence};
 const w1=await applyFilmFacts(chainEnv,{origin:'epg',event:'a-pass1',input:facts('film:tmdb:630'),now:()=>T1});
 assert.equal(w1.state,'applied');
 outcome('canonical_producer-outcome-a1','run-a',T2,3);
 const w2=await applyFilmFacts(chainEnv,{origin:'epg',event:'a-pass2',input:facts('film:tmdb:631'),now:()=>T3});
 assert.equal(w2.state,'applied');
 outcome('canonical_producer-outcome-a2','run-a',T4,3);
 // interleaved other lineage at the same generation
 assert.equal(sqlite(file,"UPDATE published_epg_authority SET programme_run_id='run-b' WHERE id=1").status,0);
 const b1=await applyFilmFacts({...envOf(file),producerFence:{kind:'retry',programmeRunId:'run-b',inputGeneration:7}},{origin:'epg',event:'b-pass1',input:facts('film:tmdb:632'),now:()=>T3});
 assert.equal(b1.state,'applied');
 outcome('canonical_producer-outcome-b1','run-b',T3,1);
 // late repair of run-a under the retry fence (no epoch proven), after both freezes
 assert.equal(sqlite(file,"UPDATE canonical_producer_chain SET owner_state='complete',revision=3 WHERE programme_run_id='run-a'").status,0);
 assert.equal(sqlite(file,"UPDATE published_epg_authority SET programme_run_id='run-a' WHERE id=1").status,0);
 const late=await applyFilmFacts({...envOf(file),producerFence:retryFence},{origin:'epg',event:'a-late',input:facts('film:tmdb:633'),now:()=>T5});
 assert.equal(late.state,'applied');
 assert.equal(receipt(file)(late.requestId).measure_run_key,'run-a:7','retry attribution carries lineage without an epoch');
 const db=envOf(file).DB;
 const report=await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7});
 assert.equal(report.available,true);
 assert.deepEqual(report.outcomes.map(o=>[o.outcomeId,o.delta.receipts]),[['canonical_producer-outcome-a1',1],['canonical_producer-outcome-a2',1]],'each freeze delta is its own lineage slice only');
 assert.deepEqual([report.frozen.receipts,report.live.receipts,report.residual.receipts,report.residual.measured],[2,3,1,1],'the late retry is the attributed residual, never inside a frozen delta');
 const throughFirst=await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7,throughOutcomeId:'canonical_producer-outcome-a1'});
 assert.deepEqual([throughFirst.frozen.receipts,throughFirst.residual.receipts],[1,2]);
 const other=await M.epgLineageReport(db,{programmeRunId:'run-b',inputGeneration:7});
 assert.deepEqual([other.live.receipts,other.residual.receipts],[1,0],'the interleaved run never mixes deltas');
 // replay: the same outcome id cannot be inserted twice, and the derived report is unchanged
 assert.notEqual(sqlite(file,"INSERT INTO canonical_producer_outcome (id,programme_run_id,input_generation,outcome,owner_epoch,at,run_recorded,state,attempts,next_attempt_at,created_at) VALUES ('canonical_producer-outcome-a1','run-a',7,'passed',3,'"+T2+"',0,'pending',0,'"+T2+"','"+T2+"')").status,0,'outcome replay refused by its key');
 assert.deepEqual((await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7})).frozen,report.frozen,'crash/replay of the outcome batch leaves the freeze identical');
 assert.deepEqual(await M.epgLineageReport(db,{programmeRunId:'run-a',inputGeneration:7,throughOutcomeId:'canonical_producer-nope-00000001'}),{available:false,reason:'outcome_not_found',lineage:'run-a:7'});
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
 const read={configured:true,control:{state:'active',revision:1,generation:1},provenance:{receipts:{available:true,gate:{gate:'require',gateRevision:2,mode:'enforce',revision:3},origins:[{origin:'epg',measured:3,attributed:2,unattributed:1,settled:1,unmeasured:0,unknown:4}]}}};
 const rendered=htmlOf(read);
 assert.match(rendered,/epg/);assert.match(rendered,/измерено 3/);assert.match(rendered,/неизвестно \(старый код\) 4/);assert.match(rendered,/ворота «require»/);
 assert.match(htmlOf({configured:true,control:{state:'active',revision:1,generation:1},provenance:{receipts:{unavailable:true}}}),/недоступны/);
 assert.match(htmlOf({configured:true,control:{state:'active',revision:1,generation:1},provenance:{receipts:{available:false,reason:'schema_missing'}}}),/ещё не применена/);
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
