// AIR-721: GET /api/events shows the CURRENT localized title of every structured film reference whose identity is proven, and keeps the stored text otherwise.
// The real Worker route (merged reader and legacy reader), the real catalog reader and the real migration chain over the sqlite D1 stand-in. Offline: no production read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Publication from '../src/event-publication.js';
import * as Reader from '../src/canonical-catalog-reader.js';

const M57=fs.readFileSync('migrations/0057_event_publication.sql','utf8');
const run=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const OPEN=VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const PAST='2026-11-01T00:00:00.000Z',AT='2026-11-29T12:26:58.000Z',LATER='2026-11-29T13:00:00.000Z';
const film=(id,claims,loc)=>`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${PAST}');`+claims.map(([scheme,value,extra='1,0'])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${id}','${scheme}','${value}',${extra},NULL);`).join('')+(loc?`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('${id}','localization','${loc[0]}','${loc[0]==='reviewed'?'owner':'wikidata'}','v1','{"sources":["x"]}','${loc[1]}',${loc[0]==='reviewed'?"'owner'":'NULL'},'${PAST}');`:'');

function world({open=true}={}){
 const file=migrated(56)+'.t'+Math.random().toString(36).slice(2);
 fs.copyFileSync(migrated(56),file);
 run(file,M57);
 let sql=open?OPEN:'';
 sql+=film('film:tmdb:6950',[['tmdb','6950'],['letterboxd','21io']],['provisional','Эпидемия']);       // Outbreak, a Letterboxd-keyed member
 sql+=film('film:tmdb:100',[['tmdb','100']],['reviewed','Рецензированное']);                           // not in the Watchlist, owner reviewed
 sql+=film('film:tmdb:101',[['tmdb','101']],['provisional','Автоматическое']);
 sql+=film('film:tmdb:104',[['tmdb','104']],null);                                                      // no localization
 sql+=film('film:tmdb:102',[['tmdb','102']],['provisional','Снятый']);                                  // retired
 sql+=`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('d1','film:tmdb:102','retire','lid102','102','5','{}','{"by":"owner","at":"x","source":"t"}','owner_request','{}','${PAST}');`;
 sql+=film('film:tmdb:103',[['tmdb','103'],['tmdb','1030','0,1']],['provisional','Спорный']);          // a conflicting claim
 sql+=film('film:tmdb:105',[['tmdb','105']],['provisional','Перенаправленный'])+film('film:tmdb:106',[['tmdb','106']],null)+`INSERT INTO film_redirect VALUES ('film:tmdb:105','film:tmdb:106','${PAST}');`;
 sql+=film('film:tmdb:107',[['tmdb','107'],['letterboxd','lid7']],['provisional','Семь']);
 run(file,sql);
 return file;
}
const eventsOf=()=>[
 {id:'st',type:'started',at:AT,film:{id:'21io',title:'Outcast',year:1995,tmdb:'6950'}},
 {id:'wl',type:'watchlist',at:AT,outcome:'committed',status:'success',total:9,
  added:[{id:'21io',title:'Outcast',year:1995,tmdb:'6950'},{id:'tmdb_100',title:'Old A',year:2000},{id:'tmdb_101',title:'Old B'},{id:'tmdb_104',title:'No Ru'}],
  removed:[{id:'tmdb_102',title:'Retired Snapshot'},{id:'tmdb_103',title:'Conflict Snapshot'},{id:'tmdb_105',title:'Redirect Snapshot',rating:3.5},{id:'tmdb_999999',title:'Unknown Snapshot'}]},
 {id:'rt',type:'ratings',at:AT,details:{added:[{id:'lid7',title:'Seven EN',year:2001,rating:4}],updated:[{id:'21io',title:'Outcast'}],rated:[{id:'tmdb_6950',title:'Outbreak EN'}]}},
 {id:'pr',type:'enrichment',at:AT,details:{success:[{filmId:'tmdb_100',title:'Pred EN',year:2000,rating:3}],failure:[{filmId:'tmdb_101',title:'Pred B'}]}},
 {id:'fg',type:'started',at:AT,film:{id:'tmdb_6950',title:'Foreign',year:1995,tmdb:'999'}},        // foreign sentinel: the stated movie id disagrees with the spelling
 {id:'fl',type:'started',at:AT,film:{id:'21io',title:'Other Film',year:1995,tmdb:'998'}},         // a Letterboxd id whose stated movie id disagrees with the owner's claim
 {id:'un',type:'started',at:AT,film:{id:'unknown-lid',title:'Unknown'}},
 {id:'ep',type:'epg',at:AT,films:3},
];
function route(file,records,{legacy=false}={}){
 const bucket={async get(key){return records.has(key)?{json:async()=>structuredClone(records.get(key)),etag:'e'}:null;},async put(){throw new Error('write');},async list({prefix,startAfter,limit=20}){
  const keys=[...records.keys()].filter(key=>key.startsWith(prefix)&&(!startAfter||key>startAfter)).sort();
  return {objects:keys.slice(0,limit).map(key=>({key})),truncated:keys.length>limit};
 }};
 const writes=[];
 const base=d1Standin(file);
 const db={...base,prepare(sql){if(/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql))writes.push(sql);return base.prepare(sql);},batch:(...args)=>base.batch(...args)};
 const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,btoa,atob,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json',CanonicalCatalogReader:Reader});
 vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,'')+'\n'+fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),ctx);
 return {writes,async get(search=''){const response=await ctx.worker.fetch(new Request('https://site.example/api/events'+search),legacy?{BUCKET:bucket}:{DB:db,BUCKET:bucket});return {status:response.status,body:await response.json()};}};
}
function seed(file,events){
 const records=new Map();
 for(const event of events){const key='events/pub/'+event.id+'.json';records.set(key,structuredClone(event));run(file,`INSERT INTO event_publication (id,type,occurred_at,published_at,payload_key) VALUES ('${event.id}','${event.type}','${event.at}','${LATER}','${key}');`);}
 return records;
}
const by=(body,id)=>body.events.find(event=>event.id===id);

