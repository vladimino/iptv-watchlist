import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-743: the approved pins are the batch pins, a lost response is classified once, and a real promotion is what capture records.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {activateOnce, activationVerdict, readActivationPins} from '../src/watchlist-discovery-activation.js';
import {execute, operatorSha256, runWatchlistDiscoveryActivation} from '../scripts/watchlist-discovery-activation.mjs';
import {UNACKNOWLEDGED_PAGE} from '../src/watchlist-discovery-ack.js';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID} from '../scripts/published-epg-production.mjs';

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
assert.equal(lost.status,'unknown','a lost response plus a capture any competing call could have written is not proof this call landed');
assert.equal(lost.attribution,'compatible_unattributed');
assert.equal(lost.writes,null);
assert.equal(lost.retry,false);
assert.equal(wake(lostFile).mode,'capture');
const missed=copy();
const missedOut=await activateOnce({prepare:d1Standin(missed).prepare.bind(d1Standin(missed)),batch:async()=>{throw new Error('write_uncertain outcome is unknown');}},{expect:pins,confirmGo:true,now:NOW});
assert.equal(missedOut.status,'not_landed');
assert.equal(missedOut.writes,false);
assert.equal(wake(missed).mode,'off');
assert.equal(marks(missed),0);
assert.equal(activationVerdict({reason:'uncertain',uncertain:true},{ok:false},pins).status,'unknown');
assert.equal(activationVerdict({outcome:'installed',committed:true},{ok:true,wakeMode:'capture',wakeGeneration:pins.wakeGeneration+1,watermarkRows:1,watermarkVersion:pins.pointerVersion+1,pointerVersion:pins.pointerVersion+1,handoffRows:2,ackRows:2},pins).status,'landed','a promotion after this commit does not erase it');

const digest=operatorSha256();
const status=await execute('status',{binding:d1Standin(copy())});
assert.equal(status.writes,false);
assert.equal(status.operatorSha256,digest);
const unauthorized=await execute('activate',{binding:d1Standin(copy()),expect:pins,confirm:true,go:'https://example.test/go',operator:'nope'});
assert.equal(unauthorized.reason,'operator_digest');
assert.equal(unauthorized.retry,false);

// The page the receipt writer actually runs: one seek after the last receipt of one valid snapshot.
const bound=(cursor,limit)=>{const values=["'s1'","'"+cursor.kind+"'","'"+cursor.lid+"'",String(limit)];let i=0;return UNACKNOWLEDGED_PAGE.replace(/\?/g,()=>values[i++]);};
const fill=(target,acked,open)=>{
 const total=acked+open,sha='c'.repeat(64);
 sql(target,"INSERT INTO watchlist_staging (snapshot_id, attempt_id, expected_count, expected_sha256, started_at) VALUES ('s1','a',"+total+",'"+sha+"','"+T+"'); INSERT INTO watchlist_snapshot (snapshot_id, version, scan_id, observed_at, committed_at, film_count, list_sha256, prev_version, slot_key) VALUES ('s1',1,'scan','"+T+"','"+T+"',"+total+",'"+sha+"',0,'2026-12-14T1800'); INSERT INTO watchlist_effect (snapshot_id, effect, status, attempts) VALUES ('s1','discovery_handoff','pending',0);");
 let text='';
 for(let i=0;i<total;i++){
  const lid=String(i).padStart(5,'0');
  text+="INSERT INTO watchlist_change (snapshot_id, kind, lid, ordinal, prev_ordinal) VALUES ('s1','added','"+lid+"',"+i+",NULL);";
  if(i<acked)text+="INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, slot_status, programme_generation, state, due_at, reason, revision, updated_at) VALUES ('s1','added','"+lid+"',1,'k','"+T+"','finished','g','cancelled',NULL,'superseded',1,'"+T+"');";
 }
 sql(target,text);
};
const measure=(target,sqlText)=>{const out=spawnSync('sqlite3',[target],{input:'.mode list\n.stats on\n'+sqlText+';',encoding:'utf8'}).stdout;return {steps:Number(/Virtual Machine Steps:\s+(\d+)/.exec(out)[1]),rows:out.split('\n').filter(line=>/^added\|/.test(line)).length};};
const fresh=copy();fill(fresh,0,25);
const later=copy();fill(later,1500,25);
const tail=copy();fill(tail,25,0);
const freshWork=measure(fresh,bound({kind:'',lid:''},25));
const laterWork=measure(later,bound({kind:'added',lid:'01499'},25));
const tailWork=measure(tail,bound({kind:'added',lid:'00024'},25));
assert.equal(freshWork.rows,25);
assert.equal(laterWork.rows,25,'the later page is the 25 changes after the receipted prefix');
assert.equal(tailWork.rows,0,'a covered snapshot has an empty tail');
assert.ok(laterWork.steps<freshWork.steps+150,'the seek stays a short walk, not a scan of the prefix: '+freshWork.steps+' -> '+laterWork.steps);
const plan=spawnSync('sqlite3',[later],{input:'EXPLAIN QUERY PLAN '+bound({kind:'added',lid:'01499'},25)+';',encoding:'utf8'}).stdout;
assert.match(plan,/SEARCH c USING COVERING INDEX sqlite_autoindex_watchlist_change_1/);
assert.doesNotMatch(plan,/SCAN c/);
console.log('watchlist-discovery-activation: ok (page VM steps '+freshWork.steps+' / '+laterWork.steps+' / '+tailWork.steps+')');

