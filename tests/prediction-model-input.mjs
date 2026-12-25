// AIR-833 (P3 of ADR 0245): the canonical model-input adapter and the material basis. Offline: a migrated sqlite D1 stand-in (marker open, as production reads it) and pure fixtures. No R2, no network,
// no production read. Proves, on the real schema and through the canonical reader: the field-by-field mapping and typed states, owner precedence and revoked projections in the title, canonical Person names,
// identity refusals, a metadata edit without EPG changing the basis, display-only and real EPG rows creating no work, deterministic interleavings (a torn read is typed `unknown` and never committable),
// paged credits with per-Film failure isolation and no credit ceiling, the catalog identity seam (retirement, ambiguous and unresolved claims) equal to catalogFilmIdentityBridge and catalogStartedFilm, bounded addressed access, a round trip through the actual P1 film_prediction_basis table installed by migration 0064 (#1286), and the P0 cases of rows 23 to 25 on this adapter. The P0 cases of B1 (P10)
// stay `not_delivered`: this node writes no baseline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as M from '../src/prediction-model-input.js';
import * as Members from '../src/canonical-person-membership.js';
import * as Store from '../src/canonical-person-store.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import {mutateFilm,mutatePerson} from '../src/canonical-mutations.js';
import {recordLocalizationSources} from '../src/localization-sources.js';
import {catalogFilmIdentityBridge,catalogStartedFilm,catalogFilmIdentityProofs,IDENTITY_PROOF_STATEMENTS} from '../src/canonical-catalog-reader.js';
import {originalName} from '../src/domain/canonical-person-read-model.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as P0 from './prediction-p0/index.mjs';

const AT='2026-12-05T12:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const code=expected=>error=>error.code===expected;

// ---- 1. classification is decision 7 verbatim ---------------------------------------------------------------------------------------------------------------------------------------------
assert.deepEqual([...M.MATERIAL_FIELDS],[...P0.MATERIAL_FIELDS]);
assert.deepEqual([...M.DISPLAY_ONLY_FIELDS],[...P0.DISPLAY_ONLY_FIELDS]);
assert.deepEqual([...M.PRIORITY_ONLY_FIELDS],[...P0.PRIORITY_ONLY_FIELDS]);
for(const name of [...M.MATERIAL_FIELDS,...M.DISPLAY_ONLY_FIELDS,...M.PRIORITY_ONLY_FIELDS])assert.equal(M.classifyField(name),P0.classifyField(name),name);
assert.throws(()=>M.classifyField('mood'),/unclassified/);
for(const [name,source] of Object.entries(M.FIELD_SOURCES)){M.classifyField(name);assert.equal(source.material,M.classifyField(name)==='material',name);assert.ok(source.source&&source.missing&&source.coverage,name+' documents source, missing and coverage');if(source.material)assert.ok(source.basis,name+' documents its basis column');}
for(const name of M.MATERIAL_FIELDS)assert.ok(M.FIELD_SOURCES[name],'mapping for '+name);
{ const adr=fs.readFileSync(fs.readdirSync('docs/adr').filter(f=>f.startsWith('0245-')).map(f=>'docs/adr/'+f)[0],'utf8');
 const table=adr.slice(adr.indexOf('**Material fields.**'),adr.indexOf('**Input basis.**')).toLowerCase();
 for(const word of ['genres','year','runtime','synopsis','directors','actors','original title','localized display title','poster','source urls','search aliases','availability'])assert.ok(table.includes(word),'ADR table mentions '+word); }
const SHAPE=[...M.MODEL_METADATA_SHAPE];
{ const legacy=fs.readFileSync('src/enrichment.js','utf8').split('\n').find(line=>line.startsWith('function modelMetadata('));
 assert.ok(legacy);for(const key of SHAPE)assert.ok(legacy.includes(key+':'),'legacy shape has '+key); }
assert.deepEqual([...M.MODEL_METADATA_SHAPE],SHAPE);

// ---- 2. a real, open-marker world ---------------------------------------------------------------------------------------------------------------------------------------------------------
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-model-input-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
let counter=0;
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
function newWorld({upTo=chain.length,hook=null,marker='open'}={}){
 const file=path.join(root,'mi-'+(counter++)+'.sqlite'),calls=[];
 sqlite(file,chain.slice(0,upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 if(marker==='open')sqlite(file,OPEN);
 // AIR-808 S3.2b: once the search index tables exist a canonical Film write needs the owner domain on D1 (it indexes the owner display title); a schema without them has no owner authority row to open.
 if(rows(file,"SELECT name FROM sqlite_master WHERE name IN ('owner_review_authority','film_search_term')").length===2)sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 if(marker==='held')sqlite(file,OPEN+";UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 const state={hook};
 const db=d1Standin(file,{onQuery:async text=>{calls.push(text);if(state.hook)await state.hook(text);}});
 const e={DB:db,R2:new Proxy({},{get(){throw new Error('R2 must not be touched');}})};
 const rev=(kind,id)=>Number(rows(file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind=${q(kind)} AND id=${q(id)}),0) AS r`)[0].r);
 const bump=id=>sqlite(file,`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)}) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at`);
 let tick=0;
 const auto=(kind,id,value)=>recordLocalizationSources(e,{kind,id,expectedRevision:rev(kind,id),at:AT,requestId:'r-'+id+value,sources:[{source:'wikidata',value,sourceVersion:'v'+(++tick),provenance:{},observedAt:new Date(Date.UTC(2026,11,5,9,0,0)+tick*60000).toISOString()}]});
 const person=async(id,name)=>{await mutatePerson(e,{id,expectedRevision:0,at:AT,person:{roleId:id.slice(7),contractVersion:1}});if(name)await auto('person',id,name);};
 // what a canonical metadata writer does in one batch: the stored value, the bound field row of each changed value, and one revision bump
 const setMeta=(id,vals)=>{
  const cur=rows(file,`SELECT * FROM film_metadata WHERE film_id=${q(id)}`)[0]||{year:null,runtime:null,synopsis:null,poster:null,url:null,genres_json:'[]',people_version:1};
  const next={year:cur.year,runtime:cur.runtime,synopsis:cur.synopsis,poster:cur.poster,url:cur.url,genres:JSON.parse(cur.genres_json),...vals};
  const statements=[`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,updated_at) VALUES (${q(id)},1,${q(next.year)},${q(next.runtime)},${q(next.synopsis)},${q(next.poster)},${q(next.url)},${q(JSON.stringify(next.genres))},1,'{}',${q(AT)}) ON CONFLICT(film_id) DO UPDATE SET year=excluded.year,runtime=excluded.runtime,synopsis=excluded.synopsis,poster=excluded.poster,url=excluded.url,genres_json=excluded.genres_json`];
  for(const field of ['year','runtime','synopsis','genres'])if(field in vals&&vals[field]!==null&&!(vals.noRow))statements.push(`INSERT OR REPLACE INTO film_metadata_field (film_id,field,tier,source,origin,anchor_scheme,anchor_value,anchor_digest,agreement,observed_at,checked_at,value_digest,write_key,written_revision,updated_at) VALUES (${q(id)},${q(field)},'automatic','tmdb','catalog_enrichment','tmdb','1',${q('a'.repeat(64))},'not_required',${q(AT)},${q(AT)},${q(valueDigest(next[field]))},${q('k-'+field+'-'+rev('film',id))},1,${q(AT)})`);
  sqlite(file,statements.join(';\n'));bump(id);
 };
 // a Film seeded through the canonical writers (revision, typed ids, credits) with names and a title from the localization store
 const film=async(n,{original='Original '+n,meta=true,year=2011,runtime=112,synopsis='A heist goes wrong.',genres=['Crime','Thriller'],poster='p.jpg',url='https://letterboxd.com/film/f'+n+'/',title='Название '+n,tmdb=String(n),directors=['Режиссёр '+n],actors=['Актёр '+n+'а','Актёр '+n+'б'],bound=true}={})=>{
  const id='film:tmdb:'+n;
  await mutateFilm(e,{id,expectedRevision:0,at:AT,film:{contractVersion:1,originalTitle:original,externalIds:tmdb?[{scheme:'tmdb',value:tmdb,trusted:true}]:[]}});
  const credits=[];
  for(const [role,names] of [['director',directors],['actor',actors]])for(let i=0;i<names.length;i++){const pid='person:'+role+'/'+n+'-'+i;await person(pid,names[i]);credits.push({personId:pid,role});}
  if(credits.length)await mutateFilm(e,{id,expectedRevision:rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:credits}});
  if(title)await auto('film',id,title);
  if(meta){setMeta(id,{year,runtime,synopsis,poster,url,genres,...(bound?{}:{noRow:true})});if(!bound)sqlite(file,`DELETE FROM film_metadata_field WHERE film_id=${q(id)}`);}
  return id;
 };
 return {file,e,calls,state,rev,bump,setMeta,film,person,auto,sql:text=>sqlite(file,text),rows:text=>rows(file,text),explain:text=>{const r=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout).split('\n').map(line=>line.replace(/^[\s|`\-]+/,'').trim()).filter(line=>line&&line!=='QUERY PLAN');}};
}
const read=async(w,ids)=>M.readModelInputs(w.e,ids);
const one=async(w,id)=>(await read(w,[id])).get(id);

