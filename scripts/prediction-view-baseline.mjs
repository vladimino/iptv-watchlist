// AIR-919 (P17c) offline baseline of the LEGACY whole-catalog prediction view read: PredictionD1.derivedIndex over a migrated sqlite D1 stand-in.
// L0 only: no production, no R2, no network, no model. Never bundled into the Worker. Prints one JSON line per catalog size.
// Usage: node --expose-gc scripts/prediction-view-baseline.mjs [sizes, comma separated, default 200,2000,10000]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated,sql} from '../tests/prediction-d1-flow-lib.mjs';
import {d1Standin} from '../tests/d1-standin.mjs';
import * as PredictionD1 from '../src/prediction-d1.js';

const HASH=n=>String(n).padStart(64,'0');
const pad=(text,length)=>text.repeat(Math.ceil(length/text.length)).slice(0,length);
// Production-shaped payload sizes (the epg-memory-profile entry: a forecast with a 200 character risk, short signals, a fingerprint with mechanics and execution).
const display=n=>JSON.stringify({predictedRating:3.5,probability4Plus:0.4,confidence:'medium',mainRisk:pad('risk '+n+' ',200),matchSignals:['a','b','c'],moodLabels:['calm','tense'],fingerprintHash:HASH(n),tasteProfileVersion:3});
const features=n=>JSON.stringify({fingerprintHash:HASH(n),fingerprintSchemaVersion:2,fingerprintPromptVersion:2,plotMechanics:['heist','betrayal','chase'],moodLabels:['calm','tense'],execution:{pace:'slow',tone:'dark',visual:pad('v',60)}});
const quote=text=>"'"+text.replace(/'/g,"''")+"'";

function seed(films){
 const file=migrated();
 sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 const chunk=500;
 for(let from=0;from<films;from+=chunk){
  const rows=[],fingerprints=[];
  for(let n=from;n<Math.min(films,from+chunk);n++){
   const id='lid'+String(n).padStart(7,'0');
   rows.push(`(${quote(id)},3,${quote(HASH(n))},${quote(HASH(n))},2,2,3.5,${quote('r2/'+id)},${quote(HASH(n))},'2026-12-01T00:00:00.000Z',${quote(display(n))})`);
   fingerprints.push(`(${quote(id)},${quote(HASH(n))},2,2,NULL,NULL,${quote('r2/fp/'+id)},${quote(HASH(n))},${quote(features(n))})`);
  }
  sql(file,'INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES '+rows.join(','));
  sql(file,'INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES '+fingerprints.join(','));
 }
 return file;
}

async function measure(films){
 const file=seed(films);
 const rowStats={read:0,written:0};
 let statements=0;
 const db=d1Standin(file,{rowStats,onQuery:()=>{statements++;}});
 if(global.gc)global.gc();
 const before=process.memoryUsage().heapUsed;
 let peak=before;const timer=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().heapUsed);},1);
 const started=process.hrtime.bigint();
 let outcome='ok',index=null;
 try{index=await PredictionD1.derivedIndex({DB:db,BUCKET:{}},null);}catch(error){outcome=error?.code||error?.message||'error';}
 const elapsedMs=Number(process.hrtime.bigint()-started)/1e6;
 clearInterval(timer);
 const after=process.memoryUsage().heapUsed;peak=Math.max(peak,after);
 const bytes=index?JSON.stringify(index).length:0;
 fs.rmSync(file,{force:true});
 return {films,outcome,keys:index?Object.keys(index).length:0,statements,rowsRead:rowStats.read,writes:rowStats.written,outputBytes:bytes,heapBeforeMB:+(before/1048576).toFixed(1),heapPeakMB:+(peak/1048576).toFixed(1),heapRetainedMB:+((after-before)/1048576).toFixed(1),elapsedMs:+elapsedMs.toFixed(0),overlayRowCap:PredictionD1.PREDICTION_OVERLAY_ROWS,overlayPage:PredictionD1.PREDICTION_OVERLAY_PAGE};
}

const sizes=(process.argv[2]||'200,2000,10000').split(',').map(Number).filter(Boolean);
for(const films of sizes)console.log(JSON.stringify(await measure(films)));
fs.rmSync(path.join(os.tmpdir(),'iptv-prediction-flow-never'),{recursive:true,force:true});
