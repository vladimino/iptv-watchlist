// AIR-697 / ADR 0232: a pending acknowledgement is a receipt, the watermark does not leap, and retention does not delete the receipt.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Ack from '../src/watchlist-discovery-ack.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-ack-'));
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
sqlite(base,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1; UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(NOW+3600000)+", programme_run_id='prog-1' WHERE id=1;");
const slot="INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('"+SLOT+"','"+T+"',1,'inst',1,'finished','done','run',0,0,NULL,NULL,NULL,'finished','"+T+"','committed','"+T+"',NULL,'done','"+T+"','"+T+"','"+T+"',1,'write');";
sqlite(base,slot);
sqlite(base,"INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,NULL,'"+T+"',1,'write');");

const file=path.join(root,'work.sqlite');
fs.copyFileSync(base,file);
const db=d1Standin(file);
fs.copyFileSync(base,path.join(root,'early.sqlite'));
assert.equal((await Ack.installWatermark(d1Standin(path.join(root,'early.sqlite')),{now:NOW})).outcome,'installed');
const captured=path.join(root,'captured.sqlite');
fs.copyFileSync(base,captured);
sqlite(captured,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='"+T+"' WHERE id=1;");
assert.equal((await Ack.installWatermark(d1Standin(captured),{now:NOW})).reason,'captured');
const installed=await Ack.installWatermark(db,{now:NOW});
assert.equal(installed.outcome,'installed');
assert.equal(installed.version,0);
assert.equal(rows(file,"SELECT mode FROM watchlist_discovery_wake")[0].mode,'capture');

const publish=(films,id)=>Watchlist.publishSnapshot(db,films,{scanId:id,observedAt:T,runId:'run-'+id,slotKey:SLOT},{now:NOW});
const ack=(snapshotId,kind,lid,version,extra={})=>Ack.acknowledgeChange(db,{snapshotId,kind,lid,version,state:'pending',dueAt:DUE,programmeGeneration:'prog-1',identity:'film:'+lid,...extra},{now:NOW,leaseId:'lease-1'});
const first=await publish([film(1),film(2)],'two');
assert.equal(first.ok,true);
for(const change of rows(file,"SELECT kind, lid FROM watchlist_change WHERE snapshot_id='"+first.snapshotId+"'")){
 assert.equal((await ack(first.snapshotId,change.kind,change.lid,1)).ok,true);
}
assert.equal((await Ack.acknowledgeChange(db,{snapshotId:first.snapshotId,kind:'added',lid:'forged',version:1,state:'pending',dueAt:DUE,programmeGeneration:'prog-1',identity:'film:forged'},{now:NOW,leaseId:'lease-1'})).reason,'conflict');
const hole=path.join(root,'hole.sqlite');
fs.copyFileSync(file,hole);
sqlite(hole,"DELETE FROM watchlist_effect WHERE snapshot_id='"+first.snapshotId+"'; DELETE FROM watchlist_change WHERE snapshot_id='"+first.snapshotId+"'; DELETE FROM watchlist_member WHERE snapshot_id='"+first.snapshotId+"'; DELETE FROM watchlist_snapshot WHERE snapshot_id='"+first.snapshotId+"';");
assert.equal((await Ack.reconcileHandoff(d1Standin(hole),{now:NOW})).reason,'gap');
assert.equal((await ack(first.snapshotId,'added','lb1',1,{expectedIdentity:'film:lb1',expectedProgramme:'nope',dueAt:DUE})).reason,'conflict');
const summary=await Ack.readHandoffSummary(db);
assert.equal(summary.pendingAck>=1,true);
assert.equal(summary.nextDue,DUE);
const advanced=await Ack.reconcileHandoff(db,{now:NOW});
assert.equal(advanced.outcome,'advanced');
assert.equal(advanced.version,1);
assert.equal(rows(file,"SELECT state FROM watchlist_discovery_ack WHERE lid='lb1'")[0].state,'pending','the handoff is done while the film is still pending');
const swapped=await publish([film(2),film(1)],'swap');
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_change WHERE snapshot_id='"+swapped.snapshotId+"'")[0].n,0);
const empty=await Ack.reconcileHandoff(db,{now:NOW});
assert.equal(empty.outcome,'advanced');
assert.equal(empty.version,2);
const third=await publish([film(2),film(1),film(3)],'three');
const added=rows(file,"SELECT kind, lid FROM watchlist_change WHERE snapshot_id='"+third.snapshotId+"'")[0];
sqlite(file,"UPDATE watchlist_effect SET status='done', receipt='discovery-ack', done_at='"+T+"' WHERE snapshot_id='"+third.snapshotId+"' AND effect='discovery_handoff';");
assert.equal((await ack(third.snapshotId,added.kind,added.lid,3)).ok,true);
assert.equal((await Ack.reconcileHandoff(db,{now:NOW})).outcome,'advanced','a done handoff whose watermark did not move is recovered');
assert.notEqual(sqliteSync(['-bail',file],{input:"UPDATE watchlist_discovery_watermark SET version=version+1, updated_at='"+T+"' WHERE id=1;",encoding:'utf8'}).status,0,'the watermark cannot pass the current version');

sqlite(file,"UPDATE discovery_lease SET programme_run_id='prog-2' WHERE id=1;");
const repin=await Ack.acknowledgeChange(db,{snapshotId:first.snapshotId,kind:'added',lid:'lb1',version:1,state:'pending',dueAt:DUE,programmeGeneration:'prog-2',identity:'film:lb1',expectedIdentity:'film:lb1',expectedProgramme:'prog-1'},{now:NOW,leaseId:'lease-1'});
assert.equal(repin.ok,true,JSON.stringify(repin));
sqlite(file,"UPDATE discovery_lease SET programme_run_id='prog-2' WHERE id=1;");
const settled=await Ack.acknowledgeChange(db,{snapshotId:first.snapshotId,kind:'added',lid:'lb1',version:1,state:'settled',programmeGeneration:'prog-2',identity:'film:lb1',expectedIdentity:'film:lb1',expectedProgramme:'prog-2'},{now:NOW,leaseId:'lease-1'});
assert.equal(settled.ok,true,JSON.stringify(settled));
const replay=await Ack.acknowledgeChange(db,{snapshotId:first.snapshotId,kind:'added',lid:'lb1',version:1,state:'cancelled',programmeGeneration:'prog-2',identity:'film:lb1',expectedIdentity:'film:lb1',expectedProgramme:'prog-2'},{now:NOW,leaseId:'lease-1'});
assert.equal(replay.reason,'conflict');

sqlite(file,"UPDATE discovery_lease SET programme_run_id='prog-1' WHERE id=1;");
let list=[film(1),film(2)];
const kept=[];
for(let i=4;i<=14;i++){
 list=list.concat([film(i)]);
 const out=await publish(list,'p'+i);
 assert.equal(out.ok,true,JSON.stringify(out));
 for(const change of rows(file,"SELECT kind, lid FROM watchlist_change WHERE snapshot_id='"+out.snapshotId+"'")) assert.equal((await ack(out.snapshotId,change.kind,change.lid,rows(file,"SELECT version FROM watchlist_snapshot WHERE snapshot_id='"+out.snapshotId+"'")[0].version)).ok,true);
 assert.equal((await Ack.reconcileHandoff(db,{now:NOW})).outcome,'advanced');
 kept.push(out.snapshotId);
}
const oldest=kept[0];
sqlite(file,"UPDATE watchlist_effect SET status='done', done_at='"+T+"' WHERE status='pending' AND effect<>'discovery_handoff'; UPDATE watchlist_admission_pending SET first_seen_snapshot_id='"+oldest+"', first_seen_version=4, state='pending', updated_at='"+T+"' WHERE lid='lb4';");
assert.equal((await Watchlist.pruneSnapshots(db,{now:NOW})).ok,true);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE snapshot_id='"+oldest+"'")[0].n>0,true,'header retention leaves the receipt');
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_snapshot WHERE snapshot_id='"+swapped.snapshotId+"'")[0].n,0,'a reorder snapshot with no change row can be deleted whole');
sqlite(file,"UPDATE watchlist_admission_pending SET state='resolved', updated_at='"+T+"' WHERE first_seen_snapshot_id='"+kept[1]+"';");
assert.equal((await Watchlist.pruneSnapshots(db,{now:NOW})).ok,true);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_snapshot WHERE snapshot_id='"+kept[1]+"'")[0].n,0);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE snapshot_id='"+kept[1]+"'")[0].n>0,true,'a fully deleted snapshot leaves the receipt');

const race=path.join(root,'race.sqlite');
fs.copyFileSync(base,race);
let flipped=false;
const raced=d1Standin(race,{onBatch(statements){
 if(flipped||!statements.some(item=>/letterboxd_sync_mode WHERE id=1 AND mode='cloudflare' AND epoch=3/.test(item.text)))return;
 flipped=true;
 sqlite(race,"UPDATE letterboxd_sync_mode SET epoch=4 WHERE id=1;");
}});
const racedOut=await Ack.installWatermark(raced,{now:NOW});
assert.equal(racedOut.ok,false);
assert.equal(rows(race,"SELECT mode FROM watchlist_discovery_wake")[0].mode,'off');
const held=path.join(root,'held.sqlite');
fs.copyFileSync(file,held);
sqlite(held,"UPDATE watchlist_authority SET writes='held' WHERE id=1;");
assert.equal((await Ack.reconcileHandoff(d1Standin(held),{now:NOW})).reason,'held');
assert.equal(rows(race,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark')[0].n,0);
