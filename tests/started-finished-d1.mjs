// «Начал просмотр» is removed by a later viewing or rating (src/started-finished-d1.js): the rule per fact source over the real migration chain in SQLite, the hourly clear through the
// ordinary `unstarted` writer of src/worker.js, and the one-off script. Offline only. (Worker harness of tests/started-d1.mjs.)
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import {webcrypto} from 'node:crypto';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import vm from 'node:vm';import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';import {scoped} from '../scripts/bundle-scope.mjs';
import * as ReadModel from '../src/canonical-read-model.js';
import * as PersonalUpdated from '../src/personal-updated.js';
import * as StartedFinished from '../src/started-finished-d1.js';
import {backfill,parseArgs} from '../scripts/started-finished-backfill.mjs';
import * as StartedD1 from '../src/started-d1.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-started-finished-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const base=path.join(root,'base.sqlite');sqlite(base,names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const MARKER={prepared:VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;"};
MARKER.open=MARKER.prepared+"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";MARKER.held=MARKER.open+"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;";
const T='2026-11-01T00:00:00.000Z';
const film=(id,tmdb,original)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',1,${tmdb?`'tmdb:${tmdb}'`:'NULL'},'${original}','${T}');`;
const claim=(filmId,scheme,value,trusted=1,conflicting=0)=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${filmId}','${scheme}','${value}',${trusted},${conflicting});`;
const title=(filmId,value,status='provisional')=>status==='provisional'
 ?`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,updated_at) VALUES ('${filmId}','localization','provisional','wikidata','v1','{"sources":["x"]}','${value}','${T}');`
 :`INSERT INTO film_dimension (film_id,dimension,status,value,updated_at) VALUES ('${filmId}','localization','${status}','${value}','${T}');`;
const meta=(filmId,year)=>`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('${filmId}',1,${year},'[]','{}','${T}');`;
const SEED=
 // `one` (lid) = tmdb 11, localized and with a year; `two` = tmdb 12, no localization (the original title is shown); `tmdb_13` is a retained Film that no programme or watchlist names.
 film('film:tmdb:11',11,'Original one')+claim('film:tmdb:11','tmdb','11')+claim('film:tmdb:11','letterboxd','one')+title('film:tmdb:11','Один')+meta('film:tmdb:11',1999)
 +film('film:tmdb:12',12,'Original two')+claim('film:tmdb:12','tmdb','12')+claim('film:tmdb:12','letterboxd','two')+meta('film:tmdb:12',2001)
 +film('film:tmdb:13',13,'Original retained')+claim('film:tmdb:13','tmdb','13')+title('film:tmdb:13','Оставленный','reviewed')+meta('film:tmdb:13',2005)
 // `solo`: a trusted Letterboxd id and no TMDB claim at all.
 +film('film:solo',null,'Original solo')+claim('film:solo','letterboxd','solo')
 // tmdb 14 is claimed by two Films (conflict); `untrusted` is an untrusted alias; tmdb 15 is a redirect source; tmdb 16 is retired by the owner ledger.
 +film('film:tmdb:14',14,'Original 14')+film('film:other14',null,'Other 14')+claim('film:tmdb:14','tmdb','14')+claim('film:other14','tmdb','14',0,0)
 +film('film:untrusted',null,'Original untrusted')+claim('film:untrusted','letterboxd','untrusted',0,0)
 +film('film:tmdb:15',15,'Original 15')+film('film:tmdb:151',151,'Original 151')+claim('film:tmdb:15','tmdb','15')+`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:15','film:tmdb:151','${T}');`
 +film('film:tmdb:16',16,'Original 16')+claim('film:tmdb:16','tmdb','16')
 +`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r16','film:tmdb:16','retire','lid16','16','99','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request','{}','${T}');`
 // a Film whose canonical identity names another TMDB id than its trusted claim.
 +film('film:tmdb:17',99,'Original 17')+claim('film:tmdb:17','tmdb','17');
let copies=0;
const database=(marker,seed=SEED,options={})=>{const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);sqlite(file,seed+(MARKER[marker]||''));return {file,db:d1Standin(file,options)};};