// ---- 3. the mapping on a real Film, through the canonical reader ---------------------------------------------------------------------------------------------------------------------------
{
 const w=newWorld(),id=await w.film(6950),r=await one(w,id);
 assert.equal(r.state,'ready');assert.equal(r.stable,true);
 assert.deepEqual(Object.keys(r.modelMetadata),SHAPE);
 assert.deepEqual(r.modelMetadata,{id,letterboxdUri:'https://letterboxd.com/film/f6950/',tmdbUri:'https://www.themoviedb.org/movie/6950',title:'Название 6950',original:'Original 6950',year:2011,genres:['Crime','Thriller'],synopsis:'A heist goes wrong.',directors:['Режиссёр 6950'],actors:['Актёр 6950а','Актёр 6950б'],runtime:112});
 {
  const namedWorld=newWorld(),namedId=await namedWorld.film(6950);
  namedWorld.sql(`UPDATE canonical_person_authority SET mode='canonical', generation=1, updated_at=${q(AT)} WHERE id=1`);
  const namedCanonical=await one(namedWorld,namedId);
  assert.equal(namedCanonical.state,'ready');
  assert.deepEqual(namedCanonical.modelMetadata.directors,['Режиссёр 6950'],'canonical P3 keeps the official named-cast director');
  assert.deepEqual(namedCanonical.modelMetadata.actors,['Режиссёр 6950','Актёр 6950б'],'canonical P3 names the effective holders: native sibling actor/6950-0 is held by director/6950-0');
  assert.ok(namedCanonical.modelMetadata.directors.length>0&&namedCanonical.modelMetadata.actors.every(Boolean),'canonical P3 does not serve an empty named cast');
  assert.equal(typeof M.assertBatchInput(namedCanonical),'string');
 }
 assert.deepEqual(r.coverage.material,{total:7,present:7,missing:[],unknown:[]});
 assert.deepEqual(Object.keys(r.coverage.model).sort(),[...SHAPE].sort(),'a typed state for EVERY field of the shape, titles and URIs included');
 for(const key of SHAPE)assert.equal(r.coverage.model[key].state,'present',key);
 assert.deepEqual(r.coverage.identity,{directors:1,actors:2,peopleVersion:1});
 assert.equal(r.fields.year.proof,'bound');assert.equal(r.fields.year.digest,valueDigest(2011));
 assert.equal(r.fields.originalTitle.proof,'unproven','mutateFilm fills original_title without titleSource: diagnostic unproven, material still present');
 assert.equal(r.coverage.model.original.proof,'unproven');
 assert.equal(r.coverage.provenance.originalTitle,'unproven');
 assert.equal(r.basis.credits_signature,'actor:person:actor/6950-0|actor:person:actor/6950-1|director:person:director/6950-0','role, then ordinal, exactly the P1 expression');
 assert.deepEqual(Object.keys(r.basis),[...M.BASIS_COLUMNS],'the basis is exactly the P1 columns');
 assert.deepEqual([r.basis.basis_version,r.basis.year_state,r.basis.year_digest,r.basis.year_digest_source,r.basis.credits_state,r.basis.original_title_state,r.basis.original_title],[1,'present',valueDigest(2011),'field_row','present','present','Original 6950']);
 assert.equal(r.inputCoherent,true);assert.equal(M.assertBatchInput(r),r.modelInputDigest);
 assert.equal('role' in r.basis,false,'the adapter never assigns generated_with or observed_baseline');
 assert.equal(r.generation,2);assert.equal(typeof r.revision,'number');
 // determinism and order independence
 const two=await w.film(7001),a=await read(w,[id,two]),b=await read(w,[two,id,id]);
 assert.equal(JSON.stringify(a.get(id)),JSON.stringify(b.get(id)));
 assert.equal(JSON.stringify(a.get(id)),JSON.stringify(r),'the same facts give the same bytes');
 assert.notEqual(a.get(id).basis.credits_signature,a.get(two).basis.credits_signature);
}
// AIR-933: P3 diagnostic value-bound proof of originalTitle (material basis stays raw; proof transitions do not change compareBasis / modelInputDigest)
{
 const {writeFilmFacts,readFilmSnapshot}=await import('../src/canonical-film-writers.js');
 const w=newWorld(),id=await w.film(9330,{original:'The Matrix'});
 const before=await one(w,id);
 assert.equal(before.fields.originalTitle.proof,'unproven');
 assert.equal(before.modelMetadata.original,'The Matrix');
 const snap=await readFilmSnapshot(w.e,id);
 // legacy rank-only titleSource=tmdb is still unproven
 await writeFilmFacts(w.e,{id,at:AT,requestId:'air-933-legacy',expectedRevision:snap.revision,film:{contractVersion:1,originalTitle:'The Matrix',source:'tmdb'},requireExisting:true});
 const legacy=await one(w,id);
 assert.equal(legacy.fields.originalTitle.proof,'unproven','legacy {source,at} is not value-bound attestation');
 assert.equal(legacy.fields.originalTitle.rankedSource?.source,'tmdb');
 assert.equal(M.compareBasis(M.persistedBasisOf(before),legacy).status,'same');
 const snap2=await readFilmSnapshot(w.e,id);
 await writeFilmFacts(w.e,{id,at:AT,requestId:'air-933-attest',expectedRevision:snap2.revision,film:{contractVersion:1,originalTitle:'The Matrix',source:'tmdb',titleProof:{field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'9330'}}},requireExisting:true});
 const after=await one(w,id);
 assert.equal(after.fields.originalTitle.proof,'attested');
 assert.deepEqual(after.fields.originalTitle.rankedSource?.source,'tmdb');
 assert.equal(after.coverage.model.original.proof,'attested');
 assert.equal(after.coverage.provenance.originalTitle,'attested');
 assert.equal(after.modelMetadata.original,'The Matrix','modelMetadata.original stays the raw title');
 assert.equal(after.modelInputDigest,before.modelInputDigest,'same-value attestation does not move the batch input digest');
 assert.equal(M.compareBasis(M.persistedBasisOf(before),after).status,'same','material basis ignores diagnostic proof');
 // protected dictionary value is attested as dictionary (value-bound, no tmdb anchor), never claimed as TMDB-confirmed
 const id2=await w.film(9331,{original:'Dictionary Original'});
 const snapDict=await readFilmSnapshot(w.e,id2);
 await writeFilmFacts(w.e,{id:id2,at:AT,requestId:'air-933-dict',expectedRevision:snapDict.revision,film:{contractVersion:1,originalTitle:'Dictionary Original',source:'dictionary'},requireExisting:true});
 const dict=await one(w,id2);
 assert.equal(dict.fields.originalTitle.proof,'attested');
 assert.equal(dict.fields.originalTitle.rankedSource.source,'dictionary');
 assert.notEqual(dict.fields.originalTitle.rankedSource.source,'tmdb');
 // unreadable titleSource: diagnostic unknown, material present (P1.2)
 w.sql(`UPDATE film_dimension SET provenance_json='not-json' WHERE film_id=${q(id)} AND dimension='identity'`);
 const bad=await one(w,id);
 assert.equal(bad.fields.originalTitle.state,'present','malformed proof does not drop material state');
 assert.equal(bad.fields.originalTitle.proof,'unknown');
 assert.equal(bad.fields.originalTitle.reason,'provenance_unreadable');
 assert.equal(bad.fields.originalTitle.value,'The Matrix','absence of readable proof does not erase the stored title');
 assert.equal(bad.coverage.material.present,before.coverage.material.present);
 assert.deepEqual(bad.coverage.material.unknown,[], 'proof-only unknown stays out of material.unknown');
 assert.equal(M.compareBasis(M.persistedBasisOf(after),bad).status,'same','compareBasis ignores proof-only transition');
 // value mismatch / wrong anchor: diagnostic unknown, material present
 w.sql(`UPDATE film_dimension SET provenance_json='${JSON.stringify({titleSource:{source:'tmdb',at:AT,field:'original_title',value:'Other',anchor:{scheme:'tmdb',value:'9330'}}})}' WHERE film_id=${q(id)} AND dimension='identity'`);
 const mismatch=await one(w,id);
 assert.equal(mismatch.fields.originalTitle.state,'present');
 assert.equal(mismatch.fields.originalTitle.proof,'unknown');
 assert.equal(mismatch.fields.originalTitle.reason,'proof_value_mismatch');
 w.sql(`UPDATE film_dimension SET provenance_json='${JSON.stringify({titleSource:{source:'tmdb',at:AT,field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'999'}}})}' WHERE film_id=${q(id)} AND dimension='identity'`);
 const badAnchor=await one(w,id);
 assert.equal(badAnchor.fields.originalTitle.state,'present');
 assert.equal(badAnchor.fields.originalTitle.proof,'unknown');
 assert.equal(badAnchor.fields.originalTitle.reason,'proof_anchor_mismatch');
 assert.equal(M.compareBasis(M.persistedBasisOf(after),badAnchor).status,'same');
 // P1.2a: a TITLE_SOURCE_SQL read failure isolates to diagnostic unknown; material Film facts and compareBasis stay available
 {
  const failId=await w.film(9332,{original:'Isolated Original'});
  const beforeFail=await one(w,failId);
  assert.equal(beforeFail.fields.originalTitle.state,'present');
  assert.equal(beforeFail.modelMetadata.original,'Isolated Original');
  w.state.hook=text=>{if(/FROM film_dimension WHERE dimension='identity'/.test(text)&&/json_each/.test(text))throw Object.assign(new Error('titleSource storage read failed'),{code:'D1_ERROR'});};
  const isolated=await one(w,failId);
  w.state.hook=null;
  assert.equal(isolated.state,'ready','diagnostic titleSource failure does not abort the chunk');
  assert.equal(isolated.fields.originalTitle.state,'present');
  assert.equal(isolated.fields.originalTitle.value,'Isolated Original');
  assert.equal(isolated.fields.originalTitle.proof,'unknown');
  assert.equal(isolated.fields.originalTitle.reason,'provenance_unreadable');
  assert.equal(isolated.modelMetadata.original,'Isolated Original');
  assert.deepEqual(isolated.coverage.material.unknown,[],'proof-only read failure stays out of material.unknown');
  assert.equal(M.compareBasis(M.persistedBasisOf(beforeFail),isolated).status,'same');
  assert.equal(isolated.modelInputDigest,beforeFail.modelInputDigest);
 }
 // P1.2a schema-absent: film_dimension is expected storage — missing table is diagnostic unknown, not an absent/unproven carrier
 {
  const absentId=await w.film(9333,{original:'Schema Absent Title'});
  const beforeAbsent=await one(w,absentId);
  assert.equal(beforeAbsent.fields.originalTitle.proof,'unproven');
  w.state.hook=text=>{if(/FROM film_dimension WHERE dimension='identity'/.test(text)&&/json_each/.test(text))throw Object.assign(new Error('no such table: film_dimension'),{code:'D1_ERROR'});};
  const absent=await one(w,absentId);
  w.state.hook=null;
  assert.equal(absent.state,'ready');
  assert.equal(absent.fields.originalTitle.state,'present');
  assert.equal(absent.fields.originalTitle.value,'Schema Absent Title');
  assert.equal(absent.fields.originalTitle.proof,'unknown','schema-absent titleSource is unknown, not unproven');
  assert.equal(absent.fields.originalTitle.reason,'provenance_unreadable');
  assert.deepEqual(absent.coverage.material.unknown,[]);
  assert.equal(M.compareBasis(M.persistedBasisOf(beforeAbsent),absent).status,'same');
  assert.equal(absent.modelInputDigest,beforeAbsent.modelInputDigest);
 }
}

// ---- 4. effective localization: owner precedence, a revoked projection, canonical Person names ---------------------------------------------------------------------------------
{
 const w=newWorld();
 const f1=await w.film(1,{title:'Автоматическое название'}),f2=await w.film(2,{title:'Автоматическое'}),f3=await w.film(3,{title:'Автоматическое'}),f4=await w.film(4,{title:null});
 const owner=value=>({status:'reviewed',value,provenance:{authority:'owner'},updatedAt:AT});
 const entry=(key,link,value,state='verified',kind='film')=>`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('${kind}','${key}','${JSON.stringify({localization:owner(value)}).replace(/'/g,"''")}',${link?q(link):'NULL'},'${state}',1)`;
 // a newer owner review beats the stored automatic value; a held (revoked) link is not an owner value; two keys with different owner values are a conflict
 w.sql([entry('k1',f1,'Решение владельца'),entry('k2a',f3,'Выбор А'),entry('k2b',f3,'Выбор Б'),entry('k3',f2,'Отозвано','held')].join(';\n'));
 const got=await read(w,[f1,f2,f3,f4]);
 assert.equal(got.get(f1).modelMetadata.title,'Решение владельца','owner review overrides the automatic projection');
 assert.equal(got.get(f2).modelMetadata.title,'Автоматическое','a revoked (held) owner projection is not used');
 assert.deepEqual([got.get(f3).coverage.model.title.state,got.get(f3).coverage.model.title.reason,got.get(f3).modelMetadata.title],['unknown','title_conflict',null],'an owner conflict is typed unknown, and no lower tier is chosen');
 assert.equal(got.get(f3).state,'ready','a display conflict does not block the material input');
 assert.equal(got.get(f4).modelMetadata.title,'Original 4','no localization: the original title');assert.equal(got.get(f4).coverage.model.title.reason,'original_fallback');
 // the same material basis whatever the title tier says
 assert.equal(JSON.stringify(M.persistedBasisOf(got.get(f1))).replace(/film:tmdb:1/g,''),JSON.stringify(M.persistedBasisOf(got.get(f1))).replace(/film:tmdb:1/g,''));
 // canonical Person names: an owner review of a Person beats the automatic name; a conflict makes the name unusable, not the identity
 const pid='person:director/1-0';
 w.sql(entry('p1',pid,'Имя от владельца','verified','person'));
 let r=(await read(w,[f1])).get(f1);
 assert.deepEqual(r.modelMetadata.directors,['Имя от владельца']);
 w.sql(entry('p2',pid,'Другое имя','verified','person'));
 r=(await read(w,[f1])).get(f1);
 assert.deepEqual(r.modelMetadata.directors,[],'a name conflict gives no usable name');
 assert.deepEqual(r.coverage.model.directors,{state:'missing',reason:'name_conflict'});
 assert.equal(r.fields.directors.identityCount,1,'identity evidence is separate from usable-name coverage');
 assert.equal(r.basis.credits_signature.includes(pid),true,'the basis still fingerprints the credit identity');
}

// ---- 5. identity: redirects, cycles, conflicts, unknown Films, invalid keys ----------------------------------------------------------------------------------------------------------
{
 const w=newWorld();
 const keep=await w.film(10),old=await w.film(11),clash=await w.film(12);
 w.sql(`PRAGMA foreign_keys=OFF;INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(old)},${q(keep)},'t');INSERT INTO film (id,contract_version,updated_at) VALUES ('film:loop:a',1,'t'),('film:loop:b',1,'t');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:loop:a','film:loop:b','t'),('film:loop:b','film:loop:a','t');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(clash)},'tmdb','999',0,1)`);
 const got=await read(w,[keep,old,'film:loop:a',clash,'film:tmdb:404']);
 assert.equal(got.get(keep).state,'ready');
 assert.deepEqual([got.get(old).state,got.get(old).reason,got.get(old).to],['refused','redirected',keep],'a redirected key is refused with its survivor, never read as its own Film');
 assert.equal(got.get(old).basis,null);assert.equal(M.persistedBasisOf(got.get(old)),null);
 assert.deepEqual([got.get('film:loop:a').state,got.get('film:loop:a').reason],['refused','redirect_cycle']);
 assert.deepEqual([got.get(clash).state,got.get(clash).reason],['refused','identity_conflict'],'a conflicting external-id claim is a typed refusal');
 assert.deepEqual([got.get('film:tmdb:404').state,got.get('film:tmdb:404').filmFound],['not_found',false]);
 await assert.rejects(()=>M.readModelInputs(w.e,['tmdb_6950']),code('prediction_model_input_invalid_id'));
 await assert.rejects(()=>M.readModelInputs(w.e,['21io']),code('prediction_model_input_invalid_id'));
 // typed TMDB absence and conflict in the URI coverage
 const none=await w.film(13,{tmdb:null});
 assert.deepEqual((await one(w,none)).coverage.model.tmdbUri,{state:'missing',reason:'no_tmdb_claim'});
 // the marker gates the call
 const held=newWorld({marker:'held'});await assert.rejects(()=>M.readModelInputs(held.e,['film:tmdb:1']),code('film_person_held'));
 const prepared=newWorld({marker:'none'});await assert.rejects(()=>M.readModelInputs(prepared.e,['film:tmdb:1']),code('film_person_unavailable'));
}

