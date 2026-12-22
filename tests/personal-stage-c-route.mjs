// AIR-913: after Stage C is open, Ratings control writes go through the I5b rows.
// The fenced letterboxd/ratings/run.json document is not written. Scratch D1 only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {world,sql,one,rows} from './personal-control-support.mjs';
import * as PersonalStageC from '../src/personal-stage-c-route.js';
import * as PersonalGuards from '../src/personal-guards.js';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {putOwned,readOwned,readRatingsRun,listAdmissionArchives} from '../src/ratings-d1.js';
import * as RatingsD1 from '../src/ratings-d1.js';
import * as LetterboxdAdmissionAuthority from '../src/letterboxd-admission-authority.js';
import * as PersonalControl from '../src/personal-control.js';
import * as PersonalStageA from '../src/personal-stage-a-route.js';
import * as PersonalFacts from '../src/personal-facts.js';

const WORKING=fs.readFileSync('migrations/staged/personal-sync-run-working.sql','utf8');
const RUN_KEY='letterboxd/ratings/run.json';
const EXECUTOR_KEY='letterboxd/ratings/executor.json';
const DIARY_KEY='letterboxd/facts/scans/diary-identity.json';

function runRecord(over={}){
 const at='2026-12-21T03:30:00.000Z';
 return {schemaVersion:1,runId:'run-stage-c-1',trigger:'scheduled',state:'running',phase:'diary',lease:{step:null,expiresAt:null},slotKey:'2026-12-21T0430',startedAt:at,updatedAt:at,lastStepAt:null,finishedAt:null,closedAt:null,checkpoint:{diaryPagesRead:0,diaryNextPage:1,diaryMode:'incremental',removalChecked:0,legacyPagesLinked:0},pinned:{programmeRunId:null,removalPending:0},outcome:null,cause:null,interruptedPhase:null,diary:null,removal:null,isolation:null,lastStartAt:at,recent:[],...over};
}

function documentBody(file,key){
 const parts=rows(file,"SELECT body FROM ratings_document WHERE key='"+key+"' ORDER BY part");
 return parts.length?parts.map(row=>row.body).join(''):null;
}

{
 const built=fs.readFileSync('build.mjs','utf8');
 assert.match(built,/personal-control\.js/);
 assert.match(built,/personal-stage-c-route\.js/);
 assert.match(built,/personal-diary\.js/);
 assert.match(built,/personal-stage-b-route\.js/);
 assert.equal(/personal-diary-cutover/.test(built),false);
}

// Before the flip the route stays out of the way and the document writer still owns run.json.
{
 const w=world({stageC:false});
 sql(w.file,WORKING);
 globalThis.PersonalStageC=PersonalStageC;
 globalThis.PersonalGuards=PersonalGuards;
 const marker=await PersonalStageC.stageCMarker(w.env);
 assert.equal(marker.authority,'legacy');
 const saved=await putOwned(w.env,RUN_KEY,null,{schemaVersion:1,runId:'legacy-run',state:'finished',phase:'done'});
 assert.ok(saved.saved);
 assert.ok(documentBody(w.file,RUN_KEY));
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_sync_run').n,0);
}

// C open, column absent: writes fail closed and do not fall back to the fenced document.
{
 const w=world();
 globalThis.PersonalStageC=PersonalStageC;
 let failed=null;
 try{await putOwned(w.env,RUN_KEY,null,runRecord());}catch(error){failed=error;}
 assert.equal(failed?.code,'ratings_domain_unavailable');
 assert.equal(documentBody(w.file,RUN_KEY),null);
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_sync_run').n,0);
}

