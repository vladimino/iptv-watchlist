// AIR-1289 (ADR 0330): the shared bulk decision write of the «Лимб» answer packet: query counts for 10 and 50 answers, one refused item inside a shared batch,
// lost batch replies, a moved generation, the identity fence with several witnesses, revoke of an answer written in bulk and the lease held over film admissions.
// Built Worker bundle, real migrated schema, TMDB a local stub. Offline.
import assert from 'node:assert/strict';
import {loadBundle,Probe,TEAM,ADMIN_AUD,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {file,sqlite,T} from './support/admin-canonical-fixture.mjs';
import {rows} from './support/person-owner-fixture.mjs';
import * as Authority from '../src/discovery-authority.js';
import {candidateOwedDay} from '../src/domain/epg-priority-pause.js';
import {identityFenceOn} from './support/identity-fence-on.mjs';

const RUN='33333333-3333-4333-8333-333333333333';
sqlite(file,`UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', published_programme_run_id='${RUN}' WHERE id=1;
INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${T}','x','${T}');
UPDATE published_epg_authority SET programme_run_id='${RUN}',finalized_run_id='${RUN}',madrid_run_key='${candidateOwedDay(Date.now())}',generation=generation+1 WHERE id=1;
INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${T}');
UPDATE watchlist_authority SET mode='d1' WHERE id=1;
UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;
INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'${T}');
INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945','${T}');`);
const bundle=await loadBundle(),probe=Probe(bundle);
const bucket=new MemoryBucket();
const env={DB:d1Standin(file),BUCKET:bucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER,TMDB_API_READ_ACCESS_TOKEN:'t',TMDB_REQUEST_INTERVAL_MS:0};
await probe.jwt();
const adminJwt=await probe.token();

const now=Date.now();
// One channel per observation, except where the test does not care: a slot holds one Film.
const item=(key,title,channelId)=>({key,title,normalizedTitle:title.toLowerCase(),year:2001,durations:[95],shows:[{channelId,channel:'Первый',start:now+3*3600000,end:now+5*3600000}],seenInLatestSnapshot:true,lastSeenAt:now-3600000,lastAiring:now+3*3600000});
const items=Array.from({length:130},(_,i)=>item('лента '+i+'|2001','Лента '+i,'ch'+i));
const authorityEnv={...env,discoveryLease:null};
const lease=await Authority.acquireLease(authorityEnv,{programmeRunId:RUN});
authorityEnv.discoveryLease=lease.lease;
await Authority.replaceLedger(authorityEnv,{programmeRunId:RUN,items});
await Authority.routeWrite(authorityEnv,'epg/discovery-resolution.json',Object.fromEntries(items.map(row=>[row.key,{status:'needs_verification',attempts:1,evidenceKey:Authority.evidenceKey(row),terminalReason:'awaiting_confirmation',retryAt:null}])));
await Authority.replaceCatalog(authorityEnv,{tmdb_1:{id:'tmdb_1',tmdbId:'1',canonicalIdentity:'tmdb:1',title:'Другой',year:2001}});
await Authority.writeContinuation(authorityEnv,{stage:'paused',reason:null,remainingChunks:6,programmeRunId:RUN,at:new Date().toISOString()},null);
await Authority.routeWrite(authorityEnv,'epg/discovery-status.json',{schemaVersion:2,stage:'complete',programmeRunId:RUN,retryAt:null,at:new Date().toISOString()});
await Authority.releaseLease(authorityEnv,lease.lease);
// Production state: both Discovery evidence writers are on, so every owner write below passes the ADR 0227 commit-time fence.
await identityFenceOn(env);

// TMDB: one movie per id; 99 is a documentary, 404 does not exist.
const tmdb=[];
const movie=id=>({id,title:'Фильм '+id,original_title:'Film '+id,release_date:id===111?'1990-05-05':'2001-05-05',runtime:95,overview:'О фильме.',genres:id===99?[{id:99,name:'документальный'}]:[{id:18,name:'драма'}],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}});
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
 const url=String(input?.url??input),found=/themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
 if(!found)return realFetch(input,init);
 tmdb.push(found[1]);
 return found[1]==='404'?new Response('{}',{status:404}):Response.json(movie(Number(found[1])));
};
const call=async(route,init)=>{const response=await bundle.worker.fetch(new Request(SITE+route,init),env,{waitUntil(){}});return {status:response.status,body:await response.json()};};
const headers=action=>({Origin:SITE,'X-IPTV-Admin-Action':action,'Content-Type':'application/json','Cf-Access-Jwt-Assertion':adminJwt});
const post=(path,body,action='discovery_identity_correct')=>call('/api/admin/discovery-recovery/'+path,{method:'POST',headers:headers(action),body:JSON.stringify(body)});

