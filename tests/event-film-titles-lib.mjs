// AIR-721 support library (not a test): the D1 world, the event fixtures and the real Worker route shared by tests/event-film-titles.mjs and tests/event-film-titles-ui.mjs.
import fs from 'node:fs';
import vm from 'node:vm';
import {stageAMarker} from '../src/personal-stage-a-route.js';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Reader from '../src/canonical-catalog-reader.js';
import * as ReadModel from '../src/canonical-read-model.js';
import * as Store from '../src/event-record-store.js';
import * as Authority from '../src/event-authority.js';
import * as EventRecordReader from '../src/event-record-reader.js';
import * as EventLegacyShape from '../src/event-legacy-shape.js';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {loadWorker} from '../scripts/discovery-ledger-offline.mjs';

export {Reader,ReadModel};
export const run=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const OPEN=VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
export const PAST='2026-11-01T00:00:00.000Z',AT='2026-11-29T12:26:58.000Z',LATER='2026-11-29T13:00:00.000Z';
export const film=(id,claims,loc)=>`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${PAST}');`+claims.map(([scheme,value,extra='1,0'])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${id}','${scheme}','${value}',${extra},NULL);`).join('')+(loc?`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('${id}','localization','${loc[0]}','${loc[0]==='reviewed'?'owner':'wikidata'}','v1','{"sources":["x"]}','${loc[1]}',${loc[0]==='reviewed'?"'owner'":'NULL'},'${PAST}');`:'');
// An owner decision of the Film as the owner-review domain stores it (verified identity link, generation 1).
export const ownerEntry=(key,link,value)=>`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','${key}','${JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:PAST}}).replace(/'/g,"''")}','${link}','verified',1);`;

// Films of the world: 6950 Outbreak (a Letterboxd-keyed member), 100 owner reviewed, 101 provisional, 104 no localization, 102 retired, 103 conflicting claim, 105 redirect source,
// 107 Letterboxd lid7, 108 owner decision NEWER than a stale projection, 109 two competing owner values, 110 owner decision revoked (a stale owner projection with no entry).
export function world({open=true,publication=true}={}){
 const file=migrated(Infinity)+'.t'+Math.random().toString(36).slice(2);
 fs.copyFileSync(migrated(Infinity),file);
 if(publication)switchEventsToD1(file);
 let sql=open?OPEN:'';
 sql+=film('film:tmdb:6950',[['tmdb','6950'],['letterboxd','21io']],['provisional','Эпидемия']);
 sql+=film('film:tmdb:100',[['tmdb','100']],['reviewed','Рецензированное']);
 sql+=film('film:tmdb:101',[['tmdb','101']],['provisional','Автоматическое']);
 sql+=film('film:tmdb:104',[['tmdb','104']],null);
 sql+=film('film:tmdb:102',[['tmdb','102']],['provisional','Снятый']);
 sql+=`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('d1','film:tmdb:102','retire','lid102','102','5','{}','{"by":"owner","at":"x","source":"t"}','owner_request','{}','${PAST}');`;
 sql+=film('film:tmdb:103',[['tmdb','103'],['tmdb','1030','0,1']],['provisional','Спорный']);
 sql+=film('film:tmdb:105',[['tmdb','105']],['provisional','Перенаправленный'])+film('film:tmdb:106',[['tmdb','106']],null)+`INSERT INTO film_redirect VALUES ('film:tmdb:105','film:tmdb:106','${PAST}');`;
 sql+=film('film:tmdb:107',[['tmdb','107'],['letterboxd','lid7']],['provisional','Семь']);
 sql+=film('film:tmdb:108',[['tmdb','108']],['provisional','Старая проекция'])+ownerEntry('k108','film:tmdb:108','Владелец 108');
 sql+=film('film:tmdb:109',[['tmdb','109']],['provisional','Автомат 109'])+ownerEntry('k109a','film:tmdb:109','Владелец А')+ownerEntry('k109b','film:tmdb:109','Владелец Б');
 sql+=film('film:tmdb:110',[['tmdb','110']],['reviewed','Отозванный владелец']);
 run(file,sql);
 return file;
}
// Many more Films for the large-page cases: tmdb ids 2000..2000+n-1, each with a provisional localization «Фильм <id>».
export function manyFilms(file,n){
 let sql='';
 for(let i=0;i<n;i++){const id=2000+i;sql+=film('film:tmdb:'+id,[['tmdb',String(id)]],['provisional','Фильм '+id]);}
 run(file,sql);
}
export const eventsOf=()=>[
 {id:'st',type:'started',at:AT,film:{id:'21io',title:'Outcast',year:1995,tmdb:'6950'}},
 {id:'wl',type:'watchlist',at:AT,outcome:'committed',status:'success',total:9,
  added:[{id:'21io',title:'Outcast',year:1995,tmdb:'6950'},{id:'tmdb_100',title:'Old A',year:2000},{id:'tmdb_101',title:'Old B'},{id:'tmdb_104',title:'No Ru'}],
  removed:[{id:'tmdb_102',title:'Retired Snapshot'},{id:'tmdb_103',title:'Conflict Snapshot'},{id:'tmdb_105',title:'Redirect Snapshot',rating:3.5},{id:'tmdb_999999',title:'Unknown Snapshot'}]},
 {id:'rt',type:'ratings',at:AT,details:{added:[{id:'lid7',title:'Seven EN',year:2001,rating:4}],updated:[{id:'21io',title:'Outcast'}],rated:[{id:'tmdb_6950',title:'Outbreak EN'}],resolved:[{id:'tmdb_100',title:'Resolved EN',year:2000,rating:4.5,tmdb:'100'},{id:'tmdb_103',title:'Resolved Conflict',rating:2},{id:'zz-unknown',title:'Resolved Unknown',rating:3}]}},
 {id:'pr',type:'enrichment',at:AT,details:{success:[{filmId:'tmdb_100',title:'Pred EN',year:2000,rating:3}],failure:[{filmId:'tmdb_101',title:'Pred B'}]}},
 {id:'fg',type:'started',at:AT,film:{id:'tmdb_6950',title:'Foreign',year:1995,tmdb:'999'}},
 {id:'fl',type:'started',at:AT,film:{id:'21io',title:'Other Film',year:1995,tmdb:'998'}},
 {id:'un',type:'started',at:AT,film:{id:'unknown-lid',title:'Unknown'}},
 {id:'ep',type:'epg',at:AT,films:3},
];
export const legacyKey=(at,id)=>'events/items/'+String(9999999999999-Date.parse(at)).padStart(13,'0')+'-'+id+'.json';
export function bucketOf(records){
 return {async get(key){return records.has(key)?{json:async()=>structuredClone(records.get(key)),etag:'e'}:null;},async put(){throw new Error('write');},async list({prefix,startAfter,cursor,limit=20}){
  const keys=[...records.keys()].filter(key=>key.startsWith(prefix)&&(!startAfter||key>startAfter)).sort();
  const offset=startAfter?0:Number(cursor||0);
  return {objects:keys.slice(offset,offset+limit).map(key=>({key})),truncated:offset+limit<keys.length,cursor:String(offset+limit)};
 }};
}
function filmRef(role,ord,film){
 const id=String(film.id??film.filmId??'');
 const tmdb=film.tmdb!=null&&/^[1-9]\d{0,11}$/.test(String(film.tmdb))?String(film.tmdb):null;
 const ref={role,ord,sourceKind:/^tmdb_/.test(id)?'tmdb':'letterboxd',sourceRef:id,title:film.title??null,year:film.year??null};
 if(tmdb)ref.tmdb=tmdb;
 if(film.rating!=null)ref.rating=film.rating;
 if(film.from!=null)ref.previousRating=film.from;
 if(film.ratingObservedAt)ref.ratingObservedAt=film.ratingObservedAt;
 if(film.explainedBy!=null)ref.explainedBy=film.explainedBy;
 return ref;
}
function toPublish(event){
 const occurred=Store.eventOccurredAt(event.at);
 const details={...event};
 delete details.id;delete details.type;delete details.at;
 const refs=[];
 if(event.type==='watchlist'){
  for(const role of ['added','removed']){
   if(Array.isArray(event[role]))event[role].forEach((film,ord)=>refs.push(filmRef(role,ord,film)));
   delete details[role];
  }
 }else if(event.type==='ratings'&&event.details&&typeof event.details==='object'){
  const groups={...event.details};
  for(const role of ['added','updated','rated','resolved']){
   if(Array.isArray(groups[role])){groups[role].forEach((film,ord)=>refs.push(filmRef(role,ord,film)));delete groups[role];}
  }
  details.details=groups;
 }else if(event.type==='started'||event.type==='unstarted'){
  if(event.film)refs.push(filmRef('film',0,event.film));
  delete details.film;
 }
 return {id:event.id,type:event.type,occurredAt:occurred,details,refs,sources:[]};
}
// The real Worker with EventAuthority, the D1 Event reader and the real catalog title overlay.
export function route(file,records,{legacyOnly=false,readModel=ReadModel,hook=null,facts=false}={}){
 const bucket=bucketOf(records),writes=[],seen=[];
 const base=d1Standin(file);
 const db={...base,prepare(sql){if(/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql))writes.push(sql);seen.push(sql);if(hook)hook(sql);return base.prepare(sql);},batch:(...args)=>base.batch(...args)};
 const ctx=loadWorker();
 Object.assign(ctx,{EventAuthority:Authority,EventRecordReader,EventLegacyShape,CanonicalCatalogReader:Reader,...(readModel?{CanonicalReadModel:readModel}:{})});
 // AIR-1082: the real Personal facts reader and Stage A marker, as the Worker bundle defines them.
 if(facts){ctx.PersonalStageA={stageAMarker};vm.runInContext(fs.readFileSync(new URL('../src/letterboxd-facts.js',import.meta.url),'utf8'),ctx);}
 return {writes,seen,async get(search=''){const response=await ctx.worker.fetch(new Request('https://site.example/api/events'+search),legacyOnly?{BUCKET:bucket}:{DB:db,BUCKET:bucket});return {status:response.status,body:await response.json()};}};
}
// AIR-797: admit Events through the D1 publisher (GET no longer reads R2 or event_publication).
export async function seed(file,events,records=new Map(),{publish=true}={}){
 const env={DB:d1Standin(file)};
 for(const event of events){
  records.set(legacyKey(event.at,event.id),structuredClone(event));
  if(publish)await Store.publishEvent(env,toPublish(event));
 }
 return records;
}
export const by=(body,id)=>body.events.find(event=>event.id===id);
