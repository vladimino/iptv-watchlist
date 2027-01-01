// AIR-1313 (ADR 0336): film_stale_prediction_input (0128) holds exactly the rows of the computed material-change comparison after every real writer, and the reader answers the same with and without it.
// Real migration chain over the sqlite D1 stand-in; the real metadata, prediction-repository, baseline and merge writers. Synthetic ids only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import * as R from '../src/film-prediction-repository.js';
import {baselineInsertStatement} from '../src/film-prediction-baseline.js';
import {BASIS_VERSION} from '../src/prediction-model-input.js';
import {canonicalRecoveryProvider,MATERIAL_SQL,STALE_SQL} from '../src/film-prediction-runtime.js';
import {mutateFilm,mergeFilms} from '../src/canonical-mutations.js';
import {readFilmSnapshot,writeFilmFacts} from '../src/canonical-film-writers.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import {sha256Hex} from '../src/sha256-sync.js';

const M128=fs.readFileSync('migrations/0128_film_stale_prediction_input.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const r=run(file,text);if(r.status!==0)throw new Error(r.stderr);};
const T='2027-01-01T10:00:00.000Z';
let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*60000).toISOString();
const order=(a,b)=>(a.film_id+a.field).localeCompare(b.film_id+b.field);
// the stored rows against the comparison computed from the source tables
const equal=(file,label)=>{const stored=sql(file,STALE_SQL).sort(order),computed=sql(file,MATERIAL_SQL).sort(order);assert.deepEqual(stored,computed,label);return stored.map(row=>row.film_id.slice(-3)+':'+row.field);};
const passStale=async file=>{ // the fallback's answer: the same database without the table
 const copy=file+'.pre';fs.copyFileSync(file,copy);
 for(const row of sql(copy,"SELECT name FROM sqlite_master WHERE type='trigger' AND instr(name,'film_stale_prediction_input')=1"))exec(copy,'DROP TRIGGER '+row.name+';');
 exec(copy,'DROP TABLE film_stale_prediction_input;');
 const out=(await canonicalRecoveryProvider(d1Standin(copy))).staleVersions().sort();fs.rmSync(copy);return out;
};
const same=async(w,label)=>{const out=(await canonicalRecoveryProvider(w.db)).staleVersions().sort();assert.deepEqual(out,await passStale(w.file),label);return out;};

const ID='film:tmdb:603',OTHER='film:tmdb:604';
function world(){
 const file=migrated();
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
  +"INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{\"runId\":\"run1\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}');");
 const db=d1Standin(file);
 return {file,db,env:{DB:db},repo:R.createFilmPredictionRepository(db,{now:clock})};
}
const seed=async(w,id,tmdb)=>{await mutateFilm(w.env,{id,expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:'Film '+tmdb,externalIds:[{scheme:'tmdb',value:tmdb,trusted:true}],aliases:[]}});};
let request=0;
async function declare(w,id,fields){
 const at=clock(),snapshot=await readFilmSnapshot(w.env,id),anchor=snapshot.provenance.anchors.computed.tmdb;
 const declared=Object.fromEntries(Object.keys(fields).map(field=>[field,{source:'tmdb',anchor:{scheme:'tmdb',value:anchor.value},observedAt:at,agreedAnchorDigest:snapshot.provenance.anchors.digest,...(field==='synopsis'?{language:/[а-я]/i.test(fields.synopsis)?'ru':'en',languageBasis:'explicit'}:{})}]));
 await writeFilmFacts(w.env,{id,at,requestId:'req-'+(++request),expectedRevision:snapshot.revision,film:{contractVersion:1},metadata:{updatedAt:at,declared,...fields},requireExisting:true});
}
const H=label=>sha256Hex('air1313:'+label);
// a basis made from values: absent ones are unknown
const basisOf=values=>({basis_version:BASIS_VERSION,original_title_state:'missing',original_title:null,credits_state:'missing',credits_signature:null,credits_people_version:null,
 ...Object.fromEntries(['year','runtime','synopsis','genres'].flatMap(name=>values[name]===undefined
  ?[[name+'_state','unknown'],[name+'_digest',null],[name+'_digest_source',null]]
  :[[name+'_state','present'],[name+'_digest',valueDigest(values[name])],[name+'_digest_source','field_row']]))});
