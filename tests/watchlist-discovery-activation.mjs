// AIR-743: the approved pins are the batch pins, a lost response is classified once, and a real promotion is what capture records.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {activateOnce, activationVerdict, readActivationPins} from '../src/watchlist-discovery-activation.js';
import {execute, operatorSha256} from '../scripts/watchlist-discovery-activation.mjs';

const T='2026-12-14T18:00:00.000Z';
const NOW=Date.parse(T);
const base=migrated();
sql(base,"UPDATE watchlist_authority SET mode='d1', generation=4, writes='open' WHERE id=1");
sql(base,"INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,7,NULL,NULL,NULL,'"+T+"',1,'write')");
sql(base,"UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='prog-1', published_programme_run_id='prog-1' WHERE id=1");
sql(base,"UPDATE discovery_lease SET lease_id='lease-1', expires_at="+(NOW+86400000)+", programme_run_id='prog-1' WHERE id=1");
sql(base,"UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='prog-1' WHERE id=1");
let copies=0;
const copy=()=>{const file=base.replace(/\.sqlite$/,'-a'+(copies++)+'.sqlite');fs.copyFileSync(base,file);return file;};
const wake=file=>sql(file,"SELECT mode, generation FROM watchlist_discovery_wake")[0];
const marks=file=>sql(file,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark')[0].n;

const file=copy();
const before=JSON.stringify(wake(file))+marks(file);
const pins=await readActivationPins(d1Standin(file));
await readActivationPins(d1Standin(file));
assert.equal(JSON.stringify(wake(file))+marks(file),before,'preflight writes nothing');
assert.equal(pins.wakeMode,'off');
assert.equal(pins.authorityGeneration,4);
assert.equal(pins.ackRows,0);
assert.equal(pins.epoch,7);

const mismatch=copy();
const refused=await activateOnce(d1Standin(mismatch),{expect:{...pins,pointerVersion:pins.pointerVersion+1},confirmGo:true,now:NOW});
assert.equal(refused.status,'rejected');
assert.equal(refused.retry,false);
assert.equal(marks(mismatch),0);
assert.equal((await activateOnce(d1Standin(copy()),{expect:pins,confirmGo:false})).reason,'confirm');

const SHA='d'.repeat(64);
const movePointer=target=>{
 const version=sql(target,'SELECT version, revision FROM watchlist_current WHERE id=1')[0];
 const next=Number(version.version)+1;
 const id='race-'+next+'-'+copies;
 sql(target,"INSERT INTO watchlist_staging (snapshot_id, attempt_id, expected_count, expected_sha256, started_at) VALUES ('"+id+"','a',0,'"+SHA+"','"+T+"'); INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version) VALUES ('"+id+"',"+next+",'scan','"+T+"','"+T+"',0,'"+SHA+"',"+version.version+"); UPDATE watchlist_current SET version="+next+", snapshot_id='"+id+"', list_sha256='"+SHA+"', film_count=0, revision=revision+1, updated_at='"+T+"' WHERE id=1;");
};
// A pointer move after the pin read and before the inner read, and one in the gap before the batch: both refuse and leave this call's watermark unmoved.
for(const [label,hook] of [['before the inner read','beforeRead'],['before the batch','beforeBatch']]){
 const raced=copy();
 const out=await activateOnce(d1Standin(raced),{expect:pins,confirmGo:true,now:NOW,[hook]:()=>movePointer(raced)});
 assert.equal(out.status,'rejected',label);
 assert.equal(marks(raced),0,label);
 assert.equal(wake(raced).mode,'off',label);
}
for(const [label,statement] of [['schema', "UPDATE schema_contract SET version=version+1 WHERE id=1"],['authority generation',"UPDATE watchlist_authority SET generation=generation+1 WHERE id=1"],['epoch',"UPDATE letterboxd_sync_mode SET epoch=epoch+1, revision=revision+1, changed_at='"+T+"' WHERE id=1"]]){
 const raced=copy();
 const out=await activateOnce(d1Standin(raced),{expect:pins,confirmGo:true,now:NOW,beforeBatch:()=>sql(raced,statement)});
 assert.equal(out.status,'rejected',label);
 assert.equal(wake(raced).mode,'off',label);
 assert.equal(marks(raced),0,label);
}
const competing=copy();
const other=await activateOnce(d1Standin(competing),{expect:pins,confirmGo:true,now:NOW,beforeBatch:()=>sql(competing,"UPDATE watchlist_discovery_wake SET mode='capture', generation=generation+1, updated_at='"+T+"' WHERE id=1; INSERT INTO watchlist_discovery_watermark (id, version, updated_at) VALUES (1, "+pins.pointerVersion+", '"+T+"')")});
assert.equal(other.status,'already_installed');
assert.equal(other.retry,false);
assert.equal(wake(competing).generation,pins.wakeGeneration+1,'the competing activation stands; this call did not write again');

const once=await activateOnce(d1Standin(file),{expect:pins,confirmGo:true,now:NOW});
assert.equal(once.status,'landed');
assert.equal(once.outcome,'installed');
assert.equal(once.retry,false);
assert.equal(wake(file).mode,'capture');
assert.equal(wake(file).generation,pins.wakeGeneration+1);
assert.equal(sql(file,'SELECT version FROM watchlist_discovery_watermark WHERE id=1')[0].version,pins.pointerVersion);
const second=await activateOnce(d1Standin(file),{expect:await readActivationPins(d1Standin(file)),confirmGo:true,now:NOW});
assert.equal(second.status,'rejected');
assert.equal(wake(file).generation,pins.wakeGeneration+1,'a second call does not move the generation');

// A batch that committed and then lost its response is landed. A batch that failed before writing is not landed. Neither is retried.
const lostFile=copy();
const lostRaw=d1Standin(lostFile);
const lost=await activateOnce({prepare:lostRaw.prepare.bind(lostRaw),batch:async statements=>{await lostRaw.batch(statements);throw new Error('write_uncertain outcome is unknown');}},{expect:pins,confirmGo:true,now:NOW});
assert.equal(lost.status,'landed');
assert.equal(lost.retry,false);
assert.equal(wake(lostFile).mode,'capture');
const missed=copy();
const missedOut=await activateOnce({prepare:d1Standin(missed).prepare.bind(d1Standin(missed)),batch:async()=>{throw new Error('write_uncertain outcome is unknown');}},{expect:pins,confirmGo:true,now:NOW});
assert.equal(missedOut.status,'not_landed');
assert.equal(wake(missed).mode,'off');
assert.equal(marks(missed),0);
assert.deepEqual(activationVerdict({reason:'uncertain',uncertain:true},{ok:false},pins),{status:'unknown',retry:false});

const digest=operatorSha256();
const status=await execute('status',{binding:d1Standin(copy())});
assert.equal(status.writes,false);
assert.equal(status.operatorSha256,digest);
const unauthorized=await execute('activate',{binding:d1Standin(copy()),expect:pins,confirm:true,go:'https://example.test/go',operator:'nope'});
assert.equal(unauthorized.reason,'operator_digest');
assert.equal(unauthorized.retry,false);

// The unacknowledged page seeks; its virtual-machine steps do not grow with unrelated receipts. Promotion while capture is off, and the handoff a promotion writes after installWatermark, are the existing integrated cases in tests/watchlist-discovery-wake.mjs.
const page=copy();
sql(page,"INSERT INTO watchlist_staging (snapshot_id, attempt_id, expected_count, expected_sha256, started_at) VALUES ('s1','a',25,'"+"c".repeat(64)+"','"+T+"')");
sql(page,"INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key) VALUES ('s1',1,'scan','"+T+"','"+T+"',25,'"+"c".repeat(64)+"',0,'2026-12-14T1800')");
sql(page,"INSERT INTO watchlist_effect (snapshot_id, effect, status, attempts) VALUES ('s1','discovery_handoff','pending',0)");
let changes='';
for(let i=0;i<25;i++)changes+="INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('s1','added','p"+i+"',"+i+",NULL);";
sql(page,changes);
sql(page,"INSERT INTO watchlist_discovery_watermark (id, version, updated_at) VALUES (1,0,'"+T+"')");
const query="SELECT c.lid FROM watchlist_snapshot s JOIN watchlist_effect e ON e.snapshot_id=s.snapshot_id AND e.effect='discovery_handoff' AND e.status='pending' JOIN watchlist_change c ON c.snapshot_id=s.snapshot_id WHERE s.version>(SELECT version FROM watchlist_discovery_watermark WHERE id=1) AND NOT EXISTS (SELECT 1 FROM watchlist_discovery_ack a WHERE a.snapshot_id=c.snapshot_id AND a.kind=c.kind AND a.lid=c.lid AND a.watchlist_version=s.version) ORDER BY s.version, c.kind, c.lid LIMIT 25;";
const steps=target=>{const out=spawnSync('sqlite3',[target],{input:'.stats on\n'+query,encoding:'utf8'}).stdout;return Number(/Virtual Machine Steps:\s+(\d+)/.exec(out)[1]);};
const small=steps(page);
const grown=copy();
fs.copyFileSync(page,grown);
let history='';
for(let i=0;i<1500;i++)history+="INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, slot_status, programme_generation, state, due_at, reason, revision, updated_at) VALUES ('h"+i+"','added','old"+(i%40)+"',1,'k','"+T+"','finished','g','cancelled',NULL,'superseded',1,'"+T+"');";
sql(grown,history);
const large=steps(grown);
assert.equal(large,small,'unrelated receipts do not add virtual-machine steps: '+small+' -> '+large);
const plan=spawnSync('sqlite3',[page],{input:'EXPLAIN QUERY PLAN '+query,encoding:'utf8'}).stdout;
assert.match(plan,/SEARCH a USING INDEX sqlite_autoindex_watchlist_discovery_ack_1/);
assert.doesNotMatch(plan,/SCAN a/);
console.log('watchlist-discovery-activation: ok (page VM steps '+small+' / '+large+')');
