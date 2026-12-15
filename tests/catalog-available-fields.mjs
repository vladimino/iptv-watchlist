// AIR-937: the D1 Finds catalog read names the fields the route uses, so discovery_admission is not returned as full payload_json.
// The published path takes shows from the programme. A fat unused field stays in the stored payload and is absent from the projected film.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as Authority from '../src/discovery-authority.js';
import {flowWorld} from './prediction-d1-flow-lib.mjs';

const source=fs.readFileSync('src/worker.js','utf8');
const listed=source.match(/const AVAILABLE_CATALOG_FIELDS=(\[[^\]]+\])/);
assert.ok(listed,'Finds names its catalog fields');
const fields=JSON.parse(listed[1].replaceAll("'",'"'));
assert.equal(fields.length,16);
assert.ok(!fields.includes('shows'),'show history is not a selected column on the published path');
assert.match(source,/completedOnly\?\{fields:AVAILABLE_CATALOG_FIELDS,wideFields:AVAILABLE_WIDE_FIELDS,wideTmdbIds\}:\{\}/);

const world=await flowWorld({films:4,extra:()=>({overview:'A story',shows:[{start:1,channelId:'c',channel:'C'}],discoveredAt:'CANARY-UNUSED',synopsis:'A synopsis'})});
const statements=[];
const previous=world.hooks.query;
world.hooks.query=text=>{statements.push(text);if(previous)previous(text);};
const full=await Authority.routeRead(world.env,'epg/discovered-films.json');
const projected=await Authority.routeRead(world.env,'epg/discovered-films.json',{fields,project:film=>film});
assert.equal(full.handled,true);
assert.equal(projected.handled,true);
const fat=Object.values(full.value)[0];
const slim=Object.values(projected.value)[0];
assert.equal(fat.discoveredAt,'CANARY-UNUSED');
assert.equal(slim.discoveredAt,undefined);
assert.ok(Array.isArray(fat.shows)&&fat.shows.length===1);
assert.equal(slim.shows,undefined);
assert.equal(slim.overview,'A story');
assert.equal(slim.synopsis,'A synopsis');
const narrow=await Authority.routeRead(world.env,'epg/discovered-films.json',{fields,wideFields:['overview','synopsis'],wideTmdbIds:['1'],project:film=>film});
const narrowed=Object.values(narrow.value);
const kept=narrowed.find(film=>String(film.tmdbId)==='1');
const dropped=narrowed.find(film=>String(film.tmdbId)!=='1');
assert.equal(kept.overview,'A story');
assert.equal(dropped.overview,undefined);
assert.equal(dropped.title,full.value[dropped.id].title);
assert.equal(dropped.canonicalIdentity,full.value[dropped.id].canonicalIdentity);
const many=[...Array(8001).keys()].map(n=>String(n+1));
const opened=await Authority.routeRead(world.env,'epg/discovered-films.json',{fields,wideFields:['overview'],wideTmdbIds:many,project:film=>film});
assert.equal(Object.values(opened.value).every(film=>film.overview==='A story'),true,'above 8000 candidates the wide gate stays open and every named field is still extracted');
assert.equal(slim.canonicalIdentity,fat.canonicalIdentity);
assert.equal(String(slim.tmdbId),String(fat.tmdbId));
const catalogSql=statements.filter(text=>text.includes('FROM discovery_admission')&&text.includes("state='current'"));
assert.ok(catalogSql.some(text=>text.includes('payload_json')&&!text.includes('json_extract')));
assert.ok(catalogSql.some(text=>text.includes('json_extract')&&!text.includes('SELECT film_id, payload_json')));
console.log('catalog-available-fields ok');
