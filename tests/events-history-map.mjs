import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-793: the offline measurement CLI (scripts/events-history-map.mjs). Aggregates only, read-only, no write command. Offline: a temporary directory and a fake R2 client.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {main,dirSource,r2Source} from '../scripts/events-history-map.mjs';
import {keyOf,legacy} from './event-history-import-lib.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'events-history-map-'));
const at=minute=>new Date(Date.UTC(2026,10,1,10,minute)).toISOString();
const write=body=>fs.writeFileSync(path.join(root,keyOf(body.id,body.at).slice('events/items/'.length)),JSON.stringify(body));
write(legacy('secret-id-1','watchlist',at(1),{outcome:'ok',added:[{id:'lid-secret',title:'Secret title',year:2000}]}));
write(legacy('secret-id-2','ratings',at(2),{details:{added:[{id:'lid2',title:'T',year:1,rating:3}]}}));
write(legacy('secret-id-3','epg',at(3),{films:1}));
fs.writeFileSync(path.join(root,'0000000000001-broken.json'),'{not json');
let printed='';
const report=await main(['map','--dir',root],{out:text=>{printed+=text+'\n';}});
assert.equal(report.objects,4);assert.equal(report.mapped,3);assert.deepEqual(report.exceptions,{invalid_json:1});assert.equal(report.stats.maxRefs,1);assert.equal(report.stats.maxSources,0);
const json=JSON.parse(printed);
assert.equal(json.tool,'events-history-import/1');assert.equal(json.mapping,1);
for(const secret of ['secret-id','lid-secret','Secret title','broken','events/items'])assert.ok(!printed.includes(secret),'aggregates only: the output never contains '+secret);
let version='';await main(['version'],{out:text=>{version=text;}});assert.deepEqual(JSON.parse(version),{tool:'events-history-import/1',mapping:1});
for(const bad of [['apply'],['import','--r2'],['map'],['map','--dir','/nonexistent-dir-for-test']])await assert.rejects(()=>main(bad,{out:()=>{}}),/usage|--dir|needs/,'no write command exists: '+bad.join(' '));
// The R2 adapter: a 412 is a changed object, a missing object is gone, a client error is not swallowed, a listing continues by its cursor.
const calls=[];
const client={
 async list(cursor,prefix){calls.push(['list',cursor,prefix]);return cursor===null?{objects:[{key:'events/items/a.json',etag:'e1',size:3,lastModified:'x'}],truncated:true,nextCursor:'c1'}:{objects:[],truncated:false,nextCursor:null};},
 async get(key,{ifMatch}){calls.push(['get',key,ifMatch]);if(key.endsWith('gone.json'))return null;if(key.endsWith('moved.json'))throw Object.assign(new Error('x'),{kind:'source_changed'});if(key.endsWith('boom.json'))throw new Error('network');return {key,etag:'e1',size:3,body:new Response('abc').body};},
};
const source=r2Source(client);
assert.deepEqual(await source.list({cursor:null}),{objects:[{key:'events/items/a.json',etag:'e1',size:3,uploaded:'x'}],next:'c1'});
assert.deepEqual(await source.list({cursor:'c1'}),{objects:[],next:null});
assert.deepEqual(calls.filter(call=>call[0]==='list').map(call=>call[2]),['events/items/','events/items/'],'the prefix is always events/items/');
assert.equal((await source.get('events/items/gone.json',{ifMatch:'e'})).status,404);
assert.equal((await source.get('events/items/moved.json',{ifMatch:'e'})).status,412);
await assert.rejects(()=>source.get('events/items/boom.json',{ifMatch:'e'}),/network/);
const ok=await source.get('events/items/a.json',{ifMatch:'e1'});assert.equal(ok.status,200);assert.equal(new TextDecoder().decode(ok.body),'abc');assert.equal(calls.at(-1)[2],'e1','reads are conditional');
assert.equal((await dirSource(root).list({cursor:null})).objects.length,4);
fs.rmSync(root,{recursive:true,force:true});
console.log('events history map ok');