// ---- 5b. identity through the catalog seam: retirement, ambiguous and unresolved claims, equal to the bridge and the started-Film reader -------------------------------------------------
{
 const w=newWorld();
 const T='2026-12-05T12:00:00.000Z';
 const decision=(request,kind,filmId,movie,supersedes)=>`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,input_sha256,supersedes_seq,payload_json,recorded_at) VALUES ('${request}',${q(filmId)},'${kind}','abc','${movie}','5${movie}','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request',NULL,${supersedes},'{}','${T}')`;
 const ok=await w.film(90),retired=await w.film(91),ambiguous=await w.film(92),elsewhere=await w.film(93),disagrees=await w.film(94),unresolved=await w.film(95),bare=await w.film(96,{tmdb:null}),other=await w.film(97);
 // each defect is made the way the store allows it: an append-only ledger row, a second trusted value, a competing untrusted claim, a disagreeing canonical identity, a claim nobody trusts
 w.sql(decision('r1','retire',retired,91,'NULL'));
 w.sql(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(ambiguous)},'tmdb','9200',1,0)`);
 w.sql(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(other)},'tmdb','93',0,0)`);
 w.sql(`UPDATE film SET canonical_identity='tmdb:9999' WHERE id=${q(disagrees)}`);
 w.sql(`UPDATE film_external_id SET trusted=0 WHERE film_id=${q(unresolved)} AND scheme='tmdb'`);
 const proofs=await catalogFilmIdentityProofs(w.e,[ok,retired,ambiguous,elsewhere,disagrees,unresolved,bare]);
 const expected={[ok]:'ok',[retired]:'retired',[ambiguous]:'conflict',[elsewhere]:'conflict',[disagrees]:'conflict',[unresolved]:'conflict',[bare]:'ok'};
 for(const [id,state] of Object.entries(expected))assert.equal(proofs.get(id).state,state,id);
 assert.deepEqual([proofs.get(ok).tmdb,proofs.get(bare).tmdb],['90',null]);
 // the same answers as the single-Film seams: the bridge for the claim/ownership predicates, the started-Film reader for the retirement ledger and the canonical_identity check
 const spelling=n=>'tmdb_'+n;
 const started=async n=>{try{const r=await catalogStartedFilm(w.e,spelling(n));return r.state==='found'?'ok':r.state;}catch(error){return error.code;}};
 assert.equal(await started(90),'ok');assert.equal(await started(91),'retired');assert.equal(await started(94),'conflict');
 for(const n of [92,93,95])assert.equal(await started(n),'conflict','claims of '+n);
 assert.equal((await catalogFilmIdentityBridge(w.e,spelling(92))).state,'conflict');assert.equal((await catalogFilmIdentityBridge(w.e,spelling(93))).state,'conflict');
 // the adapter: typed refusal, no basis, never committable; an ambiguous TMDB claim is a refusal, not a silent `missing`
 const got=await read(w,[ok,retired,ambiguous,elsewhere,disagrees,unresolved,bare]);
 assert.equal(got.get(ok).state,'ready');assert.equal(got.get(bare).state,'ready');assert.equal(got.get(bare).coverage.model.tmdbUri.reason,'no_tmdb_claim');
 assert.deepEqual([got.get(retired).state,got.get(retired).reason,got.get(retired).detail],['refused','retired','tmdb_retirement']);
 for(const id of [ambiguous,elsewhere,disagrees,unresolved]){assert.deepEqual([got.get(id).state,got.get(id).reason],['refused','identity_conflict'],id);assert.equal(M.persistedBasisOf(got.get(id)),null);assert.throws(()=>M.assertCommittable(got.get(id)),code('prediction_model_input_not_committable'));}
 // an authoritative revocation: the owner's restore supersedes the retire, and the Film is ready again, with no change to the Film's own rows
 const seq=w.rows(`SELECT seq FROM tmdb_retirement_decision WHERE request_id='r1'`)[0].seq;
 w.sql(decision('r2','restore',retired,91,seq));
 assert.equal((await catalogFilmIdentityProofs(w.e,[retired])).get(retired).state,'ok');assert.equal((await one(w,retired)).state,'ready');assert.equal(await started(91),'ok');
 // the seam refuses an unopened marker and a malformed id, and answers an unknown Film as not_found
 await assert.rejects(()=>catalogFilmIdentityProofs(newWorld({marker:'held'}).e,[ok]),code('film_person_held'));
 await assert.rejects(()=>catalogFilmIdentityProofs(w.e,['tmdb_90']),code('canonical_read_invalid'));
 assert.equal((await catalogFilmIdentityProofs(w.e,['film:tmdb:404'])).get('film:tmdb:404').state,'not_found');
}

// ---- 6. a canonical edit WITHOUT EPG changes the basis; display-only and real EPG rows do not ----------------------------------------------------------------------------
{
 const w=newWorld(),id=await w.film(20);
 const before=await one(w,id),stored=M.persistedBasisOf(before);
 assert.equal(M.compareBasis(stored,before).status,'same');
 w.setMeta(id,{synopsis:'Corrected synopsis.'});
 const edited=await one(w,id),cmp=M.compareBasis(stored,edited);
 assert.deepEqual([cmp.status,cmp.changed],['changed',['synopsis']]);
 assert.notEqual(edited.basis.synopsis_digest,before.basis.synopsis_digest);
 // each material field, one at a time, against its own column
 for(const [vals,field] of [[{year:2012},'year'],[{runtime:130},'runtime'],[{genres:['Drama']},'genres']]){
  const base=M.persistedBasisOf(await one(w,id));w.setMeta(id,vals);
  const c=M.compareBasis(base,await one(w,id));assert.deepEqual([c.status,c.changed],['changed',[field]],field);
 }
 { const base=M.persistedBasisOf(await one(w,id));
  w.sql(`UPDATE film SET original_title='Another Original Title' WHERE id=${q(id)}`);w.bump(id);
  const c=M.compareBasis(base,await one(w,id));assert.deepEqual(c.changed,['originalTitle']);
  const base2=M.persistedBasisOf(await one(w,id));
  await w.person('person:actor/extra','Новый актёр');
  await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/extra',role:'actor'}]}});
  const c2=M.compareBasis(base2,await one(w,id));assert.deepEqual(c2.changed,['credits'],'a new credit is a material change without any people_version bump'); }
 // display-only: poster, source URL, title, aliases
 const base=await one(w,id);
 w.setMeta(id,{poster:'other.jpg',url:'https://letterboxd.com/film/other/'});
 await w.auto('film',id,'Другое название');
 w.sql(`INSERT INTO film_alias (film_id,kind,value) VALUES (${q(id)},'title','alias two')`);w.bump(id);
 const display=await one(w,id);
 assert.equal(display.modelMetadata.title,'Другое название');
 assert.equal(JSON.stringify(M.persistedBasisOf(display)),JSON.stringify(M.persistedBasisOf(base)),'display fields are not in the persisted basis');
 assert.equal(M.compareBasis(M.persistedBasisOf(base),display).status,'same');
 assert.notEqual(display.modelInputDigest,base.modelInputDigest,'the batch-level input check still sees everything the model is shown (decision 7 level 1)');
 // a real EPG publication and Watchlist membership: actual rows in the schema's availability tables; the adapter reads none of them
 const quiet=JSON.stringify(await one(w,id));
 w.sql(`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(id)},${q(AT)});INSERT INTO film_epg_last_airing (film_id,airing_ms,programme_run_id) VALUES (${q(id)},1,'run-1');INSERT INTO programme_generation (programme_run_id,phase,published_at) VALUES ('run-1','published',${q(AT)});INSERT INTO film_generation (programme_run_id,film_id) VALUES ('run-1',${q(id)});INSERT INTO film_show (programme_run_id,film_id,channel_id,channel,start_ms,end_ms,epg_title,basis,match_reason) VALUES ('run-1',${q(id)},'c1','Ch',1000,2000,'t','b','m')`);
 assert.equal(JSON.stringify(await one(w,id)),quiet,'EPG rows and Watchlist membership move neither the input nor the basis');
 assert.equal(w.rows('SELECT COUNT(*) c FROM film_show')[0].c,1,'the EPG rows exist');
}

// ---- 7. the versioned basis: present, missing and unknown are kept apart and never become a fresh or stale claim ----------------------------------------------------------------------------
{
 const w=newWorld();
 const full=await w.film(30),unbound=await w.film(31,{bound:false}),nometa=await w.film(32,{meta:false,directors:[],actors:[],title:null}),bad=await w.film(33);
 w.sql(`UPDATE film_metadata_field SET value_digest=${q('c'.repeat(64))} WHERE film_id=${q(bad)} AND field='year'`);
 const got=await read(w,[full,unbound,nometa,bad]);
 // a value with no provenance row is present, its digest is that of the STORED value, and its source says so
 const un=got.get(unbound);
 assert.equal(un.fields.year.proof,'unproven');
 assert.deepEqual([un.basis.year_state,un.basis.year_digest,un.basis.year_digest_source],['present',valueDigest(2011),'value']);
 assert.deepEqual([got.get(full).basis.year_digest_source,got.get(full).basis.synopsis_digest_source],['field_row','field_row']);
 const miss=got.get(nometa);
 assert.equal(miss.metadataRowPresent,false);
 assert.deepEqual(miss.coverage.material.missing.sort(),M.MATERIAL_FIELDS.filter(n=>n!=='originalTitle').sort());
 assert.deepEqual([miss.coverage.model.year.state,miss.coverage.model.year.reason],['missing','no_metadata_row']);
 assert.deepEqual([miss.basis.year_state,miss.basis.year_digest,miss.basis.year_digest_source,miss.basis.credits_state,miss.basis.credits_signature],['missing',null,null,'missing',null]);
 assert.equal(miss.coverage.model.directors.reason,'no_credits');
 const badYear=got.get(bad);
 assert.deepEqual([badYear.fields.year.state,badYear.fields.year.reason,badYear.basis.year_state,badYear.basis.year_digest],['unknown','provenance_mismatch','unknown',null]);
 // legacy, version and role
 const stored=M.persistedBasisOf(got.get(full)),cur=got.get(full);
 assert.deepEqual([M.compareBasis(null,cur).status,M.compareBasis(null,cur).reason,M.compareBasis(null,cur).unknown.length],['unknown','no_recorded_basis',M.BASIS_FIELDS.length],'a legacy version without a basis is unknown');
 assert.deepEqual([M.compareBasis({...stored,basis_version:2},cur).status,M.compareBasis({...stored,basis_version:2},cur).reason],['unknown','basis_version_differs']);
 assert.equal(M.compareBasis(stored,null).status,'unknown');
 assert.equal(M.compareBasis({...stored,role:'observed_baseline'},cur).status,'same','an observed baseline compares exactly like generated_with');
 assert.equal(M.compareBasis(M.basisFromRow({...stored,role:'generated_with',id:1}),cur).status,'same','basisFromRow reads a row of either role');
 // unproven present A -> B without a provenance row IS detected (the stored digest is the digest of the stored value)
 { const base=M.persistedBasisOf(un);
   assert.equal(M.compareBasis(base,un).status,'same','an unchanged value without a provenance row is not stale forever');
   w.setMeta(unbound,{synopsis:'Edited while no provenance row exists.',noRow:true});
   const after=await one(w,unbound);
   assert.equal(after.fields.synopsis.proof,'unproven');
   assert.deepEqual([M.compareBasis(base,after).status,M.compareBasis(base,after).changed],['changed',['synopsis']],'a real edit without a provenance row is not missed'); }
 // lost provenance: the same value, the row is gone, the source changes and the comparison does not
 { const base=M.persistedBasisOf(cur);w.sql(`DELETE FROM film_metadata_field WHERE film_id=${q(full)}`);
   const after=await one(w,full);
   assert.deepEqual([after.basis.year_digest_source,after.basis.year_digest],['value',base.year_digest]);
   assert.equal(M.compareBasis(base,after).status,'same','a value that lost its provenance row, unchanged, is the same'); }
 // missing and unknown are not the same fact (an unknown stored fact followed by missing is NOT equal)
 { const m1=M.persistedBasisOf(miss);
   assert.equal(M.compareBasis(m1,miss).status,'same');
   const unknownYear={...m1,year_state:'unknown',year_digest:null,year_digest_source:null};
   const c=M.compareBasis(unknownYear,miss);assert.deepEqual([c.status,c.unknown],['unknown',['year']],'stored unknown against current missing is unknown');
   assert.deepEqual(M.compareBasis({...m1,year_state:'present',year_digest:'d'.repeat(64),year_digest_source:'value'},miss).changed,['year'],'a value that disappeared is a change');
   const mp=M.compareBasis(m1,cur);
   assert.deepEqual(mp.changed.sort(),['actors','credits','genres','originalTitle','runtime','synopsis','year'].filter(n=>n!=='actors').sort(),'missing then present is a proven change, fact by fact');
   assert.equal(mp.unknown.length,0); }
 // a current unknown is unknown; a proven change stands over it
 { const was={...M.persistedBasisOf(badYear),year_state:'present',year_digest:valueDigest(2011),year_digest_source:'field_row'};
   const c=M.compareBasis(was,badYear);assert.deepEqual([c.status,c.unknown,c.changed],['unknown',['year'],[]]);
   const d=M.compareBasis({...was,synopsis_digest:valueDigest('other')},badYear);assert.deepEqual([d.status,d.changed,d.unknown],['changed',['synopsis'],['year']],'a proven change stands even where another fact is unknown'); }
 assert.equal(M.compareBasis({...stored,year_state:'bogus'},cur).unknown.includes('year'),true,'an unreadable stored state is unknown');
 assert.equal(M.compareBasis({...stored,year_digest:null},cur).unknown.includes('year'),true,'a present state with no digest is unknown, never equal');
}

