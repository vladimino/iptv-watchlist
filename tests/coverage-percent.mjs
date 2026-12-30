import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto,console,encodeURIComponent,decodeURIComponent});
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);

const examples=[[2257,2260,99.9],[1829,1832,99.8],[2234,2239,99.8],[9999,10000,99.9],[2260,2260,100]];
for(const [current,total,expected] of examples){
 assert.equal(context.coveragePercent(current,total),expected,`${current}/${total}`);
 assert.equal(context.coveragePercent(current,total)===100,current===total,`${current}/${total}`);
}
assert.equal(context.coveragePercent(0,0),100,'an empty denominator keeps the historical 100');
assert.equal(context.coveragePercent(1,0),100,'a zero denominator stays 100 rather than becoming a ratio');
assert.equal(context.coveragePercent(0,5),0);
assert.equal(context.coveragePercent(199,200),99.5);
assert.notEqual(context.coveragePercent(199,200),100);

console.log('coverage percent: tenths, incomplete values stay below 100, and an empty denominator remains 100');
