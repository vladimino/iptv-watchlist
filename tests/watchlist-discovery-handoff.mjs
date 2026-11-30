// AIR-697 / ADR 0232: the inert capture of the retention-only Discovery handoff. Offline sqlite only.
// Mode off and a missing table write nothing. Mode capture writes one pending discovery_handoff on a real change,
// leaves a no-change scan alone, and does not hold the ordinary effect drain. Prune still keeps the snapshot.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-handoff-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const chain=upTo=>names.filter(name=>name<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const NOW=Date.parse('2026-11-30T00:10:00.000Z');
const T=new Date(NOW).toISOString();
const film=i=>({id:'lb'+i,title:'Film '+i,year:2000,url:'https://letterboxd.com/film/film-'+i+'/'});
const base=path.join(root,'base.sqlite');
const older=path.join(root,'v56.sqlite');
sqlite(older,chain('0056_identity_evidence_commit_witness_fence.sql'));
assert.equal(rows(older,'SELECT version FROM schema_contract WHERE id=1')[0].version,56);
const bad=sqliteSync(['-bail',older],{input:fs.readFileSync('migrations/0058_watchlist_discovery_handoff.sql','utf8'),encoding:'utf8'});
assert.notEqual(bad.status,0);
assert.equal(rows(older,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name='watchlist_discovery_wake'")[0].n,0);
sqlite(base,chain('0057_event_publication.sql'));
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,57);
sqlite(base,fs.readFileSync('migrations/0058_watchlist_discovery_handoff.sql','utf8'));
assert.equal(rows(base,'SELECT version FROM schema_contract WHERE id=1')[0].version,58);
assert.deepEqual(rows(base,'SELECT mode, generation FROM watchlist_discovery_wake')[0],{mode:'off',generation:0});
const again=sqliteSync(['-bail',base],{input:fs.readFileSync('migrations/0058_watchlist_discovery_handoff.sql','utf8'),encoding:'utf8'});
assert.notEqual(again.status,0,'a second apply is refused');

let n=0;
const open=()=>{const file=path.join(root,'db-'+(n++)+'.sqlite');fs.copyFileSync(base,file);sqlite(file,"UPDATE watchlist_authority SET mode='d1', generation=1 WHERE id=1;");return {file,db:d1Standin(file)};};
const publish=(made,films,id)=>Watchlist.publishSnapshot(made.db,films,{scanId:id,observedAt:T,runId:'run-'+id,slotKey:'20261130-0010'},{now:NOW});
const handoffs=file=>rows(file,"SELECT COUNT(*) AS n FROM watchlist_effect WHERE effect='discovery_handoff'")[0].n;

const off=open();
const first=await publish(off,[film(1),film(2)],'off');
assert.equal(first.ok,true);
assert.equal(handoffs(off.file),0,'mode off writes no handoff row');
const pending=await Watchlist.pendingEffects(off.db);
assert.equal(pending.effects.some(row=>row.effect==='discovery_handoff'),false);

const on=open();
sqlite(on.file,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='2026-11-30T00:10:00.000Z' WHERE id=1;");
const changed=await publish(on,[film(1)],'cap');
assert.equal(changed.ok,true);
assert.equal(handoffs(on.file),1);
assert.equal(rows(on.file,"SELECT status FROM watchlist_effect WHERE effect='discovery_handoff'")[0].status,'pending');
for(;;){
 const todo=await Watchlist.pendingEffects(on.db);
 assert.equal(todo.ok,true);
 assert.equal(todo.effects.some(row=>row.effect==='discovery_handoff'),false);
 if(!todo.effects.length)break;
 const effect=todo.effects[0];
 const done=await Watchlist.completeEffect(on.db,{snapshotId:effect.snapshotId,effect:effect.effect,receipt:'r'},{now:NOW});
 assert.equal(done.ok,true,JSON.stringify(done));
}
const pointer=rows(on.file,'SELECT version, effects_drained_version FROM watchlist_current')[0];
assert.equal(pointer.effects_drained_version,pointer.version,'the handoff does not hold effects_drained');
assert.equal(handoffs(on.file),1);
const same=await publish(on,[film(1)],'same');
assert.equal(same.outcome,'no_change');
assert.equal(handoffs(on.file),1,'a no-change scan writes no second handoff row');
const refusedEffect=await Watchlist.completeEffect(on.db,{snapshotId:changed.snapshotId,effect:'discovery_handoff',receipt:'no'},{now:NOW});
assert.equal(refusedEffect.reason,'shape');

const kept=open();
sqlite(kept.file,"UPDATE watchlist_discovery_wake SET mode='capture', generation=1, updated_at='2026-11-30T00:10:00.000Z' WHERE id=1;");
let films=[film(1)];
for(let i=0;i<10;i++){
 films=[...films,film(i+2)];
 const out=await publish(kept,films,'k'+i);
 assert.equal(out.ok,true,JSON.stringify(out));
 for(;;){
  const todo=await Watchlist.pendingEffects(kept.db);
  if(!todo.effects.length)break;
  const effect=todo.effects[0];
  assert.equal((await Watchlist.completeEffect(kept.db,{snapshotId:effect.snapshotId,effect:effect.effect,receipt:'r'},{now:NOW})).ok,true);
 }
}
const oldest=rows(kept.file,'SELECT snapshot_id FROM watchlist_snapshot ORDER BY version LIMIT 1')[0].snapshot_id;
const pruned=await Watchlist.pruneSnapshots(kept.db);
assert.equal(pruned.ok,true);
assert.equal(rows(kept.file,"SELECT COUNT(*) AS n FROM watchlist_snapshot WHERE snapshot_id='"+oldest+"'")[0].n,1,'a pending handoff keeps the snapshot');