{// 1. the real route, open authority: proven references get the current title; everything else keeps its stored text
 const file=world(),events=eventsOf(),records=seed(file,events),before=JSON.stringify([...records]);
 const r=route(file,records),{status,body}=await r.get();
 assert.equal(status,200);
 assert.equal(by(body,'st').film.title,'Эпидемия','the historical Started event of a Letterboxd-keyed Outbreak shows the localization');
 assert.equal(by(body,'st').film.id,'21io','the stored identity and link are kept');
 assert.equal(by(body,'st').film.tmdb,'6950');
 const wl=by(body,'wl');
 assert.deepEqual(wl.added.map(f=>f.title),['Эпидемия','Рецензированное','Автоматическое','No Ru'],'a Film outside the Watchlist is covered; reviewed and provisional both apply; no localization keeps the stored title');
 assert.deepEqual(wl.removed.map(f=>f.title),['Retired Snapshot','Conflict Snapshot','Redirect Snapshot','Unknown Snapshot'],'retired, conflicting, redirected and unknown identities keep the stored text');
 assert.equal(wl.removed[2].rating,3.5,'facts are untouched');
 assert.equal(wl.added[1].year,2000);
 const rt=by(body,'rt').details;
 assert.equal(rt.added[0].title,'Семь','a Ratings reference by Letterboxd id');
 assert.equal(rt.updated[0].title,'Эпидемия');assert.equal(rt.rated[0].title,'Эпидемия');
 const pr=by(body,'pr').details;
 assert.equal(pr.success[0].title,'Рецензированное','Prediction details (filmId)');assert.equal(pr.failure[0].title,'Автоматическое');
 assert.equal(by(body,'fg').film.title,'Foreign','foreign sentinel: a stated movie id that disagrees with the spelling lends nothing');
 assert.equal(by(body,'fl').film.title,'Other Film','a Letterboxd id whose stated movie id disagrees with the owner keeps its text');
 assert.equal(by(body,'un').film.title,'Unknown');
 assert.deepEqual(body.events.map(e=>e.id),Object.keys(Object.fromEntries(body.events.map(e=>[e.id,1]))),'no duplicate event');
 assert.equal(JSON.stringify([...records]),before,'the stored payload bytes are unchanged');
 assert.deepEqual(r.writes,[],'a read writes nothing');
}

