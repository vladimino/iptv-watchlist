import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-937: route equivalence of the published Finds read with and without named fields, on four admissions.
// The 14 653-admission heap and byte comparison is tests/catalog-available-field-bytes-production.mjs.
import assert from 'node:assert/strict';
import {prove} from './catalog-available-field-bytes-lib.mjs';

const films=await prove(4,{measure:false});
assert.ok(films>0);
const closed=await prove(6,{measure:false,bounded:true,conflict:true});
assert.ok(closed>0);
console.log('catalog-available-field-bytes core films '+films+' closed '+closed);
