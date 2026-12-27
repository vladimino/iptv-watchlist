// AIR-697 / ADR 0232: the owner settles due receipts from trusted identity, stored metadata and the guarded slot assignment; unknown stays pending and absence needs proven coverage.
import {holdNames,holdRead} from './on-hold-chain.mjs';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Ack from '../src/watchlist-discovery-ack.js';
import * as Settle from '../src/watchlist-discovery-settle.js';
import * as Authority from '../src/discovery-authority.js';
import * as Binding from '../src/availability-binding.js';
import {anchorDigest, computeAnchors} from '../src/catalog-enrichment-plan.js';
import {addRefColumns,settleStubBinding as stubBinding} from './typed-refs-fixture.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-settle-'));
const names=holdNames();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const chain=upTo=>names.filter(name=>name<=upTo).map(name=>holdRead(name)).join('\n');
const NOW=Date.parse('2026-11-30T01:40:00.000Z');
const T=new Date(NOW).toISOString();
const DUE=new Date(NOW+60000).toISOString();
const SLOT='2026-11-30T0140';
const film=(i)=>({id:'lb'+i,title:'Film '+i,year:2000,url:'https://letterboxd.com/film/film-'+i+'/'});
const base=path.join(root,'base.sqlite');
sqlite(base,chain('0058_watchlist_discovery_handoff.sql'));
assert.equal((await Ack.readAckSchema(d1Standin(base))).present,false);
const effectCopy=path.join(root,'effect.sqlite');
fs.copyFileSync(base,effectCopy);
assert.equal(spawnSync('sqlite3',['-bail',effectCopy],{input:'PRAGMA foreign_keys=ON; PRAGMA foreign_key_check(watchlist_effect);',encoding:'utf8'}).stdout,'');
assert.notEqual(spawnSync('sqlite3',['-bail',effectCopy],{input:"PRAGMA foreign_keys=ON; INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('missing','discovery_handoff','pending',NULL,0,NULL);",encoding:'utf8'}).status,0,'the rebuilt effect still requires its snapshot');
sqlite(base,holdRead('0059_watchlist_discovery_ack.sql'));
addRefColumns(base);
const refused=path.join(root,'refused.sqlite');
fs.copyFileSync(base,refused);
assert.notEqual(sqliteSync(['-bail',refused],{input:holdRead('0059_watchlist_discovery_ack.sql'),encoding:'utf8'}).status,0);
sqlite(base,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1; UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='prog-1', published_programme_run_id='prog-1' WHERE id=1; UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(Date.now()+86400000*30)+", programme_run_id='prog-1' WHERE id=1; UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='prog-1' WHERE id=1;");
const slot="INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('"+SLOT+"','"+T+"',1,'inst',1,'finished','done','run',0,0,NULL,NULL,NULL,'finished','"+T+"','committed','"+T+"',NULL,'done','"+T+"','"+T+"','"+T+"',1,'write');";
sqlite(base,slot);
sqlite(base,"INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,NULL,'"+T+"',1,'write');");

