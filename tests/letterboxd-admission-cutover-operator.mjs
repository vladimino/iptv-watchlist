import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-608 (card A2): the owner-only operator `scripts/letterboxd-admission-cutover-production.mjs` and its freeze audit, offline, on the real migrations (sqlite D1 stand-in), the real import mechanism and real legacy R2/D1
// admission rows. No network (the REST and S3 transports are mocked), no production write.
// Covered (PR #1082 review P1-A..E): the ORIGINAL admission freeze gate (verified-films.json vs film_rated_admission, mismatch both ways, a late PUT independent of the coordination manifest, P2-P5/P7, unreadable evidence);
// the REAL Diary check queue (`letterboxd/facts/scans/diary-identity.json`, fail-closed on malformed state, the old `diary/state.json` is not the queue); the real C2 activation (active control, done bootstrap, cutoff, pinned
// revisions, concurrent pause at the batch boundary); the exact imported manifest and its production-reader contract, the document fence in the flip batch, the closure generation pinned through import and rollback
// (close/reopen/close race), strict REST reads and a bounded S3 listing on mocked transports, the bytes pin, activated_at in the readback, and the one-way marker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/letterboxd-admission-cutover-production.mjs';
import * as Audit from '../scripts/letterboxd-admission-freeze-audit.mjs';
import {createD1Adapter} from '../scripts/d1-adapter.mjs';
import {createS3Store} from '../scripts/r2-s3-store.mjs';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-admission-cutover-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const sha256=text=>createHash('sha256').update(text).digest('hex');
const putDoc=(file,key,value)=>{const text=JSON.stringify(value);sqlite(file,"INSERT OR REPLACE INTO ratings_document (key,part,body,etag,updated_at) VALUES ('"+key+"',0,'"+text.replace(/'/g,"''")+"','"+sha256(text)+"','2026-11-28T09:00:00.000Z')");};

const A='a'.repeat(64),B='b'.repeat(64);
const AT='2026-11-20T10:00:00.000Z';
const ADMISSIONS='letterboxd/admissions/verified-films.json';
// three legacy admissions: rated archive (no identity), inferred (links + marked record), diary_page (links)
const ENTRIES={
 tmdb_101:{tmdb:'101',sourceCode:'rated1',archiveSha256:A,title:'TitleOne',year:1999,verifiedAt:AT,receiptKey:ADMISSIONS},
 tmdb_102:{tmdb:'102',sourceCode:'inf1',archiveSha256:B,title:'TitleTwo',year:2001,verifiedAt:AT,identity:'inferred'},
 tmdb_103:{tmdb:'103',sourceCode:'dia1',archiveSha256:B,title:'TitleThree',year:2003,verifiedAt:AT,identity:'diary_page'},
};
const r2Admissions=(over={})=>JSON.stringify({schemaVersion:1,films:{...ENTRIES,...over}});
const SHA='c'.repeat(64);
const K1='letterboxd/imports/'+SHA+'/rated-candidates.json',K2='letterboxd/imports/'+SHA+'/chunks/0.intent.json',K3='letterboxd/imports/'+SHA+'/chunks/0.receipt.json';
const cohort=(over={})=>({[ADMISSIONS]:r2Admissions(),[K1]:JSON.stringify({schemaVersion:1,candidates:{c1:{state:'verified'}}}),[K2]:JSON.stringify({chunk:0}),[K3]:JSON.stringify({chunk:0}),'letterboxd/imports/registry.json':'{}',...over});
const makeBucket=initial=>{
 const map=new Map(Object.entries(initial).map(([key,text],index)=>[key,{text,etag:'e'+index}]));let rev=100;
 return {map,put(key,text){map.set(key,{text,etag:'e'+(++rev)});},drop(key){map.delete(key);},
  async list({prefix,limit=1000,cursor}={}){const keys=[...map.keys()].filter(key=>key.startsWith(prefix)).sort();const from=cursor?Number(cursor):0;const slice=keys.slice(from,from+Math.min(limit,3));const next=from+slice.length;return {objects:slice.map(key=>({key})),truncated:next<keys.length,cursor:next<keys.length?String(next):null};},
  async get(key){const item=map.get(key);return item?{etag:item.etag,size:new TextEncoder().encode(item.text).length,text:async()=>item.text}:null;},
  async head(key){const item=map.get(key);return item?{etag:item.etag,size:new TextEncoder().encode(item.text).length}:null;}};
};
const receipt=(file,id,state)=>{
 sqlite(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('"+id+"','admit','rated_admission_retention','film','film:tmdb:101','"+A+"',0,2,'pending',1,'2026-11-28T13:00:00.000Z','2026-11-28T09:00:00.000Z','2026-11-28T09:00:00.000Z')");
 if(state==='applied')sqlite(file,"UPDATE canonical_write_receipt SET state='applied', applied_revision=1, next_attempt_at=NULL, settled_at='2026-11-28T09:00:01.000Z' WHERE request_id='"+id+"'");
 else if(state!=='pending')sqlite(file,"UPDATE canonical_write_receipt SET state='"+state+"', error_class='transport' WHERE request_id='"+id+"'");
};
let copies=0;
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
// a complete, healthy pre-flip database: Film/Person and Ratings open, three admitted Films, links and the inferred mark, an ACTIVE C2 (control active, rated scope done, cutoff in the past)
const fresh=({marker='r2',c2=true}={})=>{
 const file=path.join(root,'c-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);
 sqlite(file,"UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;");
 sqlite(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+BASELINE);
 for(const [key,e] of Object.entries(ENTRIES)){
  const id='film:tmdb:'+e.tmdb;
  sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,NULL,'x','"+AT+"');"
   +"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('"+id+"','tmdb','"+e.tmdb+"',1,0);"
   +"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('"+id+"','"+e.tmdb+"','"+e.sourceCode+"','"+e.archiveSha256+"','"+e.title+"',"+e.year+",'"+ADMISSIONS+"','"+key+"','"+e.verifiedAt+"','r"+e.tmdb+"','"+AT+"');");
 }
 putDoc(file,'letterboxd/facts/links.json',{'letterboxd:inf1':'f102','tmdb:102':'f102','letterboxd:dia1':'f103','tmdb:103':'f103'});
 putDoc(file,'letterboxd/facts/films/f102.json',{links:{letterboxd:'inf1',tmdb:'102'},inferredPairs:[{kind:'inferred',letterboxd:'inf1',tmdb:'102'}]});
 if(marker==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(c2)sqlite(file,"DELETE FROM catalog_enrichment_scope;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at) VALUES ('rated',1,1,'2026-11-28T04:00:00.000Z','done',3,'2026-11-28T09:00:00.000Z');INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,2,'2026-11-28T09:00:00.000Z','op');");
 return file;
};
const NOW=()=>Date.parse('2026-11-28T12:00:00Z');
const run=async(file,argv,bucket,opts={})=>Op.runLetterboxdAdmissionCutover({argv:['node','op',...argv],deps:{binding:d1Standin(file,opts),bucket},now:NOW});
const marker=file=>rows(file,'SELECT mode, generation, activated_at FROM letterboxd_admission_authority')[0];
const W=(command,extra=[])=>['--target','iptv','--'+command,'--confirm',command,...extra];
const BYTES=Op.bytesDigest().sha256;
const P=(over={})=>{const p={generation:0,admission:null,manifest:null,control:2,scope:3,...over};return p;};
const pins=(command,p)=>{
 const out=['--expect-generation',String(p.generation)];
 if(['close','import','flip'].includes(command))out.push('--expect-admission-sha256',p.admission);
 if(['import','flip'].includes(command))out.push('--expect-manifest-sha256',p.manifest);
 if(command==='flip')out.push('--expect-control-revision',String(p.control),'--expect-scope-revision',String(p.scope));
 out.push('--expect-bytes-sha256',BYTES);
 return W(command,out);
};
const b0=makeBucket(cohort());
const st=(await run(fresh(),['--target','iptv','--status'],b0)).result;
const ADMISSION_PIN=st.freeze.pin,MANIFEST=st.r2.manifestSha256;

// ===== 1. argument contract =====
{
 await assert.rejects(async()=>Op.parseArgs(['n','o','--close']),error=>error.reason==='target_required');
 assert.equal(Op.parseArgs(['n','o']).report.configured,false,'no target: a report, nothing is touched');
 const good=pins('close',P({admission:ADMISSION_PIN}));
 assert.deepEqual(Op.parseArgs(['n','o',...good]).args,{generation:0,admissionSha256:ADMISSION_PIN,bytesSha256:BYTES});
 for(const argv of [['--target','other'],['--target','iptv','--close'],['--target','iptv','--close','--confirm','flip','--expect-generation','0'],['--target','iptv','--status','--confirm','status'],['--target','iptv','--parity','--status'],
  W('close',['--expect-generation','0','--expect-bytes-sha256',BYTES]),                                                 // missing the admission pin
  W('close',['--expect-generation','x','--expect-admission-sha256',ADMISSION_PIN,'--expect-bytes-sha256',BYTES]),
  W('close',['--expect-generation','0','--expect-admission-sha256',ADMISSION_PIN,'--expect-bytes-sha256',BYTES,'--expect-manifest-sha256',MANIFEST]),  // a pin the command does not take
  W('flip',['--expect-generation','1','--expect-manifest-sha256',MANIFEST,'--expect-admission-sha256',ADMISSION_PIN,'--expect-bytes-sha256',BYTES]), // flip needs the C2 pins
 ])assert.throws(()=>Op.parseArgs(['n','o',...argv]),error=>error.exit===2,argv.join(' '));
}

// ===== 2. status / parity: read only, counts never content; the freeze audit; the real Diary queue; the real C2 =====
{
 const f=fresh();
 const {exit,result}=await run(f,['--target','iptv','--status'],b0);
 assert.equal(exit,0);assert.equal(result.writes,false);assert.deepEqual(result.blockers,[]);
 assert.equal(result.bytes.sha256,BYTES);assert.equal(result.state.marker.mode,'r2');
 assert.equal(result.freeze.counts.verified,3);assert.equal(result.freeze.counts.agree,3);assert.equal(result.freeze.counts.inferred,1);assert.equal(result.freeze.counts.diaryPage,1);assert.equal(result.freeze.counts.rated,1);
 assert.equal(result.freeze.object.bytes,new TextEncoder().encode(r2Admissions()).length,'ETag AND size are recorded');assert.ok(result.freeze.object.etag);assert.equal(result.freeze.registry.etag,'e4');
 assert.equal(result.r2.documents,3,'the moved cohort: three documents (the admissions object and the registry projection are not in it)');
 assert.deepEqual(result.c2.problems,[]);assert.equal(result.diary.state,'absent','positive absence is an empty queue');
 const text=JSON.stringify(result);for(const secret of ['rated1','inf1','dia1','TitleOne','"c1"'])assert.ok(!text.includes(secret),'no content in the report: '+secret);
 assert.deepEqual(marker(f),{mode:'r2',generation:0,activated_at:null});
 // pending facts: admitting candidate, chunk intent without receipt, unparseable document, pending receipt
 assert.deepEqual((await run(f,['--target','iptv','--status'],makeBucket(cohort({[K1]:JSON.stringify({candidates:{c1:{state:'admitting'}}})})))).result.blockers,['admitting_candidates']);
 const noReceipt=cohort();delete noReceipt[K3];
 assert.deepEqual((await run(f,['--target','iptv','--status'],makeBucket(noReceipt))).result.blockers,['chunk_intent_without_receipt']);
 const bad=await run(f,['--target','iptv','--status'],makeBucket(cohort({[K3]:'{nope'})));assert.deepEqual(bad.result.blockers,['plan_blocked']);assert.equal(bad.result.r2.manifestSha256,null);
 sqlite(f,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('q1','admit','rated_admission_retention','film','film:tmdb:101','"+A+"',0,2,'pending',1,'2026-11-28T09:00:00.000Z','2026-11-28T09:00:00.000Z','2026-11-28T09:00:00.000Z')");
 assert.deepEqual((await run(f,['--target','iptv','--status'],b0)).result.blockers,['open_receipts']);
 // failed and unknown receipts are UNRESOLVED too (migration 0019, ADR 0207/0039), whatever their next_attempt_at
 for(const state of ['failed','unknown']){
  const g=fresh();
  receipt(g,'q9',state);
  assert.deepEqual((await run(g,['--target','iptv','--status'],b0)).result.blockers,['open_receipts'],state);
 }
 // an applied receipt is resolved
 {const g=fresh();receipt(g,'q8','applied');assert.deepEqual((await run(g,['--target','iptv','--status'],b0)).result.blockers,[]);}
}
// the real Diary queue: films with the three link states (both caller paths share ONE queue), a reservation, a malformed document; the old Diary cursor document is NOT the queue
for(const [name,value,blocker] of [
 ['linking',{films:{x1:{reason:'linking',tmdb:'5'}}},'diary_link_intents'],['link_failed',{films:{x1:{reason:'link_failed'}}},'diary_link_intents'],['lid_only_intent',{films:{x1:{reason:'lid_only_intent'}}},'diary_link_intents'],
 ['reservation',{films:{x1:{reason:'claim_pending',reservation:{until:'2026-11-28T10:00:00.000Z'}}}},'diary_reservations'],
]){
 const f=fresh();putDoc(f,Op.DIARY_QUEUE_KEY,value);
 assert.deepEqual((await run(f,['--target','iptv','--status'],b0)).result.blockers,[blocker],name);
}
{
 const f=fresh();putDoc(f,Op.DIARY_QUEUE_KEY,{films:{},backlog:{}});
 const s=(await run(f,['--target','iptv','--status'],b0)).result;assert.equal(s.diary.state,'present');assert.deepEqual(s.blockers,[],'an empty queue is clear');
 for(const bad of [[],'x',{films:[]},{films:{a:1}},{films:{},backlog:7},{films:{},backlog:{a:null}}]){
  const g=fresh();putDoc(g,Op.DIARY_QUEUE_KEY,bad);
  const out=await run(g,['--target','iptv','--status'],b0);assert.equal(out.exit,3,JSON.stringify(bad));assert.equal(out.result.reason,'diary_queue_malformed');
 }
 const h=fresh();putDoc(h,'letterboxd/diary/state.json',{films:{x:{reason:'link_failed'}}});
 assert.deepEqual((await run(h,['--target','iptv','--status'],b0)).result.blockers,[],'the Diary viewing cursor is not the check queue');
 // an unreadable (damaged) queue is a STOP, not zero
 const i=fresh();putDoc(i,Op.DIARY_QUEUE_KEY,{films:{}});sqlite(i,"UPDATE ratings_document SET body='{\"films\":{\"x\":{\"reason\":\"link_failed\"}}}' WHERE key='"+Op.DIARY_QUEUE_KEY+"'");
 const damaged=await run(i,['--target','iptv','--status'],b0);assert.equal(damaged.exit,3);assert.equal(damaged.result.reason,'unknown_state');
}
// C2: each broken ingredient is reported
for(const [name,sql,expected] of [
 ['paused control',"UPDATE catalog_enrichment_control SET state='paused',revision=3,generation=2",'c2_control_not_active'],
 ['bootstrap not done',"UPDATE catalog_enrichment_scope SET bootstrap_state='running'",'c2_bootstrap_not_done'],
 ['future cutoff',"UPDATE catalog_enrichment_scope SET cutoff_at='2026-11-29T04:00:00.000Z'",'c2_cutoff_in_future'],
 ['scope disabled',"UPDATE catalog_enrichment_scope SET enabled=0",'c2_scope_not_enabled'],
]){
 const f=fresh();sqlite(f,sql);
 const s=(await run(f,['--target','iptv','--status'],b0)).result;assert.ok(s.c2.problems.includes(expected),name+': '+JSON.stringify(s.c2.problems));
}
{const f=fresh({c2:false});sqlite(f,"INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at) VALUES ('rated',1,1,'2026-11-28T04:00:00.000Z','done',3,'2026-11-28T09:00:00.000Z')");const s0=(await run(f,['--target','iptv','--status'],b0)).result;assert.deepEqual(s0.c2.problems,['c2_control_not_active'],'a scope row without an active control is not C2');}
 {const f=fresh({c2:false});const s=(await run(f,['--target','iptv','--status'],b0)).result;assert.ok(s.c2.problems.includes('c2_control_not_active')&&s.c2.problems.includes('c2_scope_missing'),'no control row, no scope');}

// ===== 3. the ORIGINAL admission freeze gate (verified-films.json vs film_rated_admission) =====
{
 const status=async(f,bucket)=>(await run(f,['--target','iptv','--status'],bucket)).result;
 // R2-only: an R2 entry D1 does not have
 let s=await status(fresh(),makeBucket(cohort({[ADMISSIONS]:r2Admissions({tmdb_104:{tmdb:'104',sourceCode:'new1',archiveSha256:A,title:'TitleFour',year:2004,verifiedAt:AT}})})));
 assert.ok(s.blockers.includes('admission_r2_only'),JSON.stringify(s.blockers));assert.equal(s.freeze.counts.r2Only,1);
 // D1-only: a D1 row with no R2 entry
 const f2=fresh();sqlite(f2,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:105',1,'x','"+AT+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:105','tmdb','105',1,0);INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:105','105','d1only','"+A+"','T',2005,'"+ADMISSIONS+"','tmdb_105','"+AT+"','r105','"+AT+"')");
 s=await status(f2,b0);assert.ok(s.blockers.includes('admission_d1_only'));assert.equal(s.freeze.counts.d1Only,1);
 // mismatch: source code, archive, receipt key, verification time, year
 for(const [name,sql] of [['source code',"source_code='other'"],['archive',"archive_sha256='"+B+"'"],['verified_at',"verified_at='2026-11-21T10:00:00.000Z'"],['year',"year=1980"],['receipt key',"receipt_key='letterboxd/other.json'"]]){
  const f=fresh();sqlite(f,"UPDATE film_rated_admission SET "+sql+" WHERE tmdb='101'");
  s=await status(f,b0);assert.ok(s.blockers.includes('admission_mismatch'),name);
 }
 // P4 unlinked, P5 unmarked, P7 unhealthy
 const f4=fresh();putDoc(f4,'letterboxd/facts/links.json',{'letterboxd:inf1':'f102','tmdb:102':'f102'});
 assert.ok((await status(f4,b0)).blockers.includes('admission_p4_unlinked'),'the diary_page entry has no link');
 const f5=fresh();putDoc(f5,'letterboxd/facts/films/f102.json',{links:{letterboxd:'inf1',tmdb:'102'}});
 assert.ok((await status(f5,b0)).blockers.includes('admission_p5_unmarked'),'the inferred record has no mark');
 const f7=fresh();sqlite(f7,"UPDATE film_external_id SET trusted=0 WHERE value='101'");
 assert.ok((await status(f7,b0)).blockers.includes('admission_p7_unhealthy'));
 // missing, unparseable, unverified evidence
 const none=cohort();delete none[ADMISSIONS];
 let out=await run(fresh(),['--target','iptv','--status'],makeBucket(none));assert.equal(out.exit,3);assert.equal(out.result.reason,'freeze_admissions_object_missing');
 out=await run(fresh(),['--target','iptv','--status'],makeBucket(cohort({[ADMISSIONS]:'{not json'})));assert.equal(out.exit,3);assert.equal(out.result.reason,'freeze_admissions_object_unreadable');
 s=await status(fresh(),makeBucket(cohort({[ADMISSIONS]:r2Admissions({tmdb_106:{tmdb:'106',sourceCode:'bad code!'}})})));assert.ok(s.blockers.includes('admission_unverified_entries'));
 s=await status(fresh(),makeBucket(cohort({[ADMISSIONS]:JSON.stringify({schemaVersion:2,films:{}})})));assert.ok(s.blockers.includes('admission_receipts_malformed'));
 // an object that moves while it is read is a STOP
 const moving=makeBucket(cohort());let heads=0;const realHead=moving.head;moving.head=async key=>{if(key===ADMISSIONS&&++heads===2)moving.put(ADMISSIONS,r2Admissions());return realHead(key);};
 out=await run(fresh(),['--target','iptv','--status'],moving);assert.equal(out.result.reason,'freeze_admissions_object_moved');
 // the pin is independent of the coordination manifest: a late PUT to verified-films moves the admission pin and NOT the manifest digest
 const late=makeBucket(cohort());late.put(ADMISSIONS,r2Admissions());
 s=await status(fresh(),late);assert.notEqual(s.freeze.pin,ADMISSION_PIN,'a new ETag is a new pin');assert.equal(s.r2.manifestSha256,MANIFEST,'the coordination manifest did not change');
 // pure compare: a D1 row whose R2 entry exists with a different tmdb key
 assert.equal(Audit.compareFreeze({receipts:{schemaVersion:1,films:{}},rows:[],links:null,records:new Map()}).problems.length,0);
}

// ===== 3b. unknown identity, the size check, and late R2 changes during the audit and after it =====
{
 const status=async(f,bucket)=>(await run(f,['--target','iptv','--status'],bucket)).result;
 for(const identity of ['weird','',7,{}]){
  const s=await status(fresh(),makeBucket(cohort({[ADMISSIONS]:r2Admissions({tmdb_101:{...ENTRIES.tmdb_101,identity}})})));
  assert.ok(s.blockers.includes('admission_unknown_identity'),'an unknown identity is refused, never read as rated: '+JSON.stringify(identity));
 }
 // the size supplied by HEAD or GET must equal the bytes read
 const lying=makeBucket(cohort());const headOf=lying.head;lying.head=async key=>{const found=await headOf(key);return key===ADMISSIONS?{...found,size:found.size+1}:found;};
 let out=await run(fresh(),['--target','iptv','--status'],lying);assert.equal(out.result.reason,'freeze_admissions_object_size_mismatch');
 // a late R2 change DURING the audit (after the initial HEAD and GET, while the rows and the facts are read) is seen by the final HEAD at the END of the audit
 const during=makeBucket(cohort());const realHead=during.head;let heads=0;
 const f=fresh();
 const duringDb={onQuery:async text=>{if(/FROM film_rated_admission a WHERE/.test(text)&&heads===1){heads=99;during.put(ADMISSIONS,r2Admissions());}}};
 during.head=async key=>{if(key===ADMISSIONS&&heads===0)heads=1;return realHead(key);};
 out=await run(f,['--target','iptv','--status'],during,duringDb);assert.equal(out.result.reason,'freeze_admissions_object_moved','a change after the first HEAD/GET/HEAD-equivalent reads and before the last read is caught by the final HEAD');
}

// ===== 3c. P7 changing between the per-row observation and the sampled count is a problem of the snapshot, never a degraded pinned count =====
{
 const f=fresh();let hit=false;
 const out=await run(f,['--target','iptv','--status'],b0,{onQuery:async text=>{if(!hit&&/^SELECT COUNT\(\*\) AS n FROM film_rated_admission a WHERE/.test(text)){hit=true;sqlite(f,"UPDATE film_external_id SET trusted=0 WHERE value='101'");}}});
 assert.equal(hit,true);assert.ok(out.result.blockers.includes('admission_p7_unhealthy'),'a health change after the per-row read is caught by the all-rows-healthy invariant: '+JSON.stringify(out.result.blockers));
 // and it is a NO-GO at close (the pin would otherwise accept a lower sampled count)
 const g=fresh();let again=false;
 const closed=await run(g,pins('close',P({admission:ADMISSION_PIN})),b0,{onQuery:async text=>{if(!again&&/^SELECT COUNT\(\*\) AS n FROM film_rated_admission a WHERE/.test(text)){again=true;sqlite(g,"UPDATE film_external_id SET trusted=0 WHERE value='102'");}}});
 assert.equal(closed.exit,3);assert.equal(closed.result.reason,'no_go');assert.equal(marker(g).mode,'r2');
}

// ===== 4. close: pins, the freeze, one fenced batch (the D1 admission side is asserted in the batch) =====
{
 const f=fresh();
 const argv=(over={})=>pins('close',P({admission:ADMISSION_PIN,...over}));
 assert.equal((await run(f,argv({generation:5}),b0)).result.reason,'generation_moved');
 assert.equal((await run(f,pins('close',P({admission:'0'.repeat(64)})),b0)).result.reason,'admission_pin_mismatch');
 {const wrong=['--target','iptv','--close','--confirm','close','--expect-generation','0','--expect-admission-sha256',ADMISSION_PIN,'--expect-bytes-sha256','9'.repeat(64)];assert.equal((await run(f,wrong,b0)).result.reason,'bytes_pin_mismatch');}
 const g=fresh();sqlite(g,"UPDATE film_rated_admission SET source_code='other' WHERE tmdb='101'");
 assert.equal((await run(g,argv(),b0)).result.reason,'no_go','a freeze mismatch is a NO-GO at close');
 assert.deepEqual(marker(f),{mode:'r2',generation:0,activated_at:null});
 // a D1 admission row inserted between the read and the batch refuses the whole batch (the marker does not move)
 let raced=false;
 const refused=await run(f,argv(),b0,{onBatch:async()=>{if(!raced){raced=true;sqlite(f,"UPDATE film_rated_admission SET source_code='changed' WHERE tmdb='101'");}}});
 assert.equal(refused.exit,3);assert.equal(refused.result.reason,'predicate_refused','a changed OLDER row with the same count and an unchanged newest updated_at is refused: the rows themselves are fenced');assert.equal(marker(f).mode,'r2');
 sqlite(f,"UPDATE film_rated_admission SET source_code='rated1' WHERE tmdb='101'");
 const before=rows(f,'SELECT COUNT(*) AS n FROM ratings_document')[0].n;
 const closed=await run(f,argv(),b0);
 assert.equal(closed.exit,0,JSON.stringify(closed.result));assert.equal(closed.result.writeState,'committed');
 assert.deepEqual(marker(f),{mode:'closed',generation:1,activated_at:null});
 assert.equal(rows(f,'SELECT COUNT(*) AS n FROM ratings_document')[0].n,before,'nothing else was written');
 assert.equal((await run(f,pins('close',P({generation:1,admission:ADMISSION_PIN})),b0)).result.reason,'marker_not_r2');
 const h=fresh();sqlite(h,"UPDATE ratings_domain_authority SET cutover='held'");
 assert.ok(['unknown_state','ratings_not_open'].includes((await run(h,argv(),b0)).result.reason),'a held Ratings domain is not authority');
}

// ===== 5. import: pins, every blocker, the pinned closure generation, the exact manifest =====
const closedFresh=()=>fresh({marker:'closed'});
const imp=(f,bucket,over={},opts={})=>run(f,pins('import',P({generation:1,admission:ADMISSION_PIN,manifest:MANIFEST,...over})),bucket,opts);
{
 const f=closedFresh();
 assert.equal((await imp(f,b0,{manifest:'b'.repeat(64)})).result.reason,'manifest_pin_mismatch');
 assert.equal((await imp(f,b0,{admission:'d'.repeat(64)})).result.reason,'admission_pin_mismatch');
 assert.equal(rows(f,"SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,0,'a wrong pin writes nothing');
 const pending=makeBucket(cohort({[K1]:JSON.stringify({candidates:{c1:{state:'admitting'}}})}));
 const refused=await imp(f,pending);assert.equal(refused.result.reason,'no_go');assert.deepEqual(refused.result.details.blockers,['admitting_candidates']);
 assert.equal((await run(fresh(),pins('import',P({generation:0,admission:ADMISSION_PIN,manifest:MANIFEST})),b0)).result.reason,'marker_not_closed');
 // the closure generation is pinned THROUGH the import: a close/reopen/close after the caller's pin makes every batch refuse; nothing is written
 const g=closedFresh();let flipped=false;
 const race=await imp(g,b0,{},{onBatch:async()=>{if(!flipped){flipped=true;sqlite(g,"UPDATE letterboxd_admission_authority SET mode='r2',generation=2;UPDATE letterboxd_admission_authority SET mode='closed',generation=3");}}});
 assert.notEqual(race.exit,0);assert.equal(rows(g,"SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,0,'the helper did not adopt the new closed generation');
 const done=await imp(f,b0);
 assert.equal(done.exit,0,JSON.stringify(done.result));assert.equal(done.result.imported,3);assert.equal(done.result.manifest,'written');assert.equal(done.result.manifestExact,true);assert.equal(done.result.parity,'equal');
 const again=await imp(f,b0);assert.equal(again.exit,0);assert.equal(again.result.imported,0);assert.equal(again.result.skipped,3);
 const parity=await run(f,['--target','iptv','--parity'],b0);assert.equal(parity.exit,0,JSON.stringify(parity.result));assert.equal(parity.result.equal,true);assert.deepEqual(parity.result.blockers,[]);assert.equal(parity.result.go,true);assert.deepEqual(parity.result.exactManifest,{ok:true});
 const late=makeBucket(cohort());late.put(K1,JSON.stringify({candidates:{c1:{state:'verified'},c2:{state:'verified'}}}));
 const drift=await run(f,['--target','iptv','--parity'],late);assert.equal(drift.exit,3,'a mismatch is an unambiguous NO-GO');assert.equal(drift.result.reason,'no_go');assert.equal(drift.result.details.go,false);assert.equal(drift.result.details.equal,false);assert.ok(drift.result.details.differences.some(item=>item.kind==='d1_differs'));
 // readiness is separate from the data verdict: a clean copy with a paused C2 control, or with the marker not closed, is a NO-GO although the data parity is fine
 {const g=closedFresh();await imp(g,b0);sqlite(g,"UPDATE catalog_enrichment_control SET state='paused',revision=3,generation=2");
  const out=await run(g,['--target','iptv','--parity'],b0);assert.equal(out.exit,3);assert.equal(out.result.details.dataParityGo,true);assert.equal(out.result.details.readiness.go,false);assert.ok(out.result.details.readiness.reasons.includes('c2_control_not_active'));assert.equal(out.result.details.go,false);}
 {const g=closedFresh();await imp(g,b0);sqlite(g,"UPDATE letterboxd_admission_authority SET mode='r2',generation=2");
  const out=await run(g,['--target','iptv','--parity'],b0);assert.equal(out.exit,3);assert.ok(out.result.details.readiness.reasons.includes('marker_not_closed'));}
 // before any import: NO-GO (nothing in D1, no manifest)
 const pre=await run(closedFresh(),['--target','iptv','--parity'],b0);assert.equal(pre.exit,3);assert.equal(pre.result.reason,'no_go');assert.ok(pre.result.details.reasons.includes('parity_mismatch'));
 // a corrupt but correctly hashed manifest: the read-only parity now reports the EXACT manifest verdict, not only the importer's weaker comparison
 {const g=closedFresh();await imp(g,b0);const original=JSON.parse(rows(g,"SELECT body FROM ratings_document WHERE key='letterboxd/imports/documents-manifest.json'")[0].body);
  putDoc(g,'letterboxd/imports/documents-manifest.json',{schemaVersion:1,complete:true,count:0,inventorySha256:original.inventorySha256,keys:original.keys});
  const out=await run(g,['--target','iptv','--parity'],b0);assert.equal(out.exit,3);assert.equal(out.result.details.exactManifest.ok,false);assert.equal(out.result.details.go,false);}
}

// ===== 6. flip: every gate, the fenced batch, the verified effect =====
const imported=async()=>{const f=closedFresh();const r=await imp(f,b0);assert.equal(r.exit,0,JSON.stringify(r.result));return f;};
const flip=(f,bucket,over={},opts={})=>run(f,pins('flip',P({generation:1,admission:ADMISSION_PIN,manifest:MANIFEST,...over})),bucket,opts);
{
 const f0=closedFresh();
 assert.equal((await flip(f0,b0)).result.reason,'manifest_not_exact','no import, no flip (the manifest is absent)');
 // C2: each broken ingredient refuses, the marker stays closed
 for(const [name,sql,reason] of [
  ['paused control',"UPDATE catalog_enrichment_control SET state='paused',revision=3,generation=2",'c2_not_active'],
  ['bootstrap not done',"UPDATE catalog_enrichment_scope SET bootstrap_state='running'",'c2_not_active'],
  ['future cutoff',"UPDATE catalog_enrichment_scope SET cutoff_at='2026-11-29T04:00:00.000Z'",'c2_not_active'],
  ['control revision moved',"UPDATE catalog_enrichment_control SET state='paused',revision=3,generation=2;UPDATE catalog_enrichment_control SET state='active',revision=4,generation=3",'c2_pin_mismatch'],
  ['scope revision moved',"UPDATE catalog_enrichment_scope SET revision=9",'c2_pin_mismatch'],
 ]){
  const f=await imported();sqlite(f,sql);
  const out=await flip(f,b0);assert.equal(out.result.reason,reason,name);assert.equal(marker(f).mode,'closed',name);
 }
 {const f=await imported();sqlite(f,"UPDATE film_person_authority SET cutover='held',generation=3");assert.ok(['c2_not_active','unknown_state'].includes((await flip(f,b0)).result.reason),'Film/Person must be open');assert.equal(marker(f).mode,'closed');}
 {const f=await imported();assert.equal((await flip(f,b0,{control:1})).result.reason,'c2_pin_mismatch');}
 // an UNRELATED Ratings generation bump is allowed (the flip asserts the Ratings authority open, not its generation)
 // the original admission freeze: a late PUT to verified-films independent of the coordination manifest, a D1-only row, a changed row
 {const f=await imported();const lateObject=makeBucket(cohort());lateObject.put(ADMISSIONS,r2Admissions());const out=await flip(f,lateObject);assert.equal(out.result.reason,'admission_pin_mismatch');assert.equal(marker(f).mode,'closed');}
 {const f=await imported();sqlite(f,"UPDATE film_rated_admission SET year=1970 WHERE tmdb='101'");assert.equal((await flip(f,b0)).result.reason,'no_go');}
 // a manifest that is a VALID Ratings document with a correct hash but not the approved manifest (count 0, the original inventory digest, complete true): rejected before the batch
 {const f=await imported();const original=JSON.parse(rows(f,"SELECT body FROM ratings_document WHERE key='letterboxd/imports/documents-manifest.json'")[0].body);
  putDoc(f,'letterboxd/imports/documents-manifest.json',{schemaVersion:1,complete:true,count:0,inventorySha256:original.inventorySha256,keys:original.keys});
  const out=await flip(f,b0);assert.equal(out.result.reason,'manifest_not_exact');assert.equal(marker(f).mode,'closed');
  putDoc(f,'letterboxd/imports/documents-manifest.json',{schemaVersion:1,complete:true,count:0,inventorySha256:original.inventorySha256,keys:[]});
  assert.equal((await flip(f,b0)).result.reason,'manifest_not_exact','count/keys/digest disagree');}
 // a moved document missing from D1 / a part missing: parity or the document fence
 {const f=await imported();sqlite(f,"DELETE FROM ratings_document WHERE key='"+K2+"'");const out=await flip(f,b0);assert.equal(out.exit,3);assert.equal(out.result.reason,'parity_mismatch');assert.equal(marker(f).mode,'closed');}
 // real concurrent changes at the batch boundary: each refuses the WHOLE batch and the marker stays closed
 for(const [name,sql] of [
  ['paused C2 control',"UPDATE catalog_enrichment_control SET state='paused',revision=3,generation=2"],
  ['pending receipt',"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('q2','admit','rated_admission_retention','film','film:tmdb:101','"+A+"',0,2,'pending',1,'2026-11-28T09:00:00.000Z','2026-11-28T09:00:00.000Z','2026-11-28T09:00:00.000Z')"],
  ['older admission row changed (same count, same newest updated_at)',"UPDATE film_rated_admission SET archive_sha256='"+B+"' WHERE tmdb='101'"],
  ['P7: trusted claim dropped without touching film_rated_admission',"UPDATE film_external_id SET trusted=0 WHERE value='101'"],
  ['P7: redirect added',"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:103','film:tmdb:101','"+AT+"')"],
  ['link index changed',f=>putDoc(f,'letterboxd/facts/links.json',{'letterboxd:inf1':'f102','tmdb:102':'f102','letterboxd:dia1':'f103','tmdb:103':'f103','letterboxd:extra':'f999'})],
  ['fact record changed',f=>putDoc(f,'letterboxd/facts/films/f102.json',{links:{letterboxd:'inf1',tmdb:'102'},inferredPairs:[{kind:'inferred',letterboxd:'inf1',tmdb:'102'}],note:'x'})],
  ['Diary queue created after a positive absence',f=>putDoc(f,Op.DIARY_QUEUE_KEY,{films:{}})],
  ['Diary queue link intent after the initial read',f=>putDoc(f,Op.DIARY_QUEUE_KEY,{films:{x:{reason:'link_failed'}}})],
  ['failed receipt',f=>receipt(f,'q5','failed')],
  ['unknown receipt',f=>receipt(f,'q6','unknown')],
  ['moved document replaced',"UPDATE ratings_document SET body='{\"chunk\":9}', etag='"+sha256('{"chunk":9}')+"' WHERE key='"+K2+"'"],
  ['marker closure moved',"UPDATE letterboxd_admission_authority SET mode='r2',generation=2;UPDATE letterboxd_admission_authority SET mode='closed',generation=3"],
  ['scope changed',"UPDATE catalog_enrichment_scope SET revision=4"],
 ]){
  const f=await imported();let hit=false;
  const out=await flip(f,b0,{},{onBatch:async()=>{if(!hit){hit=true;if(typeof sql==='function')sql(f);else sqlite(f,sql);}}});
  assert.equal(out.exit,3,name);assert.ok(['predicate_refused','write_uncertain'].includes(out.result.reason),name+': '+out.result.reason);
  assert.equal(rows(f,'SELECT mode FROM letterboxd_admission_authority')[0].mode,name==='marker closure moved'?'closed':'closed',name+': the marker did not reach d1');
 }
 // the guard row is asserted to EXIST: with ratings_domain_cas emptied no assertion could trip, so the flip must still refuse
 {const f=await imported();const out=await flip(f,b0,{},{onBatch:async()=>{sqlite(f,'DELETE FROM ratings_domain_cas');}});assert.equal(out.exit,3);assert.equal(marker(f).mode,'closed','a missing guard row refuses');}
// the FINAL re-pins are the last reads before the batch: a change to the admissions object, or to a moved R2 document, after the whole audit refuses the flip
 {const f=await imported();const bucket=makeBucket(cohort());const realHead=bucket.head;let n=0;
  bucket.head=async key=>{if(key===ADMISSIONS&&++n===5)bucket.put(ADMISSIONS,r2Admissions());return realHead(key);};
  const out=await flip(f,bucket);assert.equal(out.result.reason,'admission_moved');assert.equal(out.result.details.reason,'final_repin');assert.equal(marker(f).mode,'closed');}
 {const f=await imported();const bucket=makeBucket(cohort());const realList=bucket.list;let starts=0;
  bucket.list=async o=>{if(!o.cursor&&++starts===3)bucket.put(K1,JSON.stringify({candidates:{}}));return realList(o);};
  const out=await flip(f,bucket);assert.equal(out.result.reason,'manifest_moved');assert.equal(marker(f).mode,'closed');}
  // success
 const f2=await imported();
 const registryBefore=makeBucket(cohort());
 const ok=await flip(f2,registryBefore);
 assert.equal(ok.exit,0,JSON.stringify(ok.result));
 assert.deepEqual({mode:marker(f2).mode,generation:marker(f2).generation},{mode:'d1',generation:2});
 assert.equal(marker(f2).activated_at,'2026-11-28T12:00:00.000Z');assert.equal(ok.result.after.marker.activatedAt,'2026-11-28T12:00:00.000Z','the readback includes activated_at');
 assert.deepEqual(ok.result.verified,{manifestExact:true,parityEqual:true,admissionObjectUnchanged:true,registryUnchanged:true});assert.equal(ok.result.irreversible,true);
 assert.equal((await run(f2,pins('reopen',P({generation:2})),null)).result.reason,'marker_not_closed');
 assert.equal((await run(f2,pins('rollback-import',P({generation:2})),null)).result.reason,'rollback_after_flip');
 assert.equal((await flip(f2,b0,{generation:2})).result.reason,'marker_not_closed');
 assert.throws(()=>sqlite(f2,"UPDATE letterboxd_admission_authority SET mode='closed',generation=3"),/one_way|chain/,'the trigger refuses d1 -> closed');
 assert.equal(rows(f2,"SELECT COUNT(DISTINCT key) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,4,'the D1 documents and the manifest stay');
}

// ===== 7. rollback-import and reopen: the rollback is verified from D1, not from the marker =====
{
 const f=await imported();
 assert.equal((await run(f,pins('reopen',P({generation:1})),null)).result.reason,'d1_copies_present','copies still in D1: no reopen');
 assert.equal((await run(f,pins('rollback-import',P({generation:9})),null)).result.reason,'generation_moved');
 // a closure race during the rollback: the pinned batch refuses, the copies stay, and it is NOT reported as rolled back
 let hit=false;
 const racing=await run(f,pins('rollback-import',P({generation:1})),null,{onBatch:async()=>{if(!hit){hit=true;sqlite(f,"UPDATE letterboxd_admission_authority SET mode='r2',generation=2;UPDATE letterboxd_admission_authority SET mode='closed',generation=3");}}});
 assert.notEqual(racing.exit,0);assert.equal(rows(f,"SELECT COUNT(DISTINCT key) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,4,'nothing was deleted');
 sqlite(f,"UPDATE letterboxd_admission_authority SET mode='r2',generation=4");sqlite(f,"UPDATE letterboxd_admission_authority SET mode='closed',generation=5");
 const out=await run(f,pins('rollback-import',P({generation:5})),null);
 assert.equal(out.exit,0,JSON.stringify(out.result));assert.deepEqual(out.result.d1Copies,{documents:0});
 assert.equal(rows(f,"SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,0);
 const reopened=await run(f,pins('reopen',P({generation:5})),null);
 assert.equal(reopened.exit,0,JSON.stringify(reopened.result));assert.deepEqual(marker(f),{mode:'r2',generation:6,activated_at:null});
}

// ===== 7b. helper batches assert the guard row; the reopen fences the absence of every moved document =====
{
 // a competing import in the SAME closed generation lands before the reopen commits: the reopen batch refuses it
 const f=closedFresh();let hit=false;
 const out=await run(f,pins('reopen',P({generation:1})),null,{onBatch:async()=>{if(!hit){hit=true;putDoc(f,K1,{schemaVersion:1,candidates:{}});}}});
 assert.equal(out.exit,3);assert.equal(out.result.reason,'predicate_refused');assert.equal(marker(f).mode,'closed','the marker did not reopen over a fresh copy');
 // missing CAS row: the pinned helper batches still refuse (the assertion cannot be a no-op)
 const g=closedFresh();let gone=false;
 const refused=await imp(g,b0,{},{onBatch:async()=>{if(!gone){gone=true;sqlite(g,'DELETE FROM ratings_domain_cas');}}});
 assert.notEqual(refused.exit,0);assert.equal(rows(g,"SELECT COUNT(*) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,0,'an import with a missing guard row writes nothing');
 const h=await imported();let removed=false;
 const rb=await run(h,pins('rollback-import',P({generation:1})),null,{onBatch:async()=>{if(!removed){removed=true;sqlite(h,'DELETE FROM ratings_domain_cas');}}});
 assert.notEqual(rb.exit,0);assert.equal(rows(h,"SELECT COUNT(DISTINCT key) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,4,'a rollback with a missing guard row deletes nothing');
 // a competing import racing the reopen when copies are already absent is the first case; with copies present the reopen refuses before the batch
 assert.equal((await run(await imported(),pins('reopen',P({generation:1})),null)).result.reason,'d1_copies_present');
}

// ===== 7c. a COMMITTED flip whose postcondition fails is an explicit committed-but-unverified STOP; the marker stays d1 =====
{
 const after=async(change)=>{
  const f=await imported();const post=makeBucket(cohort());const realHead=post.head,realList=post.list;let done=false;
  post.head=async key=>{if(marker(f).mode==='d1'&&!done&&change.head){done=true;change.head(post,f);}return realHead(key);};
  post.list=async o=>{if(marker(f).mode==='d1'&&!done&&change.list){done=true;change.list(post,f);}return realList(o);};
  const out=await flip(f,post);return {f,out};
 };
 for(const [name,change,expectField,expectValue] of [
  ['the admissions object moved after the flip',{head:post=>post.put(ADMISSIONS,r2Admissions())},'violations','admissions_object_moved'],
  ['an R2 moved document drifted after the flip',{list:post=>post.put(K1,JSON.stringify({candidates:{z:{state:'verified'}}}))},'violations','r2_frozen_moved'],
  ['natural D1 traffic changed a moved document after the flip',{list:(post,f)=>putDoc(f,K1,{schemaVersion:1,candidates:{c1:{state:'verified'},natural:{state:'verified'}}})},'unproven','d1_moved_after_flip'],
 ]){
  const {f,out}=await after(change);
  assert.equal(out.exit,3,name);assert.equal(out.result.reason,'committed_unverified',name+': '+JSON.stringify(out.result));
  assert.equal(out.result.writeState,'committed');assert.equal(out.result.writes,true);assert.equal(out.result.retry,false,'no retry');
  assert.equal(out.result.details.committed,true);assert.deepEqual({mode:out.result.details.marker.mode,generation:out.result.details.marker.generation},{mode:'d1',generation:2});assert.equal(out.result.details.marker.activatedAt,'2026-11-28T12:00:00.000Z');
  assert.ok(out.result.details[expectField].includes(expectValue),name+': '+JSON.stringify(out.result.details));
  assert.equal(marker(f).mode,'d1','no rollback: the marker remains d1 ('+name+')');
 }
}

// ===== 7d. an ACKNOWLEDGED batch with an unavailable readback is committed-but-unverified; transport unreadability is not a proven violation =====
{
 for(const [name,make] of [
  ['flip',async()=>{const f=await imported();return {f,argv:pins('flip',P({generation:1,admission:ADMISSION_PIN,manifest:MANIFEST})),bucket:b0,expected:{mode:'d1',generation:2}};}],
  ['close',async()=>{const f=fresh();return {f,argv:pins('close',P({admission:ADMISSION_PIN})),bucket:b0,expected:{mode:'closed',generation:1}};}],
 ]){
  const {f,argv,bucket,expected}=await make();let acknowledged=false;
  const out=await run(f,argv,bucket,{onBatch:async()=>{acknowledged=true;},onQuery:async()=>{if(acknowledged)throw new Error('read unavailable');}});
  assert.equal(out.exit,3,name);assert.equal(out.result.reason,'committed_unverified',name+': '+JSON.stringify(out.result));
  assert.equal(out.result.writeState,'committed',name);assert.equal(out.result.writes,true);assert.equal(out.result.retry,false);
  assert.equal(out.result.details.committed,true);assert.equal(out.result.details.observedMarker,null,'the observed readback is explicitly unknown');assert.equal(out.result.details.readback,'unavailable');
  assert.deepEqual({mode:out.result.details.expectedMarker.mode,generation:out.result.details.expectedMarker.generation},expected,name);
  assert.equal(marker(f).mode,expected.mode,name+': the effect is real');
 }
 // post-flip: a TRANSPORT failure reading the manifest proves nothing (unproven); a damaged manifest is a proven violation
 {const f=await imported();let flipped=false;
  const out=await run(f,pins('flip',P({generation:1,admission:ADMISSION_PIN,manifest:MANIFEST})),b0,{onBatch:async()=>{flipped=true;},onQuery:async text=>{if(flipped&&text.includes('documents-manifest.json'))throw new Error('transport');}});
  assert.equal(out.result.reason,'committed_unverified');assert.ok(out.result.details.unproven.includes('manifest_unreadable'));assert.ok(!out.result.details.violations.includes('manifest_check_failed'),'not a proven violation');assert.equal(out.result.details.verified.manifestExact,null);assert.equal(marker(f).mode,'d1');}
 {const f=await imported();let flipped=false,damaged=false;
  const out=await run(f,pins('flip',P({generation:1,admission:ADMISSION_PIN,manifest:MANIFEST})),b0,{onBatch:async()=>{flipped=true;},onQuery:async text=>{if(flipped&&!damaged&&text.includes('documents-manifest.json')){damaged=true;sqlite(f,"UPDATE ratings_document SET body='{}' WHERE key='letterboxd/imports/documents-manifest.json'");}}});
  assert.equal(out.result.reason,'committed_unverified');assert.ok(out.result.details.violations.includes('manifest_check_failed'),JSON.stringify(out.result.details));assert.equal(out.result.details.verified.manifestExact,false);assert.equal(marker(f).mode,'d1');}
}

// ===== 8. the production transports (mocked, no live request): strict D1 reads, the bounded S3 listing, no write retry =====
{
 const ok=body=>({ok:true,status:200,json:async()=>body});
 const target={endpoint:'https://api.example.test/client/v4',accountId:'8d9331889a693d328ef306692adf9d24',apiToken:'t'};
 // a malformed SUCCESSFUL answer (no result array) must be an error for the strict read, never an empty result
 const adapter=createD1Adapter({target,databaseId:'db',retries:0,fetchImpl:async()=>ok({success:true,result:[{success:true}]})});
 const {strictBinding}=await import('../scripts/catalog-enrichment-activation-production.mjs');
 const {createPublishedBinding}=await import('../scripts/published-epg-production.mjs');
 const strict=strictBinding(createPublishedBinding(adapter),adapter);
 await assert.rejects(()=>strict.prepare('SELECT 1').bind().all(),/result rows array|no result/i);
 const lenient=createPublishedBinding(adapter);
 assert.deepEqual((await lenient.prepare('SELECT 1').bind().all()).results,[],'the non-strict binding would have read it as empty: that is why the operator uses the strict one');
 // `retries: 0`: a failing read is not repeated
 let calls=0;const failing=createD1Adapter({target,databaseId:'db',retries:0,fetchImpl:async()=>{calls++;return {ok:false,status:503,json:async()=>({success:false})};}});
 await assert.rejects(()=>failing.allStrict('SELECT 1')).catch(()=>{});assert.equal(calls,1,'one request, no retry');
 // the S3 listing: a page at a time. A truncated page without a continuation token or with a repeated one is an incomplete listing
 const xml=(keys,{truncated=false,next=null}={})=>'<?xml version="1.0"?><ListBucketResult><IsTruncated>'+truncated+'</IsTruncated>'+(next?'<NextContinuationToken>'+next+'</NextContinuationToken>':'')+keys.map(key=>'<Contents><Key>'+key+'</Key><Size>1</Size><ETag>"x"</ETag></Contents>').join('')+'</ListBucketResult>';
 const store=pages=>{let n=0;return createS3Store({credentials:{accountId:'8d9331889a693d328ef306692adf9d24',accessKeyId:'k',secretAccessKey:'s',bucket:'iptv',endpoint:'https://acc.r2.example.test'},fetchImpl:async()=>{const page=pages[Math.min(n++,pages.length-1)];return {ok:true,status:200,headers:new Headers(),text:async()=>page,body:{cancel:async()=>{}}};}});};
 const listed=await Op.bucketOf(store([xml(['letterboxd/imports/a'],{truncated:true,next:'T1'}),xml(['letterboxd/imports/b'])])).list({prefix:'letterboxd/imports/'});
 assert.equal(listed.truncated,true);assert.equal(listed.cursor,'T1');
 const noToken=Op.bucketOf(store([xml(['letterboxd/imports/a'],{truncated:true})]));
 await assert.rejects(()=>noToken.list({prefix:'letterboxd/imports/'}));
 const repeat=Op.bucketOf(store([xml(['a'],{truncated:true,next:'T1'}),xml(['a'],{truncated:true,next:'T1'})]));
 const first=await repeat.list({prefix:'p/'});
 await assert.rejects(()=>repeat.list({prefix:'p/',cursor:first.cursor}),error=>error.reason==='listing_incomplete');
 // the importer's page bound applies through the page-at-a-time bucket: a listing that never ends is truncated and blocks the plan
 const {MAX_LIST_PAGES,inventory,planImport}=await import('../src/letterboxd-admission-documents-import.js');
 let pageNo=0;const endless=Op.bucketOf({listPage:async()=>({objects:[{key:'letterboxd/imports/z'+(pageNo)}],truncated:true,cursor:'c'+(++pageNo)}),get:async()=>null,head:async()=>null});
 const snapshot=await inventory(endless);assert.equal(snapshot.truncated,true);assert.equal(planImport(snapshot).blocked[0].reason,'inventory_truncated');assert.ok(pageNo>=MAX_LIST_PAGES);
}

// ===== 8b. the PRODUCTION binding end to end: the real REST adapter over a mocked transport that answers from sqlite (28 Nov 2026: the first production import stopped on `db.prepare(sql).all()`) =====
{
 // a D1 REST stand-in: POST /query with {sql} (a read) or {batch:[{sql}]} (reads or ONE transaction), answering like D1 (a failing statement is HTTP 400 with the message)
 const restOver=file=>async(url,options={})=>{
  const respond=(status,body)=>({ok:status<400,status,json:async()=>body});
  if(options.method==='GET')return respond(200,{success:true,result:{uuid:'db',name:'iptv'}});
  const body=JSON.parse(options.body);
  const run=(text,json)=>sqliteSync([...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
  const rowsOf=text=>{const r=run(text,true);if(r.status!==0)throw new Error(r.stderr.trim());const o=r.stdout.trim();return o?JSON.parse(o):[];};
  try{
   if(typeof body.sql==='string'){const text=body.sql.trim();if(/^select\b/i.test(text)&&!text.slice(0,-1).includes(';'))return respond(200,{success:true,result:[{success:true,results:rowsOf(text),meta:{rows_written:0}}]});const r=run('BEGIN;\n'+text+'\nCOMMIT;');if(r.status!==0)throw new Error(r.stderr.trim());return respond(200,{success:true,result:[{success:true}]});}
   const items=body.batch.map(item=>item.sql);
   if(items.every(text=>/^\s*select\b/i.test(text)))return respond(200,{success:true,result:items.map(text=>({success:true,results:rowsOf(text),meta:{rows_written:0}}))});
   const r=run('BEGIN;\n'+items.join('\n')+'\nCOMMIT;');if(r.status!==0)throw new Error(r.stderr.trim());
   return respond(200,{success:true,result:items.map(()=>({success:true}))});
  }catch(error){return respond(400,{success:false,errors:[{message:String(error.message)}]});}
 };
 const via=file=>{const adapter=createD1Adapter({target:{endpoint:'https://api.example.test/client/v4',accountId:'8d9331889a693d328ef306692adf9d24',apiToken:'t'},databaseId:'db',retries:0,fetchImpl:restOver(file)});return Op.productionBinding(adapter);};
 const prod=(file,argv,bucket)=>Op.runLetterboxdAdmissionCutover({argv:['node','op',...argv],deps:{binding:via(file),bucket},now:NOW});
 // the whole path through the production binding: close, import (post-check parity), read-only parity go, flip, and the strict reads on every step
 const f=fresh();
 const c=await prod(f,pins('close',P({admission:ADMISSION_PIN})),b0);assert.equal(c.exit,0,JSON.stringify(c.result));assert.equal(marker(f).mode,'closed');
 const i=await prod(f,pins('import',P({generation:1,admission:ADMISSION_PIN,manifest:MANIFEST})),b0);assert.equal(i.exit,0,'the import post-check (verifyParity) runs on the production binding: '+JSON.stringify(i.result));assert.equal(i.result.parity,'equal');assert.equal(i.result.manifestExact,true);
 const p=await prod(f,['--target','iptv','--parity'],b0);assert.equal(p.exit,0,JSON.stringify(p.result));assert.equal(p.result.go,true);assert.equal(p.result.dataParityGo,true);assert.equal(p.result.readiness.go,true);
 const fl=await prod(f,pins('flip',P({generation:1,admission:ADMISSION_PIN,manifest:MANIFEST})),b0);assert.equal(fl.exit,0,JSON.stringify(fl.result));assert.equal(marker(f).mode,'d1');assert.deepEqual(fl.result.verified,{manifestExact:true,parityEqual:true,admissionObjectUnchanged:true,registryUnchanged:true});
 // the direct forms keep the STRICT contract: a malformed answer is an error, never an empty result
 const adapter=createD1Adapter({target:{endpoint:'https://api.example.test/client/v4',accountId:'8d9331889a693d328ef306692adf9d24',apiToken:'t'},databaseId:'db',retries:0,fetchImpl:async()=>({ok:true,status:200,json:async()=>({success:true,result:[{success:true}]})})});
 await assert.rejects(()=>Op.productionBinding(adapter).prepare('SELECT 1').all(),/result rows array|no result/i);
 await assert.rejects(()=>Op.productionBinding(adapter).prepare('SELECT 1').first(),/result rows array|no result/i);
 // the empty-cohort import of 28 Nov 2026 (no moved document, only the manifest) through the same binding
 const empty=makeBucket({[ADMISSIONS]:r2Admissions(),'letterboxd/imports/registry.json':'{}'});
 const emptyPlan=(await run(fresh(),['--target','iptv','--status'],empty)).result;assert.equal(emptyPlan.r2.documents,0);
 const g=fresh();assert.equal((await prod(g,pins('close',P({admission:emptyPlan.freeze.pin})),empty)).exit,0);
 const e=await prod(g,pins('import',P({generation:1,admission:emptyPlan.freeze.pin,manifest:emptyPlan.r2.manifestSha256})),empty);assert.equal(e.exit,0,JSON.stringify(e.result));assert.equal(e.result.imported,0);assert.equal(e.result.manifest,'written');
 assert.equal(rows(g,"SELECT COUNT(DISTINCT key) AS n FROM ratings_document WHERE key LIKE 'letterboxd/imports/%'")[0].n,1,'only the empty manifest');
}

// ===== 9. the bytes pin covers the modules that run; the operator is not part of the Worker =====
{
 assert.equal(Op.bytesDigest().files,15);assert.match(BYTES,/^[0-9a-f]{64}$/);
 for(const name of fs.readdirSync('src',{recursive:true}))if(/\.(js|mjs)$/.test(name))assert.ok(!/letterboxd-admission-(cutover-production|freeze-audit)/.test(fs.readFileSync(path.join('src',name),'utf8')),name+' must not import the operator');
 const source=fs.readFileSync('scripts/letterboxd-admission-cutover-production.mjs','utf8');
 assert.ok(!/process\.env\.[A-Z_]*TOKEN|console\.log/.test(source),'nothing is logged');
 assert.ok(/retries:0/.test(source),'the REST adapter of the production path does not retry');
}
console.log('letterboxd-admission-cutover-operator: ok');