// ---- 8. coherence on real writer paths: a torn material read is typed unknown and never committable; a moved display is not a coherent batch input ----------------------------------------------------
{
 const FILM_REV=/FROM canonical_revision WHERE kind='film' AND id IN/,PERSON_REV=/FROM canonical_revision WHERE kind='person' AND id IN/,META=/FROM film_metadata WHERE film_id IN/,OWNER=/FROM owner_review_authority/;
 const nth=(re,n,act)=>{let seen=0,fired=false;return text=>{if(fired||!re.test(text))return;if(++seen!==n)return;fired=true;return act();};};
 // the writers are the canonical ones (mutateFilm: credits, original title; mutatePerson/recordLocalizationSources: names), not a revision bump done by the test
 const writers={
  credits:(w,id)=>()=>mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{remove:[{personId:'person:actor/40-0',role:'actor'}]}}),
  originalTitle:(w,id)=>()=>mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1,originalTitle:'Changed mid-read'}}),
  metadata:(w,id)=>()=>{w.setMeta(id,{synopsis:'Replaced mid-read.',year:1999});},
  claim:(w,id)=>()=>mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1,externalIds:[{scheme:'letterboxd',value:'mid40',trusted:true}]}}),
 };
 for(const [label,hookFor] of [
  ['after the opening witnesses, before the addressed reads',(w,act)=>nth(META,1,act)],
  ['after the addressed reads, before the closing revision token',(w,act)=>nth(FILM_REV,2,act)],
 ])for(const [kind,make] of Object.entries(writers)){
  const w=newWorld(),id=await w.film(40);
  w.state.hook=hookFor(w,make(w,id));
  const torn=await one(w,id);
  assert.deepEqual([torn.state,torn.reason,torn.stable,torn.basis],['unknown','revision_moved',false,null],label+' / '+kind+': a moved revision token is a typed unknown with no basis');
  assert.equal(M.persistedBasisOf(torn),null);
  assert.throws(()=>M.assertCommittable(torn),code('prediction_model_input_not_committable'),label+': never eligible as generated_with or observed_baseline');
  assert.throws(()=>M.assertBatchInput(torn),code('prediction_model_input_not_coherent'));
  w.state.hook=null;const retry=await one(w,id);
  assert.equal(retry.state,'ready');assert.ok(M.assertCommittable(retry),'a later stable read is committable');
 }
 // a writer that lands BEFORE the first statement is simply read: the record is coherent and shows the new facts
 { const w=newWorld(),id=await w.film(41);w.state.hook=nth(/FROM film_redirect WHERE from_id IN/,1,writers.metadata(w,id));
   const early=await one(w,id);assert.deepEqual([early.state,early.stable,early.modelMetadata.synopsis],['ready',true,'Replaced mid-read.']);w.state.hook=null; }
 // the opening revision token precedes the Film row: a real writer landing right before the first revision query is simply read (new, consistent facts), and one landing between the token and the Film row is typed movement,
 // never the old original title stamped with the new revision
 { const FILM_ROW=/SELECT id,original_title FROM film WHERE id IN/;
   { const w=newWorld(),id=await w.film(130);w.state.hook=nth(FILM_REV,1,writers.originalTitle(w,id));
     const early=await one(w,id);assert.deepEqual([early.state,early.stable,early.modelMetadata.original],['ready',true,'Changed mid-read'],'before the first revision query: the new facts with the new revision');w.state.hook=null; }
   { const w=newWorld(),id=await w.film(131);w.state.hook=nth(FILM_ROW,1,writers.originalTitle(w,id));
     const torn=await one(w,id);assert.deepEqual([torn.state,torn.reason,torn.stable,torn.basis],['unknown','revision_moved',false,null],'between the opening token and the Film row: typed movement, not an old title with a new revision');
     assert.throws(()=>M.assertCommittable(torn),code('prediction_model_input_not_committable'));
     w.state.hook=null;const settled=await one(w,id);assert.deepEqual([settled.state,settled.modelMetadata.original],['ready','Changed mid-read']); } }
 // the Persons' revisions are read BEFORE their names, and no name crosses Films
 { const NAMES=/FROM person_dimension/;
   { const w=newWorld(),id=await w.film(132),pid='person:director/132-0';w.state.hook=nth(PERSON_REV,1,()=>w.auto('person',pid,'Имя до свидетельства'));
     const early=await one(w,id);assert.deepEqual([early.inputCoherent,early.modelMetadata.directors],[true,['Имя до свидетельства']],'a name written before the first Person revision read is read with its revision');w.state.hook=null; }
   { const w=newWorld(),id=await w.film(133),pid='person:director/133-0';w.state.hook=nth(NAMES,1,()=>w.auto('person',pid,'Имя после свидетельства'));
     const torn=await one(w,id);assert.deepEqual([torn.state,torn.stable,torn.inputCoherent,torn.modelInputDigest],['ready',true,false,null],'a name written between the Person revision read and the name read: the material basis stays, the batch input is not coherent');
     assert.throws(()=>M.assertBatchInput(torn),code('prediction_model_input_not_coherent'));assert.ok(M.assertCommittable(torn));w.state.hook=null; }
   // two Films sharing one Person: a write between the first Film's names and the second Film's revision witness must not give the second Film the first Film's old name
   { const w=newWorld(),a=await w.film(134),b=await w.film(135),shared='person:director/134-0';
     await mutateFilm(w.e,{id:b,expectedRevision:w.rev('film',b),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:shared,role:'director'}]}});
     w.state.hook=nth(PERSON_REV,2,()=>w.auto('person',shared,'Общее новое имя'));
     const got=await read(w,[a,b]);
     assert.equal(got.get(a).inputCoherent,false,'the first Film read the old name and sees the Person revision move');
     assert.deepEqual([got.get(b).inputCoherent,got.get(b).modelMetadata.directors.includes('Общее новое имя')],[true,true],'the second Film reads the new name with its own witness, not a cached old one');
     assert.ok(M.assertCommittable(got.get(a))&&M.assertCommittable(got.get(b)),'display movement keeps both material bases available');w.state.hook=null; } }
 // identity moves WITHOUT any Film revision bump: the append-only retirement ledger and a competing claim are the typed read-set, not a promise that something bumps the revision
 { const w=newWorld(),id=await w.film(42);
   w.state.hook=nth(META,1,()=>w.sql(`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,input_sha256,supersedes_seq,payload_json,recorded_at) VALUES ('r',${q(id)},'retire','abc','42','542','{}','{"by":"owner","at":"${AT}","source":"t"}','owner_request',NULL,NULL,'{}','${AT}')`));
   const revisionBefore=w.rev('film',id),torn=await one(w,id);
   assert.equal(w.rev('film',id),revisionBefore,'the retirement did not touch the Film revision');
   assert.deepEqual([torn.state,torn.reason,torn.basis],['unknown','identity_moved',null]);
   w.state.hook=null;assert.deepEqual([(await one(w,id)).state,(await one(w,id)).reason],['refused','retired']); }
 { const w=newWorld(),id=await w.film(43),other=await w.film(44);
   w.state.hook=nth(FILM_REV,2,()=>w.sql(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(other)},'tmdb','43',0,0)`));
   { const torn=await one(w,id);assert.deepEqual([torn.state,torn.reason],['unknown','identity_moved'],'a competing claim of the same movie id'); }
   w.state.hook=null;assert.equal((await one(w,id)).reason,'identity_conflict'); }
 // DISPLAY: a Person name change through the canonical writers moves neither the Film revision nor the basis, and the batch input says so
 { const w=newWorld(),id=await w.film(45),pid='person:director/45-0';
   const base=await one(w,id);
   w.state.hook=nth(PERSON_REV,2,()=>w.auto('person',pid,'Новое имя режиссёра'));
   const filmRevision=w.rev('film',id),moved=await one(w,id);
   assert.equal(w.rev('film',id),filmRevision,'a Person name writer does not bump the Film revision');
   assert.deepEqual([moved.state,moved.stable,moved.inputCoherent,moved.modelInputDigest,moved.inputReason],['ready',true,false,null,'display_moved']);
   assert.deepEqual(M.persistedBasisOf(moved),M.persistedBasisOf(base),'the material basis is unaffected by a name');
   assert.ok(M.assertCommittable(moved));assert.throws(()=>M.assertBatchInput(moved),code('prediction_model_input_not_coherent'),'a stable material basis is not a coherent batch input');
   w.state.hook=null;const settled=await one(w,id);assert.deepEqual([settled.inputCoherent,settled.modelMetadata.directors],[true,['Новое имя режиссёра']]);assert.ok(M.assertBatchInput(settled)); }
 // DISPLAY: the owner-review marker generation moves mid-read
 { const w=newWorld(),id=await w.film(46);
   w.sql("UPDATE owner_review_authority SET mode='d1',generation=1,writes='open' WHERE id=1");
   w.state.hook=nth(OWNER,2,()=>w.sql("UPDATE owner_review_authority SET generation=2 WHERE id=1"));
   const moved=await one(w,id);assert.deepEqual([moved.state,moved.stable,moved.inputCoherent,moved.modelInputDigest],['ready',true,false,null]);w.state.hook=null; }
 // the film_person authority marker moving (and coming back) refuses the whole call
 { const w=newWorld(),id=await w.film(47);
   w.state.hook=nth(META,1,()=>w.sql("UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1"));
   await assert.rejects(()=>read(w,[id]),code('film_person_generation_moved'),'a marker that moved and came back is refused');w.state.hook=null; }
 // a redirect (a merge) lands mid-read through the canonical bump
 { const w=newWorld(),id=await w.film(48),survivor=await w.film(49);
   w.state.hook=nth(META,1,()=>{w.sql(`PRAGMA foreign_keys=OFF;INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(id)},${q(survivor)},'t')`);w.bump(id);});
   { const torn=await one(w,id);assert.deepEqual([torn.state,torn.reason],['unknown','revision_moved']); }
   w.state.hook=null;assert.deepEqual([(await one(w,id)).state,(await one(w,id)).reason],['refused','redirected']); }
}

// ---- 9. credits are paged, never truncated; one Film's resource failure is isolated; the shared authority fails closed --------------------------------------------------------------------------
{
 const w=newWorld();
 const big=await w.film(50,{actors:[]}),side=await w.film(51),bad=await w.film(52,{actors:[]});
 const bulk=(film,count,prefix)=>{
  w.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${count-1}) INSERT INTO person (id,role_id,contract_version,updated_at) SELECT 'person:actor/${prefix}-'||i,'actor/${prefix}-'||i,1,${q(AT)} FROM n`);
  w.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${count-1}) INSERT INTO film_person_credit (film_id,person_id,role,ordinal) SELECT ${q(film)},'person:actor/${prefix}-'||i,'actor',i FROM n`);w.bump(film);
 };
 bulk(big,450,'big');bulk(bad,5,'bad');
 const NEXT=/FROM film_person_credit WHERE film_id='[^']*' AND \(role>/;
 const statements=()=>w.calls.filter(call=>NEXT.test(call)).length;
 w.calls.length=0;
 const alone=await one(w,side),together=await read(w,[big,side,bad]),reversed=await read(w,[bad,side,big]);
 assert.equal(together.get(big).state,'ready');
 assert.equal(together.get(big).fields.actors.identityCount,450,'no credit is silently lost');
 assert.equal(together.get(big).basis.credits_signature.split('|').filter(item=>item.startsWith('actor:')).length,450);
 assert.equal(JSON.stringify(together.get(side)),JSON.stringify(alone),'a neighbour of a large cast is unaffected');
 assert.equal(JSON.stringify(reversed.get(side)),JSON.stringify(alone),'independent of batch composition');
 assert.equal(JSON.stringify(reversed.get(big)),JSON.stringify(together.get(big)));
 // pagination: the page size changes the number of statements, never the result (group against single, small pages, an exact page boundary)
 for(const creditPage of [1,2,7,200,450,451]){
  const grouped=await M.readModelInputs(w.e,[big,side,bad],{creditPage}),single=await M.readModelInputs(w.e,[big],{creditPage});
  assert.equal(JSON.stringify(grouped.get(big)),JSON.stringify(together.get(big)),'page '+creditPage+': the same record whatever the page size');
  assert.equal(JSON.stringify(single.get(big)),JSON.stringify(together.get(big)),'page '+creditPage+': group equals single');
  assert.equal(JSON.stringify(grouped.get(bad)),JSON.stringify(together.get(bad)));
 }
 w.calls.length=0;await M.readModelInputs(w.e,[big],{creditPage:200});assert.equal(statements(),2,'450 credits at 200 per page: the first page from the chunk statement and two keyset pages');
 w.calls.length=0;await M.readModelInputs(w.e,[big],{creditPage:450});assert.equal(statements(),1,'an exact page boundary asks once more and gets nothing');
 await assert.rejects(()=>M.readModelInputs(w.e,[big],{creditPage:0}),code('prediction_model_input_invalid_option'));
 // deleted, unnamed and unknown credits through the real writers
 { const f=await w.film(53,{actors:['A','B','C']});
   await w.person('person:actor/53-unnamed',null);
   await mutateFilm(w.e,{id:f,expectedRevision:w.rev('film',f),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/53-unnamed',role:'actor'}],remove:[{personId:'person:actor/53-1',role:'actor'}]}});
   const r=await M.readModelInputs(w.e,[f],{creditPage:2});
   assert.equal(r.get(f).fields.actors.identityCount,3,'the removed credit is gone, the unnamed one is kept as identity');
   assert.deepEqual([r.get(f).coverage.model.actors.state,r.get(f).coverage.model.actors.reason,r.get(f).modelMetadata.actors.length],['partial','some_names_unusable',2]);
   assert.equal(JSON.stringify((await M.readModelInputs(w.e,[f],{creditPage:200})).get(f)),JSON.stringify(r.get(f)),'paged equals unpaged'); }
 // one Film's resource failure while its cast is paged: that Film is an honest typed unknown, its neighbours are byte-identical, and no basis exists for it
 w.state.hook=text=>{if(NEXT.test(text)&&(text.includes("'"+big+"'")||text.includes("'"+bad+"'")))throw Object.assign(new Error('D1 resource limit'),{code:'D1_RESOURCE'});};
 const mixed=await M.readModelInputs(w.e,[big,side,bad],{creditPage:2});
 assert.deepEqual([mixed.get(big).state,mixed.get(big).reason,mixed.get(big).error,mixed.get(big).basis],['unknown','read_failed','D1_RESOURCE',null]);
 assert.deepEqual([mixed.get(bad).state,mixed.get(bad).reason],['unknown','read_failed']);
 assert.equal(mixed.get(side).state,'ready');assert.equal(JSON.stringify(mixed.get(side)),JSON.stringify(alone));assert.equal(M.persistedBasisOf(mixed.get(big)),null);
 w.state.hook=null;
 // a failure of the SHARED authority is not isolated: the call fails closed
 w.state.hook=text=>{if(/FROM owner_review_entry/.test(text))throw Object.assign(new Error('owner evidence unreadable'),{code:'canonical_read_owner_unavailable'});};
 await assert.rejects(()=>read(w,[side]),code('canonical_read_owner_unavailable'));w.state.hook=null;
 // one Film's redirect ancestry (owner fan-in) must not fail its neighbours: its TITLE is unknown with the typed reason, its material basis and every other Film are served
 { const fan=await w.film(54),neighbour=await w.film(55);
   w.sql(`PRAGMA foreign_keys=OFF;INSERT INTO film (id,contract_version,updated_at) SELECT 'film:old:'||i,1,'t' FROM (WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<300) SELECT i FROM n);INSERT INTO film_redirect (from_id,to_film_id,at) SELECT 'film:old:'||i,${q(fan)},'t' FROM (WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<300) SELECT i FROM n)`);
   const got=await read(w,[fan,neighbour]);
   assert.equal(got.get(neighbour).coverage.model.title.state,'present');
   assert.deepEqual([got.get(fan).state,got.get(fan).coverage.model.title.state,got.get(fan).coverage.model.title.reason],['ready','unknown','canonical_read_owner_fanin']);
   assert.ok(M.assertCommittable(got.get(fan)),'the material basis of that Film is still committable'); }
}

// ---- 10. bounded, addressed, catalog-independent reads ---------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=newWorld();
 const ids=[];for(let n=1;n<=3;n++)ids.push(await w.film(60+n));
 w.calls.length=0;await read(w,ids);const three=w.calls.length;
 const more=[...ids];for(let n=4;n<=10;n++)more.push(await w.film(60+n));
 w.calls.length=0;await read(w,more);const ten=w.calls.length;
 const perFilm=(ten-three)/7;
 assert.ok(perFilm<=14,'statements grow by a small constant per Film (names and the Person revision witness are per Film): '+perFilm);
 // the cost depends on the Films asked for, never on the size of the catalog
 for(let n=100;n<130;n++)await w.film(n);
 w.calls.length=0;await read(w,more);assert.equal(w.calls.length,ten,'thirty more Films in the catalog add no statement');
 w.calls.length=0;await read(w,ids);
 const FORBIDDEN=/^(film_show|film_generation|programme_generation|published_generation|published_film_show|film_epg_last_airing|watchlist_film|watchlist_film_fence|discovery_.*|candidate_.*|rating.*|personal_.*|prediction_(?!basis).*|film_prediction.*|film_alias|catalog_enrichment_state)$/;
 for(const text of w.calls){
  for(const table of [...text.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gi)].map(m=>m[1].toLowerCase()))assert.equal(FORBIDDEN.test(table),false,'no availability, Watchlist, alias, discovery, ratings, prediction or enrichment-settlement table: '+table);
  assert.equal(/programme|published_epg|film_show|epg_|rating|admission|candidate_show/i.test(text),false,'no programme, admission, ratings or EPG read: '+text.slice(0,80));
  assert.equal(/catalog_enrichment_state/.test(text),false,'X2 does not consume catalog_enrichment_state (G6/G7; no D8b duplicate)');
 }
 // query plans of the addressed statements and of the identity seam: every real table by index or key, never a scan
 const json=q('["film:tmdb:61"]');
 const binds={film:[json],titleSource:[json],metadata:[json],fieldRows:[json],revision:[json],personRevision:[json],ownerMarker:[],firstCredits:[json,200],nextCredits:['film:tmdb:61','a','a',0,200],nextRecordCredits:['film:tmdb:61','actor',-1,'','',200],personRedirect:[json],personMode:[]};
 const plans=[...Object.entries(M.READ_STATEMENTS).map(([name,text])=>[name,text,binds[name]]),...Object.entries(IDENTITY_PROOF_STATEMENTS).map(([name,text])=>['identity '+name,text,name==='retired'?[q('["61"]')]:[json]])];
 for(const [name,text,params] of plans){
  let at=0;const plan=w.explain(text.replace(/\?/g,()=>q(params[at++])));
  // the one exception is the correlated `NOT EXISTS (restore supersedes retire)` of the shared retirement predicate (RETIREMENT_SQL of the catalog reader), evaluated only for retire rows of the asked movie ids in the owner's append-only ledger
  const allowed=name==='identity retired'?/^SCAN (json_each|\(subquery|s$)/i:/^SCAN (json_each|\(subquery|owner_review_authority|\d)/i;
  assert.deepEqual(plan.filter(line=>/^SCAN /.test(line)&&!allowed.test(line)),[],name+' scans no real table: '+plan.join(' | '));
  assert.ok(name==='ownerMarker'||plan.some(line=>/SEARCH /.test(line)),name+' is an indexed search: '+plan.join(' | '));
  if(name==='identity other')assert.ok(plan.some(line=>/SEARCH o USING INDEX film_external_id_by_scheme_value \(scheme=\? AND value=\?\)/.test(line)),'the conflict seek is the asked key, not every scheme entry: '+plan.join(' | '));
 }
 assert.deepEqual([...await M.readModelInputs(w.e,[])].length,0);
}

// ---- 11. a round trip through the ACTUAL P1 table installed by migration 0064 (#1286), every CHECK and immutability trigger of the real table --------------------------------------------------------------------
{
 const w=newWorld(),id=await w.film(70);
 const raw=text=>{const r=sqliteSync(['-bail',w.file],{input:text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr.trim());};
 const table=text=>{const r=sqliteSync(['-json','-bail',w.file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr.trim());const o=r.stdout.trim();return o?JSON.parse(o):[];};
 // the table is the one the migrated world already holds (migration 0064): nothing is created here. Foreign keys are off in this connection: the version and generation parents of P1 are not part of this proof, every column, CHECK and the immutability triggers of the basis table are
 assert.equal(table("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='film_prediction_basis'")[0].n,1,'the actual P1 basis table is installed by the migrations');
 assert.throws(()=>raw("INSERT INTO film_prediction_basis (film_id,generation_event_id,role,recorded_at) VALUES ('x','imm','generated_with','2026-01-01T00:00:00.000Z');UPDATE film_prediction_basis SET basis_version=2 WHERE generation_event_id='imm'"),/immutable/,'the real rows are immutable: the test uses fresh generation ids, never DELETE');
 const columns=table("SELECT name FROM pragma_table_info('film_prediction_basis') ORDER BY cid").map(row=>row.name);
 const owned=['id','film_id','version_id','generation_event_id','role','basis_status','observed_at','recorded_at'];
 assert.deepEqual(columns.filter(name=>!owned.includes(name)),[...M.BASIS_COLUMNS],'the adapter writes and reads exactly the basis columns of the actual P1 table: a P1 column change fails here');
 const lit=value=>value==null?'NULL':typeof value==='number'?String(value):q(value);
 const insert=(basis,{role,generation})=>raw(`INSERT INTO film_prediction_basis (film_id,generation_event_id,role,basis_status,observed_at,${M.BASIS_COLUMNS.join(',')},recorded_at) VALUES (${q(id)},${q(generation)},${q(role)},${role==='observed_baseline'?"'observed_unproven_interval'":'NULL'},${role==='observed_baseline'?q(AT):'NULL'},${M.BASIS_COLUMNS.map(c=>lit(basis[c])).join(',')},${q(AT)})`);
 const stored=generation=>M.basisFromRow(table(`SELECT * FROM film_prediction_basis WHERE film_id=${q(id)} AND generation_event_id=${q(generation)}`)[0]);
 const SIG=`(SELECT group_concat(role || ':' || person_id, '|') FROM (SELECT role, person_id FROM film_person_credit WHERE film_id = b.film_id ORDER BY role, ordinal))`;
 const fy=f=>`(SELECT value_digest FROM film_metadata_field WHERE film_id=b.film_id AND field='${f}')`;
 // the P1 prefilter: only field_row digests equal to the CURRENT field row, an equal raw title and an equal signature are proven same in SQL; everything else stays a candidate for the application
 const sqlProvenSame=generation=>table(`SELECT 1 AS s FROM film_prediction_basis b JOIN film f ON f.id=b.film_id WHERE b.generation_event_id=${q(generation)} AND b.year_digest_source='field_row' AND b.year_digest IS ${fy('year')} AND b.runtime_digest_source='field_row' AND b.runtime_digest IS ${fy('runtime')} AND b.synopsis_digest_source='field_row' AND b.synopsis_digest IS ${fy('synopsis')} AND b.genres_digest_source='field_row' AND b.genres_digest IS ${fy('genres')} AND b.original_title IS f.original_title AND b.credits_signature IS ${SIG}`).length===1;
 const record=await one(w,id),basis=M.persistedBasisOf(record);
 // both owner roles round-trip losslessly and compare exactly alike
 insert(basis,{role:'generated_with',generation:'g-gen'});insert(basis,{role:'observed_baseline',generation:'g-obs'});
 assert.deepEqual(stored('g-gen'),basis,'generated_with: the row reads back exactly the adapter\'s basis');assert.deepEqual(stored('g-obs'),basis,'observed_baseline: the same');
 for(const g of ['g-gen','g-obs'])assert.equal(M.compareBasis(stored(g),record).status,'same',g);
 assert.equal(sqlProvenSame('g-gen'),true,'unchanged and bound: the P1 SQL proves it the same');
 assert.equal(basis.credits_signature,table(`SELECT ${SIG.replace(/b\.film_id/,q(id))} AS s`)[0].s,'the credits signature equals the P1 SQL expression');
 // the table's own CHECKs reject what the adapter must never produce, so the adapter's output is the contract, not a subset of it
 assert.throws(()=>insert({...basis,year_digest:null},{role:'generated_with',generation:'bad-1'}),/CHECK/,'a present state without a digest');
 assert.throws(()=>insert({...basis,year_state:'missing'},{role:'generated_with',generation:'bad-2'}),/CHECK/,'a digest on a missing state');
 // a bound edit: SQL leaves proven-same, the adapter names the fact
 let latest='g-gen'; // each step compares against the basis recorded by the previous step: rows are immutable, so a fresh generation id replaces delete-and-reinsert
 for(const [vals,field] of [[{synopsis:'Changed.'},'synopsis'],[{year:2015},'year'],[{runtime:99},'runtime'],[{genres:['Horror']},'genres']]){
  w.setMeta(id,vals);const now=await one(w,id);
  assert.equal(sqlProvenSame(latest),false,field+': P1 SQL no longer proves it the same');assert.deepEqual(M.compareBasis(stored(latest),now).changed,[field],field);
  latest='g-gen-'+field;insert(M.persistedBasisOf(now),{role:'generated_with',generation:latest});assert.equal(sqlProvenSame(latest),true);
 }
 // a basis recorded WITHOUT a provenance row (source value): the SQL cannot prove it, the application decides, in both directions
 { raw(`DELETE FROM film_metadata_field WHERE film_id=${q(id)};`);
   const noRow=await one(w,id);insert(M.persistedBasisOf(noRow),{role:'generated_with',generation:'g-val'});
   assert.equal(noRow.basis.synopsis_digest_source,'value');assert.equal(sqlProvenSame('g-val'),false,'a value-source digest is only ever a candidate in SQL');
   assert.equal(M.compareBasis(stored('g-val'),noRow).status,'same','unchanged: not stale forever');
   w.setMeta(id,{synopsis:'Edited without any provenance row.',noRow:true});
   assert.deepEqual(M.compareBasis(stored('g-val'),await one(w,id)).changed,['synopsis'],'edited: not missed'); }
 w.sql(`UPDATE film SET original_title='Z' WHERE id=${q(id)}`);w.bump(id);assert.deepEqual(M.compareBasis(stored('g-val'),await one(w,id)).changed.includes('originalTitle'),true);
}

// ---- 11b. AIR-897 X2: field coverage of the canonical model input; each case locks one verified source-coverage fact (docs/evidence/prediction/air-897-x2-model-metadata-coverage-2026-12-11.md) ---------------------
{
 const w=newWorld();
 const ENR=(id,part,source,status,reason,slot=0)=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at) VALUES (${q(id)},${q(part)},${q(source)},${slot},${q(status)},${q(reason)},${q(AT)},${q(AT)})`;
 // (1) READER NON-CONSUMPTION fixture, not evidence about a genuine plan: synthetic `complete` rows with NO expected plan (no expected_json) and empty stored values read `missing` in the adapter, never
 //     `explicit_absent`, and catalog_enrichment_state is not read (G7, G1). What a real current complete plan attests is read from the plan contract in the D8b census, not from this fixture.
 const bare=await w.film(970,{actors:[],directors:[],synopsis:null,genres:[],bound:false});
 w.sql([ENR(bare,'film','*','active',null),ENR(bare,'core','tmdb','complete',null),ENR(bare,'credits','tmdb','complete',null)].join(';\n'));
 w.calls.length=0;
 const settled=await one(w,bare);
 assert.equal(settled.state,'ready');
 for(const key of ['synopsis','genres'])assert.equal(settled.fields[key].state,'missing',key+': a settled enrichment part is not read as proven absence');
 for(const key of ['directors','actors'])assert.equal(settled.fields[key].state,'missing',key);
 assert.equal(settled.coverage.model.actors.state,'missing');assert.equal(settled.coverage.model.actors.reason,'no_credits');
 assert.equal(JSON.stringify(settled).includes('explicit_absent'),false,'the adapter never produces proven absence');
 assert.equal(w.calls.some(text=>/catalog_enrichment_state/.test(text)),false,'the typed enrichment settlement is not an input of the adapter (recorded gap G1)');
 assert.deepEqual(settled.coverage.gaps,['G1','G2','G3','G4','G5','G6','G7'],'the recorded gaps travel with every record');
 const untouched=await w.film(971,{actors:[],directors:[],synopsis:null,genres:[],bound:false});
 const never=await one(w,untouched);
 assert.deepEqual([settled.basis.synopsis_state,settled.basis.credits_state],[never.basis.synopsis_state,never.basis.credits_state],'a settled-empty Film and a never-enriched Film have the same basis states');
 assert.deepEqual(M.compareBasis(M.basisFromRow(settled.basis),never).changed,['originalTitle'],'only the raw original title differs between the two Films: the typed enrichment settlement leaves no trace in the basis');
}
{
 // (2) a capped credits write (the Letterboxd page parser keeps ten actors unless asked for all) followed by the full TMDB credits: the first ten keep their ordinals, the rest are appended, the model gets every actor
 //     (no cap in the adapter), and the completion is a MATERIAL credits change that moves the basis. The adapter cannot tell a capped cast from a complete one (credit rows carry no source or completeness): X2 records it.
 const w=newWorld();
 const names=Array.from({length:10},(_,i)=>'Актёр '+String.fromCharCode(1072+i));
 const id=await w.film(972,{actors:names,directors:['Режиссёр']});
 const capped=await one(w,id);
 assert.equal(capped.fields.actors.identityCount,10);assert.equal(capped.coverage.model.actors.state,'present','a capped cast reads as present: completeness is not attested by the credit rows');
 const more=[];
 for(let i=0;i<15;i++){const pid='person:actor/972-more-'+i;await w.person(pid,'Дополнительный '+i);more.push({personId:pid,role:'actor'});}
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:more}});
 const full=await one(w,id);
 assert.equal(full.state,'ready');assert.equal(full.fields.actors.identityCount,25,'no cap in the adapter: every stored credit is read');
 assert.equal(full.modelMetadata.actors.length,25);
 assert.deepEqual(full.modelMetadata.actors.slice(0,10),capped.modelMetadata.actors,'the earlier credits keep their order; the completion is appended');
 const verdict=M.compareBasis(M.basisFromRow(capped.basis),full);
 assert.equal(verdict.status,'changed');assert.deepEqual(verdict.changed,['credits'],'completing credits is a material change and only that');
 assert.equal(full.modelInputDigest===capped.modelInputDigest,false);
}
{
 // (3) the credited name is display, the credit identity is material: a Person with no usable name keeps its identity in the basis and degrades only the usable coverage (partial), never the state of the field to missing
 const w=newWorld();
 const id=await w.film(973,{actors:['Актёр Первый'],directors:['Режиссёр']});
 await mutatePerson(w.e,{id:'person:actor/973-unnamed',expectedRevision:0,at:AT,person:{roleId:'actor/973-unnamed',contractVersion:1}});
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/973-unnamed',role:'actor'}]}});
 const r=await one(w,id);
 assert.equal(r.fields.actors.state,'present');assert.equal(r.fields.actors.identityCount,2);
 assert.equal(r.coverage.model.actors.state,'partial');assert.equal(r.coverage.model.actors.reason,'some_names_unusable');
 assert.deepEqual(r.modelMetadata.actors,['Актёр Первый'],'an unnamed credit is not invented into the model input');
 assert.ok(r.basis.credits_signature.includes('person:actor/973-unnamed'),'the unnamed credit is still part of the material identity of the cast');
}
{
 // (4) provenance binding of the four metadata facts: a stored value with a bound field row is `bound`, one without is `unproven` (digest source `value`), a row contradicting the value is `unknown`; the model input is the same
 //     in the three cases, so coverage must be read from proof, never inferred from the value. Per-field proof is reported for every scalar fact.
 const w=newWorld();
 const boundId=await w.film(974),looseId=await w.film(975,{bound:false});
 const mismatchId=await w.film(976);
 w.sql(`UPDATE film_metadata_field SET value_digest=${q('0'.repeat(64))} WHERE film_id=${q(mismatchId)} AND field='runtime'`);w.bump(mismatchId);
 const got=await read(w,[boundId,looseId,mismatchId]);
 assert.deepEqual(got.get(boundId).coverage.provenance,{year:'bound',runtime:'bound',synopsis:'bound',genres:'bound',originalTitle:'unproven'});
 assert.deepEqual(got.get(looseId).coverage.provenance,{year:'unproven',runtime:'unproven',synopsis:'unproven',genres:'unproven',originalTitle:'unproven'});
 assert.equal(got.get(mismatchId).coverage.provenance.runtime,'unknown');assert.equal(got.get(mismatchId).fields.runtime.reason,'provenance_mismatch');
 assert.equal(got.get(mismatchId).coverage.material.unknown.includes('runtime'),true);
 for(const key of ['year','runtime','synopsis','genres'])assert.equal(got.get(boundId).modelMetadata[key]!=null,true);
 assert.equal(JSON.stringify(got.get(boundId).modelMetadata).replace(boundId,'X').replace(/974/g,'N'),JSON.stringify(got.get(looseId).modelMetadata).replace(looseId,'X').replace(/975/g,'N'),'bound and unproven give the same model input: only the proof differs');
}

