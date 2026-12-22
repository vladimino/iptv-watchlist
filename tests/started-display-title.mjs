import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// The Started title is the shared canonical display title of the confirmed film.id (ADR 0243 decisions 2 and 9).
// Real migration chain, sqlite D1 stand-in, the real catalogStartedFilm and the real displayTitles. No production read or write.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {catalogEventFilmTitles,catalogStartedFilm,catalogStartedTitle,eventFilmKey} from '../src/canonical-catalog-reader.js';
import {displayTitles} from '../src/canonical-read-model.js';
import {filmDetailVerdict} from '../src/film-detail-route.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-started-title-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,OPEN);
let n=0;
function database(){const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;}
const AT='2026-11-01T00:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
function film(file,id,claims=[],original=null){
 sqlite(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${original==null?'NULL':q(original)},${q(AT)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join(''));
}
const meta=(file,id,year)=>sqlite(file,`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES (${q(id)},1,${year},'[]','{}',${q(AT)})`);
const owner=(file,key,link,value)=>sqlite(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(key)},${q(JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:AT}}))},${q(link)},'verified',1)`);
const projection=(file,id,value)=>sqlite(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(id)},'localization','reviewed','owner','v1','{"projection":"owner_review"}',${q(value)},'owner',${q(AT)})`);
const source=(file,id,value)=>sqlite(file,`INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(id)},'wikidata',${q(value)},'v1','{"sources":["x"]}',${q('req-'+id)},${q(AT)},${q(AT)})`);
const redirect=(file,from,to)=>sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)})`);
const envOf=(file,options)=> ({DB:d1Standin(file,options)});
const titles=env=>ids=>displayTitles(env,ids);
const read=(file,id,reader,options)=>catalogStartedFilm(envOf(file,options),id,reader===undefined?titles(envOf(file,options)):reader);
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const codeOf=error=>error?.code;

const readerSource=fs.readFileSync('src/canonical-catalog-reader.js','utf8');
const startedSql=readerSource.slice(readerSource.indexOf('const STARTED_SQL'),readerSource.indexOf('export async function catalogStartedFilm'));
assert.equal(startedSql.includes('film_dimension'),false,'the Started read no longer selects a private localization tier');
assert.equal(startedSql.includes('localization'),false);

{
 const file=database();
 film(file,'film:tmdb:31',[['tmdb','31'],['letterboxd','lag']],'Original lag');
 meta(file,'film:tmdb:31',2011);
 projection(file,'film:tmdb:31','Старая проекция');
 source(file,'film:tmdb:31','Автомат');
 owner(file,'k31','film:tmdb:31','Имя владельца');
 const before=sha(file);
 const found=await read(file,'lag');
 const detail=await filmDetailVerdict(envOf(file),'tmdb_31');
 assert.equal(found.state,'found');
 assert.equal(found.film.filmId,'film:tmdb:31');
 assert.equal(found.film.year,2011);
 assert.equal(found.film.tmdb,'31');
 assert.equal(found.film.titleState,'resolved');
 assert.equal(found.film.title,'Имя владельца');
 assert.equal(found.film.titleTier,'owner');
 assert.deepEqual([detail.verdict,detail.display.state,detail.display.title?.value],['found','resolved','Имя владельца']);
 assert.equal(sha(file),before,'the title read writes nothing');
 sqlite(file,"DELETE FROM owner_review_entry WHERE source_key='k31'");
 const revoked=await read(file,'lag');
 const revokedDetail=await filmDetailVerdict(envOf(file),'tmdb_31');
 assert.equal(revoked.film.title,'Автомат','a revoked owner projection is not the title');
 assert.notEqual(revoked.film.title,'Старая проекция');
 assert.equal(revoked.film.titleState,revokedDetail.display.state);
 assert.equal(revoked.film.title,revokedDetail.display.title.value);
}

{
 const file=database();
 film(file,'film:tmdb:32',[['tmdb','32'],['letterboxd','clash']],'Original clash');
 source(file,'film:tmdb:32','Не выбирать');
 owner(file,'k32a','film:tmdb:32','Название А');
 owner(file,'k32b','film:tmdb:32','Название Б');
 const found=await read(file,'clash');
 const detail=await filmDetailVerdict(envOf(file),'tmdb_32');
 assert.equal(found.state,'found','a title conflict is not an absent or conflicting identity');
 assert.equal(found.film.titleState,'title_conflict');
 assert.equal(found.film.title,null);
 assert.equal(found.film.titleFallback,undefined,'a conflict has no original-title fallback');
 assert.deepEqual(found.film.titleConflict.candidates.map(item=>item.value).sort(),['Название А','Название Б']);
 assert.equal(detail.display.state,'title_conflict');
 assert.deepEqual(detail.display.conflict.candidates.map(item=>item.value).sort(),found.film.titleConflict.candidates.map(item=>item.value).sort());
 const shown=await catalogEventFilmTitles(envOf(file),[{scheme:'tmdb',value:'32'}],ids=>displayTitles(envOf(file),ids));
 assert.equal(shown.get(eventFilmKey('tmdb','32')),undefined,'a conflict is not given a title string');
 assert.equal(shown.states.get(eventFilmKey('tmdb','32')),'title_conflict');
}

{
 const file=database();
 film(file,'film:tmdb:35',[['tmdb','35'],['letterboxd','bare']],'Original bare');
 const missing=await read(file,'bare');
 const detail=await filmDetailVerdict(envOf(file),'tmdb_35');
 assert.equal(missing.film.titleState,'title_missing');
 assert.equal(detail.display.state,'title_missing');
 assert.equal(detail.display.title,null,'detail invents no title');
 assert.deepEqual(missing.film.titleFallback,{value:'Original bare',label:'original_title'});
 assert.equal(missing.film.title,'Original bare');
 film(file,'film:tmdb:36',[['tmdb','36'],['letterboxd','empty']],'');
 const empty=await read(file,'empty');
 assert.equal(empty.film.titleState,'title_missing');
 assert.equal(empty.film.title,null);
 assert.equal(empty.film.titleFallback,undefined);
 const plain=await catalogStartedFilm(envOf(file),'bare');
 assert.equal(plain.state,'found');
 assert.equal(plain.film.titleState,'title_missing');
 assert.equal(plain.film.title,'Original bare','without the shared reader the private localization tier is not consulted');
 const shown=await catalogEventFilmTitles(envOf(file),[{scheme:'tmdb',value:'35'}],ids=>displayTitles(envOf(file),ids));
 assert.equal(shown.get(eventFilmKey('tmdb','35')),undefined,'a missing title is not overlaid as an ordinary string');
 assert.equal(shown.states.get(eventFilmKey('tmdb','35')),'title_missing');
 assert.deepEqual(shown.fallbacks.get(eventFilmKey('tmdb','35')),{value:'Original bare',label:'original_title'});
}

{
 const file=database();
 film(file,'film:tmdb:37',[['tmdb','37'],['letterboxd','down']],'Original down');
 const down=await read(file,'down',async()=>{throw new Error('boom');});
 assert.equal(down.state,'found');
 assert.deepEqual({title:down.film.title,titleState:down.film.titleState,titleReason:down.film.titleReason},{title:null,titleState:'unavailable',titleReason:'title_unavailable'});
 const held=new Error('held');held.code='film_person_held';
 await assert.rejects(()=>read(file,'down',async()=>{throw held;}),error=>error.code==='film_person_held');
 const unavailable=new Error('unavailable');unavailable.code='canonical_read_unavailable';
 const faulted=await read(file,'down',async()=>{throw unavailable;});
 assert.equal(faulted.state,'found');
 assert.equal(faulted.film.titleState,'unavailable');
 assert.equal(faulted.film.title,null);
 assert.equal(faulted.film.titleReason,'canonical_read_unavailable');
 const absent=await read(file,'unknown',async()=>{throw new Error('must not run');});
 assert.equal(absent.state,'absent');
 film(file,'film:tmdb:15',[['tmdb','15']]);
 film(file,'film:tmdb:151',[['tmdb','151']]);
 redirect(file,'film:tmdb:15','film:tmdb:151');
 let called=false;
 const retired=await read(file,'tmdb_15',async()=>{called=true;return {titles:new Map()};});
 assert.equal(retired.state,'retired');
 assert.equal(called,false,'a redirect source is retired before any title read');
}

{
 const file=database();
 film(file,'film:tmdb:38',[['tmdb','38'],['letterboxd','counted']],'Original counted');
 owner(file,'k38','film:tmdb:38','Посчитано');
 const count=async()=>{let statements=0;const found=await catalogStartedFilm({DB:d1Standin(file,{onQuery:async()=>{statements++;}})},'counted',ids=>displayTitles({DB:d1Standin(file,{onQuery:async()=>{statements++;}})},ids));assert.equal(found.film.title,'Посчитано');return statements;};
 const first=await count(),second=await count();
 assert.equal(first,second,'the same Film costs the same number of statements twice');
 assert.equal(first,21,'one Started title read is 21 statements (identity, the shared title read, two-statement installed gate and a closing marker that does not inventory sqlite_master), not a per-candidate walk');
 const clash=database();
 film(clash,'film:tmdb:39',[['tmdb','39'],['letterboxd','many']],'Original many');
 for(let i=0;i<6;i++)owner(clash,'k39'+i,'film:tmdb:39','Имя '+i);
 let statements=0;
 const found=await catalogStartedFilm({DB:d1Standin(clash,{onQuery:async()=>{statements++;}})},'many',ids=>displayTitles({DB:d1Standin(clash,{onQuery:async()=>{statements++;}})},ids));
 assert.equal(found.film.titleState,'title_conflict');
 assert.equal(statements,first,'six owner candidates cost the same statements as one title');
 const routeReads=async()=>{
  let statements=0;
  const db={DB:d1Standin(file,{onQuery:async()=>{statements++;}})};
  const admitted=await catalogStartedFilm(db,'counted');
  const titled=await catalogStartedTitle(db,{filmId:admitted.film.filmId,tmdb:admitted.film.tmdb,year:admitted.film.year,originalTitle:admitted.film.originalTitle,generation:admitted.generation},ids=>displayTitles(db,ids));
  assert.equal(titled.filmId,admitted.film.filmId);
  assert.equal(titled.tmdb,admitted.film.tmdb);
  assert.equal(titled.title,'Посчитано');
  return statements;
 };
 const routeOnce=await routeReads(),routeTwice=await routeReads();
 assert.equal(routeOnce,routeTwice,'the route admission plus the title of that filmId costs the same twice');
 assert.equal(routeOnce,24,'one route admission plus the title of that filmId is 24 statements, not a second identity bridge');
 console.log('started display title statements: one Film '+first+', six-candidate conflict '+statements+', route admission plus title '+routeOnce);
}
{
 const file=database();
 film(file,'film:tmdb:45',[['tmdb','45'],['letterboxd','race']],'Original race');
 film(file,'film:tmdb:46',[['tmdb','46']],'Original other');
 const env=envOf(file);
 const admitted=await catalogStartedFilm(env,'race');
 sqlite(file,"DELETE FROM film_external_id WHERE scheme='letterboxd' AND value='race';INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:46','letterboxd','race',1,0);");
 const titled=await catalogStartedTitle(env,{filmId:admitted.film.filmId,tmdb:admitted.film.tmdb,year:admitted.film.year,originalTitle:admitted.film.originalTitle,generation:admitted.generation},ids=>displayTitles(env,ids));
 assert.equal(titled.filmId,'film:tmdb:45','a claim that moves after the admission does not change the film id');
 assert.equal(titled.tmdb,'45');
}

{
 const file=database();
 film(file,'film:tmdb:40',[['tmdb','40'],['letterboxd','moved']],'Original moved');
 let moved=false;
 const drifting={DB:d1Standin(file,{onQuery:async text=>{if(!moved&&/FROM owner_review_entry/.test(text)){moved=true;sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");}}})};
 await assert.rejects(()=>catalogStartedFilm(drifting,'moved',ids=>displayTitles(drifting,ids)),error=>codeOf(error)==='film_person_generation_moved');
}

console.log('started display title: same title and typed conflict as canonical detail, owner over a stale projection, revoke, missing original fallback, unavailable title leaves the Film found, fence faults stay faults, redirect stays retired, bounded statements');
