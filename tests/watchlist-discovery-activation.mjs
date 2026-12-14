// AIR-743: the activation envelope is one fenced call, refused on any pin mismatch, and the receipt hot path stays bounded on a populated scratch.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {activateOnce, pinsMatch, readActivationPins} from '../src/watchlist-discovery-activation.js';
import {recordPendingReceipts} from '../src/watchlist-discovery-ack.js';
import {runWatchlistDiscoveryActivation} from '../scripts/watchlist-discovery-activation.mjs';

const T='2026-12-14T18:00:00.000Z';
const SHA='b'.repeat(64);
const base=migrated();
sql(base,"UPDATE watchlist_authority SET mode='d1', generation=4, writes='open' WHERE id=1");
sql(base,"INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,7,NULL,NULL,NULL,'"+T+"',1,'write')");
let copies=0;
const copy=()=>{const file=base.replace(/\.sqlite$/,'-a'+(copies++)+'.sqlite');fs.copyFileSync(base,file);return file;};
const state=file=>JSON.stringify(sql(file,"SELECT mode, generation FROM watchlist_discovery_wake")[0])+sql(file,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark')[0].n;

const file=copy();
const pins=await readActivationPins(d1Standin(file));
const before=state(file);
await readActivationPins(d1Standin(file));
assert.equal(state(file),before,'preflight writes nothing');
assert.equal(pins.ok,true);
assert.equal(pins.wakeMode,'off');
assert.equal(pins.watermarkRows,0);
assert.equal(pins.handoffRows,0);
assert.equal(pins.epoch,7);
assert.equal(pins.schema,Math.max(...fs.readdirSync('migrations').filter(name=>/^\d{4}_/.test(name)).map(name=>Number(name.slice(0,4)))));

const mismatchFile=copy();
const refused=await activateOnce(d1Standin(mismatchFile),{expect:{...pins,pointerVersion:pins.pointerVersion+1},confirmGo:true,now:Date.parse(T)});
assert.equal(refused.reason,'pin_mismatch');
assert.equal(refused.retry,false);
assert.equal(state(mismatchFile),state(base),'a mismatched pin writes nothing');
const unconfirmed=await activateOnce(d1Standin(copy()),{expect:pins,confirmGo:false});
assert.equal(unconfirmed.reason,'confirm');

const once=await activateOnce(d1Standin(file),{expect:pins,confirmGo:true,now:Date.parse(T)});
assert.equal(once.ok,true);
assert.equal(once.outcome,'installed');
assert.equal(once.version,pins.pointerVersion);
assert.equal(once.retry,false);
assert.notEqual(state(file),before);
const after=await readActivationPins(d1Standin(file));
assert.equal(after.wakeMode,'capture');
assert.equal(after.wakeGeneration,pins.wakeGeneration+1);
assert.equal(after.watermarkRows,1);
assert.equal(pinsMatch(after,pins),false);
const frozen=state(file);
const second=await activateOnce(d1Standin(file),{expect:after,confirmGo:true,now:Date.parse(T)});
assert.equal(second.reason,'not_inert','a second activation is refused: capture is already on');
assert.equal(state(file),frozen);

const lines=[];
const code=await runWatchlistDiscoveryActivation({argv:['node','script','--file',copy()],stdout:line=>lines.push(line),stderr:line=>lines.push(line)});
assert.equal(code,0);
assert.equal(JSON.parse(lines[0]).preflight.wakeMode,'off');

// The receipt hot path. Two hundred captured changes above the watermark, and 1,500 receipts of other films: one call records the bounded page and stops.
const hot=copy();
sql(hot,"UPDATE watchlist_authority SET mode='d1', generation=4 WHERE id=1; UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='prog-1', published_programme_run_id='prog-1' WHERE id=1; UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(Date.parse(T)+86400000)+", programme_run_id='prog-1' WHERE id=1; UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='prog-1' WHERE id=1;");
const opened=await activateOnce(d1Standin(hot),{expect:await readActivationPins(d1Standin(hot)),confirmGo:true,now:Date.parse(T)});
assert.equal(opened.outcome,'installed');
const snapshot="INSERT INTO watchlist_staging (snapshot_id, attempt_id, expected_count, expected_sha256, started_at) VALUES ('s1','a',200,'"+SHA+"','"+T+"');"
 +"INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key) VALUES ('s1',1,'scan','"+T+"','"+T+"',200,'"+SHA+"',0,'2026-12-14T1800');"
 +"INSERT INTO watchlist_effect (snapshot_id, effect, status, attempts) VALUES ('s1','discovery_handoff','pending',0);";
let changes='';
for(let i=0;i<200;i++)changes+="INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('s1','added','film"+i+"',"+i+",NULL);";
let history='';
for(let i=0;i<1500;i++)history+="INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, slot_status, programme_generation, state, due_at, reason, revision, updated_at) VALUES ('h"+i+"','added','old"+(i%40)+"',1,'k','"+T+"','finished','g','cancelled',NULL,'superseded',1,'"+T+"');";
sql(hot,snapshot+changes+history);
const raw=d1Standin(hot);
let statements=0;
const counting=new Proxy(raw,{get:(target,key)=>key==='prepare'?(text=>{statements++;return target.prepare(text);}):target[key]});
const recorded=await recordPendingReceipts(counting,{leaseId:'lease-1',programmeGeneration:'prog-1',clock:()=>Date.parse(T)});
assert.equal(recorded.ok,true,JSON.stringify(recorded));
assert.equal(recorded.recorded,25,'one call records one bounded page and stops');
assert.equal(sql(hot,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE snapshot_id='s1'")[0].n,25);
assert.ok(statements<=400,'one page is a fixed batch per receipt, not a scan of the history: '+statements);
const off=copy();
const quiet=await recordPendingReceipts(d1Standin(off),{leaseId:'lease-1',programmeGeneration:'prog-1'});
assert.equal(quiet.outcome,'off','capture off records nothing');
assert.equal(sql(off,'SELECT COUNT(*) AS n FROM watchlist_discovery_ack')[0].n,0);

const plan=spawnSync('sqlite3',[hot],{input:"EXPLAIN QUERY PLAN SELECT c.snapshot_id FROM watchlist_snapshot s JOIN watchlist_effect e ON e.snapshot_id=s.snapshot_id AND e.effect='discovery_handoff' AND e.status='pending' JOIN watchlist_change c ON c.snapshot_id=s.snapshot_id WHERE s.version>(SELECT version FROM watchlist_discovery_watermark WHERE id=1) AND NOT EXISTS (SELECT 1 FROM watchlist_discovery_ack a WHERE a.snapshot_id=c.snapshot_id AND a.kind=c.kind AND a.lid=c.lid AND a.watchlist_version=s.version) ORDER BY s.version, c.kind, c.lid LIMIT 25;",encoding:'utf8'}).stdout;
assert.match(plan,/SEARCH a USING INDEX sqlite_autoindex_watchlist_discovery_ack_1 \(snapshot_id=\? AND kind=\? AND lid=\?\)/,'the page seeks the receipt primary key of each pending change');
assert.doesNotMatch(plan,/SCAN a/,'the page does not scan the receipt history');
console.log('watchlist-discovery-activation: ok (receipt page '+statements+' statements, 25 of 200, beside 1500 receipts)');
