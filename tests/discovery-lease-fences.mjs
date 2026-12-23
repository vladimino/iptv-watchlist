// AIR-1064: the Discovery write paths stay fenced without the retired projector window. Local sqlite stand-ins for D1 and a memory bucket for R2;
// nothing calls Cloudflare, TMDB or production. Covered: a stalled former lease holder cannot commit once another writer holds the lease; a live lease
// refuses a second admission and a lease-free ledger import; every statement that moves the generation carries the lease fence or the EPG-priority
// predicate; with every migration applied (the dormant window table holding a `held` row) no Discovery or EPG code reads or obeys that row.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
// ADR 0162: a marker that is not d1 is refused. The fixture puts the owner-review and metadata-cache markers at d1 with no rows
// (the former r2 markers with no R2 object gave the same empty overlay and cache).
// The published EPG: these fixtures serve the R2 generation, so the nine published tables are not installed (the loader's explicit stand-in); a fixture that needs them installs them at d1 / open with a published generation.
const PUBLISHED_ABSENT="DROP TABLE IF EXISTS published_epg_stage_row; DROP TABLE IF EXISTS published_epg_stage_chunk; DROP TABLE IF EXISTS published_epg_stage; DROP TABLE IF EXISTS published_epg_show; DROP TABLE IF EXISTS published_epg_member; DROP TABLE IF EXISTS published_epg_document; DROP TABLE IF EXISTS published_epg_generation; DROP TABLE IF EXISTS published_epg_cas; DROP TABLE IF EXISTS published_epg_authority;";
// ADR 0162: the domains the projector reads are served only at d1, so the full-chain fixtures put the owner-review, metadata-cache and prediction markers there.
const OWNER_D1="UPDATE owner_review_authority SET mode='d1' WHERE id=1; UPDATE metadata_cache_authority SET mode='d1' WHERE id=1; UPDATE prediction_domain_authority SET mode='d1' WHERE id=1; "+PUBLISHED_ABSENT;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-lease-fences-'));
const chainFiles=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
let databases=0;
const migrated=(upTo=18,opts={})=>{
 const file=path.join(root,'w-'+(databases++)+'.sqlite');
 const sql='PRAGMA foreign_keys=ON;\n'+chainFiles.filter(name=>Number(name.slice(0,4))<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+(upTo>=9?'\n'+OWNER_D1:'');
 const result=sqliteSync(['-bail',file],{input:sql,encoding:'utf8'});
 if(result.status!==0)throw new Error(result.stderr||'migration failed');
 return {file,db:d1Standin(file,opts)};
};
const first=(db,sql)=>Object.values(db.sql(sql)[0]||{})[0];
const open=db=>{db.sql("UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='run-1', published_programme_run_id='run-1' WHERE id=1");};
const generation=db=>Number(first(db,'SELECT generation FROM discovery_authority WHERE id=1'));
const leaseRow=db=>db.sql('SELECT lease_id AS leaseId, expires_at AS expiresAt FROM discovery_lease WHERE id=1')[0];
const envFor=(db,extra={})=>({DB:db,BUCKET:new MemoryBucket(),discoveryLease:null,...extra});

// 1. A stalled former lease holder cannot commit once another writer holds the lease, whatever its clock says: its own batch is refused in D1.
{
 const {db}=migrated();open(db);
 const env=envFor(db);
 const old=await Authority.acquireLease(env,{});
 assert.ok(old.lease);
 const oldEnv={...env,discoveryLease:old.lease};
 db.sql("UPDATE discovery_lease SET expires_at=0 WHERE id=1");   // the chunk went silent for a whole TTL
 const next=await Authority.acquireLease(env,{});
 assert.ok(next.lease);
 const before=generation(db);
 await assert.rejects(()=>Authority.routeWrite(oldEnv,'epg/discovery-status.json',{programmeRunId:'run-1',stage:'running'},{}),error=>error.code==='discovery_fence');
 assert.equal(generation(db),before,'the late write changed nothing');
 assert.equal((await Authority.renewLease(oldEnv,old.lease,{programmeRunId:'run-1'})).ok,false,'and it cannot renew');
 await Authority.releaseLease(oldEnv,old.lease);
 assert.equal(leaseRow(db).leaseId,next.lease.id,'releasing a lease that is not its own leaves the holder alone');
 assert.ok(Number(leaseRow(db).expiresAt)>Date.now());
 // 2. A live lease refuses a second admission (typed, with the holder's expiry) and the lease-free ledger import.
 const second=await Authority.acquireLease(env,{});
 assert.equal(second.lease,null);assert.equal(second.busy.kind,'lease_held');assert.equal(second.busy.expiresAt,next.lease.expiresAt);
 const segment={sourceKey:'archive:run-1:1:k',programmeRunId:'run-1',items:[],contentSha256:await Authority.segmentContentSha([])};
 await assert.rejects(()=>Authority.importSegment(env,segment),error=>error.code==='discovery_fence');
 assert.equal(generation(db),before,'nothing moved while the lease is held');
}

// 3. A `held` row left in the dormant window table refuses nothing: admission and every lease-free writer ignore it.
{
 const {db}=migrated();open(db);
 const env=envFor(db);
 const now=Date.now();
 db.sql(`UPDATE projector_window SET state='held', owner='stale', requested_at=${now}, expires_at=${now+60000} WHERE id=1`);
 const taken=await Authority.acquireLease(env,{});
 assert.ok(taken.lease);
 await Authority.releaseLease({...env,discoveryLease:taken.lease},taken.lease);
 const before=generation(db);
 assert.equal((await Authority.writeContinuation(env,{programmeRunId:'run-1',stage:'idle'},undefined)).saved,true);
 assert.equal((await Authority.writeWorkflow(env,{programmeRunId:'run-1',instanceId:'i',series:0},undefined)).saved,true);
 assert.equal(generation(db),before+2);
}

// 3b. A lease taken in the middle of a multi-batch ledger import refuses every later batch: the second (and any following) chunk and
// the final commit batch each carry their own lease predicate; taking the lease moves no generation, so only that predicate can refuse.
{
 const items=Array.from({length:60},(_,i)=>({key:'k'+i,title:'T'+i,shows:[]}));
 const segment={sourceKey:'archive:run-1:1:multi',programmeRunId:'run-1',items,contentSha256:await Authority.segmentContentSha(items)};
 let total=0;
 const importWithLeaseBefore=async(position)=>{
  let writes=0,db,before=null;
  ({db}=migrated(18,{onBatch:async statements=>{
   if(!statements.some(item=>/generation=generation\+1/.test(item.text)))return;
   if(++writes===position){before=generation(db);db.sql("UPDATE discovery_lease SET lease_id='foreign', expires_at="+(Date.now()+60000)+" WHERE id=1");}
  }}));
  open(db);
  const run=Authority.importSegment(envFor(db),segment);
  if(!position){await run;total=writes;return;}
  await assert.rejects(()=>run,error=>error.code==='discovery_fence','write batch '+position+' must be refused under a foreign lease');
  assert.equal(generation(db),before,'batch '+position+' wrote nothing');
 };
 await importWithLeaseBefore(0);
 assert.ok(total>=3,'a first chunk, a later chunk and the final batch: '+total);
 await importWithLeaseBefore(2);
 await importWithLeaseBefore(total);
}

// 4. Structural: every statement that moves the generation is either behind the Discovery lease fence or carries the EPG-priority predicate.
{
 const source=fs.readFileSync('src/discovery-authority.js','utf8').split('\n');
 const bumps=source.map((line,index)=>({line,index})).filter(item=>item.line.includes('generation=generation+1'));
 assert.equal(bumps.length,12,'a new generation bump needs a decision here: lease fence or EPG-priority predicate');
 for(const {line,index} of bumps){
  // A bump is lease-fenced by its own `EXISTS (... lease_id=? ...)`, or by `changes()=1` straight after a statement that renews the
  // caller's own lease (`beginLedgerSeal`: its renewal changes no row unless `lease_id=? AND expires_at>?` holds).
  const renewal=/changes\(\)=1/.test(line)&&/UPDATE discovery_lease SET expires_at=.*lease_id=\? AND expires_at>\?/.test(source[index-1]);
  const leaseFenced=/discovery_lease WHERE id=1 AND lease_id=\?/.test(line)||renewal;
  const paused=/priorityGuard\(|gatePriority\[0\]/.test(line);
  assert.ok(leaseFenced||paused,'line '+(index+1)+' bumps the generation without a lease fence or the EPG-priority predicate');
 }
 const guarded=bumps.filter(item=>/priorityGuard\(|gatePriority\[0\]/.test(item.line)).length;
 assert.equal(guarded,8,'writeContinuation, writeWorkflow, planWorkflowWitness (the same write as witness, AIR-790), rearmWatchlistDiscovery, confirmWatchlistAdmission and the three importSegment statements');
 // These writers move the generation without holding the Discovery lease, so each carries the EPG-priority predicate.
 for(const name of ['writeContinuation','writeWorkflow','planWorkflowWitness','rearmWatchlistDiscovery','confirmWatchlistAdmission','importSegment']){
  const start=source.findIndex(line=>line.startsWith('export async function '+name+'('));
  const end=source.findIndex((line,i)=>i>start&&line.startsWith('}'));
  assert.ok(source.slice(start,end).some(line=>/priorityGuard\(|gatePriority\[0\]/.test(line)),name+' has the EPG-priority predicate');
 }
 // No other module writes the authority row, so no other statement can move the generation.
 for(const file of ['src/discovery.js','src/discovery-workflow.js','src/worker.js','src/d1-enrichment.js','src/published-epg.js'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/UPDATE discovery_authority/,file);
 // No bundled Discovery or EPG module names the retired window table.
 for(const file of ['src/discovery-authority.js','src/discovery.js','src/discovery-workflow.js','src/worker.js','src/canonical-catalog-reader.js','src/canonical-producers.js'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/projector_window WHERE|UPDATE projector_window|FROM projector_window|table_info\('projector_window'\)/,file);
}

console.log('Discovery lease fences: a stalled former holder cannot commit, a live lease refuses admission and the ledger import, a dormant held window row is ignored, every generation bump has the lease fence or the EPG-priority predicate');
