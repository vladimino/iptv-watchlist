// AIR-417. overlayIndex reads the D1 prediction rows in keyset pages. Its cost follows the rows, not the number of view-index keys,
// so a view index above 5000 keys (the production state: 8704 films) is served, with a bounded number of queries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {overlayIndex,projectItems,saveMutable,PREDICTION_OVERLAY_PAGE,PREDICTION_OVERLAY_ROWS} from '../src/prediction-d1.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-prediction-overlay-'));
let databases=0;
const migrated=()=>{
 const db=d1Standin(path.join(root,'overlay-'+(databases++)+'.sqlite'));
 for(const name of ['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority'])db.sql(fs.readFileSync('migrations/'+name+'.sql','utf8').replace(/;\s*$/,''));
 // AIR-864: the v7 prefix predates the S1 journal objects; install that slice of the real 0068 DDL (control inactive)
 // so the writers' guard/head statements run as they do on the applied schema.
 const src=fs.readFileSync('migrations/0068_prediction_migration_control.sql','utf8');
 const sliceStart=src.indexOf('CREATE TABLE prediction_migration_control'),sliceEnd=src.indexOf('-- 3a. The DOMAIN marker');
 assert(sliceStart>=0&&sliceEnd>sliceStart,'the S1 slice markers in migration 0068');
 db.sql(src.slice(sliceStart,sliceEnd));
 return db;
};
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const id=n=>'tmdb_'+(1000000+n*7);
const features=n=>({fingerprintHash:'fp-'+n,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,invalidatedAt:null,plotMechanics:['heist'],moodLabels:['tense','dark'],execution:{pace:'fast'}});
const display=n=>({predictedRating:3.5+(n%3)/2,generatedAt:'2026-11-0'+(1+n%8)+'T10:00:00.000Z',confidence:'medium'});
function fill(db,{fingerprints,pointers,from=0}){
 // film_id is the primary key; the rows are inserted in id-string order the way the table keeps them.
 const insert=(table,columns,rows)=>{for(let s=0;s<rows.length;s+=400)db.sql('INSERT INTO '+table+' ('+columns+') VALUES '+rows.slice(s,s+400).join(',')+';');};
 insert('prediction_fingerprint','film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json',Array.from({length:fingerprints},(_,k)=>{const n=from+k;return '('+[q(id(n)),q('fp-'+n),1,1,q('enrichment/fp/'+n),q('sha'+n),q(JSON.stringify(features(n)))].join(',')+')';}));
 insert('prediction_pointer','film_id,r2_key,content_sha256,updated_at,display_json',Array.from({length:pointers},(_,k)=>{const n=from+k;return '('+[q(id(n)),q('enrichment/pr/'+n),q('sha'+n),q('2026-11-01T00:00:00.000Z'),q(JSON.stringify(display(n)))].join(',')+')';}));
}
const start=async()=>{
 const db=migrated(),bucket=new MemoryBucket();
 // ADR 0162: the import and activate chain is retired; the fixture sets the marker and stores the queue through the normal writer.
 db.sql("UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
 await saveMutable({DB:db,BUCKET:bucket},'enrichment/prediction-queue.json',{schemaVersion:3,pending:[]});
 return {db,env:{DB:db,BUCKET:bucket}};
};
const moodFacet=(fingerprint,prediction)=>({m:fingerprint?.moodLabels?.length||0,p:!!prediction});
// Independent oracle: one film at a time, with the transformation written out again.
const expectedItem=(db,filmId,base)=>{
 const item={...base};for(const key of ['prediction','fingerprint','fingerprintHash','impactFeatures','moodFacet'])delete item[key];
 const f=db.sql('SELECT features_json AS j FROM prediction_fingerprint WHERE film_id='+q(filmId))[0],p=db.sql('SELECT display_json AS j FROM prediction_pointer WHERE film_id='+q(filmId))[0];
 if(f){const x=JSON.parse(f.j);item.fingerprintHash=x.fingerprintHash;item.fingerprint={plotMechanics:x.plotMechanics,moodLabels:x.moodLabels,execution:x.execution,fingerprintHash:x.fingerprintHash};item.impactFeatures={fingerprintHash:x.fingerprintHash,fingerprintSchemaVersion:x.fingerprintSchemaVersion??null,fingerprintPromptVersion:x.fingerprintPromptVersion??null,invalidatedAt:x.invalidatedAt||null,plotMechanics:x.plotMechanics,execution:x.execution};}
 if(p)item.prediction=JSON.parse(p.j);
 if(item.fingerprint||item.prediction)item.moodFacet=moodFacet(item.fingerprint,item.prediction);
 return item;
};

// 1. Parity with the per-film oracle on an index the old cap allowed, including keys without rows, rows without a key and stale index fields.
{
 const {db,env}=await start();
 fill(db,{fingerprints:620,pointers:600});          // rows for film 0..619; pointers for 0..599
 fill(db,{fingerprints:30,pointers:30,from:9000});  // rows of films that are not in the index
 const index={};
 for(let n=0;n<900;n++)index[id(n)]={watched:n%7===0,actualRating:n%5===0?4:undefined,prediction:{stale:true},fingerprint:{stale:true},moodFacet:'stale'};
 const out=await overlayIndex(env,index,moodFacet);
 assert.deepEqual(Object.keys(out),Object.keys(index));
 for(const filmId of Object.keys(index))assert.deepEqual(out[filmId],expectedItem(db,filmId,index[filmId]),filmId);
 assert.equal(out[id(0)].fingerprint.moodLabels.length,2);
 assert.equal(out[id(800)].fingerprint,undefined,'a key without a row loses the stale fields and gets none');
 assert.ok(!Object.hasOwn(out,id(9000)),'a row of a film outside the index adds nothing');
 assert.equal(index[id(0)].prediction.stale,true,'the input is not modified');
}

// 2. The production shape: 8704 index keys (above the old 5000 cap), 3254 fingerprints and 3255 pointers. Served, with few queries.
{
 const {db,env}=await start();
 fill(db,{fingerprints:3254,pointers:3255});
 const index={};for(let n=0;n<8704;n++)index[id(n)]={watched:false};
 const before=db.calls.queries,t0=performance.now();
 const out=await overlayIndex(env,index,moodFacet);
 const ms=performance.now()-t0,queries=db.calls.queries-before;
 const pages=Math.ceil(3255/PREDICTION_OVERLAY_PAGE)+Math.ceil(3254/PREDICTION_OVERLAY_PAGE);
 console.log('overlay: index keys',Object.keys(index).length,'fingerprint rows 3254 pointer rows 3255 queries',queries,'(old path:',2*Math.ceil(8704/80),') wall ms',ms.toFixed(0));
 assert.equal(Object.keys(out).length,8704);
 assert.ok(queries<=pages+6,'queries '+queries+' exceed '+(pages+6)+' (the pages plus the authority marker reads)');
 assert.ok(queries<2*Math.ceil(8704/80)/5,'far fewer queries than one per 80 index keys');
 let withPrediction=0;for(const item of Object.values(out))if(item.prediction)withPrediction++;
 assert.equal(withPrediction,3255);
 for(const n of [0,1,1626,3253,3254,3255,8703])assert.deepEqual(out[id(n)],expectedItem(db,id(n),index[id(n)]),'film '+n);
}

// 3. Exactly one page, a page boundary, and an empty table.
for(const [fingerprints,pointers] of [[0,0],[PREDICTION_OVERLAY_PAGE-1,PREDICTION_OVERLAY_PAGE],[PREDICTION_OVERLAY_PAGE,PREDICTION_OVERLAY_PAGE+1],[2*PREDICTION_OVERLAY_PAGE,2*PREDICTION_OVERLAY_PAGE]]){
 const {db,env}=await start();fill(db,{fingerprints,pointers});
 const index={};for(let n=0;n<fingerprints+pointers+5;n++)index[id(n)]={};
 const out=await overlayIndex(env,index,moodFacet);
 for(const filmId of Object.keys(index))assert.deepEqual(out[filmId],expectedItem(db,filmId,index[filmId]),fingerprints+'/'+pointers+' '+filmId);
}

// 4. The bound is the number of rows: a table beyond it is refused with a named guard and nothing is returned.
{
 const {db,env}=await start();
 fill(db,{fingerprints:PREDICTION_OVERLAY_ROWS+1,pointers:3});
 const logged=[];const warn=console.warn;console.warn=line=>logged.push(String(line));
 try{await assert.rejects(overlayIndex(env,{[id(0)]:{}},moodFacet),error=>error.code==='prediction_domain_budget'&&error.guard==='overlay_rows');}finally{console.warn=warn;}
 assert.ok(logged.some(line=>line==='{"event":"prediction_domain_budget","guard":"overlay_rows"}'));
 // Exactly at the bound is still served.
 const exact=await start();fill(exact.db,{fingerprints:PREDICTION_OVERLAY_ROWS,pointers:0});
 const out=await overlayIndex(exact.env,{[id(0)]:{}},moodFacet);
 assert.equal(out[id(0)].fingerprintHash,'fp-0');
}

// 5. A damaged row of an indexed film fails closed; a damaged row of a film outside the index is not read into the result.
{
 const {db,env}=await start();fill(db,{fingerprints:5,pointers:5});
 db.sql("UPDATE prediction_fingerprint SET features_json='{broken' WHERE film_id="+q(id(2)));
 await assert.rejects(overlayIndex(env,{[id(2)]:{}},moodFacet),error=>error.code==='prediction_domain_unavailable');
 const out=await overlayIndex(env,{[id(0)]:{}},moodFacet);
 assert.equal(out[id(0)].fingerprintHash,'fp-0');
}

// 6. ADR 0162: a marker that is not d1 is refused, not served as the R2 index; only a database without the domain (the local stand-in) returns the index as it came,
// and production (PREDICTION_DB_REQUIRED on) refuses that too.
{
 const db=migrated(),bucket=new MemoryBucket();
 const index={[id(1)]:{a:1}};
 await assert.rejects(overlayIndex({DB:db,BUCKET:bucket},index,moodFacet),error=>error.code==='prediction_domain_unavailable');
 db.sql(['prediction_domain_intent','prediction_run','prediction_lease','prediction_queue','prediction_lineage','prediction_pointer','prediction_fingerprint','prediction_profile','prediction_domain_cas','prediction_domain_authority'].map(name=>'DROP TABLE '+name+';').join(''));
 assert.equal(await overlayIndex({DB:db,BUCKET:bucket},index,moodFacet),index);
 await assert.rejects(overlayIndex({DB:db,BUCKET:bucket,PREDICTION_DB_REQUIRED:'on'},index,moodFacet),error=>error.code==='prediction_domain_unavailable');
}

// AIR-983: one request's chunked projection (the Finds loop) reads the prediction marker once; each later chunk costs exactly its fingerprint and pointer reads.
{
 const {db,env}=await start();
 fill(db,{fingerprints:3,pointers:3});
 // ADR 0311: production has the removal view; without it the two reads run a second time without the condition.
 db.sql('CREATE VIEW film_removed AS SELECT NULL AS film_id WHERE 0');
 let prepared=0;
 const counting={...env,DB:new Proxy(env.DB,{get(target,prop){const value=Reflect.get(target,prop,target);if(prop==='prepare')return sql=>{prepared++;return value.call(target,sql);};return typeof value==='function'?value.bind(target):value;}})};
 const shared={};let facts={};
 prepared=0;facts=await projectItems(counting,[id(0)],facts,moodFacet,shared);const first=prepared;
 prepared=0;facts=await projectItems(counting,[id(1)],facts,moodFacet,shared);facts=await projectItems(counting,[id(2)],facts,moodFacet,shared);
 assert.ok(first>2,'the first chunk reads the marker and its rows: '+first);
 assert.equal(prepared,4,'each later chunk costs its fingerprint and pointer read only: '+prepared);
 assert.equal(projectItems.length,4,'the overlay seam still sees an arity of 4');
 for(const n of [0,1,2])assert.ok(facts[id(n)]?.prediction,'the chunk '+n+' is projected');
 // without a shared object each call still reads the marker (the default is unchanged)
 prepared=0;await projectItems(counting,[id(0)],{},moodFacet);const alone=prepared;
 assert.equal(alone,first,'a call without shared reads the marker itself');
}

// AIR-993: more ids than one statement takes parameters answer exactly what the small groups answer, from two statements.
{
 const {db,env}=await start();
 fill(db,{fingerprints:150,pointers:130});
 const ids=Array.from({length:260},(_,n)=>id(n));
 db.sql('CREATE VIEW film_removed AS SELECT NULL AS film_id WHERE 0');
 let parts={};for(let at=0;at<ids.length;at+=80)parts=await projectItems(env,ids.slice(at,at+80),parts,null);
 const shared={};await projectItems(env,[id(0)],{},null,shared);
 let prepared=0;
 const counting={...env,DB:new Proxy(env.DB,{get(target,prop){const value=Reflect.get(target,prop,target);if(prop==='prepare')return sql=>{prepared++;return value.call(target,sql);};return typeof value==='function'?value.bind(target):value;}})};
 const whole=await projectItems(counting,ids,{},null,shared);
 assert.equal(prepared,2);
 assert.deepEqual(whole,parts);
 assert.ok(whole[id(129)].prediction&&whole[id(149)].fingerprintHash!==undefined);
}

// ADR 0311: a forecast stored under a claim of a removed Film is not served; another Film's is.
{
 const {db,env}=await start();
 fill(db,{fingerprints:3,pointers:3});
 db.sql('CREATE VIEW film_removed AS SELECT '+q('film:gone')+' AS film_id');
 db.sql("INSERT INTO film (id,contract_version,updated_at) VALUES ('film:gone',1,'t')");
 db.sql("INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:gone','letterboxd',"+q(id(1))+",1,0)");
 const out=await projectItems(env,[id(0),id(1),id(2)],{},null);
 assert.ok(out[id(0)].prediction&&out[id(2)].prediction);
 assert.equal(out[id(1)].prediction,undefined);
 assert.equal(out[id(1)].fingerprintHash,undefined);
}

console.log('prediction overlay index tests passed');