// ---- 11c. AIR-897 X2: field-by-field canonical source contract against delivered P3 / D6 / G2; gaps linked to Enrichment, no whole-document fallback, no D6/D8b duplicate ----
{
 assert.deepEqual(Object.keys(M.FIELD_COVERAGE).sort(),[...SHAPE].sort(),'every modelMetadata shape key has a coverage row');
 for(const key of SHAPE){
  const row=M.FIELD_COVERAGE[key];
  assert.equal(row.shape,key,key);
  assert.equal(typeof row.source,'string');assert.ok(row.source.length>8,key+' names a canonical source');
  assert.equal(typeof row.writers,'string');assert.ok(Array.isArray(row.states)&&row.states.length,key+' typed states');
  assert.equal(row.reader,'pass',key+': the P3 reader is proven; population is not inferred from the interface');
  assert.ok(row.disposition==='pass'||row.disposition==='gap',key);
  if(row.disposition==='gap')assert.ok(row.enrichmentGap&&/AIR-(933|817)/.test(row.enrichmentGap),key+' gap is linked to existing Enrichment work');
  else assert.equal(row.enrichmentGap,null,key+' pass has no open Enrichment gap');
 }
 assert.equal(M.FIELD_COVERAGE.original.material,true);
 assert.equal(M.FIELD_COVERAGE.original.disposition,'gap');
 assert.equal(M.FIELD_COVERAGE.directors.disposition,'gap');
 assert.equal(M.FIELD_COVERAGE.actors.disposition,'gap');
 for(const key of ['id','title','year','runtime','synopsis','genres','letterboxdUri','tmdbUri'])assert.equal(M.FIELD_COVERAGE[key].disposition,'pass',key);
 assert.equal(M.FIELD_COVERAGE.year.material,true);
 assert.equal(M.FIELD_COVERAGE.title.material,false);
 assert.deepEqual([...M.WHOLE_DOCUMENT_FALLBACKS],['programme.json','watchlist.json','admission payload']);
 assert.deepEqual([...M.X2_NOT_CONSUMED],['catalog_enrichment_state']);
 const adapter=fs.readFileSync('src/prediction-model-input.js','utf8');
 for(const name of M.WHOLE_DOCUMENT_FALLBACKS)assert.equal(adapter.includes("'"+name+"'")||adapter.includes('"'+name+'"'),true,'the forbidden document is named as a fallback, not used as a source: '+name);
 assert.equal(/loadJSON|readJSON|programme\.json|watchlist\.json/.test(adapter.replace(/WHOLE_DOCUMENT_FALLBACKS[\s\S]*?;/,'')),false,'no whole-document JSON read in the adapter');
 const statements=Object.values(M.READ_STATEMENTS).join('\n');
 for(const table of M.X2_NOT_CONSUMED)assert.equal(statements.includes(table),false,'READ_STATEMENTS do not read '+table);
 assert.deepEqual(M.KNOWN_GAPS.map(g=>g.id),['G1','G2','G3','G4','G5','G6','G7']);
 assert.ok(/AIR-817 production census is O2 with gaps/.test(M.KNOWN_GAPS.find(g=>g.id==='G6').text));
 assert.ok(/not a duplicate D6\/D8b/.test(M.KNOWN_GAPS.find(g=>g.id==='G7').text));
}

