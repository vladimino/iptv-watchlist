import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-697 / ADR 0232: the inert capture of the retention-only Discovery handoff. Offline sqlite only.
import {holdNames,holdRead} from './on-hold-chain.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-handoff-'));
const names=holdNames();
const M58=holdRead('0058_watchlist_discovery_handoff.sql');
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const chain=upTo=>names.filter(name=>name<=upTo).map(name=>holdRead(name)).join('\n');
const NOW=Date.parse('2026-11-30T00:10:00.000Z');
const T=new Date(NOW).toISOString();
const film=(i,extra={})=>({id:'lb'+i,title:'Film '+i,year:2000,url:'https://letterboxd.com/film/film-'+i+'/',...extra});
const base=path.join(root,'base.sqlite');
const older=path.join(root,'v56.sqlite');
sqlite(older,chain('0056_identity_evidence_commit_witness_fence.sql'));
assert.notEqual(sqliteSync(['-bail',older],{input:M58,encoding:'utf8'}).status,0);
assert.equal(rows(older,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_discovery_wake'")[0].n,0);
const v57=path.join(root,'v57.sqlite');
sqlite(v57,chain('0057_event_publication.sql'));
assert.equal(rows(v57,'SELECT version FROM schema_contract WHERE id=1')[0].version,57);

const populated=path.join(root,'populated.sqlite');
fs.copyFileSync(v57,populated);
sqlite(populated,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1;");
const seeded=await Watchlist.publishSnapshot(d1Standin(populated),[film(1),film(2)],{scanId:'seed',observedAt:T,runId:'run-seed',slotKey:'20261130-0010'},{now:NOW});
assert.equal(seeded.ok,true);
const snap=rows(populated,'SELECT snapshot_id FROM watchlist_snapshot')[0].snapshot_id;
sqlite(populated,`
INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('${snap}','scan_facts','done','kept',2,'${T}');
UPDATE watchlist_membership_authority SET mode='sync', generation=1 WHERE id=1;
INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('${snap}','membership','pending','resume',4,NULL);
`);
const beforeEffects=rows(populated,'SELECT effect, status, receipt, attempts, done_at FROM watchlist_effect ORDER BY effect');
sqlite(populated,M58);
assert.equal(rows(populated,'SELECT version FROM schema_contract WHERE id=1')[0].version,58);
assert.deepEqual(rows(populated,'SELECT effect, status, receipt, attempts, done_at FROM watchlist_effect ORDER BY effect'),beforeEffects,'ordinary rows survive the rebuild');
assert.deepEqual(rows(populated,'SELECT mode, generation FROM watchlist_discovery_wake')[0],{mode:'off',generation:0});
assert.notEqual(sqliteSync(['-bail',populated],{input:M58,encoding:'utf8'}).status,0,'a second apply is refused');
assert.notEqual(sqliteSync(['-bail',populated],{input:"UPDATE watchlist_effect SET status='pending', done_at=NULL WHERE effect='scan_facts';",encoding:'utf8'}).status,0);

fs.copyFileSync(populated,base);
let n=0;
const open=file=>d1Standin(file);
const copy=()=>{const file=path.join(root,'db-'+(n++)+'.sqlite');fs.copyFileSync(base,file);return file;};
const publish=(db,films,id)=>Watchlist.publishSnapshot(db,films,{scanId:id,observedAt:T,runId:'run-'+id,slotKey:'20261130-0010'},{now:NOW});
const handoffs=file=>rows(file,"SELECT snapshot_id, status FROM watchlist_effect WHERE effect='discovery_handoff' ORDER BY snapshot_id");
const capture=file=>sqlite(file,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='2026-11-30T00:10:00.000Z' WHERE id=1;");
const drain=async db=>{
 for(;;){
  const todo=await Watchlist.pendingEffects(db);
  assert.equal(todo.ok,true);
  assert.equal(todo.effects.some(row=>row.effect==='discovery_handoff'),false);
  if(!todo.effects.length)return;
  const effect=todo.effects[0];
  assert.equal((await Watchlist.completeEffect(db,{snapshotId:effect.snapshotId,effect:effect.effect,receipt:'r'},{now:NOW})).ok,true);
 }
};

const pre=path.join(root,'pre.sqlite');
fs.copyFileSync(v57,pre);
sqlite(pre,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1;");
const prePublished=await publish(open(pre),[film(1)],'pre');
assert.equal(prePublished.ok,true);
assert.equal(rows(pre,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_discovery_wake'")[0].n,0);

const offFile=copy();
assert.equal((await publish(open(offFile),[film(9)],'off')).ok,true);
assert.equal(handoffs(offFile).length,0,'mode off writes no handoff row');

const missing=copy();
sqlite(missing,'DROP TRIGGER watchlist_discovery_wake_no_delete; DELETE FROM watchlist_discovery_wake;');
assert.equal((await publish(open(missing),[film(9)],'missing')).reason,'unavailable');
const partial=copy();
sqlite(partial,'DROP TRIGGER watchlist_discovery_wake_forward;');
assert.equal((await publish(open(partial),[film(9)],'partial')).reason,'unavailable');

const onFile=copy();
capture(onFile);
const changed=await publish(open(onFile),[film(3)],'cap');
assert.equal(changed.ok,true);
assert.equal(handoffs(onFile).length,1);
await drain(open(onFile));
const pointer=rows(onFile,'SELECT version, effects_drained_version FROM watchlist_current')[0];
assert.equal(pointer.effects_drained_version,pointer.version);
const same=await publish(open(onFile),[film(3)],'same');
assert.equal(same.outcome,'no_change');
assert.equal(handoffs(onFile).length,1);
const reordered=await publish(open(onFile),[film(3,{title:'Film 3 renamed'})],'meta');
assert.equal(reordered.ok,true);
assert.equal(rows(onFile,"SELECT COUNT(*) AS n FROM watchlist_change WHERE snapshot_id='"+reordered.snapshotId+"'")[0].n,0,'a metadata promotion has no change row');
assert.equal(rows(onFile,"SELECT COUNT(*) AS n FROM watchlist_effect WHERE snapshot_id='"+reordered.snapshotId+"' AND effect='discovery_handoff'")[0].n,1);
assert.equal((await Watchlist.completeEffect(open(onFile),{snapshotId:reordered.snapshotId,effect:'discovery_handoff',receipt:'no'},{now:NOW})).reason,'shape');

const racedFile=path.join(root,'race.sqlite');
fs.copyFileSync(v57,racedFile);
sqlite(racedFile,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1;");
let raced=false;
const racedDb=d1Standin(racedFile,{onBatch(statements){
 if(raced||!statements.some(item=>/COUNT\(\*\) FROM sqlite_master WHERE name IN \('watchlist_discovery_wake'/.test(item.text)))return;
 raced=true;
 sqlite(racedFile,M58);
 capture(racedFile);
}});
const racedOut=await publish(racedDb,[film(4)],'race');
assert.equal(racedOut.ok,false);
assert.equal(rows(racedFile,'SELECT version FROM watchlist_current')[0].version,0,'an absent-wake read does not commit after capture is installed');

const kept=copy();
capture(kept);
await drain(open(kept));
const renamed=await publish(open(kept),[film(1,{title:'Renamed'}),film(2)],'rename');
assert.equal(renamed.ok,true);
await drain(open(kept));
const oldest=renamed.snapshotId;
let films=[film(1,{title:'Renamed'}),film(2)];
let addedId;
for(let i=0;i<10;i++){
 films=[...films,film(i+3)];
 const out=await publish(open(kept),films,'k'+i);
 assert.equal(out.ok,true,JSON.stringify(out));
 if(i===0)addedId=out.snapshotId;
 await drain(open(kept));
}
const changesBefore=rows(kept,"SELECT COUNT(*) AS n FROM watchlist_change WHERE snapshot_id='"+addedId+"'")[0].n;
assert.ok(changesBefore>0);
const pruned=await Watchlist.pruneSnapshots(open(kept));
assert.equal(pruned.ok,true);
assert.equal(rows(kept,"SELECT COUNT(*) AS n FROM watchlist_change WHERE snapshot_id='"+addedId+"'")[0].n,changesBefore,'the change rows survive with the pending handoff');
assert.equal(rows(kept,"SELECT status FROM watchlist_effect WHERE snapshot_id='"+addedId+"' AND effect='discovery_handoff'")[0].status,'pending');
assert.equal(rows(kept,"SELECT status FROM watchlist_effect WHERE snapshot_id='"+oldest+"' AND effect='discovery_handoff'")[0].status,'pending');
const later=await publish(open(kept),[...films,film(90)],'later');
assert.equal(later.ok,true);
await drain(open(kept));
assert.equal(rows(kept,'SELECT effects_drained_version, version FROM watchlist_current')[0].effects_drained_version,rows(kept,'SELECT version FROM watchlist_current')[0].version);

sqlite(kept,"UPDATE watchlist_effect SET status='done', done_at='"+T+"', receipt='settled' WHERE effect='discovery_handoff';");
const cleared=await Watchlist.pruneSnapshots(open(kept));
assert.equal(cleared.ok,true);
assert.equal(rows(kept,"SELECT COUNT(*) AS n FROM watchlist_snapshot WHERE snapshot_id='"+oldest+"'")[0].n,0,'a settled handoff no longer retains the snapshot');

const admitted=copy();
capture(admitted);
const first=await publish(open(admitted),[film(7)],'adm');
await drain(open(admitted));
for(let i=0;i<9;i++){
 const out=await publish(open(admitted),[film(7),film(10+i)],'adm'+i);
 assert.equal(out.ok,true);
 await drain(open(admitted));
}
sqlite(admitted,"UPDATE watchlist_effect SET status='done', done_at='"+T+"', receipt='settled' WHERE effect='discovery_handoff';");
sqlite(admitted,"UPDATE watchlist_admission_pending SET state='pending' WHERE lid='lb7';");
const trimmed=await Watchlist.pruneSnapshots(open(admitted));
assert.equal(trimmed.ok,true);
assert.ok(trimmed.trimmed>0);
assert.equal(rows(admitted,"SELECT COUNT(*) AS n FROM watchlist_snapshot WHERE snapshot_id='"+first.snapshotId+"'")[0].n,1,'the admission header stays');
assert.equal(rows(admitted,"SELECT COUNT(*) AS n FROM watchlist_change WHERE snapshot_id='"+first.snapshotId+"'")[0].n,0);
assert.equal(rows(admitted,"SELECT COUNT(*) AS n FROM watchlist_effect WHERE snapshot_id='"+first.snapshotId+"'")[0].n,0);
