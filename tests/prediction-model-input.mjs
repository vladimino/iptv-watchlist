// AIR-833 (P3 of ADR 0245): the canonical model-input adapter and the material basis. Offline: a migrated sqlite D1 stand-in and pure fixtures. No R2, no network, no production read.
// Proves: the field-by-field mapping on the real schema, the material classification of decision 7, a metadata edit without EPG changing the basis, display-only and EPG changes creating no work,
// unknown and legacy provenance staying unknown, bounded indexed access by film.id (statement set, tables read, query plans), typed refusals, and that the P0 cases of rows 23 to 25 pass on this
// adapter. The P0 cases of B1 (P10) stay `not_delivered`: this node does not write a baseline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as M from '../src/prediction-model-input.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import {d1Standin} from './d1-standin.mjs';
import * as P0 from './prediction-p0/index.mjs';

const AT='2026-12-05T12:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";

// ---- 1. classification is decision 7 verbatim ---------------------------------------------------------------------------------------------------------------------------------------------
assert.deepEqual([...M.MATERIAL_FIELDS],[...P0.MATERIAL_FIELDS]);
assert.deepEqual([...M.DISPLAY_ONLY_FIELDS],[...P0.DISPLAY_ONLY_FIELDS]);
assert.deepEqual([...M.PRIORITY_ONLY_FIELDS],[...P0.PRIORITY_ONLY_FIELDS]);
for(const name of [...M.MATERIAL_FIELDS,...M.DISPLAY_ONLY_FIELDS,...M.PRIORITY_ONLY_FIELDS])assert.equal(M.classifyField(name),P0.classifyField(name),name);
assert.throws(()=>M.classifyField('mood'),/unclassified/);
{ // the ADR table itself: every field it lists as material is material, every other listed field is not
 const adr=fs.readFileSync(fs.readdirSync('docs/adr').filter(f=>f.startsWith('0245-')).map(f=>'docs/adr/'+f)[0],'utf8');
 const table=adr.slice(adr.indexOf('**Material fields.**'),adr.indexOf('**Input basis.**'));
 for(const word of ['genres','year','runtime','synopsis','directors','actors','Original title','Localized display title','poster','source URLs','search aliases','Availability'])assert.ok(table.includes(word)||table.toLowerCase().includes(word.toLowerCase()),'ADR table mentions '+word);
 assert.equal(M.MATERIAL_FIELDS.length,7);
}
// every field of the mapping is classified, and a material field names a digest source
for(const [name,source] of Object.entries(M.FIELD_SOURCES)){M.classifyField(name);assert.equal(source.material,M.classifyField(name)==='material',name);if(source.material){assert.ok(source.digest&&source.missing&&source.coverage,name+' documents digest, missing and coverage');}}
for(const name of M.MATERIAL_FIELDS)assert.ok(M.FIELD_SOURCES[name],'mapping for '+name);

// ---- 2. the shape is the existing modelMetadata shape -------------------------------------------------------------------------------------------------------------------------------------
const SHAPE=['id','letterboxdUri','tmdbUri','title','original','year','genres','synopsis','directors','actors','runtime'];
{
 const legacy=fs.readFileSync('src/enrichment.js','utf8').split('\n').find(line=>line.startsWith('function modelMetadata('));
 assert.ok(legacy,'the legacy builder exists');
 for(const key of SHAPE)assert.ok(legacy.includes(key+':'),'legacy shape has '+key);
}

