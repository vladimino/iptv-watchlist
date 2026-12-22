import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// ADR 0135 (AIR-459), the INERT D1 gate of the EPG-priority Discovery pause. Local sqlite stand-ins for D1 (the sqlite3 CLI, each batch one
// transaction) and a memory bucket for R2. Nothing here calls Cloudflare, TMDB or production, and migration 0022 is applied only to throwaway files.
// Covered: the migration file, an ABSENT table (byte-for-byte today), the race matrix T31-T41 on the real `acquireLease` / `writeWorkflow` /
// `writeContinuation` / `importSegment` / `publishGeneration` statements, soft-busy (no budget, no 502), the diagnostic fields, and a STRUCTURAL list of
// every generation-moving statement and every lease acquirer, so a new writer without the predicate or without the `epg` role fails here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import * as PublishedEpg from '../src/published-epg.js';
import {EPG_PRIORITY_LEAD_MINUTES,DISCOVERY_EPG_PRIORITY_POLL_MS} from '../src/domain/epg-priority-pause.js';
import {madridInstant} from '../src/domain/orchestration-policy.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-epg-priority-gate-'));
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
let databases=0;
// The write fence reads the DATABASE clock (`PRIORITY_DB_NOW_SQL`). The stand-in replaces it with the frozen test clock when the statement is built, and `crossAt` moves both the
// database clock and `Date.now()` to a later instant AFTER the Worker's pre-read and BEFORE the batch runs: a deterministic read-to-write boundary crossing.
const DB_NOW="(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
let crossAt=null,beforeBatch=null;
const standinOptions={
 rewrite:sql=>sql.split(DB_NOW).join('('+String(clock)+')'),
 onBatch:async statements=>{
  if(beforeBatch){const hook=beforeBatch;beforeBatch=null;await hook();}
  if(crossAt!==null){const from='('+String(clock)+')',to='('+String(crossAt)+')';for(const item of statements)item.text=item.text.split(from).join(to);clock=crossAt;crossAt=null;}
 },
};
const migrated=(upTo=22,opts=standinOptions)=>{
 const file=path.join(root,'g-'+(databases++)+'.sqlite');
 const sql='PRAGMA foreign_keys=ON;\n'+files.filter(name=>Number(name.slice(0,4))<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
 const result=sqliteSync(['-bail',file],{input:sql,encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 return {file,db:d1Standin(file,opts)};
};
const first=(db,sql)=>Object.values(db.sql(sql)[0]||{})[0];
const generation=db=>Number(first(db,'SELECT generation FROM discovery_authority WHERE id=1'));
const row=db=>({...db.sql('SELECT state, owed_day_key AS owed, override_day_key AS override FROM discovery_epg_priority WHERE id=1')[0]});
const leaseRow=db=>({...db.sql('SELECT lease_id AS leaseId, expires_at AS expiresAt, holder_kind AS kind FROM discovery_lease WHERE id=1')[0]});
const envFor=(db,extra={})=>({DB:db,BUCKET:new MemoryBucket(),discoveryLease:null,...extra});

// A frozen clock. Every Worker statement reads `Date.now()`, so the Madrid wall time of each case is exact (CET in November, CEST in July).
const realNow=Date.now;
let clock=realNow();
Date.now=()=>clock;
const D1='2026-11-12',D2='2026-11-13',D3='2026-11-14';
const at=(day,h,m=0)=>{clock=madridInstant(day,h,m);return clock;};
const setPointer=(db,run,dayKey,pin=run)=>{
 db.sql("UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+run+"'"+(dayKey===undefined?'':", madrid_run_key="+(dayKey?"'"+dayKey+"'":'NULL'))+" WHERE id=1");
 db.sql("UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+pin+"', published_programme_run_id='"+pin+"' WHERE id=1");
};
// Yesterday (D1) published and handed off under run-1.
const armed=(upTo=22)=>{const made=migrated(upTo);setPointer(made.db,'run-1',upTo>=22?D1:undefined);return made;};
const take=(env,context={})=>Authority.acquireLease(env,{programmeRunId:'run-1',...context});

assert.equal(EPG_PRIORITY_LEAD_MINUTES,5);
assert.equal(DISCOVERY_EPG_PRIORITY_POLL_MS,60000);

// 0. The migration file: follows a complete version 21, refuses anything else, seeds ONE clear row, no expiry column, version 22 and never down.
{
 const sql=fs.readFileSync('migrations/0022_epg_priority_pause.sql','utf8');
 assert.match(sql,/version = 21/);
 assert.doesNotMatch(sql.split('\n').filter(line=>!line.startsWith('--')).join('\n'),/expires_at|expiry|ttl/i,'a business pause has no expiry column');
 assert.doesNotMatch(sql,/\b(DROP|DELETE FROM)\b/);
 const old=migrated(20);
 assert.notEqual(sqliteSync(['-bail',old.file],{input:sql,encoding:'utf8'}).status,0,'refuses version 20');
 const {db,file}=migrated(21);
 assert.equal(Number(first(db,"SELECT COUNT(*) FROM sqlite_master WHERE name='discovery_epg_priority'")),0,'0021 alone has no pause table');
 const applied=sqliteSync(['-bail',file],{input:sql,encoding:'utf8'});
 assert.equal(applied.status,0,applied.stderr);
 assert.equal(Number(first(db,'SELECT version FROM schema_contract')),22);
 assert.deepEqual(row(db),{state:'clear',owed:null,override:null});
 assert.equal(Number(first(db,'SELECT COUNT(*) FROM discovery_epg_priority')),1);
 assert.throws(()=>db.sql("INSERT INTO discovery_epg_priority (id,state) VALUES (2,'clear')"));
 assert.throws(()=>db.sql("UPDATE discovery_epg_priority SET state='paused', owed_day_key=NULL WHERE id=1"),'paused names its date');
 assert.throws(()=>db.sql("UPDATE discovery_epg_priority SET override_day_key='tomorrow' WHERE id=1"),'an override is a date');
 assert.throws(()=>db.sql("UPDATE published_epg_authority SET madrid_run_key='13/11/2026' WHERE id=1"),'the published day is a date');
 assert.throws(()=>db.sql("UPDATE schema_contract SET version=21"),/downgrade/);
 assert.match(fs.readFileSync('migrations/README.md','utf8'),/0022_epg_priority_pause\.sql/);
}

// 1. The table ABSENT: today's behaviour, byte for byte. A deploy before the file changes nothing, and there is no flag.
{
 const {db}=armed(21);
 const env=envFor(db);
 assert.equal((await Authority.readAuthority(env)).priorityTable,false);
 at(D2,16,56);
 const taken=await take(env);
 assert.ok(taken.lease,'no pause table: a chunk is admitted at 16:56');
 assert.equal(Number(first(db,"SELECT COUNT(*) FROM sqlite_master WHERE name='discovery_epg_priority'")),0);
 assert.equal(Object.keys(db.sql('SELECT * FROM discovery_lease')[0]).includes('holder_kind'),false,'the lease statement is today\'s: no new column');
 await Authority.writeWorkflow(envFor(db),{schemaVersion:1,instanceId:'i-1',programmeRunId:'run-1',series:0},undefined);
}

// T31. Acquire at or after 16:55 Madrid, today unconfirmed, row still `clear`: the lease UPDATE matches nothing, the same batch arms the row,
// `epg_priority` / wait, the 60 s poll, no lease and no generation move. Before 16:55 the chunk is admitted.
{
 const {db}=armed();
 const env=envFor(db);
 assert.equal((await Authority.readAuthority(env)).priorityTable,true);
 at(D2,16,54);
 const before=await take(env);
 assert.ok(before.lease,'16:54 admits (yesterday published and pinned)');
 assert.equal(leaseRow(db).kind,'discovery');
 db.sql('UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1');
 const generationBefore=generation(db);
 at(D2,16,55);
 const refused=await take(env);
 assert.equal(refused.lease,null);
 assert.equal(refused.busy.kind,'epg_priority');
 assert.equal(refused.busy.owedDayKey,D2);
 assert.equal(refused.busy.nextCatchUpAt,new Date(clock+60000).toISOString());
 assert.equal(refused.busy.pollMs,60000);
 assert.deepEqual(row(db),{state:'paused',owed:D2,override:null},'the second statement of the same batch armed the row');
 assert.equal(leaseRow(db).leaseId,null,'no lease row changed');
 assert.equal(generation(db),generationBefore);
 for(const [h,m] of [[17,0],[18,30],[19,59]]){at(D2,h,m);assert.equal((await take(env)).busy.kind,'epg_priority',h+':'+m+' still paused: no business TTL');}
}

// P0 (review of #605): the close time and the programme fence are enforced INSIDE the lease UPDATE, not by the pre-read.
// (1) The Worker reads at 16:54:59.5, yesterday's publication admits; the database clock is past 16:55 when the UPDATE runs: no lease, and the pause names itself.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,54);
 clock+=59500;
 crossAt=madridInstant(D2,16,55)+1000;
 const crossed=await take(env);
 assert.equal(crossed.lease,null,'a chunk admitted on yesterday\'s publication across the boundary is refused at the write');
 assert.equal(crossed.busy.kind,'epg_priority');
 assert.equal(leaseRow(db).leaseId,null);
 assert.deepEqual(row(db),{state:'paused',owed:D2,override:null},'the boundary crossing armed the row in the same batch');
 // Before the boundary on the database clock too: admitted.
 const {db:early}=armed();
 at(D2,16,54);
 clock+=59500;
 assert.ok((await take(envFor(early))).lease,'both clocks before 16:55: admitted');
}
// (2) Override fence: the pre-read approves run-1 under an override for today; the pointer moves to run-2 before the UPDATE. The override still names today, but it admits only the id
// the pointer names AT THE WRITE: no lease for the old run.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,56);
 await take(env);
 db.sql("UPDATE discovery_epg_priority SET override_day_key='"+D2+"' WHERE id=1");
 beforeBatch=()=>{db.sql("UPDATE published_epg_authority SET programme_run_id='run-2' WHERE id=1");};
 const raced=await take(env,{programmeRunId:'run-1'});
 assert.equal(raced.lease,null,'the override cannot lease a run the pointer no longer names');
 assert.equal(raced.busy.kind,'generation_mismatch','a stale programme is the hard stale-generation fence, not a soft lost_race');
 assert.equal(leaseRow(db).leaseId,null);
}
// (3) Published fence: yesterday published and pinned for run-1; both move to run-2 between the pre-read and the UPDATE. A request for run-1 is not admitted for run-2's pointer.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,10,0);
 beforeBatch=()=>{db.sql("UPDATE published_epg_authority SET programme_run_id='run-2' WHERE id=1");db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");};
 const raced=await take(env,{programmeRunId:'run-1'});
 assert.equal(raced.lease,null,'a stale programme id is refused by the statement itself');
 assert.equal(raced.busy.kind,'generation_mismatch','ordinary publication: stale_generation, not lost_race');
 assert.notEqual(raced.busy.kind,'lost_race');
}
// (3b) The race that starts PAUSED: the pre-read says `epg_priority` for run-1, then the publication lands (pointer and pin move to run-2, stamped for today) before the statement.
// The old decision must not be returned: a request for run-1 is now the hard stale-generation fence, not another soft wait.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,56);
 beforeBatch=()=>{
  db.sql("UPDATE published_epg_authority SET programme_run_id='run-2', madrid_run_key='"+D2+"' WHERE id=1");
  db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");
 };
 const raced=await take(env,{programmeRunId:'run-1'});
 assert.equal(raced.lease,null);
 assert.equal(raced.busy.kind,'generation_mismatch','a paused pre-read does not survive a publication that landed before the write');
 assert.notEqual(raced.busy.kind,'epg_priority');
 // Control: with nothing moving, the same paused request stays the soft wait.
 const {db:still}=armed();
 at(D2,16,56);
 assert.equal((await take(envFor(still),{programmeRunId:'run-1'})).busy.kind,'epg_priority');
}
// (4) The lease-free writers carry the same bound clock and id: a continuation for a stale programme, or across the boundary, is refused inside its own statement.
{
 const {db}=armed();
 at(D2,16,54);
 clock+=59500;
 const generationBefore=generation(db);
 crossAt=madridInstant(D2,16,55)+1000;
 await assert.rejects(Authority.writeWorkflow(envFor(db),{schemaVersion:1,instanceId:'i-race',programmeRunId:'run-1',series:0},undefined),error=>error.code==='discovery_epg_priority'||error.code==='discovery_fence');
 assert.equal(generation(db),generationBefore,'no generation move across the boundary');
 at(D2,10,0);
 assert.equal((await Authority.writeContinuation(envFor(db),{stage:'running',programmeRunId:'run-9'},undefined)).saved,false,'a lost fence is `saved: false`, as before');
 assert.equal(generation(db),generationBefore,'a continuation for another programme is refused');
}

// T32. The in-flight holder renews during the pause; renewLease carries no predicate; no new admission. EPG's own acquire (and sealStep) is exempt.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,54);
 clock+=30000;
 const holder=(await take(env)).lease;
 assert.ok(holder);
 at(D2,16,55);
 clock+=10000;
 const second=await take(envFor(db));
 assert.equal(second.lease,null);
 assert.equal(second.busy.kind,'epg_priority','the pause names itself ahead of lease_held');
 assert.equal(second.busy.ownerKind,'discovery');
 assert.equal(second.busy.holdExpiresAt,holder.expiresAt);
 const renewed=await Authority.renewLease(env,holder,{programmeRunId:'run-1'});
 assert.equal(renewed.ok,true,'the in-flight chunk keeps its lease');
 // The publication: role epg takes the lease the moment the holder drops it; the pause does not stop it, and the holder kind is recorded.
 db.sql('UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1');
 const epg=await Authority.acquireLease(envFor(db),{programmeRunId:null,role:'epg'});
 assert.ok(epg.lease,'EPG publication is exempt');
 assert.equal(leaseRow(db).kind,'epg');
 const during=await take(envFor(db));
 assert.equal(during.busy.kind,'epg_priority');
 assert.equal(during.busy.ownerKind,'epg','the diagnostic names the owner kind');
 assert.deepEqual(Object.keys(during.busy).sort(),['expiresAt','holdExpiresAt','kind','nextCatchUpAt','owedDayKey','ownerKind','pollMs'],'no Film id, SQL or continuation body');
 // Expired lease, pause still open: the next acquire is refused and the pause is not released.
 clock+=Authority.LEASE_TTL_MS+1;
 const expired=await take(envFor(db));
 assert.equal(expired.busy.kind,'epg_priority');
 assert.equal(expired.busy.ownerKind,'none');
 assert.equal(row(db).state,'paused');
}

// T33. Row missing, or table presence unreadable, fails closed; only a verified-absent table admits as today.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,0);
 db.sql('DELETE FROM discovery_epg_priority');
 await assert.rejects(take(env),error=>error.code==='discovery_epg_priority_evidence');
 assert.equal(leaseRow(db).leaseId,null);
 assert.equal(row(db).state,undefined);
 // A malformed row (the CHECKs refuse it, so it is forced) is unreadable too.
 db.sql("INSERT INTO discovery_epg_priority (id,state) VALUES (1,'clear')");
 db.sql("PRAGMA ignore_check_constraints=ON; UPDATE discovery_epg_priority SET override_day_key='soon' WHERE id=1");
 await assert.rejects(take(env),error=>error.code==='discovery_epg_priority_evidence');
 assert.equal(leaseRow(db).leaseId,null);
 // The pure contract is the single rule (no copy in SQL or the Worker): undefined / null presence is `evidence_unreadable`.
 const pure=await import('../src/domain/epg-priority-pause.js');
 for(const tablePresent of [undefined,null,'yes'])assert.equal(pure.discoveryAdmission({tablePresent,action:'acquire',nowMs:clock}).reason,'evidence_unreadable');
 assert.equal(pure.discoveryAdmission({tablePresent:false,action:'acquire',nowMs:clock}).admit,true);
}

