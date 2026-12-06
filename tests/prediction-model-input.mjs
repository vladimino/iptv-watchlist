// AIR-833 (P3 of ADR 0245): the canonical model-input adapter and the material basis. Offline: a migrated sqlite D1 stand-in (marker open, as production reads it) and pure fixtures. No R2, no network,
// no production read. Proves, on the real schema and through the canonical reader: the field-by-field mapping and typed states, owner precedence and revoked projections in the title, canonical Person names,
// identity refusals, a metadata edit without EPG changing the basis, display-only and real EPG rows creating no work, deterministic interleavings (a torn read is typed `unknown` and never committable),
// per-Film failure isolation with no credit ceiling, bounded addressed access, equality with the P1 (#1286) persisted columns, and the P0 cases of rows 23 to 25 on this adapter. The P0 cases of B1 (P10)
// stay `not_delivered`: this node writes no baseline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as M from '../src/prediction-model-input.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import {mutateFilm,mutatePerson} from '../src/canonical-mutations.js';
import {recordLocalizationSources} from '../src/localization-sources.js';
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
const SHAPE=['id','letterboxdUri','tmdbUri','title','original','year','genres','synopsis','directors','actors','runtime'];
{ const legacy=fs.readFileSync('src/enrichment.js','utf8').split('\n').find(line=>line.startsWith('function modelMetadata('));
 assert.ok(legacy);for(const key of SHAPE)assert.ok(legacy.includes(key+':'),'legacy shape has '+key); }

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
 assert.deepEqual(r.coverage.material,{total:7,present:7,missing:[],unknown:[]});
 assert.deepEqual(Object.keys(r.coverage.model).sort(),[...SHAPE].sort(),'a typed state for EVERY field of the shape, titles and URIs included');
 for(const key of SHAPE)assert.equal(r.coverage.model[key].state,'present',key);
 assert.deepEqual(r.coverage.identity,{directors:1,actors:2,peopleVersion:1});
 assert.equal(r.fields.year.proof,'bound');assert.equal(r.fields.year.digest,valueDigest(2011));
 assert.equal(r.fields.originalTitle.proof,'raw');
 assert.equal(r.basis.creditsSignature,'actor:person:actor/6950-0|actor:person:actor/6950-1|director:person:director/6950-0','role, then ordinal, exactly the P1 expression');
 assert.equal('role' in r.basis,false,'the adapter never assigns generated_with or observed_baseline');
 assert.equal(r.generation,2);assert.equal(typeof r.revision,'number');
 // determinism and order independence
 const two=await w.film(7001),a=await read(w,[id,two]),b=await read(w,[two,id,id]);
 assert.equal(JSON.stringify(a.get(id)),JSON.stringify(b.get(id)));
 assert.equal(JSON.stringify(a.get(id)),JSON.stringify(r),'the same facts give the same bytes');
 assert.notEqual(a.get(id).basis.creditsSignature,a.get(two).basis.creditsSignature);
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
 assert.equal(r.basis.creditsSignature.includes(pid),true,'the basis still fingerprints the credit identity');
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

