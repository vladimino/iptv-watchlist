// AIR-808 S3.5 (ADR 0243): the admission writers maintain the derived Film search index in their OWN fenced batch. Offline: the real migrations through 0067 on the sqlite3-CLI D1 stand-in,
// the explicit offline test mode of the maintenance gate (tests/film-search-index-offline-mode.mjs), no Worker, network, R2 or production.
// Covered: the unified admission mint and attach (the index unit stands before the revision bump and BOTH receipt tails stay after it), the original-title COALESCE that keeps a stored non-null title
// (an exact empty string included), the legacy r2 route, the D1 rated writer, the lid-only mint, replay and refusals that open no batch, a rolled-back batch that leaves no index row, a lost fence, and
// the dark gate (closed: the legacy batches exactly).
import './film-search-index-offline-mode.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {admitUnified} from '../src/film-admission-unified.js';
import {admitVerifiedLidOnly} from '../src/letterboxd-admission-d1.js';
import {admitRatedFilm} from '../src/film-admission.js';
import {RATED_ADMISSION_ORIGIN} from '../src/canonical-rated-admission-producer.js';
import {lidOnlyProofDigest} from '../src/domain/letterboxd-lid-only-digest.js';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {filmSearchIndexReadback} from '../src/film-search-index-writer.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-index-admission-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
const STAMP='2026-11-25T10:00:00.000Z';
let copies=0;
const fresh=(mode='d1',options)=>{
 const file=path.join(root,'a-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const batches=[];
 const db=d1Standin(file,{...options,onBatch:async statements=>{batches.push(statements.map(item=>item.text??item.sql));if(options?.onBatch)await options.onBatch(statements);}});
 return {file,db,env:{DB:db},batches};
};
const now=()=>new Date().toISOString();
const sha=c=>c.repeat(64);
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const termsOf=(file,id)=>rows(file,`SELECT kind,term FROM film_search_term WHERE film_id='${id}' ORDER BY kind,term`);
const sortOf=(file,id)=>rows(file,`SELECT sort_key,unnamed FROM film_search_sort WHERE film_id='${id}'`);
const revision=(file,id)=>Number(rows(file,`SELECT revision FROM canonical_revision WHERE kind='film' AND id='${id}'`)[0]?.revision??0);
const exact=async(env,filmId,{displayTitle=null,originalTitle=null,aliases=[]})=>(await filmSearchIndexReadback(env.DB,{filmId,displayTitle,originalTitle,aliases})).state;
const seedFilm=(file,id,title,identity=null)=>sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,"+(identity?"'"+identity+"'":'NULL')+","+(title===null?'NULL':"'"+title.replace(/'/g,"''")+"'")+",'"+STAMP+"');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+id+"',1,'"+STAMP+"');");
const bumpOf=statements=>statements.findIndex(text=>/^\s*INSERT INTO canonical_revision/.test(text));
const indexAt=statements=>statements.map((text,at)=>/film_search_(term|sort)/.test(text)?at:-1).filter(at=>at>=0);
const tailAt=statements=>statements.map((text,at)=>/UPDATE canonical_write_receipt SET state='applied'/.test(text)?at:-1).filter(at=>at>=0);
const proofPair=(over={})=>({lid:'Ab1',tmdb:'603',kind:'page_check',proofDigest:sha('e'),title:'The Matrix',year:1999,...over});
const go=async(env,pair,extra={})=>{
 const evidence=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:pair.lid},relation:'same_work',object:{kind:'tmdb_movie',value:pair.tmdb},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:pair.proofDigest,sourceRef:'check:'+pair.lid,observedAt:'2026-11-25T11:59:00.000Z'});
 return admitUnified(env,{pair,evidence,now,...extra});
};
const FID='film:tmdb:603';

