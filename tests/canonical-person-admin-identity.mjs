import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-764: admin people dictionaries and the retained D1 person identity route read by canonical_person_authority mode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import {webcrypto} from 'node:crypto';
import {mintSplitPersonId} from '../src/domain/canonical-person-membership.js';
import {FILM_IDS_SQL} from '../src/canonical-person-reader.js';
import {PERSON_FILM_SEEK} from '../src/canonical-catalog-reader.js';
import {scoped,scopePersonIdentity} from '../scripts/bundle-scope.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-admin-identity-'));
const file=path.join(root,'d1.sqlite');
const sqlite=(text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
for(const name of names){try{sqlite(fs.readFileSync('migrations/'+name,'utf8'));}catch(error){throw new Error(name+': '+error.message);}}
const T='2026-12-14T09:00:00.000Z';
sqlite(`
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES
 ('film:live',1,'tmdb:1','Live','${T}'),('film:old',1,'tmdb:2','Old','${T}');
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES
 ('person:actor/ann','actor/ann',1,'${T}'),('person:actor/bob','actor/bob',1,'${T}'),
 ('person:tmdb_actor/42','tmdb_actor/42',1,'${T}'),('person:actor/zoe','actor/zoe',1,'${T}');
INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES
 ('person:actor/ann','localization','reviewed','owner','1','{"language":"ru"}','Анна','owner','${T}'),
 ('person:actor/bob','localization','reviewed','wikidata','1',NULL,'Боб','automatic','${T}');
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;
UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;
UPDATE film_person_authority SET mode='d1',generation=2,cutover='open' WHERE id=1;
INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:live','${T}');
INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES
 ('person:actor/ann','person:actor/ann','letterboxd','${T}','${T}'),
 ('person:actor/bob','person:actor/ann','letterboxd','${T}','${T}'),
 ('person:tmdb_actor/42','person:actor/ann','tmdb','${T}','${T}'),
 ('person:actor/zoe','person:actor/zoe','letterboxd','${T}','${T}');
INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES
 ('person:actor/zoe','person:actor/zoe','tmdb_person','42',1,0,'letterboxd','bridge','${T}');
INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES
 ('film:live','person:actor/ann','person:actor/ann','actor','legacy',0,'${T}'),
 ('film:old','person:actor/ann','person:actor/ann','actor','legacy',0,'${T}');
INSERT INTO person_redirect (from_id,to_person_id,at) VALUES
 ('person:actor/old','person:actor/ann','${T}'),
 ('person:actor/bob','person:actor/ann','${T}');
`);
const env={DB:d1Standin(file)};
const ctx=vm.createContext({Response,Request,URL,JSON,Promise,Number,String,Math,Map,Set,Error,console,crypto:webcrypto,TextEncoder,Uint8Array,btoa,atob});
vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),ctx);
vm.runInContext(catalogReaderScope(ctx)+'\nglobalThis.CanonicalCatalogReader=CanonicalCatalogReader;',ctx);
vm.runInContext("const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8'}});\n"+fs.readFileSync('src/d1-enrichment.js','utf8')+'\n'+scopePersonIdentity()+'\n'+fs.readFileSync('src/catalog-d1.js','utf8')+'\nglobalThis.route=catalogD1Route;',ctx);
const reader=ctx.CanonicalCatalogReader;
const gate=await reader.catalogReaderGate(env);
const legacy=await reader.catalogPeopleFromD1(env,['actor/bob'],gate);
assert.equal(legacy['actor/bob'].name,'Боб');
assert.equal(legacy['actor/bob'].status,'reviewed');
sqlite(`UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;`);
const canonical=await reader.catalogPeopleFromD1(env,['actor/bob','actor/old'],gate);
assert.equal(canonical['actor/bob'].name,'Анна','a merged record shows the holder owner name');
assert.equal(canonical['actor/bob'].authority,'owner');
assert.equal(canonical['actor/old'].name,'Анна','a redirect resolves to the holder');
assert.equal(PERSON_FILM_SEEK,FILM_IDS_SQL,'the identity route uses the S7 distinct-Film seek');
assert.match(fs.readFileSync('src/canonical-catalog-reader.js','utf8'),/readCanonicalPerson/);
await assert.rejects(()=>reader.canonicalPersonRead(env,'person:actor/old',{mode:'legacy',generation:1}),error=>error.code==='canonical_read_unavailable');
const read=await reader.canonicalPersonRead(env,'person:actor/old',{mode:'canonical',generation:1});
assert.equal(read.id,'person:actor/ann','a retired id resolves to the holder');
assert.deepEqual(read.members,['person:actor/ann','person:actor/bob','person:tmdb_actor/42']);
assert.deepEqual(read.films.actor,['film:live']);
assert.equal(read.limitations.includes('retired_film_withheld'),true);
assert.equal(read.name.accepted,'Анна');
const old=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/old/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/old/identity'));
assert.equal(old.status,200);
const oldBody=await old.json();
assert.equal(oldBody.canonicalPersonId,'person:actor/ann');
assert.equal(oldBody.reference.humanId,'person:actor/ann');
assert.equal(String(oldBody.reference.humanId).startsWith('human:'),false);
assert.deepEqual(oldBody.reference.memberIds,['person:actor/ann','person:actor/bob','person:tmdb_actor/42']);
assert.equal(oldBody.films.actor.catalog.includes('film:old'),false);
assert.equal(oldBody.limitations.includes('retired_film_withheld'),true);
assert.equal(oldBody.bounded,false,'a withheld retired Film is named in limitations and does not discard the rest of a complete filmography');
assert.equal(oldBody.limitations.includes('retired_film_withheld'),true);
const ann=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/ann/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/ann/identity'));
const annBody=await ann.json();
const tmdb=annBody.reference.externalIds.find(row=>row.scheme==='tmdb_person'&&row.value==='42');
assert.equal(tmdb.effective,true,'a native key with no assertion row is the holder key');
assert.equal(tmdb.native,true);
assert.equal(annBody.reference.humanId,'person:actor/ann');
assert.equal(annBody.mode,'canonical');
assert.equal(annBody.generation,1);
sqlite(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:live','tmdb','1',1,0,NULL);`);
const typed=await (await ctx.route(new Request('https://iptv.test/api/d1/persons/person:actor/ann/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/person:actor/ann/identity'))).json();
assert.deepEqual(typed.films.actor.catalog,['tmdb:1'],'a proved movie claim is a typed key, including when the path repeats the person prefix');
assert.equal(typed.films.actor.catalog.includes('film:live'),false);
let filmReads=0;
const movingFilm=d1Standin(file,{onQuery:async text=>{if(text.includes("kind='film'")&&!/AS marker_rows/.test(text)&&++filmReads===2)sqlite(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:live',1,'${T}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`);}});
const movedFilm=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/ann/identity'),{DB:movingFilm,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/ann/identity'));
assert.equal(movedFilm.status,503,'a Film revision bump after the identity proof refuses the typed catalog');
const splitId=await mintSplitPersonId({splitId:'s:finds',recordIds:['person:actor/zoe']});
assert.match(splitId,/^person:h\/[0-9a-f]{24}$/);
const splitKey=splitId.slice(7);
sqlite(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${splitId}','${splitId}',1,'${T}');
INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${splitId}','${splitId}','letterboxd','${T}','${T}');
INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:live','${splitId}','${splitId}','director','legacy',0,'${T}');`);
const splitRoute=await (await ctx.route(new Request('https://iptv.test/api/d1/persons/'+splitKey+'/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/'+splitKey+'/identity'))).json();
assert.equal(splitRoute.recordId,splitId);
assert.deepEqual(splitRoute.films.director.catalog,['tmdb:1'],'a split-minted holder filters by its director credits');
assert.equal(splitRoute.bounded,false);
const client=vm.createContext({Date,Intl,Set,Map,URL,Promise,console,fetch:async()=>{throw new Error('no network');},document:{querySelector:()=>null,querySelectorAll:()=>[]}});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),client);
vm.runInContext('body='+JSON.stringify(splitRoute)+';route={field:"directors",role:"director",id:'+JSON.stringify(splitId)+'};findsSource={personReader:{mode:"canonical",generation:'+splitRoute.generation+'}};',client);
assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('findsPersonAccepted(body,route).director',client))),['tmdb:1'],'the client accepts the server body for the minted split id');
let claimReads=0;
const racingClaim=d1Standin(file,{onQuery:async text=>{if(/FROM film_external_id WHERE scheme IN \('tmdb','letterboxd'\) AND film_id IN/.test(text)&&++claimReads===2)sqlite(`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:other',1,NULL,'Other','${T}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:other','tmdb','1',0,1,NULL);INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:other',1,'${T}');`);}});
const racedClaim=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/ann/identity'),{DB:racingClaim,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/ann/identity'));
assert.equal(racedClaim.status,503,'a competing claim that lands during the identity proof is not returned as the earlier typed key');
const explain=sqliteSync([file],{input:`EXPLAIN QUERY PLAN SELECT f.film_id FROM json_each('[["tmdb","1"]]') j JOIN film_external_id f ON f.scheme=json_extract(j.value,'$[0]') AND f.value=json_extract(j.value,'$[1]');\n`,encoding:'utf8'});
assert.equal(explain.status,0,explain.stderr);
assert.match(explain.stdout,/SEARCH f USING INDEX film_external_id_by_scheme_value/,'competing claims seek the scheme and value index');
assert.doesNotMatch(explain.stdout,/SCAN film_external_id/);
const zoe=await (await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/zoe/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/zoe/identity'))).json();
const borrowed=zoe.reference.externalIds.find(row=>row.scheme==='tmdb_person');
assert.equal(borrowed.effective,false);
assert.equal(borrowed.holder,'other');
assert.equal(borrowed.holderPersonId,'person:actor/ann');
assert.equal(borrowed.assertions[0].trusted,true,'the raw assertion stays, and it is not the effective identity');
sqlite(`UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;`);
const rolled=await reader.catalogPeopleFromD1(env,['actor/bob'],gate);
assert.equal(rolled['actor/bob'].name,'Боб');
let shadowReads=0;
const legacyShadow=d1Standin(file,{onQuery:async text=>{if(/film_person_credit_record|person_record_alias|person_portrait_source/.test(text))shadowReads++;}});
const legacyRoute=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/bob/identity'),{DB:legacyShadow,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/bob/identity'));
assert.equal(shadowReads,0,'legacy identity reads no shadow row');
assert.equal(legacyRoute.status,200);
const legacyBody=await legacyRoute.json();
assert.deepEqual(legacyBody.reference.memberIds,['person:actor/bob']);
assert.equal(legacyBody.mode,'legacy');
assert.equal(legacyBody.generation,2);
assert.equal((await ctx.route(new Request('https://iptv.test/api/d1/persons/'+splitKey+'/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/'+splitKey+'/identity'))).status,404,'legacy mode does not accept a split-minted id');
let opened=false;
const opening=d1Standin(file,{onQuery:async text=>{if(!opened&&/from person where id/i.test(text)){opened=true;sqlite(`UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1`);}}});
const openedRoute=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/bob/identity'),{DB:opening,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/bob/identity'));
assert.equal(opened,true,'the legacy person lookup ran');
assert.equal(openedRoute.status,503,'a legacy read that becomes canonical before the response is refused');
sqlite(`UPDATE canonical_person_authority SET mode='legacy',generation=4 WHERE id=1;`);
sqlite(`UPDATE canonical_person_authority SET mode='canonical',generation=5 WHERE id=1;
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/raw','actor/raw',1,'${T}');
INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:actor/raw','person:actor/raw','letterboxd','${T}','${T}');
INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('person:actor/raw','person:actor/raw','name','Raw','letterboxd','original','${T}');`);
const missing=await reader.catalogPeopleFromD1(env,['actor/raw'],gate);
assert.equal(missing['actor/raw'],undefined,'an original with no accepted name is omitted');
sqlite(`UPDATE person_dimension SET authority='owner',source='owner',value='Борис' WHERE person_id='person:actor/bob';`);
const clash=await reader.catalogPeopleFromD1(env,['actor/ann'],gate);
assert.equal(clash['actor/ann'].conflict,true,'two owner names stay a conflict');
let flipped=false;
const racing=d1Standin(file,{onQuery:async text=>{if(!flipped&&text.includes('watchlist_film')){flipped=true;sqlite(`UPDATE canonical_person_authority SET mode='legacy',generation=6 WHERE id=1`);}}});
const raced=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/ann/identity'),{DB:racing,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/ann/identity'));
assert.equal(raced.status,503,'a mode change after the read and before the response is refused');
sqlite(`UPDATE canonical_person_authority SET mode='canonical',generation=7 WHERE id=1;`);
let stamps=0;
const splitting=d1Standin(file,{onQuery:async text=>{if(text.includes('group_concat(record_id,char(1))')&&++stamps===2)sqlite(`UPDATE person_record SET person_id='person:actor/zoe',updated_at='${T}' WHERE record_id='person:actor/bob';`);}});
const split=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/ann/identity'),{DB:splitting,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/ann/identity'));
assert.equal(split.status,503,'a membership split during the identity read is refused');
let proofs=0,splitRevision=false;
const revising=d1Standin(file,{onQuery:async text=>{
 if(/FROM canonical_revision WHERE/.test(text)&&!/group_concat/.test(text)&&!/AS marker_rows/.test(text))splitRevision=true;
 if(/FROM canonical_revision WHERE/.test(text)&&/group_concat\(record_id,char\(1\)\)/.test(text)&&++proofs===2)sqlite(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','person:actor/ann',1,'${T}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at;`);
}});
const revised=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/ann/identity'),{DB:revising,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/ann/identity'));
assert.equal(splitRevision,false,'mode, revision and membership are one statement');
assert.equal(revised.status,503,'a revision bump before the closing proof is refused');
sqlite(`UPDATE person_record SET person_id='person:actor/ann',updated_at='${T}' WHERE record_id='person:actor/bob';`);
let fences=0;
const wide=d1Standin(file,{onQuery:async text=>{if(text.includes('group_concat(record_id,char(1))'))fences++;}});
await reader.catalogPeopleFromD1({DB:wide},['actor/ann',...Array.from({length:1500},(_,i)=>'actor/gap-'+i)],gate);
assert.equal(fences,4,'two chunks recheck holder, revision, membership and name in one statement each');
let cross=0;
const crossing=d1Standin(file,{onQuery:async text=>{if(text.includes('group_concat(record_id,char(1))')&&++cross===3)sqlite(`UPDATE person_dimension SET value='Анна2',updated_at='${T}' WHERE person_id='person:actor/ann' AND dimension='localization';`);}});
await assert.rejects(()=>reader.catalogPeopleFromD1({DB:crossing},['actor/ann',...Array.from({length:1499},(_,i)=>'actor/gap-'+i),'actor/bob'],gate),error=>error.code==='canonical_read_unavailable');
sqlite(`UPDATE person_dimension SET value='Анна',updated_at='${T}' WHERE person_id='person:actor/ann' AND dimension='localization';`);
let moved=0;
const moving=d1Standin(file,{onQuery:async text=>{if(text.includes('group_concat(record_id,char(1))')&&++moved===2)sqlite(`UPDATE person_record SET person_id='person:actor/ann',updated_at='${T}' WHERE record_id='person:actor/raw';`);}});
await assert.rejects(()=>reader.catalogPeopleFromD1({DB:moving},['actor/raw'],gate),error=>error.code==='canonical_read_unavailable');
const heavy=path.join(root,'seek.sqlite');
fs.copyFileSync(file,heavy);
const rows=Array.from({length:20000},(_,i)=>`('film:live','person:actor/ann','person:actor/ann','actor','extra',${i+1},'${T}')`).join(',');
const inserted=sqliteSync(['-bail',heavy],{input:`PRAGMA foreign_keys=ON;\nINSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ${rows};\n`,encoding:'utf8'});
assert.equal(inserted.status,0,inserted.stderr);
const binds=["'person:actor/ann'","'actor'","''","'person:actor/ann'","'actor'","2"];
let bind=0;
const seekSteps=sqliteSync([heavy],{input:`.stats vmstep\n${PERSON_FILM_SEEK.replace(/\?/g,()=>binds[bind++])};\n`,encoding:'utf8'});
const steps=Number((/VM-steps: (\d+)/.exec(String(seekSteps.stdout))||[])[1]);
assert.ok(steps>0&&steps<20000,`the distinct-Film seek stays flat across 20000 ordinals (${steps})`);
console.log('canonical-person-admin-identity: ok');