// ---- 6. a canonical edit WITHOUT EPG changes the basis; display-only and real EPG rows do not ----------------------------------------------------------------------------
{
 const w=newWorld(),id=await w.film(20);
 const before=await one(w,id),stored=M.persistedBasisOf(before);
 assert.equal(M.compareBasis(stored,before).status,'same');
 w.setMeta(id,{synopsis:'Corrected synopsis.'});
 const edited=await one(w,id),cmp=M.compareBasis(stored,edited);
 assert.deepEqual([cmp.status,cmp.changed],['changed',['synopsis']]);
 assert.notEqual(edited.basis.synopsisDigest,before.basis.synopsisDigest);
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

// ---- 7. unknown, unproven and legacy are kept apart and never become a fresh or stale claim --------------------------------------------------------------------------------------
{
 const w=newWorld();
 const full=await w.film(30),unbound=await w.film(31,{bound:false}),nometa=await w.film(32,{meta:false,directors:[],actors:[],title:null}),bad=await w.film(33);
 w.sql(`UPDATE film_metadata_field SET value_digest=${q('c'.repeat(64))} WHERE film_id=${q(bad)} AND field='year'`);
 const got=await read(w,[full,unbound,nometa,bad]);
 const un=got.get(unbound);
 assert.equal(un.fields.year.proof,'unproven');assert.equal(un.basis.yearDigest,null,'no bound row: the persisted column is NULL, the stored value is not hashed into a competing key');
 assert.ok(un.fields.year.computedDigest,'the computed digest is a diagnostic only');
 const miss=got.get(nometa);
 assert.equal(miss.metadataRowPresent,false);
 assert.deepEqual(miss.coverage.material.missing.sort(),M.MATERIAL_FIELDS.filter(n=>n!=='originalTitle').sort());
 assert.deepEqual([miss.coverage.model.year.state,miss.coverage.model.year.reason],['missing','no_metadata_row']);
 assert.equal(miss.coverage.model.directors.reason,'no_credits');
 assert.equal(got.get(bad).fields.year.state,'unknown');assert.equal(got.get(bad).fields.year.reason,'provenance_mismatch');
 // comparison semantics
 const stored=M.persistedBasisOf(got.get(full));
 assert.equal(M.compareBasis(null,got.get(full)).status,'unknown');assert.equal(M.compareBasis(null,got.get(full)).unknown.length,M.BASIS_FIELDS.length,'a legacy version without a basis is unknown');
 assert.equal(M.compareBasis({...stored,contract:'prediction_basis/v9'},got.get(full)).reason,'basis_contract_differs');
 assert.equal(M.compareBasis(stored,null).status,'unknown');
 assert.equal(M.compareBasis({...stored,role:'observed_baseline'},got.get(full)).status,'same','an observed baseline compares exactly like generated_with');
 const vsUnproven=M.compareBasis(M.persistedBasisOf(got.get(full)),un);
 assert.equal(vsUnproven.status==='changed'||vsUnproven.status==='unknown',true);assert.ok(vsUnproven.unknown.includes('year'),'an unproven current value can never be `same`');
 assert.equal(M.compareBasis({...stored,yearDigest:null},got.get(full)).unknown.includes('year'),true,'a stored NULL against a bound digest is unknown, not equal');
 assert.equal(M.compareBasis(stored,got.get(bad)).unknown.includes('year'),true);
 assert.equal(M.compareBasis({...stored,synopsisDigest:valueDigest('other')},got.get(bad)).status,'changed','a proven change stands even where another field is unknown');
 // missing against missing is the one place NULL equals NULL
 const m1=M.persistedBasisOf(miss);
 assert.equal(M.compareBasis(m1,miss).status,'same');
 assert.equal(M.compareBasis({...m1,yearDigest:'d'.repeat(64)},miss).changed.includes('year'),true,'a value that disappeared is a change');
 const mp=M.compareBasis(m1,got.get(full));
 assert.deepEqual(mp.changed,['originalTitle'],'the raw original title is a proven change; nothing else is claimed');
 assert.deepEqual(mp.unknown.sort(),['credits','genres','runtime','synopsis','year'].sort(),'missing then present with no stored proof is unknown, never changed or same');
}

// ---- 8. coherence: deterministic interleavings, a torn read is typed unknown and never committable -------------------------------------------------------------------------------
{
 const replaceBoth=(w,id)=>()=>{w.setMeta(id,{synopsis:'Replaced mid-read.',year:1999});w.sql(`DELETE FROM film_person_credit WHERE film_id=${q(id)} AND role='actor'`);w.bump(id);};
 for(const [label,trigger] of [
  ['between the canonical read and the addressed reads',/FROM film_metadata WHERE film_id IN/],
  ['before the canonical read starts',/FROM film f LEFT JOIN canonical_revision/],
  ['after the addressed reads, before the closing token',/FROM canonical_revision WHERE kind='film' AND id IN/],
 ]){
  const w=newWorld(),id=await w.film(40);
  let seen=0,fired=false;
  w.state.hook=text=>{
   if(!trigger.test(text))return;
   // the closing token read is the SECOND statement of this shape; fire on it, not on the opening token
   if(trigger.source.includes('canonical_revision WHERE')&&++seen!==2)return;
   if(!fired){fired=true;replaceBoth(w,id)();}
  };
  const torn=await one(w,id);
  assert.equal(fired,true,label+': the writer ran');
  assert.deepEqual([torn.state,torn.reason,torn.stable,torn.basis],['unknown','revision_moved',false,null],label+': a moved revision token is a typed unknown with no basis');
  assert.equal(M.persistedBasisOf(torn),null);
  assert.throws(()=>M.assertCommittable(torn),code('prediction_model_input_not_committable'),label+': never eligible as generated_with or observed_baseline');
  assert.equal(M.compareBasis(M.persistedBasisOf(await (async()=>{w.state.hook=null;return one(w,id);})()),torn).status,'unknown');
  w.state.hook=null;
  const retry=await one(w,id);
  assert.equal(retry.state,'ready');assert.equal(retry.modelMetadata.synopsis,'Replaced mid-read.');assert.ok(M.assertCommittable(retry),'a later stable read is committable');
 }
 // authority movement after the canonical read: refused for the whole call
 { const w=newWorld(),id=await w.film(41);let moved=false;
  w.state.hook=text=>{if(!moved&&/FROM film_metadata WHERE film_id IN/.test(text)){moved=true;w.sql("UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1;UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1");}};
  await assert.rejects(()=>read(w,[id]),code('film_person_generation_moved'),'a marker that moved and came back is refused'); }
 // redirect movement: a merge lands mid-read
 { const w=newWorld(),id=await w.film(42),survivor=await w.film(43);let done=false;
  w.state.hook=text=>{if(!done&&/FROM film_metadata WHERE film_id IN/.test(text)){done=true;w.sql(`PRAGMA foreign_keys=OFF;INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(id)},${q(survivor)},'t')`);w.bump(id);}};
  const got=await one(w,id);
  assert.deepEqual([got.state,got.reason],['unknown','revision_moved'],'a redirect that appeared mid-read cannot produce a record');
  w.state.hook=null;assert.deepEqual([(await one(w,id)).state,(await one(w,id)).reason],['refused','redirected']); }
}

// ---- 9. per-Film isolation, no credit ceiling ----------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=newWorld();
 const big=await w.film(50,{actors:[]}),side=await w.film(51),bad=await w.film(52);
 // 450 credits on one Film: more than any former budget; every one is kept
 w.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<449) INSERT INTO person (id,role_id,contract_version,updated_at) SELECT 'person:actor/big-'||i,'actor/big-'||i,1,${q(AT)} FROM n`);
 w.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<449) INSERT INTO film_person_credit (film_id,person_id,role,ordinal) SELECT ${q(big)},'person:actor/big-'||i,'actor',i FROM n`);w.bump(big);
 const alone=await one(w,side),together=await read(w,[big,side,bad]),reversed=await read(w,[bad,side,big]);
 assert.equal(together.get(big).state,'ready');
 assert.equal(together.get(big).fields.actors.identityCount,450,'no credit is silently lost');
 assert.equal(together.get(big).basis.creditsSignature.split('|').filter(s=>s.startsWith('actor:')).length,450);
 assert.equal(JSON.stringify(together.get(side)),JSON.stringify(alone),'a neighbour of a large cast is unaffected');
 assert.equal(JSON.stringify(reversed.get(side)),JSON.stringify(alone),'independent of batch composition');
 assert.equal(JSON.stringify(reversed.get(big)),JSON.stringify(together.get(big)));
 assert.equal(together.get(big).coverage.model.actors.state==='missing'||together.get(big).coverage.model.actors.state==='partial'||together.get(big).coverage.model.actors.state==='present',true);
 // a Film whose read fails (a real resource failure) is isolated: typed unknown for it, its neighbours are served
 w.state.hook=text=>{if(/film_person_credit/.test(text)&&text.includes(bad))throw Object.assign(new Error('D1 resource limit'),{code:'D1_RESOURCE'});};
 const mixed=await read(w,[big,side,bad]);
 assert.deepEqual([mixed.get(bad).state,mixed.get(bad).reason,mixed.get(bad).basis],['unknown','read_failed',null]);
 assert.equal(mixed.get(side).state,'ready');assert.equal(JSON.stringify(mixed.get(side)),JSON.stringify(alone));assert.equal(mixed.get(big).fields.actors.identityCount,450);
 assert.equal(M.persistedBasisOf(mixed.get(bad)),null,'a failed read has no basis');
 w.state.hook=null;
}

