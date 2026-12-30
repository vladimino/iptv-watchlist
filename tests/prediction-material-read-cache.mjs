// AIR-1311: page reads keep the outcome of the material-change pass for a minute per database; writes, denials and the revision are always read; a failed pass is not kept.
import assert from 'node:assert/strict';
import {canonicalRecoveryProvider,MATERIAL_READ_TTL_MS} from '../src/film-prediction-runtime.js';

let passes=0,revision=1,fail=false,differing=[{film_id:'a',version_id:'v1',field:'year',stored:'x',current:'y'}];
const db={prepare:sql=>({bind:()=>({all:async()=>{
 if(sql.startsWith('SELECT revision'))return {results:[{revision}]};
 if(sql.includes('value_digest AS current')){passes++;if(fail)throw new Error('D1_ERROR: overloaded');return {results:differing};}
 return {results:[]};
}})})};
const read=(nowMs,materialTtlMs=MATERIAL_READ_TTL_MS)=>canonicalRecoveryProvider(db,{nowMs,materialTtlMs});

fail=true;await assert.rejects(read(1000));fail=false;
assert.deepEqual((await read(1000)).staleVersions(),['a|v1']);assert.equal(passes,2,'a failed pass is not kept');
differing=[];revision=2;
const kept=await read(1000+MATERIAL_READ_TTL_MS-1);
assert.deepEqual(kept.staleVersions(),['a|v1']);assert.equal(passes,2);assert.equal(kept.revision,'recovery:2','the revision is always read');
assert.deepEqual((await read(1000+MATERIAL_READ_TTL_MS)).staleVersions(),[],'read again after a minute');assert.equal(passes,3);
differing=[{film_id:'b',version_id:'v2',field:'year',stored:'x',current:'y'}];
assert.deepEqual((await canonicalRecoveryProvider(db,{nowMs:1000+MATERIAL_READ_TTL_MS+1})).staleVersions(),['b|v2'],'without the option (runner start and submit) nothing is reused');
console.log('prediction-material-read-cache: ok');
