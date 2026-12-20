// AIR-913: after Stage C is open, Ratings control writes go through the I5b rows.
// The fenced letterboxd/ratings/run.json document is not written. Scratch D1 only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {world,sql,one,rows} from './personal-control-support.mjs';
import * as PersonalStageC from '../src/personal-stage-c-route.js';
import * as PersonalGuards from '../src/personal-guards.js';
import {putOwned,readOwned,readRatingsRun} from '../src/ratings-d1.js';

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
 assert.equal(/personal-diary\.js/.test(built),false);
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

console.log('personal-stage-c-route: ok');
