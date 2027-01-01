// AIR-1263: the Film page and main page side of Collections: /api/collections/selection and /film, the Finds collection filter cut in the page statement
// through the built Worker, and the saved scenario keys. Offline scratch sqlite; no network or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as Store from '../src/collections-store.js';
import {loadBundle,buildScenario,Probe,TEAM,ADMIN_AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import {migrated,sql as rawSql} from './prediction-d1-flow-lib.mjs';
import * as PublishedEpg from '../src/published-epg.js';

const T='2026-12-01T00:00:00.000Z',CUT='pe.film_id IN (SELECT value FROM json_each(?))';
const bundle=await loadBundle(),probe=Probe(bundle);
await probe.jwt();
const owner=await probe.token();
const scenario=await buildScenario('d1',{byFilm:true}),file=scenario.dbFile,run=text=>d1Standin(file).sql(text);
run(STAGE_A_OPEN_SQL);
const bucket=new MemoryBucket();
for(const [key,item] of scenario.snapshot)bucket.objects.set(key,{text:item.text,customMetadata:{}});
for(const [id,tmdb,lid] of [['film:tmdb:42','42','lidFortyTwo'],['film:other','77',null]])
 run(`INSERT OR IGNORE INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${T}');INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${tmdb}',1,0);`
  +(lid?`INSERT OR IGNORE INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','letterboxd','${lid}',1,0);`:''));
const env={DB:d1Standin(file),BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin',MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER};
const pages=[],writes=[];
const call=async(path,{token=owner,fail}={})=>{
 const db=d1Standin(file),prepare=db.prepare.bind(db);
 db.prepare=text=>{
  if(fail&&fail.test(text))throw new Error('storage down');
  const page=/ AS k1,/.test(text);
  if(/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text))writes.push(text);
  const statement=prepare(text);
  if(page){const bind=statement.bind.bind(statement);statement.bind=(...values)=>{pages.push({text,values});return bind(...values);};}
  return statement;
 };
 const response=await bundle.worker.fetch(new Request(SITE+path,{headers:token?{'Cf-Access-Jwt-Assertion':token}:{}}),{...env,DB:db},{waitUntil(){}});
 return {status:response.status,body:await response.json().catch(()=>null)};
};

await Store.createCollection(env,{id:'collection:a',name:'Б-список'});
await Store.createCollection(env,{id:'collection:b',name:'А-список'});
await Store.createCollection(env,{id:'collection:empty',name:'Пустой'});
await Store.addManual(env,{collectionId:'collection:a',filmId:'film:tmdb:42',origin:'site'});
await Store.addManual(env,{collectionId:'collection:b',filmId:'film:other',origin:'site'});

// ---- the selection: names, and the typed ids of the chosen lists' members (OR) ----
{
 const none=(await call('/api/collections/selection')).body;
 assert.deepEqual(none.collections.map(item=>item.name),['А-список','Б-список','Пустой']);
 assert.deepEqual(none.ids,[]);
 const one=(await call('/api/collections/selection?collection=collection%3Aa')).body.ids.sort();
 assert.deepEqual(one,['film:tmdb:42','lidFortyTwo','tmdb_42']);
 const both=(await call('/api/collections/selection?collection=collection%3Aa&collection=collection%3Ab&collection=collection%3Agone')).body.ids;
 assert.ok(both.includes('tmdb_42')&&both.includes('tmdb_77'),'OR over the chosen lists; an unknown one adds nothing');
 assert.equal((await call('/api/collections/selection?collection=nonsense')).status,400);
 assert.equal((await call('/api/collections/selection',{token:null})).status,403,'owner only');
}
// ---- the facet: every list's members from one read, and the Finds of any list before the card limit ----
{
 const {facet,ids}=(await call('/api/collections/selection?facet=1')).body;
 assert.deepEqual(facet.members,{'collection:a':['film:tmdb:42'],'collection:b':['film:other'],'collection:empty':[]});
 assert.deepEqual([facet.aliases.tmdb_42,facet.aliases.lidFortyTwo,facet.aliases.tmdb_77,facet.aliases['film:other'],ids],['film:tmdb:42','film:tmdb:42','film:other','film:other',[]]);
 pages.length=0;
 const answer=await call('/api/catalog/available?facet=collections&collection=collection%3Aa');
 assert.deepEqual([answer.status,answer.body.capped],[200,false]);
 assert.ok(pages.length&&pages.every(item=>item.values.includes(JSON.stringify(['film:other','film:tmdb:42']))||item.values.includes(JSON.stringify(['film:tmdb:42','film:other']))),'the union of all lists, whatever is chosen');
 assert.ok(pages.every(item=>item.values.at(-1)===80),'the SQL cap, not the page of the block');
 assert.equal((await call('/api/catalog/available')).body.capped,undefined);
 pages.length=0;await call('/api/catalog/available?facet=collections&facetOffset=80');
 assert.ok(pages.length&&pages.every(item=>/LIMIT \? OFFSET \?/.test(item.text)&&item.values.at(-1)===80));
}
// ---- the Film page: every list with the Film's standing ----
{
 const film=async()=>(await call('/api/collections/film?filmId=film%3Atmdb%3A42')).body;
 const standing=async()=>Object.fromEntries((await film()).collections.map(item=>[item.id,item.state]));
 assert.deepEqual(await standing(),{'collection:a':'active','collection:b':'not_member','collection:empty':'not_member'});
 await Store.excludeLocal(env,{collectionId:'collection:a',filmId:'film:tmdb:42',origin:'site'});
 assert.equal((await standing())['collection:a'],'excluded_local');
 await Store.restoreLocal(env,{collectionId:'collection:a',filmId:'film:tmdb:42'});
 await Store.excludeGlobal(env,{filmId:'film:tmdb:42',origin:'site'});
 assert.equal((await film()).globallyExcluded,true);
 assert.deepEqual((await call('/api/collections/selection?collection=collection%3Aa')).body.ids,[]);
 await Store.restoreGlobal(env,{filmId:'film:tmdb:42'});
 assert.equal((await film()).globallyExcluded,false);
 assert.equal((await standing())['collection:a'],'active','lifting a global exclusion restores the membership');
 assert.equal((await call('/api/collections/film?filmId=film%3Anone')).status,404);
 assert.equal((await call('/api/collections/film?filmId=film%3Atmdb%3A42',{token:null})).status,403);
}
// ---- Finds: the route binds the members (canonical film.id) into the page statement, before its LIMIT ----
{
 writes.length=0;
 const page=async query=>{pages.length=0;const answer=await call('/api/catalog/available'+query);assert.equal(answer.status,200,JSON.stringify(answer.body));return pages.map(({text,values})=>({cut:text.includes(CUT)&&text.indexOf(CUT)<text.lastIndexOf('LIMIT ?'),values}));};
 const bound=async(query,members)=>{const read=await page(query);assert.ok(read.length&&read.every(item=>item.cut&&item.values.includes(JSON.stringify(members))),query+' '+JSON.stringify(read));};
 assert.ok((await page('')).every(item=>!item.cut),'no selection, no restriction');
 await bound('?collection=collection%3Aa',['film:tmdb:42']);
 await bound('?collection=collection%3Aa&collection=collection%3Ab&anticipated=0',['film:tmdb:42','film:other']);
 await bound('?collection=collection%3Aempty',[]);
 const refused=await call('/api/catalog/available?collection=collection%3Aa',{fail:/collection_recommendation/});
 assert.deepEqual([refused.status,refused.body.code],[503,'collections_unavailable'],'an unread membership is refused, never an unfiltered or empty page');
 assert.deepEqual(writes,[],'no GET wrote');
}
// ---- and the page statement cuts the Films before the LIMIT on real rows ----
{
 const dbFile=migrated(121),db=d1Standin(dbFile),now=Date.now(),hour=3600000,iso=new Date(now).toISOString(),G='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const sql=text=>rawSql(dbFile,text);
 sql(STAGE_A_OPEN_SQL);
 sql(`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${G}','published','${iso}','x','${iso}');
 UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${G}',generation=1,watchlist_generation=1;`);
 for(const n of [1,2,3]){
  const id='film:tmdb:'+(1000+n),rating=5-n*0.1;
  sql(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${iso}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${1000+n}',1,0);`
   +`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES ('tmdb_${1000+n}','pv/${n}','s','${iso}','{"predictedRating":${rating},"probability4Plus":0.8,"confidence":"high","stale":false}',${rating});`
   +`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason,canonical_film_id) VALUES ('${G}','tmdb_${1000+n}','c${n}',${now-hour},${now+hour},'One','discovery','slot','${id}');`);
 }
 const input={programmeRunId:G,generation:1,from:now-96*hour,to:now+24*hour,now,minRating:4,minProbability:.7,limit:1};
 const read=async extra=>(await PublishedEpg.readFindsPage({DB:db},{...input,...extra})).tmdbIds;
 assert.deepEqual(await read({}),['1001']);
 assert.deepEqual(await read({offset:1}),['1002'],'the next page of the same order');
 assert.deepEqual(await read({filmPredicate:{sql:CUT,params:[JSON.stringify(['film:tmdb:1003'])]}}),['1003'],'the lowest rated member takes the only place of the page');
}
// ---- saved scenarios keep the choice; other pages do not ----
{
 const context={URL,URLSearchParams,Intl};vm.createContext(context);
 vm.runInContext(fs.readFileSync(new URL('../src/filter-presets.js',import.meta.url),'utf8')+';globalThis.normalize=normalizePresetQuery;',context);
 assert.equal(context.normalize('collection=collection%3Ab&collection=collection%3Aa&collection=collection%3Ab&collection=x'),'collection=collection%3Aa&collection=collection%3Ab');
 assert.equal(context.normalize('page=guide&collection=collection%3Aa'),'page=guide');
}
console.log('collections-home-film: ok');