// T34. `sealArchive` moved the pin to run-2 while the pointer still names run-1: the pause stays, run-2 is not admitted, and run-1 waits as epg_priority
// (not yet stale_generation). T35a: pointer and pin name one run but the published day is NULL or another date: not publication of the owed day.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,58);
 db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");
 assert.equal((await take(env)).busy.kind,'epg_priority','the previous id waits as epg_priority');
 const asked=await take(env,{programmeRunId:'run-2'});
 assert.equal(asked.lease,null);
 assert.equal(asked.busy.kind,'generation_mismatch','the new id is not admitted: a foreign id is the existing hard conflict (stale_generation)');
 // T35a: pointer run-2, pin run-2, day NULL, then the wrong date.
 db.sql("UPDATE published_epg_authority SET programme_run_id='run-2', madrid_run_key=NULL WHERE id=1");
 assert.equal((await take(env,{programmeRunId:'run-2'})).busy.kind,'epg_priority','a NULL day matches no owed day');
 db.sql("UPDATE published_epg_authority SET madrid_run_key='"+D1+"' WHERE id=1");
 assert.equal((await take(env,{programmeRunId:'run-2'})).busy.kind,'epg_priority','a different date is not the owed day');
 assert.equal(leaseRow(db).leaseId,null);
}

// T35. The pointer batch of `publishGeneration`: pin already equal to the run and the stamped day is the owed date. That one UPDATE writes
// `programme_run_id` and `madrid_run_key` together and clears the row; it never writes the pin. Pin behind: the row stays `paused`, and the
// replay branch (or the next acquire) clears it once the pointer, the pin and the day agree. Only then may the new id acquire.
{
 const programme=run=>({runId:run,updatedAt:'2026-11-13T15:30:00.000Z',watchlistCount:0,films:[]});
 const publish=(db,run,key)=>PublishedEpg.publishGeneration({DB:db,BUCKET:new MemoryBucket()},{programmeRunId:run,phase:'published',expectedProgrammeRunId:'run-1',madridRunKey:key,programme:programme(run),watchlist:{updatedAt:programme(run).updatedAt,films:[]}},{now:0});
 {
  const {db}=armed();
  const env=envFor(db);
  at(D2,16,56);
  await take(env);
  assert.deepEqual(row(db),{state:'paused',owed:D2,override:null});
  db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");
  const result=await publish(db,'run-2',D2);
  assert.equal(result.pointed,true);
  assert.equal(first(db,'SELECT madrid_run_key FROM published_epg_authority'),D2,'the day is written with the pointer');
  assert.equal(first(db,'SELECT programme_run_id FROM published_epg_authority'),'run-2');
  assert.deepEqual(row(db),{state:'clear',owed:null,override:null},'the pointer batch cleared the row');
  assert.equal(first(db,'SELECT published_programme_run_id FROM discovery_authority'),'run-2','the pointer batch did not write the pin');
  at(D2,17,30);
  assert.ok((await take(env,{programmeRunId:'run-2'})).lease,'the new id acquires');
  db.sql('UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1');
  assert.equal((await take(envFor(db),{programmeRunId:'run-1'})).busy.kind,'generation_mismatch','the previous id is stale');
 }
 {
  // Pin behind: the pointer is published first, the row stays paused, and the replay branch clears it later.
  const {db}=armed();
  const env=envFor(db);
  at(D2,16,56);
  await take(env);
  const result=await publish(db,'run-2',D2);
  assert.equal(result.pointed,true);
  assert.equal(row(db).state,'paused','pin still names run-1: not cleared');
  assert.equal((await take(env,{programmeRunId:'run-2'})).busy.kind,'epg_priority','pointer run-2, pin run-1: the new id is not admitted');
  assert.equal((await take(env,{programmeRunId:'run-1'})).busy.kind,'generation_mismatch','the previous id is stale once the pointer moved');
  db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");
  const replay=await publish(db,'run-2',D2);
  assert.equal(replay.replay,true);
  assert.deepEqual(row(db),{state:'clear',owed:null,override:null},'the replay branch cleared it once both name the run');
 }
 {
  // Pin behind and no replay: the next Discovery acquire clears the row (and admits) once pointer, pin and day agree.
  const {db}=armed();
  const env=envFor(db);
  at(D2,16,56);
  await take(env);
  await publish(db,'run-2',D2);
  db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");
  assert.equal(row(db).state,'paused');
  assert.ok((await take(env,{programmeRunId:'run-2'})).lease);
  assert.deepEqual(row(db),{state:'clear',owed:null,override:null});
 }
 {
  // T35a at the pointer: a publication with no frozen key stamps NULL and does not lift the pause.
  const {db}=armed();
  const env=envFor(db);
  at(D2,16,56);
  await take(env);
  db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");
  await publish(db,'run-2',null);
  assert.equal(first(db,'SELECT madrid_run_key FROM published_epg_authority'),null);
  assert.equal(row(db).state,'paused');
  assert.equal((await take(env,{programmeRunId:'run-2'})).busy.kind,'epg_priority','a seal with no frozen key does not lift the pause');
 }
 {
  // T35b. The run's frozen day is yesterday and the pointer commits after midnight: yesterday's pause lifts; today's opens only at 16:55 today.
  const {db}=armed();
  const env=envFor(db);
  at(D2,16,56);
  await take(env);
  db.sql("UPDATE discovery_authority SET programme_run_id='run-2', published_programme_run_id='run-2' WHERE id=1");
  at(D3,0,40);
  await publish(db,'run-2',D2);
  assert.equal(first(db,'SELECT madrid_run_key FROM published_epg_authority'),D2,'the stamped day stays the run\'s own frozen day');
  assert.deepEqual(row(db),{state:'clear',owed:null,override:null});
  assert.ok((await take(env,{programmeRunId:'run-2'})).lease,'after midnight, before 16:55: admitted');
  db.sql('UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1');
  at(D3,16,56);
  assert.equal((await take(env,{programmeRunId:'run-2'})).busy.owedDayKey,D3,'today\'s pause waits for 16:55 today');
 }
 {
  // A published generation that is `withheld` moves no pointer and stamps nothing.
  const {db}=armed();
  at(D2,16,56);
  await take(envFor(db));
  await PublishedEpg.publishGeneration({DB:db,BUCKET:new MemoryBucket()},{programmeRunId:'run-w',phase:'withheld',madridRunKey:D2,programme:programme('run-w'),watchlist:{updatedAt:programme('run-w').updatedAt,films:[]}},{now:0});
  assert.equal(first(db,'SELECT madrid_run_key FROM published_epg_authority'),D1);
  assert.equal(row(db).state,'paused');
 }
 {
  // With the table absent the pointer statement is today's: `madrid_run_key` is not referenced at all (the column does not exist before 0022).
  const {db}=armed(21);
  const source=fs.readFileSync('src/published-epg.js','utf8');
  assert.match(source,/stage\.pausePresent===true/);
  const result=await PublishedEpg.publishGeneration({DB:db,BUCKET:new MemoryBucket()},{programmeRunId:'run-2',phase:'published',expectedProgrammeRunId:'run-1',madridRunKey:D2,programme:programme('run-2'),watchlist:{updatedAt:programme('run-2').updatedAt,films:[]}},{now:0});
  assert.equal(result.pointed,true);
  assert.equal(first(db,'SELECT programme_run_id FROM published_epg_authority'),'run-2');
 }
}

