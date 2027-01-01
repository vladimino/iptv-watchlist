// ADR 0245 decision 10: the owner's recovery intent and its read-only assessment on the built Worker at film_id (fenced-and-flipped real schema). Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';
import {fingerprintFixture} from './prediction-p0/assessor.mjs';

const prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
const KEY='owner-key-00000001';

export async function recoveryAtFilmId({file,profileHash}){
 const copy=file+'.recovery';fs.copyFileSync(file,copy);
 const db=d1Standin(copy);
 await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool,env,worker,jwt,site})=>{
  readyFilms(copy);
  const http=async(path,body,headers={})=>{
   const waiting=[],response=await worker.fetch(new Request(site+path,{method:body?'POST':'GET',headers:{'Cf-Access-Jwt-Assertion':jwt,...(body?{Origin:site,'Content-Type':'application/json','X-IPTV-Admin-Action':'prediction_recovery_intent'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})}),env,{waitUntil:p=>waiting.push(p)});
   const data=await response.json();await Promise.allSettled(waiting);
   return {status:response.status,data};
  };
  const intentApi=(action,body)=>http('/api/admin/prediction-recovery-intent/'+action,body);
  const preview=async(films,mode='prediction_only')=>{const r=await intentApi('preview?films='+films+'&mode='+mode);assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
  const byId=data=>Object.fromEntries(data.films.map(f=>[f.filmId,f]));
  const card=async id=>{const r=await http('/api/admin/films/'+encodeURIComponent(id)+'/prediction');assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
  const stuckList=async()=>(await http('/api/admin/films/prediction-stuck')).data;
  const requeue=(id,command,headers={})=>http('/api/admin/films/'+encodeURIComponent(id)+'/prediction',command,{'X-IPTV-Admin-Action':'prediction_requeue',...headers});
  const retryRows=()=>sql(copy,"SELECT attempts,updated_at FROM film_prediction_retry WHERE film_id='film:2'");
  const start=async taskId=>{const r=await tool('prediction_batch_start',{taskId,trigger:'scheduled',capacity:{remainingPercent:100}});assert.equal(r.isError,false,r.text);return r.data;};
  const score=async(taskId,run,filmIds)=>{
   const schema=(await tool('enrichment_schema',{})).data;
   const {fingerprintHash:_hash,sourceBasis:_basis,...fingerprint}={...fingerprintFixture({label:'stored',supported:13}),fingerprintSchemaVersion:run.contract.fingerprintSchemaVersion,moodLabels:['мрачный','напряжённый']};   // evidence-backed, so it is reusable
   const items=run.films.filter(f=>filmIds.includes(f.filmId)).map(f=>({filmId:f.filmId,prediction,...(f.plan==='prediction_only'?{}:{fingerprint})}));
   const out=await tool('prediction_batch_submit',{runId:run.runId,epoch:run.lease.epoch,taskId,items});
   assert.equal(out.isError,false,out.text);assert.deepEqual(out.data.results.map(r=>r.status).filter(s=>s!=='created'&&s!=='updated'),[],out.text);
   const done=await tool('prediction_complete',{runId:run.runId,taskId});assert.equal(done.isError,false,done.text);
  };
  const first=await start('task00');
  await score('task00',first,['film--1','film--2','film--9']);

  // Film 2 ran out of attempts (ADR 0152): the intent never resets the budget, and the assessment says so.
  sql(copy,"INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,updated_at) VALUES ('film:2',10,'2026-12-15T10:00:00.000Z','2026-12-15T09:00:00.000Z','parse_error','r','2026-12-15T09:00:00.000Z')");

  const seen=await preview('film--1,film--2,film--404,tmdb_9');
  const rows=byId(seen);
  assert.deepEqual([rows['film--1'].outcome,rows['film--1'].canonicalFilmId,rows['film--1'].plan],['eligible','film:1','prediction_only'],JSON.stringify(seen));
  assert.deepEqual([rows['film--2'].outcome,rows['film--2'].reason,rows['film--2'].retry.attempts],['blocked','retry_exhausted',10]);
  assert.deepEqual([rows['film--404'].outcome,rows['film--404'].reason],['blocked','identity_absent']);
  assert.deepEqual([rows.tmdb_9.outcome,rows.tmdb_9.canonicalFilmId],['eligible','film:9'],'a stored legacy spelling resolves to its Film');
  assert.deepEqual([seen.confirmable,seen.queue.status,seen.authority.prediction.mode],[true,'computed','d1']);
  assert.equal(byId(await preview('film--9,tmdb_9'))['tmdb_9'].reason,'duplicate_film');

  // AIR-1298: the card and the list read D1 only and say why the Film is stuck.
  const stuck=await card('film:2');
  assert.deepEqual([stuck.state,stuck.failure.stuck,stuck.failure.attempts,stuck.failure.reason,stuck.queued],['ready',true,10,'bad_format',false],JSON.stringify(stuck));
  assert.equal(stuck.prediction.rating,4,'the earlier prediction is still shown');
  const list=await stuckList();
  assert.deepEqual([list.state,list.total,list.items.map(item=>[item.filmId,item.reason])],['ready',1,[['film:2','bad_format']]],JSON.stringify(list));
  const current=await card('film:1');
  assert.deepEqual([current.prediction.rating,current.failure,current.queued],[4,null,false],JSON.stringify(current));
  assert.equal((await card('film:404')).state,'absent');

  const body={films:['film--1','tmdb_9'],mode:'prediction_only',ttlHours:72,idempotencyKey:KEY};
  body.scopeHash=(await preview(body.films.join(','))).scopeHash;
  const confirmed=await intentApi('confirm',body);
  assert.equal(confirmed.status,201,JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.effect,'selected_by_batch_start');
  assert.deepEqual(sql(copy,'SELECT canonical_film_id,film_id,state FROM prediction_recovery_intent ORDER BY canonical_film_id'),[{canonical_film_id:'film:1',film_id:'film--1',state:'active'},{canonical_film_id:'film:9',film_id:'tmdb_9',state:'active'}]);
  assert.equal((await intentApi('confirm',body)).data.status,'replayed');
  assert.equal(byId(await preview('film--1'))['film--1'].reason,'active_intent');
  const cohort=async()=>(await intentApi('cohort?id='+confirmed.data.receipt.cohortId)).data.cohort.films.map(f=>f.status);
  assert.deepEqual(await cohort(),['pending','pending']);

  // the ordinary runner takes exactly the confirmed Films and its commit satisfies the intent
  const second=await start('task15');
  assert.deepEqual(second.films.map(f=>[f.filmId,f.plan]).sort(),[['film--1','prediction_only'],['film--9','prediction_only']],JSON.stringify(second));
  await score('task15',second,['film--1','film--9']);
  assert.deepEqual(await cohort(),['satisfied','satisfied']);
  assert.equal(byId(await preview('film--1'))['film--1'].outcome,'eligible','a satisfied intent is settled by the next confirmation');

  // fingerprint mode, a settle of the satisfied intent in the same batch, and cancel
  const again={films:['film--1'],mode:'fingerprint_and_prediction',ttlHours:72,idempotencyKey:'owner-key-00000002'};
  again.scopeHash=(await preview('film--1',again.mode)).scopeHash;
  const next=await intentApi('confirm',again);assert.equal(next.status,201,JSON.stringify(next.data));
  assert.deepEqual(sql(copy,"SELECT state FROM prediction_recovery_intent WHERE canonical_film_id='film:1' ORDER BY created_at").map(r=>r.state),['settled','active']);
  assert.equal((await intentApi('cancel',{cohortId:next.data.receipt.cohortId})).data.status,'cancelled');
  assert.equal(byId(await preview('film--1'))['film--1'].outcome,'eligible');

  // AIR-1298 «Вернуть в очередь»: owner only, and only the exhausted row the owner saw.
  Object.assign(env,{ADMIN_OWNER_EMAIL:'owner@example.test',ADMIN_ACCESS_AUD:env.MCP_OPS_ACCESS_AUD});
  const command={action:'requeue',requestId:'requeue-0000001',attempts:10,version:(await card('film:2')).failure.version};
  for(const [headers,status,code] of [[{Origin:'https://elsewhere.example'},403,'Origin not allowed'],[{'X-IPTV-Admin-Action':'other'},403,'action_not_allowed'],[{'Cf-Access-Jwt-Assertion':'x.y.z'},403,'forbidden']]){
   const refused=await requeue('film:2',command,headers);assert.deepEqual([refused.status,refused.data.error],[status,code]);
  }
  assert.equal((await requeue('film:2',{...command,extra:1})).status,400);
  assert.equal((await requeue('film:2',{...command,version:'2026-01-01T00:00:00.000Z'})).data.result,'changed');
  assert.equal(retryRows().length,1,'a refused or outdated command writes nothing');
  const done=await requeue('film:2',command);
  assert.deepEqual([done.status,done.data.result,done.data.requestId],[200,'requeued','requeue-0000001'],JSON.stringify(done.data));
  assert.deepEqual(retryRows(),[]);
  assert.equal((await requeue('film:2',command)).data.result,'not_stuck','a repeat finds nothing');
  assert.equal((await stuckList()).total,0);
  assert.equal((await card('film:2')).failure,null);

  // a row below the budget is never removed; an unpredicted Film is «в очереди» only when the planner would select it
  sql(copy,"INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) VALUES ('film:2',2,'2099-01-01T00:00:00.000Z','2026-12-15T09:00:00.000Z','parse_error','r','{\"stage\":\"caller_reported\",\"claimed\":{\"reason\":\"insufficient_evidence\"}}','2026-12-15T09:00:00.000Z')");
  const retrying=await card('film:2');
  assert.deepEqual([retrying.failure.stuck,retrying.failure.reason,retrying.queued],[false,'thin_facts',false]);
  assert.equal((await requeue('film:2',{...command,attempts:2,version:retrying.failure.version})).data.result,'not_stuck');
  assert.equal(retryRows().length,1);
  assert.equal((await card('film:8')).queued,false,'a Film selection leaves out is not claimed queued');
  sql(copy,"INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:7',1,'Film 7','2026-12-15T10:00:00.000Z')");
  assert.deepEqual([(await card('film:7')).prediction,(await card('film:7')).queued],[null,false]);
  sql(copy,"INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:6',1,'Film 6','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:6','tmdb','6',1,0);INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:6',1,2020,'[\"Drama\"]','{}','2026-12-15T10:00:00.000Z')");
  await cardReadIsKeyed({env,card});
 }});
 await duringLiveRun({file,profileHash});
 await fiftyFilms({file,profileHash});
 console.log('film prediction recovery at film_id: ok');
}

