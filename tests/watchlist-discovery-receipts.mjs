// AIR-697 / ADR 0232: the owner records pending receipts, and the post-close step advances the watermark only for a closed, fully receipted version.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Ack from '../src/watchlist-discovery-ack.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-rcpt-'));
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
// Nothing to record, and nothing to advance, before a change exists.
assert.equal((await rec()).outcome,'none');
assert.equal((await Ack.advanceHandoff(db,{now:NOW})).outcome,'idle');

const first=await publish([film(1),film(2)],'two');
assert.equal(first.ok,true);
// Shape and lease are enforced; a foreign lease records nothing.
assert.equal((await rec({leaseId:''})).reason,'shape');
assert.equal((await rec({leaseId:'other'})).ok,false);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack")[0].n,0);
// The handoff stays pending until every change has a receipt: a partial batch does not advance.
const partial=await rec({limit:1});
assert.equal(partial.recorded,1);
assert.equal((await Ack.advanceHandoff(db,{now:NOW})).outcome,'waiting','one change is still unreceipted');
assert.equal(rows(file,"SELECT status FROM watchlist_effect WHERE effect='discovery_handoff'")[0].status,'pending');
// The rest is recorded; a repeat records nothing new (idempotent).
assert.equal((await rec()).recorded,1);
assert.equal((await rec()).outcome,'none');
const receipts=rows(file,"SELECT state, reason, due_at FROM watchlist_discovery_ack ORDER BY lid");
assert.deepEqual(receipts.map(r=>r.state),['pending','pending']);
assert.equal(receipts[0].reason,'pending');
assert.equal(Date.parse(receipts[0].due_at)>NOW,true,'a pending receipt carries a durable due time');
// Post-close step: the closed slot and full receipts move the handoff to done and the watermark to 1, once.
const moved=await Ack.advanceHandoff(db,{now:NOW});
assert.equal(moved.advanced,1,JSON.stringify(moved));
assert.equal(rows(file,"SELECT status FROM watchlist_effect WHERE effect='discovery_handoff'")[0].status,'done');
assert.equal(rows(file,"SELECT version FROM watchlist_discovery_watermark")[0].version,1);
assert.equal((await Ack.advanceHandoff(db,{now:NOW})).outcome,'idle');
assert.equal(rows(file,"SELECT state FROM watchlist_discovery_ack WHERE lid='lb1'")[0].state,'pending','handed off is not settled');

// A slot that is not closed is a wait: receipts are recorded, the handoff is not completed.
const open=path.join(root,'open.sqlite');
fs.copyFileSync(file,open);
const SLOT2='2026-11-30T0150';
sqlite(open,"INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('"+SLOT2+"','"+T+"',1,'inst2',3,'running','watchlist','run2',0,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'"+T+"',NULL,'"+T+"',1,'write2');");
const dbOpen=d1Standin(open);
const second=await Watchlist.publishSnapshot(dbOpen,[film(1),film(2),film(3)],{scanId:'three',observedAt:T,runId:'run-three',slotKey:SLOT2},{now:NOW,epoch:3});
assert.equal(second.ok,true,JSON.stringify(second));
assert.equal((await Ack.recordPendingReceipts(dbOpen,{leaseId:'lease-1',programmeGeneration:'prog-1',now:NOW})).recorded,1);
const waiting=await Ack.advanceHandoff(dbOpen,{now:NOW});
assert.equal(waiting.advanced,0);
assert.equal(waiting.reason,'slot');
assert.equal(rows(open,"SELECT version FROM watchlist_discovery_watermark")[0].version,1);

// Crash order: the receipt is stored but the process dies before the post-close step. The next call completes it, and a repeat is idempotent.
const lateClose=path.join(root,'late.sqlite');
fs.copyFileSync(open,lateClose);
sqlite(lateClose,"UPDATE letterboxd_slot SET closed_at='"+T+"', status='finished', phase='done', ratings_outcome='finished', ratings_at='"+T+"', watchlist_outcome='committed', watchlist_at='"+T+"', reconciliation_outcome='done', revision=2, write_id='write3' WHERE slot_key='"+SLOT2+"';");
const dbLate=d1Standin(lateClose);
assert.equal((await Ack.advanceHandoff(dbLate,{now:NOW})).advanced,1);
assert.equal(rows(lateClose,"SELECT version FROM watchlist_discovery_watermark")[0].version,2);
assert.equal((await Ack.advanceHandoff(dbLate,{now:NOW})).outcome,'idle');

