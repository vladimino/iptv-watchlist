import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-937 (ADR 0243 §2, §9, §10): the dark current-title read for programme, Watchlist and Finds.
// Real migration chain, real displayTitles and the real detail verdict. No route calls the reader, so nothing here touches production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Reader from '../src/canonical-catalog-reader.js';
import * as ReadModel from '../src/canonical-read-model.js';
import {filmDetailVerdict} from '../src/film-detail-route.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-surface-titles-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+OPEN);
const closedSchema=path.join(root,'closed.sqlite');
sqlite(closedSchema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
let n=0;
const database=()=>{const file=path.join(root,'s-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const AT='2026-12-13T10:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const noR2=new Proxy({},{get(){throw new Error('object storage must not be touched');}});
const envOf=(file,extra)=> ({DB:d1Standin(file,extra),R2:noR2});
const titlesOf=env=>ids=>ReadModel.displayTitles(env,ids);

function film(file,{id,claims=[],original=null,localization=null}){
 sqlite(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${original==null?'NULL':q(original)},${q(AT)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join('')
  +(localization?`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(id)},'localization',${q(localization.status)},${q(localization.source)},'v1',${q(localization.provenance)},${q(localization.value)},${localization.authority==null?'NULL':q(localization.authority)},${q(AT)});`:''));
}
const ownerEntry=(file,key,link,value)=>sqlite(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(key)},${q(JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:AT}}))},${q(link)},'verified',1);`);
const PROJECTION=JSON.stringify({projection:'owner_review'});

function seed(file){
 film(file,{id:'film:tmdb:6950',claims:[['tmdb','6950'],['letterboxd','21io']],original:'Outbreak',localization:{status:'provisional',source:'wikidata',provenance:'{"sources":["x"]}',value:'Эпидемия',authority:null}});
 film(file,{id:'film:tmdb:100',claims:[['tmdb','100']],localization:{status:'reviewed',source:'dictionary',provenance:'{"sources":["d"]}',value:'Рецензированное',authority:'dictionary'}});
 film(file,{id:'film:tmdb:108',claims:[['tmdb','108']],localization:{status:'reviewed',source:'owner',provenance:PROJECTION,value:'Устаревшая проекция',authority:'owner'}});
 ownerEntry(file,'k108','film:tmdb:108','Владелец 108');
 film(file,{id:'film:tmdb:109',claims:[['tmdb','109']],localization:{status:'provisional',source:'wikidata',provenance:'{"sources":["x"]}',value:'Автомат 109',authority:null}});
 ownerEntry(file,'k109a','film:tmdb:109','Владелец А');
 ownerEntry(file,'k109b','film:tmdb:109','Владелец Б');
 film(file,{id:'film:tmdb:104',claims:[['tmdb','104']],original:'Original Missing'});
 film(file,{id:'film:tmdb:102',claims:[['tmdb','102']],localization:{status:'provisional',source:'wikidata',provenance:'{"sources":["x"]}',value:'Снятый',authority:null}});
 sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('d1','film:tmdb:102','retire','lid102','102','5','{}','{"by":"owner","at":"x","source":"t"}','owner_request','{}',${q(AT)});`);
 film(file,{id:'film:tmdb:103',claims:[['tmdb','103'],['tmdb','1030',0,1]],localization:{status:'provisional',source:'wikidata',provenance:'{"sources":["x"]}',value:'Спорный',authority:null}});
 film(file,{id:'film:tmdb:105',claims:[['tmdb','105']],localization:{status:'provisional',source:'wikidata',provenance:'{"sources":["x"]}',value:'Перенаправленный',authority:null}});
 film(file,{id:'film:tmdb:106',claims:[['tmdb','106']]});
 sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:105','film:tmdb:106',${q(AT)});`);
}
const surfaces=()=>[
 {key:'programme',id:'21io',tmdbId:'6950',title:'Programme snapshot',directors:[{name:'kept'}]},
 {key:'watchlist',id:'tmdb_6950',title:'Watchlist snapshot'},
 {key:'finds',id:'tmdb_6950',tmdbId:'6950',title:'Finds snapshot',original:'Outbreak'},
 {key:'reviewed',id:'tmdb_100',title:'Old reviewed'},
 {key:'owner',id:'tmdb_108',title:'Stale label'},
 {key:'conflict',id:'tmdb_109',title:'Must not win'},
 {key:'missing',id:'tmdb_104',title:'Document missing'},
 {key:'retired',id:'tmdb_102',title:'Retired snapshot'},
 {key:'claim',id:'tmdb_103',title:'Conflict snapshot'},
 {key:'redirect',id:'tmdb_105',title:'Redirect snapshot'},
 {key:'foreign',id:'tmdb_6950',tmdbId:'999',title:'Foreign'},
 {key:'disagree',id:'21io',tmdbId:'998',title:'Other film'},
 {key:'unknown',id:'no-such-lid',title:'Unknown'},
 {key:'programme-number',id:'21io',tmdbId:6950,title:'Programme number',original:'Outbreak'},
 {key:'programme-null',id:'21io',tmdbId:null,title:'Programme without a movie id'},
 {key:'watchlist-member',id:'21io',title:'Watchlist member',year:1995},
 {key:'watchlist-empty',id:'21io',tmdbId:'',title:'Watchlist empty movie id'},
 {key:'finds-record',id:'tmdb_6950',tmdbId:'6950',canonicalIdentity:'tmdb:6950',title:'Finds record',original:'Outbreak',year:1995},
 {key:'bare-tmdb',tmdbId:'6950',title:'No document id'},
 {key:'bad-hint',id:'21io',tmdbId:'bad',title:'Malformed hint'},
 {key:'bad-on-tmdb',id:'tmdb_6950',tmdbId:'bad',title:'Malformed hint on a typed id'},
 {key:'bad-document',id:'tmdb_bad',tmdbId:'6950',title:'Malformed typed id'},
 {key:'tv-document',id:'tmdb_tv:6950',tmdbId:'6950',title:'Other typed id'},
 {key:'padded',id:'tmdb_06950',tmdbId:'6950',title:'Leading zero'},
 {key:'spaced-hint',id:'21io',tmdbId:' 6950',title:'Untrimmed hint'},
 {key:'zero-hint',id:'21io',tmdbId:0,title:'Zero is not a movie id'},
 {key:'junk-id',id:'not a lid',tmdbId:'6950',title:'Supplied id is not a document id'},
];