const file=path.join(root,'work.sqlite');
fs.copyFileSync(base,file);
const db=d1Standin(file);
fs.copyFileSync(base,path.join(root,'early.sqlite'));
assert.equal((await Ack.installWatermark(d1Standin(path.join(root,'early.sqlite')),{now:NOW,epoch:3})).outcome,'installed');
const captured=path.join(root,'captured.sqlite');
fs.copyFileSync(base,captured);
sqlite(captured,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='"+T+"' WHERE id=1;");
assert.equal((await Ack.installWatermark(d1Standin(captured),{now:NOW,epoch:3})).reason,'captured');
const installed=await Ack.installWatermark(db,{now:NOW,epoch:3});
assert.equal(installed.outcome,'installed');
assert.equal(installed.version,0);
assert.equal(rows(file,"SELECT mode FROM watchlist_discovery_wake")[0].mode,'capture');

const publish=(films,id)=>Watchlist.publishSnapshot(db,films,{scanId:id,observedAt:T,runId:'run-'+id,slotKey:SLOT},{now:NOW,epoch:3});
const ack=(snapshotId,kind,lid,version,extra={})=>Ack.acknowledgeChange(db,{snapshotId,kind,lid,version,state:'pending',dueAt:DUE,programmeGeneration:'prog-1',identity:Object.prototype.hasOwnProperty.call(extra,'identity')?extra.identity:'film:'+lid,...extra},{now:NOW,leaseId:'lease-1'});

const rec=(overrides={})=>Ack.recordPendingReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-1',binding:stubBinding,now:NOW,...overrides});

const normalize=value=>String(value).toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const clock=()=>Date.now()+300000;
const FRESH=new Date().toISOString();
// A fresh closed slot, so the ten-minute ceiling is not already past for the control cases.
sqlite(file,"INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('2026-12-02T1200','"+FRESH+"',1,'instf',3,'finished','done','runf',0,0,NULL,NULL,NULL,'finished','"+FRESH+"','committed','"+FRESH+"',NULL,'done','"+FRESH+"','"+FRESH+"','"+FRESH+"',1,'writef');");
const publishFresh=(films,id)=>Watchlist.publishSnapshot(db,films,{scanId:id,observedAt:FRESH,runId:'run-'+id,slotKey:'2026-12-02T1200'},{now:Date.now(),epoch:3});
let receiptCursor=null;
const record=async()=>{
 let total=0,last;
 for(let pass=0;pass<40;pass++){
  last=await Ack.recordPendingReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-1',binding:stubBinding,afterVersion:receiptCursor?.version??null,afterKind:receiptCursor?.kind??'',afterLid:receiptCursor?.lid??''});
  total+=last.recorded||0;
  receiptCursor=last.resumeAfter||null;
  if(!last.ok||last.recorded||!last.resumeAfter)break;
 }
 return {...last,recorded:total};
};
const drainReceipts=async(source,programme)=>{
 let cursor=null,last;
 for(let pass=0;pass<80;pass++){
  last=await Ack.recordPendingReceipts(source,{leaseId:'lease-1',programmeGeneration:programme,afterVersion:cursor?.version??null,afterKind:cursor?.kind??'',afterLid:cursor?.lid??''});
  cursor=last.resumeAfter||null;
  if(!last.ok||last.recorded||!last.resumeAfter)break;
 }
 return last;
};
// Settlement mechanics use a stand-in binder (AIR-861); the real binder is exercised in the typed section below.
const heldProof=filmId=>({complete:true,keys:[],unresolved:0,held:true,plan:JSON.stringify({t:[[null,filmId.replace(/^.*tmdb_/,''),filmId]]}),validitySql:'(? IS NOT NULL)'});
const typedInsert=(verb,filmId,start,basis,key)=>verb+" INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, basis, match_reason, source_tmdb, canonical_film_id) VALUES ('prog-1','"+filmId+"','c',"+start+",'"+basis+"',"+(key===null?'NULL':"'"+key+"'")+",'"+filmId.replace(/^.*tmdb_/,'')+"','"+(filmId.startsWith('film:')?filmId:'film:'+filmId)+"')";
const settle=(extra={})=>Settle.settleReadyReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-1',normalize,assign:async()=>({outcomes:{},skipped:[],reason:null}),clock,binding:stubBinding,...extra});
const state=lid=>rows(file,"SELECT state, reason, identity, metadata_state, serving_state, breach, revision, due_at FROM watchlist_discovery_ack WHERE lid='"+lid+"'")[0];
const coreRow=id=>" INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, cohort, held, refresh_epoch, plan_epoch, failures, transport_streak, due_since, updated_at) VALUES ('"+id+"','core','tmdb',0,'complete','live',0,0,0,0,0,'"+T+"','"+T+"');";
const addFilm=(n,{ready=true,title='Film '+n,year=2000,core=ready}={})=>sqlite(file,"INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_"+n+"',1,'tmdb_"+n+"','"+title+"','"+T+"'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_"+n+"','letterboxd','lb"+n+"',1,0);"+(ready?" INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_"+n+"',1,"+year+",100,'s','p','u','[\"Drama\"]','{}','"+T+"');":"")+(core?coreRow('film:tmdb_'+n):''));
const observe=(key,{title,year=2000,status='verified',film=null,tmdb=null,run='prog-1'}={})=>sqlite(file,"INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, payload_json) VALUES ('active','"+key+"','active','"+run+"','"+normalize(title)+"','"+title+"',"+year+",1,'{}'); INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, media_kind, film_id, tmdb_id, decision_hash, payload_json) VALUES ('"+key+"','"+run+"',1,'"+status+"',"+(film?"'movie'":'NULL')+","+(film?"'"+film+"'":'NULL')+","+(tmdb?"'"+tmdb+"'":'NULL')+",'h','{}');");

// Pure decision table.
const found={verdict:'found',filmId:'film:tmdb_1'};
const tally=(positive,resolved,unknown)=>({positive,resolved,unknown});
const cov={provided:true,complete:true};
assert.equal(Settle.decideSettlement({occurrence:'removed',identity:found,metadata:'ready',coverage:cov,tally:tally(1,1,0)}).reason,'removed');
assert.equal(Settle.decideSettlement({occurrence:'superseded',identity:found,metadata:'ready',coverage:cov,tally:tally(1,1,0)}).reason,'superseded');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:{verdict:'unresolved'},metadata:'ready',coverage:cov,tally:tally(1,1,0)}).reason,'identity_unresolved');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:{verdict:'ambiguous'},metadata:'ready',coverage:cov,tally:tally(1,1,0)}).reason,'identity_ambiguous');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'pending',coverage:cov,tally:tally(1,1,0)}).reason,'metadata_pending');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'ready',coverage:{provided:false},tally:null}).reason,'coverage_pending','no coverage is never a terminal outcome');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'ready',coverage:{provided:true,complete:false},tally:null}).reason,'coverage_incomplete');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'ready',coverage:cov,tally:tally(1,1,1)}).reason,'showings_unknown','an assigned candidate does not hide an unknown one');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'ready',coverage:cov,tally:tally(1,1,0)}).servingState,'ready');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'ready',coverage:cov,tally:tally(0,1,0)}).state,'pending','candidates that are not this Film do not prove absence');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'ready',coverage:cov,tally:tally(0,0,0)}).state,'pending','an empty lookup does not prove absence');
assert.equal(Settle.decideSettlement({occurrence:'live',identity:found,metadata:'ready',coverage:{...cov,absentProven:true},tally:tally(0,0,0)}).servingState,'absent','only coverage that proves absence settles it');
// The assignment classifier: film_absent and every other unproven skip are unknown; an empty or malformed result is unknown.
const ok=(outcomes,skipped=[],reason=null)=>({outcomes,skipped,reason});
assert.equal(Settle.classifyAssignment(ok({assigned:1})),'positive');
assert.equal(Settle.classifyAssignment(ok({present:1})),'positive');
assert.equal(Settle.classifyAssignment(ok({film_absent:1},[{reason:'film_absent'}],'film_absent')),'unknown','film_absent is never availability and never absence');
assert.equal(Settle.classifyAssignment(ok({film_absent:1},[{reason:'film_absent'}],null)),'unknown','film_absent is unknown even when the guard reports no stop reason');
assert.equal(Settle.classifyAssignment(ok({assigned:1,slot_absent:1},[{reason:'slot_absent'}])),'unknown');
assert.equal(Settle.classifyAssignment(ok({slot_taken:1},[{reason:'slot_taken'}])),'not_ours');
assert.equal(Settle.classifyAssignment(ok({})),'unknown');
assert.equal(Settle.classifyAssignment(null),'unknown');
assert.equal(Settle.classifyAssignment({outcomes:null,skipped:[]}),'unknown');

