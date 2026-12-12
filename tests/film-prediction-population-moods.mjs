// AIR-919 (P17c part 2): canonical population counts and the bounded mood traversal (`readPopulation`, `readMoodPage`, `canonicalMoodDiagnostics`) against the whole-index fold, on the real migration chain. No production, no network.
import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
import * as R from '../src/film-prediction-repository.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {installViewIndexFixture} from './view-index-fixture.mjs';

const T='2026-12-10T10:00:00.000Z';
const q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const file=migrated();
const N=450,labelsOf=n=>[['мрачный'],['тёплый','мрачный'],['военная осада'],['неизвестная формулировка '+(n%7)],[]][n%5];
const rows={film:[],fp:[],gen:[],ver:[],ptr:[]},expected=[];
for(let n=0;n<N;n++){
 const film='film:f'+String(n).padStart(4,'0'),moods=labelsOf(n),predMoods=n%3===0?['романтический']:null;
 const id=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist','n'+n],moodLabels:moods,execution:{pace:'slow'}});
 const event=film+':g',payload={filmId:film,runId:null,fingerprintHash:id.fingerprintHash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',...(predMoods?{moodLabels:predMoods}:{})};
 const json=canonicalJson(payload),versionId=sha256Hex(json);
 rows.film.push(`(${q(film)},1,'t','${T}')`);
 rows.fp.push(`(${q(film)},'${id.fingerprintHash}',${q(id.featuresJson)},'${id.contentSha256}','${T}')`);
 rows.gen.push(`(${q(film)},${q(event)},'${id.fingerprintHash}',2,3,'legacy_import','generated','${T}',NULL,'${T}')`);
 rows.ver.push(`(${q(film)},'${versionId}',3.5,0.4,'medium',1,'${sha256Hex('p')}',1,${q(event)},'${id.fingerprintHash}',2,${q(json)},'${sha256Hex(json)}','${T}')`);
 rows.ptr.push(`(${q(film)},'present','${versionId}',${q(event)},'${T}')`);
 expected.push({fingerprint:moods.length?{moodLabels:moods}:null,prediction:predMoods?{moodLabels:predMoods}:null});
}
sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+rows.film.join(',')+",('film:zconflict',1,'c','"+T+"'),('film:zfponly',1,'o','"+T+"')");
sql(file,'INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES '+rows.fp.join(','));
sql(file,'INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES '+rows.gen.join(','));
sql(file,'INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES '+rows.ver.join(','));
sql(file,'INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES '+rows.ptr.join(','));
sql(file,`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES ('film:zconflict','conflict','two_holders','${T}')`);
// a Film with a generation occurrence but no pointer: counted in `generationFilms`, never visited by the pointer traversal
const fo=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['x'],moodLabels:['мрачный'],execution:{pace:'slow'}});
sql(file,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES ('film:zfponly','${fo.fingerprintHash}',${q(fo.featuresJson)},'${fo.contentSha256}','${T}')`);
sql(file,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES ('film:zfponly','zfponly:g','${fo.fingerprintHash}',2,3,'legacy_import','generated','${T}',NULL,'${T}')`);

let statements=0;
const db=d1Standin(file,{onQuery:()=>{statements++;},onBatch:async l=>{statements+=l.length;}});
const repo=R.createFilmPredictionRepository(db);
const population=await repo.readPopulation();
assert.deepEqual(population,{pointers:N+1,conflicts:1,designated:N,generationFilms:N+1});
// the traversal visits each canonical Film once, in pages of at most READ_CHUNK
statements=0;
const seen=[];let pages=0;
const readPage=async after=>{const page=await repo.readMoodPage(after);pages++;seen.push(...page.items.map(i=>i.filmId));return page;};
const ctx=vm.createContext({Response,Request,URL,Date,Intl,Map,Set,JSON,TextEncoder,crypto:webcrypto,console});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
for(const f of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(f,'utf8').replace('export default','globalThis.worker='),ctx);
installViewIndexFixture(ctx);
ctx.readPage=readPage;ctx.expected=Object.fromEntries(expected.map((item,n)=>['k'+n,item]));
const viaPages=JSON.parse(await vm.runInContext('canonicalMoodDiagnostics(readPage).then(r=>JSON.stringify(r))',ctx));
const viaIndex=JSON.parse(vm.runInContext('JSON.stringify(moodDiagnostics(expected))',ctx));
const {unverifiedFilms,...folded}=viaPages;
assert.deepEqual(folded,viaIndex,'the canonical traversal equals the whole-index fold');
assert.equal(unverifiedFilms,1,'only the conflicted pointer is unverified; it is counted, not silently dropped');
assert.equal(seen.length,N+1,'every pointer visited once (the conflict pointer carries no facts)');
assert.equal(new Set(seen).size,seen.length);
assert.equal(pages,Math.ceil((N+1)/R.READ_CHUNK)+((N+1)%R.READ_CHUNK===0?1:0));
assert.equal(statements,pages*5,'per page: the pointer key range plus the four statements of the typed view read');
assert.equal(seen.includes('film:zfponly'),false);
console.log('film-prediction-population-moods OK');
// the view traversal: pages of canonical Films, the typed facts of each, and only trusted non-conflicting external ids as public keys
{
 sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:f0000','tmdb','101',1,0),('film:f0000','letterboxd','lidA',1,0),('film:f0001','tmdb','102',0,0),('film:f0002','tmdb','103',1,1),('film:f0003','tmdb','not-a-number',1,0)");
 let after=null,count=0,pages2=0;const first={};
 for(;;){const page=await repo.readViewPage(after);pages2++;for(const item of page.items){count++;if(item.filmId<'film:f0004')first[item.filmId]=item;}if(page.next==null)break;after=page.next;}
 assert.equal(count,N+1);
 assert.deepEqual(first['film:f0000'].keys,{tmdb:['tmdb_101'],lid:['lidA']});
 assert.deepEqual(first['film:f0001'].keys,{tmdb:[],lid:[]},'untrusted is not a key');
 assert.deepEqual(first['film:f0002'].keys,{tmdb:[],lid:[]},'conflicting is not a key');
 assert.deepEqual(first['film:f0003'].keys,{tmdb:[],lid:[]});
 assert.equal(first['film:f0000'].facts.state,'present');
 console.log('film-prediction-view-page OK');
}

