// AIR-760 (ADR 0236 card O1): the owner-only operator of migration 0058 (scripts/canonical-person-0058-production.mjs). Offline only: sqlite stand-ins over the real migration chain.
// No production database is opened, no credential is used, nothing is applied anywhere.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {D1Error} from '../scripts/d1-backfill.mjs';
import * as Op from '../scripts/canonical-person-0058-production.mjs';

const sha=Op.migrationSha256();
assert.equal(sha,createHash('sha256').update(fs.readFileSync('migrations/0058_canonical_person.sql')).digest('hex'),'the pin is the SHA-256 of the exact bytes');
assert.equal(Op.approved(),true,'the file on disk is the approved file (SHA-256 and Git blob)');
assert.equal(Op.approved(Buffer.concat([Op.migrationBytes(),Buffer.from('\n')])),false,'one extra byte is not the approved file');
assert.equal(Op.migrationSql().length,66,'guard, ten tables, nine indexes, 43 triggers, marker, fence, version update');
const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason));return error;}assert.fail('expected '+reason);};
const tracker=()=>{const states=[];return {states,track:state=>states.push(state)};};
const A=(...args)=>['node','op',...args];

// ---- arguments ----
assert.deepEqual(Op.parseArgs(A()),{report:{configured:false,writes:false,writeState:'none'}},'default is a read-only no-op report');
assert.equal(Op.parseArgs(A('--target','iptv')).command,'status','status is the default command');
for(const bad of [A('--apply'),A('--status','--apply','--target','iptv'),A('--target','other'),A('--target','iptv','--apply'),A('--target','iptv','--apply','--confirm','status','--migration-sha256',sha),A('--target','iptv','--apply','--confirm','apply'),A('--target','iptv','--apply','--confirm','apply','--migration-sha256','abc'),A('--target','iptv','--status','--confirm','apply'),A('--bogus')])
 assert.throws(()=>Op.parseArgs(bad),error=>error.name==='OperatorStop',JSON.stringify(bad));
assert.deepEqual(Op.parseArgs(A('--target','iptv','--apply','--confirm','apply','--migration-sha256',sha)),{command:'apply',params:{migrationSha256:sha}});

const world=version=>{const file=migrated(version);return {file,db:d1Standin(file)};};
const legacy=file=>sql(file,'SELECT (SELECT COUNT(*) FROM person) p,(SELECT COUNT(*) FROM person_external_id) e,(SELECT COUNT(*) FROM person_alias) a,(SELECT COUNT(*) FROM film_person_credit) c')[0];
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const personObjects=file=>sql(file,"SELECT COUNT(*) n FROM sqlite_master WHERE name IN ("+[...Op.DATA_TABLES,'canonical_person_authority','canonical_person_cas'].map(name=>"'"+name+"'").join(',')+")")[0].n;
const marker=file=>sql(file,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1')[0];

// ---- status on v57: read-only, decision apply ----
{
 const {file,db}=world(57);
 const names=sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n;
 const out=await Op.execute('status',{binding:db});
 assert.equal(out.decision,'apply');assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(out.migrationSha256,sha);assert.equal(out.schemaVersion,57);assert.equal(out.statements,66);
 assert.equal(out.tables,'0/10');assert.equal(out.indexes,'0/9');assert.equal(out.triggers,'0/43');assert.equal(out.predecessor0057,true);assert.equal(out.personAuthority,null);
 assert.equal(sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n,names,'status changes nothing');assert.equal(db.calls.batches,0,'status sent no batch');
}

// ---- apply on v57: ONE batch of 66 statements, readback passes, nothing else moves ----
{
 const {file,db}=world(57);
 const legacyBefore=legacy(file),markerBefore=marker(file);
 const ctx=tracker();
 const out=await Op.execute('apply',{binding:db,ctx,params:{migrationSha256:sha}});
 assert.equal(out.writeState,'committed');assert.equal(out.statements,66);assert.deepEqual(ctx.states,['unknown','committed']);assert.equal(db.calls.batches,1,'exactly one batch');
 assert.equal(version(file),58);assert.equal(personObjects(file),10);
 assert.deepEqual(out.after.personAuthority,{mode:'legacy',claims:'off',generation:0});assert.equal(out.after.fence,1);assert.equal(out.after.shadowRows,0);
 assert.deepEqual(legacy(file),legacyBefore,'legacy rows untouched');assert.deepEqual(marker(file),markerBefore,'Film/Person marker unchanged');
 const again=await Op.execute('status',{binding:db});
 assert.equal(again.decision,'already_applied');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha}}),'already_applied');
 assert.equal(db.calls.batches,1,'a repeat sends nothing');
}