const file=database();
seed(file);
const env=envOf(file);
const seen=[];
const db=env.DB;
const counting={...db,prepare(sql){seen.push(sql);return db.prepare(sql);}};
const live={DB:counting,R2:noR2};
const input=surfaces();
const before=structuredClone(input);
const asked=[];
const out=await Reader.catalogSurfaceTitles(live,input,async ids=>{asked.push([...ids]);return ReadModel.displayTitles(live,ids);});
assert.deepEqual(input,before,'the reader does not mutate the slots');
assert.deepEqual(asked,[['film:tmdb:6950','film:tmdb:100','film:tmdb:108','film:tmdb:109','film:tmdb:104']],'one chunk, each proven Film once, grouped across programme, Watchlist and Finds');
assert.equal(seen.some(sql=>/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)),false,'a title read writes nothing');

const detail=async segment=>(await filmDetailVerdict(env,segment)).display;
for(const key of ['programme','watchlist','finds','programme-number','programme-null','watchlist-member','watchlist-empty','finds-record','bare-tmdb']){
 assert.equal(out.get(key).filmId,'film:tmdb:6950',key);
 assert.deepEqual(out.get(key).display,await detail(key==='programme'||key.startsWith('programme-')||key.startsWith('watchlist-')?'21io':'tmdb_6950'),key+' matches the canonical detail title');
}
assert.equal(out.get('programme').display.title.value,'Эпидемия');
assert.deepEqual(out.get('reviewed').display,await detail('tmdb_100'));
assert.equal(out.get('reviewed').display.title.value,'Рецензированное');
assert.deepEqual(out.get('owner').display,await detail('tmdb_108'));
assert.equal(out.get('owner').display.title.value,'Владелец 108','an owner decision wins over a stale projection');
assert.notEqual(out.get('owner').display.title.value,'Устаревшая проекция');
assert.deepEqual(out.get('conflict').display,await detail('tmdb_109'));
assert.equal(out.get('conflict').display.state,'title_conflict');
assert.equal(out.get('conflict').display.title,null,'a conflict chooses no lower tier and no provisional fallback');
assert.deepEqual(out.get('conflict').display.conflict.candidates.map(item=>item.value).sort(),['Владелец А','Владелец Б']);
assert.deepEqual(out.get('missing').display,await detail('tmdb_104'));
assert.equal(out.get('missing').display.state,'title_missing');
assert.equal(out.get('missing').display.title,null,'a missing title is not replaced by the original or the document title');
for(const key of ['retired','claim','redirect','foreign','disagree','unknown','bad-hint','bad-on-tmdb','bad-document','tv-document','padded','spaced-hint','zero-hint','junk-id']){
 assert.equal(out.get(key).filmId,null,key);
 assert.deepEqual(out.get(key).display,{state:'unproven',title:null},key+' lends no title');
}
{
 const malformed=[
  {key:'bad-hint',id:'21io',tmdbId:'bad'},
  {key:'bad-on-tmdb',id:'tmdb_6950',tmdbId:'nope'},
  {key:'bad-document',id:'tmdb_bad',tmdbId:'6950'},
  {key:'tv-document',id:'tmdb_tv:6950',tmdbId:'6950'},
  {key:'padded',id:'tmdb_06950',tmdbId:'6950'},
  {key:'spaced-hint',id:'21io',tmdbId:' 6950'},
  {key:'zero-hint',id:'21io',tmdbId:0},
  {key:'junk-id',id:'not a lid',tmdbId:'6950'},
  {key:'numeric-id',id:6950,tmdbId:'6950'},
 ];
 const askedAlone=[],queries=[];
 const aloneDb=env.DB,countingAlone={...aloneDb,prepare(sql){queries.push(sql);return aloneDb.prepare(sql);}};
 const alone=await Reader.catalogSurfaceTitles({DB:countingAlone,R2:noR2},malformed,async ids=>{askedAlone.push(ids);return ReadModel.displayTitles({DB:countingAlone,R2:noR2},ids);});
 assert.deepEqual(askedAlone,[],'a malformed stated identity is not looked up by dropping the bad field');
 assert.equal(queries.length,0,'a page of only malformed identities reads nothing');
 for(const item of malformed)assert.deepEqual(alone.get(item.key),{filmId:null,display:{state:'unproven',title:null}},item.key);
}
assert.notEqual((await filmDetailVerdict(env,'tmdb_102')).verdict,'found');
assert.notEqual((await filmDetailVerdict(env,'tmdb_103')).verdict,'found');
assert.notEqual((await filmDetailVerdict(env,'tmdb_105')).verdict,'found');