// C open with working_json: the live run record round-trips on personal_sync_run and run.json stays unwritten.
{
 const w=world();
 sql(w.file,WORKING);
 globalThis.PersonalStageC=PersonalStageC;
 globalThis.PersonalGuards=PersonalGuards;
 const first=runRecord();
 const saved=await putOwned(w.env,RUN_KEY,null,first);
 assert.ok(saved.saved,JSON.stringify(saved));
 assert.equal(documentBody(w.file,RUN_KEY),null);
 const stored=one(w.file,"SELECT run_id,state,working_json FROM personal_sync_run WHERE run_id='run-stage-c-1'");
 assert.equal(stored.state,'running');
 assert.equal(JSON.parse(stored.working_json).slotKey,'2026-12-21T0430');
 const read=await readOwned(w.env,RUN_KEY);
 assert.equal(read.value.slotKey,'2026-12-21T0430');
 assert.equal(read.etag,saved.saved.etag);
 const leased={...read.value,lease:{step:'step-1',expiresAt:'2026-12-21T03:33:00.000Z'},updatedAt:'2026-12-21T03:30:01.000Z'};
 const next=await putOwned(w.env,RUN_KEY,read.etag,leased);
 assert.ok(next.saved);
 assert.equal((await readRatingsRun(w.env)).value.lease.step,'step-1');
 assert.equal(documentBody(w.file,RUN_KEY),null);
 const stale=await putOwned(w.env,RUN_KEY,read.etag,{...leased,updatedAt:'2026-12-21T03:30:02.000Z'});
 assert.equal(stale.saved,null);
 assert.equal(stale.refused,true);
}

// A finished imported run with NULL working_json is readable; a new start writes working_json.
{
 const w=world();
 sql(w.file,WORKING);
 sql(w.file,"INSERT INTO personal_sync_run (run_id,trigger,state,phase,epoch,lease_step,lease_expires_at,publication_mode,diary_pages_read,checkpoint_diary_next_page,checkpoint_diary_mode,outcome,cause,interrupted_phase,isolation_json,last_error_at,last_error_phase,last_error_message,started_at,updated_at,finished_at,closed_at,rev,working_json) VALUES ('imported-run','scheduled','error','done',0,NULL,NULL,NULL,0,1,'incremental','error','step_failed',NULL,NULL,NULL,NULL,NULL,'2026-12-20T03:30:00.000Z','2026-12-20T03:31:00.000Z','2026-12-20T03:31:00.000Z','2026-12-20T03:31:00.000Z',1,NULL);");
 globalThis.PersonalStageC=PersonalStageC;
 const current=await readOwned(w.env,RUN_KEY);
 assert.equal(current.value.runId,'imported-run');
 assert.equal(current.value.state,'error');
 const started=await putOwned(w.env,RUN_KEY,current.etag,runRecord({runId:'run-stage-c-2'}));
 assert.ok(started.saved);
 assert.equal(one(w.file,"SELECT state FROM personal_sync_run WHERE run_id='imported-run'").state,'error');
 assert.equal(JSON.parse(one(w.file,"SELECT working_json FROM personal_sync_run WHERE run_id='run-stage-c-2'").working_json).slotKey,'2026-12-21T0430');
 assert.equal(documentBody(w.file,RUN_KEY),null);
}

