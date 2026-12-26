// AIR-993: a Monitor source that could not be read is read once more before it is judged; a readable source is read once.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

let waited=0;
const context=vm.createContext({console,Date,Math,JSON,Promise,Object,String,Number,Array,Set,Map,Error,setTimeout:(done,ms)=>{waited=ms;done();}});
vm.runInContext(fs.readFileSync('src/monitor.js','utf8'),context);
const reads={ratings:0,letterboxd:0};
context.RatingsOrchestration={async readModel(){if(++reads.ratings===1)throw new Error('D1 DB is overloaded');return {mode:'cloudflare',health:'healthy'};}};
context.LetterboxdSync={async readModel(){reads.letterboxd++;return {mode:'cloudflare',health:'unreadable'};}};
context.loadJSON=async()=>null;
const facts=await vm.runInContext('Monitor',context).collect({DB:{}},Date.parse('2026-12-26T18:08:00Z'),null,{rereadMs:5000});
assert.equal(reads.ratings,2);
assert.equal(facts.ratings.health,'healthy','the second read is the judged one');
assert.equal(reads.letterboxd,2,'still unreadable: read exactly twice');
assert.equal(facts.letterboxd.health,'unreadable');
assert.equal(waited,5000);
// The other unreadable shapes are read again too; a deliberate state is not, and a caller without `rereadMs` reads once.
const count=async(extra,options)=>{let posters=0;context.CanonicalPosterRead={async canonicalPosterCoverage(){posters++;return {coverage:{complete:false,problems:extra}};}};
 await vm.runInContext('Monitor',context).collect({DB:{}},Date.parse('2026-12-26T18:08:00Z'),null,options);return posters;};
assert.equal(await count(['storage_unavailable'],{rereadMs:5000}),2);
assert.equal(await count(['facts_unreadable'],{rereadMs:5000}),2);
assert.equal(await count(['schema_missing'],{rereadMs:5000}),1);
assert.equal(await count(['storage_unavailable']),1);
console.log('monitor-reread-unreadable: ok');
