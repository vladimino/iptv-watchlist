// AIR-919 (P17c) offline measurement of the SCOPED prediction view read (`readViewEntries`) over a relational catalog of N Films, for K requested keys.
// The identity of the keys goes through the ONE existing resolver (`resolveFilmIdentityBatch`), so its statements are part of the count and grow with the number of keys read.
// L0 only: a migrated sqlite D1 stand-in with synthetic production-shaped rows. Never bundled. Usage: node --expose-gc scripts/prediction-view-scoped-measure.mjs [sizes=200,2000,10000,21000] [keys=25]
import fs from 'node:fs';
import {migrated,sql} from '../tests/prediction-d1-flow-lib.mjs';
import {d1Standin} from '../tests/d1-standin.mjs';
import * as R from '../src/film-prediction-repository.js';
import {createPredictionReadFacade} from '../src/film-prediction-read-facade.js';
import {readViewEntries} from '../src/prediction-view-reader.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';

const T='2026-12-10T10:00:00.000Z',q=v=>"'"+String(v).replace(/'/g,"''")+"'";
const pad=(t,l)=>t.repeat(Math.ceil(l/t.length)).slice(0,l);
function seed(films){
 const file=migrated();
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 const chunk=300;
 for(let from=0;from<films;from+=chunk){
  const rows={film:[],ext:[],fp:[],gen:[],ver:[],ptr:[]};
  for(let n=from;n<Math.min(films,from+chunk);n++){
   const film='film:m'+n,key='lid'+String(n).padStart(7,'0');
   const identity=R.fingerprintIdentityOf({fingerprintSchemaVersion:2,plotMechanics:['heist','n'+n],moodLabels:['calm'],execution:{pace:'slow',tone:pad('v',60)}});
   const payload={filmId:film,runId:null,fingerprintHash:identity.fingerprintHash,fingerprintSchemaVersion:2,predictedRating:3.5,probability4Plus:0.4,confidence:'medium',mainRisk:pad('risk '+n+' ',200),matchSignals:['a','b','c'],moodLabels:['tense']};
   const json=canonicalJson(payload),versionId=sha256Hex(json),event=film+':g';
   rows.film.push(`(${q(film)},1,'t','${T}')`);
   rows.ext.push(`(${q(film)},'letterboxd',${q(key)},1,0)`);
   rows.fp.push(`(${q(film)},'${identity.fingerprintHash}',${q(identity.featuresJson)},'${identity.contentSha256}','${T}')`);
   rows.gen.push(`(${q(film)},${q(event)},'${identity.fingerprintHash}',2,3,'legacy_import','generated','${T}',NULL,'${T}')`);
   rows.ver.push(`(${q(film)},'${versionId}',3.5,0.4,'medium',1,'${sha256Hex('p')}',1,${q(event)},'${identity.fingerprintHash}',2,${q(json)},'${sha256Hex(json)}','${T}')`);
   rows.ptr.push(`(${q(film)},'present','${versionId}',${q(event)},'${T}')`);
  }
  sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+rows.film.join(','));
  sql(file,'INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES '+rows.ext.join(','));
  sql(file,'INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES '+rows.fp.join(','));
  sql(file,'INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES '+rows.gen.join(','));
  sql(file,'INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES '+rows.ver.join(','));
  sql(file,'INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES '+rows.ptr.join(','));
 }
 return file;
}
async function measure(films,keyCount){
 const file=seed(films);
 const rowStats={read:0,written:0};let statements=0;
 const db=d1Standin(file,{rowStats,onQuery:()=>{statements++;},onBatch:async list=>{statements+=list.length;}});
 const repo=R.createFilmPredictionRepository(db);
 const facade=createPredictionReadFacade({repository:repo,readRoute:async()=>({route:'film_id',token:'t'})});
 const keys=Array.from({length:keyCount},(_,i)=>'lid'+String(Math.floor((i+0.5)*films/keyCount)).padStart(7,'0'));
 if(global.gc)global.gc();
 const before=process.memoryUsage().heapUsed;let peak=before;const timer=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().heapUsed);},1);
 const started=process.hrtime.bigint();
 const answer=await readViewEntries({env:{DB:db},facade,keys});
 const elapsedMs=Number(process.hrtime.bigint()-started)/1e6;clearInterval(timer);
 const present=Object.values(answer.byKey).filter(row=>row.state==='present').length;
 fs.rmSync(file,{force:true});
 return {films,keys:keyCount,present,statements,rowsRead:rowStats.read,outputBytes:JSON.stringify(answer.byKey).length,heapPeakMB:+((peak-before)/1048576).toFixed(1),elapsedMs:+elapsedMs.toFixed(0)};
}
async function measureFooter(films){
 const file=seed(films);
 const rowStats={read:0,written:0};let statements=0;
 const db=d1Standin(file,{rowStats,onQuery:()=>{statements++;},onBatch:async list=>{statements+=list.length;}});
 const repo=R.createFilmPredictionRepository(db);
 const ids=Array.from({length:films},(_,n)=>'film:m'+n);
 if(global.gc)global.gc();
 const before=process.memoryUsage().heapUsed;let peak=before;const timer=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().heapUsed);},1);
 const started=process.hrtime.bigint();
 const out=await repo.readFooterFacts(ids);
 const elapsedMs=Number(process.hrtime.bigint()-started)/1e6;clearInterval(timer);
 const present=Object.values(out).filter(row=>row.state==='present').length;
 fs.rmSync(file,{force:true});
 return {mode:'footer-narrow',films,present,statements,rowsRead:rowStats.read,outputBytes:JSON.stringify(out).length,heapPeakMB:+((peak-before)/1048576).toFixed(1),elapsedMs:+elapsedMs.toFixed(0)};
}
async function measureTraversal(films){
 const file=seed(films);
 const rowStats={read:0,written:0};let statements=0;
 const db=d1Standin(file,{rowStats,onQuery:()=>{statements++;},onBatch:async list=>{statements+=list.length;}});
 const repo=R.createFilmPredictionRepository(db);
 if(global.gc)global.gc();
 const before=process.memoryUsage().heapUsed;let peak=before;const timer=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().heapUsed);},1);
 const started=process.hrtime.bigint();
 let after=null,seen=0,pageBytes=0,maxPage=0;
 for(;;){const page=await repo.readViewPage(after);seen+=page.items.length;const b=JSON.stringify(page.items).length;pageBytes+=b;maxPage=Math.max(maxPage,b);if(page.next==null)break;after=page.next;}
 const elapsedMs=Number(process.hrtime.bigint()-started)/1e6;clearInterval(timer);
 fs.rmSync(file,{force:true});
 return {mode:'view-traversal',films,visited:seen,statements,rowsRead:rowStats.read,totalBytes:pageBytes,maxPageBytes:maxPage,heapPeakMB:+((peak-before)/1048576).toFixed(1),elapsedMs:+elapsedMs.toFixed(0)};
}
const sizes=(process.argv[2]||'200,2000,10000,21000').split(',').map(Number).filter(Boolean),keyCount=Number(process.argv[3]||25);
for(const films of sizes)console.log(JSON.stringify(process.env.MODE==='footer'?await measureFooter(films):process.env.MODE==='view'?await measureTraversal(films):await measure(films,keyCount)));
