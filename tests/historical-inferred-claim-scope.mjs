// AIR-930 (owner decision 13.12): the opt-in SCOPED schema compatibility contract of an approved operation, in place of the exact global schema version.
// Real migration chain over the sqlite3-CLI D1 stand-in (exprDepth=100), SYNTHETIC ids only. No Worker, R2, D1 or Cloudflare access.
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import * as R from '../scripts/historical-inferred-runner.mjs';
import {readSchemaScope,schemaScopeHolds,HISTORICAL_INFERRED_SCOPE_TABLES} from '../src/schema-scope.js';
import {fenced} from '../src/canonical-mutations.js';
import {sqlite,rows,envOf,T,world,freezeOf,ENTRY,authorityOf,memProgress,ext} from './historical-inferred-claim-support.mjs';

const E='d'.repeat(40),N=6,WIT='fresh',origin='historical_inferred_claim';
const stage=async()=>{
 const file=world(N),fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));
 const exact=(await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:E,actualExecutable:E,authority:authorityOf(file)})).manifest;
 const read=await readSchemaScope(envOf(file));assert.ok(read.scope,JSON.stringify(read));
 const scoped=(await R.scopeManifest(exact,read.scope));assert.ok(scoped.manifest,JSON.stringify(scoped));
 const prog=memProgress();
 const run=(m,env,extra={})=>R.executeManifest(env||envOf(file),{manifest:m,freeze:fp.freeze,pin:fp.pin,expectedDigest:m.digest,confirmGo:true,requestId:'op',executable:E,actualExecutable:E,now:()=>T,progress:extra.progress||prog,witnesses:WIT,limit:1,...extra});
 return {file,fp,exact,scoped:scoped.manifest,scope:read.scope,prog,run};
};
const sql=(file,text)=>assert.equal(sqlite(file,text).status,0,text);
const applied=file=>Number(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE origin='"+origin+"' AND state='applied'")[0].n);
const nonApplied=file=>Number(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE origin='"+origin+"' AND state<>'applied'")[0].n);
const evidenceRows=file=>Number(rows(file,"SELECT COUNT(*) AS n FROM film_identity_evidence WHERE source_scope='historical_inferred_v1'")[0].n);
// a store whose Nth BIG batch (the writer's atomic batch) is preceded by a DDL: the race between the preflight/reservation and the commit
const raceEnv=(file,ddl,{atBig=0}={})=>{const inner=d1Standin(file,{exprDepth:100});let big=0;return {DB:{prepare:s=>inner.prepare(s),batch:async list=>{if(list.length>10&&big++===atBig)sql(file,ddl);return inner.batch(list);}}};};
let n=0;const ok=name=>console.log('ok',++n,name);

// 1. the scope itself
{
 const S=await stage();
 assert.deepEqual(S.scope.tables,[...HISTORICAL_INFERRED_SCOPE_TABLES].sort());
 assert.ok(S.scope.objects.length>40&&S.scope.objects.some(o=>o[0]==='trigger')&&S.scope.objects.some(o=>o[0]==='index'));
 assert.equal((await schemaScopeHolds(envOf(S.file),S.scope)).holds,true);
 assert.equal(S.scoped.authority.schemaScope.objects.length,S.scope.objects.length);
 assert.notEqual(S.scoped.digest,S.exact.digest);
 assert.equal(S.scoped.items.length,S.exact.items.length);assert.equal(JSON.stringify(S.scoped.items),JSON.stringify(S.exact.items));
 assert.equal(S.scoped.authority.schemaVersion,S.exact.authority.schemaVersion);
 assert.equal((await R.scopeManifest(S.scoped,S.scope)).refused,'already_scoped');
 assert.equal((await R.scopeManifest(S.exact,{...S.scope,foreignWrites:-1})).refused,'scope_invalid');
 ok('scope read, holds, manifest equal except authority/digest');
}
// 2. positive: writes under the scoped contract; an UNRELATED migration (new table, trigger on it, version bump) between invocations does not stop it
{
 const S=await stage();
 const a=await S.run(S.scoped);assert.equal(a.state,'partial');assert.equal(a.done,1);assert.equal(a.writtenNow,1);
 sql(S.file,"CREATE TABLE zz_unrelated (id INTEGER PRIMARY KEY, v TEXT);CREATE TRIGGER zz_unrelated_ins AFTER INSERT ON zz_unrelated BEGIN UPDATE zz_unrelated SET v='x' WHERE id=NEW.id; END;CREATE INDEX zz_unrelated_v ON zz_unrelated(v);UPDATE schema_contract SET version=version+1 WHERE id=1;");
 const b=await S.run(S.scoped);assert.equal(b.state,'partial');assert.equal(b.done,2);assert.equal(b.writtenNow,1);assert.equal(b.stopped,null);
 assert.equal(nonApplied(S.file),0);assert.equal(applied(S.file),2);
 // the EXACT manifest the same database would have refused
 const refused=await S.run(S.exact);assert.equal(refused.state,'refused');assert.equal(refused.reason,'authority_pin_mismatch');
 ok('unrelated migration between invocations: scoped continues, exact refuses');
}
// 3. unrelated migration BETWEEN the reservation and the domain batch: commits, no orphan
{
 const S=await stage();
 const r=await S.run(S.scoped,raceEnv(S.file,"CREATE TABLE zz_race (id INTEGER PRIMARY KEY);UPDATE schema_contract SET version=version+1 WHERE id=1;"));
 assert.equal(r.state,'partial');assert.equal(r.done,1);assert.equal(r.writtenNow,1);assert.equal(nonApplied(S.file),0);assert.equal(applied(S.file),1);
 ok('unrelated DDL between reservation and commit: written, no orphan');
}
// 4. RELEVANT changes fail closed. Before the run: refused. Between reservation and commit: the batch fails whole (no claim, no evidence), typed reason.
const relevant=[
 ['new column on a scope table',"ALTER TABLE film_external_id ADD COLUMN zz_extra TEXT;"],
 ['new trigger on a scope table',"CREATE TRIGGER zz_film_ins AFTER INSERT ON film BEGIN SELECT 1; END;"],
 ['new index on a scope table',"CREATE INDEX zz_ext_idx ON film_external_id(film_id);"],
 ['foreign trigger writing a scope table',"CREATE TABLE zz_src (id INTEGER PRIMARY KEY);CREATE TRIGGER zz_src_ins AFTER INSERT ON zz_src BEGIN DELETE FROM film_alias WHERE 0; END;"],
];
for(const [name,ddl] of relevant){
 {const S=await stage();sql(S.file,ddl);const r=await S.run(S.scoped);assert.equal(r.state,'refused',name);assert.equal(r.reason,'authority_pin_mismatch',name);assert.equal(applied(S.file),0);}
 {const S=await stage();const k0=Number(S.scoped.items[0].pins.filmId.split(':')[2]),before=ext(S.file,k0).length;const r=await S.run(S.scoped,raceEnv(S.file,ddl));
  assert.equal(r.state,'stopped',name);assert.equal(r.done,0,name);assert.equal(evidenceRows(S.file),0,name);assert.equal(applied(S.file),0,name);
  assert.equal(r.stopped.reason,'schema_scope_incompatible',name);
  assert.equal(ext(S.file,k0).length,before,name);}
 ok('relevant change fails closed before and between reservation and commit: '+name);
}
// 5. the version floor is a prerequisite, not the only check
{
 const S=await stage();
 const hi={...S.exact,authority:{...S.exact.authority,schemaVersion:S.exact.authority.schemaVersion+5}};hi.digest=await R.manifestDigestOf(hi);
 const high=(await R.scopeManifest(hi,S.scope)).manifest;
 const r=await S.run(high);assert.equal(r.state,'refused');assert.equal(r.reason,'authority_pin_mismatch');
 ok('version below the floor refused');
}
// 6. the other authority pins stay exact under the scoped contract
{
 const S=await stage();sql(S.file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;");
 const r=await S.run(S.scoped);assert.equal(r.state,'refused');assert.equal(r.reason,'authority_pin_mismatch');
 ok('owner-review generation move still refused');
}
// 7. malformed / unknown scope fails closed in the fence builder (no statement is built)
{
 const base={tables:['film'],objects:[['table','film','film','CREATE TABLE film (id)']],foreignWrites:0};
 assert.ok(fenced.schemaScopeOf(base));
 for(const bad of [null,[],{...base,tables:[]},{...base,tables:['Film']},{...base,tables:['b','a']},{...base,objects:[]},{...base,objects:[['table','film','other','x']]},{...base,objects:[['table','film','film',5]]},{...base,objects:[['bogus','film','film','x']]},{...base,foreignWrites:-1},{...base,foreignWrites:1.5},{...base,objects:[base.objects[0],base.objects[0]]}])
  assert.throws(()=>fenced.schemaScopeOf(bad),/film_person_invalid/);
 const pins={filmPersonGeneration:2,schemaVersion:70,ownerReviewGeneration:1,ownerReviewWrites:'open'};
 assert.throws(()=>fenced.approvedPinsOf({...pins,schemaScope:{...base,foreignWrites:-1}}),/film_person_invalid/);
 // without a scope the pins and statements are exactly what they were
 const exactStmts=fenced.approvedPinsOf(pins);assert.equal(exactStmts.schemaScope,undefined);
 ok('malformed scope rejected; exact pins unchanged');
}
// 8. the scoped continuation of a STOPPED run: a read-only proof (no effect, no receipt, exact accounting), then the new private progress; every contradiction refuses with zero writes
{
 const cont=(S,extra={})=>R.scopeContinuation(extra.env||envOf(S.file),{oldManifest:S.exact,oldProgress:S.prog,newProgress:extra.np||memProgress(),executable:E,actualExecutable:E,witnesses:WIT,...extra});
 const stopAtThird=async S=>{await S.run(S.exact,undefined,{limit:2});const p=await S.prog.load();await S.prog.save({...p,inFlight:S.exact.items[2].key,lineage:{from:'a'.repeat(64),doneAtRecovery:0,settled:[]}});};
 {
  const S=await stage();await stopAtThird(S);
  const before=JSON.stringify(await S.prog.load()),np=memProgress();
  const c=await cont(S,{np});assert.equal(c.state,'scoped',JSON.stringify(c));assert.equal(c.writes,0);assert.equal(c.done,2);
  assert.equal(JSON.stringify(await S.prog.load()),before,'the old progress is never modified');
  assert.equal(await np.load(),null,'the proof itself writes no progress');
  await c.write();const rec=await np.load();
  assert.equal(rec.done,2);assert.equal(rec.inFlight,null);assert.equal(rec.manifestDigest,c.manifest.digest);assert.deepEqual(rec.lineage,JSON.parse(before).lineage);
  assert.equal(c.manifest.scopedFrom,S.exact.digest);assert.equal(c.aggregate.items,N);
  // idempotent: the same proof against the stored new progress
  assert.equal((await cont(S,{np})).state,'scoped');
  // and the cohort finishes under the scoped manifest, an unrelated migration landing in between
  sql(S.file,"CREATE TABLE zz_mid (id INTEGER PRIMARY KEY);UPDATE schema_contract SET version=version+1 WHERE id=1;");
  const run=await S.run(c.manifest,undefined,{progress:np,limit:12});
  assert.equal(run.state,'complete');assert.equal(run.done,N);assert.equal(applied(S.file),N);assert.equal(nonApplied(S.file),0);
  ok('continuation proof, new private progress, lineage kept, cohort completes across an unrelated migration');
 }
 {const S=await stage();await stopAtThird(S);sql(S.file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;");const c=await cont(S);assert.equal(c.state,'refused');assert.equal(c.reason,'authority_pin_mismatch');ok('continuation refuses a moved authority pin');}
 {const S=await stage();await stopAtThird(S);sql(S.file,"ALTER TABLE film_redirect ADD COLUMN zz_x TEXT;");const c=await cont(S);assert.equal(c.state,'scoped');sql(S.file,"CREATE TRIGGER zz_t AFTER INSERT ON film BEGIN SELECT 1; END;");ok('continuation scopes the schema as it is at proof time');}
 {const S=await stage();await stopAtThird(S);const w=await S.run(S.scoped,undefined,{progress:memProgress()});assert.equal(w.writtenNow,1);
  // the effect of the stopped item already exists under the scoped manifest's own progress: here the OLD progress still names it as the next, so the proof sees the effect
  const c=await cont(S);assert.notEqual(c.state,'scoped');ok('continuation refuses when an effect or receipt exists for the stopped item (reason '+c.reason+')');}
 {const S=await stage();await stopAtThird(S);const np=memProgress();await np.save({v:1,manifestDigest:'b'.repeat(64),executable:E,rule:S.exact.rule,witnesses:WIT,done:0,inFlight:null});const c=await cont(S,{np});assert.equal(c.reason,'new_progress_contradicts');ok('a contradictory pre-existing new progress is refused');}
 {const S=await stage();await stopAtThird(S);const c=await cont(S,{actualExecutable:'f'.repeat(40)});assert.equal(c.reason,'executable_mismatch');const w=await cont(S,{witnesses:'pinned'});assert.equal(w.reason,'progress_mismatch');ok('executable and witness binding refused');}
}
console.log('historical-inferred-claim-scope: all ok ('+n+')');