// T36. A failed, quarantined or stalled EPG, or no instance created: nothing here releases the pause. It has no expiry, and a missing instance is not created.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,56);
 await take(env);
 for(const hours of [1,3,9,20]){clock+=hours*3600000;if(clock>=madridInstant(D3,16,55))break;assert.equal((await take(env)).busy.kind,'epg_priority');}
 assert.equal(row(db).state,'paused');
 assert.equal(Number(first(db,"SELECT COUNT(*) FROM pragma_table_info('discovery_epg_priority') WHERE name LIKE '%expire%' OR name LIKE '%ttl%'")),0);
}

// T37. Midnight, then the next 16:55, owed day still unconfirmed: the owed date rolls at the next arming instant, and an override for the previous date does not apply.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,56);
 await take(env);
 assert.equal(row(db).owed,D2);
 at(D3,1,0);
 assert.equal((await take(env)).busy.owedDayKey,D2,'after midnight the same pause is the same owed date');
 assert.equal(row(db).owed,D2);
 db.sql("UPDATE discovery_epg_priority SET override_day_key='"+D2+"' WHERE id=1");
 at(D3,16,56);
 const rolled=await take(env);
 assert.equal(rolled.busy.owedDayKey,D3,'the owed date rolled at the next arming instant');
 assert.deepEqual(row(db),{state:'paused',owed:D3,override:null},'the override of the previous date was dropped');
}

