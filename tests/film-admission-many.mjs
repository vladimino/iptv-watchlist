// AIR-1289: the bulk TMDB-only admission (`admitTmdbMany`, a single admission being a list of one). Parity with one-by-one admission, one refusal per Film, a lost reply and the round trips of 10 and 50 adds.
// Real migrations, receipts and fenced batches. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {TMDB_CHUNK,UNIFIED_ADMISSION_ORIGIN,admitTmdbMany} from '../src/film-admission-unified.js';
import {admitDiscoveryMovie,discoveryMovieProof} from '../src/discovery-unified-admission.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-admission-many-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
const STAMP='2026-11-25T10:00:00.000Z';
let copies=0;
const fresh=(mode='d1',options)=>{
 const file=path.join(root,'t-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const db=d1Standin(file,{exprDepth:100,...options});
 return {file,db,env:{DB:db}};
};
const q=value=>"'"+String(value).replaceAll("'","''")+"'";
const sha=c=>c.repeat(64);
const films=file=>rows(file,'SELECT id,canonical_identity,original_title FROM film ORDER BY id');
const claims=file=>rows(file,'SELECT film_id,scheme,value,trusted,conflicting,provenance_json FROM film_external_id ORDER BY film_id,scheme,value');
function storeAdmission(file,{tmdb='603',title='The Matrix',generation=1,state='current',kind='movie',identity=null,observation=null,extra={}}={}){
 const canonical=identity??((kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb);
 const payload=JSON.stringify({id:'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:canonical,title,...extra});
 sqlite(file,'INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ('+[q('tmdb_'+tmdb),q(String(tmdb)),q(kind),q(canonical),observation==null?'NULL':q(observation),q('run-1'),String(generation),q(state),q(payload)].join(',')+')');
 return {film_id:'tmdb_'+tmdb,tmdb_id:String(tmdb),media_kind:kind,canonical_identity:canonical,observation_key:observation,generation,state,payload_json:payload};
}

const seed=(count,options)=>{
 const f=fresh('d1',options),rowsOf=[],ids=[];
 for(let i=1;i<=count;i++){const id=String(1000+i);ids.push(id);rowsOf.push(storeAdmission(f.file,{tmdb:id,title:'Film '+id}));}
 return {...f,ids,rows:rowsOf};
};
const inputsOf=async f=>Promise.all(f.rows.map(async row=>{const {proof}=await discoveryMovieProof(row);return {tmdb:proof.tmdb,proof,now:()=>new Date().toISOString()};}));
// Everything an admission writes, without the clock.
const state=file=>JSON.stringify({films:films(file),claims:claims(file),
 receipts:rows(file,'SELECT request_id,operation,origin,operation_key,target_id,content_digest,planned_revision,applied_revision,state,attempts,error_class FROM canonical_write_receipt ORDER BY operation_key,request_id'),
 revisions:rows(file,"SELECT id,revision FROM canonical_revision WHERE kind='film' ORDER BY id"),
 terms:rows(file,'SELECT film_id,kind,term FROM film_search_term ORDER BY film_id,kind,term')});
const oneByOne=async f=>{const out=[];for(const row of f.rows)out.push(await admitDiscoveryMovie(f.env,row));return out;};
const summary=list=>list.map(item=>item.outcome+(item.reason?':'+item.reason:''));
const historyOf=(file,id)=>rows(file,"SELECT state,error_class FROM canonical_write_receipt WHERE operation_key='admission:tmdb:"+id+"' ORDER BY state").map(item=>item.state+(item.error_class?':'+item.error_class:''));
const cost=db=>({...db.calls});
const spent=(db,from)=>({roundTrips:db.calls.queries-from.queries+db.calls.batches-from.batches,statements:db.calls.queries-from.queries+db.calls.statements-from.statements});

// 1. Parity and round trips.
for(const count of [1,10,50]){
 const single=seed(count),many=seed(count);
 let from=cost(single.db);
 const singles=await oneByOne(single);
 const before=spent(single.db,from);
 from=cost(many.db);
 const bulk=await admitTmdbMany(many.env,await inputsOf(many));
 const after=spent(many.db,from);
 assert.equal(bulk.stopped,null);
 assert.deepEqual(summary(bulk.results),summary(singles));
 assert.ok(summary(bulk.results).every(item=>item==='admitted'));
 assert.equal(state(many.file),state(single.file),'the same Films, claims, receipts, revisions and search terms');
 console.log('admit '+count+': one by one '+JSON.stringify(before)+', together '+JSON.stringify(after));
 assert.ok(after.roundTrips<=30+4*Math.ceil(count/TMDB_CHUNK),'round trips '+after.roundTrips);
}

// 2. A redirect, a retired movie and a claim collision each refuse one Film only, exactly as one by one.
{
 const setup=f=>sqlite(f.file,
  "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:lb:z',1,NULL,'Z','"+STAMP+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:1002','film:lb:z','"+STAMP+"');"
  +"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:lb:z','retire','Ab1','1004','77','{}','{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"t\"}','owner_request','{}','"+STAMP+"');"
  +"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:other',1,NULL,'Seed','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:other','tmdb','1006',0,0,'{}');");
 const single=seed(8),many=seed(8);
 setup(single);setup(many);
 const singles=await oneByOne(single);
 const bulk=await admitTmdbMany(many.env,await inputsOf(many));
 assert.deepEqual(summary(bulk.results),summary(singles));
 assert.deepEqual(summary(bulk.results).filter(item=>item!=='admitted'),['redirect','conflict:tmdb_retired','conflict:claim_held_untrusted_or_conflicting']);
 assert.equal(state(many.file),state(single.file));
}

// 3. Another writer mints one of the Films between the reservation and the commit: the chunk is refused whole, then each Film is committed alone.
{
 let armed=true;
 const f=seed(7,{onBatch:async statements=>{
  if(!armed||!statements.some(item=>/INSERT INTO film \(/.test(item.text)))return;
  armed=false;
  sqlite(f.file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:1003',1,'tmdb:1003','Film 1003','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:1003','tmdb','1003',1,0,'{}');");
 }});
 const bulk=await admitTmdbMany(f.env,await inputsOf(f));
 assert.equal(bulk.stopped,null);
 assert.deepEqual(summary(bulk.results),['admitted','admitted','present','admitted','admitted','admitted','admitted']);
 assert.equal(films(f.file).length,7);
 // the refused batch wrote nothing of the chunk; its attempts are history, superseded by the next one
 assert.deepEqual(historyOf(f.file,'1001'),['abandoned:superseded_by_retry','applied']);
 assert.deepEqual(historyOf(f.file,'1003'),['failed:film_person_precondition']);
 // the Films of the other chunk are untouched by the refusal
 assert.deepEqual(historyOf(f.file,'1006'),['applied']);
}

// 4. Another attempt takes one key between the plan and the reservation: nothing of the chunk is reserved, that Film waits and the others have the history of a single admission.
{
 let armed=true;
 const f=seed(4,{onBatch:async statements=>{
  if(!armed||!statements.some(item=>/^INSERT INTO canonical_write_receipt/.test(item.text)))return;
  armed=false;
  sqlite(f.file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,operation_key) VALUES ('other','film_admission','"+UNIFIED_ADMISSION_ORIGIN+"','film','film:tmdb:1002','"+sha('a')+"',0,2,'pending',1,'2999-01-01T00:00:00.000Z','"+STAMP+"','"+STAMP+"','admission:tmdb:1002')");
 }});
 const bulk=await admitTmdbMany(f.env,await inputsOf(f));
 assert.deepEqual(summary(bulk.results),['admitted','wait:in_flight','admitted','admitted']);
 for(const id of ['1001','1003','1004'])assert.deepEqual(historyOf(f.file,id),['applied']);
 assert.deepEqual(historyOf(f.file,'1002'),['pending']);
}

// 5. A lost reply of the commit stops the pass as it does for one Film; the next call reports what landed `present` and admits the rest.
{
 const f=seed(12);
 const real=f.db.batch.bind(f.db);
 let lost=true;
 f.db.batch=async statements=>{const out=await real(statements);if(lost&&statements.some(item=>/INSERT INTO film \(/.test(item.text))){lost=false;throw new Error('connection lost after commit');}return out;};
 const inputs=await inputsOf(f);
 const first=await admitTmdbMany(f.env,inputs);
 assert.deepEqual([first.stopped?.code,first.results.length],['film_person_unavailable',0]);
 assert.equal(films(f.file).length,TMDB_CHUNK,'the chunk did commit');
 const second=await admitTmdbMany(f.env,inputs);
 assert.equal(second.stopped,null);
 assert.deepEqual(summary(second.results),f.ids.map((id,index)=>index<TMDB_CHUNK?'present':'admitted'));
 for(const id of f.ids)assert.deepEqual(historyOf(f.file,id),['applied']);
}

// 6. The same movie twice is admitted once; a past deadline starts nothing.
{
 const f=seed(2),inputs=await inputsOf(f);
 assert.deepEqual((await admitTmdbMany(f.env,inputs,{deadline:1})).results,[]);
 assert.equal(films(f.file).length,0);
 const twice=await admitTmdbMany(f.env,[inputs[0],inputs[1],inputs[0]]);
 assert.deepEqual(summary(twice.results),['admitted','admitted','present']);
 assert.equal(films(f.file).length,2);
}
console.log('film-admission-many: ok');