// ---- the Worker: the real reader and authority module over the stand-in, no other D1 domain ----
const records=new Map(),objectMetadata=new Map();let puts=[],reads=[];const prefixes=[];
const bucket={
 get:async k=>{reads.push(k);return records.has(k)?{json:async()=>records.get(k)}:null;},
 put:async(k,v,options)=>{puts.push(k);records.set(k,JSON.parse(v));objectMetadata.set(k,options?.customMetadata);return {};},
 delete:async k=>{puts.push('delete:'+k);return records.delete(k);},
 list:async({prefix,cursor})=>{prefixes.push(prefix);const keys=[...records.keys()].filter(k=>k.startsWith(prefix)).sort();const i=Number(cursor||0);return {objects:keys.slice(i,i+1).map(key=>({key,customMetadata:objectMetadata.get(key)})),truncated:i+1<keys.length,cursor:String(i+1)};}
};
const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,CanonicalReadModel:ReadModel});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),ctx);
vm.runInContext(catalogReaderScope(ctx),ctx);
vm.runInContext(fs.readFileSync('src/sources.js','utf8'),ctx);vm.runInContext(scoped('src/started-d1.js','StartedD1'),ctx);
vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),ctx);
import {spawnSync} from 'node:child_process';

const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const run=(file,text)=>sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<26});
const marks=file=>rows(file,'SELECT id,started,started_at,last_event_json,rev FROM started_mark ORDER BY id');
const authority=file=>rows(file,'SELECT mode,generation,writes FROM started_authority')[0];
const call=(method,body,env,path='/api/started')=>ctx.worker.fetch(new Request('https://site.example'+path,{method,headers:{'Content-Type':'application/json'},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env);
const journal=()=>[...records.keys()].filter(k=>k.startsWith('events/items/')).sort().map(k=>records.get(k));
const reset=()=>{for(const k of [...records.keys()])records.delete(k);objectMetadata.clear();puts=[];reads=[];prefixes.length=0;};
const d1Db=(film='open',options={})=>{const made=database(film,SEED,options);sqlite(made.file,"UPDATE started_authority SET mode='d1',generation=1 WHERE id=1;");return made;};


ctx.StartedFinished=StartedFinished;ctx.PersonalUpdated=PersonalUpdated;
const START='2026-11-10T18:00:00.000Z',DAY='2026-11-10',NOW=Date.parse('2026-11-11T12:00:00.000Z'),LATER='2026-11-11T09:00:00.000Z',EARLIER='2026-11-10T08:00:00.000Z';
const H='a'.repeat(64);
const stages="INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'"+T+"'),('B','open',1,1,'"+T+"');";
const mark=id=>`INSERT INTO started_mark (id,started,started_at,last_event_json,rev) VALUES ('${id}',1,'${START}',NULL,1);`;
const fact=({kind='rating',value=4,source,at,ingested=null,effective=null,updated=LATER,filmId='film:tmdb:11'})=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES ('${filmId}','${kind}',${value},'${at}','${source}','k',${ingested?`'${ingested}'`:'NULL'},'${H}',${effective?`'${effective}'`:'NULL'},1,'${updated}');`;
const viewing=(date,observed)=>`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,watched_date,viewings,viewings_certain,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:tmdb:11','one|${date}','identity_date','${date}',1,1,'[null]','unknown',0,1,'[]','[]','${observed}','${observed}',1,1,'${observed}');`;
function world(sql,{ids=['one']}={}){const made=d1Db();sqlite(made.file,stages+ids.map(mark).join('')+sql);return {file:made.file,env:{DB:made.db,BUCKET:bucket}};}
const finished=async(sql,options)=>{const found=await StartedFinished.finishedStartedMarks(world(sql,options).env);assert.equal(found.ok,true);return found.marks.map(item=>item.id);};

// ===== the rule =====
for(const [name,sql,cleared] of [
 ['no fact','',false],
 ['a viewing on the start day seen after the start',viewing(DAY,LATER),true],
 ['a rewatch after a viewing already seen that day',viewing(DAY,EARLIER),false],
 ['an older viewing backfilled later',viewing('2026-11-09',LATER),false],
 ['an owner mark after the start',fact({kind:'watched',value:1,source:'owner',at:LATER}),true],
 ['an owner mark before the start',fact({kind:'watched',value:1,source:'owner',at:EARLIER}),false],
 ['watched=0 is not a viewing',fact({kind:'watched',value:0,source:'owner',at:LATER}),false],
 ['a removal rating read after the start',fact({source:'letterboxd_film_page',at:LATER}),true],
 ['a diary rating dated after the start day',fact({source:'letterboxd_diary',at:'2026-11-11T00:00:00.000Z'}),true],
 ['a diary rating of the start day read after the start',fact({source:'letterboxd_diary',at:DAY+'T00:00:00.000Z',ingested:LATER}),true],
 ['a diary rating of the start day read before it',fact({source:'letterboxd_diary',at:DAY+'T00:00:00.000Z',ingested:EARLIER}),false],
 ['an export without a viewing date',fact({source:'letterboxd_export',at:LATER}),false],
 ['an export of an older viewing',fact({source:'letterboxd_export',at:LATER,effective:'2026-01-01'}),false],
 ['an export of a viewing after the start',fact({source:'letterboxd_export',at:LATER,effective:'2026-11-11'}),true],
 ['a films-list first observation',fact({source:'letterboxd_films_list',at:LATER}),false],
]){
 assert.deepEqual(await finished(sql),cleared?['one']:[],name);
}
assert.deepEqual(await finished(fact({kind:'watched',value:1,source:'owner',at:LATER}),{ids:['tmdb_11','two']}),['tmdb_11'],'a tmdb mark resolves; another Film is untouched');
{
 const {env,file}=world(fact({source:'owner',at:LATER}));
 sqlite(file,"UPDATE personal_stage SET state='held' WHERE stage='A'");
 assert.deepEqual(await StartedFinished.finishedStartedMarks(env),{ok:false},'held facts clear nothing');
}

// ===== the hourly clear: the ordinary unstarted write =====
{
 const {env,file}=world(viewing(DAY,LATER),{ids:['one','two']});reset();
 await ctx.clearFinishedStartedMarks(env,{now:NOW});
 assert.deepEqual(marks(file).map(row=>[row.id,row.started,row.started_at===null]),[['one',0,true],['two',1,false]]);
 assert.deepEqual([journal(),marks(file)[0].last_event_json],[[],null],'no Event and no witness that could publish one');
 await ctx.clearFinishedStartedMarks(env,{now:NOW});
 assert.equal((await call('POST',{id:'one',started:false},env)).status,200);
 assert.equal(journal().length,0,'neither a repeat of the tick nor of the removal publishes one');
 assert.equal((await call('POST',{id:'one',started:true,finished:true},env)).status,400);
 // A new mark over the same facts survives.
 assert.equal((await call('POST',{id:'one',started:true},env)).status,200);
 await ctx.clearFinishedStartedMarks(env,{now:Date.now()});
 assert.equal(marks(file)[0].started,1,'pressed again: the earlier viewing does not clear it');
 assert.equal((await call('POST',{id:'one',started:false},env)).status,200);
 assert.deepEqual(journal().map(event=>event.type).sort(),['started','unstarted'],'the manual button keeps its Events');
}
{
 const {env,file}=world(fact({source:'owner',at:LATER}));
 await ctx.clearFinishedStartedMarks(env,{now:NOW+10*86400000});
 assert.equal(marks(file)[0].started,1,'a fact that arrived long ago is left to the one-off script');
 reset();
 const report=await backfill({all:async(text,params)=>(await env.DB.prepare(text).bind(...params).all()).results},{});
 assert.deepEqual([report.apply,report.films.map(item=>item.id)],[false,['one']]);
 assert.equal(marks(file)[0].started,1,'the dry run writes nothing');
 const applied=await backfill({all:async(text,params)=>(await env.DB.prepare(text).bind(...params).all()).results},{apply:true,unmark:async id=>{assert.equal((await call('POST',{id,started:false,finished:true},env)).status,200);}});
 assert.equal(journal().length,0,'the one-off backfill path writes no Event');
 assert.deepEqual([applied.cleared,applied.failed,marks(file)[0].started],[['one'],[],0]);
}
assert.throws(()=>parseArgs(['--apply']),/usage/);
console.log('started-finished-d1: rule per fact source, hourly clear through the unstarted writer, one-off script');