// A foreign lease, a lost writer epoch and capture off write nothing.
const foreign=path.join(root,'foreign.sqlite');
fs.copyFileSync(lateClose,foreign);
const third=await Watchlist.publishSnapshot(d1Standin(foreign),[film(1),film(2),film(3),film(4)],{scanId:'four',observedAt:T,runId:'run-four',slotKey:SLOT2},{now:NOW,epoch:3});
assert.equal(third.ok,true,JSON.stringify(third));
sqlite(foreign,"UPDATE discovery_lease SET lease_id='someone-else' WHERE id=1;");
assert.equal((await Ack.recordPendingReceipts(d1Standin(foreign),{leaseId:'lease-1',programmeGeneration:'prog-1',now:NOW})).ok,false);
assert.equal(rows(foreign,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE lid='lb4'")[0].n,0);
sqlite(foreign,"UPDATE letterboxd_sync_mode SET epoch=9 WHERE id=1;");
assert.equal((await Ack.advanceHandoff(d1Standin(foreign),{now:NOW})).advanced,0);
const off=path.join(root,'off.sqlite');
fs.copyFileSync(base,off);
assert.equal((await Ack.recordPendingReceipts(d1Standin(off),{leaseId:'lease-1',programmeGeneration:'prog-1',now:NOW})).outcome,'off');
const absent=path.join(root,'absent.sqlite');
sqlite(absent,chain('0058_watchlist_discovery_handoff.sql'));
assert.equal((await Ack.recordPendingReceipts(d1Standin(absent),{leaseId:'lease-1',programmeGeneration:'prog-1',now:NOW})).outcome,'absent');
assert.equal((await Ack.advanceHandoff(d1Standin(absent),{now:NOW})).advanced,0,'a schema below 59 advances nothing');
// The lease is enforced by the database clock inside the fenced batch. A caller clock that is stale (still before the expiry) authorizes nothing.
const stale=path.join(root,'stale.sqlite');
fs.copyFileSync(foreign,stale);
sqlite(stale,"UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(Date.now()-5000)+" WHERE id=1; UPDATE letterboxd_sync_mode SET epoch=3 WHERE id=1;");
const generationOf=file=>rows(file,"SELECT generation FROM discovery_authority WHERE id=1")[0].generation;
const staleGeneration=generationOf(stale);
const expired=await Ack.recordPendingReceipts(d1Standin(stale),{leaseId:'lease-1',programmeGeneration:'prog-1',clock:()=>Date.now()-60000,now:Date.now()-60000});
assert.equal(expired.ok,false,JSON.stringify(expired));
assert.equal(rows(stale,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE lid='lb4'")[0].n,0,'no receipt after the lease expired');
assert.equal(generationOf(stale),staleGeneration,'no authority generation mutation after expiry');
// A lease that expires between two receipt writes authorizes only the first.
const between=path.join(root,'between.sqlite');
fs.copyFileSync(foreign,between);
sqlite(between,"UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(Date.now()+86400000)+" WHERE id=1; UPDATE letterboxd_sync_mode SET epoch=3 WHERE id=1;");
const betweenBase=d1Standin(between);
const fiveFilms=await Watchlist.publishSnapshot(betweenBase,[film(1),film(2),film(3),film(4),film(5)],{scanId:'five',observedAt:T,runId:'run-five',slotKey:SLOT2},{now:NOW,epoch:3});
assert.equal(fiveFilms.ok,true,JSON.stringify(fiveFilms));
const betweenGeneration=generationOf(between);
let batches=0;
const expiring={prepare:sql=>betweenBase.prepare(sql),batch:async statements=>{const out=await betweenBase.batch(statements);if(++batches===1)sqlite(between,"UPDATE discovery_lease SET expires_at="+(Date.now()-5000)+" WHERE id=1;");return out;}};
const cut=await Ack.recordPendingReceipts(expiring,{leaseId:'lease-1',programmeGeneration:'prog-1',clock:()=>Date.now()-60000,now:Date.now()-60000});
assert.equal(cut.ok,false,JSON.stringify(cut));
assert.equal(cut.recorded,1,'only the write before the expiry stands');
assert.equal(rows(between,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE watchlist_version=3")[0].n,1);
assert.equal(generationOf(between),betweenGeneration+1,'exactly one authority generation bump');
// Valid-owner control on the same fixture.
sqlite(between,"UPDATE discovery_lease SET expires_at="+(Date.now()+86400000)+" WHERE id=1;");
assert.equal((await Ack.recordPendingReceipts(betweenBase,{leaseId:'lease-1',programmeGeneration:'prog-1'})).ok,true);
console.log('watchlist discovery receipts ok');
