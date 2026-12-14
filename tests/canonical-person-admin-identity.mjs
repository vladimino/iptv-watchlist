// AIR-764: admin people dictionaries and the retained D1 person identity route read by canonical_person_authority mode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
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
 ('person:actor/ann','actor/ann',1,'${T}'),('person:actor/bob','actor/bob',1,'${T}');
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
 ('person:actor/bob','person:actor/ann','letterboxd','${T}','${T}');
INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES
 ('film:live','person:actor/ann','person:actor/ann','actor','legacy',0,'${T}'),
 ('film:old','person:actor/ann','person:actor/ann','actor','legacy',0,'${T}');
INSERT INTO person_redirect (from_id,to_person_id,at) VALUES
 ('person:actor/old','person:actor/ann','${T}'),
 ('person:actor/bob','person:actor/ann','${T}');
`);
const env={DB:d1Standin(file)};
const ctx=vm.createContext({Response,Request,URL,JSON,Promise,Number,String,Math,Map,Set,Error,console});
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
const read=await reader.canonicalPersonRead(env,'person:actor/old');
assert.equal(read.id,'person:actor/ann','a retired id resolves to the holder');
assert.deepEqual(read.members,['person:actor/ann','person:actor/bob']);
assert.deepEqual(read.films.actor,['film:live']);
assert.equal(read.limitations.includes('retired_film_withheld'),true);
assert.equal(read.name.accepted,'Анна');
const old=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/old/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/old/identity'));
assert.equal(old.status,200);
const oldBody=await old.json();
assert.equal(oldBody.canonicalPersonId,'person:actor/ann');
assert.equal(oldBody.reference.humanId,'person:actor/ann');
assert.equal(String(oldBody.reference.humanId).startsWith('human:'),false);
assert.deepEqual(oldBody.reference.memberIds,['person:actor/ann','person:actor/bob']);
assert.equal(oldBody.films.actor.catalog.includes('film:old'),false);
assert.equal(oldBody.limitations.includes('retired_film_withheld'),true);
assert.equal(oldBody.bounded,true);
sqlite(`UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;`);
const rolled=await reader.catalogPeopleFromD1(env,['actor/bob'],gate);
assert.equal(rolled['actor/bob'].name,'Боб');
const legacyRoute=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/bob/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/bob/identity'));
assert.equal(legacyRoute.status,200);
const legacyBody=await legacyRoute.json();
assert.deepEqual(legacyBody.reference.memberIds,['person:actor/bob']);
sqlite(`UPDATE canonical_person_authority SET mode='canonical',generation=3 WHERE id=1;
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/raw','actor/raw',1,'${T}');
INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:actor/raw','person:actor/raw','letterboxd','${T}','${T}');
INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('person:actor/raw','person:actor/raw','name','Raw','letterboxd','original','${T}');`);
const missing=await reader.catalogPeopleFromD1(env,['actor/raw'],gate);
assert.equal(missing['actor/raw'],undefined,'an original with no accepted name is omitted');
sqlite(`UPDATE person_dimension SET authority='owner',source='owner',value='Борис' WHERE person_id='person:actor/bob';`);
const clash=await reader.catalogPeopleFromD1(env,['actor/ann'],gate);
assert.equal(clash['actor/ann'].conflict,true,'two owner names stay a conflict');
let flipped=false;
const racing=d1Standin(file,{onQuery:async text=>{if(!flipped&&text.includes('watchlist_film')){flipped=true;sqlite(`UPDATE canonical_person_authority SET mode='legacy',generation=4 WHERE id=1`);}}});
const raced=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/ann/identity'),{DB:racing,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/ann/identity'));
assert.equal(raced.status,503,'a mode change after the read and before the response is refused');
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
