// AIR-697 / ADR 0232: the owner settles due receipts from trusted identity, stored metadata and the guarded slot assignment; unknown stays pending and absence needs proven coverage.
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

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-settle-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const chain=upTo=>names.filter(name=>name<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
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
sqlite(base,fs.readFileSync('migrations/0059_watchlist_discovery_ack.sql','utf8'));
const refused=path.join(root,'refused.sqlite');
fs.copyFileSync(base,refused);
assert.notEqual(sqliteSync(['-bail',refused],{input:fs.readFileSync('migrations/0059_watchlist_discovery_ack.sql','utf8'),encoding:'utf8'}).status,0);
sqlite(base,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1; UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='prog-1', published_programme_run_id='prog-1' WHERE id=1; UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(Date.now()+86400000)+", programme_run_id='prog-1' WHERE id=1; UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='prog-1' WHERE id=1;");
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

const rec=(overrides={})=>Ack.recordPendingReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-1',now:NOW,...overrides});

const normalize=value=>String(value).toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const clock=()=>Date.now()+300000;
const FRESH=new Date().toISOString();
// A fresh closed slot, so the ten-minute ceiling is not already past for the control cases.
sqlite(file,"INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('2026-12-02T1200','"+FRESH+"',1,'instf',3,'finished','done','runf',0,0,NULL,NULL,NULL,'finished','"+FRESH+"','committed','"+FRESH+"',NULL,'done','"+FRESH+"','"+FRESH+"','"+FRESH+"',1,'writef');");
const publishFresh=(films,id)=>Watchlist.publishSnapshot(db,films,{scanId:id,observedAt:FRESH,runId:'run-'+id,slotKey:'2026-12-02T1200'},{now:Date.now(),epoch:3});
const record=()=>Ack.recordPendingReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-1'});
const settle=(extra={})=>Settle.settleReadyReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-1',normalize,assign:async()=>({outcomes:{},skipped:[],reason:null}),clock,...extra});
const state=lid=>rows(file,"SELECT state, reason, identity, metadata_state, serving_state, breach, revision, due_at FROM watchlist_discovery_ack WHERE lid='"+lid+"'")[0];
const addFilm=(n,{ready=true,title='Film '+n,year=2000}={})=>sqlite(file,"INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_"+n+"',1,'tmdb_"+n+"','"+title+"','"+T+"'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_"+n+"','letterboxd','lb"+n+"',1,0);"+(ready?" INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_"+n+"',1,"+year+",100,'s','p','u','[\"Drama\"]','{}','"+T+"');":""));
const observe=(key,{title,year=2000,status='verified',film=null,tmdb=null,run='prog-1'}={})=>sqlite(file,"INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, payload_json) VALUES ('active','"+key+"','active','"+run+"','"+normalize(title)+"','"+title+"',"+year+",1,'{}'); INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, media_kind, film_id, tmdb_id, decision_hash, payload_json) VALUES ('"+key+"','"+run+"',1,'"+status+"',"+(film?"'movie'":'NULL')+","+(film?"'"+film+"'":'NULL')+","+(tmdb?"'"+tmdb+"'":'NULL')+",'h','{}');");

// Pure decision table.
const found={verdict:'found',filmId:'film:tmdb_1'};
assert.equal(Settle.decideSettlement({member:false,identity:found,metadata:'ready',slots:{assigned:0,resolved:0,unknown:0},drained:true}).reason,'removed');
assert.equal(Settle.decideSettlement({member:true,identity:{verdict:'unresolved'},metadata:'ready',slots:{assigned:0,resolved:0,unknown:0}}).reason,'identity_unresolved');
assert.equal(Settle.decideSettlement({member:true,identity:{verdict:'ambiguous'},metadata:'ready',slots:{assigned:0,resolved:0,unknown:0}}).reason,'identity_ambiguous');
assert.equal(Settle.decideSettlement({member:true,identity:found,metadata:'pending',slots:{assigned:0,resolved:0,unknown:0}}).reason,'metadata_pending');
assert.equal(Settle.decideSettlement({member:true,identity:found,metadata:'ready',slots:{assigned:1,resolved:1,unknown:1}}).reason,'showings_unknown','one unknown candidate keeps it pending even beside an assigned one');
assert.equal(Settle.decideSettlement({member:true,identity:found,metadata:'ready',slots:{assigned:1,resolved:1,unknown:0}}).servingState,'ready');
assert.equal(Settle.decideSettlement({member:true,identity:found,metadata:'ready',slots:{assigned:0,resolved:1,unknown:0}}).servingState,'absent');
assert.equal(Settle.decideSettlement({member:true,identity:found,metadata:'ready',slots:{assigned:0,resolved:0,unknown:0},drained:false}).state,'pending','an empty lookup is not proof of absence');
assert.equal(Settle.decideSettlement({member:true,identity:found,metadata:'ready',slots:{assigned:0,resolved:0,unknown:0},drained:true}).servingState,'absent');

// Existing Film with stored metadata and a verified observation: settled once, through the guarded assignment.
addFilm(1);addFilm(2,{ready:false});addFilm(3);
observe('obs-1',{title:'Film 1',film:'film:tmdb_1',tmdb:'1'});
observe('obs-3-unverified',{title:'Film 3',status:null});
const published=await publishFresh([film(1),film(2),film(3),film(4)],'four');
assert.equal(published.ok,true,JSON.stringify(published));
assert.equal((await record()).recorded,4);
const assigned=[];
const ready=await settle({assign:async key=>{assigned.push(key);return {outcomes:{assigned:2},skipped:[],reason:null};}});
assert.equal(ready.ok,true,JSON.stringify(ready));
assert.deepEqual(assigned,['obs-1'],'only the verified candidate of this Film goes through the slot guard');
assert.deepEqual(state('lb1'),{state:'settled',reason:null,identity:'film:tmdb_1',metadata_state:'ready',serving_state:'ready',breach:null,revision:2,due_at:state('lb1').due_at});
// Not ready items never block a ready one and carry a real next due time.
assert.equal(state('lb2').reason,'metadata_pending');
assert.equal(state('lb3').reason,'showings_unknown','an unverified candidate is unknown, never absent');
assert.equal(state('lb4').reason,'identity_unresolved');
for(const lid of ['lb2','lb3','lb4']){assert.equal(state(lid).state,'pending');assert.equal(Date.parse(state(lid).due_at)>Date.now(),true);}
assert.equal(ready.settled,1);
assert.equal(ready.pending,3);
// A settled receipt is not read again; a repeat changes nothing (idempotent).
const repeat=await settle();
assert.equal(repeat.settled,0);
assert.equal(state('lb1').revision,2);
// A receipt that is not yet due is left alone.
assert.equal((await Settle.settleReadyReceipts(db,{leaseId:'lease-1',programmeGeneration:'prog-1',normalize,assign:async()=>{throw new Error('never');},clock:()=>Date.now()})).pending,0);
// Metadata arrives: the next due slice settles it as absent only with proven coverage; without it the film stays unknown.
sqlite(file,"INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_2',1,2000,100,'s','p','u','[\"Drama\"]','{}','"+T+"');");
const later=()=>Date.now()+3600000;
await settle({clock:later});
assert.equal(state('lb2').reason,'showings_unknown','no candidate and no proven coverage is unknown');
await settle({clock:()=>Date.now()+7200000,drained:true});
assert.equal(state('lb2').state,'settled');
assert.equal(state('lb2').serving_state,'absent');
// A removal cancels only its own occurrence: lb4 leaves the Watchlist and is cancelled, lb3 stays.
const removed=await publishFresh([film(1),film(2),film(3)],'three');
assert.equal(removed.ok,true,JSON.stringify(removed));
assert.equal((await record()).ok,true);
await settle({clock:()=>Date.now()+10800000,drained:true});
assert.equal(state('lb4').state,'cancelled');
assert.equal(state('lb4').reason,'removed');
assert.equal(state('lb3').state,'pending');
assert.equal(rows(file,"SELECT state FROM watchlist_discovery_ack WHERE kind='removed' AND lid='lb4'")[0].state,'cancelled','the removal occurrence itself settles as cancelled');
// Ceiling: a receipt whose closed slot is older than ten minutes carries a typed breach while pending, and a breach is never a success.
assert.equal(state('lb3').breach,'ceiling');
console.log('watchlist discovery settle ok');
