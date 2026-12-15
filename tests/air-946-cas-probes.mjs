// AIR-946 O3b. The catalog post-read fence reads the marker rows only. A positive universal capability and a present receipt operation-key column are reused inside an existing gateReuse; the control flag is read fresh. No production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createGateReuse,readServedMarker} from '../src/film-person-authority.js';
import {readUniversal} from '../src/catalog-enrichment-store.js';
import {listReceipts} from '../src/canonical-receipts.js';
import {fenced} from '../src/canonical-mutations.js';

const openRow={marker_rows:1,mode:'d1',cutover:'open',generation:4,fence_rows:1,fence_ok:1,baseline_rows:1,baseline_state:'verified',baseline_reference:'r'};
function binding(answer){
 const seen=[];
 const db={prepare(sql){seen.push(sql);return {bind(){return this;},async first(){return answer(sql);},async all(){return {results:[]};}};}};
 return {db,seen};
}

const marker=binding(()=>openRow);
const served=await readServedMarker({DB:marker.db});
assert.deepEqual(await readServedMarker({FILM_PERSON_DB_OPTIONAL:'standin'}),{state:'legacy',r2Allowed:true,open:false,held:false,generation:0,version:null,baseline:null});
const missing=binding(()=>{const error=new Error('no such table: film_person_authority');throw error;});
await assert.rejects(readServedMarker({DB:missing.db}),error=>error.code==='film_person_unavailable');
assert.equal(served.state,'open');
assert.equal(served.generation,4);
assert.equal(served.version,null);
assert.equal(marker.seen.length,1);
assert.doesNotMatch(marker.seen[0],/sqlite_master|schema_contract/);
const held=binding(()=>({...openRow,cutover:'held',generation:5}));
assert.equal((await readServedMarker({DB:held.db})).state,'held');
const broken=binding(()=>{throw new Error('no such table: film_person_authority');});
await assert.rejects(readServedMarker({DB:broken.db}),error=>error.code==='film_person_unavailable');

const reader=fs.readFileSync('src/canonical-catalog-reader.js','utf8');
assert.equal(reader.match(/const again=await readServedMarker\(env\)/g).length,7);
assert.doesNotMatch(reader,/const again=await readAuthority\(env\)/);

let enabled=1;
function universalEnv(){
 const probe=binding(sql=>{
  if(sql.includes('pragma_table_info'))return {flag:1,catchup:1,trigger:1,kind:1};
  if(sql.includes('FROM catalog_enrichment_control'))return {state:'active',universal_enabled:enabled};
  throw new Error(sql);
 });
 return {env:{DB:probe.db,gateReuse:createGateReuse()},seen:probe.seen};
}
const first=universalEnv();
assert.equal((await readUniversal(first.env)).enabled,true);
enabled=0;
assert.equal((await readUniversal(first.env)).enabled,false,'the flag is read again');
assert.equal(first.seen.filter(sql=>sql.includes('pragma_table_info')).length,1);
assert.equal(first.seen.filter(sql=>sql.includes('FROM catalog_enrichment_control')).length,2);
const fresh=binding(sql=>{
 if(sql.includes('pragma_table_info'))return {flag:1,catchup:1,trigger:1,kind:1};
 return {state:'active',universal_enabled:1};
});
await readUniversal({DB:fresh.db});
await readUniversal({DB:fresh.db});
assert.equal(fresh.seen.filter(sql=>sql.includes('pragma_table_info')).length,2,'without a scope every probe runs');

let master=0;
const receipts=binding(sql=>{if(sql.includes('sqlite_master'))master++;return {n:1};});
const env={DB:receipts.db,gateReuse:createGateReuse()};
await listReceipts(env);
await listReceipts(env);
assert.equal(master,1);

const scope=fenced.scopeConditions(fenced.schemaScopeOf({tables:['film'],objects:[['table','film','film','CREATE TABLE film (id TEXT)']]}));
assert.match(scope[1][0],/json_each\(\?\) j JOIN sqlite_master/);
assert.equal(fs.readFileSync('src/schema-scope.js','utf8').includes("not imported by the Worker bundle"),true);
console.log('air-946-cas-probes: ok');