// T38. Owner override for the owed date: admits only the programme id the pointer already names; a different id is stale_generation; a missing id stays closed;
// clearing the override closes admission again; nothing is published.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,56);
 await take(env);
 db.sql("UPDATE discovery_epg_priority SET override_day_key='"+D2+"' WHERE id=1");
 const pointerBefore=db.sql('SELECT programme_run_id, madrid_run_key, generation FROM published_epg_authority')[0];
 assert.equal((await take(env,{programmeRunId:'run-9'})).busy.kind,'generation_mismatch','a different id is stale_generation');
 await assert.rejects(take(env,{programmeRunId:null}),error=>error.code==='discovery_epg_priority_evidence','a missing id stays closed');
 const admitted=await take(env,{programmeRunId:'run-1'});
 assert.ok(admitted.lease,'the id the pointer names is admitted for the owed date');
 assert.deepEqual(db.sql('SELECT programme_run_id, madrid_run_key, generation FROM published_epg_authority')[0],pointerBefore,'nothing is published');
 db.sql('UPDATE discovery_lease SET lease_id=NULL, expires_at=0 WHERE id=1');
 db.sql("UPDATE discovery_epg_priority SET override_day_key=NULL WHERE id=1");
 assert.equal((await take(env)).busy.kind,'epg_priority','clearing the override closes admission');
}