// AIR-1298: the card read costs one Film. Every statement it issues is planned again: it walks no table and builds no index or materialized copy, so nothing depends on a restriction being pushed into a subquery.
// Allowed walks: the JSON values of one row, the one-row subqueries of the policy text (`a0`, `b`), and `s`, the retirement decisions, read only when this Film itself has one.
async function cardReadIsKeyed({env,card}){
 const db=env.DB,seen=[];
 const spy=Object.create(db);spy.prepare=text=>{seen.push(text);return db.prepare(text);};
 env.DB=spy;
 let answer;
 try{answer=await card('film:6');}finally{env.DB=db;}
 assert.equal(answer.queued,true,'an eligible Film with nothing stored is «в очереди»');
 for(const table of ['film_metadata a WHERE a.film_id=?','FROM prediction_batch_stage WHERE film_id=?'])assert.ok(seen.some(text=>text.includes(table)),table);
 for(const text of seen){
  const binds=Array(text.split('?').length-1).fill('film:6');
  const plan=(await db.prepare('EXPLAIN QUERY PLAN '+text).bind(...binds).all()).results.map(row=>row.detail);
  assert.deepEqual(plan.filter(line=>/AUTOMATIC|MATERIALIZE|^SCAN (?!j VIRTUAL|json_each VIRTUAL|a0$|b$|s$)/.test(line)),[],text.slice(0,120)+'\n'+plan.join('\n'));
 }
}