// Executor and diary identity write I5b rows. The executor fence follows the row revision.
{
 const w=world();
 sql(w.file,WORKING);
 globalThis.PersonalStageC=PersonalStageC;
 const executor={schemaVersion:1,mode:'external',target:null,epoch:0,drain:null};
 const saved=await putOwned(w.env,EXECUTOR_KEY,null,executor);
 assert.ok(saved.saved);
 assert.equal(one(w.file,'SELECT mode,rev FROM personal_executor WHERE id=1').mode,'external');
 assert.equal(documentBody(w.file,EXECUTOR_KEY),null);
 const diary={schemaVersion:1,films:{Ab12:{reason:'linking',class:'intent',attempts:0,streak:0,queuedAt:'2026-12-21T03:30:00.000Z',slug:'a-film'}},backlog:{}};
 const diarySaved=await putOwned(w.env,DIARY_KEY,null,diary);
 assert.ok(diarySaved.saved,JSON.stringify(diarySaved));
 assert.equal(one(w.file,"SELECT reason FROM personal_diary_identity WHERE lid='Ab12'").reason,'linking');
 assert.equal(documentBody(w.file,DIARY_KEY),null);
 // AIR-1008: removing the last entry commits a table with no row. That is a saved write, so the caller does not repeat it and report a conflict.
 const emptied=await putOwned(w.env,DIARY_KEY,diarySaved.saved.etag,{schemaVersion:1,films:{},backlog:{}});
 assert.ok(emptied.saved,JSON.stringify(emptied));
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_diary_identity').n,0);
 // AIR-1008: an id moves from the backlog to an entry and back in one write (its row is deleted once).
 const record={slug:'a-film',queuedAt:'2026-12-21T03:30:00.000Z',attempts:0};
 const queued=await putOwned(w.env,DIARY_KEY,emptied.saved.etag,{schemaVersion:1,films:{},backlog:{Ab12:record}});
 assert.ok(queued.saved,JSON.stringify(queued));
 const taken=await putOwned(w.env,DIARY_KEY,(await readOwned(w.env,DIARY_KEY)).etag,{schemaVersion:1,films:diary.films,backlog:{}});
 assert.ok(taken.saved,JSON.stringify(taken));
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_diary_identity').n,1);assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_diary_backlog').n,0);
 const back=await putOwned(w.env,DIARY_KEY,(await readOwned(w.env,DIARY_KEY)).etag,{schemaVersion:1,films:{},backlog:{Ab12:record}});
 assert.ok(back.saved,JSON.stringify(back));
 assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_diary_identity').n,0);assert.equal(one(w.file,'SELECT COUNT(*) AS n FROM personal_diary_backlog').n,1);
 const fenced={...w.env,ratingsFence:{key:EXECUTOR_KEY,etag:saved.saved.etag}};
 const runSaved=await putOwned(fenced,RUN_KEY,null,runRecord({runId:'run-fenced'}));
 assert.ok(runSaved.saved);
 const moved=await putOwned(w.env,EXECUTOR_KEY,saved.saved.etag,{...executor,epoch:1,changedAt:'2026-12-21T03:40:00.000Z'});
 assert.ok(moved.saved);
 const refused=await putOwned(fenced,RUN_KEY,runSaved.saved.etag,runRecord({runId:'run-fenced',updatedAt:'2026-12-21T03:41:00.000Z'}));
 assert.equal(refused.saved,null);
 assert.equal(refused.refused,true);
}

// A recorded flip that is not open fails closed and does not read the frozen document as authority.
{
 const w=world({stageCState:'held'});
 sql(w.file,WORKING);
 sql(w.file,"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('"+RUN_KEY+"',0,'{\"runId\":\"frozen\"}','abc','2026-12-21T00:00:00.000Z');");
 globalThis.PersonalStageC=PersonalStageC;
 let failed=null;
 try{await readOwned(w.env,RUN_KEY);}catch(error){failed=error;}
 assert.equal(failed?.code,'ratings_domain_unavailable');
}

// Without the Worker route loaded, the legacy document writer still refuses a C key after the flip.
{
 const w=world();
 delete globalThis.PersonalStageC;
 const saved=await putOwned(w.env,RUN_KEY,null,runRecord());
 assert.equal(saved.saved,null);
 assert.equal(saved.refused,true);
 assert.equal(documentBody(w.file,RUN_KEY),null);
}

// G5: a recorded C flip with no Worker route does not read a planted frozen C document.
{
 const w=world();
 delete globalThis.PersonalStageC;
 sql(w.file,"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('"+RUN_KEY+"',0,'{\"runId\":\"frozen\"}','abc','2026-12-21T00:00:00.000Z');");
 let failed=null;
 try{await readOwned(w.env,RUN_KEY);}catch(error){failed=error;}
 assert.equal(failed?.code,'ratings_domain_unavailable');
 assert.equal(documentBody(w.file,RUN_KEY),'{"runId":"frozen"}');
}

const CANDIDATES_SQL=fs.readFileSync('migrations/staged/personal-import-chunk-candidates.sql','utf8');
const SHA='a'.repeat(64);
const MANIFEST_KEY='letterboxd/imports/documents-manifest.json';