async function commit(w,filmId,label,basis){
 const current=R.expectedFromOutcome((await w.repo.readCurrent([filmId]))[filmId]),fp=R.fingerprintIdentityOf({content:label,kind:'fixture',fingerprintSchemaVersion:1});
 const payload={predictedRating:3.5,probability4Plus:0.45,confidence:'medium',tasteProfileVersion:1,tasteProfileHash:H('profile'),fingerprintPromptVersion:1,predictionPromptVersion:1,runId:'run1',trigger:'manual',generatedAt:T,label,filmId,fingerprintHash:fp.fingerprintHash,fingerprintSchemaVersion:1};
 const out=await w.repo.commitVersion({filmId,expected:current,
  version:{versionId:R.versionIdOf(payload),payloadJson:JSON.stringify(payload),predictedRating:3.5,probability4Plus:0.45,confidence:'medium',profileVersion:1,profileHash:H('profile'),predictionPromptVersion:1,runId:'run1',generatedAt:T},
  generation:{runId:'run1',inputDigest:label,discriminator:0,...fp,schemaVersion:1,promptVersion:1,produced:'generated',producedFields:null,generatedAt:T},basis,generationBasis:basis,fence:{control:{},lease:{runId:'run1',epoch:1,token:'tok'}}});
 assert.equal(out.ok,true,JSON.stringify(out));return R.versionIdOf(payload);
}

const w=world();
await seed(w,ID,'603');await seed(w,OTHER,'604');
exec(w.file,`UPDATE film_metadata_provenance_control SET mode='enforce',revision=revision+1,updated_at='${T}',updated_by='test' WHERE id=1`);
const EN='A hacker learns the world is a simulation.',RU='Хакер узнаёт, что мир является симуляцией.',RU2='Хакер спасает город от наводнения.';
const first={year:1999,runtime:136,synopsis:EN,genres:['Action']};
await declare(w,ID,first);await declare(w,OTHER,first);
assert.deepEqual(equal(w.file,'metadata without predictions'),[]);

// pointer insert and basis insert (repository): one differing scalar, one unknown basis value (never a change)
await commit(w,ID,'v1',basisOf({year:1999,runtime:100,synopsis:EN}));
assert.deepEqual(equal(w.file,'first commit'),['603:runtime']);
await commit(w,OTHER,'o1',basisOf(first));
assert.deepEqual(equal(w.file,'an equal basis adds nothing'),['603:runtime']);
await same(w,'after the commits');

// metadata writers: upsert (new value), upsert (back to the basis value), owner-independent delete by the 0049 invalidation
await declare(w,ID,{year:2000});
assert.deepEqual(equal(w.file,'field upsert'),['603:runtime','603:year']);
await declare(w,ID,{year:1999,runtime:100});
assert.deepEqual(equal(w.file,'back to the basis values'),[]);
await declare(w,ID,{runtime:137});
assert.deepEqual(equal(w.file,'differs again'),['603:runtime']);
// a raw value change, as old code writes it
exec(w.file,`UPDATE film_metadata SET runtime=138 WHERE film_id='${ID}';`);
assert.deepEqual(equal(w.file,'the invalidation trigger removed the field row: unknown is not a change'),[]);
await declare(w,ID,{runtime:139});
assert.deepEqual(equal(w.file,'the field row returns'),['603:runtime']);

// synopsis: a language change stays a stored row and is excused at read; a rewrite is material
await declare(w,ID,{runtime:100,synopsis:RU});
assert.deepEqual(equal(w.file,'translated'),['603:synopsis']);
assert.deepEqual(await same(w,'language only'),[]);
await declare(w,ID,{synopsis:RU2});
assert.deepEqual(equal(w.file,'rewritten'),['603:synopsis']);
assert.equal((await same(w,'rewrite')).length,1);

// pointer update: a new version with a current basis, then a conflict
await declare(w,ID,{genres:['Drama']});
await commit(w,ID,'v2',basisOf({year:1999,runtime:100,synopsis:RU2,genres:['Drama']}));
assert.deepEqual(equal(w.file,'a refreshed prediction'),[]);
await commit(w,ID,'v3',basisOf({year:1,runtime:1}));
assert.deepEqual(equal(w.file,'version replaced'),['603:runtime','603:year']);
const conflict=await w.repo.markConflict({filmId:ID,expected:R.expectedFromOutcome((await w.repo.readCurrent([ID]))[ID]),reason:'test_conflict',fence:{control:{},lease:{runId:'run1',epoch:1,token:'tok'}}});
assert.equal(conflict.ok,true,JSON.stringify(conflict));
assert.deepEqual(equal(w.file,'a conflict has no rows'),[]);