// T39. Projector window and the pause both active: the label is epg_priority, never the window deadline; the window's own contract is unchanged.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,56);
 const request=await Authority.requestProjectorWindow(env,{owner:'p-1',deadlineMs:Authority.WINDOW_DEADLINE_MS,now:clock});
 assert.equal(request.outcome,'requested');
 const refused=await take(env);
 assert.equal(refused.busy.kind,'epg_priority');
 assert.notEqual(refused.busy.expiresAt,request.expiresAt,'the window deadline is not the end of the pause');
 const grant=await Authority.grantProjectorWindow(env,{owner:'p-1',now:clock});
 if(grant.outcome==='granted'||grant.outcome==='held'){
  const held=await take(env);
  assert.equal(held.busy.kind,'epg_priority');
  assert.equal(held.busy.ownerKind,'projector');
  assert.equal(held.busy.holdExpiresAt,request.expiresAt);
 }
 clock=request.expiresAt+1000;
 assert.equal((await take(env)).busy.kind,'epg_priority','the window expired, the pause did not');
 // Without the pause (clear before 16:55 the next day) the window answers as before.
 const {db:plain}=armed();
 at(D2,10,0);
 const plainEnv=envFor(plain);
 const requested=await Authority.requestProjectorWindow(plainEnv,{owner:'p-2',deadlineMs:Authority.WINDOW_DEADLINE_MS,now:clock});
 assert.equal((await take(plainEnv)).busy.kind,'projector_window');
 assert.equal(requested.outcome,'requested');
}

// T40. A D1 error, or held authority, is fail-closed as before: the pause does not swallow it, and nothing is admitted.
{
 const {db}=armed();
 at(D2,16,56);
 db.sql("UPDATE discovery_authority SET cutover='held' WHERE id=1");
 await assert.rejects(take(envFor(db)),error=>error.code==='discovery_unavailable','a held cutover is refused (ADR 0162)');
 db.sql("UPDATE discovery_authority SET cutover='open' WHERE id=1");
 const broken=migrated(22,{rewrite:sql=>/FROM discovery_epg_priority WHERE id=1$/.test(sql)?'SELECT * FROM discovery_no_such_table':sql});
 setPointer(broken.db,'run-1',D1);
 at(D2,16,56);
 await assert.rejects(take(envFor(broken.db)),error=>error.code!=='epg_priority'&&!error.busy,'a D1 error is not a pause answer');
 assert.equal(leaseRow(broken.db).leaseId,null);
}

