// AIR-946 O3b. The catalog post-read fence reads the marker rows only. A present receipt operation-key column is reused inside an existing gateReuse. No production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createGateReuse,readServedMarker} from '../src/film-person-authority.js';
import {listReceipts} from '../src/canonical-receipts.js';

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

let master=0;
const receipts=binding(sql=>{if(sql.includes('sqlite_master'))master++;return {n:1};});
const env={DB:receipts.db,gateReuse:createGateReuse()};
await listReceipts(env);
await listReceipts(env);
assert.equal(master,1);

console.log('air-946-cas-probes: ok');
