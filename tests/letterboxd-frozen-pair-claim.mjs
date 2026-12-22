// AIR-996 (ADR 0274): the one-off operator of the nine frozen-index pairs (scripts/letterboxd-frozen-pair-claim.mjs). Offline only: a scratch sqlite database built from the real migration chain, SYNTHETIC ids, the real writer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {markerSql} from './personal-facts-support.mjs';
import {run,main,digestOf,proveFrozenPair,COHORT_DIGEST} from '../scripts/letterboxd-frozen-pair-claim.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-hist-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const U='2026-11-01T00:00:00.000Z';
const FID=k=>'film:tmdb:'+k;
const template=path.join(root,'template.sqlite');
sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const putDoc=(file,key,value)=>{const text=JSON.stringify(value),tag=crypto.createHash('sha256').update(text).digest('hex');sqlite(file,'DELETE FROM ratings_document WHERE key='+q(key)+';INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('+q(key)+',0,'+q(text)+','+q(tag)+','+q(U)+')');};
const getDoc=(file,key)=>{const r=rows(file,'SELECT body FROM ratings_document WHERE key='+q(key));return r.length?JSON.parse(r[0].body):null;};
const LIDS=['H001','H002','H003','H004'];
let counter=0;
// A database whose pairs (H00k, movie k) are each provable: a canonical Film that owns the movie, the authoritative Ratings link and the projection.
function world(pairs=LIDS.length){
 const file=path.join(root,'w-'+(counter++)+'.sqlite');
 fs.copyFileSync(template,file);
 sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+BASELINE+"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;UPDATE owner_review_authority SET mode='d1' WHERE id=1;");
 for(let k=1;k<=pairs;k++){
  const lid=LIDS[k-1],key='tmdb-'+k;
  sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+FID(k)+"',2,'tmdb:"+k+"','Kept Title','"+U+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(k)+"','tmdb','"+k+"',1,0,NULL);");
  sqlite(file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ("+q(lid)+","+q(key)+",NULL,NULL,1,0,'"+U+"');INSERT OR IGNORE INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_"+k+"',"+q(key)+",NULL,NULL,1,0,'"+U+"');");
  const index=getDoc(file,'letterboxd/facts/links.json')||{};
  index['letterboxd:'+lid]=key;index['tmdb:'+k]=key;
  putDoc(file,'letterboxd/facts/links.json',index);
  putDoc(file,'letterboxd/facts/films/'+key+'.json',{schemaVersion:1,factKey:key,links:{letterboxd:lid,tmdb:String(k)},redirectTo:null,migrating:null});
 }
 return file;
}
const PAIRS=LIDS.map((lid,i)=>({lid,tmdb:String(i+1)}));
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const dump=file=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30}).stdout);
const trusted=file=>rows(file,"SELECT film_id,value,trusted,conflicting,provenance_json FROM film_external_id WHERE scheme='letterboxd' ORDER BY value");
const receipts=file=>rows(file,"SELECT request_id,state,target_id,applied_revision FROM canonical_write_receipt WHERE origin='letterboxd_claim' ORDER BY target_id");
const NO_NAMES=text=>!/H00\d|tmdb:\d|film:tmdb/.test(text);

const flipped=()=>{const file=world();sqlite(file,markerSql('A'));return file;};
const digest=digestOf(PAIRS),options={digest,requestId:'air996-test-0001'};
const count=file=>trusted(file).length;