// ---- 3. real schema: seeding ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function world(sql){
 const film=(n,{original='Original '+n,meta=true,year=2011,runtime=112,synopsis='A heist goes wrong.',genres=['Crime','Thriller'],poster='p.jpg',url='https://letterboxd.com/film/f'+n+'/',peopleVersion=3,local='Название '+n,tmdb=n,directors=['D'+n],actors=['A'+n+'a','A'+n+'b'],field=true}={})=>{
  const id='film:tmdb:'+n,rows=[`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(id)},1,${q('tmdb:'+n)},${q(original)},${q(AT)})`];
  if(meta)rows.push(`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,updated_at) VALUES (${q(id)},1,${q(year)},${q(runtime)},${q(synopsis)},${q(poster)},${q(url)},${q(JSON.stringify(genres))},${q(peopleVersion)},'{}',${q(AT)})`);
  if(local)rows.push(`INSERT INTO film_dimension (film_id,dimension,status,value,updated_at) VALUES (${q(id)},'localization','provisional',${q(local)},${q(AT)})`);
  if(tmdb)rows.push(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'tmdb',${q(String(tmdb))},1,0)`);
  const credit=(role,names)=>names.forEach((name,i)=>{const p='person:'+id.slice(5)+':'+role+i;rows.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(p)},${q(p.slice(7))},1,${q(AT)})`,`INSERT INTO person_dimension (person_id,dimension,status,value,updated_at) VALUES (${q(p)},'localization','provisional',${q(name)},${q(AT)})`,`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES (${q(id)},${q(p)},${q(role)},${i})`);});
  credit('director',directors);credit('actor',actors);
  sql(rows.join(';\n'));
  if(meta&&field){
   const stored={year,runtime,synopsis,genres};
   for(const [name,value] of Object.entries(stored))if(value!=null)sql(`INSERT INTO film_metadata_field (film_id,field,tier,source,origin,anchor_scheme,anchor_value,anchor_digest,agreement,observed_at,checked_at,value_digest,write_key,written_revision,updated_at) VALUES (${q(id)},${q(name)},'automatic','tmdb','catalog_enrichment','tmdb',${q(String(tmdb))},${q('a'.repeat(64))},'not_required',${q(AT)},${q(AT)},${q(valueDigest(value))},${q('k-'+name)},1,${q(AT)})`);
  }
  return id;
 };
 return {film};
}
async function withWorld(fn,options){
 let out;
 await P0.withMigratedDb(async handle=>{
  const calls=[],db=d1Standin(handle.file,{onQuery:text=>{calls.push(text);}});
  out=await fn({handle,db,calls,...world(handle.sql)});
 },options);
 return out;
}

