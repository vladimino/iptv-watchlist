// POST /api/catalog/watched accepts a tmdbId iff the canonical Film store knows it (ADR 0032 amendment, AIR-865): one trusted, non-conflicting TMDB claim of one Film that
// is neither redirected nor retired, read while the Film/Person marker is open. No Discovery catalog, programme publication or pin is read. Local sqlite D1 stand-in and
// in-memory bucket; nothing is production, no provider is called. Fails closed: no owner-fact write on any refusal.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {scoped,scopedEpgPriority,scopedDiscoveryAuthority,loadDiscoveryAuthority} from '../scripts/bundle-scope.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import {standins, strict} from './local-standins.mjs';
import {migratedCopyOf} from './schema-template.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-catalog-watched-'));let databases=0;
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const lit=value=>"'"+String(value).replace(/'/g,"''")+"'";
function migrated(options={}){
 const file=path.join(root,'w-'+(databases++)+'.sqlite');
 migratedCopyOf(file,names);
 return d1Standin(file,options);
}
const ORIGIN='https://iptv.vladimino.workers.dev';
const records=new Map();let puts=[],gets=[];
const bucket={
 async get(key){
  gets.push(key);
  return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;
 },
 async put(key,value){records.set(key,JSON.parse(value));puts.push(key);return {etag:'e'};},
 async delete(key){puts.push('delete:'+key);records.delete(key);},
 async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key,customMetadata:{}})),truncated:false};}
};
const world=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async()=>{throw new Error('unexpected outbound request');}});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),world);
vm.runInContext(fs.readFileSync('src/letterboxd-facts.js','utf8'),world);
vm.runInContext(scopedEpgPriority(),world);vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),world);vm.runInContext(catalogReaderScope(world),world);loadDiscoveryAuthority(script=>vm.runInContext(script,world));
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),world);
for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/filter-presets.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),world);
// AIR-558: facts projection goes to the D1 ratings view only and refuses without an owning ratings domain; this context has no ratings D1, so a stub owns the projection (no raw write).
world.RatingsD1=new Proxy({projectView:async(env,records)=>({owned:true,changed:records.length})},{get:(t,n)=>n in t?t[n]:async()=>({owned:false,handled:false,changed:0})});
const worker=world.worker,constant=name=>vm.runInContext(name,world);

const T='2026-11-14T00:00:00.000Z';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const film=(id,tmdb,{trusted=1,conflicting=0}={})=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'Film ${id}','${T}');`+claim(id,tmdb,{trusted,conflicting});
const claim=(id,tmdb,{trusted=1,conflicting=0}={})=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','tmdb','${tmdb}',${trusted},${conflicting});`;
const decision=(seq,movie,kind,supersedes)=>`INSERT INTO tmdb_retirement_decision (seq,request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,input_sha256,supersedes_seq,payload_json,recorded_at) VALUES (${seq},'r${seq}','film:x${movie}','${kind}','abc${movie}','${movie}','5${movie}','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request',NULL,${supersedes},'{}','${T}');`;
// 10 valid; 11 contested by a second Film; 12 only an untrusted claim; 13 a conflicting claim; 14 owned by a redirected Film; 15 retired; 16 retired and restored.
const SEED=film('a',10)+film('b',11)+film('c',11,{trusted:0})+film('d',12,{trusted:0})+film('e',13,{conflicting:1})+film('f',14)+film('g',15)+film('h',16)
 +"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:f','film:a','"+T+"');"
 +decision(1,'15','retire','NULL')+decision(2,'16','retire','NULL')+decision(3,'16','restore',2);
function seeded(marker=OPEN,extra=''){
 records.clear();puts=[];gets=[];
 const statements=[],db=migrated({onQuery:async text=>{statements.push(text);}});
 db.sql(SEED+extra+marker);statements.length=0;
 return {db,statements};
}
const post=async(env,body)=>{
 const response=await worker.fetch(new Request(ORIGIN+'/api/catalog/watched',{method:'POST',headers:{Origin:ORIGIN,'Content-Type':'application/json'},body:JSON.stringify(body)}),env,{waitUntil(){}});
 return {status:response.status,body:await response.json()};
};
const factWrites=()=>puts.filter(key=>key.startsWith('letterboxd/facts/'));
const refusedWithoutWrite=(r,status,code,label)=>{assert.equal(r.status,status,label+': '+JSON.stringify(r.body));assert.equal(r.body.code,code,label);assert.deepEqual(puts,[],label+': nothing written');};