// The shipped cohort is pinned: any other list is refused before a read.
{
 const file=flipped(),out=await run(envOf(file),PAIRS,{apply:true,requestId:'air996-test-0001'});
 assert.equal(out.reason,'cohort_digest_mismatch');assert.equal(count(file),0);
 assert.match(COHORT_DIGEST,/^[a-f0-9]{64}$/);
}
// dry_run writes nothing; apply writes one claim per pair with its provenance and receipt; a repeat writes nothing.
{
 const file=flipped(),before=dump(file);
 const dry=await run(envOf(file),PAIRS,options);
 assert.equal(dry.decision,'eligible');assert.equal(dump(file),before,'dry_run is read only');
 assert.ok(NO_NAMES(JSON.stringify(dry)));
 const out=await run(envOf(file),PAIRS,{...options,apply:true});
 assert.deepEqual([out.outcome,out.written],['complete',PAIRS.length]);
 assert.deepEqual(trusted(file).map(row=>[row.value,row.film_id,row.trusted,row.conflicting]),PAIRS.map(pair=>[pair.lid,FID(pair.tmdb),1,0]));
 assert.deepEqual(JSON.parse(trusted(file)[0].provenance_json),{source:'frozen_index_pair_v1',tmdb:'1',adr:'0274'});
 assert.equal(receipts(file).filter(row=>row.state==='applied').length,PAIRS.length);
 const again=await run(envOf(file),PAIRS,{...options,apply:true,requestId:'air996-test-0002'});
 assert.deepEqual([again.outcome,again.written,again.already],['complete',0,PAIRS.length]);
}
// Every refusal writes nothing.
const drop=(file,change)=>{const index=getDoc(file,'letterboxd/facts/links.json');change(index);putDoc(file,'letterboxd/facts/links.json',index);};
const record=extra=>({schemaVersion:1,factKey:'tmdb-2',links:{letterboxd:'H002',tmdb:'2'},redirectTo:null,migrating:null,...extra});
const refusals={
 link_inferred:file=>putDoc(file,'letterboxd/facts/films/tmdb-2.json',record({inferredPairs:[{letterboxd:'H002',tmdb:'2',kind:'inferred'}]})),
 stage_a_not_open:file=>sqlite(file,"UPDATE personal_stage SET state='held' WHERE stage='A'"),
 pair_not_in_index:file=>drop(file,index=>{delete index['letterboxd:H002'];}),
 index_pair_ambiguous:file=>drop(file,index=>{index['letterboxd:H999']='tmdb-2';}),
 record_disagrees:file=>putDoc(file,'letterboxd/facts/films/tmdb-2.json',{schemaVersion:1,factKey:'tmdb-2',links:{tmdb:'2'}}),
 lid_claimed_elsewhere:file=>sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(1)+"','letterboxd','H002',1,0,'{}')"),
};
for(const [reason,break_] of Object.entries(refusals)){
 const file=flipped();
 try{break_(file);}catch(error){throw new Error(reason+': '+error.message);}
 const before=count(file),proof=await proveFrozenPair(envOf(file),PAIRS[1]);
 assert.equal(proof.reason,reason);
 const out=await run(envOf(file),PAIRS,{...options,apply:true});
 assert.equal(out.outcome,'refused',reason);assert.equal(count(file),before,reason);
}
// The proof's conditions are asserted again inside the write batch: an index that moves after the proof writes nothing.
{
 const file=flipped(),env=envOf(file),inner=env.DB;let moved=false;
 env.DB=new Proxy(inner,{get(target,name){
  if(name!=='batch')return typeof target[name]==='function'?target[name].bind(target):target[name];
  return async statements=>{if(!moved){moved=true;drop(file,index=>{index['letterboxd:H999']='lb-H999';});}return target.batch(statements);};
 }});
 const out=await run(env,PAIRS,{...options,apply:true}).catch(error=>({outcome:'threw',written:0,error:error.code}));
 assert.ok(moved);assert.notEqual(out.outcome,'complete');assert.equal(count(file),0,'the moved index refused the batch');
}
// The command line: whatever reached the database is never exit 3, and the output names no id.
{
 const call=async(file,state,args=['--apply','--confirm-go','--request-id','air996-test-0003'],env=envOf(file))=>{
  const lines=[];
  const code=await main({argv:['node','op','--allowlist','x',...args],env:{},digest,print:text=>lines.push(text),readFile:()=>JSON.stringify({eligible:PAIRS}),
   openBinding:async()=>({binding:env.DB,ctx:{writeState:state}})});
  assert.ok(NO_NAMES(lines.join('')),lines.join(''));
  return [code,JSON.parse(lines.join(''))];
 };
 assert.equal((await call(flipped(),'none',[]))[0],0,'dry run');
 assert.equal((await call(flipped(),'none',['--apply']))[0],2,'apply without confirmation');
 assert.equal((await call(flipped(),'committed'))[0],0);
 const held=flipped();sqlite(held,"UPDATE personal_stage SET state='held' WHERE stage='A'");
 assert.equal((await call(held,'none'))[0],3,'refused before a write');
 // The stage is held right after the first claim batch committed: the readback cannot prove it, and the answer is not "nothing written".
 const file=flipped(),env=envOf(file),inner=env.DB;let fired=false;
 env.DB=new Proxy(inner,{get(target,name){
  if(name!=='batch')return typeof target[name]==='function'?target[name].bind(target):target[name];
  return async statements=>{const out=await target.batch(statements);if(!fired&&count(file)){fired=true;sqlite(file,"UPDATE personal_stage SET state='held' WHERE stage='A'");}return out;};
 }});
 const [code,out]=await call(file,'committed',undefined,env);
 assert.ok(fired);assert.deepEqual([code,out.outcome,out.written],[4,'partial',0]);assert.equal(count(file),1);
}
console.log('letterboxd frozen pair claim: ok');
