// ADR 0255 (Accepted, option A) / AIR-930: the dormant `historical_inferred_v1` planner, writer and correction (src/historical-inferred-claim.js) on the real migration chain over the sqlite3-CLI D1 stand-in.
// SYNTHETIC ids only. No Worker, R2, D1 or Cloudflare access.
// Support module (not a test) of the AIR-930 historical inferred claim suite: the real migration chain applied once to a pristine sqlite file and copied per database. A verified runner root (IPTV_TEST_RUN_ROOT is a real iptv-run-* directory and is TMPDIR) shares that file with the other files of the same run. A direct invocation keeps it in this process's private directory, which is removed on exit. The published file is never opened for writes; owner-review initialization is applied to each private copy.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import crypto from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import * as V from '../src/claim-ledger-veto.js';
import {fenced} from '../src/canonical-mutations.js';
import {sqliteSync} from './sqlite-session.mjs';
import * as H from '../src/historical-inferred-claim.js';
import {readYearWitness} from '../src/historical-inferred-ledger.js';
import * as R from '../scripts/historical-inferred-runner.mjs';
import {readAcceptedPairDecision,readHistoricalPairState} from '../src/claim-ledger-veto.js';
import {database as dbOf} from '../src/film-person-authority.js';


const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-hist-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
function migrationNames(maxVersion){
 return fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&& (maxVersion==null||Number(name.slice(0,4))<=maxVersion)).sort();
}
const SQLITE_MAGIC=Buffer.from('SQLite format 3\0');
const templateAccounting={builds:0,hits:0,copies:0};
// The runner owns this directory and deletes it. A mismatched or unset root is not a cache.
function verifiedSharedRoot(){
 const run=process.env.IPTV_TEST_RUN_ROOT,tmp=process.env.TMPDIR;
 if(!run||!tmp)return null;
 let real,tmpReal;
 try{real=fs.realpathSync(run);tmpReal=fs.realpathSync(tmp);}catch{return null;}
 if(real!==tmpReal||!path.basename(real).startsWith('iptv-run-'))return null;
 try{if(!fs.statSync(real).isDirectory())return null;}catch{return null;}
 return real;
}
function templateDir(){
 const dir=path.join(verifiedSharedRoot()||root,'hist-templates');
 fs.mkdirSync(dir,{recursive:true});
 return dir;
}
function publishedOk(file){
 const named=Number(path.basename(file).split('-').pop().replace(/\.sqlite$/,''));
 let fd;
 try{
  const stat=fs.statSync(file);
  if(!stat.isFile()||!Number.isFinite(named)||stat.size!==named||stat.size<SQLITE_MAGIC.length)return false;
  fd=fs.openSync(file,'r');
  const header=Buffer.alloc(SQLITE_MAGIC.length);
  return fs.readSync(fd,header,0,header.length,0)===header.length&&header.equals(SQLITE_MAGIC);
 }catch{return false;}
 finally{if(fd!=null)fs.closeSync(fd);}
}
// Pristine migrations only. `dir` is the run cache or this process's private directory. A published file is copied, never opened for SQL.
function publishChain(label,sql,dir){
 fs.mkdirSync(dir,{recursive:true});
 const digest=crypto.createHash('sha256').update(label).update('\0').update(sql).digest('hex').slice(0,20);
 const prefix=digest;
 for(const name of fs.readdirSync(dir)){
  if(!name.startsWith(prefix+'-')||!name.endsWith('.sqlite'))continue;
  const file=path.join(dir,name);
  if(publishedOk(file)){templateAccounting.hits++;return file;}
 }
 const tmp=path.join(dir,prefix+'.'+process.pid+'.'+crypto.randomBytes(4).toString('hex')+'.building');
 try{
  const built=sqlite(tmp,sql);
  if(built.status!==0)throw new Error(built.stderr||'migration failed');
  const size=fs.statSync(tmp).size;
  const final=path.join(dir,prefix+'-'+size+'.sqlite');
  try{fs.linkSync(tmp,final);}catch(error){if(error.code!=='EEXIST')throw error;}
  if(!publishedOk(final))throw new Error('published template is not a complete database');
  templateAccounting.builds++;
  return final;
 }finally{fs.rmSync(tmp,{force:true});}
}
function migratedTemplate(maxVersion){
 const names=migrationNames(maxVersion);
 const sql=names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
 return publishChain((maxVersion==null?'head':'v'+maxVersion)+'\0'+names.join('\0'),sql,templateDir());
}
const template=migratedTemplate(null);
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
let n=0;
function database(stage='open'){
 const file=path.join(root,'c-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 templateAccounting.copies++;
 assert.equal(sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1").status,0);
 if(['prepared','open','held'].includes(stage))assert.equal(sqlite(file,VERIFY).status,0);
 if(['prepared','open','held'].includes(stage))assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 if(stage==='open'||stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 if(stage==='open')assert.equal(sqlite(file,BASELINE).status,0);
 if(stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1").status,0);
 return file;
}
// EVERY database access of this file runs at D1's real expression-depth limit (review P1.4): the sqlite3 CLI allows 1000, D1 refuses a tree deeper than 100.
const envOf=(file,options)=>({DB:d1Standin(file,{exprDepth:100,...options})});
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const T='2026-12-12T10:00:00.000Z',U='2026-11-01T00:00:00.000Z';
const FID=k=>'film:tmdb:'+k;
const seedFilm=(file,k,{title='Kept Title',year=2001,ids=null}={})=>{
 const claims=ids||[['tmdb',String(k),1,0]];
 assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+FID(k)+"',2,'tmdb:"+k+"',"+q(title)+",'"+U+"');"+claims.map(([s,v,t,c])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID(k)+"','"+s+"','"+v+"',"+t+","+c+",NULL);").join('')+(year==null?'':"INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('"+FID(k)+"',1,"+year+",'[]','{}','"+U+"');")).status,0,sqlite(file,'SELECT 1').stderr);
};
let seq=0;
const evidenceSql=({key,film=FID(1),lid='L1',tmdb='1',polarity,route,method,root:r='r',scope=null,scopeKey=null,order=null})=>
 "INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES ("+[q(key),q(film),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(tmdb),q(polarity),q(route),q(method),q(sha(r)),q(scope),q(scopeKey),'NULL',q(U),"'live'",q('req-'+key),q(U),order==null?'NULL':order].join(',')+")";
const legacyRestrict=(file,{lid='AAA1',tmdb='1',tag='x'}={})=>{const r=sqlite(file,evidenceSql({key:sha('legacy'+tag+lid+tmdb),lid,tmdb,polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',root:'legacy'+tag}));assert.equal(r.status,0,r.stderr);};

const REQ={event:'cohort:test',now:()=>T};
const ext=(file,k)=>rows(file,"SELECT * FROM film_external_id WHERE film_id='"+FID(k)+"'");
const SRC_REF=sha('export-archive');
const BASIS=H.COHORT_MARK_BASIS;
const ENTRY=(k=1,over={})=>({letterboxd:'L'+k,tmdb:String(k),kind:'inferred',basis:BASIS,sourceRef:SRC_REF,recordRef:'lb-L'+k,...over});
const putDoc=(file,key,value)=>{const text=JSON.stringify(value),tag=sha(text);assert.equal(sqlite(file,"DELETE FROM ratings_document WHERE key="+q(key)+";INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ("+q(key)+",0,"+q(text)+",'"+tag+"','"+U+"')").status,0);};
const getDoc=(file,key)=>{const r=rows(file,"SELECT body FROM ratings_document WHERE key="+q(key));return r.length?JSON.parse(r[0].body):null;};
// The retained Ratings side of one inferred pair: the link index (both aliases to ONE record key) and the fact record carrying the persisted `inferredPairs` mark (or `identity`).
const seedRetained=(file,k,{key='lb-L'+k,mark='pairs',sourceRef=SRC_REF,basis=BASIS,extraPairs=[],links=null}={})=>{
 const index=getDoc(file,'letterboxd/facts/links.json')||{};
 index['letterboxd:L'+k]=key;index['tmdb:'+k]=key;
 putDoc(file,'letterboxd/facts/links.json',index);
 const record={schemaVersion:1,factKey:key,links:links||{letterboxd:'L'+k,tmdb:String(k)},redirectTo:null,migrating:null};
 if(mark==='identity')record.identity={kind:'inferred',basis,sourceRef};
 if(mark==='pairs')record.inferredPairs=[{kind:'inferred',basis,sourceRef,letterboxd:'L'+k,tmdb:String(k)},...extraPairs];
 putDoc(file,'letterboxd/facts/films/'+key+'.json',record);
};
const FROZEN='2026-11-18T00:00:00.000Z';
const freezeOf=async(entries,frozenAt=FROZEN)=>{
 const sealed=await H.sealFreeze({schemaVersion:1,frozenAt,entries});assert.equal(sealed.ok,true,JSON.stringify(sealed));
 return {freeze:sealed.freeze,pin:{freezeDigest:sealed.freeze.digest,frozenAt,ruleDigest:await H.ruleDigest()}};
};
// A world: Films 1..count (tmdb claim, stored title/year), the legacy inference-only restriction, the retained Ratings pair. `n`: the number of pairs.
function databaseThrough(version){
 const file=path.join(root,'thru-'+version+'-'+(n++)+'.sqlite');
 const chain=migrationNames(version);
 assert.equal(chain.length,version,'the fixture is the real chain through '+version);
 fs.copyFileSync(migratedTemplate(version),file);
 templateAccounting.copies++;
 assert.equal(sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,VERIFY).status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 assert.equal(sqlite(file,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1").status,0);
 return file;
}
const worldThrough=(version,count=1,over={})=>{
 const file=databaseThrough(version);
 for(let k=1;k<=count;k++){seedFilm(file,k,{title:'Title '+k,year:2000+k,...(over.film||{})});legacyRestrict(file,{lid:'L'+k,tmdb:String(k)});seedRetained(file,k,over.retained||{});}
 return file;
};
const world=(count=1,over={})=>{
 const file=database();
 for(let k=1;k<=count;k++){seedFilm(file,k,{title:'Title '+k,year:2000+k,...(over.film||{})});legacyRestrict(file,{lid:'L'+k,tmdb:String(k)});seedRetained(file,k,over.retained||{});}
 return file;
};
const plan=async(file,k=1,over={})=>{
 const {freeze,pin}=over.fp||await freezeOf([ENTRY(k,over.entry||{})]);
 return {result:await H.planHistoricalInferredClaim(envOf(file),{pair:{letterboxd:'L'+k,tmdb:String(k)},freeze,pin,candidates:over.candidates}),freeze,pin};
};
const apply=async(file,k=1,over={})=>{
 const fp=over.fp||await freezeOf([ENTRY(k,over.entry||{})]);
 const env=over.env||envOf(file,over.standin);
 return H.applyHistoricalInferredClaim(env,{...REQ,pair:{letterboxd:'L'+k,tmdb:String(k)},freeze:fp.freeze,pin:fp.pin,candidates:over.candidates,expect:over.expect,approvedPins:over.approvedPins,noReplay:over.noReplay});
};
const claims=(file,k=1)=>ext(file,k).filter(x=>x.scheme==='letterboxd');
const histRows=file=>Number(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE source_scope='historical_inferred_v1'"));
const completeIndex=(ids,file)=>async({year})=>({complete:true,ids,witness:await readYearWitness(dbOf(envOf(file)),year)});
const authorityOf=file=>({filmPersonGeneration:Number(one(file,'SELECT generation FROM film_person_authority WHERE id=1')),schemaVersion:Number(one(file,'SELECT version FROM schema_contract WHERE id=1')),ownerReviewGeneration:Number(one(file,'SELECT generation FROM owner_review_authority WHERE id=1')),ownerReviewWrites:String(one(file,'SELECT writes FROM owner_review_authority WHERE id=1'))});
const receipts=file=>Number(one(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE origin='historical_inferred_claim' AND state='applied'"));
const snapshot=file=>JSON.stringify([ext(file,1),histRows(file),receipts(file)]);
const hookAfterPlan=(file,mutateSql,{times=1}={})=>{
 // The stand-in runs the batch after the planner's reads: a statement executed on the FIRST batch() call models a late movement between plan and commit.
 const standin=d1Standin(file,{exprDepth:100});let fired=0;
 const wrapped={prepare:s=>standin.prepare(s),batch:async list=>{if(fired<times&&list.length>3){fired++;{const m=sqlite(file,mutateSql);assert.equal(m.status,0,String(m.stderr)+mutateSql.slice(0,120));}}return standin.batch(list);},exec:(...a)=>standin.exec?.(...a)};
 return {DB:wrapped};
};

const memProgress=()=>{let rec=null;return {load:async()=>rec&&structuredClone(rec),save:async r=>{rec=structuredClone(r);},peek:()=>rec};};
const CORR={...REQ,lid:'L1',tmdb:'1',filmId:FID(1),correctionRef:'owner-approved-1'};
const correct=(file,key,over={})=>H.correctHistoricalInferredClaim(over.env||envOf(file),{...CORR,evidenceKey:key,...over.args});
const writeOne=async file=>{const w=await apply(file);assert.equal(w.state,'written',JSON.stringify(w));return w;};

const childScript=path.join(root,'template-child.mjs');
fs.writeFileSync(childScript,'import {templateAccounting,database} from '+JSON.stringify(pathToFileURL(path.resolve('tests/historical-inferred-claim-support.mjs')).href)+';\ndatabase();\nconsole.log(JSON.stringify(templateAccounting));\n');
function runChild(env){
 return new Promise(resolve=>{
  const child=spawn(process.execPath,[childScript],{env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.on('data',chunk=>{stdout+=chunk;});
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.on('close',status=>resolve({status,stdout,stderr}));
 });
}
// Two private copies, a later copy, a prefix chain, a failed build, a mismatched root, and two processes publishing into one runner root.
async function assertTemplateContract(){
 const before=fs.readFileSync(template);
 const a=database(),b=database();
 assert.equal(sqlite(a,'CREATE TABLE template_probe(id INTEGER)').status,0);
 assert.equal(Number(one(b,"SELECT COUNT(*) FROM sqlite_master WHERE name='template_probe'")),0);
 const again=database();
 assert.equal(Number(one(again,"SELECT COUNT(*) FROM sqlite_master WHERE name='template_probe'")),0);
 assert.ok(fs.readFileSync(template).equals(before));
 const headVersion=Number(one(a,'SELECT version FROM schema_contract WHERE id=1'));
 const prefix=databaseThrough(73);
 assert.equal(Number(one(prefix,'SELECT version FROM schema_contract WHERE id=1')),73);
 assert.ok(headVersion>73);
 const failDir=path.join(root,'fail-cache');
 assert.throws(()=>publishChain('bad','NOT SQL;',failDir));
 assert.deepEqual(fs.readdirSync(failDir).filter(name=>name.endsWith('.sqlite')||name.endsWith('.building')),[]);
 const fake=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
 const direct=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-hist-direct-'));
 const mismatched=await runChild({IPTV_TEST_RUN_ROOT:fake,TMPDIR:direct});
 assert.equal(mismatched.status,0,mismatched.stderr);
 assert.equal(fs.existsSync(path.join(fake,'hist-templates')),false);
 const shared=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
 const warmFirst=await runChild({IPTV_TEST_RUN_ROOT:shared,TMPDIR:shared});
 const warmSecond=await runChild({IPTV_TEST_RUN_ROOT:shared,TMPDIR:shared});
 assert.equal(warmFirst.status,0,warmFirst.stderr);
 assert.equal(warmSecond.status,0,warmSecond.stderr);
 const first=JSON.parse(warmFirst.stdout.trim().split('\n').pop());
 const second=JSON.parse(warmSecond.stdout.trim().split('\n').pop());
 assert.equal(first.builds,1);assert.equal(first.hits,0);
 assert.equal(second.builds,0);assert.equal(second.hits,1);
 const cold=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-run-'));
 const [left,right]=await Promise.all([runChild({IPTV_TEST_RUN_ROOT:cold,TMPDIR:cold}),runChild({IPTV_TEST_RUN_ROOT:cold,TMPDIR:cold})]);
 assert.equal(left.status,0,left.stderr);
 assert.equal(right.status,0,right.stderr);
 const published=fs.readdirSync(path.join(cold,'hist-templates'));
 assert.equal(published.filter(name=>name.endsWith('.sqlite')).length,1);
 assert.equal(published.filter(name=>name.endsWith('.building')).length,0);
 fs.rmSync(fake,{recursive:true,force:true});
 fs.rmSync(direct,{recursive:true,force:true});
 fs.rmSync(shared,{recursive:true,force:true});
 fs.rmSync(cold,{recursive:true,force:true});
 console.log('template-contract shared-builds='+first.builds+' shared-hits='+second.hits+' concurrent-published=1');
}

export {U,root,sqlite,rows,one,template,templateAccounting,VERIFY,EMPTY,BASELINE,database,databaseThrough,envOf,q,sha,T,FID,seedFilm,evidenceSql,legacyRestrict,REQ,ext,SRC_REF,BASIS,ENTRY,putDoc,getDoc,seedRetained,FROZEN,freezeOf,world,worldThrough,plan,apply,claims,histRows,completeIndex,authorityOf,receipts,snapshot,hookAfterPlan,memProgress,CORR,correct,writeOne,assertTemplateContract};
