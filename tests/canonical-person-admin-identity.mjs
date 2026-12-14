// AIR-764: admin people dictionaries and the retained D1 person identity route read by canonical_person_authority mode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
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
INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('person:actor/old','person:actor/ann','${T}');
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
const read=await reader.canonicalPersonRead(env,'person:actor/ann');
assert.equal(read.found,true);
assert.deepEqual(read.members,['person:actor/ann','person:actor/bob']);
assert.deepEqual(read.credits.map(row=>row.filmId),['film:live'],'a retired Film credit is not served');
assert.equal(read.name.name,'Анна');
const response=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/bob/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/bob/identity'));
assert.equal(response.status,200);
const body=await response.json();
assert.equal(body.reference.memberIds.includes('person:actor/ann'),true);
assert.equal(body.reference.memberIds.includes('person:actor/bob'),true);
assert.equal(body.films.actor.catalog.includes('film:old'),false);
sqlite(`UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;`);
const rolled=await reader.catalogPeopleFromD1(env,['actor/bob'],gate);
assert.equal(rolled['actor/bob'].name,'Боб');
const legacyRoute=await ctx.route(new Request('https://iptv.test/api/d1/persons/actor/bob/identity'),{DB:env.DB,FILM_PERSON_DB_OPTIONAL:'standin'},new URL('https://iptv.test/api/d1/persons/actor/bob/identity'));
assert.equal(legacyRoute.status,200);
const legacyBody=await legacyRoute.json();
assert.deepEqual(legacyBody.reference.memberIds,['person:actor/bob']);
console.log('canonical-person-admin-identity: ok');