sqlite(file,"DELETE FROM owner_review_entry WHERE source_key='k108'");
const revoked=await Reader.catalogSurfaceTitles(env,[{key:'owner',id:'tmdb_108',title:'Stale label'}],titlesOf(env));
assert.deepEqual(revoked.get('owner').display,await detail('tmdb_108'));
assert.equal(revoked.get('owner').display.state,'title_missing');
assert.equal(revoked.get('owner').display.title,null,'a revoked owner decision does not leave the stale projection in place');
ownerEntry(file,'k104','film:tmdb:104','Владелец 104');
const applied=await Reader.catalogSurfaceTitles(env,[{key:'missing',id:'tmdb_104'}],titlesOf(env));
assert.deepEqual(applied.get('missing').display,await detail('tmdb_104'));
assert.equal(applied.get('missing').display.title.value,'Владелец 104','an owner decision applied later is the next read');

{// a failed title read is unavailable, not a guessed document title; a generation move is refused whole
 const failed=await Reader.catalogSurfaceTitles(env,[{key:'programme',id:'tmdb_6950',title:'Snapshot'}],async()=>{const error=new Error('boom');error.code='canonical_read_unavailable';throw error;});
 assert.equal(failed.get('programme').filmId,'film:tmdb:6950');
 assert.deepEqual(failed.get('programme').display,{state:'unavailable',title:null,reason:'canonical_read_unavailable'});
 await assert.rejects(Reader.catalogSurfaceTitles(env,[{key:'programme',id:'tmdb_6950'}],()=>{const error=new Error('moved');error.code='film_person_generation_moved';throw error;}),error=>error.code==='film_person_generation_moved');
 await assert.rejects(Reader.catalogSurfaceTitles(env,[{key:'programme',id:'tmdb_6950'}],async()=>({})),error=>error.code==='canonical_read_invalid');
 await assert.rejects(Reader.catalogSurfaceTitles(env,[{key:'programme',id:'tmdb_6950'}]),error=>error.code==='canonical_read_invalid');
 const closed=path.join(root,'closed-copy.sqlite');fs.copyFileSync(closedSchema,closed);
 await assert.rejects(Reader.catalogSurfaceTitles(envOf(closed),[{key:'programme',id:'tmdb_6950'}],titlesOf(envOf(closed))),error=>error.code==='film_person_unavailable');
 assert.equal((await Reader.catalogSurfaceTitles(env,[],titlesOf(env))).size,0);
 const duplicate=await Reader.catalogSurfaceTitles(env,[{key:'slot',id:'tmdb_100'},{key:'slot',id:'tmdb_104'}],titlesOf(env));
 assert.equal(duplicate.get('slot').filmId,'film:tmdb:100','the first slot of a repeated key wins');
}

