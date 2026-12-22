import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-937: narrowed Finds metadata matches a full admission-id metadata read on the real canonical reader.
// An airing admission is keyed by a legacy lid that no longer resolves. A different non-airing admission resolves to the current TMDB claim, poster and Letterboxd link.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-finds-meta-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const file=path.join(root,'meta.sqlite');
sqlite(file,names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const T='2026-12-15T10:00:00.000Z';
sqlite(file,`
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;
UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;
UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES
 ('film:heat',1,'tmdb:7','Heat','${T}'),
 ('film:eight',1,'tmdb:8','Eight','${T}');
INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES
 ('film:heat',1,1995,170,NULL,'https://image.example/heat.jpg','https://letterboxd.com/film/heat-1995/','[]',NULL,'{}',NULL,NULL,'${T}'),
 ('film:eight',1,2001,100,NULL,'https://image.example/eight.jpg','https://letterboxd.com/film/eight/','[]',NULL,'{}',NULL,NULL,'${T}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES
 ('film:heat','tmdb','7',1,0,NULL),
 ('film:heat','letterboxd','other-lid',1,0,NULL),
 ('film:eight','tmdb','8',1,0,NULL),
 ('film:eight','letterboxd','clash-lid',1,0,NULL),
 ('film:heat','letterboxd','clash-lid',0,1,NULL);
`);
const statements=[],hooks={query:null};
const db=d1Standin(file,{onQuery(text){statements.push(text);if(hooks.query)hooks.query(text);}});
const G1='22222222-2222-4222-8222-222222222222';
const now=Date.now(),hour=3600000;
const show=start=>({channelId:'c1',channel:'One',start,end:start+hour});
const prediction={predictedRating:4.5,probability4Plus:.74,confidence:'high',matchSignals:[],mainRisk:null,moodLabels:[],tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1};
const fingerprint={fingerprintHash:'f',plotMechanics:['investigation'],moodLabels:[],execution:{payoff:'strong',pacing:'unknown'}};
const current=()=>({prediction,fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint});
const film=(id,tmdbId,shows,extra={})=>({id,tmdbId:String(tmdbId),canonicalIdentity:'tmdb:'+tmdbId,title:'Film '+id,original:'Heat',year:1995,runtime:100,genres:['Драма'],poster:null,url:'https://www.themoviedb.org/movie/'+tmdbId,shows,showsProgrammeRunId:G1,...extra});
const records=new Map();const puts=[];
const bucket={
 async get(key){return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key)),text:async()=>JSON.stringify(records.get(key)),size:JSON.stringify(records.get(key)).length}:null;},
 async put(key,value){puts.push(key);records.set(key,JSON.parse(value));},
 async list(){return {objects:[],truncated:false};}
};
const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},fetch:async()=>new Response('unexpected',{status:599})});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),ctx);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),ctx);
vm.runInContext(catalogReaderScope(ctx),ctx);
for(const src of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(src,'utf8').replace('export default','globalThis.worker='),ctx);
installViewIndexFixture(ctx);
vm.runInContext(`{
 const key='enrichment/view-index.json',strip=['prediction','fingerprint','fingerprintHash','impactFeatures','moodFacet'];
 const read=async env=>{const object=await env.BUCKET.get(key);return object?object.json():{};};
 derivedViewIndex=async function(env,options){
  const index=await read(env);
  if(!options?.ratingsOnly)return index;
  const out={};
  for(const [id,item] of Object.entries(index)){const rest={};for(const [k,v] of Object.entries(item))if(!strip.includes(k))rest[k]=v;if(Object.keys(rest).length)out[id]=rest;}
  return out;
 };
 const next=findsCatalogMetadata;
 findsCatalogMetadata=async function(env,catalog,programme,watchlist,index,airing){
  if(env&&env.findsMetadataPrior===true)return catalogMetadataRead(env,catalogBridgeIds({catalog,programme,watchlist,index}));
  return next(env,catalog,programme,watchlist,index,airing);
 };
}`,ctx);
ctx.PredictionViewRead={
 async select(){
  return {
   async read(keys){
    const index=records.get('enrichment/view-index.json')||{};
    const byKey={};
    const filmIdOf=key=>key==='legacy-lid'||key==='tmdb_70'?(records.get('legacy-film-id')||(key==='legacy-lid'?'film:heat':'film:'+key)):key==='tmdb_7'||key==='other-lid'?'film:heat':key==='tmdb_8'?'film:eight':key==='other-beta'?'film:other-beta':'film:'+key;
    for(const key of keys){
     const filmId=filmIdOf(key);
     if(index[key])byKey[key]={state:'present',filmId,entry:index[key]};
     else if(key==='tmdb_7'||key==='tmdb_70')byKey[key]={state:'absent',filmId};
     else byKey[key]={state:'absent',filmId:null};
    }
    return {byKey};
   },
   async recovery(){return {ready:true,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false};},
   async still(){}
  };
 }
};
const worker=ctx.worker;
const profileKey=vm.runInContext('profileKey',ctx);
const titleKey=vm.runInContext('findsTitleKey',ctx)('Heat');
const entries=[{title:titleKey,year:1995}];
const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(entries)));
const contentSha256=[...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
const builtAt=new Date(now).toISOString();
records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
records.set('programme.json',{runId:G1,updatedAt:builtAt,films:[],catalogFilms:[{id:'legacy-lid',tmdbId:'7',shows:[show(now-hour)]},{id:'tmdb_8',tmdbId:'8',shows:[show(now-hour)]}]});
records.set('epg/generations/'+G1+'/programme.json',records.get('programme.json'));
records.set('watchlist.json',{updatedAt:builtAt,films:[]});
records.set('epg/discovered-films.json',{
 'legacy-lid':film('legacy-lid',7,[show(now-hour)]),
 'other-lid':film('other-lid',7,[],{original:'Heat',aliases:['heat alias']}),
 'namesake':film('namesake',9,[],{original:'Heat',year:1990,tmdbId:'9',canonicalIdentity:'tmdb:9'}),
 'tmdb_8':film('tmdb_8',8,[show(now-hour)],{original:'Eight',year:2001})
});
records.set('epg/generations/'+G1+'/discovered-films.json',records.get('epg/discovered-films.json'));
records.set(profileKey,{version:1,profileHash:'p1'});
records.set('enrichment/view-index.json',{'legacy-lid':current(),tmdb_8:current(),'clash-lid':{...current(),watched:true}});
records.set('letterboxd/display-exclusion.json',{schemaVersion:1,kind:'letterboxd_display_exclusion',rule:'strict_original_exact_year_v2',normalization:'normTitle_v1',source:{type:'letterboxd_export',archiveSha256:'a'.repeat(64),exportedAt:'2026-12-01T00:00:00.000Z',baselinePlanSha256:'b'.repeat(64)},builtAt,counts:{entries:1},entries,contentSha256});
records.set('metadata.json',{});

const ask=async prior=>{
 statements.length=0;
 const response=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),{BUCKET:bucket,DB:db,findsMetadataPrior:prior},{waitUntil(){}});
 const body=await response.json();
 return {status:response.status,body,statements:[...statements],puts:[...puts]};
};
const comparable=body=>{const copy=structuredClone(body);delete copy.generatedAt;delete copy.window;return copy;};
const prior=await ask(true);
const next=await ask(false);
assert.equal(prior.status,200,JSON.stringify(prior.body).slice(0,400));
assert.equal(next.status,200,JSON.stringify(next.body).slice(0,400));
assert.deepEqual(comparable(next.body),comparable(prior.body));
const linked=next.body.films.find(film=>film.id==='legacy-lid');
assert.ok(linked,'the non-airing id that resolves to the airing TMDB keeps the film');
assert.equal(linked.poster,'https://image.example/heat.jpg');
assert.equal(linked.letterboxdUrl,undefined,'the conflicting lid is a veto, not a Letterboxd link');
assert.equal(linked.year,1995);
assert.equal(linked.original,'Heat');
assert.ok(next.body.films.some(film=>film.id==='tmdb_8'),'a blocked lid does not consume the other airing film');
assert.equal(next.body.films.find(film=>film.id==='tmdb_8').year,2001);
const catalog=records.get('epg/discovered-films.json');
delete catalog['other-lid'];
records.set('epg/discovered-films.json',catalog);
records.set('epg/generations/'+G1+'/discovered-films.json',catalog);
const missingPrior=await ask(true);
const missingNext=await ask(false);
assert.equal(missingPrior.status,200,JSON.stringify(missingPrior.body).slice(0,400));
assert.equal(missingNext.status,200,JSON.stringify(missingNext.body).slice(0,400));
assert.deepEqual(comparable(missingNext.body),comparable(missingPrior.body));
const unresolved=missingNext.body.films.find(film=>film.id==='legacy-lid');
assert.ok(unresolved,'an unresolved airing lid still offers the admission');
assert.equal(unresolved.poster,null,'a synthetic tmdb id is not requested, so the canonical poster stays absent');
assert.equal(unresolved.letterboxdUrl,undefined);
assert.equal(unresolved.year,1995);
assert.equal(unresolved.original,'Heat');
sqlite(file,`
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES
 ('film:alpha',1,'tmdb:70','Alpha','${T}'),
 ('film:other-beta',1,'tmdb:70','Beta','${T}');
INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES
 ('film:alpha',1,1995,170,NULL,'https://image.example/alpha.jpg','https://letterboxd.com/film/alpha/','[]',NULL,'{}',NULL,NULL,'${T}'),
 ('film:other-beta',1,1994,90,NULL,'https://image.example/beta.jpg',NULL,'[]',NULL,'{}',NULL,NULL,'${T}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES
 ('film:alpha','letterboxd','legacy-lid',1,0,NULL),
 ('film:alpha','tmdb','70',1,0,NULL),
 ('film:other-beta','tmdb','70',0,1,NULL);
`);
records.set('legacy-film-id','film:alpha');
const coCatalog={
 'legacy-lid':film('legacy-lid',70,[show(now-hour)]),
 'other-beta':film('other-beta',70,[],{original:'Beta',year:1994}),
 'tmdb_8':film('tmdb_8',8,[show(now-hour)],{original:'Eight',year:2001})
};
records.set('epg/discovered-films.json',coCatalog);
records.set('epg/generations/'+G1+'/discovered-films.json',coCatalog);
records.set('programme.json',{runId:G1,updatedAt:builtAt,films:[],catalogFilms:[{id:'legacy-lid',tmdbId:'70',shows:[show(now-hour)]},{id:'tmdb_8',tmdbId:'8',shows:[show(now-hour)]}]});
records.set('epg/generations/'+G1+'/programme.json',records.get('programme.json'));
records.set('enrichment/view-index.json',{'legacy-lid':current(),tmdb_8:current()});
const coPrior=await ask(true);
const coNext=await ask(false);
assert.equal(coPrior.status,200,JSON.stringify(coPrior.body).slice(0,400));
assert.equal(coNext.status,200,JSON.stringify(coNext.body).slice(0,400));
assert.deepEqual(comparable(coNext.body),comparable(coPrior.body));
const alpha=coNext.body.films.find(item=>item.id==='legacy-lid');
assert.equal(alpha.poster,'https://image.example/alpha.jpg','the poster follows the physical Film of the one identity resolution even when its TMDB verdict is blocked');
assert.equal(alpha.year,1995);
sqlite(file,"DELETE FROM film_external_id WHERE scheme='letterboxd' AND value='legacy-lid'");
records.delete('legacy-film-id');
const staleCatalog={
 'legacy-lid':film('legacy-lid',7,[show(now-hour)]),
 'other-lid':film('other-lid',9,[],{tmdbId:'9',canonicalIdentity:'tmdb:9'}),
 'tmdb_8':film('tmdb_8',8,[show(now-hour)],{original:'Eight',year:2001})
};
records.set('epg/discovered-films.json',staleCatalog);
records.set('epg/generations/'+G1+'/discovered-films.json',staleCatalog);
records.set('programme.json',{runId:G1,updatedAt:builtAt,films:[],catalogFilms:[{id:'legacy-lid',tmdbId:'7',shows:[show(now-hour)]},{id:'tmdb_8',tmdbId:'8',shows:[show(now-hour)]}]});
records.set('epg/generations/'+G1+'/programme.json',records.get('programme.json'));
const stalePrior=await ask(true);
const staleNext=await ask(false);
assert.equal(stalePrior.status,200,JSON.stringify(stalePrior.body).slice(0,400));
assert.equal(staleNext.status,200,JSON.stringify(staleNext.body).slice(0,400));
assert.deepEqual(comparable(staleNext.body),comparable(stalePrior.body));
assert.equal(staleNext.body.films.find(item=>item.id==='legacy-lid').poster,'https://image.example/heat.jpg','a stale stored TMDB still resolves through the airing claim');
sqlite(file,"UPDATE film_person_authority SET cutover='held', generation=generation+1 WHERE id=1");
const held=await ask(false);
assert.equal(held.status,503);
assert.equal(held.statements.some(text=>text.includes('lid.film_id=tmdb.film_id')),false,'a held marker refuses before the claim lookup');
const standin=await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/available'),{BUCKET:bucket,FILM_PERSON_DB_OPTIONAL:'standin'},{waitUntil(){}});
assert.equal(standin.status,200,JSON.stringify(await standin.clone().json()).slice(0,300));
sqlite(file,"UPDATE film_person_authority SET cutover='open', generation=generation+1 WHERE id=1");
hooks.query=text=>{if(text.includes('lid.film_id=tmdb.film_id'))sqlite(file,"UPDATE film_person_authority SET cutover='held', generation=generation+1 WHERE id=1");};
const moved=await ask(false);
hooks.query=null;
sqlite(file,"UPDATE film_person_authority SET cutover='open', generation=generation+1 WHERE id=1");
assert.equal(moved.status,503);
assert.equal(moved.body.reason,'film_person_generation_moved');
vm.runInContext(`catalogMetadataFinish=async function(){const error=new Error('film_person_generation_moved');error.code='film_person_generation_moved';throw error;};`,ctx);
const closed=await ask(false);
assert.equal(closed.status,503);
assert.equal(closed.body.reason,'film_person_generation_moved');
assert.equal(closed.body.films,undefined);
assert.deepEqual(closed.puts,[]);
const metadataSql=next.statements.filter(text=>/FROM film |film_external_id|film_metadata/.test(text));
const identitySql=metadataSql.filter(text=>text.includes('SELECT f.id AS film_id FROM film f'));
const richSql=metadataSql.filter(text=>text.includes('original_title'));
assert.ok(identitySql.length>0,'non-airing admissions are identity witnesses');
assert.ok(richSql.length>0,'airing claims still load the rich row');
assert.deepEqual(next.puts,[]);
assert.deepEqual(prior.puts,[]);
console.log('catalog-available metadata parity: full and narrowed metadata answers match, including poster, link and the blocked lid');
