import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {readPredictionIdentityObservations} from '../src/prediction-identity-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-identity-reader-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(result.status!==0)throw new Error(result.stderr);};
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE prediction_domain_authority SET mode='d1', generation=3 WHERE id=1");
let n=0;
const fileOf=()=>{const file=path.join(root,'r-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const AT='2026-11-30T00:00:00.000Z';
function film(file,id,claims){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);`).join(''));
}
async function hash(value){
 const text=JSON.stringify(value);
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
function env(file,{bodies=new Map(),onQuery=null}={}){
 const bucket={async get(key){const text=bodies.get(key);return text==null?null:{text:async()=>text};}};
 return {DB:d1Standin(file,{onQuery}),BUCKET:bucket};
}
function pointer(file,id,sha,key='enrichment/films/'+id+'/predictions.json'){
 sqlite(file,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES (${q(id)},${q(key)},${q(sha)},${q(AT)},'{}')`);
 return key;
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha'],['tmdb','42']]);
 const answer=await readPredictionIdentityObservations(env(file),['alpha','tmdb_42']);
 assert.equal(answer.results[0].status,'ready');
 assert.equal(answer.results[0].filmId,'film:f1');
 assert.equal(answer.results[0].representative,null);
 assert.deepEqual(answer.results[0].authorized,['alpha','tmdb_42']);
 assert.equal(answer.results[1].representative,null);
 assert.equal(answer.results[0].token.digest,answer.results[1].token.digest);
 assert.equal(typeof answer.evidence.r2Reads,'number');
 assert.equal(typeof answer.evidence.ms,'number');
 assert.ok(answer.evidence.statements>0);
 const alone=await readPredictionIdentityObservations(env(file),['alpha']);
 const other=await readPredictionIdentityObservations(env(file),['tmdb_42']);
 assert.ok(answer.evidence.statements<alone.evidence.statements+other.evidence.statements);
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha'],['tmdb','42']]);
 const body={ok:true},sha=await hash(body),key=pointer(file,'alpha',sha);
 const bodies=new Map([[key,JSON.stringify(body)]]);
 const answer=await readPredictionIdentityObservations(env(file,{bodies}),['tmdb_42']);
 assert.equal(answer.results[0].representative,'alpha');
 assert.equal(answer.results[0].token.facts.find(row=>row.spelling==='alpha').pointer[0].bodyVerified,true);
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha'],['tmdb','42']]);
 const key=pointer(file,'alpha','00'.repeat(32));
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([[key,'{"ok":true}']])}),['alpha']);
 assert.equal(answer.results[0].reason,'unproven_body');
 assert.equal(answer.results[0].token.facts[0].pointer.length,1);
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha'],['tmdb','42']]);
 const sha=await hash({ok:true});
 const key=pointer(file,'alpha',sha);
 sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('alpha','h',1,1,'k','h','{}')`);
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([[key,JSON.stringify({ok:true})]])}),['alpha']);
 assert.equal(answer.results[0].reason,'unique_holder');
 assert.equal(answer.results[0].representative,'alpha');
 assert.equal(answer.results[0].token.facts[0].pointer.length,1);
 assert.equal(answer.results[0].token.facts[0].fingerprint.length,1);
}

{
 const file=fileOf();
 film(file,'film:old',[['letterboxd','alpha']]);
 film(file,'film:neu',[['letterboxd','kept'],['tmdb','42']]);
 sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:neu',${q(AT)})`);
 const answer=await readPredictionIdentityObservations(env(file),['alpha']);
 assert.equal(answer.results[0].filmId,'film:neu');
 assert.deepEqual(answer.results[0].authorized,['kept','tmdb_42']);
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','kept'],['tmdb','42'],['tmdb_tv','9']]);
 const confirm=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
 sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:f1','retire','kept','42','9','{}',${confirm},'owner_request','{}',${q(AT)})`);
 const answer=await readPredictionIdentityObservations(env(file),['kept','tmdb_42','tmdb_tv:9']);
 assert.equal(answer.results[0].status,'ready');
 assert.deepEqual(answer.results[0].authorized,['kept']);
 assert.equal(answer.results[1].reason,'retired');
 assert.equal(answer.results[2].reason,'tv_key');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 let bumped=false;
 const answer=await readPredictionIdentityObservations(env(file,{onQuery(sql){
  if(!bumped&&sql.includes('FROM prediction_domain_authority')){bumped=true;sqlite(file,`UPDATE canonical_revision SET revision=2 WHERE kind='film' AND id='film:f1'`);}
 }}),['alpha']);
 assert.equal(bumped,true);
 assert.equal(answer.results[0].reason,'identity_moved');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('alpha','h',1,1,'k','h','{}')`);
 const answer=await readPredictionIdentityObservations(env(file),['alpha']);
 assert.equal(answer.results[0].representative,'alpha');
 assert.equal(answer.results[0].token.facts[0].fingerprint.length,1);
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 sqlite(file,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('alpha',${q(AT)},'k','h','{}')`);
 const answer=await readPredictionIdentityObservations(env(file),['alpha']);
 assert.equal(answer.results[0].representative,'alpha');
 assert.equal(answer.results[0].token.facts[0].lineage.length,1);
}