// ---- 10. bounded, addressed, canonical-only reads ----------------------------------------------------------------------------------------------------------------------------------------
{
 const w=newWorld();
 const ids=[];for(let n=1;n<=3;n++)ids.push(await w.film(60+n));
 w.calls.length=0;await read(w,ids);const three=w.calls.length;
 const more=[...ids];for(let n=4;n<=40;n++)more.push(await w.film(60+n));
 w.calls.length=0;await read(w,more);const forty=w.calls.length;
 assert.ok(forty-three<=6&&forty<three+37,'statements per chunk are bounded by the canonical reader\'s fixed-size person chunks, not per Film: '+three+' for 3 Films, '+forty+' for 40');
 const many51=[...more];for(let n=41;n<=55;n++)many51.push(await w.film(60+n));
 w.calls.length=0;await read(w,many51);assert.ok(w.calls.length<=2*forty+3,'55 Films are two chunks, each a bounded statement count: '+w.calls.length);
 w.calls.length=0;await read(w,ids);
 const FORBIDDEN=/^(film_show|film_generation|programme_generation|published_generation|published_film_show|film_epg_last_airing|watchlist_film_fence|discovery_.*|candidate_.*|rating.*|personal_.*|prediction_(?!basis).*|film_prediction.*)$/;
 for(const text of w.calls){
  for(const table of [...text.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gi)].map(m=>m[1].toLowerCase()))assert.equal(FORBIDDEN.test(table),false,'no availability, Watchlist, discovery, ratings or prediction table: '+table);
  assert.equal(/programme|published_epg|film_show|epg_|rating|admission|candidate_show/i.test(text),false,'no programme, admission, ratings or EPG read: '+text.slice(0,80));
 }
 // query plans of this module's own addressed statements: every real table by index or key, never a scan
 for(const [name,text] of Object.entries(M.READ_STATEMENTS)){
  const plan=w.explain(text.replace(/\?/,q('["film:tmdb:61"]')));
  assert.deepEqual(plan.filter(line=>/^SCAN /.test(line)&&!/^SCAN (json_each|\(subquery)/i.test(line)),[],name+' scans no real table: '+plan.join(' | '));
  assert.ok(plan.some(line=>/SEARCH /.test(line)),name+' is an indexed search: '+plan.join(' | '));
 }
 assert.deepEqual([...await M.readModelInputs(w.e,[])].length,0);
}

