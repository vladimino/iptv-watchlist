import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903. After the title-witness UNION ALL of current discovery_admission rows, routeRead
// closes with readFenceState (discovery_authority ⋈ discovery_transfer), not MARKER_SQL
// sibling LIMIT 1 probes. A refused sibling inventory after a successful snapshot must not
// wrap it as discovery_unavailable. Title-witness stays one UNION ALL. Offline sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as Authority from '../src/discovery-authority.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';

const source=fs.readFileSync('src/worker.js','utf8');
const copyStart=source.indexOf('async function catalogGenerationCopy');
const copyEnd=source.indexOf('\nasync function',copyStart+1);
const copySrc=source.slice(copyStart,copyEnd);
assert.equal(/DiscoveryAuthority\.readAuthority/.test(copySrc),false,'catalogGenerationCopy does not spend a second Discovery pin before routeRead');
assert.match(copySrc,/if\(routed\.handled\)return routed\.value/);

const authority=fs.readFileSync('src/discovery-authority.js','utf8');
assert.match(authority,/const closedGate=await readFenceState\(env\)/);
assert.match(authority,/FROM discovery_authority a JOIN discovery_transfer t ON t.id=1 WHERE a.id=1/);

const listed=source.match(/const AVAILABLE_CATALOG_FIELDS=(\[[^\]]+\])/);
assert.ok(listed,'Finds names its catalog fields');
const fields=JSON.parse(listed[1].replaceAll("'",'"'));
const SIBLING=/SELECT 1 FROM discovery_\w+ LIMIT 1/;
const FENCE=/FROM discovery_authority a JOIN discovery_transfer t ON t\.id=1/;
const UNION=text=>text.includes('UNION ALL')&&text.includes('discovery_admission')&&text.includes("state='current'");

const world=await flowWorld({films:4,extra:()=>({overview:'A story',synopsis:'A synopsis'})});
const readOptions={fields,onlyTmdbIds:['1'],titleWitness:true,project:film=>film};

const order=[];
const previous=world.hooks.query;
world.hooks.query=text=>{
 order.push(text);
 if(previous)return previous(text);
};
const ok=await Authority.routeRead(world.env,'epg/discovered-films.json',readOptions);
assert.equal(ok.handled,true);
assert.ok(Object.keys(ok.value).length>=2,'airing rows and title-witness rows are both present');
const unionAt=order.findIndex(UNION);
assert.ok(unionAt>=0,'the catalog snapshot is the title-witness UNION ALL');
assert.ok(order.slice(0,unionAt).some(text=>SIBLING.test(text)),'the opening pin still uses MARKER_SQL sibling probes');
const after=order.slice(unionAt+1);
assert.equal(after.some(text=>SIBLING.test(text)),false,'the closing pin does not inventory Discovery siblings');
assert.ok(after.some(text=>FENCE.test(text)),'the closing pin is the authority ⋈ transfer fence SELECT');

let catalogDone=false,siblingAfter=0;
world.hooks.query=text=>{
 if(UNION(text))catalogDone=true;
 if(catalogDone&&SIBLING.test(text)){
  siblingAfter++;
  throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');
 }
 if(previous)return previous(text);
};
const survived=await Authority.routeRead(world.env,'epg/discovered-films.json',readOptions);
assert.equal(survived.handled,true,'a refused sibling inventory after the snapshot does not drop the catalog');
assert.equal(survived.value.tmdb_1.title,ok.value.tmdb_1.title);
assert.equal(siblingAfter,0,'close never issues MARKER_SQL after the UNION ALL');

world.hooks.query=text=>{
 if(UNION(text))sql(world.file,'UPDATE discovery_transfer SET batches=batches+1 WHERE id=1');
 if(previous)return previous(text);
};
await assert.rejects(
 ()=>Authority.routeRead(world.env,'epg/discovered-films.json',readOptions),
 error=>error.code==='discovery_fence',
 'a transfer-epoch move during the snapshot still refuses'
);
world.hooks.query=previous;

console.log('catalog-available-close-fence ok');