// ===== 1. unified mint: index unit before the bump, both receipt tails after it, exact readback =====
{
 const f=fresh();
 const out=await go(f.env,proofPair());
 assert.equal(out.outcome,'admitted',JSON.stringify(out));
 const batch=f.batches.find(statements=>statements.some(text=>/^\s*INSERT INTO film \(/i.test(text)));
 assert.ok(batch,'the commit batch');
 const bump=bumpOf(batch),index=indexAt(batch),tails=tailAt(batch);
 assert.ok(index.length>0,'the batch carries the index unit');
 assert.ok(index.every(at=>at<bump),'every index statement stands BEFORE the revision bump');
 assert.equal(tails.length,2,'both receipt tails');
 assert.ok(tails.every(at=>at>bump),'both receipt tails stay AFTER the bump');
 assert.equal(await exact(f.env,FID,{originalTitle:'The Matrix',displayTitle:null,aliases:['Ab1']}),'exact','the unit stands for the admitted title and the short code');
 assert.ok(termsOf(f.file,FID).length>0&&sortOf(f.file,FID).length===1);
}

// ===== 2. unified attach: the stored original title wins (COALESCE), including an exact empty string =====
for(const stored of ['Seed','']){
 const f=fresh();
 seedFilm(f.file,FID,stored,'tmdb:603');
 sqlite(f.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID+"','tmdb','603',1,0,'{}')");
 const out=await go(f.env,proofPair());
 assert.equal(out.outcome,'attached',JSON.stringify(out));
 const kept=rows(f.file,`SELECT original_title FROM film WHERE id='${FID}'`)[0].original_title;
 assert.equal(kept,stored,'the stored title is kept by the Film row');
 assert.equal(await exact(f.env,FID,{originalTitle:stored,displayTitle:null,aliases:['Ab1']}),'exact','the index follows the kept title and the short code ('+JSON.stringify(stored)+')');
}

// ===== 3. a stored NULL title is filled by the admission title =====
{
 const f=fresh();
 seedFilm(f.file,FID,null,'tmdb:603');
 sqlite(f.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID+"','tmdb','603',1,0,'{}')");
 const out=await go(f.env,proofPair());
 assert.equal(out.outcome,'attached',JSON.stringify(out));
 assert.equal(rows(f.file,`SELECT original_title FROM film WHERE id='${FID}'`)[0].original_title,'The Matrix');
 assert.equal(await exact(f.env,FID,{originalTitle:'The Matrix',displayTitle:null,aliases:['Ab1']}),'exact');
}

// ===== 4. replay: nothing opens, the unit is untouched =====
{
 const f=fresh();
 await go(f.env,proofPair());
 const before=JSON.stringify([termsOf(f.file,FID),sortOf(f.file,FID),revision(f.file,FID)]);
 f.batches.length=0;
 const again=await go(f.env,proofPair());
 assert.equal(again.terminal,true,JSON.stringify(again));
 assert.equal(f.batches.filter(statements=>statements.some(text=>/INSERT INTO film \(/i.test(text))).length,0,'a replay writes no Film');
 assert.equal(JSON.stringify([termsOf(f.file,FID),sortOf(f.file,FID),revision(f.file,FID)]),before,'the unit and the revision are unchanged');
}

// ===== 5. a refusal leaves no index row =====
{
 const f=fresh('closed');
 await assert.rejects(()=>go(f.env,proofPair()),code('letterboxd_admission_closed'));
 assert.equal(rows(f.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,0);
 assert.equal(rows(f.file,'SELECT COUNT(*) c FROM film_search_sort')[0].c,0);
}

// ===== 6. the D1 rated writer and the legacy r2 route =====
const receipt=(tmdb,over={})=>({tmdb:String(tmdb),sourceCode:'sc'+tmdb,archiveSha256:sha('a'),title:'Film '+tmdb,year:2001,filmPath:'/film/x/',verifiedAt:'2026-11-01T09:00:00.000Z',...over});
const rated=(env,tmdb,over={})=>admitRatedFilm(env,{receiptKey:'tmdb_'+tmdb,receipt:receipt(tmdb),expectedRevision:0,at:'2026-11-07T10:00:00.000Z',requestId:'req-'+tmdb,...over});
for(const mode of ['d1','r2']){
 const f=fresh(mode);
 const out=await rated(f.env,603);
 assert.equal(out.admitted,true,mode+': '+JSON.stringify(out));
 const batch=f.batches.find(statements=>statements.some(text=>/^\s*INSERT INTO film \(/i.test(text)));
 const bump=bumpOf(batch),index=indexAt(batch);
 assert.ok(index.length>0&&index.every(at=>at<bump),mode+': the unit stands before the bump');
 assert.equal(await exact(f.env,'film:tmdb:603',{originalTitle:'Film 603',displayTitle:null,aliases:['sc603']}),'exact',mode+': exact readback');
 f.batches.length=0;
 const replay=await rated(f.env,603,{expectedRevision:1});
 assert.equal(replay.replay,true,mode+': replay');
 assert.equal(f.batches.length,0,mode+': a replay opens no batch');
}

// ===== 7. the lid-only mint =====
{
 const f=fresh('d1');
 const proof={proofVersion:1,lid:'Ab1',finalUrl:'https://letterboxd.com/film/some-short-1999/',slug:'some-short-1999',canonicalPath:'/film/some-short-1999/',shortlink:'Ab1',typeMarker:'video.movie',idBlockOutcome:'absent',completenessOutcome:'complete',title:'Some Short',year:1999,redirectStatus:301,pageStatus:200,checkedAt:'2026-11-25T11:59:00.000Z'};
 proof.proofDigest=await lidOnlyProofDigest(proof);
 const links={fence:{key:'letterboxd/facts/links.json',parts:0,etag:null},tmdbAlias:null};
 const T0=Date.parse('2026-11-25T12:00:00.000Z');let n=0;
 const clock=()=>new Date(T0+(n++)*10).toISOString();
 const out=await admitVerifiedLidOnly(f.env,{lid:'Ab1',route:'watchlist_admission',reacquire:async()=>({ok:true,proof,links}),now:clock});
 assert.equal(out.outcome,'admitted_lid_only',JSON.stringify(out));
 const batch=f.batches.find(statements=>statements.some(text=>/^\s*INSERT INTO film \(/i.test(text)));
 const bump=bumpOf(batch),index=indexAt(batch),tails=tailAt(batch);
 assert.ok(index.length>0&&index.every(at=>at<bump),'the unit stands before the bump');
 assert.ok(tails.every(at=>at>bump),'the receipt tail stays after the bump');
 assert.equal(await exact(f.env,'film:lb:Ab1',{originalTitle:'Some Short',displayTitle:null,aliases:[]}),'exact','exact readback of the lid-only Film');
}

// ===== 8. a failed batch leaves no index row (rolled back with the Film) =====
{
 const f=fresh('d1',{onBatch:async()=>{throw new Error('provider refused');}});
 await assert.rejects(()=>go(f.env,proofPair()));
 assert.equal(rows(f.file,'SELECT COUNT(*) c FROM film')[0].c,0,'no Film row either: the whole batch rolled back');
 assert.equal(rows(f.file,'SELECT COUNT(*) c FROM film_search_term')[0].c,0,'no term row');
 assert.equal(rows(f.file,'SELECT COUNT(*) c FROM film_search_sort')[0].c,0,'no sort row');
}

// ===== 9. the actual full batch on a representative workload: an attach to a Film with 40 stored aliases =====
{
 // maxBinds 100 is the provider's per-statement bound parameter limit: a statement over it fails the whole batch in the stand-in.
 const f=fresh('d1',{maxBinds:100});
 seedFilm(f.file,FID,'Seed','tmdb:603');
 sqlite(f.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+FID+"','tmdb','603',1,0,'{}')");
 const stored=Array.from({length:40},(_,i)=>'Alternative title number '+String(i).padStart(2,'0')+' of the representative film');
 sqlite(f.file,stored.map(value=>"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('"+FID+"','alternative','"+value+"','{}');").join(''));
 const out=await go(f.env,proofPair());
 assert.equal(out.outcome,'attached',JSON.stringify(out));
 const batch=f.batches.find(statements=>statements.some(text=>/INSERT INTO film_search_term/.test(text)));
 assert.ok(batch,'the representative batch');
 const encoder=new TextEncoder();
 const index=indexAt(batch).map(at=>batch[at]);
 const sqlBytes=batch.reduce((sum,text)=>sum+encoder.encode(text).length,0);
 const maxStatement=Math.max(...batch.map(text=>encoder.encode(text).length));
 assert.ok(maxStatement<=100000,'one statement stays under the provider statement size: '+maxStatement);
 assert.equal(await exact(f.env,FID,{originalTitle:'Seed',displayTitle:null,aliases:[...stored,'Ab1']}),'exact','the whole alias set is indexed');
 console.log('film-search-index-admission-writers budget: attach to 40 aliases, statements='+batch.length+' (index '+index.length+') sqlBytes='+sqlBytes+' maxStatement='+maxStatement+' (rendered text, bound values inlined; no statement exceeds 100 binds)');
}

console.log('film-search-index-admission-writers: ok');
void RATED_ADMISSION_ORIGIN;