// T41. Reconcile, rollover, successor create, manual or admin acquire during the pause: no new lease, no generation move, no new owner; the in-flight chunk is not killed.
{
 const {db}=armed();
 const env=envFor(db);
 at(D2,16,56);
 await take(env);
 const generationBefore=generation(db);
 const workflowBefore=db.sql('SELECT revision, instance_id FROM discovery_workflow WHERE id=1')[0];
 // writeWorkflow / writeContinuation without a lease: a soft, typed refusal (code, not a 5xx), and nothing is written.
 for(const write of [()=>Authority.writeWorkflow(envFor(db),{schemaVersion:1,instanceId:'i-new',programmeRunId:'run-1',series:1},undefined),()=>Authority.writeContinuation(envFor(db),{stage:'running',programmeRunId:'run-1'},undefined)]){
  await assert.rejects(write(),error=>error.code==='discovery_epg_priority'&&error.priority.owedDayKey===D2&&typeof error.priority.nextCatchUpAt==='string');
 }
 assert.equal(generation(db),generationBefore);
 assert.deepEqual(db.sql('SELECT revision, instance_id FROM discovery_workflow WHERE id=1')[0],workflowBefore,'no new owner persisted');
 // importSegment (lease-free) is refused inside its own statement and fails closed.
 const items=[];
 const segment={sourceKey:'archive:test',items,contentSha256:await Authority.segmentContentSha(items),programmeRunId:'run-1'};
 await assert.rejects(Authority.importSegment(envFor(db),segment),error=>error.code==='discovery_fence'||error.code==='discovery_epg_priority');
 assert.equal(generation(db),generationBefore);
 // An in-flight holder (a chunk that took its lease at 16:50) finishes its continuation write; the pause refuses only a writer with no live lease.
 db.sql('UPDATE discovery_epg_priority SET state=\'clear\', owed_day_key=NULL');
 at(D2,16,54);
 clock+=30000;
 const holderEnv=envFor(db);
 const lease=(await take(holderEnv)).lease;
 assert.ok(lease);
 holderEnv.discoveryLease=lease;
 at(D2,16,55);
 clock+=10000;
 const saved=await Authority.writeContinuation(holderEnv,{stage:'running',programmeRunId:'run-1',hopId:lease.id},undefined);
 assert.equal(saved.saved,true,'the holder\'s own write is not refused');
 assert.equal(generation(db),generationBefore+1);
 // The same writer with no live lease, or with someone else's lease, is refused.
 await assert.rejects(Authority.writeContinuation(envFor(db,{discoveryLease:{id:'someone-else',expiresAt:clock+1000}}),{stage:'running',programmeRunId:'run-1'},undefined),error=>error.code==='discovery_epg_priority');
}