// Fixtures: Film 1 has identity, metadata and a coverage; Film 2 has no metadata; Film 4 has no identity.
addFilm(1);addFilm(2,{ready:false});
const published=await publishFresh([film(1),film(2),film(4)],'three');
assert.equal(published.ok,true,JSON.stringify(published));
assert.equal((await record()).recorded,3);
// Production wiring: no coverage port. Every added receipt stays pending with a typed reason and a real due time; nothing settles.
const unwired=await settle();
assert.equal(unwired.ok,true,JSON.stringify(unwired));
assert.equal(unwired.settled,0);
assert.equal(state('lb1').reason,'coverage_pending');
assert.equal(state('lb2').reason,'metadata_pending');
assert.equal(state('lb4').reason,'identity_unresolved');
for(const lid of ['lb1','lb2','lb4']){assert.equal(state(lid).state,'pending');assert.equal(Date.parse(state(lid).due_at)>Date.now(),true);}
// Complete coverage with a positive guard result settles, ready first; the others stay pending and never block it.
const calls=[];
const later=n=>()=>Date.now()+n;
// The stub stands in for the guarded slot insert: like the real one it leaves the showing in the authoritative D1 row, which the terminal write then checks.
const positive=async(key,filmId)=>{calls.push([key,filmId]);sqlite(file,typedInsert('INSERT OR IGNORE',filmId,1,'discovery',key));return {outcomes:{assigned:1},skipped:[],reason:null};};
const withCoverage=(keys,extra={})=>async(filmId)=>({complete:true,keys,...extra});
const settled=await settle({clock:later(3600000),assign:positive,candidatesFor:withCoverage(['obs-1'])});
assert.equal(settled.ok,true,JSON.stringify(settled));
assert.deepEqual(calls,[['obs-1','film:tmdb_1']],'the guard is bound to the Film the candidate was selected for');
assert.equal(state('lb1').state,'settled');
assert.equal(state('lb1').serving_state,'ready');
assert.equal(state('lb2').state,'pending');
// An empty key list without a proof of absence stays unknown; a proof settles it as absent. An incomplete coverage stays pending.
addFilm(5);
const five=await publishFresh([film(1),film(2),film(4),film(5)],'four');
assert.equal(five.ok,true);
await record();
await settle({clock:later(7200000),assign:positive,candidatesFor:withCoverage([])});
assert.equal(state('lb5').reason,'showings_unknown');
await settle({clock:later(10800000),assign:positive,candidatesFor:async()=>({complete:false,keys:[]})});
assert.equal(state('lb5').reason,'coverage_incomplete');
await settle({clock:later(14400000),assign:positive,candidatesFor:withCoverage([],{absentProven:true})});
assert.equal(state('lb5').state,'settled');
assert.equal(state('lb5').serving_state,'absent');
// A mixed result (one assigned, one film_absent) stays pending.
addFilm(6);
await publishFresh([film(1),film(2),film(4),film(5),film(6)],'five');
await record();
const mixed=async key=>key==='k-a'?{outcomes:{assigned:1},skipped:[],reason:null}:{outcomes:{film_absent:1},skipped:[{reason:'film_absent'}],reason:'film_absent'};
await settle({clock:later(18000000),assign:mixed,candidatesFor:withCoverage(['k-a','k-b'])});
assert.equal(state('lb6').reason,'showings_unknown');
// A thrown assignment is unknown, never a settlement.
await settle({clock:later(21600000),assign:async()=>{throw new Error('boom');},candidatesFor:withCoverage(['k-a'])});
assert.equal(state('lb6').reason,'showings_unknown');

// AIR-1195 / ADR 0311: a removed Film that returns to the Watchlist gets no Discovery work: the receipt ends, nothing is looked up or assigned.
{
 fs.copyFileSync(file,path.join(root,'before-removed.sqlite'));
 const cursor=receiptCursor;
 addFilm(88);
 assert.equal((await publishFresh([film(1),film(2),film(4),film(5),film(6),film(88)],'removed-returns')).ok,true);
 await record();
 sqlite(file,"CREATE VIEW film_removed AS SELECT 'film:tmdb_88' AS film_id");
 const looked=[];
 const out=await settle({clock:later(25200000),assign:positive,candidatesFor:async filmId=>{looked.push(filmId);return {complete:false,keys:[]};}});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual([state('lb88').state,state('lb88').reason],['cancelled','film_removed']);
 assert.ok(!looked.includes('film:tmdb_88'));
 fs.copyFileSync(path.join(root,'before-removed.sqlite'),file);
 receiptCursor=cursor;
}

// Occurrence safety with real persistence: add v1 (lb7), remove v2, re-add v3. The v1 receipt is superseded and cannot settle on v3's membership; only the latest occurrence settles.
addFilm(7);
const members=[film(1),film(2),film(4),film(5),film(6)];
const v1=await publishFresh([...members,film(7)],'add7');
assert.equal(v1.ok,true);
await record();
const v2=await publishFresh(members,'remove7');
assert.equal(v2.ok,true);
await record();
const v3=await publishFresh([...members,film(7)],'readd7');
assert.equal(v3.ok,true);
await record();
const lb7=rows(file,"SELECT kind, watchlist_version AS version, state, reason FROM watchlist_discovery_ack WHERE lid='lb7' ORDER BY watchlist_version");
assert.deepEqual(lb7.map(r=>r.kind),['added','removed','added']);
await settle({clock:later(25200000),assign:positive,candidatesFor:withCoverage(['obs-7']),limit:25});
const after=rows(file,"SELECT kind, watchlist_version AS version, state, reason FROM watchlist_discovery_ack WHERE lid='lb7' ORDER BY watchlist_version");
assert.deepEqual(after.map(r=>[r.kind,r.state,r.reason]),[['added','cancelled','superseded'],['removed','cancelled','removal'],['added','settled',null]]);

// Race: the occurrence is removed between the coverage read and the terminal write. The write is refused inside the fenced batch and the receipt stays pending.
addFilm(8);
const raceBase=[...members,film(7)];
const added8=await publishFresh([...raceBase,film(8)],'add8');
assert.equal(added8.ok,true);
await record();
const racedOut=await settle({clock:later(28800000),assign:positive,candidatesFor:async()=>{const out=await publishFresh(raceBase,'gone8');assert.equal(out.ok,true);return {complete:true,keys:['obs-8']};}});
assert.equal(state('lb8').state,'pending','a removal between read and commit refuses the terminal write');
assert.equal(racedOut.refused>=1,true,JSON.stringify(racedOut));
// Race: the trusted claim moves to another Film between the identity read and the terminal write.
addFilm(9);
const added9=await publishFresh([...raceBase,film(9)],'add9');
assert.equal(added9.ok,true);
await record();
const claimRace=await settle({clock:later(32400000),assign:positive,candidatesFor:async()=>{sqlite(file,"UPDATE film_external_id SET trusted=0 WHERE value='lb9' AND scheme='letterboxd'");return {complete:true,keys:['obs-9']};}});
assert.equal(state('lb9').state,'pending','a moved identity refuses the terminal write');
assert.equal(claimRace.refused>=1,true,JSON.stringify(claimRace));