sqlite(file,`UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='${T}' WHERE id=1;`);
const mcpJwt=await probe.jwt();
const tool=async(name,args,jwt=mcpJwt)=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
 if(response.status!==200)return {status:response.status};
 const {result}=await response.json();
 return {status:200,error:result.isError===true,text:result.content[0].text,body:result.isError?null:JSON.parse(result.content[0].text)};
};
const action='discovery_answer_packet';
let packetSerial=0;
const idem=()=>'packet-test-key-'+String(++packetSerial).padStart(4,'0');
const preview=items=>tool('admin_preview',{action,items});
const confirm=(items,idempotencyKey=idem())=>tool('admin_execute',{action,step:'confirm',idempotencyKey,items});
const run=confirmation=>tool('admin_execute',{action,step:'run',confirmation});
const count=sql=>rows(file,sql)[0].n;
const films=id=>count(`SELECT COUNT(*) AS n FROM discovery_admission WHERE film_id='tmdb_${id}'`);
const hashed=(items,seen)=>items.map((item,i)=>({...item,expectedDecisionHash:seen.body.items[i].expectedDecisionHash,...(item.effect==='not_film'?{}:{basis:'owner approved'})}));
const [a,b,c,d,e,f]=items.map(row=>row.key);

const trips=()=>env.DB.calls.queries+env.DB.calls.batches;
let next=0;
const take=(n,extra={})=>Array.from({length:n},()=>({key:items[next++].key,effect:'assign',tmdbId:'500',...extra}));
const issue=async list=>{const seen=await preview(list);assert.equal(seen.error,false,seen.text);const issued=await confirm(hashed(list,seen));assert.equal(issued.error,false,issued.text);return issued.body.confirmation;};
const outcomes=answer=>answer.body.items.map(row=>row.outcome);
const all=(n,word='applied')=>Array(n).fill(word);
const verified=list=>count(`SELECT COUNT(*) AS n FROM discovery_decision WHERE status='verified' AND observation_key IN (${list.map(row=>"'"+row.key+"'").join(',')})`);
const receipts=list=>count(`SELECT COUNT(*) AS n FROM discovery_intent WHERE state='receipt' AND observation_key IN (${list.map(row=>"'"+row.key+"'").join(',')})`);
const measure=async(label,list)=>{
 const confirmation=await issue(list);
 const before={q:env.DB.calls.queries,b:env.DB.calls.batches};
 const answer=await run(confirmation);
 const spent={queries:env.DB.calls.queries-before.q,batches:env.DB.calls.batches-before.b};
 console.log(label,JSON.stringify({items:list.length,...spent,roundTrips:spent.queries+spent.batches}));
 return {answer,confirmation,...spent};
};

// The movie is added once; the following answers name a film of the catalogue.
assert.deepEqual(outcomes(await run(await issue(take(1,{addFilm:true})))),['applied']);

// Query counts. The set reads do not grow with the packet; the writes grow by shared batches.
const ten=take(10),fifty=take(50);
const small=await measure('assign',ten),large=await measure('assign',fifty);
assert.deepEqual([outcomes(small.answer),outcomes(large.answer)],[all(10),all(50)],large.answer.text);
assert.deepEqual([verified(fifty),receipts(fifty),large.answer.body.state],[50,50,'finished']);
assert.equal(count(`SELECT COUNT(*) AS n FROM published_epg_show WHERE basis='discovery' AND match_reason IN (${fifty.map(row=>"'"+row.key+"'").join(',')})`),50,'every showing is attached');
assert.ok(small.queries+small.batches<=130,'10 answers: '+(small.queries+small.batches));
assert.ok(large.queries+large.batches<=220,'50 answers: '+(large.queries+large.batches));

// A record that moves between the reads and its shared batch: that item alone is not written, every other item of the batch is.
const hook=env.DB.batch;
const isDecisionWrite=list=>list.some(st=>/INSERT INTO discovery_decision_history/.test(st.statement));
const onDecisionWrite=(act)=>{let done=false;env.DB.batch=async list=>{if(!done&&isDecisionWrite(list)){done=true;return act(list,()=>hook.call(env.DB,list));}return hook.call(env.DB,list);};return ()=>{env.DB.batch=hook;assert.ok(done,'the hook ran');};};
{
 const list=take(6),confirmation=await issue(list);
 let shared=0;
 const restore=onDecisionWrite((statements,send)=>{shared=statements.filter(st=>/INSERT INTO discovery_decision_history/.test(st.statement)).length;sqlite(file,`UPDATE discovery_decision SET decision_hash='${'f'.repeat(64)}' WHERE observation_key='${list[1].key}'`);return send();});
 const answer=await run(confirmation);restore();
 assert.ok(shared>1,'the batch is shared');
 assert.deepEqual(outcomes(answer),['applied','unknown','applied','applied','applied','applied'],answer.text);
 assert.deepEqual([verified(list),receipts(list),answer.body.stopped],[5,5,'unknown_outcome']);
}

