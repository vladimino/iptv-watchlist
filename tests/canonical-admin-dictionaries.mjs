// AIR-499: the canonical reader's Film titles and Person names at D1 `open`. The Admin snapshot that consumed them is removed (AIR-1032).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-canonical-admin-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const TO_OPEN="UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;",TO_HELD="UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;";
const MARKER={r2:'',prepared:VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;"};
MARKER.open=MARKER.prepared+TO_OPEN;MARKER.held=MARKER.open+TO_HELD;
const T='2026-11-16T10:00:00.000Z';
const SEED=`
INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:h95',1,'tmdb:7','Heat','${T}');
INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES
 ('film:h95',1,1995,NULL,NULL,NULL,'https://letterboxd.com/film/heat-1995/','[]',NULL,'{}',NULL,NULL,'${T}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES
 ('film:h95','letterboxd','h95',1,0,NULL),
 ('film:h95','tmdb','7',1,0,NULL);
INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES
 ('film:h95','localization','provisional','wikidata','p','{"sources":[]}',N'Жара','automatic','${T}');
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/mira-sol','actor/mira-sol',1,'${T}');
INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES
 ('person:actor/mira-sol','localization','reviewed','wikidata','p',NULL,N'Мира D1','automatic','${T}');
`.replace("N'Жара'","'Жара'").replace("N'Мира D1'","'Мира D1'");

let n=0;const BASE=new Map();
function database(state){
 const file=path.join(root,'a-'+(n++)+'.sqlite');
 const upTo=state==='legacy'?names.findIndex(name=>name.startsWith('0013')):names.length;
 if(!BASE.has(upTo)){const shared=process.env.CANONICAL_CATALOG_BASE_DIR,base=path.join(shared||root,'base-admin-'+upTo+'.sqlite');if(!(shared&&fs.existsSync(base)))sqlite(base,names.slice(0,upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));BASE.set(upTo,base);}
 fs.copyFileSync(BASE.get(upTo),file);
 if(state!=='legacy')sqlite(file,SEED);
 if(state==='unknown-read'){sqlite(file,MARKER.prepared);}
 else if(MARKER[state])sqlite(file,MARKER[state]);
 return file;
}
const standin=(file,state,extra={})=>d1Standin(file,{...extra,...(state==='unknown-read'?{rewrite:sql=>/FROM film_person_authority/.test(sql)?'SELECT nope FROM nowhere':sql}:{})});

{
 const reader=await import('../src/canonical-catalog-reader.js');
 const env={DB:standin(database('open'),'open')};
 const names=await reader.catalogPeopleFromD1(env,['actor/mira-sol'],await reader.catalogReaderGate(env));
 assert.equal(names['actor/mira-sol'].name,'Мира D1');
 assert.equal(names['actor/mira-sol'].status,'reviewed');
 assert.equal(names.missing,undefined);
 const heat=await reader.catalogMetadataFromD1(env,['h95'],await reader.catalogReaderGate(env));
 assert.equal(heat.h95.title,'Жара');
 assert.equal(heat.h95.original,'Heat');
}

// AIR-980: a dictionary-era Person name (reviewed or demoted) is no name in the legacy-mode admin snapshot either; an owner or automatic name still is.
{
 const reader=await import('../src/canonical-catalog-reader.js');
 const file=database('open');
 const add=id=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:${id}','${id}',1,'${T}');`;
 sqlite(file,add('actor/dict-reviewed')+add('actor/dict-demoted')+add('actor/owner-named')
  +`INSERT INTO person_dimension (person_id,dimension,status,source,provenance_json,value,authority,updated_at) VALUES
 ('person:actor/dict-reviewed','localization','reviewed','dictionary',NULL,'Словарь А','dictionary','${T}'),
 ('person:actor/dict-demoted','localization','provisional','dictionary','{"authority":"bridge","demotedFrom":"dictionary"}','Словарь Б',NULL,'${T}'),
 ('person:actor/owner-named','localization','reviewed','owner',NULL,'Владелец','owner','${T}');`);
 const env={DB:standin(file,'open')};
 const names=await reader.catalogPeopleFromD1(env,['actor/dict-reviewed','actor/dict-demoted','actor/owner-named'],await reader.catalogReaderGate(env));
 assert.equal(names['actor/dict-reviewed'],undefined);assert.equal(names['actor/dict-demoted'],undefined);
 assert.equal(names['actor/owner-named'].name,'Владелец');
}

console.log('canonical-admin-dictionaries: bounded D1 titles and Person names at open, reviewed names preserved, dictionary-era names are no name');