// The immutable receipt contract (migration 0059) on the production sequence: identity is bound by a pending write first, then the occurrence is cancelled. The stored identity must survive.
const live=[...raceBase,film(9)];
addFilm(10);
assert.equal((await publishFresh([...live,film(10)],'add10')).ok,true);
await record();
await settle({clock:later(40000000),assign:positive});
assert.deepEqual([state('lb10').state,state('lb10').reason,state('lb10').identity],['pending','coverage_pending','film:tmdb_10'],'identity is bound on a pending receipt');
assert.equal((await publishFresh(live,'rm10')).ok,true);
await record();
const cancelled=await settle({clock:later(50000000),assign:positive,limit:25});
assert.equal(cancelled.ok,true,JSON.stringify(cancelled));
assert.deepEqual([state('lb10').state,state('lb10').reason,state('lb10').identity],['cancelled','superseded','film:tmdb_10'],'the cancellation keeps the stored identity');
// The same with a superseding re-add: the older add is cancelled with its identity, the newer one stays pending.
addFilm(11);
assert.equal((await publishFresh([...live,film(11)],'add11')).ok,true);
await record();
await settle({clock:later(60000000),assign:positive});
assert.equal(state('lb11').identity,'film:tmdb_11');
assert.equal((await publishFresh(live,'rm11')).ok,true);
assert.equal((await publishFresh([...live,film(11)],'readd11')).ok,true);
await record();
await settle({clock:later(70000000),assign:positive,limit:25});
const lb11=rows(file,"SELECT kind, watchlist_version AS version, state, reason, identity FROM watchlist_discovery_ack WHERE lid='lb11' ORDER BY watchlist_version");
assert.deepEqual(lb11.map(r=>[r.kind,r.state,r.reason,r.identity]),[['added','cancelled','superseded','film:tmdb_11'],['removed','cancelled','removal',null],['added','pending','coverage_pending','film:tmdb_11']]);
// A trusted claim that moves after an identity was bound is never written over the receipt: typed `identity_changed`, stored identity kept, and it does not block other due work.
addFilm(13);addFilm(14,{ready:true});addFilm(15);
sqlite(file,"DELETE FROM film_external_id WHERE film_id='film:tmdb_14'");
assert.equal((await publishFresh([...live,film(11),film(13),film(15)],'add1315')).ok,true);
await record();
await settle({clock:later(80000000),assign:positive});
assert.equal(state('lb13').identity,'film:tmdb_13');
sqlite(file,"UPDATE film_external_id SET trusted=0 WHERE film_id='film:tmdb_13' AND scheme='letterboxd'; INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_14','letterboxd','lb13',1,0)");
const moved=await settle({clock:later(90000000),assign:positive,candidatesFor:withCoverage(['obs-x']),limit:25});
assert.equal(moved.ok,true,JSON.stringify(moved));
assert.deepEqual([state('lb13').state,state('lb13').reason,state('lb13').identity],['pending','identity_changed','film:tmdb_13'],'a moved claim stays pending with the stored identity');
assert.equal(state('lb15').state,'settled','other due work is not poisoned');
assert.equal(calls.some(([,filmId])=>filmId==='film:tmdb_13'),false,'nothing is assigned for a Film the receipt no longer names');
// A conflicting duplicate claim is ambiguity at the terminal write too (the guard matches the resolver).
addFilm(16);
assert.equal((await publishFresh([...live,film(11),film(13),film(15),film(16)],'add16')).ok,true);
await record();
const ambiguous=await settle({clock:later(100000000),assign:positive,candidatesFor:async()=>{sqlite(file,"INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_14','letterboxd','lb16',0,1)");return {complete:true,keys:['obs-16']};}});
assert.equal(state('lb16').state,'pending','a conflicting claim added before the commit refuses the terminal write');