// 1. A canonical Film is marked and unmarked with no publication, no Discovery catalog and no catalog read at all.
{
 const {db,statements}=seeded();const env={DB:db,BUCKET:bucket};
 assert.deepEqual(await post(env,{tmdbId:'10',watched:true}),{status:200,body:{outcome:'saved',watched:true}});
 assert.ok(factWrites().length>0,'the owner fact is written');
 assert.deepEqual(await post(env,{tmdbId:'10',watched:false}),{status:200,body:{outcome:'saved',watched:false}},'Undo');
 assert.ok(!gets.some(key=>/discovered-films\.json$|programme\.json$|published-generation/.test(key)),'no catalog, programme or publication object is read');
 assert.ok(!statements.some(sql=>/discovery_|published_epg/.test(sql)),'no Discovery or publication statement');
 puts=[];assert.equal((await post(env,{tmdbId:'16',watched:true})).status,200,'a restored retirement is known again');
}
// 2. Not one canonical Film: the same 409 as before, nothing written.
{
 const {db}=seeded();
 for(const [tmdbId,why] of [['99','unknown'],['11','a second Film claims it'],['12','untrusted claim'],['13','conflicting claim'],['14','redirect source'],['15','retired']]){
  puts=[];refusedWithoutWrite(await post({DB:db,BUCKET:bucket},{tmdbId,watched:true}),409,'film_not_in_catalog',why);
 }
}
// 3. The store cannot answer: a typed 503, never a missing film, nothing written.
{
 const verified="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
 for(const [label,marker,code] of [
  ['prepared',verified+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;",'film_person_unavailable'],
  ['held',OPEN+"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;",'film_person_held'],
 ]){
  const {db}=seeded(marker);
  const r=await post({DB:db,BUCKET:bucket},{tmdbId:'10',watched:true});
  assert.equal(r.status,503,label);assert.ok(['film_person_held','film_person_unavailable'].includes(r.body.code),label+': '+r.body.code);assert.deepEqual(puts,[],label);
  assert.equal(r.body.code,code,label);
 }
 const {db}=seeded();
 const broken={...db,prepare(sql){if(/FROM film_external_id/.test(sql))throw new Error('D1_ERROR: outage');return db.prepare(sql);}};
 refusedWithoutWrite(await post({DB:broken,BUCKET:bucket},{tmdbId:'10',watched:true}),503,'canonical_read_unavailable','claim read fails');
 refusedWithoutWrite(await post(strict({BUCKET:bucket}),{tmdbId:'10',watched:true}),503,'film_person_unavailable','no D1 binding');
 refusedWithoutWrite(await post(standins({BUCKET:bucket}),{tmdbId:'10',watched:true}),503,'canonical_read_not_authoritative','the local stand-in holds no canonical store');
 // The marker moves between the reads and the answer.
 const moving=seeded();let moved=false;
 const racing={...moving.db,prepare(sql){if(!moved&&/FROM film_redirect/.test(sql)){moved=true;moving.db.sql("UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");}return moving.db.prepare(sql);}};
 refusedWithoutWrite(await post({DB:racing,BUCKET:bucket},{tmdbId:'10',watched:true}),503,'film_person_generation_moved','marker moved');assert.ok(moved);
}
// 4. Bounded: the statements of the check do not depend on the number of Films or claims.
{
 const run=async extra=>{const {db,statements}=seeded(OPEN,extra);assert.equal((await post({DB:db,BUCKET:bucket},{tmdbId:'10',watched:true})).status,200);return [...statements];};
 const small=await run(''),large=await run(Array.from({length:400},(_,n)=>film('x'+n,1000+n)).join(''));
 assert.deepEqual(large,small);
 assert.ok(small.length<=12,'statement count '+small.length);
 assert.equal(small.filter(sql=>/FROM film_external_id/.test(sql)).length,1);
}
// 5. The client shows no success for a refusal: only an ok answer with a boolean `watched` is a success; 409 and 503 become the card's error.
{
 const app=fs.readFileSync('public/app.js','utf8');
 const body=app.slice(app.indexOf('async function postWatchedMark'),app.indexOf('async function markFindWatched'));
 assert.match(body,/!response\.ok\|\|!data\|\|typeof data\.watched!=='boolean'\)throw new Error\(/,'a refusal throws instead of returning');
 assert.match(body,/film_not_in_catalog'\?[^:]+:'Не удалось сохранить, попробуй ещё раз'/,'an unavailable answer (503) is the generic retry error, never the missing-film message');
}
console.log('Catalog watched: POST accepts a canonical Film only, reads no catalog or publication, and fails closed with honest codes and no write');
