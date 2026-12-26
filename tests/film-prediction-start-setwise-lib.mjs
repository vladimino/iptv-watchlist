// A film_id batch start must cost a number of D1 round trips that does not grow with the Films of the manifest, and its manifest must be the one the same rules build Film by Film.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {coalescedReads} from '../src/d1-read-coalescer.js';
import {readModelInputs} from '../src/prediction-model-input.js';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

const T='2026-12-15T10:00:00.000Z';
// `count` admitted Films, each with metadata, a director and two actors (some shared), in Person mode canonical as production runs
export function manyFilms(file,count){
 readyFilms(file);
 const statements=[];
 for(let n=0;n<30;n++)statements.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb/${n}','role:${n}',1,'${T}')`);
 for(let n=0;n<count;n++){
  const id='film:'+(1000+n);
  statements.push(`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${id}',1,'Film ${1000+n}','${T}')`,
   `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${1000+n}',1,0)`,
   `INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('${id}',1,2020,100,'Case ${n}.','["Drama"]','{}','${T}')`);
  for(const [role,ordinal,person] of [['director',0,n%30],['actor',0,(n+1)%30],['actor',1,(n+2)%30]])statements.push(`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${id}','person:tmdb/${person}','${role}',${ordinal})`);
 }
 for(let n=0;n<30;n++)statements.push(`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb/${n}','person:tmdb/${n}','tmdb','${T}','${T}')`);
 statements.push(`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) SELECT film_id,person_id,person_id,role,'tmdb',ordinal,'${T}' FROM film_person_credit WHERE film_id>='film:1000'`,
  `UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1`);
 sql(file,statements.join(';'));
}

// the coalescing binding: one batch for independent reads, each caller its own answer and its own failure, writes untouched
async function coalescerContract(file){
 const db=d1Standin(file),reads=coalescedReads(db),one=id=>reads.prepare('SELECT id FROM film WHERE id=?').bind(id);
 const before={...db.calls};
 const answers=await Promise.all([one('film:1000').first(),one('film:1001').all(),one('film:1000').all(),reads.batch([one('film:1002'),one('film:1000')]),reads.prepare('SELECT 1 AS n').first('n')]);
 assert.deepEqual([answers[0].id,answers[1].results[0].id,answers[3][0].results[0].id,answers[4]],['film:1000','film:1001','film:1002',1]);
 assert.equal(db.calls.batches-before.batches,1);assert.equal(db.calls.queries,before.queries);
 const [good,bad]=await Promise.allSettled([one('film:1000').first(),reads.prepare('SELECT x FROM no_such_table').all()]);
 assert.equal(good.value.id,'film:1000');assert.match(String(bad.reason),/no such table/);
 await reads.batch([reads.prepare('UPDATE film SET updated_at=updated_at WHERE id=?').bind('film:1000')]);
}

// the canonical inputs read together are the records read Film by Film
async function inputParity(file){
 const ids=Array.from({length:60},(_,n)=>'film:'+(1000+n)).concat('film:1','film:9','film:8','film:404');
 const together=await readModelInputs({DB:coalescedReads(d1Standin(file))},ids),raw={DB:d1Standin(file)};
 assert.deepEqual([...together.keys()],ids);
 for(const id of ids)assert.equal(JSON.stringify(together.get(id)),JSON.stringify((await readModelInputs(raw,[id])).get(id)),id);
 assert.equal(together.get('film:1000').state,'ready');assert.deepEqual(together.get('film:1000').coverage.identity,{directors:1,actors:2,peopleVersion:null});
}

export async function setwiseStart({file,profileHash}){
 const trips={};
 let checked=false;
 for(const size of [1,7,100]){
  const copy=file+'.setwise'+size;fs.copyFileSync(file,copy);const db=d1Standin(copy);
  await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool})=>{
   manyFilms(copy,100);
   if(!checked){checked=true;await coalescerContract(copy);await inputParity(copy);}
   const before={...db.calls};
   const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:size});
   assert.equal(start.data.status,'running',start.text);assert.equal(start.data.filmsSelected,size);
   trips[size]=db.calls.queries-before.queries+db.calls.batches-before.batches;
   assert.equal(sql(copy,'SELECT COUNT(*) n FROM prediction_run_manifest')[0].n,1);
   if(size!==1)return;
   // a live holder whose manifest is not stored yet is pending, not an unknown run; another run id stays unknown
   sql(copy,"UPDATE prediction_lease SET document_json=json_set(document_json,'$.runId','preparing-run') WHERE name='runner'");
   const read=runId=>tool('prediction_batch_manifest',{runId,taskId:'task00',part:'envelope'});
   const pending=await read('preparing-run');assert.equal(pending.data.status,'manifest_pending',pending.text);assert.equal(pending.isError,false);
   const unknown=await read('no-such-run');assert.equal(unknown.isError,true,unknown.text);assert.match(unknown.text,/unknown_run/);
  }});
 }
 // D1 round trips are bounded whatever the number of Films (before: about 17 more for every Film, 1900 at 100 Films)
 assert.ok(trips[7]<=trips[1]+10&&trips[100]<=trips[1]+10,JSON.stringify(trips));
 console.log('film prediction set-wise start: ok '+JSON.stringify(trips));
}
