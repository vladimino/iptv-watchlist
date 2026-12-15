// AIR-937 / AIR-948: the production Finds row count, forced GC, and the serialized-byte and heap comparison.
// This file is wholly non-functional. It does not reproduce a Worker isolate OOM.
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {prove} from './catalog-available-field-bytes-lib.mjs';

if(typeof global.gc!=='function'){
 const child=spawnSync(process.execPath,['--expose-gc',process.argv[1]],{stdio:'inherit'});
 process.exit(child.status??1);
}
const films=await prove(14653,{measure:true});
assert.ok(films>0);
console.log('catalog-available-field-bytes production films '+films);
const bounded=await prove(14653,{measure:true,bounded:true});
assert.ok(bounded>0);
console.log('catalog-available-field-bytes production bounded films '+bounded);