// Lost replies: of the running transition and of the decision batch. Nothing is written twice and every item is settled by its receipt.
for(const pattern of [/UPDATE discovery_intent SET state='running'/,/INSERT INTO discovery_decision_history/]){
 const list=take(6),confirmation=await issue(list);
 let lost=false;
 env.DB.batch=async statements=>{const sent=await hook.call(env.DB,statements);if(!lost&&statements.some(st=>pattern.test(st.statement))){lost=true;throw new Error('reply lost');}return sent;};
 const answer=await run(confirmation);env.DB.batch=hook;
 assert.ok(lost);
 assert.deepEqual([outcomes(answer),answer.body.state],[all(6),'finished'],answer.text);
 assert.equal(count(`SELECT COUNT(*) AS n FROM discovery_decision_history WHERE observation_key IN (${list.map(row=>"'"+row.key+"'").join(',')}) AND writer='discovery_identity_correct'`),6,String(pattern));
 assert.deepEqual(outcomes(await run(confirmation)),all(6),'a repeat answers the stored outcomes');
}

// The generation moves between the read and the shared batch: the batch is refused whole and each item is written alone.
{
 const list=take(6),confirmation=await issue(list);
 const restore=onDecisionWrite((statements,send)=>{sqlite(file,'UPDATE discovery_authority SET generation=generation+1 WHERE id=1');return send();});
 const answer=await run(confirmation);restore();
 assert.deepEqual([outcomes(answer),verified(list)],[all(6),6],answer.text);
}

// The identity fence: one shared batch carries the witness of every item and each decision consumes its own.
{
 const list=take(4),confirmation=await issue(list);
 let witnesses=0;
 const restore=onDecisionWrite((statements,send)=>{witnesses=statements.filter(st=>/INSERT INTO identity_evidence_commit_witness/.test(st.statement)).length;return send();});
 const answer=await run(confirmation);restore();
 assert.ok(witnesses>1,'witnesses in one batch: '+witnesses);
 assert.deepEqual(outcomes(answer),all(4),answer.text);
 assert.equal(count('SELECT COUNT(*) AS n FROM identity_evidence_commit_witness'),0);
 assert.equal(count(`SELECT COUNT(*) AS n FROM film_identity_evidence WHERE subject_value IN (${list.map(row=>"'"+row.key+"'").join(',')}) AND route='owner_action'`),4);
}

// «Не фильм» goes through the same chunker; one changed mark is refused alone.
{
 const list=Array.from({length:6},()=>({key:items[next++].key,effect:'not_film'})),confirmation=await issue(list);
 const restore=onDecisionWrite((statements,send)=>{sqlite(file,`UPDATE discovery_decision SET decision_hash='${'f'.repeat(64)}' WHERE observation_key='${list[2].key}'`);return send();});
 const answer=await run(confirmation);restore();
 assert.deepEqual(outcomes(answer),['applied','applied','refused','applied','applied','applied'],answer.text);
}

// An answer written in bulk is revoked like a single one.
{
 const {key}=fifty[7],requestId=large.answer.body.items[7].requestId;
 const seen=await tool('admin_preview',{action:'discovery_identity_revoke',key,requestId});
 const issued=await tool('admin_execute',{action:'discovery_identity_revoke',step:'confirm',idempotencyKey:idem(),key,pin:seen.body.pin,requestId,basis:'undo'});
 assert.equal(issued.error,false,issued.text);
 const revoked=await tool('admin_execute',{action:'discovery_identity_revoke',step:'run',confirmation:issued.body.confirmation});
 assert.equal(revoked.body.state,'applied',revoked.text);
 assert.equal(verified([{key}]),0);
}