// G5: C open does not serve migration.json or leftover admission keys from ratings_document.
{
 const w=world();
 sql(w.file,WORKING);
 sql(w.file,"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/ratings/migration.json',0,'{\"dead\":true}','abc','2026-12-21T00:00:00.000Z');");
 sql(w.file,"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/imports/"+SHA+"/chunks/0.intent.json',0,'{\"dead\":true}','abc','2026-12-21T00:00:00.000Z');");
 sql(w.file,"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/imports/"+SHA+"/chunks/0.candidates.json',0,'{\"dead\":true}','abc','2026-12-21T00:00:00.000Z');");
 sql(w.file,"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('"+RUN_KEY+"',0,'{\"runId\":\"frozen\"}','abc','2026-12-21T00:00:00.000Z');");
 globalThis.PersonalStageC=PersonalStageC;
 const migration=await readOwned(w.env,'letterboxd/ratings/migration.json');
 assert.equal(migration.value,null);
 assert.equal(await PersonalStageC.stageCDocumentsRetired(w.env),true);
 const leftover=await readOwned(w.env,'letterboxd/imports/'+SHA+'/chunks/0.intent.json',{admission:true});
 assert.equal(leftover.value,null);
 const frozenRun=await readOwned(w.env,RUN_KEY);
 assert.equal(frozenRun.value,null);
 const frozenCandidates=await readOwned(w.env,'letterboxd/imports/'+SHA+'/chunks/0.candidates.json',{admission:true});
 assert.equal(frozenCandidates.value,null);
}

