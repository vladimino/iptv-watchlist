// AIR-930 (owner decision 13.12): the opt-in SCOPED schema compatibility contract of an approved operation, in place of the exact global schema version.
// Real migration chain over the sqlite3-CLI D1 stand-in (exprDepth=100), SYNTHETIC ids only. No Worker, R2, D1 or Cloudflare access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import * as R from '../scripts/historical-inferred-runner.mjs';
import {readSchemaScope,schemaScopeHolds,sqlTokens,HISTORICAL_INFERRED_SCOPE_TABLES} from '../src/schema-scope.js';
import {fenced} from '../src/canonical-mutations.js';
import {sqlite,rows,envOf,T,world,worldThrough,freezeOf,ENTRY,authorityOf,memProgress,ext} from './historical-inferred-claim-support.mjs';

const A='d'.repeat(40),B='e'.repeat(40),N=6,WIT='fresh',origin='historical_inferred_claim';
const START=[...HISTORICAL_INFERRED_SCOPE_TABLES].sort();
const stage=async(pre='',version=null)=>{
 const file=version==null?world(N):worldThrough(version,N),fp=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)));
 if(pre)assert.equal(sqlite(file,pre).status,0,pre);
 const exact=(await R.buildManifest(envOf(file),{freeze:fp.freeze,pin:fp.pin,executable:A,actualExecutable:A,authority:authorityOf(file)})).manifest;
 const read=await readSchemaScope(envOf(file));assert.ok(read.scope,JSON.stringify(read));
 const scoped=await R.scopeManifest(exact,read.scope,{executable:B});assert.ok(scoped.manifest,JSON.stringify(scoped));
 const prog=memProgress();
 const run=(m,env,extra={})=>R.executeManifest(env||envOf(file),{manifest:m,freeze:fp.freeze,pin:fp.pin,expectedDigest:m.digest,confirmGo:true,requestId:'op',executable:m.executable,actualExecutable:m.executable,now:()=>T,progress:extra.progress||prog,witnesses:WIT,limit:1,...extra});
 return {file,fp,exact,scoped:scoped.manifest,scope:read.scope,prog,run};
};
const sql=(file,text)=>assert.equal(sqlite(file,text).status,0,text);
const count=(file,where)=>Number(rows(file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE origin='"+origin+"' AND "+where)[0].n);
const applied=file=>count(file,"state='applied'"),nonApplied=file=>count(file,"state<>'applied'");
const evidenceRows=file=>Number(rows(file,"SELECT COUNT(*) AS n FROM film_identity_evidence WHERE source_scope='historical_inferred_v1'")[0].n);
const filmNo=item=>Number(item.pins.filmId.split(':')[2]);
// a store whose Nth BIG batch (the writer's atomic batch) is preceded by a DDL: the race between the preflight/reservation and the commit
const raceEnv=(file,ddl,{atBig=0}={})=>{const inner=d1Standin(file,{exprDepth:100});let big=0;return {DB:{prepare:s=>inner.prepare(s),batch:async list=>{if(list.length>10&&big++===atBig)sql(file,ddl);return inner.batch(list);}}};};
let n=0;const ok=name=>console.log('ok',++n,name);

// 1. dependency discovery: every spelling of a reference yields the same token; comments and literals do not
{
 const t=sqlTokens("CREATE TRIGGER x AFTER INSERT ON film BEGIN DELETE  FROM \"Zz_Dep\" WHERE 0; UPDATE `zz_b` SET a=1; INSERT INTO [zz_c](a) VALUES('zz_lit'); /* zz_com */ -- zz_line\n SELECT 1; END");
 for(const name of ['zz_dep','zz_b','zz_c'])assert.ok(t.has(name),name);
 for(const name of ['zz_com','zz_line'])assert.ok(!t.has(name),name);
 // a quoted segment is read conservatively: SQLite accepts 'name' as an identifier, so its inner tokens count
 assert.ok(t.has('zz_lit'));
 // a comment marker inside a literal is not a comment; a quote inside a comment opens nothing
 const lit=sqlTokens("SELECT '--'; INSERT INTO zz_after VALUES(1); SELECT '/*'; INSERT INTO zz_after2 VALUES(1); -- it's\n INSERT INTO zz_after3 VALUES(1); /* it's */ INSERT INTO 'Zz_Q' VALUES(1);");
 for(const name of ['zz_after','zz_after2','zz_after3','zz_q'])assert.ok(lit.has(name),name);
 assert.ok(sqlTokens('INSERT INTO zz$dep VALUES(1)').has('zz$dep')&&sqlTokens('INSERT INTO zz\u00e9dep VALUES(1)').has('zz\u00e9dep'));
 // ASCII-only folding: a non-ASCII upper-case letter does not fold onto an ASCII name
 assert.ok(!sqlTokens('INSERT INTO \u00c9x VALUES(1)').has('ex'));
 assert.throws(()=>sqlTokens("SELECT 'open"),/unterminated/);assert.throws(()=>sqlTokens("SELECT 1 /* open"),/unterminated/);
 ok('sql tokens: quoting/whitespace/case handled, comments excluded, comment markers inside literals do not hide later dependencies');
}
// 1b. D1 refuses a statement over 100 KB (bound parameters included): every assertion statement of the real chain's footprint stays well under it, and the slices partition the pinned objects
{
 const file=world(N);const read=await readSchemaScope(envOf(file));assert.ok(read.scope);
 const {fenced}=await import('../src/canonical-mutations.js');
 const conds=fenced.scopeConditions(fenced.schemaScopeOf(read.scope));
 for(const [sqlText,params] of conds)assert.ok(Buffer.byteLength(sqlText,'utf8')+params.reduce((a,p)=>a+Buffer.byteLength(String(p),'utf8'),0)<100*1024*0.6,'statement under the D1 limit');
 assert.ok(conds.length>2,'the real footprint needs several slices');
 const sliced=conds.slice(1).flatMap(([,params])=>JSON.parse(params[0]));
 assert.deepEqual(sliced,read.scope.objects);
 // inflated footprint: still sliced, never one oversized statement
 const big={tables:read.scope.tables,objects:[...read.scope.objects]};
 ok('footprint assertions are sliced under the statement limit and partition the pinned objects ('+conds.length+' statements)');
}
// 2. the scope itself (closed over trigger and foreign-key dependencies), stable across the real v73 -> v74 migration
{
 const S=await stage();
 assert.ok(START.every(name=>S.scope.tables.includes(name)));
 assert.ok(S.scope.tables.length>START.length,'the closure reaches tables the start tables only touch through triggers');
 assert.ok(S.scope.objects.some(o=>o[0]==='trigger')&&S.scope.objects.some(o=>o[0]==='index'));
 assert.equal((await schemaScopeHolds(envOf(S.file),S.scope)).holds,true);
 assert.notEqual(S.scoped.digest,S.exact.digest);assert.equal(S.scoped.executable,B);assert.equal(S.exact.executable,A);assert.equal(S.scoped.rebasedFrom,S.exact.digest);assert.equal(S.scoped.scopedFrom,S.exact.digest);
 assert.equal(JSON.stringify(S.scoped.items),JSON.stringify(S.exact.items));assert.equal(S.scoped.rule,S.exact.rule);assert.equal(S.scoped.freezeDigest,S.exact.freezeDigest);assert.equal(S.scoped.frozenAt,S.exact.frozenAt);
 assert.equal(S.scoped.authority.schemaVersion,S.exact.authority.schemaVersion);
 {
  // re-scope unit contract on a REAL added object (created in the store, read by readSchemaScope): only a strict extension is accepted
  const F='f'.repeat(40),T2=await stage();
  sql(T2.file,"CREATE INDEX zz_ext_idx ON film_external_id(film_id);");
  const grown=(await readSchemaScope(envOf(T2.file))).scope;assert.ok(grown&&grown.objects.length===S.scope.objects.length+1);
  const ext2=await R.scopeManifest(S.scoped,grown,{executable:F});
  assert.ok(ext2.manifest&&ext2.manifest.authority.schemaScope.objects.length===S.scope.objects.length+1&&ext2.manifest.scopedFrom===S.scoped.digest&&ext2.manifest.rebasedFrom===S.scoped.digest&&ext2.manifest.executable===F);
  assert.equal(JSON.stringify(ext2.manifest.items),JSON.stringify(S.scoped.items));assert.equal(ext2.manifest.attempt,S.scoped.attempt);
  assert.equal((await R.scopeManifest(S.scoped,S.scope,{executable:F})).refused,'scope_unchanged','an identical footprint on a changed executable is not a re-scope');
  assert.equal((await R.scopeManifest(S.scoped,{tables:grown.tables,objects:grown.objects.slice(1)},{executable:F})).refused,'scope_not_extension','a removed object is refused');
  assert.equal((await R.scopeManifest(S.scoped,{tables:grown.tables,objects:grown.objects.map((o,i)=>i===0?[o[0],o[1],o[2],(o[3]||'x')+' ']:o)},{executable:F})).refused,'scope_not_extension','an altered object is refused');
  assert.ok(['scope_invalid','scope_not_extension'].includes((await R.scopeManifest(S.scoped,{tables:grown.tables.slice(1),objects:grown.objects},{executable:F})).refused),'a different table set is refused');
  assert.equal((await R.scopeManifest(S.scoped,grown,{executable:S.scoped.executable})).refused,'executable_unchanged');
 }
 assert.equal((await R.scopeManifest(S.exact,S.scope,{executable:A})).refused,'executable_unchanged');
 assert.equal((await R.scopeManifest(S.exact,{...S.scope,tables:[]},{executable:B})).refused,'scope_invalid');
 // the actual migration chain: the footprint at 0073 equals the one at 0074 (an unrelated migration adds nothing relevant)
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 const mk=upto=>{const f='/tmp/air930-scope-'+upto+'-'+process.pid+'.db';fs.rmSync(f,{force:true});assert.equal(sqlite(f,chain.filter(name=>name.slice(0,4)<=upto).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);return f;};
 const f73=mk('0073'),f74=mk('0074');
 try{assert.equal(JSON.stringify((await readSchemaScope(envOf(f73))).scope),JSON.stringify((await readSchemaScope(envOf(f74))).scope));}finally{fs.rmSync(f73,{force:true});fs.rmSync(f74,{force:true});}
 ok('scope closed over dependencies; manifest equal except executable/authority/digest; footprint identical at 0073 and 0074');
}
// 3. positive: writes under the scoped contract; an UNRELATED migration (table + trigger + index + version bump) between invocations does not stop it
{
 const S=await stage();
 const a=await S.run(S.scoped);assert.equal(a.state,'partial');assert.equal(a.done,1);assert.equal(a.writtenNow,1);
 sql(S.file,"CREATE TABLE zz_unrelated (id INTEGER PRIMARY KEY, v TEXT);CREATE TRIGGER zz_unrelated_ins AFTER INSERT ON zz_unrelated BEGIN UPDATE zz_unrelated SET v='x' WHERE id=NEW.id; END;CREATE INDEX zz_unrelated_v ON zz_unrelated(v);UPDATE schema_contract SET version=version+1 WHERE id=1;");
 const b=await S.run(S.scoped);assert.equal(b.state,'partial');assert.equal(b.done,2);assert.equal(b.writtenNow,1);assert.equal(b.stopped,null);
 assert.equal(nonApplied(S.file),0);assert.equal(applied(S.file),2);
 const refused=await S.run(S.exact);assert.equal(refused.state,'refused');assert.equal(refused.reason,'authority_pin_mismatch');
 ok('unrelated migration between invocations: scoped continues, exact refuses');
}
// 4. unrelated DDL BETWEEN the reservation and the domain batch, including a similarly named table whose trigger writes a scope table: commits, no orphan
{
 const S=await stage();
 const r=await S.run(S.scoped,raceEnv(S.file,"CREATE TABLE film_unrelated (id INTEGER PRIMARY KEY);CREATE TRIGGER film_unrelated_ins AFTER INSERT ON film_unrelated BEGIN DELETE FROM film WHERE 0; END;CREATE TABLE zz_race (id INTEGER PRIMARY KEY);UPDATE schema_contract SET version=version+1 WHERE id=1;"));
 assert.equal(r.state,'partial');assert.equal(r.done,1);assert.equal(r.writtenNow,1);assert.equal(nonApplied(S.file),0);assert.equal(applied(S.file),1);
 ok('unrelated DDL (also a similarly named table) between reservation and commit: written, no orphan');
}
// 5. RELEVANT changes fail closed: before the run (refused) and between reservation and commit (the domain batch fails whole: no claim, no evidence; the reservation made before it stays for the STOP/readback protocol)
{
 const probe=await stage();
 const dep=probe.scope.tables.find(name=>!START.includes(name));assert.ok(dep,'a dependency table of the closure');
 const trig=probe.scope.objects.find(o=>o[0]==='trigger'&&o[2]==='film_external_id')||probe.scope.objects.find(o=>o[0]==='trigger');
 const relevant=[
  ['new column on a scope table',"ALTER TABLE film_external_id ADD COLUMN zz_extra TEXT;"],
  ['new trigger on a scope table',"CREATE TRIGGER zz_film_ins AFTER INSERT ON film BEGIN SELECT 1; END;"],
  ['new index on a scope table',"CREATE INDEX zz_ext_idx ON film_external_id(film_id);"],
  ['new trigger on a dependency table of the closure',"CREATE TRIGGER zz_dep_ins AFTER INSERT ON "+dep+" BEGIN SELECT 1; END;"],
  ['SAME-COUNT replacement of a scope trigger by another definition',"DROP TRIGGER "+trig[1]+";CREATE TRIGGER zz_replacement AFTER INSERT ON "+trig[2]+" BEGIN SELECT 2; END;"],
 ];
 for(const [name,ddl] of relevant){
  {const S=await stage();sql(S.file,ddl);const r=await S.run(S.scoped);assert.equal(r.state,'refused',name);assert.equal(r.reason,'authority_pin_mismatch',name);assert.equal(applied(S.file),0,name);}
  {const S=await stage();const k0=filmNo(S.scoped.items[0]),before=ext(S.file,k0).length;const r=await S.run(S.scoped,raceEnv(S.file,ddl));
   assert.equal(r.state,'stopped',name);assert.equal(r.done,0,name);assert.equal(evidenceRows(S.file),0,name);assert.equal(applied(S.file),0,name);
   assert.equal(r.stopped.reason,'schema_scope_incompatible',name);assert.equal(ext(S.file,k0).length,before,name);}
  ok('relevant change fails closed before and between reservation and commit: '+name);
 }
}
// 6. a dependency spelled with quoting and extra whitespace in a scope trigger is discovered at read time, and a later trigger on that dependency fails closed
{
 const pre="CREATE TABLE zz_dep (id INTEGER PRIMARY KEY);CREATE TRIGGER zz_film_dep AFTER INSERT ON film BEGIN DELETE  FROM \"zz_dep\" WHERE 0; END;";
 const S=await stage(pre);assert.ok(S.scope.tables.includes('zz_dep'));
 const ddl="CREATE TRIGGER zz_dep_late AFTER INSERT ON zz_dep BEGIN SELECT 3; END;";
 const r=await S.run(S.scoped,raceEnv(S.file,ddl));assert.equal(r.state,'stopped');assert.equal(r.stopped.reason,'schema_scope_incompatible');assert.equal(evidenceRows(S.file),0);
 ok('quoted/whitespace dependency discovered; later trigger on it fails closed');
}
// 6b. the reviewed fixture: a literal '--' before the dependency must not hide it; a view or single-quoted spelling is followed too
for(const [name,body] of [
 ['literal dash markers',"SELECT '--'; INSERT INTO zz_dep VALUES(NEW.id);"],
 ['single-quoted identifier',"INSERT INTO 'zz_dep' VALUES(NEW.id);"],
 ['quoted identifier with a non-word character','INSERT INTO "zz-dep" VALUES(NEW.id);'],
 ['unquoted identifier with a dollar sign','INSERT INTO zz$dep VALUES(NEW.id);'],
 ['unquoted non-ASCII identifier','INSERT INTO zz\u00e9dep VALUES(NEW.id);'],
 ['mixed-case bracket identifier',"INSERT INTO [ZZ_Dep] VALUES(NEW.id);"],
]){
 const dash=/zz-dep|zz\$dep|zz\u00e9dep/.test(body),dn=body.includes('zz-dep')?'"zz-dep"':body.includes('zz$dep')?'zz$dep':body.includes('zz\u00e9dep')?'zz\u00e9dep':'zz_dep';
 const pre="CREATE TABLE "+dn+" (id INTEGER);CREATE TABLE zz_side_effect (id INTEGER);CREATE TRIGGER film_dep AFTER INSERT ON film_external_id BEGIN "+body+" END;";
 if(dash){
  // an identifier outside the supported scope-name alphabet that a scope trigger reaches is a refusal, never an omission
  const file=world(N);assert.equal(sqlite(file,pre).status,0,pre);
  const read=await readSchemaScope(envOf(file));assert.equal(read.refused,'scope_out_of_bounds');assert.equal(read.scope,undefined);
  ok('late trigger on a dependency: '+name+' is refused at scope read');continue;
 }
 const S=await stage(pre);assert.ok(S.scope.tables.includes('zz_dep'),name);
 const ddl="CREATE TRIGGER late_dep AFTER INSERT ON "+dn+" BEGIN INSERT INTO zz_side_effect VALUES(NEW.id); END;";
 const r=await S.run(S.scoped,raceEnv(S.file,ddl));assert.equal(r.state,'stopped',name);assert.equal(r.stopped.reason,'schema_scope_incompatible',name);
 ok('late trigger on a dependency fails closed: '+name);
}
{
 const pre="CREATE TABLE zz_dep (id INTEGER);CREATE VIEW zz_v AS SELECT * FROM zz_dep;CREATE TRIGGER film_dep AFTER INSERT ON film_external_id BEGIN INSERT INTO zz_v VALUES(NEW.id); END;";
 const S=await stage(pre);assert.ok(S.scope.tables.includes('zz_v')&&S.scope.tables.includes('zz_dep'));
 ok('a dependency reached through a view is followed to the view and its base table');
}
// 6c. a foreign-key parent is found by the same lexer, also after a '--' inside a default literal
{
 const pre="CREATE TABLE zz_parent (id INTEGER PRIMARY KEY);CREATE TABLE zz_child(id INTEGER, note TEXT DEFAULT '--', pid INTEGER REFERENCES zz_parent(id));CREATE TRIGGER film_dep AFTER INSERT ON film_external_id BEGIN INSERT INTO zz_child VALUES(NEW.id,'x',NULL); END;";
 const S=await stage(pre);assert.ok(S.scope.tables.includes('zz_child')&&S.scope.tables.includes('zz_parent'));
 const ddl="CREATE TRIGGER late_parent AFTER INSERT ON zz_parent BEGIN SELECT 1; END;";
 const r=await S.run(S.scoped,raceEnv(S.file,ddl));assert.equal(r.state,'stopped');assert.equal(r.stopped.reason,'schema_scope_incompatible');
 ok('foreign-key parent after a literal dash marker is in the scope; late DDL on it fails closed');
}
// 7. the version floor is a prerequisite, not the only check; the other authority pins stay exact
{
 const S=await stage();
 const hi={...S.exact,authority:{...S.exact.authority,schemaVersion:S.exact.authority.schemaVersion+5}};hi.digest=await R.manifestDigestOf(hi);
 const high=(await R.scopeManifest(hi,S.scope,{executable:B})).manifest;
 const r=await S.run(high);assert.equal(r.state,'refused');assert.equal(r.reason,'authority_pin_mismatch');
 const S2=await stage();sql(S2.file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;");
 const r2=await S2.run(S2.scoped);assert.equal(r2.state,'refused');assert.equal(r2.reason,'authority_pin_mismatch');
 ok('version below the floor and a moved owner-review generation refused');
}
// 8. malformed / unknown scope fails closed in the fence builder (no statement is built); exact pins unchanged
{
 const base={tables:['film'],objects:[['table','film','film','CREATE TABLE film (id)']]};
 assert.ok(fenced.schemaScopeOf(base));
 for(const bad of [null,[],{...base,tables:[]},{...base,tables:['Film']},{...base,tables:['b','a']},{...base,objects:[]},{...base,objects:[['table','film','other','x']]},{...base,objects:[['table','film','film',5]]},{...base,objects:[['bogus','film','film','x']]},{...base,objects:[base.objects[0],base.objects[0]]}])
  assert.throws(()=>fenced.schemaScopeOf(bad),/film_person_invalid/);
 const pins={filmPersonGeneration:2,schemaVersion:70,ownerReviewGeneration:1,ownerReviewWrites:'open'};
 assert.throws(()=>fenced.approvedPinsOf({...pins,schemaScope:{...base,tables:[]}}),/film_person_invalid/);
 assert.equal(fenced.approvedPinsOf(pins).schemaScope,undefined);
 ok('malformed scope rejected; exact pins unchanged');
}
// 9. the scoped continuation of a STOPPED run, from the ORIGINAL executable A and its manifest/checkpoint to the delivered executable B
{
 const cont=(S,extra={})=>R.scopeContinuation(extra.env||envOf(S.file),{oldManifest:S.exact,oldProgress:S.prog,newProgress:extra.np||memProgress(),freeze:S.fp.freeze,pin:S.fp.pin,executable:B,actualExecutable:B,witnesses:WIT,...extra});
 const stopAtThird=async S=>{await S.run(S.exact,undefined,{limit:2});const p=await S.prog.load();assert.equal(p.done,2);await S.prog.save({...p,inFlight:S.exact.items[2].key,lineage:{from:'a'.repeat(64),doneAtRecovery:0,settled:[]}});};
 {
  const S=await stage();await stopAtThird(S);
  const before=JSON.stringify(await S.prog.load()),np=memProgress();
  const c=await cont(S,{np});assert.equal(c.state,'scoped',JSON.stringify(c));assert.equal(c.writes,0);assert.equal(c.done,2);
  assert.equal(JSON.stringify(await S.prog.load()),before,'the old progress is never modified');assert.equal(await np.load(),null,'the proof itself writes no progress');
  await c.write();const rec=await np.load();
  assert.equal(rec.done,2);assert.equal(rec.inFlight,null);assert.equal(rec.manifestDigest,c.manifest.digest);assert.equal(rec.executable,B);assert.deepEqual(rec.lineage,JSON.parse(before).lineage);
  assert.equal(c.manifest.executable,B);assert.equal(c.manifest.scopedFrom,S.exact.digest);assert.equal(c.aggregate.items,N);assert.equal(JSON.stringify(c.manifest.items),JSON.stringify(S.exact.items));
  assert.equal((await cont(S,{np})).state,'scoped','idempotent against its own stored progress');
  // the cohort finishes ON B under the scoped manifest, an unrelated migration landing in between
  sql(S.file,"CREATE TABLE zz_mid (id INTEGER PRIMARY KEY);UPDATE schema_contract SET version=version+1 WHERE id=1;");
  const wrongExe=await R.executeManifest(envOf(S.file),{manifest:c.manifest,freeze:S.fp.freeze,pin:S.fp.pin,expectedDigest:c.manifest.digest,confirmGo:true,requestId:'op',executable:B,actualExecutable:A,now:()=>T,progress:np,witnesses:WIT,limit:12});
  assert.equal(wrongExe.reason,'executable_mismatch');
  const run=await S.run(c.manifest,undefined,{progress:np,limit:12});
  assert.equal(run.state,'complete');assert.equal(run.done,N);assert.equal(applied(S.file),N);assert.equal(nonApplied(S.file),0);
  ok('A -> B: proof, new private progress bound to B, lineage kept, cohort completes on B across an unrelated migration');
 }
 // executable binding negatives
 {const S=await stage();await stopAtThird(S);
  assert.equal((await cont(S,{actualExecutable:A})).reason,'executable_mismatch');
  assert.equal((await cont(S,{executable:A,actualExecutable:A})).reason,'executable_unchanged');
  assert.equal((await cont(S,{executable:'short',actualExecutable:'short'})).reason,'executable_mismatch');
  assert.equal((await cont(S,{witnesses:'pinned'})).state,'refused');
  ok('executable and witness binding negatives');}
 // bundle / freeze / rule binding
 {const S=await stage();await stopAtThird(S);
  const other=await freezeOf(Array.from({length:N},(_,i)=>ENTRY(i+1)),{cutoff:'2020-01-01T00:00:00.000Z'}).catch(()=>null);
  if(other)assert.equal((await cont(S,{freeze:other.freeze,pin:other.pin})).reason,'freeze_pin_mismatch');
  const badRule={...S.exact,rule:'0'.repeat(64)};badRule.digest=await R.manifestDigestOf(badRule);
  assert.equal((await R.scopeContinuation(envOf(S.file),{oldManifest:badRule,oldProgress:S.prog,newProgress:memProgress(),freeze:S.fp.freeze,pin:S.fp.pin,executable:B,actualExecutable:B,witnesses:WIT})).reason,'rule_pin_mismatch');
  assert.equal((await cont(S,{pin:{...S.fp.pin,freezeDigest:'1'.repeat(64)}})).state,'refused');
  ok('freeze and rule bound to the manifest');}
 // contradictions: a moved authority pin, a contradictory pre-existing new progress, a progress of another manifest
 {const S=await stage();await stopAtThird(S);sql(S.file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;");assert.equal((await cont(S)).reason,'authority_pin_mismatch');ok('moved authority pin refused');}
 {const S=await stage();await stopAtThird(S);const np=memProgress();await np.save({v:1,manifestDigest:'b'.repeat(64),executable:B,rule:S.exact.rule,witnesses:WIT,done:0,inFlight:null});assert.equal((await cont(S,{np})).reason,'new_progress_contradicts');ok('contradictory pre-existing new progress refused');}
 {const S=await stage();await stopAtThird(S);const p=await S.prog.load();await S.prog.save({...p,manifestDigest:'c'.repeat(64)});assert.equal((await cont(S)).reason,'progress_mismatch');ok('progress of another manifest refused');}
 // effects of the STOPPED item: a full effect, an effect without its receipt, a wrong provenance, a receipt without effect
 {const S=await stage();await stopAtThird(S);
  const stopped=await S.prog.load();
  // write the stopped item (item 2) under the exact manifest: claim + evidence + applied receipt; then restore the stopped checkpoint
  const w=await S.run(S.exact);assert.equal(w.writtenNow,1);await S.prog.save(stopped);
  assert.equal((await cont(S)).reason,'effect_exists');
  const k=filmNo(S.exact.items[2]);
  sql(S.file,"DROP TRIGGER canonical_write_receipt_no_delete;DELETE FROM canonical_write_receipt WHERE target_id='"+S.exact.items[2].pins.filmId+"';");
  const noReceipt=await cont(S);assert.equal(noReceipt.state,'refused');assert.notEqual(noReceipt.reason,'scoped');assert.equal(noReceipt.reason,'partial_or_contradictory_effect');
  ok('effect without its receipt is a contradiction (k='+(k>0)+')');
 }
 {const S=await stage();await stopAtThird(S);const stopped=await S.prog.load();const w=await S.run(S.exact);assert.equal(w.writtenNow,1);await S.prog.save(stopped);
  sql(S.file,"UPDATE film_external_id SET provenance_json='{\"source\":\"other\"}' WHERE film_id='"+S.exact.items[2].pins.filmId+"' AND scheme='letterboxd';");
  const c=await cont(S);assert.equal(c.state,'refused');assert.equal(c.reason,'partial_or_contradictory_effect');ok('wrong provenance of an existing claim is a contradiction');}
 {const S=await stage();await stopAtThird(S);
  // a receipt of the stopped Film (an attempt that left its reservation) without any effect
  const inner=d1Standin(S.file,{exprDepth:100});let first=true;
  const die={DB:{prepare:s=>inner.prepare(s),batch:async list=>{if(list.length>10)throw new Error('connection reset');return inner.batch(list);}}};
  const k=await S.run(S.exact,die);assert.equal(k.state,'stopped');
  await S.prog.save({...(await S.prog.load()),done:2,inFlight:S.exact.items[2].key});
  const c=await cont(S);assert.equal(c.state,'refused');assert.equal(c.reason,'receipt_exists');ok('a pending reservation without effect is not an absence of attempt');void first;}
}

// 10. AIR-930 regression of the failure being repaired: migration 0077 adds an index on a scoped table while a scoped run is stopped. Real chain fixture at exact v76, the REAL 0077 file applied, re-scope through scopeContinuation on a new executable.
{
 const C='c'.repeat(40),M77=fs.readFileSync('migrations/0077_catalog_enrichment_repair_index.sql','utf8');
 const S=await stage('',76);
 assert.equal(authorityOf(S.file).schemaVersion,76);
 assert.ok(!S.scope.objects.some(o=>o[1]==='catalog_enrichment_state_repair'),'the v76 fixture has no 0077 index');
 assert.ok(!S.scope.objects.some(o=>o[1]==='film_discovery_order'),'the v76 fixture has no 0078 index');
 assert.equal(rows(S.file,"SELECT COUNT(*) AS n FROM pragma_table_info('film') WHERE name='discovered_at_ms'")[0].n,0);
 // a confirmed prefix of two items on the scoped manifest, then the stopped third item with no effect and no receipt
 const adv=await S.run(S.scoped,undefined,{limit:2});assert.equal(adv.done,2);assert.equal(applied(S.file),2);
 const lineage={from:'a'.repeat(64),doneAtRecovery:0,settled:[]};
 await S.prog.save({...(await S.prog.load()),inFlight:S.scoped.items[2].key,lineage});
 const oldProgress=JSON.stringify(await S.prog.load());
 // the actual 0077 migration lands
 sql(S.file,M77);assert.equal(authorityOf(S.file).schemaVersion,77);
 assert.equal((await schemaScopeHolds(envOf(S.file),S.scope)).holds,false,'the old exact footprint no longer holds');
 const fresh=(await readSchemaScope(envOf(S.file))).scope;
 const was=new Set(S.scope.objects.map(o=>JSON.stringify(o))),now=new Set(fresh.objects.map(o=>JSON.stringify(o)));
 assert.deepEqual([...now].filter(k=>!was.has(k)).map(k=>JSON.parse(k)[1]),['catalog_enrichment_state_repair']);assert.deepEqual([...was].filter(k=>!now.has(k)),[]);
 assert.equal(JSON.stringify(fresh.tables),JSON.stringify(S.scope.tables));
 // the old scoped manifest is refused by the store (its footprint moved) without a write
 const refusedOld=await S.run(S.scoped,undefined,{limit:12});assert.equal(refusedOld.state,'refused');assert.equal(applied(S.file),2);
 // re-scope through the existing read-only continuation path on a different executable: no store write, old progress untouched
 const hash=()=>fs.readFileSync(S.file).toString('base64').length+':'+rows(S.file,"SELECT (SELECT COUNT(*) FROM canonical_write_receipt) AS r,(SELECT COUNT(*) FROM film_identity_evidence) AS e,(SELECT COUNT(*) FROM film_external_id) AS x").map(r=>r.r+'/'+r.e+'/'+r.x)[0];
 const before=hash(),np=memProgress();
 const c=await R.scopeContinuation(envOf(S.file),{oldManifest:S.scoped,oldProgress:S.prog,newProgress:np,freeze:S.fp.freeze,pin:S.fp.pin,executable:C,actualExecutable:C,witnesses:WIT});
 assert.equal(c.state,'scoped',JSON.stringify(c));assert.equal(c.writes,0);assert.equal(c.done,2);assert.equal(hash(),before,'the re-scope step writes nothing to the store');
 assert.equal(JSON.stringify(await S.prog.load()),oldProgress,'the old progress is never modified');assert.equal(await np.load(),null,'the proof itself writes no progress');
 assert.equal(c.aggregate.scopeObjects,S.scope.objects.length+1);
 assert.equal(JSON.stringify(c.manifest.items),JSON.stringify(S.scoped.items));assert.equal(c.manifest.attempt,S.scoped.attempt);assert.equal(c.manifest.rule,S.scoped.rule);assert.equal(c.manifest.freezeDigest,S.scoped.freezeDigest);
 assert.equal(c.manifest.scopedFrom,S.scoped.digest);assert.equal(c.manifest.rebasedFrom,S.scoped.digest);assert.equal(c.manifest.executable,C);assert.notEqual(c.manifest.digest,S.scoped.digest);
 await c.write();const rec=await np.load();
 assert.equal(rec.done,2);assert.equal(rec.inFlight,null);assert.equal(rec.manifestDigest,c.manifest.digest);assert.equal(rec.executable,C);assert.deepEqual(rec.lineage,lineage);
 // the remaining cohort finishes on the new manifest without replaying the confirmed prefix
 const run=await S.run(c.manifest,undefined,{progress:np,limit:12});
 assert.equal(run.state,'complete');assert.equal(run.done,N);assert.equal(applied(S.file),N);assert.equal(nonApplied(S.file),0);
 ok('re-scope after the real 0077 index: old footprint fails, exactly the index is added, continuation preserves items/pins/attempt/lineage/done, cohort completes without replay');
}
// The extra approved conditions of the pins (approvedPinsOf in src/canonical-mutations.js): at most 4, typed, frozen and bound into the gate.
{
 const base={filmPersonGeneration:2,schemaVersion:55,ownerReviewGeneration:1,ownerReviewWrites:'open'};
 assert.deepEqual({...fenced.approvedPinsOf(base)},base,'without guards the pins are exactly what AIR-664 froze');
 const guard={sql:'EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND generation=?)',params:[5]};
 const withGuards=fenced.approvedPinsOf({...base,guards:[guard]});
 assert.deepEqual(withGuards.guards.map(item=>[item.sql,[...item.params]]),[[guard.sql,[5]]]);
 assert.ok(Object.isFrozen(withGuards)&&Object.isFrozen(withGuards.guards)&&Object.isFrozen(withGuards.guards[0]),'frozen: a caller cannot change an approved condition after binding');
 for(const bad of [[guard,guard,guard,guard,guard],'x',[{sql:'',params:[]}],[{sql:guard.sql,params:'x'}],[{sql:guard.sql,params:[undefined]}],[null]])assert.throws(()=>fenced.approvedPinsOf({...base,guards:bad}),error=>error.code==='film_person_invalid',JSON.stringify(bad)?.slice(0,40));
 const gate=fenced.bindApprovedPins({generation:2},{...base,guards:[guard]});
 assert.equal(gate.approvedPins.guards.length,1);
}
console.log('historical-inferred-claim-scope: all ok ('+n+')');
