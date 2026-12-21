// AIR-921 (ADR 0245 P17e): the REAL built Worker bundle (dist/server/index.js) in a Worker-like vm, in three variants of the ONE route seam line, and a migrated D1 world holding BOTH the legacy
// prediction tables and the 0064 relational tables, so a read of the wrong authority is visible in the statement log.
//   'dormant'  the bundle exactly as built: the seam answers `legacy` and reads nothing.
//   'unwired'  the same text with the wiring line and the three reader globals removed: the pre-P17e behaviour (every `typeof Prediction*` check false, no facade factory).
//   'seam'     the wiring line replaced by `createPredictionWiring(globalThis.__P17E_SEAM__)`: the test supplies the route (and, where a test needs them, the P11 planner providers), simulating what P11
//              will install. The production text never names `__P17E_SEAM__` (asserted by the test).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {PREDICTION_WIRING_LINE,PREDICTION_READER_GLOBALS} from '../scripts/bundle-scope.mjs';
import * as R from '../src/film-prediction-repository.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {BASIS_VERSION} from '../src/prediction-model-input.js';

export const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
export const SEAM_LINE='const PredictionWiring=FilmPredictionWiring.createPredictionWiring(globalThis.__P17E_SEAM__);';
const EXPOSE=['filmHistoryAggregateRoute','readFilmState','readFilmStateCurrent','queueStatus','footerStatus','enrichmentStatus','enrichmentView','catalogAvailableRoute','derivedViewIndex','loadJSON','overlayFindsRatings','predictionReadOf','FilmAggregateRoute','FilmPredictionWiring','loadPredictionDiagnosticSnapshot','predictionPendingPage','adminHealthRoute','adminLimboRoute','Monitor','pipelineQueueRead','queueCount','moodDiagnosticsRead','moodDiagnostics','enrichmentView','adminHealthRoute','PredictionWiring','discoveryPipelineStatus','nextHotRows'];

let built=false;
export function buildOnce(){
 if(built)return;
 const out=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});
 if(out.status!==0)throw new Error(out.stderr);
 built=true;
}
export function bundleText(){buildOnce();return fs.readFileSync('dist/server/index.js','utf8');}

export function variantText(variant){
 const text=bundleText();
 const count=(needle)=>text.split(needle).length-1;
 if(count(PREDICTION_WIRING_LINE)!==1)throw new Error('the seam line is not exactly once in the bundle');
 for(const line of PREDICTION_READER_GLOBALS)if(count(line)!==1)throw new Error('a reader global is not exactly once in the bundle: '+line);
 if(variant==='dormant')return text;
 if(variant==='seam')return text.replace(PREDICTION_WIRING_LINE,SEAM_LINE);
 if(variant==='unwired'){let out=text.replace(PREDICTION_WIRING_LINE,'');for(const line of PREDICTION_READER_GLOBALS)out=out.replace(line,'');return out;}
 throw new Error('unknown variant '+variant);
}

export function loadBundle(variant,{seam=null}={}){
 const world=vm.createContext({console,TextEncoder,TextDecoder,URL,URLSearchParams,crypto:crypto.webcrypto,structuredClone,Response,Request,Headers,AbortController,setTimeout,clearTimeout,atob,btoa,__P17E_SEAM__:seam});
 const script=variantText(variant).replace(/^export default /m,'globalThis.__worker=').replace(/^export\s+/gm,'');
 const expose=EXPOSE.map(name=>`${name}:typeof ${name}==='undefined'?undefined:${name}`).join(',');
 vm.runInContext(script+'\n;globalThis.__p17e={'+expose+',wiring:typeof PredictionWiring==="undefined"?undefined:PredictionWiring,filmState:typeof PredictionFilmState==="undefined"?undefined:PredictionFilmState,computed:typeof PredictionComputedDiagnostics==="undefined"?undefined:PredictionComputedDiagnostics,viewRead:typeof PredictionViewRead==="undefined"?undefined:PredictionViewRead};',world,{filename:'dist/server/index.js'});
 return {world,worker:world.__worker,...world.__p17e};
}