// the typed negative cases of the mood traversal: a fact that fails its integrity or identity check contributes no labels and is counted as unverified (never read as "no moods" and never guessed)
{
 const f2=migrated();
 const names2=['ok','tamper','content_bad','undesignated','spelling','badlabels','conflict'];
 sql(f2,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1");
 sql(f2,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+names2.map(n=>`('film:${n}',1,'${n}','${T}')`).join(','));
 const gen2=(film,{tamperContent=false}={})=>{
  const id=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['x'],moodLabels:['мрачный'],execution:{pace:'slow'}});
  const event=film+':g';
  sql(f2,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q('film:'+film)},${q(id.fingerprintHash)},${q(id.featuresJson)},${q(tamperContent?sha256Hex('w'):id.contentSha256)},${q(T)})`);
  sql(f2,`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q('film:'+film)},${q(event)},${q(id.fingerprintHash)},2,3,'legacy_import','generated',${q(T)},NULL,${q(T)})`);
  return {hash:id.fingerprintHash,event};
 };
 const ver2=(film,g,{extra={},tamper=false}={})=>{
  const payload={filmId:'film:'+film,runId:null,fingerprintHash:g.hash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',moodLabels:['романтический'],...extra};
  const json=canonicalJson(payload),id=sha256Hex(json),stored=tamper?canonicalJson({...payload,predictedRating:4.5}):json;
  sql(f2,`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q('film:'+film)},${q(id)},3.5,0.4,'medium',1,${q(sha256Hex('p'))},1,${q(g.event)},${q(g.hash)},2,${q(stored)},${q(sha256Hex(json))},${q(T)})`);
  return id;
 };
 const ptr2=(film,v,e)=>sql(f2,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q('film:'+film)},'present',${q(v)},${q(e)},${q(T)})`);
 for(const [n,opts,vopts,designate] of [['ok',{},{},true],['tamper',{},{tamper:true},true],['content_bad',{tamperContent:true},{},true],['undesignated',{},{},false],['spelling',{},{extra:{filmId:'lid0001'}},true],['badlabels',{},{extra:{moodLabels:[1,2]}},true]]){const g=gen2(n,opts);ptr2(n,ver2(n,g,vopts),designate?g.event:null);}
 sql(f2,`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES ('film:conflict','conflict','two_holders','${T}')`);
 const repo2=R.createFilmPredictionRepository(d1Standin(f2));
 const page=await repo2.readMoodPage(null,200);
 const by=Object.fromEntries(page.items.map(i=>[i.filmId.slice(5),i]));
 assert.equal(by.ok.unverified,false);assert.deepEqual(by.ok.prediction.moodLabels,['романтический']);assert.deepEqual(by.ok.fingerprint.moodLabels,['мрачный']);
 // a digest-mismatched payload contributes no prediction labels; the independent verified fingerprint still does
 assert.equal(by.tamper.unverified,true);assert.equal(by.tamper.prediction,null);assert.equal(by.tamper.state,'unknown');
 // corrupt designated content contributes no fingerprint labels; the verified prediction still does
 assert.equal(by.content_bad.unverified,true);assert.equal(by.content_bad.fingerprint,null);assert.equal(by.content_bad.fingerprintState,'unknown');assert.deepEqual(by.content_bad.prediction.moodLabels,['романтический']);
 assert.equal(by.undesignated.unverified,true);assert.equal(by.undesignated.fingerprint,null);assert.equal(by.undesignated.fingerprintState,'undesignated');
 assert.equal(by.spelling.unverified,true);assert.equal(by.spelling.prediction,null,'an unproved historical spelling contributes nothing');
 assert.equal(by.badlabels.unverified,true);assert.equal(by.badlabels.prediction,null,'labels that are not an array of strings are never guessed');
 assert.equal(by.conflict.unverified,true);assert.equal(by.conflict.prediction,null);assert.equal(by.conflict.fingerprint,null);
 ctx.readPage2=async after=>repo2.readMoodPage(after,200);
 const diag=JSON.parse(await vm.runInContext('canonicalMoodDiagnostics(readPage2).then(r=>JSON.stringify(r))',ctx));
 assert.equal(diag.unverifiedFilms,6,'every unproved Film is counted, none is dropped as "no moods"');
 console.log('film-prediction-mood-negatives OK');
}