// The Admin routes and the batch runner over one scenario world.
function helpers({file,tool,env,worker,jwt,site}){
 const intentApi=async(action,body,target=env)=>{
  const waiting=[],response=await worker.fetch(new Request(site+'/api/admin/prediction-recovery-intent/'+action,{method:body?'POST':'GET',headers:{'Cf-Access-Jwt-Assertion':jwt,...(body?{Origin:site,'Content-Type':'application/json','X-IPTV-Admin-Action':'prediction_recovery_intent'}:{})},...(body?{body:JSON.stringify(body)}:{})}),target,{waitUntil:p=>waiting.push(p)});
  const data=await response.json();await Promise.allSettled(waiting);
  return {status:response.status,data};
 };
 const confirm=async(films,key,target)=>{
  const seen=await intentApi('preview?films='+films.join(',')+'&mode=prediction_only',null,target);assert.equal(seen.status,200,JSON.stringify(seen.data));
  return {seen:seen.data,done:await intentApi('confirm',{films,mode:'prediction_only',ttlHours:72,idempotencyKey:key,scopeHash:seen.data.scopeHash},target)};
 };
 const start=async taskId=>{const r=await tool('prediction_batch_start',{taskId,trigger:'scheduled',capacity:{remainingPercent:100}});assert.equal(r.isError,false,r.text);return r.data;};
 const items=async(run,filmIds)=>{
  const schema=(await tool('enrichment_schema',{})).data;
  const {fingerprintHash:_hash,sourceBasis:_basis,...fingerprint}={...fingerprintFixture({label:'stored',supported:13}),fingerprintSchemaVersion:run.contract.fingerprintSchemaVersion,moodLabels:['мрачный','напряжённый']};   // evidence-backed, so it is reusable
  return run.films.filter(f=>filmIds.includes(f.filmId)).map(f=>({filmId:f.filmId,prediction,...(f.plan==='prediction_only'?{}:{fingerprint})}));
 };
 const send=async(name,taskId,run,filmIds)=>tool('prediction_batch_'+name,{runId:run.runId,epoch:run.lease.epoch,taskId,items:await items(run,filmIds)});
 const written=(out,filmIds)=>{assert.equal(out.isError,false,out.text);assert.deepEqual(out.data.results.map(r=>[r.filmId,['created','updated','recalculated'].includes(r.status)]).sort(),filmIds.map(id=>[id,true]).sort(),out.text);};
 const complete=async(taskId,run)=>{const done=await tool('prediction_complete',{runId:run.runId,taskId});assert.equal(done.isError,false,done.text);};
 return {intentApi,confirm,start,send,written,complete};
}

