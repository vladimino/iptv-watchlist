// AIR-968: Discovery, Watchlist and identity-evidence schema probes scan sqlite_master once, and a positive answer is reused only inside an operation-scoped gateReuse.
// Marker, transfer, wake mode and generation stay fresh. Absent, partial, stale and changed cases stay fail-closed. Offline sqlite stand-in only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {DISCOVERY_INVENTORY_SQL} from '../src/discovery-authority.js';
import {FENCE_STATUS_SQL,readFenceStatus} from '../src/identity-evidence-fence.js';
import {createGateReuse} from '../src/film-person-authority.js';
import * as Ack from '../src/watchlist-discovery-ack.js';
import * as Watchlist from '../src/watchlist-d1.js';
import {boundedBinding,newReadBudget} from '../scripts/letterboxd-claim-historical-production.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air968-probes-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);return result;};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const read=name=>fs.readFileSync('migrations/'+name,'utf8');
const current=path.join(root,'current.sqlite');
sqlite(current,files.map(read).join('\n')+'\n'+POST_G1_CAPTURE_SQL);
sqlite(current,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1;");
const before11=path.join(root,'before11.sqlite');
sqlite(before11,files.filter(name=>Number(name.slice(0,4))<11).map(read).join('\n'));
const before56=path.join(root,'before56.sqlite');
sqlite(before56,files.filter(name=>Number(name.slice(0,4))<56).map(read).join('\n'));
const beforeAck=path.join(root,'before-ack.sqlite');
sqlite(beforeAck,files.filter(name=>Number(name.slice(0,4))<76).map(read).join('\n'));

const plan=(file,sqlText)=>{
 const result=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+sqlText+';',encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
 return result.stdout.split('\n').map(line=>line.trim()).filter(line=>line&&line!=='QUERY PLAN');
};
const scans=details=>details.filter(detail=>/SCAN sqlite_master/i.test(detail)).length;
const previousInventory="SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'discovery\\_%' ESCAPE '\\' OR name='projector_window') UNION ALL SELECT 'col:finalized_run_id' FROM sqlite_master WHERE type='table' AND name='published_epg_authority' AND sql LIKE '%finalized_run_id%'";
const previousFence="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'identity_evidence_writer%') AS control,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'identity_evidence_commit_%') AS fence,(SELECT version FROM schema_contract WHERE id=1) AS version";
assert.equal(scans(plan(current,previousInventory)),2,'the previous Discovery inventory scanned sqlite_master twice');
assert.equal(scans(plan(current,DISCOVERY_INVENTORY_SQL)),1,'the current Discovery inventory scans sqlite_master once');
assert.equal(scans(plan(current,previousFence)),2,'the previous fence status scanned sqlite_master twice');
assert.equal(scans(plan(current,FENCE_STATUS_SQL)),1,'the current fence status scans sqlite_master once');

const names=(file,sqlText)=>{
 const result=sqliteSync(['-json',file],{input:sqlText+';',encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr);
 return JSON.parse(result.stdout).map(row=>row.name).sort();
};
assert.deepEqual(names(current,DISCOVERY_INVENTORY_SQL),names(current,previousInventory),'the one-scan inventory returns the same names');
const previousFenceRow=JSON.parse(sqliteSync(['-json',current],{input:previousFence+';',encoding:'utf8'}).stdout)[0];
const fenceNames=names(current,FENCE_STATUS_SQL);
assert.equal(fenceNames.filter(name=>/^identity_evidence_writer/i.test(name)).length,Number(previousFenceRow.control),'the one-scan fence probe returns the same control-table count');
assert.equal(fenceNames.filter(name=>/^identity_evidence_commit_./i.test(name)).length,Number(previousFenceRow.fence),'the one-scan fence probe returns the same fence-table count');
{
 const bound=boundedBinding(d1Standin(current),newReadBudget(4));
 const listed=await bound.prepare(FENCE_STATUS_SQL).bind().all();
 assert.deepEqual(listed.results.map(row=>row.name).sort(),fenceNames,'the historical claim operator accepts the one-scan fence name probe');
 await assert.rejects(()=>bound.prepare("SELECT (SELECT version FROM schema_contract WHERE id=1) AS version, COALESCE(SUM(CASE WHEN type='table' AND name LIKE 'identity_evidence_writer%' THEN 1 ELSE 0 END),0) AS control, COALESCE(SUM(CASE WHEN type='table' AND name LIKE 'identity_evidence_commit_%' THEN 1 ELSE 0 END),0) AS fence FROM sqlite_master").bind().all(),error=>error.code==='read_unaudited_statement','a SUM/CASE fence rewrite is refused by the operator audit');
}

const countQueries=(file,match)=>{
 const seen=[];
 const db=d1Standin(file,{onQuery:sqlText=>{if(match(sqlText))seen.push(sqlText);}});
 return {db,seen};
};
const inventoryMatch=sql=>/sqlite_master/.test(sql)&&/discovery/.test(sql);
const extrasMatch=sql=>/FROM projector_window LIMIT 1/.test(sql)||/FROM discovery_epg_priority LIMIT 1/.test(sql)||(/finalized_run_id/.test(sql)&&/published_epg_authority/.test(sql));

// AIR-903. An installed Discovery pin does not inventory sqlite_master. Optional extras are bound LIMIT 1 / column probes.
{
 const {db,seen}=countQueries(current,inventoryMatch);
 const env={DB:db,BUCKET:new MemoryBucket()};
 const first=await Authority.readAuthority(env);
 assert.equal(first.ready,true);
 assert.equal(seen.length,0,'an installed Discovery pin does not inventory sqlite_master');
 await Authority.readAuthority(env);
 assert.equal(seen.length,0,'no scope: the second installed pin still does not inventory');
 sqlite(current,"UPDATE discovery_authority SET cutover='held' WHERE id=1");
 await assert.rejects(()=>Authority.readAuthority(env),error=>error.code==='discovery_unavailable');
 sqlite(current,"UPDATE discovery_authority SET cutover='open' WHERE id=1");
}

// With a scope the positive extras names are reused; the marker is still read fresh, including a hold and a generation change.
{
 const {db,seen}=countQueries(current,extrasMatch);
 let now=1_000;
 const env={DB:db,BUCKET:new MemoryBucket(),gateReuse:createGateReuse({now:()=>now})};
 const first=await Authority.readAuthority(env);
 assert.equal(first.ready,true);
 assert.equal(seen.length,3,'the first pin probes window, priority and the certificate column');
 const second=await Authority.readAuthority(env);
 assert.equal(second.generation,first.generation);
 assert.equal(seen.length,3,'a scope reuses the positive Discovery extras');
 sqlite(current,"UPDATE discovery_authority SET generation=generation+1 WHERE id=1");
 const moved=await Authority.readAuthority(env);
 assert.equal(moved.generation,first.generation+1,'the marker generation stays a fresh read');
 sqlite(current,"UPDATE discovery_authority SET cutover='held' WHERE id=1");
 await assert.rejects(()=>Authority.readAuthority(env),error=>error.code==='discovery_unavailable','a held marker is refused even while the extras are reused');
 sqlite(current,"UPDATE discovery_authority SET cutover='open' WHERE id=1");
 now+=5001;
 await Authority.readAuthority(env);
 assert.equal(seen.length,6,'an expired fact probes extras again');
}

// A Discovery read that opens and closes the authority inventories sqlite_master zero times on an installed domain, and does not leave a scope on the caller's env.
{
 const {db,seen}=countQueries(current,inventoryMatch);
 const env={DB:db,BUCKET:new MemoryBucket()};
 const admitted=await Authority.readFilmAdmission(env,'1');
 assert.equal(admitted.handled,true);
 assert.equal(seen.length,0,'the opening and closing authority reads do not inventory an installed domain');
 assert.equal(env.gateReuse,undefined,'the read scope is not written back onto the caller env');
 await Authority.readAuthority(env);
 assert.equal(seen.length,0,'a later authority read on the original env still does not inventory');
}

// Absent and partial Discovery schemas are not kept.
{
 const env={DB:d1Standin(before11),DISCOVERY_DB_OPTIONAL:'standin',gateReuse:createGateReuse()};
 const absent=await Authority.readAuthority(env);
 assert.equal(absent.ready,false);
 assert.equal(env.gateReuse.facts.has('discovery_schema'),false,'an uninstalled domain is not remembered');
 const partial=path.join(root,'partial-discovery.sqlite');
 fs.copyFileSync(current,partial);
 sqlite(partial,'DROP TABLE discovery_intent');
 const broken={DB:d1Standin(partial),gateReuse:createGateReuse()};
 await assert.rejects(()=>Authority.readAuthority(broken),error=>error.code==='discovery_unavailable');
 assert.equal(broken.gateReuse.facts.has('discovery_schema'),false,'a partial install is not remembered');
}

// Fence: ready is reused; absent and inconsistent stay fail-closed and unkept.
{
 const {db,seen}=countQueries(current,sql=>/sqlite_master/.test(sql)&&/identity_evidence_writer/.test(sql));
 const env={DB:db,gateReuse:createGateReuse()};
 assert.deepEqual(await readFenceStatus(env),{control:'ready',fence:true});
 assert.equal(seen.length,1);
 assert.deepEqual(await readFenceStatus(env),{control:'ready',fence:true});
 assert.equal(seen.length,1,'a scope reuses a ready fence schema');
}
{
 const env={DB:d1Standin(before56),gateReuse:createGateReuse()};
 const status=await readFenceStatus(env);
 assert.equal(status.fence,false);
 assert.equal(env.gateReuse.facts.has('identity_evidence_fence'),false,'an absent fence schema is not remembered');
}
{
 const damaged=path.join(root,'damaged-fence.sqlite');
 fs.copyFileSync(current,damaged);
 sqlite(damaged,'DROP TABLE identity_evidence_commit_witness');
 const env={DB:d1Standin(damaged),gateReuse:createGateReuse()};
 await assert.rejects(()=>readFenceStatus(env),error=>error.code==='film_person_unavailable');
 assert.equal(env.gateReuse.facts.has('identity_evidence_fence'),false);
}

// Watchlist ack and wake: positive catalogues reuse; absence is not kept; wake mode stays fresh; a malformed row is still refused on the fresh control read.
{
 const file=path.join(root,'ack.sqlite');
 fs.copyFileSync(current,file);
 sqlite(file,"UPDATE watchlist_authority SET mode='d1', writes='open', generation=1 WHERE id=1");
 const seen=[];
 const db=d1Standin(file,{onQuery:sqlText=>{if(/sqlite_master/.test(sqlText)&&/watchlist_discovery_/.test(sqlText))seen.push(sqlText);}});
 const env={DB:db,gateReuse:createGateReuse()};
 const first=await Ack.readAckSchema(env);
 assert.equal(first.ok,true);
 assert.equal(first.present,true);
 const afterFirst=seen.length;
 assert.ok(afterFirst>=1);
 const second=await Ack.readAckSchema(env);
 assert.equal(second.present,true);
 assert.equal(seen.length,afterFirst,'a scope reuses the positive acknowledgement catalogue');
 sqlite(file,"UPDATE watchlist_discovery_wake SET mode='capture', generation=generation+1 WHERE id=1");
 const captured=await Ack.readAckSchema(env);
 assert.equal(captured.ok,true);
 assert.equal(captured.present,true);
 sqlite(file,'DROP TABLE watchlist_discovery_watermark');
 const missing=await Ack.readAckSchema(env);
 assert.equal(missing.ok,false,'a missing watermark table is refused on the fresh control read');
}
{
 const env={DB:d1Standin(beforeAck),gateReuse:createGateReuse()};
 const absent=await Ack.readAckSchema(env);
 assert.equal(absent.ok,true);
 assert.equal(absent.present,false);
 assert.equal(env.gateReuse.facts.has('watchlist_ack_schema'),false,'an absent acknowledgement schema is not remembered');
}
{
 const file=path.join(root,'ack-op.sqlite');
 fs.copyFileSync(current,file);
 sqlite(file,"UPDATE watchlist_authority SET mode='d1', writes='open', generation=1 WHERE id=1");
 const seen=[];
 const env={DB:d1Standin(file,{onQuery:sqlText=>{if(/sqlite_master/.test(sqlText)&&/watchlist_discovery_ack/.test(sqlText))seen.push(sqlText);}})};
 const recorded=await Ack.recordPendingReceipts(env,{leaseId:'lease',programmeGeneration:'run'});
 assert.equal(recorded.ok,true,JSON.stringify(recorded));
 assert.equal(env.gateReuse,undefined,'the acknowledgement scope is not written back onto the caller env');
 const after=seen.length;
 await Ack.readAckSchema(env);
 assert.ok(seen.length>after,'a later catalogue read on the original env probes again');
}
{
 const file=path.join(root,'wake.sqlite');
 fs.copyFileSync(current,file);
 sqlite(file,"UPDATE watchlist_authority SET mode='d1', writes='open', generation=1 WHERE id=1");
 const seen=[];
 const db=d1Standin(file,{onQuery:sqlText=>{if(/sqlite_master/.test(sqlText)&&/watchlist_discovery_wake/.test(sqlText)&&!/watchlist_discovery_ack/.test(sqlText))seen.push(sqlText);}});
 const env={DB:db,gateReuse:createGateReuse()};
 const film=id=>({id,title:'Film '+id,year:2000,url:'https://letterboxd.com/film/'+id+'/'});
 const drain=async()=>{for(;;){const todo=await Watchlist.pendingEffects(env);assert.equal(todo.ok,true,JSON.stringify(todo));if(!todo.effects.length)return;const effect=todo.effects[0];const done=await Watchlist.completeEffect(env,{snapshotId:effect.snapshotId,effect:effect.effect,receipt:'r:'+effect.version+':'+effect.effect},{now:Date.parse('2026-12-19T00:00:00.000Z')});assert.equal(done.ok,true,JSON.stringify(done));}};
 const published=await Watchlist.publishSnapshot(env,[film('lb1')],{scanId:'air968',observedAt:'2026-12-19T00:00:00.000Z'},{now:Date.parse('2026-12-19T00:00:00.000Z')});
 assert.equal(published.ok,true,JSON.stringify(published));
 const afterFirst=seen.length;
 assert.ok(afterFirst>=1);
 await drain();
 const again=await Watchlist.publishSnapshot(env,[film('lb1'),film('lb2')],{scanId:'air968b',observedAt:'2026-12-19T00:00:01.000Z'},{now:Date.parse('2026-12-19T00:00:01.000Z')});
 assert.equal(again.ok,true,JSON.stringify(again));
 assert.equal(seen.length,afterFirst,'a scope reuses the positive wake catalogue');
 await drain();
 sqlite(file,"UPDATE watchlist_discovery_wake SET mode='capture', generation=generation+1 WHERE id=1");
 const captured=await Watchlist.publishSnapshot(env,[film('lb1'),film('lb2'),film('lb3')],{scanId:'air968c',observedAt:'2026-12-19T00:00:02.000Z'},{now:Date.parse('2026-12-19T00:00:02.000Z')});
 assert.equal(captured.ok,true,JSON.stringify(captured));
}

assert.match(fs.readFileSync('src/worker.js','utf8'),/async fetch\(request,env,execution\)\{return observeUserRead/);
assert.doesNotMatch(fs.readFileSync('src/discovery.js','utf8'),/withOperationGateReuse/);
assert.match(fs.readFileSync('scripts/bundle-scope.mjs','utf8'),/createGateReuse,peekSchemaFact,rememberSchemaFact\}=FilmPersonAuthority/);
assert.match(fs.readFileSync('scripts/bundle-scope.mjs','utf8'),/many,one,reuseSchemaFact\}=FilmPersonAuthority/);
assert.match(fs.readFileSync('build.mjs','utf8'),/withAckSchemaScope\}=WatchlistDiscoveryAck/);

console.log('air-968-schema-probes: ok');