{// statements grow by chunks of 80, not by one Film
 const cost=async count=>{
  const page=database();
  let sql='';
  for(let i=0;i<count;i++){
   const id=2000+i;
   sql+=`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:${id}',1,NULL,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:${id}','tmdb','${id}',1,0);INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:${id}','localization','provisional','wikidata','v1','{"sources":["x"]}','Фильм ${id}',NULL,'${AT}');`;
  }
  sqlite(page,sql);
  const standin=d1Standin(page),chunks=[];
  const items=Array.from({length:count},(_,i)=>({key:'f'+(2000+i),id:'tmdb_'+(2000+i)}));
  const answer=await Reader.catalogSurfaceTitles({DB:standin,R2:noR2},items,async ids=>{chunks.push(ids.length);return ReadModel.displayTitles({DB:standin,R2:noR2},ids);});
  assert.equal(answer.size,count);
  assert.equal([...answer.values()].every(item=>item.display.state==='resolved'&&item.display.title.value.startsWith('Фильм ')),true);
  return {queries:standin.calls.queries,chunks};
 };
 const one=await cost(1),grid=await cost(24),page=await cost(80),over=await cost(81);
 console.log('surface title queries for 1 / 24 / 80 / 81 Films:',one.queries,grid.queries,page.queries,over.queries,'chunks',one.chunks,grid.chunks,page.chunks,over.chunks);
 assert.equal(grid.queries,one.queries,'a programme-sized page of 24 Films costs the same statements as one Film');
 assert.deepEqual(one.chunks,[1]);
 assert.deepEqual(page.chunks,[80]);
 assert.deepEqual(over.chunks,[80,1]);
 assert.equal(page.queries,one.queries,'a full chunk of 80 costs the same number of statements as one Film');
 assert.ok(over.queries-page.queries<=one.queries,'the 81st Film adds one chunk, not another page: '+(over.queries-page.queries));
}