// ADR 0165: the owner confirms and cancels during a live run. Only a change to a manifest Film the run has not settled refuses its hold and submit.
async function duringLiveRun({file,profileHash}){
 const copy=file+'.live';fs.copyFileSync(file,copy);
 await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async context=>{
  readyFilms(copy);
  const {intentApi,confirm,start,send,written,complete}=helpers(context);
  const first=await start('task00');
  written(await send('submit','task00',first,['film--1','film--2','film--9']),['film--1','film--2','film--9']);
  await complete('task00',first);
  assert.equal((await confirm(['film--1','film--2'],'live-key-00000001')).done.status,201);
  const run=await start('task15');
  assert.deepEqual(run.films.map(f=>f.filmId).sort(),['film--1','film--2']);
  // a confirmation of a Film outside the manifest, then its cancellation: hold, submit and the replay of the start go on
  const outside=await confirm(['film--9'],'live-key-00000002');assert.equal(outside.done.status,201,JSON.stringify(outside.done.data));
  assert.equal((await start('task15')).runId,run.runId);
  const held=await send('hold','task15',run,['film--2']);assert.equal(held.isError,false,held.text);
  written(await send('submit','task15',run,['film--1']),['film--1']);
  assert.equal((await intentApi('cancel',{cohortId:outside.done.data.receipt.cohortId})).data.status,'cancelled');
  // a new intent for the Film this run has already settled changes nothing for it either
  assert.equal((await confirm(['film--1'],'live-key-00000003')).done.status,201);
  const used=await context.tool('prediction_batch_submit',{runId:run.runId,epoch:run.lease.epoch,taskId:'task15',useHeld:true});
  written(used,['film--2']);
  await complete('task15',run);
  // the intent of an unsettled manifest Film is cancelled during the run: the run's results for it are refused
  const next=await start('task30');assert.deepEqual(next.films.map(f=>f.filmId),['film--1']);
  const cohort=sql(copy,"SELECT cohort_id FROM prediction_recovery_intent WHERE canonical_film_id='film:1' AND state='active'")[0].cohort_id;
  assert.equal((await intentApi('cancel',{cohortId:cohort})).data.status,'cancelled');
  for(const name of ['hold','submit']){const out=await send(name,'task30',next,['film--1']);assert.match(out.text,/observation_moved/,name+': '+out.text);}
  assert.equal(sql(copy,"SELECT COUNT(*) n FROM film_prediction_lineage WHERE film_id='film:9'")[0].n,0);
  await complete('task30',next);
  // and a confirmation for an unsettled manifest Film refuses too (it may add a fingerprint denial the manifest never saw)
  assert.equal((await confirm(['film--2'],'live-key-00000004')).done.status,201);
  const last=await start('task45');assert.ok(last.films.some(f=>f.filmId==='film--2'),JSON.stringify(last.films));
  assert.equal((await intentApi('cancel',{cohortId:sql(copy,"SELECT cohort_id FROM prediction_recovery_intent WHERE canonical_film_id='film:2' AND state='active'")[0].cohort_id})).data.status,'cancelled');
  assert.equal((await confirm(['film--2'],'live-key-00000005')).done.status,201);
  assert.match((await send('submit','task45',last,['film--2'])).text,/observation_moved/);
 }});
}