// a basis recorded after the pointer (observed baseline)
{
 await seed(w,'film:tmdb:605','605');await declare(w,'film:tmdb:605',first);
 const versionId=await commit(w,'film:tmdb:605','b1',basisOf(first));
 // a pointer whose version has no basis yet
 const bare=H('bare');
 const columns=sql(w.file,"SELECT name FROM pragma_table_info('film_prediction_version')").map(row=>row.name);
 exec(w.file,`INSERT INTO film_prediction_version (${columns.join(',')}) SELECT ${columns.map(name=>name==='version_id'?`'${bare}'`:name).join(',')} FROM film_prediction_version WHERE version_id='${versionId}';UPDATE film_prediction_pointer SET version_id='${bare}' WHERE film_id='film:tmdb:605';`);
 assert.deepEqual(equal(w.file,'no basis, no rows'),[]);
 const [text,binds]=baselineInsertStatement({filmId:'film:tmdb:605',versionId:bare,basis:basisOf({year:1998}),observedAt:T});
 await w.db.prepare(text).bind(...binds).run();
 assert.deepEqual(equal(w.file,'observed baseline'),['605:year']);
 await same(w,'baseline');
}

// a merge moves the retired Film's values onto a predicted survivor; pointer delete leaves nothing behind
{
 const RETIRED='film:tmdb:606';
 await seed(w,RETIRED,'606');await declare(w,RETIRED,{...first,year:2001});
 for(const table of ['film_search_term','film_search_sort'])exec(w.file,'DELETE FROM '+table+';');
 assert.ok(!equal(w.file,'before merge').includes('604:year'));
 const from=(await readFilmSnapshot(w.env,RETIRED)).revision,to=(await readFilmSnapshot(w.env,OTHER)).revision;
 await mergeFilms(w.env,{from:RETIRED,to:OTHER,expected:{from,to},at:clock(),evidence:{verified:true},resolve:{metadata:'retired'}});
 assert.ok(equal(w.file,'after merge').includes('604:year'),'the survivor took the retired value');
 await same(w,'after merge');
 exec(w.file,"DELETE FROM film_prediction_pointer WHERE film_id='film:tmdb:604';");
 assert.deepEqual(equal(w.file,'pointer delete').filter(key=>key.startsWith('604:')),[]);
}

// the migration: refusals, and the one-off fill of a populated version 127 database
{
 const dump=file=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30}).stdout);
 for(const file of [migrated(126),migrated(128)]){const before=dump(file);assert.notEqual(run(file,M128).status,0);assert.equal(dump(file),before);}
 const file=migrated(127);
 for(const table of ['film','film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_version','film_prediction_pointer','film_prediction_basis','film_metadata_field']){
  const rows=sqliteSync([w.file,'.mode insert '+table,'SELECT * FROM '+table+';'],{encoding:'utf8',maxBuffer:1<<28});
  assert.equal(rows.status,0,String(rows.stderr));
  const text=String(rows.stdout);if(text.trim())exec(file,'PRAGMA foreign_keys=OFF;\n'+text);
 }
 const computed=sql(file,MATERIAL_SQL).sort(order);assert.ok(computed.length>0,'the predecessor has differing rows');
 const before=(await canonicalRecoveryProvider(d1Standin(file))).staleVersions().sort();
 // a partial apply (the table and triggers without the fill or the version) is not installed: the reader keeps computing, on the same binding and after the apply finishes it reads the table
 const partial=file+'.partial';fs.copyFileSync(file,partial);
 exec(partial,M128.slice(M128.indexOf('CREATE TABLE film_stale_prediction_input'),M128.indexOf('-- The one-off fill')));
 assert.deepEqual(sql(partial,STALE_SQL),[]);assert.ok(before.length>0);
 const partialDb=d1Standin(partial);
 assert.deepEqual((await canonicalRecoveryProvider(partialDb)).staleVersions().sort(),before,'an empty table below version 128 hides nothing');
 exec(partial,M128.slice(M128.indexOf('-- The one-off fill')));
 assert.deepEqual((await canonicalRecoveryProvider(partialDb)).staleVersions().sort(),before,'the negative probe was not kept');
 exec(file,M128);
 assert.equal(Number(sql(file,'SELECT version FROM schema_contract')[0].version),128);
 assert.deepEqual(sql(file,STALE_SQL).sort(order),computed,'the fill equals the computed comparison');
 assert.deepEqual((await canonicalRecoveryProvider(d1Standin(file))).staleVersions().sort(),before,'the same answer before and after the apply');
}
console.log('film-stale-prediction-input: ok');