function admissionD1(file){
 sql(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-12-21T00:00:00.000Z';");
}

function docsAdapter(){
 const ctx=vm.createContext({RatingsD1,LetterboxdAdmissionAuthority,PersonalStageC,JSON,Object,Number,Promise,Error,Date,Map,Set,structuredClone,TextEncoder,Uint8Array,crypto:webcrypto});
 vm.runInContext(scoped('src/letterboxd-admission-documents.js','LetterboxdAdmissionDocuments'),ctx);
 return vm.runInContext('LetterboxdAdmissionDocuments',ctx);
}

// Held Stage C fails closed for archive listing and does not list frozen documents.
{
 const w=world({stageCState:'held'});
 sql(w.file,WORKING);
 sql(w.file,"INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/imports/"+SHA+"/rated-candidates.json',0,'{\"schemaVersion\":1}','abc','2026-12-21T00:00:00.000Z');");
 globalThis.PersonalStageC=PersonalStageC;
 let failed=null;
 try{await listAdmissionArchives(w.env,10);}catch(error){failed=error;}
 assert.equal(failed?.code,'ratings_domain_unavailable');
}

// Rated CAS writes I5b without a leftover frozen documents-manifest document.
{
 const w=world();
 sql(w.file,WORKING);
 admissionD1(w.file);
 globalThis.PersonalStageC=PersonalStageC;
 globalThis.RatingsD1=RatingsD1;
 globalThis.LetterboxdAdmissionAuthority=LetterboxdAdmissionAuthority;
 await PersonalControl.publishDocumentsManifest(w.env,{keys:[`letterboxd/imports/${'c'.repeat(64)}/rated-candidates.json`]});
 assert.equal(documentBody(w.file,MANIFEST_KEY),null);
 const Docs=docsAdapter();
 const key=`letterboxd/imports/${SHA}/rated-candidates.json`;
 const written=await Docs.casDocument(w.env,key,{schemaVersion:1,archiveSha256:SHA,generatedAt:'2026-12-21T03:30:00.000Z',revision:0,candidates:{},checkpoint:{cursor:null,stopped:null}},current=>{
  const next=current||{schemaVersion:1,archiveSha256:SHA,generatedAt:'2026-12-21T03:30:00.000Z',revision:0,candidates:{},checkpoint:{cursor:null,stopped:null}};
  next.candidates={Ab12:{state:'pending',observedAt:'2026-12-21T03:30:00.000Z',sourceAttempts:0,registeredAt:'2026-12-21T03:30:00.000Z'}};
  return next;
 });
 assert.equal(written.changed,true,JSON.stringify(written));
 assert.equal(one(w.file,"SELECT state FROM personal_rated_candidate WHERE archive_sha256='"+SHA+"' AND code='Ab12'").state,'pending');
 assert.equal(documentBody(w.file,key),null);
}

// Candidates write fails closed without the staged table, then lands on the staged carrier.
{
 const w=world();
 sql(w.file,WORKING);
 admissionD1(w.file);
 globalThis.PersonalStageC=PersonalStageC;
 globalThis.RatingsD1=RatingsD1;
 await PersonalControl.publishDocumentsManifest(w.env,{keys:[`letterboxd/imports/${'c'.repeat(64)}/rated-candidates.json`]});
 const Docs=docsAdapter();
 const key=`letterboxd/imports/${SHA}/chunks/0.candidates.json`;
 const body={schemaVersion:1,kind:'candidates',archiveSha256:SHA,chunk:0,itemsHash:'b'.repeat(64),origin:{archiveSha256:SHA,generatedAt:'2026-12-21T03:30:00.000Z',generatedAtSource:'archive_name'},codes:['Ab12'],registered:['Ab12'],kept:[],committedAt:'2026-12-21T03:31:00.000Z'};
 let missing=null;
 try{await Docs.casDocument(w.env,key,null,()=>body);}catch(error){missing=error;}
 assert.equal(missing?.code,'ratings_domain_unavailable');
 sql(w.file,CANDIDATES_SQL);
 const saved=await Docs.casDocument(w.env,key,null,()=>body);
 assert.equal(saved.changed,true,JSON.stringify(saved));
 assert.equal(one(w.file,"SELECT items_hash FROM personal_import_chunk_candidates WHERE archive_sha256='"+SHA+"' AND chunk_no=0").items_hash,'b'.repeat(64));
 assert.equal(documentBody(w.file,key),null);
 const read=await Docs.readDocument(w.env,key);
 assert.equal(read.value.itemsHash,'b'.repeat(64));
}

// Live baseline commit after C writes I5b intent, item and receipt rows, not the fenced documents.
{
 const w=world();
 sql(w.file,WORKING);
 admissionD1(w.file);
 sql(w.file,"INSERT INTO film_external_id VALUES ('film:a','tmdb','101',1,0,NULL),('film:a','letterboxd','lidA',1,0,NULL);");
 globalThis.PersonalStageC=PersonalStageC;
 globalThis.PersonalStageA=PersonalStageA;
 globalThis.PersonalControl=PersonalControl;
 globalThis.PersonalFacts=PersonalFacts;
 globalThis.RatingsD1=RatingsD1;
 globalThis.LetterboxdAdmissionAuthority=LetterboxdAdmissionAuthority;
 await PersonalControl.publishDocumentsManifest(w.env,{keys:[`letterboxd/imports/${'c'.repeat(64)}/rated-candidates.json`]});
 const ctx=vm.createContext({crypto:webcrypto,TextEncoder,console,Date,JSON,Map,Set,URL,PersonalStageC,PersonalStageA,PersonalControl,PersonalFacts,RatingsD1,LetterboxdAdmissionAuthority,LetterboxdAdmissionDocuments:docsAdapter()});
 vm.runInContext(fs.readFileSync('src/letterboxd-facts.js','utf8')+';LetterboxdFacts',ctx);
 const Facts=vm.runInContext('LetterboxdFacts',ctx);
 const origin={archiveSha256:SHA,generatedAt:'2026-12-20T03:30:00.000Z',generatedAtSource:'archive_name'};
 const items=[{lid:'lidA',tmdb:'101',facts:{rating:4,watched:true},effectiveOn:{}}];
 const committed=await Facts.commitBaselineChunk(w.env,{origin,chunk:0,items});
 assert.equal(committed.replay,false,JSON.stringify(committed));
 assert.equal(one(w.file,"SELECT COUNT(*) AS n FROM personal_import_intent WHERE archive_sha256='"+SHA+"' AND chunk_no=0").n,1);
 assert.equal(one(w.file,"SELECT state FROM personal_import_chunk_item WHERE archive_sha256='"+SHA+"' AND chunk_no=0 AND lid='lidA'").state,'applied');
 assert.equal(one(w.file,"SELECT COUNT(*) AS n FROM personal_import_receipt WHERE archive_sha256='"+SHA+"' AND chunk_no=0").n,1);
 assert.equal(documentBody(w.file,'letterboxd/imports/'+SHA+'/chunks/0.intent.json'),null);
 assert.equal(documentBody(w.file,'letterboxd/imports/'+SHA+'/chunks/0.receipt.json'),null);
 assert.equal(one(w.file,"SELECT value FROM personal_fact WHERE film_id='film:a' AND kind='rating'").value,4);
 const replay=await Facts.commitBaselineChunk(w.env,{origin,chunk:0,items});
 assert.equal(replay.replay,true);
 const refused=await putOwned(w.env,'letterboxd/imports/'+SHA+'/chunks/0.intent.json',null,{schemaVersion:1},{admission:true});
 assert.equal(refused.saved,null);
 assert.equal(refused.refused,true);
}

console.log('personal-stage-c-route: ok');