// ---- 11. equality with the P1 (#1286) persisted columns, on matching real-schema fixtures -------------------------------------------------------------------------------------------
{
 const w=newWorld(),id=await w.film(70);
 const r=await one(w,id),b=M.persistedBasisOf(r);
 const SIG=`(SELECT group_concat(role || ':' || person_id, '|') FROM (SELECT role, person_id FROM film_person_credit WHERE film_id = b.film_id ORDER BY role, ordinal))`;
 const fy=(f)=>`(SELECT value_digest FROM film_metadata_field WHERE film_id=b.film_id AND field='${f}')`;
 w.sql(`CREATE TABLE scratch_basis (film_id TEXT, year_digest TEXT, runtime_digest TEXT, synopsis_digest TEXT, genres_digest TEXT, original_title TEXT, credits_signature TEXT)`);
 const store=basis=>{w.sql(`DELETE FROM scratch_basis;INSERT INTO scratch_basis VALUES (${q(id)},${q(basis.yearDigest)},${q(basis.runtimeDigest)},${q(basis.synopsisDigest)},${q(basis.genresDigest)},${q(basis.originalTitle)},${q(basis.creditsSignature)})`);};
 // the P1 comparison, as its test states it: a row is "changed" when any stored value IS NOT the current one
 const sqlChanged=()=>w.rows(`SELECT 1 AS changed FROM scratch_basis b JOIN film f ON f.id=b.film_id WHERE b.year_digest IS NOT ${fy('year')} OR b.runtime_digest IS NOT ${fy('runtime')} OR b.synopsis_digest IS NOT ${fy('synopsis')} OR b.genres_digest IS NOT ${fy('genres')} OR b.original_title IS NOT f.original_title OR b.credits_signature IS NOT ${SIG}`).length>0;
 store(b);
 assert.equal(sqlChanged(),false,'the persisted columns round-trip: the P1 SQL sees no change');assert.equal(M.compareBasis(b,r).status,'same');
 assert.equal(b.creditsSignature,w.rows(`SELECT ${SIG.replace(/b\.film_id/,q(id))} AS s`)[0].s,'the credits signature equals the P1 SQL expression');
 for(const [vals,field] of [[{synopsis:'Changed.'},'synopsis'],[{year:2015},'year'],[{runtime:99},'runtime'],[{genres:['Horror']},'genres']]){
  w.setMeta(id,vals);const now=await one(w,id);
  assert.equal(sqlChanged(),true,field+': P1 SQL sees the change');assert.deepEqual(M.compareBasis(b,now).changed,[field],field+': the adapter names the same change');
  store(M.persistedBasisOf(now));assert.equal(sqlChanged(),false);Object.assign(b,M.persistedBasisOf(now));
 }
 w.sql(`UPDATE film SET original_title='Z' WHERE id=${q(id)}`);w.bump(id);assert.equal(sqlChanged(),true);assert.deepEqual(M.compareBasis(b,await one(w,id)).changed,['originalTitle']);
}