{// the three surfaces are painted from the same read: typed state, no guessed title, eligibility fields left alone
 const page=[
  {id:'21io',tmdbId:'6950',title:'Programme snapshot',original:'Outbreak',shows:[{channel:'One'}],directors:[{name:'kept'}],synopsis:'plot',prediction:{predictedRating:4}},
  {id:'tmdb_109',tmdbId:'109',title:'Must not win',original:'Conflict original',shows:[{channel:'Two'}],actors:[{name:'kept'}]},
  {id:'tmdb_108',tmdbId:'108',title:'Stale label',original:'Stale original',shows:[]},
  {id:'no-such-lid',title:'Unknown snapshot',original:'Unknown original',shows:[{channel:'Three'}]},
 ];
 const shows=page.map(film=>film.shows),people=[page[0].directors,page[1].actors];
 const painted=await Reader.applySurfaceTitles(env,page,titlesOf(env));
 assert.equal(painted[0].title,'Эпидемия');assert.equal(painted[0].titleState,'resolved');assert.equal(painted[0].original,'Outbreak');assert.equal(painted[0].synopsis,'plot');assert.equal(painted[0].prediction.predictedRating,4);assert.equal(painted[0].shows,shows[0]);assert.equal(painted[0].directors,people[0]);
 assert.equal(painted[1].title,null);assert.equal(painted[1].titleState,'title_conflict');assert.deepEqual(painted[1].titleConflict.candidates.map(item=>item.value).sort(),['Владелец А','Владелец Б']);assert.equal(painted[1].original,'Conflict original');assert.equal(painted[1].actors,people[1]);
 assert.equal(painted[2].title,null);assert.equal(painted[2].titleState,'title_missing');assert.equal(painted[2].titleLabel,'original');assert.notEqual(painted[2].title,'Устаревшая проекция');assert.equal(painted[2].original,'Stale original');assert.equal(painted[2].shows,shows[2]);
 const down=await Reader.applySurfaceTitles(env,[{id:'tmdb_6950',tmdbId:'6950',title:'Programme snapshot',original:'Outbreak',shows:[{channel:'kept'}]}],async()=>{const error=new Error('boom');error.code='canonical_read_unavailable';throw error;});
 assert.equal(down[0].title,null);assert.equal(down[0].titleState,'unavailable');assert.equal(down[0].titleReason,'canonical_read_unavailable');assert.equal(down[0].original,'Outbreak');assert.equal(down[0].shows[0].channel,'kept');
 assert.equal(painted[3].title,'Unknown snapshot');assert.equal(painted[3].titleState,'unproven');assert.equal(painted[3].shows,shows[3]);
}
{// the routes paint at an open marker; the stand-in still has the provisional store; suppression still sees the record title
 const worker=fs.readFileSync('src/worker.js','utf8');
 const reader=fs.readFileSync('src/canonical-catalog-reader.js','utf8');
 const app=fs.readFileSync('public/app.js','utf8');
 assert.equal((worker.match(/await presentSurfaceTitles\(env,/g)||[]).length,3,'programme, Watchlist and Finds each paint once');
 assert.equal((worker.match(/await presentSurfacePosters\(env,/g)||[]).length,0,'the film page does not add a second identity pass');
 assert.match(worker,/paintCanonicalFilmPagePoster/);
 assert.equal((worker.match(/await localizedTitleStore\(env,pinned,gate,/g)||[]).length,2,'the local stand-in still reads the provisional title store');
 assert.equal((worker.match(/title:film\.title\|\|null/g)||[]).length,2,'the Finds entry and the catalog film page still start from the record title');
 assert.match(worker,/const findsTitleKey=/);
 assert.match(worker,/findsTitleKey\(film\.original\),findsTitleKey\(film\.title\)/);
 assert.equal(reader.includes("'/film/'"),false,'the reader emits no canonical permalink');
 assert.equal(/canonical-read-model/.test(reader),false,'the shared resolver stays injected');
 assert.match(app,/function filmTitleView\(film\)/);
 assert.match(app,/filmSortName\(a\)\.localeCompare\(filmSortName\(b\)/);
 assert.match(app,/Название не согласовано/);
 assert.match(app,/оригинальное название/);
}
console.log('catalog-surface-titles ok');
