import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-816 (ADR 0244 node D8a live switch): overlay of canonical film_metadata.poster onto Finds, programme,
// Watchlist and the Film page. Real migration chain, injected readCanonicalPosters. No production D1/R2, no TMDB.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Reader from '../src/canonical-catalog-reader.js';
import * as ReadModel from '../src/canonical-read-model.js';
import {readCanonicalPosters} from '../src/canonical-poster-read.js';
import {bundledModules} from '../scripts/film-writer-inventory.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-poster-surface-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+OPEN);
let n=0;
const database=()=>{const file=path.join(root,'s-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const AT='2026-12-21T14:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const noR2=new Proxy({},{get(){throw new Error('object storage must not be touched');}});
const envOf=file=>({DB:d1Standin(file),R2:noR2});
const titlesOf=env=>ids=>ReadModel.displayTitles(env,ids);
const CANON='https://image.tmdb.org/t/p/w342/canonical.jpg';
const CACHE='https://a.ltrbxd.com/resized/cache.jpg';

function seed(file){
 sqlite(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:6950',1,'Outbreak',${q(AT)});`
  +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:6950','tmdb','6950',1,0),('film:tmdb:6950','letterboxd','21io',1,0);`
  +`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:6950','localization','provisional','wikidata','v1','{"sources":["x"]}','Эпидемия',NULL,${q(AT)});`
  +`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('film:tmdb:6950',1,1995,128,'S',${q(CANON)},'https://e.test','[]','{}',${q(AT)});`
  +`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:104',1,'Original Missing',${q(AT)});`
  +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:104','tmdb','104',1,0);`
  +`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('film:tmdb:104',1,1999,100,'S',NULL,'https://e.test','[]','{}',${q(AT)});`);
}

const file=database();
seed(file);
const env=envOf(file);
const posters=ids=>readCanonicalPosters(env.DB,ids);

{
 const page=[
  {id:'21io',tmdbId:'6950',title:'Programme snapshot',poster:CACHE,shows:[{channel:'One'}],directors:[{name:'kept'}]},
  {id:'tmdb_6950',tmdbId:'6950',title:'Finds snapshot',poster:CACHE},
  {id:'no-such-lid',title:'Unknown snapshot',poster:CACHE,shows:[{channel:'Three'}]},
 ];
 const painted=await Reader.applySurfaceTitles(env,page,titlesOf(env),posters);
 assert.equal(painted[0].title,'Эпидемия');
 assert.equal(painted[0].poster,CANON,'a proven programme member takes film_metadata.poster, not the Letterboxd cache');
 assert.equal(painted[0].shows[0].channel,'One');
 assert.equal(painted[1].poster,CANON,'a proven Finds entry takes the canonical poster');
 assert.equal(painted[2].poster,CACHE,'an unproven slot keeps the stored poster');
}

{
 const page=[{id:'tmdb_104',tmdbId:'104',title:'Missing',poster:CACHE}];
 const painted=await Reader.applySurfaceTitles(env,page,titlesOf(env),posters);
 assert.equal(painted[0].poster,null,'a proven Film with no displayable canonical poster is null, not a cache fallback');
}

{
 const page={id:'tmdb_6950',tmdbId:'6950',title:'Film page',poster:CACHE,original:'Outbreak'};
 const filmId='film:tmdb:6950';
 const got=(await readCanonicalPosters(env.DB,[filmId])).get(filmId);
 page.poster=typeof got?.display?.poster==='string'&&got.display.poster.startsWith('https://')?got.display.poster:null;
 assert.equal(page.poster,CANON);
 assert.equal(page.title,'Film page','film-page paint does not rewrite the title');
}

{
 const page=[{id:'21io',tmdbId:'6950',title:'Snapshot',poster:CACHE}];
 const titlesOnly=await Reader.applySurfaceTitles(env,page,titlesOf(env));
 assert.equal(titlesOnly[0].poster,CACHE,'without a posterReader the stored poster stays');
}

{
 const page=[{id:'21io',tmdbId:'6950',title:'Snapshot',poster:CACHE}];
 const down=await Reader.applySurfaceTitles(env,page,titlesOf(env),async()=>{const error=new Error('boom');error.code='canonical_read_unavailable';throw error;});
 assert.equal(down[0].poster,null,'a failed poster read is null, never a guessed fallback');
 assert.equal(down[0].title,'Эпидемия','a poster fault does not undo the title paint');
}

{
 const seen=[];
 const db=d1Standin(file,{onQuery:sql=>seen.push(sql)});
 await Reader.applySurfaceTitles({DB:db,R2:noR2},[{id:'21io',tmdbId:'6950',poster:CACHE}],titlesOf({DB:db,R2:noR2}),ids=>readCanonicalPosters(db,ids));
 assert.ok(seen.length>0);
 for(const sql of seen)assert.match(sql,/^\s*SELECT\b/i,'overlay issued a non-SELECT: '+sql.slice(0,80));
}

{
 const worker=fs.readFileSync('src/worker.js','utf8');
 const reader=fs.readFileSync('src/canonical-catalog-reader.js','utf8');
 assert.match(worker,/function canonicalPosterReader\(env\)/);
 assert.match(worker,/FilmPersonAuthority\.database\(env\)/);
 assert.doesNotMatch(worker,/env\.DB\b/);
 assert.equal((worker.match(/await presentSurfaceTitles\(env,/g)||[]).length,3,'programme, Watchlist and Finds still paint once');
 assert.equal((worker.match(/await presentSurfacePosters\(env,/g)||[]).length,0,'the film page does not add a second identity pass');
 assert.match(worker,/paintCanonicalFilmPagePoster/);
 const ratingsPresent=worker.slice(worker.indexOf('async function presentRatingsEvents'),worker.indexOf('async function presentEventFilmTitles'));
 assert.ok(!ratingsPresent.includes('paintCanonicalFilmPagePoster'),'film-page poster paint stays outside the ratings Events presentation pin');
 assert.ok(!ratingsPresent.includes("'tmdb_'+")&&!ratingsPresent.includes('"tmdb_"+'),'the ratings Events slice still does not construct tmdb_ keys');
 assert.doesNotMatch(reader,/applySurfacePosters|dummyTitleReader/);
 assert.match(worker,/recountCanonicalPosterCoverage/);
 assert.equal(bundledModules().includes('src/canonical-poster-read.js'),true);
}

console.log('canonical-poster-surface: ok');