// ---- the D1 world ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p17e-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
export const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
export const AT='2026-11-25T10:00:00.000Z';
export const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const RUN='run-1';
const OPEN=[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
 "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1",
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${AT}','${'a'.repeat(64)}','${AT}')`,
 `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=1 WHERE id=1`,
 "UPDATE watchlist_authority SET mode='d1' WHERE id=1",
].join(';\n');
let schema=null,n=0;
export function blank(){
 if(!schema){schema=path.join(root,'schema.sqlite');sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));sqlite(schema,OPEN);}
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;
}
export const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
export function film(file,id,claims=[]){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join(''));
}
export function putDocument(file,key,value){
 const text=JSON.stringify(value),etag=sha256(text);
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(etag)},${q(AT)});`);
}
export const putRecord=(file,factKey,links)=>putDocument(file,'letterboxd/facts/films/'+factKey+'.json',{schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null});
export const putLinks=(file,index)=>putDocument(file,'letterboxd/facts/links.json',index);
export const view=(file,alias,factKey,{watched=null,rating=null,known=0,watchlist=null}={})=>sqlite(file,`INSERT OR REPLACE INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES (${q(alias)},${q(factKey)},${q(watched)},${q(rating)},${q(watchlist)},${known},${q(AT)})`);
export const legacyPointer=(file,storageId,rating)=>sqlite(file,`INSERT OR REPLACE INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES (${q(storageId)},3,'h3','f1',1,1,${rating},${q('enrichment/films/'+storageId+'/predictions.json')},${q('c'.repeat(64))},${q(AT)},'{"band":"x"}')`);
// A relational current prediction committed through the REAL P2 writer (test-only seeding, on its own binding): the rows are the ones the readers verify (digests, bindings).
const T=AT,SEED_RUN='seed-run',HX=label=>sha256('p17e:'+label);
const basis=label=>({basis_version:BASIS_VERSION,year_state:'present',year_digest:HX(label+':y'),year_digest_source:'field_row',runtime_state:'present',runtime_digest:HX(label+':r'),runtime_digest_source:'field_row',synopsis_state:'present',synopsis_digest:HX(label+':s'),synopsis_digest_source:'value',
 genres_state:'missing',genres_digest:null,genres_digest_source:null,original_title_state:'present',original_title:'Original '+label,credits_state:'present',credits_signature:'director:p1',credits_people_version:1});
export async function relational(file,filmId,{rating=4,content='c1',conflict=false}={}){
 sqlite(file,"INSERT OR IGNORE INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{\"runId\":\"seed-run\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}')");
 const repo=R.createFilmPredictionRepository(d1Standin(file));
 const g={runId:SEED_RUN,inputDigest:'d-'+content+'-'+filmId,discriminator:0,...R.fingerprintIdentityOf({content,kind:'fixture',plotMechanics:['twist:'+content],fingerprintSchemaVersion:1}),schemaVersion:1,promptVersion:1,produced:'generated',generatedAt:T};
 const payload={filmId,predictedRating:rating,probability4Plus:0.6,confidence:'medium',tasteProfileVersion:1,tasteProfileHash:HX('profile'),fingerprintHash:g.fingerprintHash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,runId:SEED_RUN,generatedAt:T};
 const version={versionId:R.versionIdOf(payload),payloadJson:canonicalJson(payload),predictedRating:rating,probability4Plus:0.6,confidence:'medium',profileVersion:1,profileHash:HX('profile'),predictionPromptVersion:1,runId:SEED_RUN,generatedAt:T};
 const fence={control:{},lease:{runId:SEED_RUN,epoch:1,token:'tok'}};
 const result=await repo.commitVersion({filmId,expected:{state:'absent'},version,generation:g,basis:basis('v:'+content),generationBasis:basis('g:'+content),fence});
 if(!result.ok)throw new Error('seed commit refused: '+JSON.stringify(result));
 if(conflict){
  const now=R.expectedFromOutcome((await repo.readCurrent([filmId]))[filmId]);
  const marked=await repo.markConflict({filmId,expected:now,reason:'material_disagreement',fence});
  if(!marked.ok)throw new Error('seed conflict refused: '+JSON.stringify(marked));
 }
 return version.versionId;
}
// Film film:tmdb:5 (tmdb 5, lid l5) with complete ratings coverage, a legacy pointer under l5 (rating 1) AND a relational pointer (rating 4): only the selected authority may answer.
export async function baseWorld({relationalRow=true,legacyRow=true}={}){
 const file=blank();
 film(file,'film:tmdb:5',[['tmdb','5'],['letterboxd','l5']]);
 putLinks(file,{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'});
 putRecord(file,'tmdb-5',{letterboxd:'l5',tmdb:'5'});
 view(file,'tmdb_5','tmdb-5',{watched:1,rating:4,known:1});
 view(file,'l5','tmdb-5',{watched:1,rating:4,known:1});
 if(legacyRow)legacyPointer(file,'l5',1);
 if(relationalRow)await relational(file,'film:tmdb:5');
 return file;
}

// Statement classification: the legacy prediction authority versus the 0064 relational tables.
export const LEGACY_TABLES=/(?<!film_)\bprediction_(pointer|fingerprint|queue|current|history|lineage|recovery_intent|recovery_cohort|recovery_revision)\b/;
export const RELATIONAL_TABLES=/\bfilm_prediction_[a-z_]+\b/;
export function recordingR2(objects=new Map()){
 const gets=[];
 const body=key=>{const text=objects.get(key);return text==null?null:{key,size:text.length,etag:'e',httpEtag:'"e"',customMetadata:{},async text(){return text;},async json(){return JSON.parse(text);},async arrayBuffer(){return new TextEncoder().encode(text).buffer;},get body(){return new Response(text).body;}};};
 const bucket={gets,async get(key){gets.push(key);return body(key);},async head(key){gets.push('head:'+key);return body(key);},async list(){return {objects:[],truncated:false};},async put(){throw new Error('R2 write in a read');},async delete(){throw new Error('R2 delete in a read');}};
 return bucket;
}
export function envOf(file,{objects}={}){
 const texts=[];
 const DB=d1Standin(file,{onBatch:async list=>{for(const item of list)texts.push(item.text);},onQuery:async text=>{texts.push(text);if(/^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(text))throw new Error('write in a read: '+text.slice(0,120));}});
 const BUCKET=recordingR2(objects);
 return {env:{DB,BUCKET,R2:BUCKET},texts,gets:BUCKET.gets};
}

// The published EPG and Discovery of a page-level read (`/api/enrichment/view` pins the EPG and reads the genre catalog): one real generation published through PublishedEpg, Discovery served from D1.
export async function publishWorld(file,{films=[]}={}){
 const {MemoryBucket}=await import('./memory-bucket.mjs');
 const PublishedEpg=await import('../src/published-epg.js');
 sqlite(file,"UPDATE discovery_authority SET mode='d1',cutover='open' WHERE id=1;UPDATE discovery_transfer SET state='idle' WHERE id=1;");
 const result=await PublishedEpg.publishGeneration({DB:d1Standin(file),BUCKET:new MemoryBucket()},{programmeRunId:'run-2',phase:'published',expectedProgrammeRunId:RUN,programme:{runId:'run-2',updatedAt:AT,watchlistCount:0,films,stats:{}},watchlist:{updatedAt:AT,films:[]}},{now:Date.parse(AT)});
 if(!result.pointed)throw new Error('publish refused: '+JSON.stringify(result));
 return file;
}

// The active taste profile of the relational fixtures (version 1, hash HX('profile')): its D1 row and the R2 body the loader checks against the row's digest. Returns the R2 objects for envOf.
export function activeProfile(file){
 const key='enrichment/profile/versions/1.json',body={version:1,profileHash:HX('profile'),updatedAt:AT,profile:{}};
 sqlite(file,`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (1,${q(HX('profile'))},1,${q(AT)},${q(key)},${q(sha256(canonicalJson(body)))},NULL);`);
 return new Map([[key,JSON.stringify(body)]]);
}