// Error reporting: a thrown read keeps its reason and the progress so far; ok is never overwritten.
const flaky=path.join(root,'flaky.sqlite');
fs.copyFileSync(file,flaky);
const flakyDb=d1Standin(flaky);
let reads=0;
const failing={prepare:sql=>{if(/FROM film_external_id/.test(sql)&&++reads>1)throw new Error('d1 read failed');return flakyDb.prepare(sql);},batch:statements=>flakyDb.batch(statements)};
const failed=await Settle.settleReadyReceipts(failing,{leaseId:'lease-1',programmeGeneration:'prog-1',binding:stubBinding,assign:positive,clock:later(105000000),limit:25});
assert.equal(failed.ok,false,JSON.stringify(failed));
assert.equal(failed.reason,'unavailable');
assert.equal(typeof failed.pending,'number','the progress so far is reported');
// Coverage with unresolved candidates, an already held showing, cooldown, and proof that is re-checked at the terminal write.
const showFor=filmId=>sqlite(file,typedInsert('INSERT OR IGNORE',filmId,1,'epg',null));
const livePlus=extra=>[...live,film(11),film(13),film(15),film(16),...extra];
const nowAt=n=>later(n);
addFilm(30);addFilm(31);addFilm(32);addFilm(33);addFilm(34);
assert.equal((await publishFresh(livePlus([film(30),film(31),film(32),film(33),film(34)]),'add3034')).ok,true);
await record();
const coverageFor={
 'film:tmdb_30':{complete:true,keys:['k30'],unresolved:1},
 'film:tmdb_31':{complete:true,keys:[],unresolved:0,held:true},
 'film:tmdb_32':{complete:true,keys:['k32'],unresolved:1,nextDueMs:Date.now()+86400000*3},
 'film:tmdb_33':{complete:true,keys:[],unresolved:0},
};
showFor('film:tmdb_31');
await settle({clock:nowAt(130000000),assign:positive,candidatesFor:async filmId=>coverageFor[filmId]||{complete:true,keys:[],unresolved:0},limit:25});
assert.equal(state('lb30').reason,'showings_unknown','an assigned candidate does not hide an unresolved one');
assert.equal(state('lb31').state,'settled','a showing the generation already holds is positive evidence');
assert.equal(state('lb31').serving_state,'ready');
assert.equal(state('lb32').reason,'showings_unknown');
assert.equal(Date.parse(state('lb32').due_at)>=Date.now()+86400000*3-1000,true,'an unresolved candidate in cooldown sets the durable due time to its retry time');
assert.equal(state('lb33').reason,'showings_unknown','no candidate and no held showing is unknown, never absence');
// The terminal write re-checks the actual serving state: a showing that disappears between the read and the commit refuses it.
const vanishing=async(key,filmId)=>{const out=await positive(key,filmId);sqlite(file,"DELETE FROM published_epg_show WHERE film_id='"+filmId+"'");return out;};
await settle({clock:nowAt(140000000),assign:vanishing,candidatesFor:async()=>({complete:true,keys:['k34'],unresolved:0}),limit:25});
assert.equal(state('lb34').state,'pending','a showing that vanished before the commit refuses the terminal write');
// Populated fields without a terminal core part are not ready (ADR 0244 decision 7). The commit is not a success.
sqlite(file,"UPDATE catalog_enrichment_state SET status='due' WHERE film_id='film:tmdb_34' AND part='core'");
await settle({clock:nowAt(150000000),assign:positive,candidatesFor:async()=>({complete:true,keys:['k34'],unresolved:0}),limit:25});
assert.equal(state('lb34').reason,'metadata_pending','populated fields without a terminal core stay pending');
sqlite(file,"UPDATE catalog_enrichment_state SET status='complete' WHERE film_id='film:tmdb_34' AND part='core'");
sqlite(file,"DELETE FROM published_epg_show WHERE film_id='film:tmdb_34'");
// The EPG publication moves between the coverage read and the terminal write: the stale proof settles nothing, and the next pass under the new generation re-pins it.
sqlite(file,"DELETE FROM published_epg_show WHERE film_id='film:tmdb_34'");
const staleRun=await settle({clock:nowAt(160000000),assign:positive,candidatesFor:async()=>{sqlite(file,"UPDATE discovery_authority SET published_programme_run_id='prog-x'");return {complete:true,keys:['k34'],unresolved:0};},limit:25});
sqlite(file,"UPDATE discovery_authority SET published_programme_run_id='prog-1'");
assert.equal(state('lb34').state,'pending','a proof read under an earlier generation cannot settle');
assert.equal(staleRun.ok,false,JSON.stringify(staleRun));
await settle({clock:nowAt(170000000),assign:positive,candidatesFor:async()=>({complete:true,keys:['k34'],unresolved:0}),limit:25});
assert.equal(state('lb34').state,'settled','the next pass settles it');
// Terminal core with only some usable fields is ready. Typed absence stays distinct. A core-status drift between the read and the commit refuses the write.
addFilm(40,{year:2000});
sqlite(file,"UPDATE film_metadata SET synopsis=NULL, poster=NULL, url=NULL, genres_json='[]' WHERE film_id='film:tmdb_40'");
assert.equal((await publishFresh(livePlus([film(30),film(31),film(32),film(33),film(34),film(40)]),'add40')).ok,true);
await record();
await settle({clock:nowAt(180000000),assign:positive,candidatesFor:async()=>({complete:true,keys:['k40'],unresolved:0}),limit:25});
assert.equal(state('lb40').state,'settled','a terminal core with a usable partial field is ready');
addFilm(41,{core:false});
assert.equal((await publishFresh(livePlus([film(30),film(31),film(32),film(33),film(34),film(40),film(41)]),'add41')).ok,true);
await record();
await settle({clock:nowAt(190000000),assign:positive,candidatesFor:async()=>({complete:true,keys:['k41'],unresolved:0}),limit:25});
assert.equal(state('lb41').reason,'metadata_pending','no core row is not ready, however full the columns are');
addFilm(42);
assert.equal((await publishFresh(livePlus([film(30),film(31),film(32),film(33),film(34),film(40),film(41),film(42)]),'add42')).ok,true);
await record();
const drifted=await settle({clock:nowAt(200000000),assign:async(key,filmId)=>{sqlite(file,"UPDATE catalog_enrichment_state SET status='due', updated_at='2026-11-30T01:40:00.000Z' WHERE film_id='"+filmId+"' AND part='core'");return positive(key,filmId);},candidatesFor:async()=>({complete:true,keys:['k42'],unresolved:0}),limit:25});
assert.equal(drifted.ok,true,JSON.stringify(drifted));
assert.equal(state('lb42').state,'pending','a core read-set that moved before the commit is not settled');
sqlite(file,"UPDATE catalog_enrichment_state SET status='complete' WHERE film_id='film:tmdb_42' AND part='core'");
// The storage key `tmdb_<n>` differs from the canonical id; the typed columns carry the Film. A budget stop leaves the receipt pending and does not rewrite it.
addFilm(43);
sqlite(file,"INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_43','tmdb','43',1,0)");
assert.equal((await publishFresh(livePlus([film(30),film(31),film(32),film(33),film(34),film(40),film(41),film(42),film(43)]),'add43')).ok,true);
await record();
const due43=state('lb43').due_at;
await settle({clock:nowAt(210000000),assign:positive,shouldStop:()=>true,limit:25});
assert.equal(state('lb43').state,'pending');
assert.equal(state('lb43').due_at,due43,'a stop before the receipt leaves its due time');
sqlite(file,typedInsert('INSERT','tmdb_43',9,'discovery',null));
const limited=d1Standin(file,{exprDepth:100,maxBinds:100});
const bridged=await Settle.settleReadyReceipts(limited,{leaseId:'lease-1',programmeGeneration:'prog-1',binding:stubBinding,assign:positive,clock:nowAt(220000000),candidatesFor:async filmId=>heldProof(filmId),limit:25});
assert.equal(bridged.ok,true,JSON.stringify(bridged));
assert.equal(state('lb43').state,'settled','a row stored under a tmdb key settles by its typed Film, and the terminal statement fits the provider limits');
// A terminal core whose current anchors report every field absent is typed absence, distinct from ready and from a missing core.
addFilm(46,{ready:false,core:false});
const digest46=await anchorDigest(computeAnchors([{scheme:'letterboxd',value:'lb46',trusted:1,conflicting:0,otherOwner:false,retired:false}]));
sqlite(file,"INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, cohort, held, refresh_epoch, plan_epoch, failures, transport_streak, due_since, updated_at, film_json) VALUES ('film:tmdb_46','core','letterboxd',0,'complete','live',0,0,0,0,0,'"+T+"','"+T+"','"+JSON.stringify({coverage:{anchorDigest:digest46,absent:['year','runtime','synopsis','poster','url','genres']}}).replaceAll("'","''")+"')");
assert.equal((await publishFresh(livePlus([film(30),film(31),film(32),film(33),film(34),film(40),film(41),film(42),film(43),film(46)]),'add46')).ok,true);
await record();
await settle({clock:nowAt(230000000),assign:positive,candidatesFor:async()=>({complete:true,keys:['k46'],unresolved:0,held:true}),limit:25});
assert.equal(state('lb46').reason,'typed_absence','a typed source absence is pending and is not treated as ready');
assert.equal(state('lb46').state,'pending');
// A held showing plus an unresolved adjacent-year candidate stays pending. The show is only the assigned side.
addFilm(47);
assert.equal((await publishFresh(livePlus([film(30),film(31),film(32),film(33),film(34),film(40),film(41),film(42),film(43),film(46),film(47)]),'add47')).ok,true);
await record();
await settle({clock:nowAt(240000000),assign:positive,candidatesFor:async()=>({complete:true,keys:['k47'],unresolved:1,held:true}),limit:25});
assert.equal(state('lb47').reason,'showings_unknown','a held showing does not hide an unresolved adjacent-year candidate');
assert.equal(state('lb47').state,'pending');
const prior=[30,31,32,33,34,40,41,42,43,46,47].map(film);
// The deadline moves during coverage, after the lookup has started. No assignment and no acknowledgement batch.
addFilm(48);
assert.equal((await publishFresh(livePlus([...prior,film(48)]),'add48')).ok,true);
await record();
const due48=state('lb48').due_at;
let covered=false,assigned48=0;
await settle({clock:nowAt(250000000),limit:25,shouldStop:()=>covered,candidatesFor:async()=>{covered=true;return {complete:true,keys:['k48'],unresolved:0,held:true};},assign:async()=>{assigned48++;return positive();}});
assert.equal(assigned48,0,'coverage crossing the deadline starts no assignment');
assert.equal(state('lb48').state,'pending');
assert.equal(state('lb48').due_at,due48,'a coverage stop writes no acknowledgement');
// The deadline moves during the last assignment. The receipt stays pending; the assignment is not a terminal ack.
addFilm(49);
assert.equal((await publishFresh(livePlus([...prior,film(48),film(49)]),'add49')).ok,true);
await record();
const due49=state('lb49').due_at;
let ran49=false;
await settle({clock:nowAt(260000000),limit:25,shouldStop:()=>ran49,candidatesFor:async()=>({complete:true,keys:['k49'],unresolved:0,held:false}),assign:async()=>{ran49=true;return {outcomes:{assigned:1},skipped:[],reason:null};}});
assert.equal(ran49,true);
assert.equal(state('lb49').state,'pending');
assert.equal(state('lb49').due_at,due49,'an assignment that crosses the deadline does not start an acknowledgement');
// A re-pin that fits is kept; the terminal transition after it does not start once the deadline has moved.
addFilm(50);
assert.equal((await publishFresh(livePlus([...prior,film(48),film(49),film(50)]),'add50')).ok,true);
await record();
sqlite(file,"UPDATE watchlist_discovery_ack SET programme_generation='prog-old', revision=revision+1, updated_at='"+T+"' WHERE lid='lb50' AND kind='added'; UPDATE watchlist_discovery_ack SET due_at='2099-01-01T00:00:00.000Z', revision=revision+1, updated_at='"+T+"' WHERE state='pending' AND lid<>'lb50'");
let batches50=0;
const counting={prepare:text=>db.prepare(text),batch:statements=>{batches50++;return db.batch(statements);}};
await Settle.settleReadyReceipts(counting,{leaseId:'lease-1',programmeGeneration:'prog-1',binding:stubBinding,clock:nowAt(270000000),limit:25,shouldStop:()=>batches50>=1,assign:positive,candidatesFor:async filmId=>heldProof(filmId)});
assert.equal(batches50,1,'the terminal transition does not start a second batch after the re-pin');
assert.equal(state('lb50').state,'pending');
assert.equal(state('lb50').reason,'repinned');
// The deadline moves during the acknowledgement's own reads, after send has been entered. No batch starts and the stored receipt is untouched.
addFilm(56);
assert.equal((await publishFresh(livePlus([...prior,film(48),film(49),film(50),film(56)]),'add56')).ok,true);
await record();
sqlite(file,"UPDATE watchlist_discovery_ack SET due_at='2099-01-01T00:00:00.000Z', revision=revision+1, updated_at='"+T+"' WHERE state='pending' AND lid<>'lb56'");
const before56=state('lb56');
let prep56=false,batches56=0,commits56=0;
const preparing={prepare(text){if(String(text).includes('published_programme_run_id FROM discovery_authority'))prep56=true;return db.prepare(text);},batch(statements){batches56++;return db.batch(statements);}};
await Settle.settleReadyReceipts(preparing,{leaseId:'lease-1',programmeGeneration:'prog-1',binding:stubBinding,clock:nowAt(280000000),limit:25,shouldStop:()=>prep56,timedCommit:async write=>{commits56++;return write();},assign:positive,candidatesFor:async()=>({complete:true,keys:[],unresolved:1,held:false})});
assert.equal(prep56,true,'the acknowledgement read the authority before deciding to write');
assert.equal(batches56,0,'a deadline during acknowledgement preparation starts no batch');
assert.equal(commits56,0,'the timed commit is not entered once preparation has crossed the deadline');
assert.equal(state('lb56').state,'pending');
assert.equal(state('lb56').due_at,before56.due_at,'the stored receipt is unchanged');
assert.equal(state('lb56').revision,before56.revision);