// New films. The time budget is asked before a group, never inside it: every admitted film of the call is answered, with its receipt.
const addedReceipt=key=>count(`SELECT COUNT(*) AS n FROM discovery_intent WHERE observation_key='${key}' AND state='receipt' AND json_extract(receipt_json,'$.filmAdded')=1`);
{
 const list=Array.from({length:7},(_,i)=>({key:items[next++].key,effect:'assign',tmdbId:String(810+i),addFilm:true})),confirmation=await issue(list);
 env.DISCOVERY_PACKET_TIME_BUDGET_MS=1;
 const first=await run(confirmation);
 delete env.DISCOVERY_PACKET_TIME_BUDGET_MS;
 const admitted=list.filter(row=>films(row.tmdbId));
 assert.ok(admitted.length>0&&admitted.length<7,first.text);
 assert.deepEqual([first.body.stopped,admitted.map(row=>addedReceipt(row.key))],['call_budget',admitted.map(()=>1)],first.text);
 const rest=await run(confirmation);
 assert.deepEqual([rest.body.state,rest.body.totals.filmsAdded],['finished',7],rest.text);
}

// One lease is held from the admission to the decisions (ADR 0313 decision 5): no chunk can take it in between.
{
 const list=[{key:items[next++].key,effect:'assign',tmdbId:'830',addFilm:true},{key:items[next++].key,effect:'assign',tmdbId:'831',addFilm:true}],confirmation=await issue(list);
 let refused=null;
 env.DB.batch=async statements=>{
  const sent=await hook.call(env.DB,statements);
  if(!refused&&statements.some(st=>/INSERT INTO discovery_admission/.test(st.statement))){env.DB.batch=hook;const taken=await Authority.acquireLease({...env,discoveryLease:null},{programmeRunId:RUN});refused=!taken.lease;env.DB.batch=hook;}
  return sent;
 };
 const answer=await run(confirmation);env.DB.batch=hook;
 assert.equal(refused,true);
 assert.deepEqual(outcomes(answer),all(2),answer.text);
}

// A record that changed before the group is admitted adds no film.
{
 const list=[{key:items[next++].key,effect:'assign',tmdbId:'840',addFilm:true},{key:items[next++].key,effect:'assign',tmdbId:'841',addFilm:true}],confirmation=await issue(list);
 sqlite(file,`UPDATE discovery_decision SET decision_hash='${'f'.repeat(64)}' WHERE observation_key='${list[0].key}'`);
 const answer=await run(confirmation);
 assert.deepEqual([outcomes(answer),films('840'),films('841')],[['refused','applied'],0,1],answer.text);
}

// A record changed between the admission and its decision (the lease keeps every chunk out; only a writer outside it could): the hash guard refuses that
// decision alone, it is never «applied», and the other film of the group is answered.
{
 const list=[{key:items[next++].key,effect:'assign',tmdbId:'845',addFilm:true},{key:items[next++].key,effect:'assign',tmdbId:'846',addFilm:true}],confirmation=await issue(list);
 let changed=false;
 env.DB.batch=async statements=>{
  const sent=await hook.call(env.DB,statements);
  if(!changed&&statements.some(st=>/INSERT INTO discovery_admission/.test(st.statement))){changed=true;sqlite(file,`UPDATE discovery_decision SET decision_hash='${'f'.repeat(64)}' WHERE observation_key='${list[0].key}'`);}
  return sent;
 };
 const answer=await run(confirmation);env.DB.batch=hook;
 assert.ok(changed);
 assert.deepEqual([outcomes(answer),answer.body.stopped,verified(list),addedReceipt(list[1].key)],[['refused','applied'],null,1,1],answer.text);
}

// A call that dies after the admission and before the decisions is finished by the repeat, and the receipts still say the films were added.
{
 const list=[{key:items[next++].key,effect:'assign',tmdbId:'850',addFilm:true},{key:items[next++].key,effect:'assign',tmdbId:'851',addFilm:true}],confirmation=await issue(list);
 env.DB.batch=async statements=>{if(statements.some(st=>/UPDATE discovery_intent SET state='running'/.test(st.statement)))throw new Error('died');return hook.call(env.DB,statements);};
 const died=await run(confirmation);env.DB.batch=hook;
 assert.deepEqual([films('850'),films('851'),verified(list),died.body.state],[1,1,0,'partial'],died.text);
 const again=await run(confirmation);
 assert.deepEqual([outcomes(again),again.body.totals.filmsAdded,list.map(row=>addedReceipt(row.key))],[all(2),2,[1,1]],again.text);
}
// A failed read before any write leaves every item unexecuted, never «unknown».
const marksOf=list=>count(`SELECT COUNT(*) AS n FROM discovery_decision WHERE payload_json LIKE '%ownerNotFilm%' AND observation_key IN (${list.map(row=>"'"+row.key+"'").join(',')})`);
const prepare=env.DB.prepare;
const failOneRead=pattern=>{let done=false;env.DB.prepare=sql=>{if(!done&&pattern.test(sql)){done=true;env.DB.prepare=prepare;throw new Error('network connection lost');}return prepare.call(env.DB,sql);};return ()=>assert.ok(done,'the read failed');};
const notFilms=n=>Array.from({length:n},()=>({key:items[next++].key,effect:'not_film'}));
{
 const list=notFilms(4),confirmation=await issue(list);
 const ran=failOneRead(/SELECT o\.observation_key, o\.payload_json, d\.payload_json AS decision_json/);
 const first=await run(confirmation);ran();
 assert.deepEqual([outcomes(first),first.body.stopped,first.body.totals.unknown,marksOf(list)],[all(4,'not_executed'),'unknown_outcome',0,0],first.text);
 assert.deepEqual([outcomes(await run(confirmation)),marksOf(list)],[all(4),4]);
}