// Structural: every statement that moves `discovery_authority.generation`, and every lease acquirer, either carries the predicate, is the holder's, or is the EPG role.
{
 const source=fs.readFileSync('src/discovery-authority.js','utf8');
 const blocks=source.split(/\n(?=(?:export )?(?:async )?function )/).filter(block=>block.includes('generation=generation+1'));
 const names=blocks.map(block=>/function ([A-Za-z0-9_]+)/.exec(block)?.[1]);
 const classes={};
 for(const block of blocks){
  const name=/function ([A-Za-z0-9_]+)/.exec(block)[1];
  // writeWorkflow and planWorkflowWitness (AIR-790) take their predicate from the shared `workflowWriteParts`, which builds it with priorityGuard.
  const priority=block.includes('priorityGuard(')||block.includes('workflowWriteParts(')&&/function workflowWriteParts[\s\S]*?priorityGuard\(/.test(source);
  const holder=/EXISTS \(SELECT 1 FROM discovery_lease WHERE id=1 AND lease_id=\?/.test(block)||/lease_id=\? AND expires_at>\?',\[nowMs\(\)\+LEASE_TTL_MS/.test(block);
  classes[name]=priority?'priority':holder?'holder':'unguarded';
 }
 assert.deepEqual(Object.entries(classes).filter(([,kind])=>kind==='unguarded'),[],'a generation writer without the predicate or the holder lease: '+names.join(','));
 for(const name of ['importSegment','writeContinuation','writeWorkflow'])assert.equal(classes[name],'priority',name+' carries the predicate');
 for(const name of ['loadingFence','beginLedgerSeal'])assert.equal(classes[name],'holder',name+' is the lease holder\'s');
 // Every acquireLease call outside the authority is `epg` or goes through the Discovery default.
 for(const file of ['src/worker.js','src/discovery.js','src/discovery-workflow.js','src/monitor.js','src/mcp.js','src/d1-enrichment.js','src/admin/discovery-recovery.js']){
  const text=fs.readFileSync(file,'utf8');
  for(const match of text.matchAll(/DiscoveryAuthority\.acquireLease\(([^;]*);/g)){
   const argument=match[1];
   assert.ok(/role:'epg'/.test(argument)||/\.\.\.\(role\?\{role\}:\{\}\)/.test(argument),file+': '+match[0]);
  }
 }
 const discovery=fs.readFileSync('src/discovery.js','utf8');
 assert.match(discovery,/async function takeDiscoveryLease\(env,role=null\)/);
 const worker=fs.readFileSync('src/worker.js','utf8');
 assert.match(worker,/takeDiscoveryLease\(env,'epg'\)/,'the publication paths take the lease as the EPG role');
 assert.equal([...worker.matchAll(/takeDiscoveryLease\(env[^)]*\)/g)].length,1,'only the publication helper takes the lease in the Worker');
 // Inert boundary (review of #605): nothing keyed on the pause is live while the table is absent. The structured EPG busy, the frozen `runKey` and the pointer stamp all wait for the table.
 assert.match(worker,/\(taken\.busy\?\.kind==='lease_held'\|\|taken\.busy\?\.kind==='lost_race'\)&&await epgPausePresence\(env\)===true\)throw new ResolverBusy/);
 assert.match(worker,/const pausePresent=await requirePausePresence\(env\);/);
 assert.match(worker,/pausePresent\?\{runKey:OrchestrationPolicy\.madridDayKey/);
 assert.match(worker,/typeof EpgPriorityPause==='undefined'\|\|!await requirePausePresence\(env\)\)return null/);
 assert.match(fs.readFileSync('src/published-epg.js','utf8'),/const paused=stage\.phase==='published'&&stage\.pausePresent===true/);
 const admin=fs.readFileSync('src/admin/discovery-recovery.js','utf8');
 assert.doesNotMatch(admin,/acquireDiscoveryLease\(env,'epg'\)/,'admin and manual paths are Discovery, never `epg`');
 assert.doesNotMatch(source,/expires_at\s*=\s*\(SELECT[^)]*discovery_epg_priority/,'no expiry on the pause');
}

Date.now=realNow;
// AIR-524 (ADR 0164). `readDiscoveryGates`, the read-only gate picture of the controlled Workflow rollover preflight, judges the pause and the window
// exactly as the writers would, and writes nothing: no generation move, no row change.
{
 Date.now=()=>clock;
 const {db}=armed();
 const env=envFor(db);
 at(D2,10,0);
 const quiet=await Authority.readDiscoveryGates(env,clock);
 assert.equal(quiet.priority.present,true);assert.equal(quiet.priority.paused,false);assert.equal(quiet.window.active,false);
 at(D2,16,56);
 const generationBefore=generation(db),rowBefore=row(db);
 const paused=await Authority.readDiscoveryGates(env,clock);
 assert.equal(paused.priority.paused,true);assert.equal(typeof paused.priority.nextCatchUpAt,'string');
 assert.equal(generation(db),generationBefore,'the gate read moves no generation');assert.deepEqual(row(db),rowBefore,'the gate read writes no pause row');
 await assert.rejects(Authority.writeWorkflow(env,{schemaVersion:1,instanceId:'i-new',programmeRunId:'run-1',series:1},undefined),error=>error.code==='discovery_epg_priority','the writer agrees with the read');
 const {db:plain}=armed();
 at(D2,10,0);
 const plainEnv=envFor(plain);
 assert.equal((await Authority.requestProjectorWindow(plainEnv,{owner:'p-gates',deadlineMs:Authority.WINDOW_DEADLINE_MS,now:clock})).outcome,'requested');
 const held=await Authority.readDiscoveryGates(plainEnv,clock);
 assert.equal(held.window.active,true);assert.ok(['requested','held'].includes(held.window.state));
 const {db:absent}=migrated(21);
 setPointer(absent,'run-1');
 const inert=await Authority.readDiscoveryGates(envFor(absent),clock);
 assert.equal(inert.priority.present,false);assert.equal(inert.priority.paused,false);assert.equal(inert.priority.reason,'inert');
}

// AIR-524 review P1 (ADR 0164). The controlled rollover's swap pins the generation inside the same batch as the executor-record compare-and-swap. A publication
// between the operator's read and its write moves the Discovery pin and the published pointer but not the executor row: the revision CAS alone would pass, the
// pin refuses it. Nothing is written (row, revision, authority generation), and routine writes without the option are unchanged.
{
 Date.now=()=>clock;
 const {db}=armed();
 const env=envFor(db);
 at(D2,10,0);
 assert.equal((await Authority.writeWorkflow(env,{schemaVersion:1,instanceId:'discovery_run1_0',programmeRunId:'run-1',series:0,phase:'waiting'},undefined)).saved,true);
 const read=await Authority.readWorkflow(env);
 const workflowRow=()=>({...db.sql('SELECT revision, instance_id AS instanceId, programme_run_id AS programmeRunId, series, payload_json AS payload FROM discovery_workflow WHERE id=1')[0]});
 const swap={schemaVersion:1,instanceId:'discovery_run1_1',programmeRunId:'run-1',series:1,phase:'starting'};
 for(const publish of [
  ()=>setPointer(db,'run-2',D2),
  ()=>db.sql("UPDATE published_epg_authority SET programme_run_id='run-2' WHERE id=1"),
  ()=>db.sql("UPDATE discovery_authority SET published_programme_run_id='run-2' WHERE id=1"),
  ()=>db.sql("UPDATE discovery_authority SET programme_run_id='run-2' WHERE id=1"),
 ]){
  setPointer(db,'run-1',D1);
  const rowBefore=workflowRow(),generationBefore=generation(db);
  publish();
  // Refused either by the generation pin (`stale`) or, where the move leaves a publication not handed off, by the pause itself inside the same
  // statement (a typed `discovery_epg_priority`): both are zero-write refusals of the swap.
  let answer;try{answer=await Authority.writeWorkflow(env,swap,read.etag,{expectedProgrammeRunId:'run-1'});}catch(error){assert.equal(error.code,'discovery_epg_priority');answer={saved:false,stale:true,priority:true};}
  assert.deepEqual({saved:answer.saved,stale:answer.stale},{saved:false,stale:true});
  assert.deepEqual(workflowRow(),rowBefore,'no ownership swap');assert.equal(generation(db),generationBefore,'no generation move');
 }
 setPointer(db,'run-1',D1);
 assert.equal((await Authority.writeWorkflow(env,swap,'d1:workflow:999',{expectedProgrammeRunId:'run-1'})).stale,undefined,'a lost revision CAS with the generation in place is not stale');
 assert.equal((await Authority.writeWorkflow(env,swap,read.etag,{expectedProgrammeRunId:''})).stale,true,'an empty pin never writes');
 const pinned=await Authority.writeWorkflow(env,swap,read.etag,{expectedProgrammeRunId:'run-1'});
 assert.equal(pinned.saved,true);assert.equal(workflowRow().instanceId,'discovery_run1_1');
 // A routine write passes no option, so its statement carries no pin and is byte-for-byte the earlier one (covered by every other block here).
}

// AIR-595: the hourly Discovery report close against the REAL pause statement. The executor script runs in a vm with the real D1 authority module; only the journal
// put, the status read and the continuation read are stand-ins. During the pause the close is refused with the typed `discovery_epg_priority` answer and the hour gets one
// `epg_priority` notice (not `write_conflict`, not retried); nothing is written to D1; once the publication is handed off the next close reports the held deltas once.
{
 Date.now=()=>clock;
 const vm=await import('node:vm');
 const {db}=armed();
 const env=envFor(db);
 const journal=[],warns=[];
 const context=vm.createContext({Date,Intl,Map,Set,JSON,Number,String,Array,Object,Math,Promise,Error,
  console:{log(){},error(){},warn(line){try{warns.push(JSON.parse(line));}catch{}}},
  DiscoveryAuthority:Authority,
  loadJSON:async()=>null,
  readContinuation:async()=>({record:null,etag:null}),
  writeDiscoveryEvent:async(_env,event)=>{journal.push(JSON.parse(JSON.stringify(event)));return 'written';},
 });
 // AIR-598: the queue proof the close uses is the shared one in src/discovery.js, concatenated before this module in the bundle. Its own readers are then
 // replaced again by this test's stand-ins.
 vm.runInContext(fs.readFileSync('src/discovery.js','utf8'),context);
 context.loadJSON=async()=>null;context.readContinuation=async()=>({record:null,etag:null});
 vm.runInContext(fs.readFileSync('src/discovery-workflow.js','utf8').replace(/export \{[^}]+\};/g,''),context);
 const close=(outcome,nowMs)=>vm.runInContext('closeHourlyDiscoveryReport',context)(env,outcome,{scheduled:true,now:nowMs});
 const add=vm.runInContext('addChunkToDiscoveryReport',context),fresh=vm.runInContext('newDiscoveryReport',context);
 at(D2,10,0);
 const report={...add(fresh(new Date(madridInstant(D2,9,0)).toISOString()),{checked:4,added:3,reused:0,screenedOut:0,touched:0,tmdbCalls:2,remaining:0,cheapRemaining:0,error:null},'i-1:1','run-1'),lastClosedHour:null};
 assert.equal((await Authority.writeWorkflow(env,{schemaVersion:1,instanceId:'i-1',programmeRunId:'run-1',series:0,phase:'stopped',reason:'backlog_empty',report,outbox:[]},undefined)).saved,true);
 const before=db.sql('SELECT revision, payload_json FROM discovery_workflow WHERE id=1')[0],generationBefore=generation(db);
 // 16:56 Madrid, the pause armed, and the continuation read throws in the same close: the pause and the independent read failure are both stated.
 at(D2,16,56);
 context.readContinuation=async()=>{throw new Error('continuation down');};
 const unread=await close({started:false,reason:'stopped',programmeRunId:'run-1'},clock);
 context.readContinuation=async()=>({record:null,etag:null});
 assert.equal(unread.reason,'epg_priority');
 assert.deepEqual(journal.map(event=>[event.kind,event.reason,event.status,event.fault]),[['report_failed','epg_priority',null,'queue_unreadable']]);
 journal.length=0;warns.length=0;
 at(D2,17,0);
 const refused=await close({started:false,reason:'stopped',programmeRunId:'run-1'},clock);
 assert.equal(refused.closed,false);assert.equal(refused.reason,'epg_priority','the real pause statement is named as the pause');
 assert.deepEqual(journal.map(event=>[event.kind,event.reason,event.status,event.fault??null]),[['report_failed','epg_priority',null,null]],'the clean pause carries no fault');
 assert.deepEqual(db.sql('SELECT revision, payload_json FROM discovery_workflow WHERE id=1')[0],before,'the accumulator in D1 is untouched');
 assert.equal(generation(db),generationBefore,'no generation move');
 assert.equal(warns.filter(entry=>entry.event==='discovery_hour_close_failed').map(entry=>entry.reason).join(),'epg_priority');
 // The publication of D2 is handed off (no certificate column at schema 22): the pause lifts and the next firing closes with the held deltas, once.
 // The reconcile of the next firing replaces the record for the new generation and carries the accumulator (`createWorkflowInstance`); the close follows it.
 setPointer(db,'run-2',D2);
 at(D2,18,0);
 const carried=JSON.parse(before.payload_json);
 assert.equal((await Authority.writeWorkflow(env,{...carried,instanceId:'i-2',programmeRunId:'run-2',series:0,phase:'running',reason:'started'},'d1:workflow:'+before.revision)).saved,true,'the new generation is admitted once handed off');
 const released=await close({started:true,reason:'started',programmeRunId:'run-2'},clock);
 assert.equal(released.closed,true,'the close is admitted once the pause has lifted');
 const hour=journal.find(event=>event.kind==='hour');
 assert.equal(hour.added,3);assert.equal(hour.checked,4);assert.equal(hour.chunks,1);
 const after=JSON.parse(db.sql('SELECT payload_json FROM discovery_workflow WHERE id=1')[0].payload_json);
 assert.equal(after.report.added,0,'a new period starts');assert.equal(after.report.lastClosedHour,hour.id.slice(-11));
 Date.now=()=>clock;
}

Date.now=realNow;
console.log('epg priority gate ok');