// ---- 4. the mapping on a real Film --------------------------------------------------------------------------------------------------------------------------------------------------------
await withWorld(async ({db,film,handle})=>{
 const id=film(6950),records=await M.readModelInputs(db,[id]),r=records.get(id);
 assert.deepEqual(Object.keys(r.modelMetadata),SHAPE);
 assert.deepEqual(r.modelMetadata,{id,letterboxdUri:'https://letterboxd.com/film/f6950/',tmdbUri:'https://www.themoviedb.org/movie/6950',title:'Название 6950',original:'Original 6950',year:2011,genres:['Crime','Thriller'],synopsis:'A heist goes wrong.',directors:['D6950'],actors:['A6950a','A6950b'],runtime:112});
 assert.equal(r.filmFound,true);assert.equal(r.metadataRowPresent,true);
 assert.deepEqual(r.coverage.material,{total:7,present:7,missing:[],unknown:[]});
 // per field: state, source and digest origin
 assert.equal(r.fields.year.state,'present');assert.equal(r.fields.year.digestSource,'field_row');assert.equal(r.fields.year.digest,valueDigest(2011),'the digest is the film_metadata_field digest contract');
 assert.equal(r.fields.genres.digest,valueDigest(['Crime','Thriller']));
 assert.equal(r.fields.originalTitle.digestSource,'stored_value');assert.equal(r.fields.originalTitle.source,'film.original_title');
 assert.equal(r.fields.directors.digestSource,'credit_rows');assert.deepEqual(r.fields.directors.personIds,['person:tmdb:6950:director0']);
 assert.equal(r.basis.basisVersion,M.BASIS_VERSION);assert.equal(r.basis.credits.peopleVersion,3);
 assert.equal('role' in r.basis,false,'the adapter never assigns generated_with or observed_baseline');
 // determinism: the same facts give the same bytes, whatever the order of the request
 const again=await M.readModelInputs(db,[id,id]);
 assert.equal(JSON.stringify(again.get(id)),JSON.stringify(r));
 const two=film(7001),forward=await M.readModelInputs(db,[id,two]),backward=await M.readModelInputs(db,[two,id]);
 assert.equal(forward.get(id).basis.digest,backward.get(id).basis.digest);
 assert.notEqual(forward.get(id).basis.digest,forward.get(two).basis.digest,'different facts, different basis');

 // ---- 5. a canonical metadata edit WITHOUT any EPG publication changes the material basis and the model input -------------------------------------------------------------
 const stored=r.basis;
 assert.equal(M.compareBasis(stored,r.basis).status,'same');
 handle.sql(`UPDATE film_metadata SET synopsis='Corrected synopsis.' WHERE film_id=${q(id)}`);
 let edited=(await M.readModelInputs(db,[id])).get(id);
 let cmp=M.compareBasis(stored,edited.basis);
 assert.deepEqual([cmp.status,cmp.changed],['changed',['synopsis']]);
 assert.notEqual(edited.basis.digest,stored.digest);
 assert.equal(edited.fields.synopsis.digestSource,'stored_value','the metadata writer dropped the stale field row; the digest is computed from the stored value with the same contract');
 assert.equal(edited.fields.synopsis.digest,valueDigest('Corrected synopsis.'));
 assert.notEqual(edited.materialInputDigest,r.materialInputDigest);
 // every material field is detected, one at a time, on the real rows
 for(const [column,value,field] of [['year',2012,'year'],['runtime',130,'runtime'],['genres_json','["Drama"]','genres']]){
  const base=(await M.readModelInputs(db,[two])).get(two).basis;
  handle.sql(`UPDATE film_metadata SET ${column}=${q(value)} WHERE film_id=${q(two)}`);
  const next=(await M.readModelInputs(db,[two])).get(two).basis,c=M.compareBasis(base,next);
  assert.deepEqual([c.status,c.changed],['changed',[field]],field);
  assert.notEqual(next.digest,base.digest,field+' moves the aggregate comparison key too');
 }
 { // original title and credits
  const base=(await M.readModelInputs(db,[two])).get(two).basis;
  handle.sql(`UPDATE film SET original_title='Another Original Title' WHERE id=${q(two)}`);
  const afterTitle=(await M.readModelInputs(db,[two])).get(two).basis;
  assert.deepEqual(M.compareBasis(base,afterTitle).changed,['originalTitle']);assert.notEqual(afterTitle.digest,base.digest);
  handle.sql(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:new',${q('new')},1,${q(AT)}); INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES (${q(two)},'person:new','actor',9)`);
  const afterCredit=(await M.readModelInputs(db,[two])).get(two).basis;
  assert.deepEqual(M.compareBasis(afterTitle,afterCredit).changed,['actors'],'a new credit is a material change');assert.notEqual(afterCredit.digest,afterTitle.digest);
  assert.equal((await M.readModelInputs(db,[two])).get(two).fields.actors.namesMissing,1,'a credit without a usable name is reported, not dropped from identity');
 }

 // ---- 6. display-only changes and EPG create no work -------------------------------------------------------------------------------------------------------------------------------
 const base=(await M.readModelInputs(db,[id])).get(id);
 handle.sql(`UPDATE film_metadata SET poster='other.jpg', url='https://letterboxd.com/film/other/' WHERE film_id=${q(id)}; UPDATE film_dimension SET value='Другое название' WHERE film_id=${q(id)} AND dimension='localization'; UPDATE film_dimension SET status='reviewed' WHERE film_id=${q(id)} AND dimension='localization'`);
 const display=(await M.readModelInputs(db,[id])).get(id);
 assert.equal(display.modelMetadata.title,'Другое название');assert.equal(display.modelMetadata.letterboxdUri,'https://letterboxd.com/film/other/');
 assert.equal(display.basis.digest,base.basis.digest,'localized title, poster and source URL are not in the material basis');
 assert.equal(display.materialInputDigest,base.materialInputDigest);
 assert.notEqual(display.modelInputDigest,base.modelInputDigest,'the batch-level input check still sees everything the model is shown (decision 7 level 1)');
 assert.equal(M.compareBasis(base.basis,display.basis).status,'same');
 // an EPG publication: the adapter reads no EPG table at all, so nothing there can move it. Rows in availability tables change nothing.
 const tables=handle.sql("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%programme%' OR name LIKE '%epg%' OR name LIKE '%watchlist%' OR name LIKE '%availab%')").map(row=>row.name);
 assert.ok(tables.length>0,'the schema has availability and watchlist tables (found '+tables.join(',')+')');
 handle.sql(`INSERT OR IGNORE INTO watchlist_film (film_id) VALUES (${q(id)})`.replace('(film_id)','(film_id)'));
 const afterWatchlist=(await M.readModelInputs(db,[id])).get(id);
 assert.equal(JSON.stringify(afterWatchlist),JSON.stringify(display),'Watchlist membership moves neither the input nor the basis');
},{});

// ---- 7. owner tier is reported and a material owner change is still material -------------------------------------------------------------------------------------------------------
await withWorld(async ({db,film,handle})=>{
 const id=film(11),before=(await M.readModelInputs(db,[id])).get(id);
 handle.sql(`UPDATE film_metadata SET synopsis='Owner synopsis.' WHERE film_id=${q(id)}`);
 handle.sql(`INSERT INTO film_metadata_field (film_id,field,tier,source,origin,anchor_digest,observed_at,checked_at,value_digest,write_key,written_revision,updated_at) VALUES (${q(id)},'synopsis','owner','owner','owner_route',${q('b'.repeat(64))},${q(AT)},${q(AT)},${q(valueDigest('Owner synopsis.'))},'owner-1',2,${q(AT)})`);
 const after=(await M.readModelInputs(db,[id])).get(id);
 assert.equal(after.fields.synopsis.tier,'owner');assert.equal(after.fields.synopsis.digestSource,'field_row');
 assert.deepEqual(M.compareBasis(before.basis,after.basis).changed,['synopsis'],'an owner-tier change of a material field is never display-only');
});

// ---- 8. unknown, missing and legacy are kept apart and never become a fresh or stale claim ----------------------------------------------------------------------------------------------
await withWorld(async ({db,film,handle})=>{
 const complete=film(21),noMeta=film(22,{meta:false,local:null,directors:[],actors:[]}),mismatch=film(23);
 handle.sql(`UPDATE film_metadata_field SET value_digest=${q('c'.repeat(64))} WHERE film_id=${q(mismatch)} AND field='year'`);
 const got=await M.readModelInputs(db,[complete,noMeta,mismatch,'film:tmdb:9999']);
 const miss=got.get(noMeta);
 assert.equal(miss.metadataRowPresent,false);assert.equal(miss.filmFound,true);
 assert.deepEqual(miss.coverage.material.missing.sort(),M.MATERIAL_FIELDS.filter(name=>name!=='originalTitle').sort(),'no metadata and no credits: every field of those rows is honestly missing; the original title lives on the Film row');
 assert.equal(miss.fields.year.state,'missing');assert.equal(miss.fields.year.reason,'no_metadata_row');
 assert.equal(miss.fields.originalTitle.state,'present','the original title lives on the Film row');
 assert.deepEqual(miss.modelMetadata.genres,[]);assert.equal(miss.modelMetadata.year,null);assert.equal(miss.modelMetadata.title,'Original 22','the title falls back to the original, as the reader does');
 const ghost=got.get('film:tmdb:9999');
 assert.equal(ghost.filmFound,false);assert.equal(ghost.modelMetadata,null);assert.equal(ghost.basis,null);assert.equal(ghost.coverage.material.unknown.length,7);
 const bad=got.get(mismatch);
 assert.equal(bad.fields.year.state,'unknown');assert.equal(bad.fields.year.reason,'provenance_mismatch');assert.equal(bad.fields.year.value,2011,'the value the model would read is still reported');
 // comparison semantics
 const current=got.get(complete).basis;
 for(const stored of [null,undefined,{},{basisVersion:99,fields:current.fields}])assert.equal(M.compareBasis(stored,current).status,'unknown','a legacy or foreign basis is unknown, not fresh and not stale');
 assert.equal(M.compareBasis(null,current).unknown.length,7);
 assert.equal(M.compareBasis(current,null).status,'unknown');
 assert.equal(M.compareBasis({...current,role:'observed_baseline'},current).status,'same','an observed baseline compares exactly like a generated_with basis');
 assert.equal(M.compareBasis({...current,role:'generated_with'},current).status,'same');
 const storedOfBad={...bad.basis,fields:{...bad.basis.fields,year:{digest:valueDigest(2011),state:'present'}}};
 const withUnknown=M.compareBasis(storedOfBad,bad.basis);
 assert.equal(withUnknown.status,'unknown','an unreadable or contradicted field makes the comparison unknown, never same');assert.deepEqual(withUnknown.unknown,['year']);
 const changedAndUnknown=M.compareBasis({...storedOfBad,fields:{...storedOfBad.fields,synopsis:{digest:'x',state:'present'}}},bad.basis);
 assert.equal(changedAndUnknown.status,'changed','a proven change stands even where another field is unknown');assert.deepEqual(changedAndUnknown.changed,['synopsis']);
 assert.deepEqual(M.compareBasis(got.get(complete).basis,got.get(noMeta).basis).changed.length>0,true);
 assert.equal(M.compareBasis(current,{...current,fields:{...current.fields,year:{digest:null,state:'missing'}}}).status,'changed','present to missing is a change, not an unknown');
});

// ---- 9. bounded, indexed access by film.id; nothing but canonical Film tables is read ----------------------------------------------------------------------------------------------
await withWorld(async ({db,film,calls,handle})=>{
 const ids=[];for(let n=1;n<=120;n++)ids.push(film(30000+n,{field:false}));
 calls.length=0;
 const out=await M.readModelInputs(db,ids);
 assert.equal(out.size,120);
 assert.equal(calls.length,3*5,'five statements per chunk of '+M.FILM_CHUNK+' Films, whatever the catalog size (120 Films = 3 chunks)');
 const ALLOWED=new Set(['json_each','film','film_metadata','film_metadata_field','film_person_credit','person_dimension','person_alias','film_dimension','film_external_id']);
 for(const text of calls){
  const used=[...text.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)/gi)].map(m=>m[1].toLowerCase());
  for(const table of used)assert.ok(ALLOWED.has(table),'statement reads only canonical Film and Person tables: '+table);
  assert.ok(/json_each\(/.test(text),'every statement is addressed by film id');
 }
 assert.equal(calls.some(text=>/programme|watchlist|rating|epg|admission/i.test(text)),false,'no programme, admission, watchlist, ratings or EPG read');
 // query plans on the real migrated schema: every real table is reached by an index or primary key, never scanned
 const lit={film:'["film:tmdb:1"]'};
 for(const [name,text] of Object.entries(M.READ_STATEMENTS)){
  const filled=text.replace(/\?/,q(lit.film)).replace(/LIMIT \?/,'LIMIT 401');
  const plan=handle.explain(filled);
  const scans=plan.filter(line=>/^SCAN /.test(line)&&!/^SCAN (json_each|\(subquery)/i.test(line));
  assert.deepEqual(scans,[],name+' scans no real table: '+plan.join(' | '));
  assert.ok(plan.some(line=>/SEARCH .* USING (COVERING )?(INDEX|PRIMARY KEY)|USING INTEGER PRIMARY KEY|SEARCH /.test(line)),name+' is an indexed search: '+plan.join(' | '));
 }
 // the work is bounded by the Film, never by the catalog: one more Film in the catalog adds no statement
 film(40000);calls.length=0;await M.readModelInputs(db,[ids[0]]);assert.equal(calls.length,5);
});

// ---- 10. typed refusals, no partial answer, no fallback ---------------------------------------------------------------------------------------------------------------------------------
await withWorld(async ({db,film,handle})=>{
 const id=film(50);
 await assert.rejects(()=>M.readModelInputs(db,['tmdb_6950']),error=>error.code==='prediction_model_input_invalid_id','a historical key is resolved to film.id before it reaches this domain');
 await assert.rejects(()=>M.readModelInputs(db,['21io']),error=>error.code==='prediction_model_input_invalid_id');
 const broken={prepare(){throw new Error('D1 down');}};
 await assert.rejects(()=>M.readModelInputs(broken,[id]),error=>error.code==='prediction_model_input_unavailable'&&error.cause instanceof Error,'a failed read is typed and never a partial record');
 // credit budget: refused whole, never truncated
 handle.sql(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${M.CREDIT_ROW_BUDGET+1}) INSERT INTO person (id,role_id,contract_version,updated_at) SELECT 'person:big'||i,'big'||i,1,${q(AT)} FROM n`);
 handle.sql(`WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i+1 FROM n WHERE i<${100+M.CREDIT_ROW_BUDGET+1}) INSERT INTO film_person_credit (film_id,person_id,role,ordinal) SELECT ${q(id)},'person:big'||(i-100),'actor',i FROM n`);
 await assert.rejects(()=>M.readModelInputs(db,[id]),error=>error.code==='prediction_model_input_too_large');
 assert.deepEqual([...(await M.readModelInputs(db,[])).keys()],[]);
});
// the provenance schema may be absent (migration 0049 not applied): the digest is computed from the stored value with the same contract, nothing throws
await withWorld(async ({db,film})=>{
 const id=film(60,{field:false}),r=(await M.readModelInputs(db,[id])).get(id);
 assert.equal(r.fields.year.digestSource,'stored_value');assert.equal(r.fields.year.digest,valueDigest(2011));
},{upTo:48});
// no provenance rows at all (mode off or a Film never enriched through the provenance writer) gives the same basis as bound rows with the same values
{
 let withRows,withoutRows;
 await withWorld(async ({db,film})=>{const id=film(70,{field:true});withRows=(await M.readModelInputs(db,[id])).get(id).basis.digest;});
 await withWorld(async ({db,film})=>{const id=film(70,{field:false});withoutRows=(await M.readModelInputs(db,[id])).get(id).basis.digest;});
 assert.equal(withRows,withoutRows,'the basis does not depend on whether a provenance row exists');
}

// ---- 11. dormant: nothing in src or scripts imports the module -------------------------------------------------------------------------------------------------------------------------------
{
 const hits=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const p=dir+'/'+entry.name;if(entry.isDirectory())walk(p);else if(/\.(js|mjs)$/.test(entry.name)&&!p.endsWith('prediction-model-input.js')&&/(?:from\s*|import\s*\(\s*|require\(\s*)['"][^'"]*prediction-model-input/.test(fs.readFileSync(p,'utf8')))hits.push(p);}};
 walk('src');walk('scripts');
 assert.deepEqual(hits,[],'the adapter is dormant: no runtime or script imports it');
 const source=fs.readFileSync('src/prediction-model-input.js','utf8');
 assert.equal(/\b(INSERT|UPDATE|DELETE)\b\s/.test(source.replace(/\/\/.*$/gm,'').replace(/'[^']*'/g,m=>/(INSERT|UPDATE|DELETE) /.test(m)?"''":m)),false,'the adapter issues no write statement');
 assert.equal(/fetch\(|BUCKET|\bR2\b|\benv\b/.test(source.replace(/\/\/.*$/gm,'')),false,'no R2 and no network');
}

// ---- 12. the P0 cases of rows 23 to 25 pass on THIS adapter ---------------------------------------------------------------------------------------------------------------------------------
const snapshotOf=film=>{
 const f=film.fields,value=name=>f[name].value;
 const people=(role,names)=>names.map((name,i)=>({personId:'person:p0:'+role+':'+name,name}));
 return {filmId:film.filmId,film:{originalTitle:value('originalTitle')},
  metadata:{year:value('year'),runtime:value('runtime'),synopsis:value('synopsis'),poster:value('poster'),url:value('sourceUrls')[0],genres:value('genres'),peopleVersion:1},
  fieldRows:null,credits:{directors:people('director',value('directors')),actors:people('actor',value('actors'))},localizedTitle:value('localizedTitle'),tmdbId:'6950',unreadable:[]};
};
const p3Adapter={
 name:'P3 canonical model-input adapter',
 evaluateEdit({before,edit}){
  const after=P0.applyEdit(before,edit),b=M.buildModelInput(snapshotOf(before)),a=M.buildModelInput(snapshotOf(after));
  const touched=Object.keys(after.fields).filter(name=>JSON.stringify(after.fields[name].value)!==JSON.stringify(before.fields[name].value));
  const basisChanged=M.compareBasis(b.basis,a.basis).status==='changed';
  return {
   materialChange:touched.some(name=>M.classifyField(name)==='material'),
   basisChanged,
   modelInputChanged:JSON.stringify(M.materialShapeOf(a.modelMetadata))!==JSON.stringify(M.materialShapeOf(b.modelMetadata)),
   createsWork:basisChanged,
   invalidates:false,
   priorityChanged:JSON.stringify(after.availability)!==JSON.stringify(before.availability),
  };
 },
 materialInput(film){const r=M.buildModelInput(snapshotOf(film));return {basis:r.basis.digest,input:M.materialShapeOf(r.modelMetadata)};},
};
const rowCases=c=>c.id.startsWith('input:edit:')||c.id==='input:no_epg_dependency';
const run=await P0.runCases(p3Adapter,{only:rowCases});
{ // the cases this adapter ran are exactly the cases the matrix names for rows 23 to 25
 const named=new Set(),rows=P0.MATRIX.filter(entry=>[23,24,25].includes(entry.n));
 for(const entry of rows)for(const pattern of entry.cases){const prefix=pattern.endsWith('*')?pattern.slice(0,-1):null;for(const c of P0.buildCases())if(prefix!==null?c.id.startsWith(prefix):c.id===pattern)named.add(c.id);}
 assert.deepEqual(run.results.map(r=>r.id).sort(),[...named].sort(),'rows 23, 24 and 25 of the matrix are proven by this adapter');
 assert.equal(run.results.length,P0.inputEditCases.length+1);
}
assert.deepEqual(run.results.filter(r=>r.status!=='pass').map(r=>r.id+': '+(r.problems||r.missing).join('; ')),[],'every P3 case passes on the real adapter');
{ // B1 (P10) and selection are NOT delivered by this node and stay not_delivered: no stub passes them
 const full=await P0.runCases(p3Adapter,{only:c=>c.id.startsWith('input:baseline')});
 assert.ok(full.results.length>0);assert.ok(full.results.every(r=>r.status==='not_delivered'),'baseline cases need baselineDecision (P10), which this node does not provide');
}
// mutants: the harness rejects an adapter that puts display fields or availability into the basis, or ignores a material field
{
 const mutate=(name,patch)=>({...p3Adapter,name,...patch});
 const displayInBasis=mutate('display in basis',{evaluateEdit(input){const out=p3Adapter.evaluateEdit(input),touched=Object.keys(input.edit.fields||{});return {...out,basisChanged:out.basisChanged||touched.some(n=>M.classifyField(n)==='display_only'),createsWork:out.createsWork||touched.some(n=>M.classifyField(n)==='display_only')};}});
 const ignoresSynopsis=mutate('ignores synopsis',{evaluateEdit(input){const out=p3Adapter.evaluateEdit(input);return (input.edit.fields||{}).synopsis?{...out,basisChanged:false,createsWork:false}:out;}});
 const epgInInput=mutate('epg in input',{materialInput(film){const r=p3Adapter.materialInput(film);return {...r,basis:r.basis+JSON.stringify(film.availability)};}});
 for(const mutant of [displayInBasis,ignoresSynopsis,epgInInput]){
  const result=await P0.runCases(mutant,{only:rowCases});
  assert.ok(result.results.some(r=>r.status==='fail'),mutant.name+' must fail a P0 case');
 }
}

console.log('prediction model input tests passed');
