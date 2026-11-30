// AIR-697 / ADR 0232: acknowledgement, contiguous watermark and post-close reconcile. Offline sqlite only.
// Nothing here applies a migration to production or sets capture.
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
const film=(i,extra={})=>({id:'lb'+i,title:'Film '+i,year:2000,url:'https://letterboxd.com/film/film-'+i+'/',...extra});
const base=path.join(root,'base.sqlite');
sqlite(base,chain('0058_watchlist_discovery_handoff.sql'));
assert.equal((await Ack.readAckSchema(d1Standin(base))).present,false);
assert.equal((await Ack.installWatermark(d1Standin(base))).outcome,'absent');
sqlite(base,fs.readFileSync('migrations/0059_watchlist_discovery_ack.sql','utf8'));
const refused=path.join(root,'refused.sqlite');
fs.copyFileSync(base,refused);
assert.notEqual(sqliteSync(['-bail',refused],{input:fs.readFileSync('migrations/0059_watchlist_discovery_ack.sql','utf8'),encoding:'utf8'}).status,0);
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,59);
sqlite(base,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1; UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1;");
assert.notEqual(spawnSync('sqlite3',['-bail',base],{input:"PRAGMA foreign_keys=ON; INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, state, due_at, programme_generation, updated_at) VALUES ('missing','added','lb1',1,'pending',NULL,NULL,'"+T+"');",encoding:'utf8'}).status,0,'an acknowledgement needs a real snapshot');

const file=path.join(root,'work.sqlite');
fs.copyFileSync(base,file);
const db=d1Standin(file);
const publish=(films,id)=>Watchlist.publishSnapshot(db,films,{scanId:id,observedAt:T,runId:'run-'+id,slotKey:'20261130-0140'},{now:NOW});
sqlite(file,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='"+T+"' WHERE id=1;");
const installed=await Ack.installWatermark(db,{now:NOW});
assert.equal(installed.outcome,'installed');
assert.equal(installed.version,0);
const offFile=path.join(root,'off.sqlite');
fs.copyFileSync(base,offFile);
assert.equal((await Ack.installWatermark(d1Standin(offFile))).outcome,'off');

const first=await publish([film(1),film(2)],'two');
assert.equal(first.ok,true);
const swapped=await publish([film(2),film(1)],'swap');
assert.equal(swapped.ok,true);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_change WHERE snapshot_id='"+swapped.snapshotId+"'")[0].n,0);
assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_effect WHERE snapshot_id='"+swapped.snapshotId+"' AND effect='discovery_handoff' AND status='pending'")[0].n,1,'a reorder still keeps a handoff row');

const waiting=await Ack.reconcileHandoff(db,{now:NOW});
assert.equal(waiting.outcome,'waiting');
const generation=rows(file,'SELECT generation FROM discovery_authority WHERE id=1')[0].generation;
for(const change of rows(file,"SELECT kind, lid FROM watchlist_change WHERE snapshot_id='"+first.snapshotId+"'")){
 const acked=await Ack.acknowledgeChange(db,{snapshotId:first.snapshotId,kind:change.kind,lid:change.lid,version:1,state:'settled'},{now:NOW,discoveryGeneration:generation,guards:[['SELECT 1',[]]]});
 assert.equal(acked.ok,true,JSON.stringify(acked));
}
const advanced=await Ack.reconcileHandoff(db,{now:NOW});
assert.equal(advanced.outcome,'advanced');
assert.equal(advanced.version,1);
const empty=await Ack.reconcileHandoff(db,{now:NOW});
assert.equal(empty.outcome,'advanced');
assert.equal(empty.version,2,'a reorder with no change row settles without an acknowledgement');
assert.equal(rows(file,"SELECT status FROM watchlist_effect WHERE snapshot_id='"+swapped.snapshotId+"' AND effect='discovery_handoff'")[0].status,'done');
assert.notEqual(sqliteSync(['-bail',file],{input:'UPDATE watchlist_discovery_watermark SET version=version+2, updated_at=\''+T+'\' WHERE id=1;',encoding:'utf8'}).status,0,'the watermark cannot leap');

const race=path.join(root,'race.sqlite');
fs.copyFileSync(base,race);
sqlite(race,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1;");
let flipped=false;
const raced=d1Standin(race,{onBatch(statements){
 if(flipped||!statements.some(item=>/watchlist_discovery_wake WHERE id=1 AND mode='off'/.test(item.text)))return;
 flipped=true;
 sqlite(race,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='"+T+"' WHERE id=1;");
}});
const racedOut=await Watchlist.publishSnapshot(raced,[film(9)],{scanId:'race',observedAt:T,runId:'run-race',slotKey:'k'},{now:NOW});
assert.equal(racedOut.ok,false);
assert.equal(rows(race,'SELECT version FROM watchlist_current')[0].version,0,'an off read does not commit after capture is switched on');