// ---- refusals send nothing ----
for(const [label,prepare,reason] of [
 ['version 56',()=>world(56),'schema_unexpected'],
 ['partial schema',()=>{const w=world(57);sql(w.file,'CREATE TABLE person_record (x INTEGER)');return w;},'partial_schema'],
 ['person authority row without the schema',()=>{const w=world(57);sql(w.file,"CREATE TABLE canonical_person_authority (id INTEGER, mode TEXT, claims TEXT, generation INTEGER); INSERT INTO canonical_person_authority VALUES (1,'legacy','off',0)");return w;},'partial_schema'],
 ['predecessor 0057 missing',()=>{const w=world(57);sql(w.file,'DROP TABLE event_publication');return w;},'predecessor_incomplete'],
 ['Film/Person marker held',()=>{const w=world(57);sql(w.file,"DROP TRIGGER film_person_authority_transition; DROP TRIGGER film_person_authority_needs_baseline; UPDATE film_person_authority SET mode='d1', cutover='held' WHERE id=1");return w;},'film_person_marker_unexpected'],
 ['Film/Person marker missing',()=>{const w=world(57);sql(w.file,'DROP TRIGGER film_person_authority_no_delete; DELETE FROM film_person_authority');return w;},'film_person_marker_unexpected'],
]){
 const {file,db}=prepare();
 const before=sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n;
 const status=await Op.execute('status',{binding:db});
 assert.equal(status.decision,reason,label+' status decision');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha}}),reason);
 assert.equal(db.calls.batches,0,label+' sent no batch');
 assert.equal(sql(file,'SELECT group_concat(name) n FROM sqlite_master')[0].n,before,label+' changed nothing');
}
{
 const {db}=world(57);
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:'0'.repeat(64)}}),'migration_sha256_mismatch');
 await stop(Op.execute('apply',{binding:db,params:{migrationSha256:sha},bytes:Buffer.concat([Op.migrationBytes(),Buffer.from('\n')])}),'migration_sha256_mismatch');
 assert.equal(db.calls.batches,0);
}

// ---- failure paths ----
// A proven statement rejection with the state unchanged is "not applied"; anything else is write_uncertain and is never retried.
{
 const {file,db}=world(57);
 const failing={...db,prepare:db.prepare,batch:async()=>{throw new D1Error('statement','refused');}};
 const ctx=tracker();
 const error=await stop(Op.execute('apply',{binding:failing,ctx,params:{migrationSha256:sha}}),'statement_failed');
 assert.equal(ctx.states.at(-1),'none');assert.equal(version(file),57);assert.ok(error);
}
{
 const {db}=world(57);
 const lost={...db,prepare:db.prepare,batch:async()=>{throw new D1Error('transport','lost response');}};
 const ctx=tracker();
 await stop(Op.execute('apply',{binding:lost,ctx,params:{migrationSha256:sha}}),'write_uncertain');
 assert.equal(ctx.states.at(-1),'unknown','a lost response is unknown, never retried');
}
{
 // A write that lands but moves a legacy row is a readback mismatch, not success.
 const {file,db}=world(57);
 const tampering={...db,prepare:db.prepare,batch:async statements=>{const out=await db.batch(statements);sql(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:9',1,'2026-12-05T10:00:00.000Z')");sql(file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/x','actor/x',1,'2026-12-05T10:00:00.000Z')");return out;}};
 const ctx=tracker();
 const error=await stop(Op.execute('apply',{binding:tampering,ctx,params:{migrationSha256:sha}}),'write_uncertain');
 assert.ok(error.details.problems.includes('legacy_changed'));assert.equal(ctx.states.at(-1),'unknown');
}
console.log('canonical-person-0058-production ok');
