// AIR-602 / ADR 0222 (owner option B on PR #1018): the Letterboxd import coordination documents (rated candidates, chunk intent / receipt / candidates result) are D1 ONLY at marker `d1`; with Stage C open
// (AIR-1039: the only state that writes them) they are the I5b rows behind the same store.
// Real migrations on a sqlite D1 stand-in, the real Ratings store and the real marker module; the adapter (`src/letterboxd-admission-documents.js`) runs in a vm with those two as its scope, as in the bundle.
// Covered: the key predicate (the moved families and the manifest only; none of them joins `ratingsMutableKey`, so no existing Ratings route changes); the route per marker mode (r2 and absent route nothing, closed and an
// unreadable marker refuse, d1 routes); a d1 document store without a COMPLETE import manifest fails closed for reads and writes (absent or partial import never reads as empty); a stale compare-and-swap retries against the
// new revision and two concurrent writers both land; a caller assertion that does not hold refuses the WHOLE batch (nothing written, `refused`), and one that holds commits with the document; a marker that moves between
// the read and the commit refuses the batch; the byte bound; the bounded archive listing.
import {OPEN_C_SQL, installStageC} from './reservation-guard-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {createHash,webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';
import * as LetterboxdAdmissionAuthority from '../src/letterboxd-admission-authority.js';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
await installStageC();

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-admission-documents-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,OPEN_C_SQL);
const STAMP='2026-11-26T10:00:00.000Z';
const sqlText=text=>"'"+String(text).replace(/'/g,"''")+"'";
let copies=0;
const fresh=(mode='d1')=>{
 const file=path.join(root,'c-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);
 sqlite(file,"UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 else if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 return file;
};
const sha256=text=>createHash('sha256').update(text).digest('hex');
// The import manifest rows (I5b): the row and the keys the import listed.
const setManifest=(file,{keys=[],complete=1,schema=1}={})=>sqlite(file,"DELETE FROM personal_documents_manifest_key;DELETE FROM personal_documents_manifest;INSERT INTO personal_documents_manifest (manifest_id,schema_version,complete,document_count,inventory_sha256,created_at,rev) VALUES ('documents-manifest',"+schema+","+complete+","+keys.length+",'"+sha256(JSON.stringify(keys.map(key=>({key}))))+"','"+STAMP+"',1);"
 +keys.map(key=>"INSERT INTO personal_documents_manifest_key (manifest_id,document_key) VALUES ('documents-manifest',"+sqlText(key)+");").join(''));
const SHA='a'.repeat(64),SHB='b'.repeat(64);
const KEY='letterboxd/imports/'+SHA+'/rated-candidates.json',RECEIPT='letterboxd/imports/'+SHA+'/chunks/3.receipt.json',CHUNK='letterboxd/imports/'+SHA+'/chunks/12.candidates.json',MANIFEST='letterboxd/imports/documents-manifest.json';
const candidate=(over={})=>({state:'pending',observedAt:STAMP,registeredAt:STAMP,sourceAttempts:0,...over});
const doc=(codes=[],sha=SHA)=>({schemaVersion:1,archiveSha256:sha,generatedAt:STAMP,candidates:Object.fromEntries(codes.map(c=>[c,candidate()])),checkpoint:{cursor:null,stopped:null}});
const add=code=>draft=>({...draft,candidates:{...draft.candidates,[code]:candidate()}});
// Seed through the real store (rows), and read the stored candidate codes and revisions back.
const seed=async(file,key,value)=>{const out=await RatingsD1.casOwned({DB:d1Standin(file)},key,{},()=>structuredClone(value),{admission:true});assert.equal(out.owned,true,key);};
const codes=file=>rows(file,'SELECT code FROM personal_rated_candidate ORDER BY archive_sha256,code').map(row=>row.code);
const archives=file=>rows(file,'SELECT archive_sha256 AS sha,revision FROM personal_rated_archive ORDER BY archive_sha256');
const ctx=vm.createContext({RatingsD1,LetterboxdAdmissionAuthority,JSON,Object,Number,Promise,Error,Date,Map,Set,structuredClone,TextEncoder,Uint8Array,crypto:webcrypto});
Object.assign(ctx,{PersonalStageC:globalThis.PersonalStageC,PersonalStageB:globalThis.PersonalStageB,PersonalStageA:globalThis.PersonalStageA,PersonalFacts:globalThis.PersonalFacts,PersonalGuards:globalThis.PersonalGuards,PersonalControl:globalThis.PersonalControl});
vm.runInContext(scoped('src/letterboxd-admission-documents.js','LetterboxdAdmissionDocuments'),ctx);
const Docs=vm.runInContext('LetterboxdAdmissionDocuments',ctx);
// the adapter runs in a vm: compare its results through JSON (cross-realm deepStrictEqual)
const J=value=>JSON.parse(JSON.stringify(value));
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};

// ===== 1. keys: the moved families and the manifest, nothing else; none joins the general Ratings routes =====
{
 const moved=[KEY,RECEIPT,'letterboxd/imports/'+SHA+'/chunks/0.intent.json','letterboxd/imports/'+SHA+'/chunks/12.candidates.json',MANIFEST];
 for(const key of moved){assert.equal(RatingsD1.admissionDocumentKey(key),true,key);assert.equal(RatingsD1.ratingsMutableKey(key),false,'not a general Ratings key: '+key);assert.equal(Docs.isAdmissionDocumentKey(key),true);}
 for(const key of ['letterboxd/imports/registry.json','letterboxd/imports/'+SHA+'/chunks/3.zip','letterboxd/imports/'+SHA+'/archive.zip','letterboxd/imports/'+SHA+'/chunks/x.receipt.json','letterboxd/imports/short/rated-candidates.json','letterboxd/admissions/verified-films.json','admin/actions/letterboxd_archive_apply/v1/k.json','letterboxd/imports/'+SHA+'/../rated-candidates.json'])
  assert.equal(RatingsD1.admissionDocumentKey(key),false,key);
 // a moved key is invisible to the general routes: without the explicit option nothing is owned
 const f=fresh();await seed(f,KEY,doc());
 assert.deepEqual(await RatingsD1.readOwned({DB:d1Standin(f)},KEY),{owned:false});
 assert.equal((await RatingsD1.readOwned({DB:d1Standin(f)},KEY,{admission:true})).owned,true);
 assert.deepEqual(await RatingsD1.casOwned({DB:d1Standin(f)},KEY,{},d=>d),{owned:false});
}

// ===== 2. the route per marker mode =====
{
 const absent=path.join(root,'absent.sqlite');
 sqlite(absent,files.slice(0,files.indexOf('0046_letterboxd_admission_authority.sql')).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 assert.deepEqual((await Docs.documentRoute({DB:d1Standin(absent)},KEY)).d1,false,'migration absent: nothing is routed');
 assert.deepEqual((await Docs.documentRoute({},KEY)).d1,false,'no D1 binding: the legacy R2 path');
 assert.equal((await Docs.documentRoute({DB:d1Standin(fresh('r2'))},KEY)).d1,false,'r2: nothing is routed');
 assert.equal((await Docs.documentRoute({DB:d1Standin(fresh('r2'))},'letterboxd/imports/registry.json')).d1,false,'a key that is not a moved document is never routed');
 await assert.rejects(()=>Docs.documentRoute({DB:d1Standin(fresh('closed'))},KEY),code('letterboxd_admission_closed'));
 assert.equal((await Docs.documentRoute({DB:d1Standin(fresh('d1'))},KEY)).d1,true,'d1: routed');
 // schema version 46 with the marker table gone: unreadable, never read as `r2`
 const broken=fresh('d1');sqlite(broken,'DROP TABLE letterboxd_admission_authority');
 await assert.rejects(()=>Docs.documentRoute({DB:d1Standin(broken)},KEY),error=>/unavailable/.test(String(error.code)),'an unreadable marker is unavailable, never legacy');
}

// ===== 3. a d1 document store without a COMPLETE manifest fails closed: absent or partial never reads as empty =====
{
 const f=fresh(),env={DB:d1Standin(f)};
 await assert.rejects(()=>Docs.readDocument(env,KEY),code('admission_documents_not_imported'),'no manifest');
 await assert.rejects(()=>Docs.casDocument(env,KEY,doc(),add('a1')),code('admission_documents_not_imported'),'no manifest: no write either');
 assert.deepEqual(archives(f),[],'nothing written');
 setManifest(f,{complete:0});
 await assert.rejects(()=>Docs.readDocument(env,KEY),code('admission_documents_not_imported'),'a partial import');
 setManifest(f,{schema:2});
 await assert.rejects(()=>Docs.readDocument(env,KEY),code('admission_documents_not_imported'),'an unknown manifest schema');
 setManifest(f);
 assert.deepEqual(J(await Docs.readDocument(env,KEY)),{value:null,etag:null},'after a complete import an absent document is absent');
 // PR #1018 review: the listed keys are validated, and a key the manifest lists that is missing is a damaged import, never new. (Count and digest are derived from the key rows, so they cannot disagree here.)
 for(const [label,keys] of [['the manifest itself listed',[MANIFEST]],['a key that is not a moved document',['letterboxd/imports/registry.json']]]){
  setManifest(f,{keys});
  await assert.rejects(()=>Docs.readDocument(env,KEY),code('admission_documents_inconsistent'),label);
  await assert.rejects(()=>Docs.casDocument(env,KEY,doc(),add('a1')),code('admission_documents_inconsistent'),label+': no write');
 }
 assert.deepEqual(archives(f),[],'nothing written under an inconsistent manifest');
 setManifest(f,{keys:[KEY]});
 await assert.rejects(()=>Docs.readDocument(env,KEY),code('admission_document_missing'),'listed by the import but missing in D1');
 await assert.rejects(()=>Docs.casDocument(env,KEY,doc(),add('a1')),code('admission_document_missing'),'and it is never recreated as a new document');
 assert.deepEqual(archives(f),[]);
 assert.deepEqual(J(await Docs.readDocument(env,CHUNK)),{value:null,etag:null},'a key the import did not list is genuinely absent');
 const created=await Docs.casDocument(env,CHUNK,null,()=>({schemaVersion:1,kind:'candidates',itemsHash:'c'.repeat(64),committedAt:STAMP}));
 assert.equal(created.changed,true,'and a genuinely new post-cutover key can be created');
 await seed(f,KEY,doc());
 assert.equal((await Docs.readDocument(env,KEY)).value.archiveSha256,SHA,'the listed key present: read');
}

// ===== 4. writes: create, update, a stale revision retries, two concurrent writers both land =====
{
 const f=fresh(),env={DB:d1Standin(f)};setManifest(f);
 const made=await Docs.casDocument(env,KEY,doc(),add('k0'));
 assert.equal(made.changed,true);
 assert.deepEqual(codes(f),['k0']);
 const unchanged=await Docs.casDocument(env,KEY,doc(),()=>null);
 assert.deepEqual([unchanged.changed,Object.keys(unchanged.value.candidates)],[false,['k0']],'null from apply is no write');
 // two concurrent writers: each applies to the revision it read; the loser retries against the winner's revision
 const both=await Promise.all([1,2,3,4].map(i=>Docs.casDocument(env,KEY,doc(),add('k'+i))));
 assert.ok(both.every(item=>item.changed===true));
 assert.deepEqual(codes(f),['k0','k1','k2','k3','k4'],'every writer landed');
 assert.equal(Number(archives(f)[0].revision),4,'on a distinct revision each');
}

// ===== 5. a caller assertion: false refuses the WHOLE batch; true commits with the document =====
{
 const f=fresh(),env={DB:d1Standin(f)};setManifest(f);
 await seed(f,KEY,doc(['a1']));
 const FALSE=['UPDATE ratings_domain_cas SET ok=CASE WHEN 0 THEN 1 ELSE 0 END WHERE id=1',[]];
 const TRUE=['UPDATE ratings_domain_cas SET ok=CASE WHEN 1 THEN 1 ELSE 0 END WHERE id=1',[]];
 const refused=await Docs.casDocument(env,KEY,doc(),add('a2'),{extra:[FALSE]});
 assert.deepEqual(J(refused),{refused:true},'a history assertion that does not hold refuses the batch');
 assert.deepEqual([codes(f),Number(archives(f)[0].revision)],[['a1'],0],'nothing written');
 const ok=await Docs.casDocument(env,KEY,doc(),add('a2'),{extra:[TRUE]});
 assert.equal(ok.changed,true);
 assert.deepEqual([codes(f),Number(archives(f)[0].revision)],[['a1','a2'],1]);
}

// ===== 6. the d1 assertion of the batch: the marker row is one-way (`d1` never changes mode or generation), so the assertion refuses a batch planned from any other read, and `closed` refuses before any write =====
{
 const f=fresh(),setup={DB:d1Standin(f)};setManifest(f);
 await seed(f,KEY,doc(['a1']));
 const authority=(await Docs.documentRoute(setup,KEY)).authority;
 // a plan made from a read that is not the row now (an older generation) is refused by the batch's own assertion
 const stale=await Docs.casDocument(setup,KEY,doc(),add('a2'),{authority:{...authority,generation:authority.generation-1}});
 assert.deepEqual(J(stale),{refused:true},'a batch planned from another generation is refused whole');
 assert.deepEqual(codes(f),['a1'],'nothing is written');
 assert.throws(()=>sqlite(f,"UPDATE letterboxd_admission_authority SET generation=generation+1"),/chain/,'the d1 row cannot move: a refused batch can only come from a plan made elsewhere');
 const fresh1=await Docs.casDocument(setup,KEY,doc(),add('a3'));
 assert.deepEqual([fresh1.changed,codes(f)],[true,['a1','a3']],'a caller that reads the marker itself lands');
 // under `closed` (the pre-flip state of the same marker) the adapter refuses before any write
 const closed=fresh('closed');setManifest(closed);
 await assert.rejects(()=>Docs.casDocument({DB:d1Standin(closed)},KEY,doc(),add('a1')),code('letterboxd_admission_closed'));
 assert.deepEqual(archives(closed),[]);
 // a held Stage C marker refuses the write
 const held=fresh();setManifest(held);sqlite(held,"UPDATE personal_stage SET state='held' WHERE stage='C'");
 await assert.rejects(()=>Docs.casDocument({DB:d1Standin(held)},KEY,doc(),add('a1')),code('ratings_domain_unavailable'));
 assert.deepEqual(archives(held),[]);
}

// ===== 7. the byte bound and the bounded listing =====
{
 const f=fresh(),env={DB:d1Standin(f)};setManifest(f);
 await assert.rejects(()=>Docs.casDocument(env,KEY,doc(),()=>({...doc(),big:'x'.repeat(RatingsD1.ADMISSION_DOCUMENT_BYTES+1)})),code('admission_document_too_large'));
 assert.deepEqual(archives(f),[],'nothing written');
 await seed(f,KEY,doc());await seed(f,'letterboxd/imports/'+SHB+'/rated-candidates.json',doc([],SHB));
 assert.deepEqual(J(await Docs.listCandidateArchives(env,10)),{shas:[SHA,SHB],truncated:false},'one row per archive');
 assert.deepEqual(J(await Docs.listCandidateArchives(env,1)),{shas:[SHA],truncated:true},'truncated is partial, never a complete listing');
 const bare=fresh();await assert.rejects(()=>Docs.listCandidateArchives({DB:d1Standin(bare)},10),code('admission_documents_not_imported'));
}

// ===== a committed write whose own read-back sees another writer's version is not retried: the mutator must not run a second time over a write that happened =====
{
 const file=fresh();setManifest(file);await seed(file,KEY,doc(['a1']));
 const inner=d1Standin(file);let raced=false,applied=0;
 const db={prepare:text=>inner.prepare(text),batch:async statements=>{const result=await inner.batch(statements);if(!raced){raced=true;sqlite(file,"UPDATE personal_rated_candidate SET source_reason='other_writer',rev=rev+1 WHERE code='a1'");}return result;}};
 const out=await Docs.casDocument({DB:db},KEY,doc(),draft=>{applied++;return add('a2')(draft);});
 assert.equal(out.changed,true);
 assert.equal(applied,1,'one application, no retry after a committed batch');
 assert.deepEqual(codes(file),['a1','a2']);
 assert.equal(rows(file,"SELECT source_reason AS r FROM personal_rated_candidate WHERE code='a1'")[0].r,'other_writer');
}

console.log('Letterboxd admission documents (AIR-602, ADR 0222): keys, routes, fail-closed manifest, atomic refusal, bounds passed.');
