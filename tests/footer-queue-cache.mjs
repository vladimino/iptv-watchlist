// AIR-993: the footer reuses one computed queue census per database for five minutes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const source=fs.readFileSync('src/enrichment.js','utf8'),from=source.indexOf('const FOOTER_QUEUE_TTL_MS'),to=source.indexOf('async function footerQueueLoad');
const read=new Function(source.slice(from,to)+'return footerQueueFacts;')();
let calls=0,fail=false;
const reader={footerFacts:async()=>{if(fail)throw new Error('unread');return {status:{pendingCount:++calls},slices:{}};}},env={DB:{}};
assert.equal((await read(env,reader,1000)).status.pendingCount,1);
(await read(env,reader,2000)).status.pendingCount=99;
assert.equal((await read(env,reader,1000+299999)).status.pendingCount,1,'reused, and a caller cannot change the kept answer');
assert.equal((await read(env,reader,1000+300000)).status.pendingCount,2,'read again after five minutes');
assert.equal((await read({DB:{}},reader,2000)).status.pendingCount,3,'per database');
fail=true;
await assert.rejects(read(env,reader,10_000_000),/unread/);
fail=false;
assert.equal((await read(env,reader,10_000_001)).status.pendingCount,4,'a failed read is not kept');
console.log('footer queue cache: ok');
