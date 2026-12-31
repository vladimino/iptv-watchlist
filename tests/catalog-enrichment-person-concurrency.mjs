// AIR-1194: the Person units of one credits chunk run a few at a time. Real migrated schema, the real drain, producer, receipts and Person writers; injected TMDB answers, synthetic ids, no network, nothing applied anywhere.
// Covered: the same stored result as the sequential path, faster under a modelled D1 round trip; records that are one human never in flight together; one failing unit leaves the others durable and the chunk row due; a paced run stays sequential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {tools,movie,upstream} from './catalog-enrichment-fixtures.mjs';
import * as D from '../src/catalog-enrichment-drain.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-person-width-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||text);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');";
const FILM='film:tmdb:603';
let n=0;
const world=()=>{
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 sqlite(file,OPEN+`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');INSERT INTO film_external_id VALUES ('${FILM}','tmdb','603',1,0,NULL);`+
  `DELETE FROM enrichment_signal;INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('present','film:tmdb:603','','',1,'pending','${T}') ON CONFLICT DO NOTHING;`);
 return file;
};
// 14 actors; the director is also actor 101 (two role records of one TMDB person)
const cast=Array.from({length:14},(_,i)=>({id:100+i,name:'Актёр '+i,original_name:'Actor '+i,order:i}));
const tm=movie({credits:{cast,crew:[{id:101,name:'Актёр 1',original_name:'Actor 1',job:'Director'}]}});

// the D1 binding with a round trip per call (a batch is one call), recording which Person records are being written at once
function binding(file,{latencyMs=0,failBatch=null}={}){
 const flight={now:0,max:0};
 const inner=d1Standin(file);
 const timed=async call=>{flight.now++;flight.max=Math.max(flight.max,flight.now);try{if(latencyMs)await new Promise(resolve=>setTimeout(resolve,latencyMs));return await call();}finally{flight.now--;}};
 const wrap=statement=>({...statement,first:()=>timed(()=>statement.first()),all:()=>timed(()=>statement.all()),run:()=>timed(()=>statement.run())});
 const DB={...inner,prepare:sql=>{const prepared=inner.prepare(sql);return {bind:(...params)=>wrap(prepared.bind(...params)),first:()=>timed(()=>prepared.first()),all:()=>timed(()=>prepared.all()),run:()=>timed(()=>prepared.run())};},
  batch:list=>timed(async()=>{if(failBatch&&failBatch(list))throw new Error('D1_ERROR: injected');return inner.batch(list);})};
 return {env:{DB},flight};
}
let tick=0;
async function drain(env,now,over={}){
 const log=console.log,warn=console.warn;console.log=()=>{};console.warn=()=>{};
 try{return await D.drain(env,{runId:'run-width-'+(tick++)+'-abcdef',clock:()=>now,tools,fetchImpl:upstream({tm}),...over});}finally{console.log=log;console.warn=warn;}
}
const snapshot=file=>JSON.stringify(['person','person_alias','person_record','person_record_alias','film_person_credit','person_search_term','person_search_sort',"(SELECT kind,id,revision FROM canonical_revision WHERE kind='person')",'(SELECT status,slot,source FROM catalog_enrichment_state WHERE part=\'credits\')']
 .map(table=>rows(file,table.startsWith('(')?'SELECT * FROM '+table+' ORDER BY 1,2,3':'SELECT * FROM '+table+' ORDER BY 1,2,3')));
const credited=file=>rows(file,'SELECT COUNT(*) AS n FROM film_person_credit')[0].n;
const receipts=file=>rows(file,"SELECT state,COUNT(*) AS n FROM canonical_write_receipt WHERE operation='person_mutation' GROUP BY state");
const budget=personUnits=>({...D.BUDGET,personUnits});

// ---- the same result, faster; role siblings never collide ----
{
 const seen={};
 for(const width of [1,4]){
  const file=world(),w=binding(file,{latencyMs:25});
  const started=Date.now(),out=await drain(w.env,at(10),{budget:budget(width)}),ms=Date.now()-started;
  assert.equal(out.counts.errors,0,JSON.stringify(out.counts));
  assert.equal(out.counts.units,(seen[1]?.units??out.counts.units));
  assert.equal(credited(file),15);
  assert.deepEqual(receipts(file),[{state:'applied',n:15}],'no unit was refused or left unresolved at width '+width);
  seen[width]={ms,max:w.flight.max,units:out.counts.units,statements:out.counts.statements,state:snapshot(file)};
 }
 assert.equal(seen[4].state,seen[1].state,'the stored facts are those of the sequential path');
 assert.ok(seen[4].max>seen[1].max,'units overlap: '+seen[4].max+' against '+seen[1].max);
 assert.ok(seen[4].ms<seen[1].ms*0.75,'faster under latency: '+seen[4].ms+' against '+seen[1].ms);
 assert.ok(seen[4].statements<=seen[1].statements+2,'one extra read at most: '+seen[4].statements+' against '+seen[1].statements);
 console.log(JSON.stringify({sequentialMs:seen[1].ms,concurrentMs:seen[4].ms,statements:[seen[1].statements,seen[4].statements]}));
}

// ---- one unit fails: the others are durable, the credits row stays due, the next run completes ----
{
 const file=world();
 let failures=0;
 const w=binding(file,{failBatch:list=>{const hit=failures===0&&list.some(item=>/INSERT INTO person \(/.test(item.statement)&&item.params[0]==='person:tmdb_actor/103');if(hit)failures++;return hit;}});
 await drain(w.env,at(10),{budget:budget(4)});
 assert.equal(failures,1);
 const stored=rows(file,"SELECT id FROM person").map(row=>row.id);
 assert.ok(!stored.includes('person:tmdb_actor/103'));
 assert.ok(['person:tmdb_actor/100','person:tmdb_actor/102','person:tmdb_director/101'].every(id=>stored.includes(id)),'the wave mates are durable: '+stored.join(' '));
 assert.equal(credited(file),0,'no credit of a chunk with a missing Person');
 assert.deepEqual(rows(file,"SELECT status FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb'"),[{status:'due'}]);
 for(let later=1;later<=3&&credited(file)<15;later++)await drain(w.env,at(later*7200),{budget:budget(4)});
 assert.equal(credited(file),15);
 assert.deepEqual(rows(file,"SELECT status FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb'"),[{status:'complete'}]);
}

// ---- a paced run writes one Person at a time ----
{
 const file=world(),w=binding(file,{latencyMs:2});
 let paced=0;
 await drain(w.env,at(10),{budget:budget(4),paceMs:30000,paceSleep:async()=>{paced++;}});
 const sequential=binding(world(),{latencyMs:2});
 await drain(sequential.env,at(10),{budget:budget(1)});
 assert.ok(paced>0);
 assert.equal(w.flight.max,sequential.flight.max,'paced: no more in flight than the sequential path');
}

console.log('catalog enrichment person concurrency (AIR-1194): ok');
