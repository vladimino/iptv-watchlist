// AIR-688: the time-bounded, operation-scoped reuse of the canonical writer gate (src/film-person-authority.js `createGateReuse`, `readWriterGate`, `dropGateReuse`, `reuseSchemaFact`) through the REAL shared fenced writers
// (`mutateFilm`) on the real migrated schema (sqlite3 CLI D1 stand-in). Offline: no Worker, R2, TMDB or production access. What must hold: (1) without a scope nothing changes; (2) with a scope the four gate reads are
// skipped inside the TTL and read again after it; (3) every batch still asserts the marker in its own transaction, so a generation or cutover move AFTER the snapshot fails the batch whole (`film_person_fence`), writes
// nothing, drops the snapshot and the next call reads fresh; (4) only `open` is kept; (5) a snapshot is a copy; (6) a schema fact is kept only when positive; (7) the documented schema limit of the window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm} from '../src/canonical-mutations.js';
import {countingEnv} from '../src/catalog-enrichment-drain.js';
import {createGateReuse,dropGateReuse,readAuthority,readRouteGate,readWriterGate,reuseSchemaFact,GATE_REUSE_TTL_MS} from '../src/film-person-authority.js';
import {readPersonSchema} from '../src/canonical-person-key.js';
import {planPersonMutation} from '../src/canonical-person-mutation-producer.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-gate-reuse-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});assert.equal(r.status,0,r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const template=path.join(root,'template.sqlite');
sqlite(template,chain);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
sqlite(template,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;");
const preparedTemplate=path.join(root,'prepared.sqlite');
sqlite(preparedTemplate,chain);
sqlite(preparedTemplate,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
sqlite(preparedTemplate,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;");
let worlds=0;
function world(reuse,source=template){
 const file=path.join(root,'w-'+(worlds++)+'.sqlite');fs.copyFileSync(source,file);
 const {env,counter}=countingEnv({DB:d1Standin(file)});
 if(reuse)env.gateReuse=reuse;
 return {file,env,counter};
}
const T='2026-11-27T10:00:00.000Z';
const film=(n,expected=0)=>({id:'film:tmdb:'+n,expectedRevision:expected,at:T,film:{contractVersion:1,originalTitle:'K'+n,externalIds:[{scheme:'tmdb',value:String(n),trusted:true}],aliases:[]}});
const filmCount=file=>rows(file,'SELECT COUNT(*) AS n FROM film')[0].n;
// A binding wrapper: `first(sql,params,real)` and `all(sql,params,real)` may answer a statement (return a value, or a thrown error) or return undefined to let the real statement run.
const intercept=(inner,hooks)=>({prepare:sql=>({bind:(...params)=>{const real=inner.prepare(sql).bind(...params);return {text:real.text,async first(){const v=hooks.first?await hooks.first(sql,params,real):undefined;return v!==undefined?v:real.first();},async all(){const v=hooks.all?await hooks.all(sql,params,real):undefined;return v!==undefined?v:real.all();},run:()=>real.run()};}}),batch:(...args)=>inner.batch(...args)});
const gateReads=sql=>/film_person_authority|schema_contract|sqlite_master/.test(sql);

// 1. Without a scope every call reads the gate afresh (the behaviour before AIR-688).
{
 const w=world(null);
 const a=await readWriterGate(w.env),before=w.counter.statements;
 await readWriterGate(w.env);
 assert.equal(a.state,'open');
 assert.equal(w.counter.statements-before,before,'no scope: the second call costs as much as the first');
}

// 2. With a scope: the first call reads, calls inside the TTL read nothing, the TTL bounds the snapshot.
{
 let clock=1000;
 const scope=createGateReuse({ttlMs:50,now:()=>clock});
 const w=world(scope);
 await readWriterGate(w.env);const first=w.counter.statements;
 assert.ok(first>=3,'the first read is the full gate read');
 await readWriterGate(w.env);await readWriterGate(w.env);
 assert.equal(w.counter.statements,first,'inside the TTL no gate statement is issued');
 clock+=49;await readWriterGate(w.env);
 assert.equal(w.counter.statements,first,'one tick before the TTL ends the snapshot still serves');
 clock+=1;await readWriterGate(w.env);
 assert.equal(w.counter.statements,first*2,'at the TTL the gate is read again');
 assert.deepEqual({hits:scope.stats.hits,misses:scope.stats.misses},{hits:3,misses:2});
 assert.equal(GATE_REUSE_TTL_MS,5000);
 assert.throws(()=>createGateReuse({ttlMs:-1}),error=>error.code==='film_person_invalid');
}

// 3. A snapshot is a COPY: a producer fence bound onto one gate (the writers do) never reaches the next caller.
{
 const w=world(createGateReuse());
 const a=await readWriterGate(w.env);a.producerFence={kind:'chain',leaked:true};a.generation=99;
 const b=await readWriterGate(w.env);
 assert.equal(b.producerFence,undefined);
 assert.equal(b.generation,2);
}

// 4. Only `open` is kept. A held marker is read afresh every time, so a later reopen is seen at once; r2 and prepared throw and keep nothing.
{
 const scope=createGateReuse();
 const w=world(scope);
 const prepared=world(scope,preparedTemplate);
 await assert.rejects(readWriterGate(prepared.env),error=>error.code==='film_person_unavailable');
 assert.equal(scope.gate,null,'a prepared marker is refused and keeps nothing');
 sqlite(w.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 assert.equal((await readWriterGate(w.env)).state,'held');
 assert.equal(scope.gate,null,'held is not kept');
 sqlite(w.file,"UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1");
 const reopened=await readWriterGate(w.env);
 assert.equal(reopened.state,'open');assert.equal(reopened.generation,4);
}

// 5. THE FENCE STAYS IN THE BATCH. A marker generation that moves after the snapshot fails the next writer's batch whole; nothing is written; the snapshot is dropped; the next call reads fresh and succeeds.
{
 const scope=createGateReuse();
 const w=world(scope);
 await mutateFilm(w.env,film(1));
 assert.ok(scope.gate,'the first writer kept the snapshot');
 // the marker moves held (generation 3) and open again (generation 4) between two writers: still `open`, but a new generation
 sqlite(w.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 sqlite(w.file,"UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1");
 await assert.rejects(mutateFilm(w.env,film(2)),error=>error.code==='film_person_fence');
 assert.equal(filmCount(w.file),1,'the stale-gate batch wrote nothing');
 assert.equal(scope.gate,null,'a failed batch drops the snapshot');
 const done=await mutateFilm(w.env,film(2));
 assert.ok(done);
 assert.equal(filmCount(w.file),2);
 assert.equal(scope.gate.generation,4,'the fresh read carries the new generation');
}

// 6. The same for a cutover that moves to `held` after the snapshot: the batch refuses (the marker is asserted open INSIDE it), the next call refuses with film_person_held from a fresh read.
{
 const scope=createGateReuse();
 const w=world(scope);
 await mutateFilm(w.env,film(1));
 sqlite(w.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 await assert.rejects(mutateFilm(w.env,film(2)),error=>error.code==='film_person_fence');
 assert.equal(filmCount(w.file),1);
 await assert.rejects(mutateFilm(w.env,film(2)),error=>error.code==='film_person_held');
 assert.equal(filmCount(w.file),1);
}

// 7. A stale entity revision under a live snapshot still conflicts (the revision assertion is in the batch too), and a concurrent writer of the same Film cannot be overwritten through a snapshot.
{
 const scope=createGateReuse();
 const w=world(scope);
 await mutateFilm(w.env,film(1));
 // a second writer (no scope) advances the Film behind the scoped one
 const rival={DB:d1Standin(w.file)};
 await mutateFilm(rival,{...film(1,1),film:{...film(1).film,originalTitle:'K1b'}});
 await assert.rejects(mutateFilm(w.env,{...film(1,1),film:{...film(1).film,originalTitle:'K1c'}}),error=>['film_person_revision_conflict','film_person_precondition'].includes(error.code));
 assert.equal(rows(w.file,"SELECT original_title AS t FROM film WHERE id='film:tmdb:1'")[0].t,'K1b');
}

// 8. A schema fact is kept only when positive and only inside the TTL.
{
 let clock=0;
 const scope=createGateReuse({ttlMs:10,now:()=>clock});
 const env={gateReuse:scope};
 const answers=['absent','ready','ready','ready'];let reads=0;
 const read=async()=>answers[reads++];
 const keep=value=>value==='ready';
 assert.equal(await reuseSchemaFact(env,'k',read,keep),'absent');
 assert.equal(await reuseSchemaFact(env,'k',read,keep),'ready');
 assert.equal(await reuseSchemaFact(env,'k',read,keep),'ready');
 assert.equal(reads,2,'a negative answer was not kept, a positive one was');
 clock=10;
 await reuseSchemaFact(env,'k',read,keep);
 assert.equal(reads,3,'the TTL bounds a schema fact');
 dropGateReuse(env);
 await reuseSchemaFact(env,'k',read,keep);
 assert.equal(reads,4,'a drop forgets it');
 assert.equal(await reuseSchemaFact({},'k',async()=>'x',keep),'x','no scope: a plain read');
}

// 9. The schema limit of the window. The schema contract is read at the snapshot and is not asserted in the batch (nor was it before: the read-then-commit window already existed). The database itself refuses to lower it
//    (trigger `schema_contract_downgrade`), and the writers' own tables are never dropped by a migration, so what the snapshot says about the schema cannot become false inside the TTL; the only schema move is forward.
{
 const scope=createGateReuse({ttlMs:100,now:()=>0});
 const w=world(scope);
 const first=await readWriterGate(w.env);
 const r=sqliteSync(['-bail',w.file],{input:'UPDATE schema_contract SET version=1 WHERE id=1;',encoding:'utf8'});
 assert.notEqual(r.status,0);
 assert.match(String(r.stderr),/schema_contract_downgrade/);
 assert.deepEqual(await readWriterGate(w.env),first);
 assert.equal(scope.stats.hits,1);
}

// 10. A different env object without the scope is unaffected by another env's snapshot.
{
 const scope=createGateReuse();
 const a=world(scope),b=world(null);
 await readWriterGate(a.env);
 const before=b.counter.statements;
 await readWriterGate(b.env);
 assert.ok(b.counter.statements-before>=3);
}

// 11. AIR-916: the ROUTING and writer reads (the minimum-capability path) keep the marker, fence and baseline fresh but skip the monotonic table inventory and contract version after one positive answer. They never claim an exact version.
{
 let clock=1000;
 const scope=createGateReuse({ttlMs:60000,now:()=>clock});
 const w=world(scope);
 const base=w.counter.statements;
 const first=await readRouteGate(w.env);
 const firstCost=w.counter.statements-base;
 assert.equal(firstCost,3,'the first routing read is inventory + version + marker');
 assert.ok(Number.isFinite(first.version),'a fresh read reports the exact version');
 const second=await readRouteGate(w.env);
 assert.equal(w.counter.statements-base-firstCost,1,'the next routing read is the marker alone');
 assert.equal(second.version,null,'a gate answered from the reused fact does not claim an exact version');
 assert.equal(second.versionLowerBound,first.version,'it reports the proven lower bound instead');
 // the EXACT public read is never served from the scope: the contract advancing inside the TTL is seen by it at once (Search backfill and Localization repair pin their moved-state detection on it)
 const before=w.counter.statements;
 const pinned=await readAuthority(w.env);
 assert.equal(w.counter.statements-before,3,'the exact read costs the full three statements even in a warm scope');
 assert.equal(pinned.version,first.version);
 sqlite(w.file,'UPDATE schema_contract SET version=version+1 WHERE id=1');
 const advanced=await readAuthority(w.env);
 assert.equal(advanced.version,first.version+1,'a warm scope never hides a schema version that moved inside the TTL from the exact pin');
 // a marker moved to held after the snapshot is seen at the very next routing read (a no-write route has no in-transaction assertion to catch it)
 sqlite(w.file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 const moved=await readRouteGate(w.env);
 assert.equal(moved.state,'held','routing never serves a stale marker');
 assert.equal(scope.gate,null,'a non-open routing answer keeps no gate snapshot');
 // the TTL bounds the fact and a drop forgets it
 sqlite(w.file,"UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1");
 await readRouteGate(w.env);
 let mark=w.counter.statements;
 await readRouteGate(w.env);
 assert.equal(w.counter.statements-mark,1);
 clock+=60000;mark=w.counter.statements;
 await readRouteGate(w.env);
 assert.equal(w.counter.statements-mark,3,'after the TTL the inventory and version are read again');
 dropGateReuse(w.env);mark=w.counter.statements;
 await readRouteGate(w.env);
 assert.equal(w.counter.statements-mark,3,'after a drop the inventory and version are read again');
 // without a scope nothing is reused
 const plain=world(null);
 const p0=plain.counter.statements;await readAuthority(plain.env);await readAuthority(plain.env);
 assert.equal(plain.counter.statements-p0,6,'no scope: every call reads all three');
}

// 12. AIR-916: a low contract version is not kept, and the exact read fails closed on it.
{
 const scope=createGateReuse({ttlMs:60000,now:()=>1000});
 const w=world(scope);
 const old={...w.env,DB:intercept(w.env.DB,{first:sql=>/FROM schema_contract/.test(sql)?{version:12}:undefined})};
 await assert.rejects(()=>readRouteGate(old),error=>error.code==='film_person_unavailable');
 assert.equal(scope.facts.has('film_person_schema'),false,'a version below the minimum is not kept');
 await assert.rejects(()=>readAuthority(old),error=>error.code==='film_person_unavailable');
}

// 13. AIR-916: the Person probe. Only the COMPLETE object inventory (10 tables, 9 indexes and 45 triggers: 64 objects, exact (type, name) pairs) is an independently proven monotonic fact and may be kept; the ready/invalid/absent/unreadable VERDICT, the
// authority mode and generation, the schema version and the fence are read fresh on every call, and a failed or negative answer keeps nothing.
{
 const mk=(hooks,ttlMs=60000)=>{
  let clock=1000;
  const scope=createGateReuse({ttlMs,now:()=>clock});
  const w=world(scope);
  const wrapped={...w.env,DB:intercept(w.env.DB,hooks)};
  return {w,scope,wrapped,tick:ms=>{clock+=ms;}};
 };
 const inventory=sql=>/FROM sqlite_master WHERE name IN/.test(sql);
 const authorityRow=sql=>/canonical_person_authority WHERE id=1\) AS mode/.test(sql);
 // 13a. the real chain is READY, the first call reads the inventory and the live row, the second only the live row
 {
  const {w,scope}=mk({});
  const first=await readPersonSchema(w.env);
  assert.equal(first.verdict,'ready','the fully migrated fixture must be ready (the optimisation is exercised)');
  assert.equal(scope.facts.get('person_objects').value,true);
  const before=w.counter.statements;
  const again=await readPersonSchema(w.env);
  assert.equal(again.verdict,'ready');
  assert.equal(w.counter.statements-before,1,'the inventory is reused, the authority row, version and fence are read fresh');
 }
 // 13b. absent (none of the objects), partial (a trigger missing) and unreadable answers keep nothing and are read again
 for(const [name,rowsOf,expected] of [['absent',()=>[],'absent'],['partial',found=>found.filter(row=>row.name!==found.find(item=>item.type==='trigger').name),'invalid']]){
  const {w,scope,wrapped}=mk({all:async(sql,params,real)=>{if(!inventory(sql))return undefined;const found=(await real.all()).results;return {results:rowsOf(found)};}});
  assert.equal((await readPersonSchema(wrapped)).verdict,expected,name);
  assert.equal(scope.facts.has('person_objects'),false,name+': nothing is kept');
 }
 {
  const {w,scope,wrapped}=mk({all:async sql=>{if(inventory(sql))throw new Error('network connection lost');return undefined;}});
  assert.equal((await readPersonSchema(wrapped)).verdict,'unreadable');
  assert.equal(scope.facts.has('person_objects'),false,'a failed read keeps nothing');
 }
 // 13c. warmed: a moved authority mode/generation, a low version and a missing fence are seen at once; the verdict itself is never kept
 {
  let row=null;
  const {w,scope,wrapped}=mk({first:async sql=>authorityRow(sql)&&row?row:undefined});
  const warm=await readPersonSchema(wrapped);
  assert.equal(warm.verdict,'ready');
  const live=await inner0(w);
  row={...live,generation:Number(live.generation)+5,mode:'d1'};
  const moved=await readPersonSchema(wrapped);
  assert.equal(moved.verdict,'ready');assert.equal(moved.generation,Number(live.generation)+5,'a moved Person marker generation is seen at once');
  row={...live,version:12};
  assert.equal((await readPersonSchema(wrapped)).verdict,'invalid','a low version is invalid even when the inventory is warm');
  row={...live,fence:null};
  assert.equal((await readPersonSchema(wrapped)).verdict,'invalid','a missing fence is invalid even when the inventory is warm');
  row=null;
  assert.equal((await readPersonSchema(wrapped)).verdict,'ready','the invalid verdicts were not kept');
  assert.equal(scope.facts.size,1,'only the inventory fact exists');
 }
 // 13d. the inventory is bounded by the TTL and forgotten by a drop
 {
  const {w,scope,tick}=mk({},50);
  await readPersonSchema(w.env);
  let mark=w.counter.statements;
  await readPersonSchema(w.env);
  assert.equal(w.counter.statements-mark,1);
  tick(50);mark=w.counter.statements;
  await readPersonSchema(w.env);
  assert.equal(w.counter.statements-mark,2,'after the TTL the inventory is read again');
  dropGateReuse(w.env);mark=w.counter.statements;
  await readPersonSchema(w.env);
  assert.equal(w.counter.statements-mark,2,'after a drop the inventory is read again');
  assert.equal(scope.stats.drops>=1,true);
 }
}
async function inner0(w){return w.env.DB.prepare('SELECT (SELECT mode FROM canonical_person_authority WHERE id=1) AS mode,(SELECT generation FROM canonical_person_authority WHERE id=1) AS generation,(SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT ok FROM canonical_person_cas WHERE id=1) AS fence').first();}

// 14. AIR-916: the Person plan reads the revision, the stored row and the role-collision probe in ONE statement and keeps the same answers (absent, create, role collision).
{
 const w=world(null);
 const input=(over={})=>({id:'person:director/1',at:T,person:{roleId:'director/1',contractVersion:1,externalIds:[],aliases:[]},...over});
 let before=w.counter.statements;
 assert.deepEqual(await planPersonMutation(w.env,input({mode:'existing'})),{absent:true,noop:false,action:'none',revision:0,externalIds:[],aliases:[]});
 assert.equal(w.counter.statements-before,1,'an absent Person of a mode existing unit costs one read');
 before=w.counter.statements;
 const create=await planPersonMutation(w.env,input());
 assert.deepEqual([create.absent,create.action,create.revision],[false,'create',0]);
 assert.equal(w.counter.statements-before,1,'a create plan with no trusted id costs one read');
 sqlite(w.file,"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:director/9','director/1',1,'"+T+"')");
 await assert.rejects(()=>planPersonMutation(w.env,input()),error=>error.code==='person_role_collision');
}

// 15. AIR-916: the consumers that pin state on the exact schema version keep calling the exact `readAuthority` (never the scoped capability path), and pass an operation scope that is warm when they read.
for(const file of ['src/film-localization-repair.js','src/film-search-backfill.js']){
 const text=fs.readFileSync(file,'utf8');
 const body=/async function readPins\(env\)\{([\s\S]*?)\n\}/.exec(text)?.[1]||'';
 assert.match(body,/await readAuthority\(env\)/,file+': readPins reads the exact authority');
 assert.doesNotMatch(body,/readRouteGate|readWriterGate/,file+': readPins never uses the scoped capability path');
 assert.match(text,/gateReuse:createGateReuse\(\)/,file+': its operation runs inside a gate scope');
}

void gateReads;
console.log('film-person gate reuse: OK');