// The CLI path, against a mocked D1 HTTP endpoint: the URL carries the production database id, status is read-only, and one activation is one three-statement batch.
{
 const env={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'token',D1_BACKFILL_DATABASE_ID:PRODUCTION_DATABASE_ID};
 const answer=(body,status=200)=>Promise.resolve({ok:status<400,status,json:async()=>body});
 const catalogue=[
  ['watchlist_discovery_ack','table'],['watchlist_discovery_ack_forward','trigger'],['watchlist_discovery_ack_no_delete','trigger'],['watchlist_discovery_ack_due','index'],
  ['watchlist_effect_handoff','index'],['watchlist_discovery_watermark','table'],['watchlist_discovery_watermark_forward','trigger'],['watchlist_discovery_watermark_no_delete','trigger'],
 ].map(([name,type])=>({type,name,tbl_name:name.startsWith('watchlist_effect')?'watchlist_effect':name.replace(/_forward|_no_delete|_due/,'')}));
 const wakeRows=[
  {type:'table',name:'watchlist_discovery_wake',tbl_name:'watchlist_discovery_wake'},
  {type:'trigger',name:'watchlist_discovery_wake_forward',tbl_name:'watchlist_discovery_wake'},
  {type:'trigger',name:'watchlist_discovery_wake_no_delete',tbl_name:'watchlist_discovery_wake'},
 ];
 const rowsFor=sql=>{
  if(sql.includes('watchlist_discovery_wake_forward'))return wakeRows;
  if(sql.includes('sqlite_master'))return catalogue;
  if(sql.includes('schema_contract'))return [{version:76}];
  if(sql.includes("watchlist_authority"))return [{generation:4,writes:'open'}];
  if(sql.includes('watchlist_discovery_wake'))return [{mode:'off',generation:0}];
  if(sql.includes('watchlist_current'))return [{version:3}];
  if(sql.includes('watchlist_discovery_watermark'))return [];
  if(sql.includes('COUNT(*)')&&sql.includes('discovery_handoff'))return [{n:0}];
  if(sql.includes('discovery_handoff'))return [];
  if(sql.includes('COUNT(*)'))return [{n:0}];
  if(sql.includes('letterboxd_sync_mode'))return [{epoch:7}];
  return [];
 };
 const seen={urls:[],writes:0,installed:false};
 const fetchImpl=async(url,init)=>{
  seen.urls.push(String(url));
  if(init.method==='GET')return answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  const batchSql=Array.isArray(body.batch)?body.batch.map(item=>String(item.sql)).join('\n'):'';
  const sql=String(body.sql||batchSql);
  if(sql.includes('UPDATE watchlist_discovery_wake')){
   seen.writes++;
   seen.installed=true;
   assert.equal(body.batch.length,3,'the activation batch is the guard, the wake update and the watermark insert');
   return answer({success:true,result:body.batch.map(()=>({success:true,results:[]}))});
  }
  if(seen.installed&&sql.includes('watchlist_discovery_wake')&&!sql.includes('sqlite_master'))return answer({success:true,result:[{success:true,results:[{mode:'capture',generation:1}]}]});
  if(seen.installed&&sql.includes('watchlist_discovery_watermark')&&!sql.includes('COUNT'))return answer({success:true,result:[{success:true,results:[{version:3}]}]});
  return answer({success:true,result:[{success:true,results:rowsFor(sql)}]});
 };
 const base=['node','script','--target','iptv'];
 const status=await runWatchlistDiscoveryActivation({argv:[...base],env,fetchImpl,stdout:()=>{},stderr:()=>{}});
 assert.equal(status,0);
 assert.equal(seen.writes,0);
 assert.ok(seen.urls.every(url=>url.includes('/d1/database/'+PRODUCTION_DATABASE_ID)));
 assert.ok(!seen.urls.some(url=>url.includes('undefined')));
 const expectArgs=['--expect-schema','76','--expect-authority-generation','4','--expect-wake','off','--expect-wake-generation','0','--expect-version','3','--expect-epoch','7','--expect-watermark-rows','0','--expect-handoff-rows','0','--expect-ack-rows','0'];
 const code=await runWatchlistDiscoveryActivation({argv:[...base,'--activate','--confirm','activate','--go','https://example.test/go','--operator-sha256',operatorSha256(),...expectArgs],env,fetchImpl,stdout:()=>{},stderr:()=>{}});
 assert.equal(code,0);
 assert.equal(seen.writes,1,'one activation is one batch');
 const lost={writes:0,installed:false};
 const lostFetch=async(url,init)=>{
  if(init.method==='GET')return answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
  const body=JSON.parse(init.body);
  const batchSql=Array.isArray(body.batch)?body.batch.map(item=>String(item.sql)).join('\n'):'';
  const sql=String(body.sql||batchSql);
  if(sql.includes('UPDATE watchlist_discovery_wake')){
   lost.writes++;
   lost.installed=true;
   return answer({success:true,result:[{success:true}]});
  }
  const rows=rowsFor(sql);
  if(lost.installed&&sql.includes('watchlist_discovery_wake')&&!sql.includes('sqlite_master'))return answer({success:true,result:[{success:true,results:[{mode:'capture',generation:1}]}]});
  if(lost.installed&&sql.includes('watchlist_discovery_watermark')&&!sql.includes('COUNT'))return answer({success:true,result:[{success:true,results:[{version:3}]}]});
  return answer({success:true,result:[{success:true,results:rows}]});
 };
 const lostCode=await runWatchlistDiscoveryActivation({argv:[...base,'--activate','--confirm','activate','--go','https://example.test/go','--operator-sha256',operatorSha256(),...expectArgs],env,fetchImpl:lostFetch,stdout:()=>{},stderr:()=>{}});
 assert.equal(lostCode,1);
 assert.equal(lost.writes,1,'an unproven write response is not followed by a second batch');
 const broken=async()=>answer({success:true,result:[{success:true}]});
 const failed=await runWatchlistDiscoveryActivation({argv:[...base],env,fetchImpl:async(url,init)=>init.method==='GET'?answer({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}}):broken(),stdout:()=>{},stderr:()=>{}});
 assert.equal(failed,1,'a response without a result array is not an empty table and status fails');
}