{// 2. a later localization changes only the next read; the event list, ids and cursor are the same
 const file=world(),records=seed(file,eventsOf()),r=route(file,records);
 const first=(await r.get()).body;
 assert.equal(by(first,'wl').added[3].title,'No Ru');
 run(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:104','localization','provisional','wikidata','v1','{"sources":["x"]}','Появилось позже',NULL,'${PAST}');`);
 const second=(await r.get()).body;
 assert.equal(by(second,'wl').added[3].title,'Появилось позже');
 assert.deepEqual(second.events.map(e=>e.id),first.events.map(e=>e.id));assert.equal(second.cursor,first.cursor);
 assert.deepEqual(r.writes,[]);
}

{// 3. a marker that is not open, or a legacy-only environment, keeps every stored title (no guess)
 for(const open of [false]){
  const file=world({open}),records=seed(file,eventsOf()),{body}=await route(file,records).get();
  assert.equal(by(body,'st').film.title,'Outcast');assert.equal(by(body,'wl').added[1].title,'Old A');
 }
 const file=world(),records=seed(file,eventsOf());
 const legacy=new Map();for(const event of eventsOf())legacy.set('events/items/'+String(9999999999999-Date.parse(AT)).padStart(13,'0')+'-'+event.id+'.json',structuredClone(event));
 const {body}=await route(file,legacy,{legacy:true}).get();
 assert.equal(by(body,'st').film.title,'Outcast','no D1 binding: the legacy page is served as stored');
}

{// 4. an unreadable catalog never fails the page
 const file=world(),records=seed(file,eventsOf()),base=d1Standin(file);
 const db={...base,prepare(sql){if(/film_external_id/.test(sql))throw new Error('catalog down');return base.prepare(sql);},batch:(...a)=>base.batch(...a)};
 const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,btoa,atob,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json',CanonicalCatalogReader:Reader});
 vm.runInContext(fs.readFileSync('src/event-publication.js','utf8').replace(/^export /gm,'')+'\n'+fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),ctx);
 const bucket={async get(key){return records.has(key)?{json:async()=>structuredClone(records.get(key)),etag:'e'}:null;},async list(){return {objects:[],truncated:false};}};
 const response=await ctx.worker.fetch(new Request('https://site.example/api/events'),{DB:db,BUCKET:bucket});
 assert.equal(response.status,200);assert.equal(by(await response.json(),'st').film.title,'Outcast');
}

{// 5. the reader: bounded statements per page, proof by claim, no write
 const file=world(),base=d1Standin(file),seen=[];
 const db={...base,prepare(sql){seen.push(sql);return base.prepare(sql);},batch:(...a)=>base.batch(...a)};
 const refs=[{scheme:'letterboxd',value:'21io',tmdb:'6950'},{scheme:'tmdb',value:'100'},{scheme:'tmdb',value:'101'},{scheme:'tmdb',value:'102'},{scheme:'tmdb',value:'103'},{scheme:'tmdb',value:'105'},{scheme:'tmdb',value:'nope'},{scheme:'letterboxd',value:'21io',tmdb:'998'}];
 const out=await Reader.catalogEventFilmTitles({DB:db},refs);
 assert.equal(out.get('tmdb:100:'),'Рецензированное');assert.equal(out.get('tmdb:101:'),'Автоматическое');
 assert.equal(out.has('tmdb:102:'),false);assert.equal(out.has('tmdb:103:'),false);assert.equal(out.has('tmdb:105:'),false);
 assert.equal(out.get('letterboxd:21io:6950'),'Эпидемия');assert.equal(out.has('letterboxd:21io:998'),false,'a stated movie id that disagrees with the owner is refused');
 seen.length=0;
 const single=await Reader.catalogEventFilmTitles({DB:db},[{scheme:'letterboxd',value:'21io',tmdb:'6950'}]);
 console.log('statements for one resolvable reference:',seen.length,seen.map(sql=>sql.replace(/\s+/g,' ').slice(0,50)).join(' | '));
 assert.equal(single.get('letterboxd:21io:6950'),'Эпидемия');
 assert.equal(seen.some(sql=>/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)),false);
 // statements are per chunk of references, never per film: a page of one chunk and a page of two chunks differ by one chunk's statements, whatever the count of films
 const cost=async count=>{seen.length=0;await Reader.catalogEventFilmTitles({DB:db},Array.from({length:count},(_,i)=>({scheme:'tmdb',value:String(i%2?100:101)+String(i).padStart(3,'0')})).concat([{scheme:'tmdb',value:'100'},{scheme:'tmdb',value:'101'}]));return seen.length;};
 const one=await cost(10),forty=await cost(40),eighty=await cost(Reader.EVENT_FILM_CHUNK+10);
 assert.equal(forty,one,'10 or 40 references cost the same statements (one chunk)');
 assert.ok(eighty>one&&eighty<=one*2,'two chunks cost at most twice one chunk: '+one+' and '+eighty);
 console.log('statements per events page: 1 chunk='+one+', 2 chunks='+eighty);
 await assert.rejects(Reader.catalogEventFilmTitles({DB:db},Array.from({length:Reader.EVENT_FILM_MAX+1},(_,i)=>({scheme:'tmdb',value:String(i+1)}))),error=>error.code==='canonical_read_unavailable');
}
console.log('event-film-titles ok');