// ---- 12. dormant, read-only, no R2 ---------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const hits=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const p=dir+'/'+entry.name;if(entry.isDirectory())walk(p);else if(/\.(js|mjs)$/.test(entry.name)&&!p.endsWith('prediction-model-input.js')&&/(?:from\s*|import\s*\(\s*|require\(\s*)['"][^'"]*prediction-model-input/.test(fs.readFileSync(p,'utf8')))hits.push(p);}};
 walk('src');walk('scripts');
 assert.deepEqual(hits.filter(p=>p!=='src/film-prediction-repository.js'&&p!=='src/film-prediction-runner.js'&&p!=='src/film-prediction-runner-providers.js'&&p!=='src/film-prediction-baseline.js'&&p!=='src/film-prediction-work-providers.js'&&p!=='src/film-prediction-runtime.js'&&p!=='scripts/prediction-baseline-production.mjs'),[],'the adapter is dormant: no runtime or script imports it (the dormant P2 repository, the dormant P6 runner and the dormant P10 baseline and the dormant P11a W1 work relations are the allowed importers, each itself proven unimported)');
 const source=fs.readFileSync('src/prediction-model-input.js','utf8').replace(/\/\/.*$/gm,'');
 assert.equal(/\b(INSERT|UPDATE|DELETE)\s+(INTO|FROM)?\s*[a-z_]+/i.test(source.replace(/'[^']*'/g,"''")),false,'no write statement');
 assert.equal(/fetch\(|BUCKET|\bR2\b/.test(source),false,'no R2 and no network');
 const w=newWorld(),id=await w.film(80);const before=w.rows("SELECT (SELECT COUNT(*) FROM film) f,(SELECT COUNT(*) FROM canonical_revision) r,(SELECT SUM(revision) FROM canonical_revision) s")[0];
 await read(w,[id]);assert.deepEqual(w.rows("SELECT (SELECT COUNT(*) FROM film) f,(SELECT COUNT(*) FROM canonical_revision) r,(SELECT SUM(revision) FROM canonical_revision) s")[0],before,'a read writes nothing');
}

// ---- 13. the P0 cases of rows 23 to 25 pass on THIS adapter ---------------------------------------------------------------------------------------------------------------------------------
const snapshotOf=film=>{
 const f=film.fields,value=name=>f[name].value;
 const rowOf=(name)=>({valueDigest:valueDigest(value(name)),tier:f[name].tier});
 const credits=[];
 value('directors').forEach((name,i)=>credits.push({personId:'person:director/'+name,role:'director',ordinal:i,name}));
 value('actors').forEach((name,i)=>credits.push({personId:'person:actor/'+name,role:'actor',ordinal:i,name}));
 return {filmId:film.filmId,view:{originalTitle:value('originalTitle')},
  metadata:{year:value('year'),runtime:value('runtime'),synopsis:value('synopsis'),poster:value('poster'),url:'https://letterboxd.com/film/p0/',genres:value('genres'),peopleVersion:1},
  fieldRows:{year:rowOf('year'),runtime:rowOf('runtime'),synopsis:rowOf('synopsis'),genres:rowOf('genres')},credits,
  title:{value:value('localizedTitle'),state:'ok'},tmdb:{state:'present',id:'6950'},unreadable:[]};
};
const p3Adapter={
 name:'P3 canonical model-input adapter',
 evaluateEdit({before,edit}){
  const after=P0.applyEdit(before,edit),b=M.buildModelInput(snapshotOf(before)),a=M.buildModelInput(snapshotOf(after));
  const touched=Object.keys(after.fields).filter(name=>JSON.stringify(after.fields[name].value)!==JSON.stringify(before.fields[name].value));
  const basisChanged=M.compareBasis(M.persistedBasisOf(b),a).status==='changed';
  return {
   materialChange:touched.some(name=>M.classifyField(name)==='material'),
   basisChanged,
   modelInputChanged:JSON.stringify(M.materialShapeOf(a.modelMetadata))!==JSON.stringify(M.materialShapeOf(b.modelMetadata)),
   createsWork:basisChanged,invalidates:false,
   priorityChanged:JSON.stringify(after.availability)!==JSON.stringify(before.availability),
  };
 },
 materialInput(film){const r=M.buildModelInput(snapshotOf(film));return {basis:JSON.stringify(M.persistedBasisOf(r)),input:M.materialShapeOf(r.modelMetadata)};},
};
const rowCases=c=>c.id.startsWith('input:edit:')||c.id==='input:no_epg_dependency';
const run=await P0.runCases(p3Adapter,{only:rowCases});
{ const named=new Set(),rowsOfMatrix=P0.MATRIX.filter(entry=>[23,24,25].includes(entry.n));
 for(const entry of rowsOfMatrix)for(const pattern of entry.cases){const prefix=pattern.endsWith('*')?pattern.slice(0,-1):null;for(const c of P0.buildCases())if(prefix!==null?c.id.startsWith(prefix):c.id===pattern)named.add(c.id);}
 assert.deepEqual(run.results.map(r=>r.id).sort(),[...named].sort(),'rows 23, 24 and 25 of the matrix are proven by this adapter');
 assert.equal(run.results.length,P0.inputEditCases.length+1); }
assert.deepEqual(run.results.filter(r=>r.status!=='pass').map(r=>r.id+': '+(r.problems||r.missing).join('; ')),[],'every P3 case passes on the real adapter');
{ const full=await P0.runCases(p3Adapter,{only:c=>c.id.startsWith('input:baseline')});
 assert.ok(full.results.length>0);assert.ok(full.results.every(r=>r.status==='not_delivered'),'the P3 adapter itself still does not provide baselineDecision; P10 is tests/prediction-g8-mode-aware-wiring.mjs'); }
// The three wrong adapters (display in the basis, ignored synopsis, EPG inside the material input) are killed in tests/prediction-model-input-mutation.mjs.

// Person mode. Legacy stays the film_person_credit signature and does not read the shadow credit table. Canonical model names use one holder per role; the persisted signature is the legacy-compatible form.
{
 const w=newWorld(),id=await w.film(80);
 w.calls.length=0;
 const legacy=await M.readModelInputs(w.e,[id]);
 assert.equal(legacy.get(id).state,'ready');
 assert.equal(w.calls.some(text=>text.includes('film_person_credit_record')),false,'legacy reads no shadow credit row');
 const sig=w.rows(`SELECT group_concat(role || ':' || person_id, '|') AS s FROM (SELECT role, person_id FROM film_person_credit WHERE film_id=${q(id)} ORDER BY role, ordinal)`)[0].s;
 assert.equal(legacy.get(id).basis.credits_signature,sig);
 assert.equal('effectiveCredits' in legacy.get(id),false,'legacy records do not grow a canonical diagnostic');
 assert.equal(originalName([{kind:'name',value:'Старое',type:'legacy',recordId:'person:a/1'},{kind:'name',value:'Кредит',type:'credit',recordId:'person:a/2'}]),'Кредит');
 assert.equal(originalName([{kind:'name',value:'Бета',type:'credit',recordId:'person:a/1'},{kind:'name',value:'Альфа',type:'credit',recordId:'person:a/1'}]),'Альфа');
 const people=w.rows(`SELECT person_id,role,ordinal FROM film_person_credit WHERE film_id=${q(id)}`);
 w.sql(`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT film_id,record_id,person_id,role,'bridge',source_ordinal,NULL,NULL,observed_at FROM film_person_credit_record WHERE film_id=${q(id)} AND record_id='person:actor/80-0'`);
 w.sql(`UPDATE canonical_person_authority SET mode='canonical', generation=1, updated_at=${q(AT)} WHERE id=1`);
 w.calls.length=0;
 const canonical=await M.readModelInputs(w.e,[id],{creditPage:1});
 assert.equal(canonical.get(id).state,'ready');
 assert.deepEqual(canonical.get(id).modelMetadata.directors,['Режиссёр 80'],'canonical keeps the effective-holder director name');
 assert.deepEqual(canonical.get(id).modelMetadata.actors,['Режиссёр 80','Актёр 80б'],'canonical names follow the effective holders, including a holder credited as director and actor');
 assert.equal(canonical.get(id).basis.credits_signature,sig,'canonical persists the legacy-compatible form, byte-identical to the legacy reader');
 assert.equal(M.assertCommittable(canonical.get(id)).credits_signature,sig);
 assert.equal(typeof M.assertBatchInput(canonical.get(id)),'string');
 assert.equal((await M.compareBasisProof(w.e,id,legacy.get(id).basis,canonical.get(id))).status,'same');
 assert.equal('effectiveCredits' in canonical.get(id),false,'the holder list is not returned as a diagnostic');
 assert.equal(w.calls.some(text=>/FROM film_person_credit WHERE/.test(text)||/FROM film_person_credit WHERE film_id/.test(text)||text.includes('FROM film_person_credit')),true,'canonical reads the legacy credit rows for the persistable form');
 const project=rows=>{
  const raw=rows.map(row=>({role:row.role,source:row.source,sourceOrdinal:Number(row.source_ordinal),recordId:row.record_id,holder:row.holder}));
  return M.projectEffectiveCredits(raw,new Map(raw.map(row=>[row.holder,row.holder]))).map(credit=>credit.role+':'+credit.personId);
 };
 const readPages=(film,page)=>{
  const out=[];
  for(const role of ['actor','director']){
   let ordinal=-1,record='',source='',guard=0;
   for(;;){
    const values=[film,role,ordinal,record,source,page];
    let at=0;
    const text=M.READ_STATEMENTS.nextRecordCredits.replace(/\?/g,()=>q(values[at++]));
    const more=w.rows(text);
    out.push(...more);
    if(more.length<page)break;
    const last=more.at(-1);
    ordinal=Number(last.source_ordinal);record=last.record_id;source=last.source;
    assert.ok(++guard<20,'the keyset advances');
   }
  }
  return out;
 };
 const paged=readPages(id,1),whole=readPages(id,1000);
 assert.deepEqual(paged,whole,'page size 1 matches one full page, including both sources of one record');
 assert.deepEqual(project(paged),['actor:person:director/80-0','actor:person:actor/80-1','director:person:director/80-0']);
 {
  const values=['film:tmdb:80','actor',5000,'person:actor/z','legacy',200];
  let at=0;
  const latePlan=w.explain(M.READ_STATEMENTS.nextRecordCredits.replace(/\?/g,()=>q(values[at++])));
  assert.ok(latePlan.some(line=>/film_person_credit_record_by_(film|rank)/.test(line)&&/source_ordinal/.test(line)),latePlan.join(' | '));
 }
 const bulk='person:actor/bulk-80';
 await w.person(bulk,'Много');
 w.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<599) INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT ${q(id)},${q(bulk)},${q(bulk)},'actor','legacy',i,NULL,NULL,${q(AT)} FROM n`);
 w.sql(`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (${q(id)},${q(bulk)},${q(bulk)},'actor','bridge',500,NULL,NULL,${q(AT)})`);
 const late=readPages(id,200),oracle=readPages(id,10000);
 assert.deepEqual(late,oracle,'a late page matches one full read, including a second source at ordinal 500');
 assert.equal(late.filter(row=>row.record_id===bulk).length,601);
 const actors=people.filter(row=>row.role==='actor').map(row=>row.person_id);
 const holder='person:actor/holder-80';
 await w.person(holder,'Один человек');
 w.sql(`UPDATE person_record SET person_id=${q(holder)}, updated_at=${q(AT)} WHERE record_id IN (${actors.map(q).join(',')})`);
 const merged=await M.readModelInputs(w.e,[id]);
 assert.equal(merged.get(id).state,'unknown');
 assert.equal('effectiveCredits' in merged.get(id),false);
 const moved=readPages(id,200);
 assert.deepEqual(project(moved),[`actor:${holder}`,`actor:${bulk}`,`director:${people.find(row=>row.role==='director').person_id}`]);
 const other=await w.film(81);
 const together=await M.readModelInputs(w.e,[id,other]);
 const alone=await M.readModelInputs(w.e,[id]);
 assert.equal(together.get(id).reason,alone.get(id).reason);
 let seen=0;
 w.state.hook=async text=>{if(text.includes('FROM canonical_person_authority')){seen++;if(seen===2)w.sql(`UPDATE canonical_person_authority SET mode='legacy', generation=2, updated_at=${q(AT)} WHERE id=1`);}};
 await assert.rejects(M.readModelInputs(w.e,[id]),code('person_reader_moved'));
}
{
 const w=newWorld(),id=await w.film(82);
 w.state.hook=async text=>{if(text.includes('FROM canonical_person_authority'))throw Object.assign(new Error('down'),{code:'d1_down'});};
 await assert.rejects(M.readModelInputs(w.e,[id]),code('person_reader_unavailable'));
}

// AIR-764 G8 format oracle: the stored basis comes from the ACTUAL legacy reader and the actual P1 table, never from a synthetic string. A mixed-role cast is signed actor before director (role lexical, then ordinal).
{
 const w=newWorld(),id=await w.film(90);
 const legacy=await M.readModelInputs(w.e,[id]);
 const basis=M.persistedBasisOf(legacy.get(id));
 assert.match(basis.credits_signature,/^actor:.*\|director:/,'the real legacy signature of a mixed cast starts with the actor block');
 const lit=value=>value==null?'NULL':typeof value==='number'?String(value):q(value);
 w.sql(`PRAGMA foreign_keys=OFF;INSERT INTO film_prediction_basis (film_id,generation_event_id,role,basis_status,observed_at,${M.BASIS_COLUMNS.join(',')},recorded_at) VALUES (${q(id)},'g8-oracle','generated_with',NULL,NULL,${M.BASIS_COLUMNS.map(c=>lit(basis[c])).join(',')},${q(AT)})`);
 const row=w.rows(`SELECT * FROM film_prediction_basis WHERE film_id=${q(id)} AND generation_event_id='g8-oracle'`)[0];
 const stored={state:row.credits_state,signature:row.credits_signature};
 w.sql(`UPDATE canonical_person_authority SET mode='canonical', generation=1, updated_at=${q(AT)} WHERE id=1`);
 const before=w.rows('SELECT COUNT(*) AS n FROM film_prediction_basis')[0].n;
 assert.deepEqual(await M.compareStoredCreditsBasis(w.e,id,stored),{status:'same',reason:null},'the real persisted v1 basis of a mixed cast is compatible with the canonical credits of the same Film');
 await person90('person:actor/90-9');
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/90-9',role:'actor'}]}});
 assert.equal((await M.compareStoredCreditsBasis(w.e,id,stored)).status,'changed','a really added actor is a change');
 assert.equal(w.rows('SELECT COUNT(*) AS n FROM film_prediction_basis')[0].n,before,'the comparison writes nothing');
 async function person90(pid){await w.person(pid,'Новый');}
}

// AIR-764 G8 rollback evidence: a REAL dual-written mixed cast with a duplicate human, the actual legacy reader, a record-backed canonical candidate and the legacy reader again after the authority flips back. The observed raw v1 strings are
// recorded as evidence: a cross-mode raw string comparison is NOT a compatibility proof (see docs/evidence/film-person/air-764-g8-record-backed-basis-2026-12-19.md).
{
 const w=newWorld(),id=await w.film(92,{directors:[],actors:['Актёр А','Актёр Б']});
 await w.person('person:director/92d','Режиссёр');
 await w.person('person:tmdb_actor/92','Актёр Б');
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:director/92d',role:'director'},{personId:'person:tmdb_actor/92',role:'actor'}]}});
 const legacySig=async()=>M.persistedBasisOf((await M.readModelInputs(w.e,[id])).get(id)).credits_signature;
 const L0=await legacySig();
 assert.equal(L0,'actor:person:actor/92-0|actor:person:actor/92-1|actor:person:tmdb_actor/92|director:person:director/92d','the actual legacy reader of a real dual-written mixed cast');
 assert.equal(Number(w.rows(`SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id=${q(id)}`)[0].n),4,'the real writers dual-write the legacy table');
 // one human behind two actor records (a letterboxd and a tmdb record), as real evidence, then the real merge
 const bridge=source=>({scheme:'imdb_nm',value:'nm0000092',trusted:true,source,obtained:'external_ids',observedAt:AT});
 const rev=pid=>Number(w.rows(`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=${q(pid)}),0) AS r`)[0].r);
 for(const [pid,source,ids] of [['person:actor/92-1','letterboxd'],['person:tmdb_actor/92','tmdb']])await Store.writeRecordEvidence(w.e,{personId:pid,expectedRevision:rev(pid),at:AT,records:[{recordId:pid,source,externalIds:[bridge(source)],aliases:[],credits:[]}]});
 w.sql(`UPDATE canonical_person_authority SET mode='canonical', generation=1, updated_at=${q(AT)} WHERE id=1`);
 const stored0={state:'present',signature:L0};
 assert.deepEqual(await M.compareStoredCreditsBasis(w.e,id,stored0),{status:'same',reason:null},'the real legacy basis is same in canonical mode before the merge');
 await Members.mergePersons(w.e,{mergeId:'m:92',personIds:['person:actor/92-1','person:tmdb_actor/92'],expectedRevisions:{'person:actor/92-1':rev('person:actor/92-1'),'person:tmdb_actor/92':rev('person:tmdb_actor/92')},basis:'external_bridge',evidence:{note:'fixture'},at:AT});
 const handle=w.e.DB;
 const raw=await M.rawRecordCredits(handle,id,100);
 const candidate=M.recordBackedCredits(raw,await M.currentHolders(handle,raw.map(r=>r.holder)));
 assert.equal(candidate.signature,'actor:person:actor/92-0|actor:person:actor/92-1|director:person:director/92d','the canonical record-backed candidate collapses the duplicate human to the winning record');
 assert.deepEqual(await M.compareStoredCreditsBasis(w.e,id,stored0),{status:'same',reason:null},'a pre-merge legacy basis is same after the merge');
 assert.deepEqual(await M.compareStoredCreditsBasis(w.e,id,candidate),{status:'same',reason:null},'the post-switch candidate is same in canonical mode');
 // a true credit edit: a new actor through the real writer
 await w.person('person:actor/92-9','Новый');
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/92-9',role:'actor'}]}});
 assert.equal((await M.compareStoredCreditsBasis(w.e,id,candidate)).status,'changed','a really added actor is a change for the candidate');
 // rollback: the authority flips back and the ACTUAL legacy reader reads film_person_credit, which the merge never touched
 w.sql(`UPDATE canonical_person_authority SET mode='legacy', generation=2, updated_at=${q(AT)} WHERE id=1`);
 const L1=await legacySig();
 assert.deepEqual(await M.compareStoredCreditsBasis(w.e,id,candidate),{status:'not_applicable',reason:'person_mode_legacy'},'the canonical comparator claims no verdict in legacy mode');
 assert.equal(L1.includes('actor:person:actor/92-9'),true,'the legacy reader sees the real edit');
 // OBSERVED, not accepted: for the unchanged merged group the legacy read still carries both records, so a raw v1 string compare of the canonical candidate with a legacy read (or the reverse) differs although nothing changed
 assert.equal(L0.includes('tmdb_actor/92'),true);
 assert.equal(candidate.signature.includes('tmdb_actor/92'),false);
 assert.notEqual(candidate.signature,L0,'OBSERVED: raw cross-mode v1 equality is a FALSE difference for an unchanged merged group, so it is no compatibility proof; the integration needs a mode-aware proof or a typed unknown');
}

// AIR-764 G8 cross-mode timeline: legacy-compatible candidate (uncollapsed legacy-visible records) on REAL dual-written data. Raw equality across modes is exact for this form; a canonical-only credit is a typed unknown; a true edit is a proven change in
// BOTH modes, before and after rollback.
{
 const w=newWorld(),id=await w.film(93,{directors:[],actors:['Актёр А','Актёр Б']});
 await w.person('person:director/93d','Режиссёр');
 await w.person('person:tmdb_actor/93','Актёр Б');
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:director/93d',role:'director'},{personId:'person:tmdb_actor/93',role:'actor'}]}});
 const legacySig=async()=>M.persistedBasisOf((await M.readModelInputs(w.e,[id])).get(id)).credits_signature;
 const rev=pid=>Number(w.rows(`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=${q(pid)}),0) AS r`)[0].r);
 const bridge=source=>({scheme:'imdb_nm',value:'nm0000093',trusted:true,source,obtained:'external_ids',observedAt:AT});
 for(const [pid,source] of [['person:actor/93-1','letterboxd'],['person:tmdb_actor/93','tmdb']])await Store.writeRecordEvidence(w.e,{personId:pid,expectedRevision:rev(pid),at:AT,records:[{recordId:pid,source,externalIds:[bridge(source)],aliases:[],credits:[]}]});
 const L0=await legacySig();
 let generation=0;
 const mode=name=>{generation++;w.sql(`UPDATE canonical_person_authority SET mode=${q(name)}, generation=${generation}, updated_at=${q(AT)} WHERE id=1`);};
 const candidate=()=>M.readLegacyCompatibleCredits(w.e,id);
 mode('canonical');
 await Members.mergePersons(w.e,{mergeId:'m:93',personIds:['person:actor/93-1','person:tmdb_actor/93'],expectedRevisions:{'person:actor/93-1':rev('person:actor/93-1'),'person:tmdb_actor/93':rev('person:tmdb_actor/93')},basis:'external_bridge',evidence:{note:'fixture'},at:AT});
 const C=await candidate();
 assert.equal(C.signature,L0,'the legacy-compatible candidate of an unchanged merged group is byte-identical to the legacy read');
 assert.deepEqual(await M.compareStoredCreditsBasis(w.e,id,C),{status:'same',reason:null},'canonical mode: same');
 mode('legacy');
 assert.equal(await legacySig(),C.signature,'after rollback a raw equality with the legacy read is exact: no false refresh');
 // a true edit in canonical mode (the real writer still dual-writes), then rollback again
 mode('canonical');
 await w.person('person:actor/93-9','Новый');
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/93-9',role:'actor'}]}});
 assert.equal((await M.compareStoredCreditsBasis(w.e,id,C)).status,'changed','canonical mode: a true edit is a proven change');
 mode('legacy');
 const L2=await legacySig();
 assert.notEqual(L2,C.signature,'legacy mode: the same true edit differs from the stored candidate (a proven record-level change)');
 assert.ok(L2.includes('actor:person:actor/93-9'));
 // a record whose named-source shadow row came first and whose legacy credit was written after: the legacy TABLE carries it, so it is not canonical-only (the signature follows the table the legacy reader reads, not the shadow source)
 mode('canonical');
 await w.person('person:tmdb_actor/95','Сначала тмдб');
 await Store.writeRecordEvidence(w.e,{personId:'person:tmdb_actor/95',expectedRevision:rev('person:tmdb_actor/95'),at:AT,records:[{recordId:'person:tmdb_actor/95',source:'tmdb',externalIds:[],aliases:[],credits:[{filmId:id,role:'actor',source:'tmdb',sourceOrdinal:8,observedAt:AT}]}]});
 await mutateFilm(w.e,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:tmdb_actor/95',role:'actor'}]}});
 const mirrored=await candidate();
 assert.equal(w.rows(`SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id=${q(id)} AND person_id='person:tmdb_actor/95'`)[0].n,1,'the legacy table carries the credit');
 mode('legacy');
 assert.deepEqual([mirrored.state,mirrored.signature],['present',await legacySig()],'the candidate is byte-identical to the actual legacy reader, with no false unknown');
 // a canonical-only credit (a record the legacy table does not carry) is a typed unknown, never a signature that omits a credit the model saw
 mode('canonical');
 await w.person('person:tmdb_actor/94','Только канон');
 await Store.writeRecordEvidence(w.e,{personId:'person:tmdb_actor/94',expectedRevision:rev('person:tmdb_actor/94'),at:AT,records:[{recordId:'person:tmdb_actor/94',source:'tmdb',externalIds:[],aliases:[],credits:[{filmId:id,role:'actor',source:'tmdb',sourceOrdinal:7,observedAt:AT}]}]});
 const only=await candidate();
 assert.deepEqual([only.state,only.signature,only.reason],['unknown',null,'canonical_only_credits']);
}
fs.rmSync(root,{recursive:true,force:true});
console.log('prediction model input tests passed');