// A storage error on one mark keeps the report of the written ones; the history proves the failed one was never written, so the repeat writes it, or
// reports it «not executed» once the confirmation expired.
for(const expire of [false,true]){
 const list=notFilms(3),confirmation=await issue(list);
 env.DB.batch=async statements=>{if(isDecisionWrite(statements)&&statements.some(st=>st.params.includes(list[1].key)))throw new Error('D1 broke');return hook.call(env.DB,statements);};
 const first=await run(confirmation);env.DB.batch=hook;
 assert.deepEqual([outcomes(first),first.body.stopped,marksOf(list)],[['applied','unknown','applied'],'unknown_outcome',2],first.text);
 const realNow=Date.now;
 if(expire)Date.now=()=>realNow()+2*3600000;
 const again=await run(confirmation);Date.now=realNow;
 assert.deepEqual([outcomes(again),marksOf(list)],expire?[['applied','not_executed','applied'],2]:[all(3),3],again.text);
 if(expire)assert.equal(again.body.stopped,'confirmation_expired');
}

// A run that dies after `running` and before the decision batch: its intents wait while its lease lives, then are released and executed. Its late batch is
// refused by the lease fence.
{
 env.DISCOVERY_OWNER_WAIT_MS=5;env.DISCOVERY_OWNER_POLL_MS=1;
 const list=take(3),confirmation=await issue(list);
 const running=()=>count(`SELECT COUNT(*) AS n FROM discovery_intent WHERE state='running' AND observation_key IN (${list.map(row=>"'"+row.key+"'").join(',')})`);
 let late=null,dead=false;
 env.DB.batch=async statements=>{
  if(dead)throw new Error('dead');
  if(isDecisionWrite(statements)){late=statements;dead=true;env.DB.prepare=()=>{throw new Error('dead');};throw new Error('dead');}
  return hook.call(env.DB,statements);
 };
 await run(confirmation);env.DB.batch=hook;env.DB.prepare=prepare;
 const left=running();
 assert.ok(left>1,'a shared batch was left running: '+left);
 assert.equal(verified(list),0);
 const held=await run(confirmation);
 assert.deepEqual([outcomes(held).includes('applied'),held.body.stopped,running()],[false,'lease_held',left],held.text);
 sqlite(file,'UPDATE discovery_lease SET expires_at=0 WHERE id=1');
 const other=await Authority.acquireLease({...env,discoveryLease:null},{programmeRunId:RUN});
 await assert.rejects(()=>hook.call(env.DB,late));
 assert.equal(verified(list),0);
 await Authority.releaseLease({...env,discoveryLease:null},other.lease);
 const again=await run(confirmation);
 assert.deepEqual([outcomes(again),again.body.state,verified(list),receipts(list),running()],[all(3),'finished',3,3,0],again.text);
}

// The next programme run published between two write batches stops the packet before the next one (ADR 0326).
{
 const list=[...notFilms(1),{key:items[next++].key,effect:'assign',tmdbId:'860',addFilm:true}],confirmation=await issue(list);
 const other='44444444-4444-4444-8444-444444444444';
 const publish=run=>sqlite(file,`UPDATE discovery_authority SET programme_run_id='${run}', published_programme_run_id='${run}' WHERE id=1; UPDATE published_epg_authority SET programme_run_id='${run}', finalized_run_id='${run}' WHERE id=1;`);
 sqlite(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${other}','published','${T}','x','${T}')`);
 const restore=onDecisionWrite(async (statements,send)=>{const sent=await send();publish(other);return sent;});
 const answer=await run(confirmation);restore();
 publish(RUN);
 assert.deepEqual([outcomes(answer),answer.body.stopped,verified(list),films('860')],[['applied','not_executed'],'generation_changed',0,0],answer.text);
}
console.log('discovery answer packet bulk ok');