// An old-generation pending receipt is cancelled under the current lease: a lawful pending re-pin first, then the terminal write that keeps the stored generation.
addFilm(20);
assert.equal((await publishFresh([...live,film(11),film(13),film(15),film(16),film(20)],'add20')).ok,true);
await record();
await settle({clock:later(110000000),assign:positive});
assert.equal(state('lb20').identity,'film:tmdb_20');
const before20=rows(file,"SELECT programme_generation AS programme, revision FROM watchlist_discovery_ack WHERE lid='lb20'")[0];
assert.equal(before20.programme,'prog-1');
sqlite(file,"UPDATE discovery_authority SET programme_run_id='prog-2', published_programme_run_id='prog-2'; UPDATE discovery_lease SET programme_run_id='prog-2'; UPDATE published_epg_authority SET programme_run_id='prog-2';");
assert.equal((await publishFresh([...live,film(11),film(13),film(15),film(16)],'rm20')).ok,true);
assert.equal((await drainReceipts(db,'prog-2')).ok,true);
const repinned=await Settle.settleReadyReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-2',binding:stubBinding,assign:positive,clock:later(120000000),limit:25});
assert.equal(repinned.ok,true,JSON.stringify(repinned));
const after20=rows(file,"SELECT state, reason, identity, programme_generation AS programme, revision FROM watchlist_discovery_ack WHERE lid='lb20' AND kind='added'")[0];
assert.deepEqual([after20.state,after20.reason,after20.identity,after20.programme],['cancelled','superseded','film:tmdb_20','prog-2'],'cancelled under the current generation, identity kept');
assert.equal(after20.revision,before20.revision+2,'one pending re-pin and one terminal transition');
// Typed references are on. A real assignment writes the legacy storage key and the canonical Film as different ids. Settlement is positive only while the binder still authorizes that tuple, and the terminal statement stays inside the provider limits.
sqlite(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
const typedEnv=Object.assign(d1Standin(file,{exprDepth:100,maxBinds:100}),{AVAILABILITY_SOURCE_REFS:'on',discoveryLease:{id:'lease-1'}});
const prove=(filmId)=>CoverageLookup(filmId);
async function CoverageLookup(filmId){return (await import('../src/watchlist-discovery-coverage.js')).lookupCoverage(typedEnv,{filmId,programmeGeneration:'prog-2',normalize,binding:Binding});}
const arm=async n=>{
 addFilm(n);
 sqlite(file,"INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_"+n+"','tmdb','"+n+"',1,0); INSERT INTO canonical_revision (kind, id, revision, updated_at) VALUES ('film','film:tmdb_"+n+"',1,'"+T+"')");
 const key='typed '+n+'|2000';
 sqlite(file,"INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, confirmed_tmdb_id, payload_json) VALUES ('active','"+key+"','active','prog-2','typed "+n+"','Typed "+n+"',2000,1,'"+n+"','{}'); INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, media_kind, film_id, tmdb_id, decision_hash, payload_json) VALUES ('"+key+"','prog-2',1,'verified','movie','film:tmdb_"+n+"','"+n+"','h','{\"status\":\"verified\",\"tmdbId\":\""+n+"\"}'); INSERT INTO discovery_observation_show (source_key, observation_key, ordinal, channel_id, channel, start_ms, end_ms) VALUES ('active','"+key+"',0,'c','C',"+(n*100000)+","+(n*100000+5400000)+")");
 assert.equal((await publishFresh([film(n)],'typed'+n)).ok,true);
 assert.equal((await drainReceipts(typedEnv,'prog-2')).ok,true);
 const assigned=await Authority.assignObservationSlots(typedEnv,{observationKey:key,programmeRunId:'prog-2',expectedFilmId:'film:tmdb_'+n,},{lease:{id:'lease-1'},availabilityBinding:Binding});
 return {key,assigned};
};
const armed=await arm(51);
assert.equal(armed.assigned.outcomes.assigned,1,'the real binder assigns the observation');
assert.deepEqual(rows(file,"SELECT film_id, canonical_film_id, source_tmdb FROM published_epg_show WHERE match_reason='typed 51|2000'"),[{film_id:'tmdb_51',canonical_film_id:'film:tmdb_51',source_tmdb:'51'}],'the storage key and the canonical Film are different ids');
const settled51=await Settle.settleReadyReceipts(typedEnv,{leaseId:'lease-1',programmeGeneration:'prog-2',assign:positive,clock:later(130000000),candidatesFor:prove,limit:25});
assert.equal(settled51.ok,true,JSON.stringify(settled51));
assert.equal(state('lb51').state,'settled','the terminal fence accepts the binder plan and fits the provider limits');
const armed52=await arm(52);
assert.equal(armed52.assigned.outcomes.assigned,1);
sqlite(file,"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('ret-52','film:tmdb_52','retire','lb52','52','7','{}','{\"by\":\"owner\",\"at\":\""+T+"\",\"source\":\"t\"}','owner_request','{}','"+T+"')");
const refused52=await Settle.settleReadyReceipts(typedEnv,{leaseId:'lease-1',programmeGeneration:'prog-2',assign:positive,clock:later(140000000),candidatesFor:prove,limit:25});
assert.equal(refused52.ok,true,JSON.stringify(refused52));
assert.equal(state('lb52').state,'pending','a later retirement is not a terminal acknowledgement');
assert.notEqual(state('lb52').state,'settled');
sqlite(file,"UPDATE published_epg_show SET canonical_film_id=NULL WHERE film_id='tmdb_52'");
assert.equal((await prove('film:tmdb_52')).held,false,'a NULL attachment is not positive proof');
// Same chunk, zero held shows. Settlement itself assigns through the real guard, then proves the row it just wrote. A NULL attachment after that write stays pending.
const realAssign=(key,filmId)=>Authority.assignObservationSlots(typedEnv,{observationKey:key,programmeRunId:'prog-2',expectedFilmId:filmId},{lease:{id:'lease-1'},availabilityBinding:Binding});
const onlyDue=lid=>sqlite(file,"UPDATE watchlist_discovery_ack SET due_at='2099-01-01T00:00:00.000Z', revision=revision+1, updated_at='"+T+"' WHERE state='pending' AND lid<>'"+lid+"'");
const stage=async n=>{
 addFilm(n);
 sqlite(file,"INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_"+n+"','tmdb','"+n+"',1,0); INSERT INTO canonical_revision (kind, id, revision, updated_at) VALUES ('film','film:tmdb_"+n+"',1,'"+T+"')");
 const key='film '+n+'|2000';
 sqlite(file,"INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, confirmed_tmdb_id, payload_json) VALUES ('active','"+key+"','active','prog-2','film "+n+"','Film "+n+"',2000,1,'"+n+"','{}'); INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, media_kind, film_id, tmdb_id, decision_hash, payload_json) VALUES ('"+key+"','prog-2',1,'verified','movie','film:tmdb_"+n+"','"+n+"','h','{\"status\":\"verified\",\"tmdbId\":\""+n+"\"}'); INSERT INTO discovery_observation_show (source_key, observation_key, ordinal, channel_id, channel, start_ms, end_ms) VALUES ('active','"+key+"',0,'c','C',"+(n*100000)+","+(n*100000+5400000)+")");
 assert.equal((await publishFresh([film(n)],'same'+n)).ok,true);
 assert.equal((await drainReceipts(typedEnv,'prog-2')).ok,true);
 onlyDue('lb'+n);
 return key;
};
const key53=await stage(53);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM published_epg_show WHERE film_id='tmdb_53'")[0].n,0,'settlement starts with no held showing');
const settled53=await Settle.settleReadyReceipts(typedEnv,{leaseId:'lease-1',programmeGeneration:'prog-2',assign:realAssign,clock:later(150000000),candidatesFor:prove,binding:Binding,limit:25});
assert.equal(settled53.ok,true,JSON.stringify(settled53));
assert.equal(state('lb53').state,'settled','a showing assigned in this chunk settles in this chunk');
assert.deepEqual(rows(file,"SELECT film_id, canonical_film_id, source_tmdb FROM published_epg_show WHERE match_reason='"+key53+"'"),[{film_id:'tmdb_53',canonical_film_id:'film:tmdb_53',source_tmdb:'53'}]);
const key54=await stage(54);
const assignThenDrop=async(key,filmId)=>{const result=await realAssign(key,filmId);sqlite(file,"UPDATE published_epg_show SET canonical_film_id=NULL WHERE film_id='tmdb_54'");return result;};
const dropped54=await Settle.settleReadyReceipts(typedEnv,{leaseId:'lease-1',programmeGeneration:'prog-2',assign:assignThenDrop,clock:later(160000000),candidatesFor:prove,binding:Binding,limit:25});
assert.equal(dropped54.ok,true,JSON.stringify(dropped54));
assert.equal(rows(file,"SELECT canonical_film_id FROM published_epg_show WHERE match_reason='"+key54+"'")[0].canonical_film_id,null);
assert.equal(state('lb54').state,'pending','a NULL attachment after the assignment is not a terminal acknowledgement');
assert.notEqual(state('lb54').state,'settled');
// ADR 0278, through the real lookup. An unreleased Film (later year, or no year) settles absent even with an unverified exact-title candidate; a released one with the same candidate stays unknown.
// A verified candidate whose slot guard answers film_absent is evidence and stays unknown for an unreleased Film too.
{
 const Coverage=await import('../src/watchlist-discovery-coverage.js');
 const real=filmId=>Coverage.lookupCoverage(db,{filmId,programmeGeneration:'prog-2',normalize});
 const later2=new Date().getUTCFullYear()+2;
 addFilm(71,{title:'Future',year:later2});addFilm(72,{title:'Undated',year:'NULL'});addFilm(73,{title:'Released',year:2000});addFilm(74,{title:'Seen',year:later2});
 observe('future|',{title:'Future',year:'NULL',status:'no_confident_match',run:'prog-2'});observe('undated|',{title:'Undated',year:'NULL',status:'no_confident_match',run:'prog-2'});
 observe('released|2000',{title:'Released',status:'no_confident_match',run:'prog-2'});observe('seen|',{title:'Seen',year:'NULL',film:'film:tmdb_74',tmdb:'74',run:'prog-2'});
 assert.equal((await publishFresh([film(71),film(72),film(73),film(74)],'unreleased')).ok,true);
 assert.equal((await drainReceipts(db,'prog-2')).ok,true);
 for(let pass=0;pass<4;pass++)await settle({clock:later(200000000+pass*3600000),limit:25,programmeGeneration:'prog-2',assign:async()=>({outcomes:{film_absent:1},skipped:[{reason:'film_absent'}],reason:'film_absent'}),candidatesFor:real});
 for(const lid of ['lb71','lb72'])assert.deepEqual([state(lid).state,state(lid).serving_state],['settled','absent'],lid);
 assert.deepEqual([state('lb73').state,state('lb73').reason],['pending','showings_unknown']);
 assert.deepEqual([state('lb74').state,state('lb74').reason],['pending','showings_unknown']);
 // A LATER publication holds a showing of the settled `absent` Film: the Watchlist read joins it by the TMDB id and reads no receipt, and the readout lists no receipt for the Film.
 const {composeWatchlist}=await import('../src/domain/watchlist-composition.js');
 const later3={channel:'Ch',channelId:'c',start:Date.now()+86400000,end:Date.now()+93600000};
 const shown=composeWatchlist({snapshot:{version:1,films:[{ordinal:0,lid:'lb71',title:'Future',year:later2,url:'https://letterboxd.com/film/future/'}],observedAt:FRESH,filmCount:1},generation:{watchlist:{films:[]},programme:{films:[],catalogFilms:[{id:'tmdb_71',tmdbId:71,shows:[later3]}]}},identityByLid:{lb71:71}});
 assert.equal(shown.doc.films[0].shows.length,1,'a showing of a later publication is displayed after an `absent` settlement');
 const {readServingReadout}=await import('../src/watchlist-discovery-serving.js');
 sqlite(file,"CREATE INDEX IF NOT EXISTS watchlist_discovery_ack_lid ON watchlist_discovery_ack(lid, watchlist_version); CREATE INDEX IF NOT EXISTS watchlist_change_lid ON watchlist_change(lid)");
 const pin=rows(file,"SELECT s.version AS version, s.snapshot_id AS snapshotId FROM watchlist_current c JOIN watchlist_snapshot s ON s.version=c.version")[0];
 const readout=await readServingReadout(db,{programmeGeneration:'prog-2',snapshot:pin,memberLids:['lb71','lb72','lb73','lb74']});
 assert.equal(readout.ok,true,JSON.stringify(readout));
 assert.equal(JSON.stringify(readout).includes('"lb73"'),true,'control: a pending receipt is listed');
 assert.equal(JSON.stringify(readout).includes('"lb71"'),false);
}
console.log('watchlist discovery settle ok');