{
 const file=fileOf();
 film(file,'film:a',[['letterboxd','shared']]);
 film(file,'film:b',[]);
 sqlite(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:b','letterboxd','shared',0,0)`);
 const answer=await readPredictionIdentityObservations(env(file),['shared']);
 assert.equal(answer.results[0].reason,'identity_conflict');
}

{
 const file=fileOf();
 film(file,'film:c',[['letterboxd','cyc']]);
 film(file,'film:a',[]);
 film(file,'film:b',[]);
 sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:c','film:a',${q(AT)}),('film:a','film:b',${q(AT)}),('film:b','film:a',${q(AT)})`);
 const answer=await readPredictionIdentityObservations(env(file),['cyc']);
 assert.equal(answer.results[0].reason,'redirect_cycle');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','kept'],['tmdb','42']]);
 const confirm=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
 sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:f1','retire','kept','42','9','{}',${confirm},'owner_request','{}',${q(AT)})`);
 const seq=sqliteSync(['-bail',file],{input:"SELECT seq FROM tmdb_retirement_decision WHERE request_id='r1'",encoding:'utf8'}).stdout.trim();
 sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,supersedes_seq,payload_json,recorded_at) VALUES ('r2','film:f1','restore','kept','42','9','{}',${confirm},'owner_request',${seq},'{}',${q(AT)})`);
 const answer=await readPredictionIdentityObservations(env(file),['tmdb_42']);
 assert.equal(answer.results[0].status,'ready');
 assert.ok(answer.results[0].authorized.includes('tmdb_42'));
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 const sha=await hash({ok:true});
 pointer(file,'alpha',sha);
 const failing=env(file);
 failing.BUCKET={async get(){throw new Error('unread');}};
 const answer=await readPredictionIdentityObservations(failing,['alpha']);
 assert.equal(answer.results[0].reason,'unproven_body');
}

{
 const answer=await readPredictionIdentityObservations(env(fileOf()),['missing-lid']);
 assert.equal(answer.results[0].status,'defer');
 assert.equal(answer.results[0].token,null);
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha'],['tmdb','42']]);
 const sha=await hash({ok:true});
 pointer(file,'alpha',sha);
 sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('alpha','h',1,1,'k','h','{}')`);
 sqlite(file,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('alpha',${q(AT)},'k','h','{}')`);
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([['enrichment/films/alpha/predictions.json',JSON.stringify({ok:true})]])}),['alpha']);
 assert.equal(answer.results[0].representative,'alpha');
 assert.equal(answer.results[0].facts.get('alpha').pointer,true);
 assert.equal(answer.results[0].token.facts[0].lineage.length,1);
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('alpha','h',1,1,'k','h','{}')`);
 sqlite(file,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('alpha',${q(AT)},'k','h','{}')`);
 const answer=await readPredictionIdentityObservations(env(file),['alpha']);
 assert.equal(answer.results[0].representative,'alpha');
 assert.equal(answer.results[0].facts.get('alpha').fingerprint,true);
}

{
 const file=fileOf();
 film(file,'film:a',[['letterboxd','alpha']]);
 film(file,'film:b',[['letterboxd','beta']]);
 const sha=await hash({ok:true});
 const good=pointer(file,'beta',sha);
 const bad=pointer(file,'alpha','00'.repeat(32));
 sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('alpha','h',1,1,'k','h','{}')`);
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([[good,JSON.stringify({ok:true})],[bad,'{"ok":true}']])}),['alpha','beta']);
 assert.equal(answer.results[0].reason,'unproven_body');
 assert.equal(answer.results[1].status,'ready');
 assert.equal(answer.results[1].representative,'beta');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha'],['tmdb','42']]);
 const sha=await hash({ok:true});
 pointer(file,'alpha',sha);
 sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('tmdb_42','h',1,1,'k','h','{}')`);
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([['enrichment/films/alpha/predictions.json',JSON.stringify({ok:true})]])}),['alpha']);
 assert.equal(answer.results[0].reason,'multi_holder');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','__proto__']]);
 const sha=await hash({ok:true});
 const key=pointer(file,'__proto__',sha);
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([[key,JSON.stringify({ok:true})]])}),['__proto__']);
 assert.equal(answer.results[0].representative,'__proto__');
 assert.equal(answer.results[0].facts.get('__proto__').pointer,true);
}

{
 const file=fileOf();
 const lids=[];
 for(let i=0;i<9;i++)lids.push(['letterboxd','lid'+i]);
 film(file,'film:f1',lids);
 const sha=await hash({ok:true});
 const key=pointer(file,'lid8',sha);
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([[key,JSON.stringify({ok:true})]])}),['lid0']);
 assert.equal(answer.results[0].status,'ready');
 assert.equal(answer.results[0].representative,'lid8');
 assert.equal(answer.results[0].authorized.length,9);
}

{
 const file=fileOf();
 for(let i=0;i<17;i++)film(file,'film:n'+i,[['letterboxd','n'+i]]);
 const answer=await readPredictionIdentityObservations(env(file),Array.from({length:17},(_,i)=>'n'+i));
 assert.equal(answer.results.every(row=>row.status==='ready'&&row.reason==='no_holder'),true);
 assert.ok(answer.evidence.statements<17*12,String(answer.evidence.statements));
}

{
 const file=fileOf();
 film(file,'film:short',[['letterboxd','short']]);
 film(file,'film:other',[]);
 film(file,'film:a',[]);
 film(file,'film:b',[['letterboxd','kept']]);
 film(file,'film:long',[['letterboxd','old']]);
 sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:long','film:a',${q(AT)}),('film:a','film:b',${q(AT)})`);
 let snapshots=0,inserted=false;
 const answer=await readPredictionIdentityObservations(env(file,{onQuery(sql){
  if(!sql.includes('decisions_by_movie'))return;
  snapshots++;
  if(!inserted&&snapshots===2){inserted=true;sqlite(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:other','letterboxd','short',1,1)`);}
 }}),['short','old']);
 assert.equal(answer.results[0].reason,'identity_conflict');
 assert.equal(answer.results[1].filmId,'film:b');
 assert.deepEqual(answer.results[1].authorized,['kept']);
}

{
 const file=fileOf();
 film(file,'film:a',[['letterboxd','alpha']]);
 film(file,'film:b',[['letterboxd','beta']]);
 const sha=await hash({ok:true});
 const key=pointer(file,'beta',sha);
 let inserted=false;
 const base=env(file,{bodies:new Map([[key,JSON.stringify({ok:true})]])});
 const original=base.BUCKET.get;
 base.BUCKET.get=async function(name){
  if(!inserted){inserted=true;sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('alpha','h',1,1,'k','h','{}')`);}
  return original.call(base.BUCKET,name);
 };
 const answer=await readPredictionIdentityObservations(base,['alpha','beta']);
 assert.equal(answer.results[0].reason,'identity_moved');
 assert.equal(answer.results[1].status,'ready');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 const answer=await readPredictionIdentityObservations(env(file,{onQuery(sql){
  if(sql.startsWith('SELECT mode, generation, queue_generation'))sqlite(file,"UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1");
 }}),['alpha']);
 assert.equal(answer.results[0].reason,'identity_moved');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 let held=false;
 const answer=await readPredictionIdentityObservations(env(file,{onQuery(sql){
  if(!held&&sql.startsWith('SELECT mode, generation, queue_generation')){held=true;sqlite(file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");}
 }}),['alpha']);
 // ADR 0162 decision 1: `writes` is the import fence of the r2 mode, not part of the rule that serves a domain. A flip mid-read is neither a hold nor a movement.
 assert.equal(answer.results[0].status,'ready');
 assert.equal(answer.results[0].reason,'no_holder');
}

{
 const raw=env(fileOf());
 const prepare=raw.DB.prepare;
 await readPredictionIdentityObservations(raw,['alpha']);
 assert.equal(raw.DB.prepare,prepare);
 const again=await readPredictionIdentityObservations(raw,['alpha']);
 assert.ok(again.evidence.statements>0);
}

{
 const answer=await readPredictionIdentityObservations(env(fileOf()),[42]);
 assert.equal(answer.results[0].reason,'spelling_invalid');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','zeta'],['tmdb','42']]);
 const sha=await hash({ok:true});
 const key=pointer(file,'zeta',sha);
 const answer=await readPredictionIdentityObservations(env(file,{bodies:new Map([[key,JSON.stringify({ok:true})]])}),['zeta','tmdb_42']);
 assert.equal(answer.results[0].status,'ready');
 assert.equal(answer.results[1].status,'ready');
 assert.equal(answer.results[0].representative,'zeta');
 assert.equal(answer.results[1].representative,'zeta');
}

{
 const file=fileOf();
 for(let i=0;i<16;i++){
  const claims=[['letterboxd','m'+i]];
  for(let c=0;c<4;c++)claims.push(['letterboxd','m'+i+'x'+c]);
  film(file,'film:m'+i,claims);
 }
 const answer=await readPredictionIdentityObservations(env(file),Array.from({length:16},(_,i)=>'m'+i));
 assert.equal(answer.results.every(row=>row.reason==='no_holder'),true,answer.results.map(row=>row.reason).join(','));
}

{
 const file=fileOf();
 const claims=[];
 for(let i=0;i<70;i++)claims.push(['letterboxd','wide'+i]);
 film(file,'film:wide',claims);
 const answer=await readPredictionIdentityObservations(env(file),['wide0']);
 assert.equal(answer.results[0].reason,'identity_fanout');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 let facts=0;
 const answer=await readPredictionIdentityObservations(env(file,{onQuery(sql){
  if(!sql.includes('UNION ALL'))return;
  facts++;
  if(facts===2)sqlite(file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
 }}),['alpha']);
 assert.equal(answer.results[0].status,'ready');
 assert.equal(answer.results[0].reason,'no_holder');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 let facts=0;
 const answer=await readPredictionIdentityObservations(env(file,{onQuery(sql){
  if(!sql.includes('UNION ALL'))return;
  facts++;
  if(facts===2)sqlite(file,"UPDATE canonical_revision SET revision=2 WHERE kind='film' AND id='film:f1'");
 }}),['alpha']);
 assert.equal(answer.results[0].reason,'identity_moved');
}

{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 const base=env(file);
 const prepare=base.DB.prepare.bind(base.DB);
 base.DB.prepare=sql=>{
  const statement=prepare(sql);
  if(!sql.includes('UNION ALL'))return statement;
  return {bind(){return {async all(){return {};}};}};
 };
 const answer=await readPredictionIdentityObservations(base,['alpha']);
 assert.equal(answer.results[0].reason,'facts_unavailable');
 assert.notEqual(answer.results[0].reason,'no_holder');
}

{
 const file=fileOf();
 const bodies=new Map();
 const sha=await hash({ok:true});
 for(let i=0;i<16;i++){
  film(file,'film:p'+i,[['letterboxd','p'+i],['tmdb',String(i+1)]]);
  const key=pointer(file,'p'+i,sha);
  bodies.set(key,JSON.stringify({ok:true}));
  sqlite(file,`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES (${q('p'+i)},'h',1,1,'k','h','{}')`);
  sqlite(file,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES (${q('p'+i)},${q(AT)},'k','h','{}')`);
 }
 const ids=Array.from({length:16},(_,i)=>'p'+i);
 const heapBefore=process.memoryUsage().heapUsed;
 const answer=await readPredictionIdentityObservations(env(file,{bodies}),ids);
 const heapBytes=process.memoryUsage().heapUsed-heapBefore;
 const solo=await readPredictionIdentityObservations(env(file,{bodies}),['p0']);
 assert.equal(answer.results.every((row,index)=>row.status==='ready'&&row.representative==='p'+index),true,answer.results.map(row=>row.reason).join(','));
 assert.equal(answer.evidence.r2Reads,16);
 assert.ok(answer.evidence.statements<solo.evidence.statements*16);
 console.log(JSON.stringify({fixture:'16 films, pointer+fingerprint+lineage, verified body',statements:answer.evidence.statements,r2Reads:answer.evidence.r2Reads,ms:answer.evidence.ms,heapBytes,soloStatements:solo.evidence.statements}));
}

{
 const source=fs.readFileSync('src/prediction-identity-reader.js','utf8');
 assert.ok(!/\b(INSERT|UPDATE|DELETE|REPLACE)\s/i.test(source));
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('prediction-identity-reader'));
 assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('prediction-identity-reader'));
}


// Production-shaped marker (ADR 0162 decision 1): mode d1 with writes held is the normal state after activation and reads as ready, with the value carried on the token.
{
 const file=fileOf();
 film(file,'film:f1',[['letterboxd','alpha']]);
 sqlite(file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
 const answer=await readPredictionIdentityObservations(env(file),['alpha']);
 assert.equal(answer.results[0].status,'ready');
 assert.equal(answer.results[0].reason,'no_holder');
 assert.equal(answer.results[0].token.writes,'held');
 // A marker that is not d1 still defers, held or open.
 sqlite(file,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");
 const notD1=await readPredictionIdentityObservations(env(file),['alpha']);
 assert.equal(notD1.results[0].status,'defer');
 assert.equal(notD1.results[0].reason,'facts_unavailable');
}
console.log('prediction-identity-reader: ok');