// ---- 12. dormant, read-only, no R2 ---------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const hits=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const p=dir+'/'+entry.name;if(entry.isDirectory())walk(p);else if(/\.(js|mjs)$/.test(entry.name)&&!p.endsWith('prediction-model-input.js')&&/(?:from\s*|import\s*\(\s*|require\(\s*)['"][^'"]*prediction-model-input/.test(fs.readFileSync(p,'utf8')))hits.push(p);}};
 walk('src');walk('scripts');
 assert.deepEqual(hits,[],'the adapter is dormant: no runtime or script imports it');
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
 assert.ok(full.results.length>0);assert.ok(full.results.every(r=>r.status==='not_delivered'),'baseline cases need baselineDecision (P10), which this node does not provide'); }
{ const mutate=(name,patch)=>({...p3Adapter,name,...patch});
 const displayInBasis=mutate('display in basis',{evaluateEdit(input){const out=p3Adapter.evaluateEdit(input),touched=Object.keys(input.edit.fields||{});return {...out,basisChanged:out.basisChanged||touched.some(n=>M.classifyField(n)==='display_only'),createsWork:out.createsWork||touched.some(n=>M.classifyField(n)==='display_only')};}});
 const ignoresSynopsis=mutate('ignores synopsis',{evaluateEdit(input){const out=p3Adapter.evaluateEdit(input);return (input.edit.fields||{}).synopsis?{...out,basisChanged:false,createsWork:false}:out;}});
 const epgInInput=mutate('epg in input',{materialInput(film){const r=p3Adapter.materialInput(film);return {...r,basis:r.basis+JSON.stringify(film.availability)};}});
 for(const mutant of [displayInBasis,ignoresSynopsis,epgInInput]){const result=await P0.runCases(mutant,{only:rowCases});assert.ok(result.results.some(r=>r.status==='fail'),mutant.name+' must fail a P0 case');} }

fs.rmSync(root,{recursive:true,force:true});
console.log('prediction model input tests passed');