// The 50-film request in stored spellings stays inside D1's 1,000 queries per invocation.
async function fiftyFilms({file,profileHash}){
 const copy=file+'.fifty';fs.copyFileSync(file,copy);
 await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async context=>{
  readyFilms(copy);
  const numbers=Array.from({length:50},(_,i)=>101+i),at="'2026-12-15T10:00:00.000Z'";
  sql(copy,numbers.map(n=>`INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:${n}',1,'Film ${n}',${at});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${n}','tmdb','${n}',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:${n}',1,2020,100,'A film.','["Drama"]','{}',${at})`).join(';'));
  const {confirm,start,send,complete}=helpers(context);
  const run=await start('task00'),ids=run.films.map(f=>f.filmId);
  for(let i=0;i<ids.length;i+=10){const out=await send('submit','task00',run,ids.slice(i,i+10));assert.equal(out.isError,false,out.text);}
  await complete('task00',run);
  let queries=0;
  const counted=statement=>({statement:statement.statement,params:statement.params,text:statement.text,first:()=>(queries++,statement.first()),all:()=>(queries++,statement.all()),run:()=>(queries++,statement.run())});
  const db=context.env.DB,env={...context.env,DB:{prepare(text){const plain=db.prepare(text);return {bind:(...args)=>counted(plain.bind(...args)),first:()=>(queries++,plain.first()),all:()=>(queries++,plain.all()),run:()=>(queries++,plain.run())};},batch(list){queries+=list.length;return db.batch(list);}}};
  const films=numbers.map(n=>'tmdb_'+n),used={};
  queries=0;const seen=await helpers(context).intentApi('preview?films='+films.join(',')+'&mode=prediction_only',null,env);used.preview=queries;
  assert.equal(seen.data.counts.eligible,50,JSON.stringify(seen.data.counts));
  queries=0;const done=await helpers(context).intentApi('confirm',{films,mode:'prediction_only',ttlHours:72,idempotencyKey:'fifty-key-00000001',scopeHash:seen.data.scopeHash},env);used.confirm=queries;
  assert.equal(done.status,201,JSON.stringify(done.data));
  console.log('recovery 50-film statements',JSON.stringify(used));
  assert.ok(used.preview<=100&&used.confirm<=500,JSON.stringify(used));
 }});
}
