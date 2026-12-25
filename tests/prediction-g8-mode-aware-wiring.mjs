// AIR-764 G8 wiring: the accepted mode-aware proof on P3, P5 (both persisted owners), P6 start/validate/submit and P10 observed baseline.
// Actual legacy, canonical and rollback reads on the real schema. Offline scratch sqlite only. No production read or write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import * as M from '../src/prediction-model-input.js';
import * as S from '../src/film-prediction-selection.js';
import * as Run from '../src/film-prediction-runner.js';
import * as Repo from '../src/film-prediction-repository.js';
import * as Baseline from '../src/film-prediction-baseline.js';
import * as Members from '../src/canonical-person-membership.js';
import * as Store from '../src/canonical-person-store.js';
import {mutateFilm,mutatePerson} from '../src/canonical-mutations.js';
import {recordLocalizationSources} from '../src/localization-sources.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';
import {loadBundle} from './prediction-p17e-bundle-lib.mjs';
import {workerBundle} from './worker-bundle.mjs';

const AT='2026-12-19T12:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const H=label=>sha256Hex('g8w:'+label);
const NOW=Date.parse(AT);
const iso=ms=>new Date(ms).toISOString();

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-g8-wire-'));
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
const chain=migrated();
sql(chain,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
sql(chain,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");
sql(chain,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
let copies=0;
function world(){
 const file=path.join(root,'w'+(copies++)+'.sqlite');
 fs.copyFileSync(chain,file);
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1");
 sql(file,"UPDATE film_person_baseline SET state='verified' WHERE id=1");
 sql(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
 sql(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 sql(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 const db=d1Standin(file);
 const env={DB:db,R2:new Proxy({},{get(){throw new Error('R2 must not be touched');}})};
 const rev=(kind,id)=>Number(sql(file,`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind=${q(kind)} AND id=${q(id)}),0) AS r`)[0].r);
 const auto=async(kind,id,value)=>recordLocalizationSources(env,{kind,id,expectedRevision:rev(kind,id),at:AT,requestId:'r-'+id+value,sources:[{source:'wikidata',value,sourceVersion:'v1',provenance:{},observedAt:AT}]});
 const person=async(id,name)=>{await mutatePerson(env,{id,expectedRevision:0,at:AT,person:{roleId:id.slice(7),contractVersion:1}});if(name)await auto('person',id,name);};
 const setMeta=(id,vals)=>{
  const cur=sql(file,`SELECT * FROM film_metadata WHERE film_id=${q(id)}`)[0]||{year:null,runtime:null,synopsis:null,poster:null,url:null,genres_json:'[]'};
  const next={year:2011,runtime:112,synopsis:'A heist goes wrong.',poster:'p.jpg',url:'https://letterboxd.com/film/g8/',genres:['Crime'],...vals};
  const statements=[`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,updated_at) VALUES (${q(id)},1,${q(next.year)},${q(next.runtime)},${q(next.synopsis)},${q(next.poster)},${q(next.url)},${q(JSON.stringify(next.genres))},1,'{}',${q(AT)}) ON CONFLICT(film_id) DO UPDATE SET year=excluded.year,runtime=excluded.runtime,synopsis=excluded.synopsis,poster=excluded.poster,url=excluded.url,genres_json=excluded.genres_json`];
  for(const field of ['year','runtime','synopsis','genres'])statements.push(`INSERT OR REPLACE INTO film_metadata_field (film_id,field,tier,source,origin,anchor_scheme,anchor_value,anchor_digest,agreement,observed_at,checked_at,value_digest,write_key,written_revision,updated_at) VALUES (${q(id)},${q(field)},'automatic','tmdb','catalog_enrichment','tmdb','1',${q('a'.repeat(64))},'not_required',${q(AT)},${q(AT)},${q(valueDigest(next[field]))},${q('k-'+field)},1,${q(AT)})`);
  statements.push(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)}) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at`);
  sql(file,statements.join(';\n'));
 };
 let generation=0;
 const mode=name=>{generation++;sql(file,`UPDATE canonical_person_authority SET mode=${q(name)}, generation=${generation}, updated_at=${q(AT)} WHERE id=1`);};
 const read=async id=>(await M.readModelInputs(env,[id])).get(id);
 return {file,db,env,rev,person,setMeta,mode,read,sql:text=>sql(file,text)};
}

async function seedCast(w,n){
 const id='film:tmdb:'+n;
 await mutateFilm(w.env,{id,expectedRevision:0,at:AT,film:{contractVersion:1,originalTitle:'Original '+n,externalIds:[{scheme:'tmdb',value:String(n),trusted:true}]}});
 await w.person('person:director/'+n+'d','Режиссёр');
 await w.person('person:actor/'+n+'-0','Актёр А');
 await w.person('person:actor/'+n+'-1','Актёр Б');
 await w.person('person:tmdb_actor/'+n,'Актёр Б');
 await mutateFilm(w.env,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[
  {personId:'person:actor/'+n+'-0',role:'actor'},{personId:'person:actor/'+n+'-1',role:'actor'},{personId:'person:tmdb_actor/'+n,role:'actor'},{personId:'person:director/'+n+'d',role:'director'}
 ]}});
 await autoTitle(w,id,'Название '+n);
 w.setMeta(id,{});
 const bridge=source=>({scheme:'imdb_nm',value:'nm'+String(n).padStart(7,'0'),trusted:true,source,obtained:'external_ids',observedAt:AT});
 for(const [pid,source] of [['person:actor/'+n+'-1','letterboxd'],['person:tmdb_actor/'+n,'tmdb']])
  await Store.writeRecordEvidence(w.env,{personId:pid,expectedRevision:w.rev('person',pid),at:AT,records:[{recordId:pid,source,externalIds:[bridge(source)],aliases:[],credits:[]}]});
 return id;
}
async function autoTitle(w,id,title){
 await recordLocalizationSources(w.env,{kind:'film',id,expectedRevision:w.rev('film',id),at:AT,requestId:'t-'+id,sources:[{source:'wikidata',value:title,sourceVersion:'v1',provenance:{},observedAt:AT}]});
}

const persistBasis=(w,filmId,owner,basis,role='generated_with')=>{
 const cols=M.BASIS_COLUMNS.map(c=>q(basis[c])).join(',');
 const observed=role==='observed_baseline';
 w.sql(`INSERT INTO film_prediction_basis (film_id,${owner.versionId?'version_id':'generation_event_id'},role,basis_status,observed_at,${M.BASIS_COLUMNS.join(',')},recorded_at) VALUES (${q(filmId)},${q(owner.versionId||owner.generationEventId)},${q(role)},${q(observed?'observed_unproven_interval':null)},${q(observed?AT:null)},${cols},${q(AT)})`);
};

function plantPrediction(w,filmId,basis){
 const vid=H('v-'+filmId),hash=H('fp-'+filmId),bound='bound-'+filmId,cur='gen-'+filmId;
 w.sql(`INSERT INTO film_prediction_fingerprint VALUES (${q(filmId)},${q(hash)},'{}',${q(H('c-'+filmId))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(filmId)},${q(bound)},${q(hash)},1,1,'recorded','legacy_import','unknown',NULL,${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(filmId)},${q(cur)},${q(hash)},1,1,'recorded','legacy_import','unknown',NULL,${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(filmId)},${q(vid)},3.5,0.45,'medium',1,${q(H('profile'))},1,NULL,NULL,${q(bound)},${q(hash)},1,'{}',${q(H('payload'))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_pointer VALUES (${q(filmId)},'present',${q(vid)},${q(cur)},NULL,${q(AT)})`);
 persistBasis(w,filmId,{versionId:vid},basis);
 persistBasis(w,filmId,{generationEventId:cur},basis);
 return {vid,cur};
}

function basisProvider(w){
 return {sql:`SELECT film_id,basis_version,year_state,year_digest,runtime_state,runtime_digest,synopsis_state,synopsis_digest,genres_state,genres_digest,original_title_state,original_title,credits_state,credits_signature FROM fx_g8_basis`};
}

async function fillCurrentBasis(w,filmId){
 w.sql(`CREATE TABLE IF NOT EXISTS fx_g8_basis (film_id TEXT PRIMARY KEY, basis_version INTEGER, year_state TEXT, year_digest TEXT, runtime_state TEXT, runtime_digest TEXT, synopsis_state TEXT, synopsis_digest TEXT, genres_state TEXT, genres_digest TEXT, original_title_state TEXT, original_title TEXT, credits_state TEXT, credits_signature TEXT)`);
 const rec=await w.read(filmId);
 const b=M.persistedBasisOf(rec);
 w.sql(`INSERT OR REPLACE INTO fx_g8_basis VALUES (${q(filmId)},1,${q(b.year_state)},${q(b.year_digest)},${q(b.runtime_state)},${q(b.runtime_digest)},${q(b.synopsis_state)},${q(b.synopsis_digest)},${q(b.genres_state)},${q(b.genres_digest)},${q(b.original_title_state)},${q(b.original_title)},${q(b.credits_state)},${q(b.credits_signature)})`);
 w.sql(`CREATE TABLE IF NOT EXISTS fx_g8_adm (film_id TEXT PRIMARY KEY, discovered_ms INTEGER, eligible INTEGER, model_input_ready INTEGER, input_available_ms INTEGER)`);
 w.sql(`INSERT OR REPLACE INTO fx_g8_adm VALUES (${q(filmId)},${NOW},1,${rec.state==='ready'?1:0},${NOW})`);
}

function plannerOf(w,{holder=false}={}){
 return S.createSelectionPlanner(w.db,{
  providers:{
   admission:{sql:'SELECT film_id,discovered_ms,eligible,model_input_ready,input_available_ms FROM fx_g8_adm'},
   basis:basisProvider(w),
  },
  verdictOf:async facts=>new Map(facts.map(f=>[f.filmId,{verdict:'compatible',migration:false}])),
  creditsCompare:holder?'holder':'raw',
  creditsProof:holder?(filmId,stored)=>M.compareStoredCreditsBasis(w.env,filmId,stored):null,
 });
}

const CTX={now:NOW,profileHash:H('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1};

// ---- 1. actual legacy, canonical and rollback reads of one dual-written merged group ----------------------------------------------------------------
{
 const w=world(),id=await seedCast(w,93);
 const L0=await w.read(id);
 assert.equal(L0.state,'ready');
 assert.equal(L0.basis.credits_signature,'actor:person:actor/93-0|actor:person:actor/93-1|actor:person:tmdb_actor/93|director:person:director/93d');
 w.mode('canonical');
 await Members.mergePersons(w.env,{mergeId:'m:93',personIds:['person:actor/93-1','person:tmdb_actor/93'],expectedRevisions:{'person:actor/93-1':w.rev('person','person:actor/93-1'),'person:tmdb_actor/93':w.rev('person','person:tmdb_actor/93')},basis:'external_bridge',evidence:{note:'fixture'},at:AT});
 const C=await w.read(id);
 assert.equal(C.state,'ready','canonical mode is ready when the persistable form is proved');
 assert.deepEqual(C.modelMetadata.directors,L0.modelMetadata.directors,'canonical keeps usable director names on distinct holders');
 assert.ok(C.modelMetadata.actors.length>0&&C.modelMetadata.actors.every(Boolean),'canonical keeps usable actor names after the merge');
 assert.equal(C.basis.credits_signature,L0.basis.credits_signature,'unchanged merged group: canonical signature equals the legacy read');
 assert.equal(M.assertCommittable(C).credits_signature,C.basis.credits_signature);
 assert.equal((await M.compareBasisProof(w.env,id,L0.basis,C)).status,'same','pre-switch basis is same after the merge');
 const planted=plantPrediction(w,id,M.persistedBasisOf(C));
 const stored=w.sql(`SELECT credits_signature FROM film_prediction_basis WHERE film_id=${q(id)} AND version_id=${q(planted.vid)}`)[0].credits_signature;
 assert.equal(stored,C.basis.credits_signature,'post-switch basis stores the legacy-compatible form');
 w.mode('legacy');
 const L1=await w.read(id);
 assert.equal(L1.basis.credits_signature,C.basis.credits_signature,'rollback: actual legacy read equals the post-switch basis');
 assert.equal(M.compareBasis(C.basis,L1).status,'same','rollback raw compare of the persistable form is same: no false refresh');
}

// ---- 2. a real edit is a proven change in both modes; a canonical-only credit stays typed unknown -----------------------------------------------
{
 const w=world(),id=await seedCast(w,94);
 const before=await w.read(id);
 w.mode('canonical');
 await w.person('person:actor/94-9','Новый');
 await mutateFilm(w.env,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/94-9',role:'actor'}]}});
 const edited=await w.read(id);
 assert.equal(edited.state,'ready');
 assert.equal((await M.compareBasisProof(w.env,id,before.basis,edited)).status,'changed','canonical: a real edit is changed');
 w.mode('legacy');
 const rolled=await w.read(id);
 assert.equal(M.compareBasis(before.basis,rolled).status,'changed','rollback: the same edit is a proven record-level change');
 w.mode('canonical');
 await w.person('person:tmdb_actor/94x','Только канон');
 await Store.writeRecordEvidence(w.env,{personId:'person:tmdb_actor/94x',expectedRevision:w.rev('person','person:tmdb_actor/94x'),at:AT,records:[{recordId:'person:tmdb_actor/94x',source:'tmdb',externalIds:[],aliases:[],credits:[{filmId:id,role:'actor',source:'tmdb',sourceOrdinal:7,observedAt:AT}]}]});
 const only=await w.read(id);
 assert.equal(only.state,'unknown');
 assert.equal(only.reason,'canonical_only_credits');
 assert.throws(()=>M.assertCommittable(only),error=>error.code==='prediction_model_input_not_committable');
}

// ---- 3. unresolved witness is unknown, never same and never refresh -----------------------------------------------------------------------------
{
 const w=world(),id=await seedCast(w,95);
 w.mode('canonical');
 const current=await w.read(id);
 const unresolved={...current.basis,credits_state:'present',credits_signature:'actor:person:missing/95'};
 const proof=await M.compareBasisProof(w.env,id,unresolved,current);
 assert.equal(proof.status,'unknown');
 assert.notEqual(proof.status,'same');
 assert.notEqual(proof.status,'changed');
}

// ---- 4. P5 both persisted owners: merged group is not refresh; real edit is refresh; unknown is neither ---------------------------------------
{
 const w=world(),id=await seedCast(w,96);
 const legacy=await w.read(id);
 plantPrediction(w,id,legacy.basis);
 w.mode('canonical');
 await Members.mergePersons(w.env,{mergeId:'m:96',personIds:['person:actor/96-1','person:tmdb_actor/96'],expectedRevisions:{'person:actor/96-1':w.rev('person','person:actor/96-1'),'person:tmdb_actor/96':w.rev('person','person:tmdb_actor/96')},basis:'external_bridge',evidence:{note:'fixture'},at:AT});
 await fillCurrentBasis(w,id);
 const planner=plannerOf(w,{holder:true});
 const merged=await planner.inspect([id],CTX);
 assert.equal(merged[0].work,null,'P5: unchanged merged group is not refresh for either owner');
 assert.equal(merged[0].possibly,false);
 await w.person('person:actor/96-9','Новый');
 await mutateFilm(w.env,{id,expectedRevision:w.rev('film',id),at:AT,film:{contractVersion:1},credits:{upsert:[{personId:'person:actor/96-9',role:'actor'}]}});
 await fillCurrentBasis(w,id);
 const edited=await planner.inspect([id],CTX);
 assert.equal(edited[0].work,'refresh','P5: a real edit is proven refresh');
 const selected=await planner.select({size:5,context:CTX});
 assert.equal(selected.ids.includes(id),true,'P5 select: a real edit is selected as work');
}
{
 const w=world(),id=await seedCast(w,102);
 const legacy=await w.read(id);
 w.mode('canonical');
 await Members.mergePersons(w.env,{mergeId:'m:102',personIds:['person:actor/102-1','person:tmdb_actor/102'],expectedRevisions:{'person:actor/102-1':w.rev('person','person:actor/102-1'),'person:tmdb_actor/102':w.rev('person','person:tmdb_actor/102')},basis:'external_bridge',evidence:{note:'fixture'},at:AT});
 const collapsed={...legacy.basis,credits_signature:legacy.basis.credits_signature.split('|').filter(token=>token!=='actor:person:tmdb_actor/102').join('|')};
 plantPrediction(w,id,collapsed);
 await fillCurrentBasis(w,id);
 const current=await w.read(id);
 assert.notEqual(collapsed.credits_signature,current.basis.credits_signature,'fixture: stored winner-collapsed list is not the persistable string');
 assert.equal((await M.compareBasisProof(w.env,id,collapsed,current)).status,'same','holder proof: regrouped stored list is same');
 const row=(await plannerOf(w,{holder:true}).inspect([id],CTX))[0];
 assert.equal(row.work,null,'P5 holder: a string-unequal regrouped list is not refresh');
 assert.equal(row.possibly,false);
 const raw=(await plannerOf(w,{holder:false}).inspect([id],CTX))[0];
 assert.equal(raw.work,'refresh','raw compare of that regrouped list would be a false refresh');
}
{
 const w=world(),id=await seedCast(w,103);
 const legacy=await w.read(id);
 const vid=H('v-'+id),hash=H('fp-'+id),bound='bound-'+id,cur='gen-'+id;
 w.sql(`INSERT INTO film_prediction_fingerprint VALUES (${q(id)},${q(hash)},'{}',${q(H('c-'+id))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(id)},${q(bound)},${q(hash)},1,1,'recorded','legacy_import','unknown',NULL,${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(id)},${q(cur)},${q(hash)},1,1,'recorded','legacy_import','unknown',NULL,${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(id)},${q(vid)},3.5,0.45,'medium',1,${q(H('profile'))},1,NULL,NULL,${q(bound)},${q(hash)},1,'{}',${q(H('payload'))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_pointer VALUES (${q(id)},'present',${q(vid)},${q(cur)},NULL,${q(AT)})`);
 persistBasis(w,id,{versionId:vid},legacy.basis);
 persistBasis(w,id,{generationEventId:cur},{...legacy.basis,credits_signature:'actor:person:missing/103'});
 w.mode('canonical');
 await fillCurrentBasis(w,id);
 const row=(await plannerOf(w,{holder:true}).inspect([id],CTX))[0];
 assert.equal(row.work,null,'P5 generation owner: an unresolved witness is not proven refresh');
 assert.equal(row.possibly,true,'P5 generation owner: an unresolved witness stays a candidate');
}
{
 const w=world(),id=await seedCast(w,106);
 const legacy=await w.read(id);
 plantPrediction(w,id,{...legacy.basis,year_state:'unknown',year_digest:null,year_digest_source:null});
 w.mode('canonical');
 await fillCurrentBasis(w,id);
 assert.equal(M.compareBasis({...legacy.basis,year_state:'unknown',year_digest:null},await w.read(id)).status,'unknown');
 const raw=(await plannerOf(w,{holder:false}).inspect([id],CTX))[0];
 const holder=(await plannerOf(w,{holder:true}).inspect([id],CTX))[0];
 assert.equal(raw.possibly,true,'raw: an unknown stored year stays a candidate');
 assert.equal(holder.possibly,true,'holder: a same credits proof does not mark an unknown stored year fresh');
 assert.equal(holder.work,null);
}
{
 const w=world(),id=await seedCast(w,97);
 const legacy=await w.read(id);
 const planted=plantPrediction(w,id,{...legacy.basis,credits_signature:'actor:person:missing/97'});
 w.mode('canonical');
 await fillCurrentBasis(w,id);
 const row=(await plannerOf(w,{holder:true}).inspect([id],CTX))[0];
 assert.equal(row.work,null,'P5: an unresolved witness is not proven refresh');
 assert.equal(row.possibly,true,'P5: an unresolved witness stays a candidate, neither fresh nor stale');
 assert.ok(planted.vid);
}

// ---- 4b. P5 select: an unproven stored witness or unproven current credits stays candidate/unknown; the frontier is not exhausted
async function fillUnknownCurrentBasis(w,filmId,basis,{ready}){
 w.sql(`CREATE TABLE IF NOT EXISTS fx_g8_basis (film_id TEXT PRIMARY KEY, basis_version INTEGER, year_state TEXT, year_digest TEXT, runtime_state TEXT, runtime_digest TEXT, synopsis_state TEXT, synopsis_digest TEXT, genres_state TEXT, genres_digest TEXT, original_title_state TEXT, original_title TEXT, credits_state TEXT, credits_signature TEXT)`);
 w.sql(`INSERT OR REPLACE INTO fx_g8_basis VALUES (${q(filmId)},1,${q(basis.year_state)},${q(basis.year_digest)},${q(basis.runtime_state)},${q(basis.runtime_digest)},${q(basis.synopsis_state)},${q(basis.synopsis_digest)},${q(basis.genres_state)},${q(basis.genres_digest)},${q(basis.original_title_state)},${q(basis.original_title)},'unknown',NULL)`);
 w.sql(`CREATE TABLE IF NOT EXISTS fx_g8_adm (film_id TEXT PRIMARY KEY, discovered_ms INTEGER, eligible INTEGER, model_input_ready INTEGER, input_available_ms INTEGER)`);
 w.sql(`INSERT OR REPLACE INTO fx_g8_adm VALUES (${q(filmId)},${NOW},1,${ready?1:0},${NOW})`);
}
{
 const w=world(),id=await seedCast(w,97);
 const legacy=await w.read(id);
 plantPrediction(w,id,{...legacy.basis,credits_signature:'actor:person:missing/97'});
 w.mode('canonical');
 await fillCurrentBasis(w,id);
 const planner=plannerOf(w,{holder:true});
 const row=(await planner.inspect([id],CTX))[0];
 assert.equal(row.possibly,true);
 assert.equal(row.work,null);
 const selected=await planner.select({size:5,context:CTX});
 assert.equal(selected.ids.includes(id),false,'P5 select: an unresolved witness is not selected as work');
 assert.notEqual(selected.outcome,'exhausted','P5 select: an unresolved stored witness must not end exhausted');
 assert.equal(selected.outcome,'unknown');
 assert.ok(selected.unknownFilms.includes(id),'P5 select: the unresolved Film stays in unknownFilms');
}
{
 const w=world(),unknownId=await seedCast(w,107),workId=await seedCast(w,108);
 const unknownLegacy=await w.read(unknownId);
 plantPrediction(w,unknownId,{...unknownLegacy.basis,credits_signature:'actor:person:missing/107'});
 w.mode('canonical');
 await fillCurrentBasis(w,unknownId);
 await fillCurrentBasis(w,workId);
 const planner=plannerOf(w,{holder:true});
 const selected=await planner.select({size:5,context:CTX});
 assert.equal(selected.ids.includes(workId),true,'P5 select: later proven missing work is still selected');
 assert.equal(selected.ids.includes(unknownId),false,'P5 select: the unresolved Film is not selected as work');
 assert.notEqual(selected.outcome,'exhausted','P5 select: remaining unproven candidate keeps the frontier from exhausted');
 assert.equal(selected.outcome,'unknown');
 assert.ok(selected.unknownFilms.includes(unknownId));
}
{
 const w=world(),id=await seedCast(w,94);
 const before=await w.read(id);
 plantPrediction(w,id,before.basis);
 w.mode('canonical');
 await w.person('person:tmdb_actor/94x','Только канон');
 await Store.writeRecordEvidence(w.env,{personId:'person:tmdb_actor/94x',expectedRevision:w.rev('person','person:tmdb_actor/94x'),at:AT,records:[{recordId:'person:tmdb_actor/94x',source:'tmdb',externalIds:[],aliases:[],credits:[{filmId:id,role:'actor',source:'tmdb',sourceOrdinal:7,observedAt:AT}]}]});
 const only=await w.read(id);
 assert.equal(only.state,'unknown');
 assert.equal(only.reason,'canonical_only_credits');
 assert.throws(()=>M.assertCommittable(only),error=>error.code==='prediction_model_input_not_committable');
 await fillUnknownCurrentBasis(w,id,before.basis,{ready:false});
 const planner=plannerOf(w,{holder:true});
 const row=(await planner.inspect([id],CTX))[0];
 assert.equal(row.ready,false,'P5: canonical-only current credits are not ready');
 const selected=await planner.select({size:5,context:CTX});
 assert.equal(selected.ids.includes(id),false);
 assert.notEqual(selected.outcome,'exhausted','P5 select: unproven current canonical-only credits must not end exhausted');
 assert.equal(selected.outcome,'unknown');
 await fillUnknownCurrentBasis(w,id,before.basis,{ready:true});
 const plannerReady=plannerOf(w,{holder:true});
 const readyRow=(await plannerReady.inspect([id],CTX))[0];
 assert.equal(readyRow.ready,true);
 assert.equal(readyRow.possibly,true);
 assert.equal(readyRow.work,null);
 const selectedReady=await plannerReady.select({size:5,context:CTX});
 assert.equal(selectedReady.ids.includes(id),false);
 assert.notEqual(selectedReady.outcome,'exhausted','P5 select: a ready Film with unproven current credits must not end exhausted');
 assert.equal(selectedReady.outcome,'unknown');
}

// ---- 5. P6 start/validate/submit with the real P3 reader in canonical mode ---------------------------------------------------------------------
{
 const w=world(),id=await seedCast(w,98);
 w.mode('canonical');
 w.sql("DELETE FROM prediction_lease WHERE name='runner';INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'"+JSON.stringify({runId:'run1',epoch:1,submitGate:{token:'tok'}})+"')");
 const vmContext=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
 for(const file of ['src/domain/film-person.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js'])
  vm.runInContext(fs.readFileSync(file,'utf8'),vmContext,{filename:file});
 const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
 const contracts=Object.fromEntries(['fingerprintIssues','predictionIssues','assessmentIssues','pickPrediction','deriveFingerprintSource','callerFailureIssues','callerFailureClaim','assessPredictionConfidence'].map(name=>[name,(...args)=>plain(vm.runInContext(name,vmContext)(...args))]));
 const PROFILE={hash:H('profile'),version:3};
 const CONTEXT={now:NOW,profileHash:PROFILE.hash,profileVersion:PROFILE.version,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1};
 const INVOCATION={task:'prediction-batch',argumentHash:H('arguments'),parts:{index:1,total:1},readiness:'ready'};
 const LEASE={runId:'run1',epoch:1,token:'tok'};
 let tick=0;
 const repository=Repo.createFilmPredictionRepository(w.db,{now:()=>iso(NOW+(tick++))});
 const planner={select:async()=>({ids:[id],outcome:'filled',recovery:[],ordinary:[id],unfilled:0,unclassifiedTail:false}),inspect:async ids=>ids.map(filmId=>({filmId,eligible:true,modelInputReady:true}))};
 const runner=Run.createFilmPredictionRunner({db:w.db,repository,planner,readInputs:ids=>M.readModelInputs(w.env,ids),contracts,compat:async()=>({verdict:'generate'}),cutover:{read:async()=>({state:'open',keyScheme:'film_id',generation:1}),guard:()=>({condition:'SELECT 1',binds:[]})},observation:{read:async()=>({recoveryRevision:'recovery-1',providerRevision:'provider-1'})},now:()=>NOW});
 const started=await runner.start({runId:'run1',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE,invocation:INVOCATION});
 assert.equal(started.ok,true,JSON.stringify(started));
 const real=await w.read(id);
 assert.equal(real.state,'ready');
 assert.equal(started.manifest.films[0].basis.credits_signature,real.basis.credits_signature);
 const fingerprintOf=label=>({fingerprintSchemaVersion:1,plotMechanics:['heist','investigation'],execution:{pace:'medium',tone:'dark',structure:'linear',scale:'intimate'},moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle '+label],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:['model_knowledge']});
 const EXECUTION=plain(vm.runInContext('EXECUTION',vmContext));
 const execution=Object.fromEntries(Object.entries(EXECUTION).map(([key,values])=>[key,values.includes('unknown')?'unknown':values[0]]));
 const fp={...fingerprintOf('p3'),execution};
 const prediction={predictedRating:3.5,probability4Plus:0.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
 const assessment={assessmentVersion:1,ratingBasis:'Rating basis p3',probability4PlusBasis:'Probability basis p3',tasteSignals:[],risks:[],uncertainties:[],research:{status:'not_attempted'},sources:[],conflicts:[],model:{status:'unavailable'}};
 const item={filmId:id,inputDigest:started.manifest.films[0].inputDigest,prediction,fingerprint:fp,assessment};
 const held=await runner.hold({runId:'run1',lease:LEASE,items:[item]});
 assert.equal(held.ok,true,JSON.stringify(held));
 const submitted=await runner.submit({runId:'run1',lease:LEASE,items:[item]});
 assert.equal(submitted.results[id].status,'created',JSON.stringify(submitted));
 const stored=w.sql(`SELECT credits_signature FROM film_prediction_basis WHERE film_id=${q(id)} AND role='generated_with'`)[0].credits_signature;
 assert.equal(stored,real.basis.credits_signature,'P6 submit stores the persistable form');
}
{
 const w=world(),id=await seedCast(w,104);
 w.mode('canonical');
 w.sql("DELETE FROM prediction_lease WHERE name='runner';INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'"+JSON.stringify({runId:'run1',epoch:1,submitGate:{token:'tok'}})+"')");
 const vmContext=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
 for(const file of ['src/domain/film-person.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js'])
  vm.runInContext(fs.readFileSync(file,'utf8'),vmContext,{filename:file});
 const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
 const contracts=Object.fromEntries(['fingerprintIssues','predictionIssues','assessmentIssues','pickPrediction','deriveFingerprintSource','callerFailureIssues','callerFailureClaim','assessPredictionConfidence'].map(name=>[name,(...args)=>plain(vm.runInContext(name,vmContext)(...args))]));
 const PROFILE={hash:H('profile'),version:3};
 const CONTEXT={now:NOW,profileHash:PROFILE.hash,profileVersion:PROFILE.version,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1};
 const INVOCATION={task:'prediction-batch',argumentHash:H('arguments'),parts:{index:1,total:1},readiness:'ready'};
 const LEASE={runId:'run1',epoch:1,token:'tok'};
 let tick=0;
 const repository=Repo.createFilmPredictionRepository(w.db,{now:()=>iso(NOW+(tick++))});
 const planner={select:async()=>({ids:[id],outcome:'filled',recovery:[],ordinary:[id],unfilled:0,unclassifiedTail:false}),inspect:async ids=>ids.map(filmId=>({filmId,eligible:true,modelInputReady:true}))};
 const runner=Run.createFilmPredictionRunner({db:w.db,repository,planner,readInputs:ids=>M.readModelInputs(w.env,ids),contracts,compat:async()=>({verdict:'generate'}),cutover:{read:async()=>({state:'open',keyScheme:'film_id',generation:1}),guard:()=>({condition:'SELECT 1',binds:[]})},observation:{read:async()=>({recoveryRevision:'recovery-1',providerRevision:'provider-1'})},now:()=>NOW});
 const started=await runner.start({runId:'run1',size:5,context:CONTEXT,profile:PROFILE,lease:LEASE,invocation:INVOCATION});
 assert.equal(started.ok,true,JSON.stringify(started));
 await Members.mergePersons(w.env,{mergeId:'m:104',personIds:['person:actor/104-1','person:tmdb_actor/104'],expectedRevisions:{'person:actor/104-1':w.rev('person','person:actor/104-1'),'person:tmdb_actor/104':w.rev('person','person:tmdb_actor/104')},basis:'external_bridge',evidence:{note:'fixture'},at:AT});
 const afterMerge=await w.read(id);
 assert.equal((await M.compareBasisProof(w.env,id,started.manifest.films[0].basis,afterMerge)).status,'same','P6 pin: merge is same, not stale');
 const pointer=(await repository.readCurrent([id]))[id];
 const pin=await runner.pinProblem({filmId:id,inputDigest:afterMerge.modelInputDigest,basis:started.manifest.films[0].basis,expected:Repo.expectedFromOutcome(pointer)},afterMerge,pointer);
 assert.equal(pin,null,'P6 pinProblem: merge with the live digest is not stale');
 const fingerprintOf=label=>({fingerprintSchemaVersion:1,plotMechanics:['heist','investigation'],execution:{pace:'medium',tone:'dark',structure:'linear',scale:'intimate'},moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle '+label],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:['model_knowledge']});
 const EXECUTION=plain(vm.runInContext('EXECUTION',vmContext));
 const execution=Object.fromEntries(Object.entries(EXECUTION).map(([key,values])=>[key,values.includes('unknown')?'unknown':values[0]]));
 const fp={...fingerprintOf('p3'),execution};
 const prediction={predictedRating:3.5,probability4Plus:0.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
 const assessment={assessmentVersion:1,ratingBasis:'Rating basis p3',probability4PlusBasis:'Probability basis p3',tasteSignals:[],risks:[],uncertainties:[],research:{status:'not_attempted'},sources:[],conflicts:[],model:{status:'unavailable'}};
 const mergedSubmit=await runner.submit({runId:'run1',lease:LEASE,items:[{filmId:id,inputDigest:started.manifest.films[0].inputDigest,prediction,fingerprint:fp,assessment}]});
 if(afterMerge.modelInputDigest===started.manifest.films[0].inputDigest)assert.equal(mergedSubmit.results[id].status,'created',JSON.stringify(mergedSubmit));
 else{
  assert.equal(mergedSubmit.results[id].status,'stale_input',JSON.stringify(mergedSubmit));
  await runner.complete({runId:'run1',lease:LEASE,reason:'stale'});
  w.sql("DELETE FROM prediction_lease WHERE name='runner';INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t2',99999999999999,'"+JSON.stringify({runId:'run2',epoch:2,submitGate:{token:'tok2'}})+"')");
  const runner2=Run.createFilmPredictionRunner({db:w.db,repository,planner,readInputs:ids=>M.readModelInputs(w.env,ids),contracts,compat:async()=>({verdict:'generate'}),cutover:{read:async()=>({state:'open',keyScheme:'film_id',generation:1}),guard:()=>({condition:'SELECT 1',binds:[]})},observation:{read:async()=>({recoveryRevision:'recovery-1',providerRevision:'provider-1'})},now:()=>NOW});
  const started2=await runner2.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:{runId:'run2',epoch:2,token:'tok2'},invocation:INVOCATION});
  assert.equal(started2.ok,true,JSON.stringify(started2));
  const again=await runner2.submit({runId:'run2',lease:{runId:'run2',epoch:2,token:'tok2'},items:[{filmId:id,inputDigest:started2.manifest.films[0].inputDigest,prediction,fingerprint:fp,assessment}]});
  assert.equal(again.results[id].status,'created',JSON.stringify(again));
 }
}

// ---- 6. P6 submit refuses an unresolved stored pin as stale, never as same ---------------------------------------------------------------------
{
 const w=world(),id=await seedCast(w,99);
 w.mode('canonical');
 w.sql("DELETE FROM prediction_lease WHERE name='runner';INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'"+JSON.stringify({runId:'run1',epoch:1,submitGate:{token:'tok'}})+"')");
 const repository=Repo.createFilmPredictionRepository(w.db,{now:()=>AT});
 const planner={select:async()=>({ids:[id],outcome:'filled',recovery:[],ordinary:[id],unfilled:0,unclassifiedTail:false}),inspect:async ids=>ids.map(filmId=>({filmId,eligible:true,modelInputReady:true}))};
 const vmContext=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
 for(const file of ['src/domain/film-person.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js'])
  vm.runInContext(fs.readFileSync(file,'utf8'),vmContext,{filename:file});
 const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
 const contracts=Object.fromEntries(['fingerprintIssues','predictionIssues','assessmentIssues','pickPrediction','deriveFingerprintSource','callerFailureIssues','callerFailureClaim','assessPredictionConfidence'].map(name=>[name,(...args)=>plain(vm.runInContext(name,vmContext)(...args))]));
 const runner=Run.createFilmPredictionRunner({db:w.db,repository,planner,readInputs:ids=>M.readModelInputs(w.env,ids),contracts,compat:async()=>({verdict:'generate'}),cutover:{read:async()=>({state:'open',keyScheme:'film_id',generation:1}),guard:()=>({condition:'SELECT 1',binds:[]})},observation:{read:async()=>({recoveryRevision:'recovery-1',providerRevision:'provider-1'})},now:()=>NOW});
 const ready=await w.read(id);
 const pointer=(await repository.readCurrent([id]))[id];
 const unresolved=await runner.pinProblem({filmId:id,inputDigest:ready.modelInputDigest,basis:{...ready.basis,credits_signature:'actor:person:missing/99'},expected:Repo.expectedFromOutcome(pointer)},ready,pointer);
 assert.equal(unresolved,'stale_input','P6 pinProblem: an unresolved stored witness is stale, never same');
}

// ---- ADR 0245 Amendment 2: the planner treats a language-only synopsis change as not material, a same-language rewrite as material -----------------
for(const holder of [false,true]){
 const w=world(),id=await seedCast(w,110);
 if(holder)w.mode('canonical');
 w.setMeta(id,{synopsis:'A heist goes wrong.'});
 plantPrediction(w,id,M.persistedBasisOf(await w.read(id)));
 const change=async(synopsis,old,at)=>{
  w.setMeta(id,{synopsis});
  w.sql(`INSERT INTO film_metadata_history (film_id,field,reason,old_value_text,write_key,at) VALUES (${q(id)},'synopsis','replaced',${q(JSON.stringify(old))},${q('k'+at)},${q(at)})`);
  await fillCurrentBasis(w,id);
  return (await plannerOf(w,{holder}).inspect([id],CTX))[0];
 };
 const translated=await change('Ограбление пошло не так.','A heist goes wrong.','2026-12-20T00:00:00.000Z');
 assert.equal(translated.work,null,JSON.stringify(translated));
 assert.equal(translated.possibly,false,'holder '+holder);
 const cells=async()=>{const p=plannerOf(w,{holder}),d=await p.diagnostics(CTX),all=Object.values(d.categories);return {possibly:all.reduce((n,c)=>n+c.possibly,0),unclassified:all.reduce((n,c)=>n+c.unclassified,0),proven:all.reduce((n,c)=>n+c.provenRefresh,0),statements:d.measured.statements};};
 const quiet=await cells();
 assert.deepEqual([quiet.possibly,quiet.unclassified,quiet.proven],[0,0,0],'diagnostics, holder '+holder);
 assert.ok(quiet.statements>=5,'the residual reads are counted: '+quiet.statements);
 {const p=plannerOf(w,{holder});await p.inspect([id],CTX);assert.equal(p.stats.statements,3);}
 const rewritten=await change('Старый моряк возвращается домой.','Ограбление пошло не так.','2026-12-21T00:00:00.000Z');
 assert.equal(rewritten.work,'refresh','holder '+holder);
 const loud=await cells();
 assert.deepEqual([loud.possibly,loud.unclassified,loud.proven],[1,0,1],'diagnostics, holder '+holder);
}

// ---- 7. P10 writes observed_baseline and never generated_with -----------------------------------------------------------------------------------
{
 const w=world(),id=await seedCast(w,100);
 const rec=await w.read(id);
 const vid=H('v-'+id),hash=H('fp-'+id),bound='bound-'+id;
 w.sql(`INSERT INTO film_prediction_fingerprint VALUES (${q(id)},${q(hash)},'{}',${q(H('c-'+id))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(id)},${q(bound)},${q(hash)},1,1,'recorded','legacy_import','unknown',NULL,${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(id)},${q(vid)},3.5,0.45,'medium',1,${q(H('profile'))},1,NULL,NULL,${q(bound)},${q(hash)},1,'{}',${q(H('payload'))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_pointer VALUES (${q(id)},'present',${q(vid)},NULL,NULL,${q(AT)})`);
 const written=await Baseline.observeBaseline(w.env,{filmId:id,versionId:vid,record:rec,pointerRead:vid,observedAt:AT});
 assert.equal(written.written,true,JSON.stringify(written));
 assert.equal(w.sql(`SELECT role FROM film_prediction_basis WHERE film_id=${q(id)}`)[0].role,'observed_baseline');
 persistBasis(w,id,{versionId:vid},M.persistedBasisOf(rec),'generated_with');
 const again=await Baseline.observeBaseline(w.env,{filmId:id,versionId:vid,record:rec,pointerRead:vid,observedAt:AT});
 assert.equal(again.baseline.reason,'generated_with_present');
 assert.equal(w.sql(`SELECT COUNT(*) AS n FROM film_prediction_basis WHERE film_id=${q(id)} AND role='generated_with'`)[0].n,1);
 const p0=P0.baselineCases.find(c=>c.id==='generated_with_untouched');
 assert.equal(Baseline.baselineDecision({generatedWith:{role:'generated_with'},record:rec}).baseline.reason,'generated_with_present');
 assert.ok(p0);
 w.mode('canonical');
 const canon=await w.read(id);
 const moved=await Baseline.observeBaseline(w.env,{filmId:id,versionId:vid,record:canon,pointerRead:'other',observedAt:AT});
 assert.equal(moved.written,false);
}
{
 const w=world(),id=await seedCast(w,105);
 w.mode('canonical');
 const rec=await w.read(id);
 const vid=H('v-'+id),hash=H('fp-'+id),bound='bound-'+id;
 w.sql(`INSERT INTO film_prediction_fingerprint VALUES (${q(id)},${q(hash)},'{}',${q(H('c-'+id))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(id)},${q(bound)},${q(hash)},1,1,'recorded','legacy_import','unknown',NULL,${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(id)},${q(vid)},3.5,0.45,'medium',1,${q(H('profile'))},1,NULL,NULL,${q(bound)},${q(hash)},1,'{}',${q(H('payload'))},${q(AT)})`);
 w.sql(`INSERT INTO film_prediction_pointer VALUES (${q(id)},'present',${q(vid)},NULL,NULL,${q(AT)})`);
 const written=await Baseline.observeBaseline(w.env,{filmId:id,versionId:vid,record:rec,pointerRead:vid,observedAt:AT});
 assert.equal(written.written,true,JSON.stringify(written));
 assert.equal(w.sql(`SELECT role,credits_signature FROM film_prediction_basis WHERE film_id=${q(id)}`)[0].role,'observed_baseline');
 assert.equal(w.sql(`SELECT credits_signature FROM film_prediction_basis WHERE film_id=${q(id)}`)[0].credits_signature,rec.basis.credits_signature);
}

// ---- 8. bundled regression: the built Worker carries the wired P3 reader -----------------------------------------------------------------------
{
 const WB=workerBundle();
 const bundle=loadBundle('dormant');
 assert.equal(typeof bundle.world.PredictionModelInput,'undefined');
 const text=fs.readFileSync(WB.index,'utf8');
 assert.equal(text.includes('canonical_signature_unresolved'),false,'the bundled reader no longer fail-closes every canonical Film');
 assert.equal(text.includes('legacyCompatibleCredits'),true);
 assert.equal(text.includes('compareBasisProof'),true);
 const w=world(),id=await seedCast(w,101);
 w.mode('canonical');
 const context=vm.createContext({console,TextEncoder,TextDecoder,URL,URLSearchParams,crypto:webcrypto,structuredClone,Response,Request,Headers});
 vm.runInContext(text.replace(/^export default /m,'globalThis.__worker=').replace(/^export\s+/gm,'')+'\n;globalThis.PredictionModelInput=PredictionModelInput;',context,{filename:WB.index});
 const bundled=await context.PredictionModelInput.readModelInputs(w.env,[id]);
 const local=await w.read(id);
 assert.equal(bundled.get(id).state,'ready');
 assert.equal(bundled.get(id).basis.credits_signature,local.basis.credits_signature,'bundled canonical read matches the module');
}

{
 const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(d,e.name)]:[]);
 const importers=[...walk('src'),...walk('scripts')].filter(f=>f!==path.join('src','film-prediction-baseline.js')&&fs.readFileSync(f,'utf8').includes('film-prediction-baseline'));
 assert.deepEqual(importers.filter(f=>!/test-classification/.test(f)),[path.join('scripts','prediction-baseline-production.mjs')],'P10 baseline stays dormant in the Worker: only its offline operator imports it');
}

console.log('prediction-g8-mode-aware-wiring: ok');
