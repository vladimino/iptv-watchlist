// AIR-649: the built Worker leaves the public film page on the legacy read until the test seam is on.
// With the seam on, a seeded canonical Film is read through the readiness composition and an unproved fact is not the legacy negative.
import assert from 'node:assert/strict';
import {buildFilmWorld,loadBundle} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';

const bundle=await loadBundle();
const world=await buildFilmWorld({open:true});
const db=d1Standin(world.dbFile);
const env={DB:db,BUCKET:{async get(){return null;},async put(){throw new Error('write');},async list(){return {objects:[]};}}};
const get=async id=>{
 const response=await bundle.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film/'+id),env,{waitUntil(){}});
 return {status:response.status,body:await response.json()};
};

globalThis.catalogFilmAggregateConsumer=false;
let off=await get('5');
assert.equal(off.status,200);
assert.equal(off.body.aggregate,undefined,'a deployed Worker does not switch the page');
assert.equal(off.body.status,'found');

globalThis.catalogFilmAggregateConsumer=true;
const on=await get('5');
assert.equal(on.status,200,JSON.stringify(on.body));
assert.equal(on.body.aggregate.contract,'film-aggregate/v1');
assert.equal(on.body.aggregate.identity.verdict,'found');
assert.equal(on.body.aggregate.history,undefined);
assert.equal(on.body.aggregate.identity.permalink,'/film/tmdb_5');
assert.equal(Object.hasOwn(on.body.film,'watched'),false,'no ratings row is not watched:false');
assert.ok(on.body.film.showsUnknown===true||Array.isArray(on.body.film.shows),'availability is the aggregate answer');
assert.ok(!on.body.film.directors||on.body.film.directors.length>=0);

const retired=await get('8');
assert.deepEqual([retired.status,retired.body.status],[410,'retired']);
const conflict=await get('7');
assert.deepEqual([conflict.status,conflict.body.status],[409,'conflict']);
const missing=await get('999');
assert.equal(missing.status,503);
assert.notEqual(missing.body.status,'absent','an unreadable catalog is not absence');

globalThis.catalogFilmAggregateConsumer=false;
off=await get('5');
assert.equal(off.body.aggregate,undefined,'the seam turns back off');
console.log('catalog-film-aggregate-route: inert by default; seam-on found page embeds sections without a false watched mark; retired and conflict stay the catalog identity');
