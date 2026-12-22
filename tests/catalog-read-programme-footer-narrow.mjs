import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-993 (P1 503 incident, 2026-12-21): GET /api/programme and GET /api/enrichment/footer/status each read the WHOLE current catalog
// (`SELECT film_id, payload_json ... FROM discovery_admission WHERE state='current'`, ~15k rows, ~30 MB, ~320 ms, ~19 a minute), which
// kept D1 busy and the Worker near its memory limit while Finds/view answered d1_overloaded. Both now narrow the statement:
// the programme names the TMDB ids of its own catalog films, the footer names the few fields it keeps. The films they get are unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as Authority from '../src/discovery-authority.js';
import {flowWorld} from './prediction-d1-flow-lib.mjs';

const worker=fs.readFileSync('src/worker.js','utf8');
const enrichment=fs.readFileSync('src/enrichment.js','utf8');
assert.match(worker,/function programmeCatalogProjection[\s\S]{0,900}onlyTmdbIds:\[\.\.\.wanted\]/,'the programme read names its TMDB ids');
assert.match(enrichment,/loadJSON\(pinned,'epg\/discovered-films\.json',\{project:film=>footerFilmProjection\(film,!completedOnly\),fields:completedOnly\?FOOTER_FILM_FIELDS:\[\.\.\.FOOTER_FILM_FIELDS,'shows'\]\}\)/,'the footer names its fields');

const world=await flowWorld({films:5,extra:()=>({overview:'A story',shows:[{start:1,channelId:'c',channel:'C'}],discoveredAt:'CANARY-UNUSED'})});
const statements=[];
const previous=world.hooks.query;
world.hooks.query=text=>{statements.push(text);if(previous)previous(text);};
const whole=await Authority.routeRead(world.env,'epg/discovered-films.json');
const wanted=new Set(['1','3']);
const project=film=>film&&film.tmdbId!=null&&wanted.has(String(film.tmdbId))?film:undefined;
const before=Object.fromEntries(Object.entries(whole.value).map(([id,film])=>[id,project(film)]).filter(([,film])=>film!==undefined));
statements.length=0;
const narrow=await Authority.routeRead(world.env,'epg/discovered-films.json',{project,onlyTmdbIds:[...wanted]});
assert.deepEqual(narrow.value,before,'the programme gets exactly the films it kept before');
assert.equal(Object.keys(narrow.value).length,2);
const programmeSql=statements.filter(text=>text.includes('FROM discovery_admission')&&text.includes("state='current'"));
assert.ok(programmeSql.length>=1&&programmeSql.every(text=>/json_each/.test(text)),'the programme statement is limited to the named TMDB ids');

const footerFields=['id','tmdbId','canonicalIdentity','catalogOnly','genres','epgLastAiring','shows'];
statements.length=0;
const slim=await Authority.routeRead(world.env,'epg/discovered-films.json',{fields:footerFields,project:film=>film});
assert.equal(Object.keys(slim.value).length,Object.keys(whole.value).length,'every film is still returned');
for(const [id,film] of Object.entries(slim.value)){
 assert.equal(film.discoveredAt,undefined,'an unused field is not carried');
 assert.deepEqual(film.shows,whole.value[id].shows,'the kept show history is the stored one');
 assert.equal(film.canonicalIdentity,whole.value[id].canonicalIdentity);
}
const footerSql=statements.filter(text=>text.includes('FROM discovery_admission')&&text.includes("state='current'"));
assert.ok(footerSql.length>=1&&footerSql.every(text=>!/payload_json,\s*canonical_identity,\s*tmdb_id,\s*media_kind FROM/.test(text)),'the footer statement does not select the whole payload');
console.log('catalog-read-programme-footer-narrow: ok');
