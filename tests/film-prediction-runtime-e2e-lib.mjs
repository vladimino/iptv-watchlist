// AIR-891 (ADR 0245 P11a W5): the built Worker on the fenced-and-flipped real schema. MCP batch start -> submit writes a film.id prediction. Offline: an in-memory R2, a local Access key.
import {pathToFileURL} from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import * as PredictionD1 from '../src/prediction-d1.js';
import {sql} from './prediction-d1-flow-lib.mjs';
import {fingerprintFixture} from './prediction-p0/assessor.mjs';

const TEAM='https://team.cloudflareaccess.com',AUD='e2e-audience-0123456789',SITE='https://iptv.example';
const encode=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');
const memoryBucket=()=>{const records=new Map(),etags=new Map();let revision=0;return {records,
 async get(key){return records.has(key)?{etag:etags.get(key),size:records.get(key).length,json:async()=>JSON.parse(records.get(key)),text:async()=>records.get(key)}:null;},
 async put(key,value,options={}){const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&records.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;records.set(key,String(value));etags.set(key,String(++revision));return {etag:etags.get(key)};},
 async head(key){return records.has(key)?{etag:etags.get(key)}:null;},async list(){return {objects:[],truncated:false};},async delete(key){records.delete(key);}};};

// one key for every call: the Worker module caches the Access certificates by key id
let signingKey=null;
export async function runtimeEndToEnd({file,db,profileHash,after=null,scenario:run=scenario,bundle=null}){
 const pair=await (signingKey??=webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']));
 const jwk={...await webcrypto.subtle.exportKey('jwk',pair.publicKey),kid:'kid-1'};
 const realFetch=globalThis.fetch;
 globalThis.fetch=async input=>{if(String(input?.url??input)===TEAM+'/cdn-cgi/access/certs')return Response.json({keys:[jwk]});throw new Error('Unexpected network access: '+String(input?.url??input));};
 try{
  const worker=(await import(pathToFileURL(bundle??workerBundle().index).href)).default;
  const now=Math.floor(Date.now()/1000),input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:'owner@example.test',exp:now+600,iat:now,nbf:now,iss:TEAM,sub:'owner',type:'app'});
  const jwt=input+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,new TextEncoder().encode(input))).toString('base64url');
  const env={DB:db,BUCKET:memoryBucket(),PREDICTION_DB_REQUIRED:'on',MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:AUD};
  let calls=0;
  const tool=async(name,args)=>{
   const waiting=[],response=await worker.fetch(new Request(SITE+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:++calls,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil:promise=>waiting.push(promise)});
   const body=await response.json();await Promise.allSettled(waiting);
   assert.ok(body.result,name+': '+JSON.stringify(body));
   const text=body.result.content?.[0]?.text;
   let data=body.result.structuredContent;if(!data){try{data=JSON.parse(text);}catch{data={text};}}
   return {isError:body.result.isError===true,data,text};
  };
  // a complete profile, so a later publication can declare a selective change of one field
  const profile={version:3,profileHash,profile:{ratingScale:'Half stars',positiveSignals:['Good plans'],negativeSignals:['Stupid choices'],characterLogic:'Characters reason clearly',pace:'Prefer momentum',payoffEnding:'Payoff matters',genrePreferences:'Mysteries welcome',comedyPreferences:'Smart humor',horrorPreferences:'Rules matter',scifiAdventurePreferences:'Concept driven',actionPreferences:'Readable action',anchorFilms:[{title:'Example',rating:4.5,reason:'Clever'}],hardSkips:['Gross-out'],calibration:'Be calibrated'}};
  env.BUCKET.records.set('enrichment/profile/versions/3.json',JSON.stringify(profile));
  await PredictionD1.saveMutable(env,'enrichment/profile/current.json',profile);
  env.BUCKET.records.set('programme.json',JSON.stringify({runId:'p1',films:[]}));env.BUCKET.records.set('sync.json',JSON.stringify({runId:'p1',stage:'complete'}));
  await run({file,tool,env,worker,jwt,site:SITE});
  if(after)await after({file,tool,env,worker,jwt,site:SITE});
 }finally{globalThis.fetch=realFetch;}
}

// The terminal Event of the run has the batch_v2 shape the Events screen reads: named films with this run's ratings, no queue remainder.
async function assertTerminalEvent({file,runId}){
 const row=sql(file,"SELECT event_json FROM prediction_event_outbox WHERE event_id='enrichment-"+runId+"'")[0],event=JSON.parse(row.event_json);
 assert.equal(event.presentation,'batch_v2_terminal');assert.equal(event.queueSchemaVersion,6);assert.equal(event.stage,'complete');
 assert.deepEqual(event.delta,{added:1,updated:2,failed:0});assert.equal(event.remaining,undefined);assert.equal(event.hotRemaining,undefined);
 assert.equal(event.details.processed,3);assert.deepEqual(event.details.failure,[]);
 const rows=[...event.details.success].sort((a,b)=>a.filmId<b.filmId?-1:1);
 assert.deepEqual(rows.map(film=>[film.filmId,film.rating,film.year,film.status]),[['film:1',4,2020,'recalculated'],['film:2',4,2020,'recalculated'],['film:9',4,2021,'created']]);
 for(const film of rows)assert.ok(film.title,'title of '+film.filmId);
 assert.deepEqual(rows.map(film=>film.source),[{kinds:['model_knowledge']},{kinds:['model_knowledge']},{}]);
}

// The link of an Event row (its canonical film.id) is answered by the film page route.
async function assertFilmLink({env,worker,jwt,site}){
 const waiting=[],response=await worker.fetch(new Request(site+'/api/catalog/film-id/'+encodeURIComponent('film:9'),{headers:{Accept:'application/json','Cf-Access-Jwt-Assertion':jwt}}),env,{waitUntil:promise=>waiting.push(promise)});
 const text=await response.text();await Promise.allSettled(waiting);
 assert.equal(response.status,200,text);assert.equal(JSON.parse(text).filmId,'film:9');
}

// the Person authority, film.id metadata and published EPG the runner needs to select Films of the flipped world
export function readyFilms(file){
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 for(const id of ['film:1','film:2'])sql(file,`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('${id}',1,2020,100,'A heist goes wrong.','["Drama"]','{}','2026-12-15T10:00:00.000Z')`);
 sql(file,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='p1',generation=generation+1,finalized_run_id='p1',finalized_at='2026-12-15T10:00:00.000Z' WHERE id=1");
 // a new Film with no stored prediction or fingerprint: the full plan
 sql(file,"INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:9',1,'Film 9','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:9','tmdb','9',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:9',1,2021,95,'A new case.','[\"Drama\"]','{}','2026-12-15T10:00:00.000Z')");
 // a Film with a genre outside the vocabulary: its content policy is unknown: left out and named
 sql(file,"INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:8',1,'Film 8','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:8','tmdb','8',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:8',1,2020,100,'A film.','[\"Nonsense\"]','{}','2026-12-15T10:00:00.000Z')");
}

async function scenario({file,tool,env,worker,jwt,site}){
 readyFilms(file);
 // AIR-946: only the calls that judge compatibility read the recovery facts (one pass over every predicted Film)
 let material=0;const prepare=env.DB.prepare.bind(env.DB);
 env.DB.prepare=text=>{if(text.includes('CROSS JOIN film_metadata_field f'))material++;return prepare(text);};
 const reads=async(name,args)=>{material=0;await tool(name,args);return material;};
 // rows the legacy runner held before the cutover: stored-id keys, the legacy body, and a body size measured over the body only (smaller than the row)
 const legacyRow=n=>{const body={filmId:'tmdb_'+n,prediction:{predictedRating:3}},row={...body,itemDigest:'legacy-digest-'+n,origin:{runId:'legacy-run'},stagedAt:'2026-12-20T10:00:00.000Z'};return [row.filmId,row.itemDigest,JSON.stringify(body).length,JSON.stringify(row)];};
 for(const [at,n] of [51671,51672].entries()){const [id,digest,bytes,json]=legacyRow(n);sql(file,`INSERT INTO prediction_batch_stage (film_id,position,item_digest,held_by_run_id,held_at,body_bytes,item_json) VALUES ('${id}',${at},'${digest}','legacy-run','2026-12-20T10:00:00.000Z',${bytes},'${json}')`);}
 sql(file,"UPDATE prediction_batch_stage_head SET item_count=(SELECT COUNT(*) FROM prediction_batch_stage), total_bytes=(SELECT 2+SUM(body_bytes)+COUNT(*)-1 FROM prediction_batch_stage), revision=revision+1 WHERE id=1");
 const legacyStage=()=>sql(file,"SELECT * FROM prediction_batch_stage WHERE film_id LIKE 'tmdb%' ORDER BY film_id"),preserved=legacyStage();
 const dry=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',dryRun:true});
 assert.deepEqual(dry.data.unknownEligibility,['film--8'],dry.text);
 assert.equal(dry.data.status,'dry_run',dry.text);assert.equal(sql(file,'SELECT COUNT(*) n FROM prediction_run_manifest')[0].n,0,'a dry run writes nothing');
 material=0;
 const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',capacity:{remainingPercent:100}});
 assert.ok(material>0,'a start loads the recovery facts');
 assert.equal(start.isError,false,start.text);
 const {runId,lease:{epoch},films}=start.data,versions=()=>sql(file,'SELECT COUNT(*) n FROM film_prediction_version')[0].n,before=versions();
 assert.equal(start.data.status,'running');
 assert.deepEqual(start.data.unknownEligibility,['film--8']);
 assert.deepEqual(films.map(film=>[film.filmId,film.plan]).sort(),[['film--1','prediction_only'],['film--2','prediction_only'],['film--9','fingerprint_and_prediction']]);
 assert.ok(start.data.profile&&start.data.contract&&!films[0].inputDigest,'the legacy answer shape');
 const again=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',capacity:{remainingPercent:100}});
 assert.equal(again.data.runId,runId,again.text);assert.deepEqual(again.data.films,films,'a repeat of the same start rejoins its run');
 assert.equal((await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:1})).data.code,'task_args_mismatch');
 // a live lease answers first, before the idle quota outcome
 assert.equal((await tool('prediction_batch_start',{taskId:'task15',trigger:'scheduled',capacity:{remainingPercent:0}})).data.status,'already_running');
 assert.equal((await tool('prediction_batch_start',{taskId:'task15',trigger:'scheduled',capacity:{remainingPercent:0},dryRun:true})).data.reason,'quota');
 assert.equal((await tool('prediction_batch_start',{trigger:'manual',dryRun:true,pin:{filmIds:['film--1']}})).data.code,'pin_not_served');
 assert.equal((await tool('prediction_batch_manifest',{runId,taskId:'task00',part:'film',filmId:'film--1'})).data.film.filmId,'film--1');
 assert.equal((await tool('prediction_heartbeat',{runId,taskId:'task00'})).data.status,'running');
 assert.equal(await reads('prediction_heartbeat',{runId,taskId:'task00'}),0,'a heartbeat loads no recovery facts');
 assert.equal(await reads('prediction_batch_manifest',{runId,taskId:'task00',part:'film',filmId:'film--1'}),0,'a manifest part loads no recovery facts');
 const prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
 const assessment={assessmentVersion:1,ratingBasis:'Premise, execution and payoff of this film.',probability4PlusBasis:'Fit is moderate given mixed payoff.',tasteSignals:[],risks:[],uncertainties:[],research:{status:'not_attempted'},sources:[{kind:'model_knowledge',ref:'model_knowledge',usedFor:'taste match'}],conflicts:[],model:{status:'unavailable'}};
 const items=[{filmId:'film--1',prediction,assessment}];
 material=0;
 const submitted=await tool('prediction_batch_submit',{runId,epoch,taskId:'task00',items});
 assert.ok(material>0,'a submit still loads the recovery facts');
 assert.equal(submitted.isError,false,submitted.text);
 assert.equal(versions(),before+1,submitted.text);
 assert.equal(submitted.data.results[0].filmId,'film--1');
 assert.deepEqual(submitted.data.pendingFilmIds.sort(),['film--2','film--9']);
 assert.equal(sql(file,"SELECT v.predicted_rating r FROM film_prediction_pointer p JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.film_id='film:1'")[0].r,4);
 assert.equal(sql(file,'SELECT new_commits n FROM prediction_serving WHERE id=1')[0].n,1);
 const checked=await tool('prediction_batch_validate',{taskId:'task00',items:[{filmId:'film--2',prediction}]});
 assert.equal(checked.data.valid,true,checked.text);
 const rows=()=>sql(file,'SELECT total_changes() n, (SELECT COUNT(*) FROM film_prediction_version) v, (SELECT document_json FROM prediction_lease) l')[0];
 const state=rows(),dried=await tool('prediction_batch_submit',{runId,epoch,dryRun:true,items:[{filmId:'film--2',prediction},{filmId:'film--9',prediction},{filmId:'film--1',prediction},{filmId:'film--404',prediction}]});
 assert.equal(dried.isError,false,dried.text);
 assert.deepEqual(dried.data.results.map(r=>[r.filmId,r.status,r.liveInput]),[['film--2','would_write','same'],['film--9','validation_failure','same'],['film--1','already_current','not_eligible'],['film--404','not_in_manifest','not_eligible']],dried.text);
 assert.deepEqual(rows(),state,'a dry run writes nothing');
 material=0;
 const held=await tool('prediction_batch_hold',{runId,epoch,taskId:'task00',items:[{filmId:'film--2',prediction,assessment}]});
 assert.equal(material,0,'a hold loads no recovery facts');
 assert.equal(held.isError,false,held.text);
 assert.deepEqual((await tool('prediction_batch_manifest',{runId,taskId:'task00',part:'hold'})).data.filmIds,['film--2']);
 const used=await tool('prediction_batch_submit',{runId,epoch,taskId:'task00',useHeld:true});
 assert.equal(used.isError,false,used.text);
 assert.equal(versions(),before+2,used.text);
 assert.deepEqual(sql(file,'SELECT film_id,assessment_json FROM film_prediction_assessment ORDER BY film_id').map(row=>[row.film_id,JSON.parse(row.assessment_json)]),[['film:1',assessment],['film:2',assessment]],'the submitted assessment is stored, on a direct submit and through hold/useHeld');
 const document=(await tool('enrichment_schema',{})).data;
 const {fingerprintHash:_hash,sourceBasis:_basis,...fingerprint}={...fingerprintFixture({label:'stored',supported:13}),fingerprintSchemaVersion:start.data.contract.fingerprintSchemaVersion,moodLabels:['мрачный','напряжённый']};   // evidence-backed, so it is reusable
 const full=await tool('prediction_batch_submit',{runId,epoch,taskId:'task00',items:[{filmId:'film--9',fingerprint,prediction}]});
 assert.equal(versions(),before+3,full.text);
 material=0;
 const completed=await tool('prediction_complete',{runId,taskId:'task00'});
 assert.equal(material,0,'a completion loads no recovery facts');
 assert.equal(completed.isError,false,completed.text);
 await assertTerminalEvent({file,runId});
 await assertFilmLink({env,worker,jwt,site});
 assert.equal((await tool('prediction_heartbeat',{runId,taskId:'task00'})).isError,true);
 const idle=await tool('prediction_batch_start',{taskId:'task15',trigger:'scheduled',capacity:{remainingPercent:100}});
 assert.equal(idle.data.status,'idle',idle.text);assert.equal(idle.data.reason,'nothing_selectable');assert.deepEqual(idle.data.unknownEligibility,['film--8'],idle.text);
 assert.deepEqual(legacyStage(),preserved,'the legacy stage rows are preserved unchanged');
 console.log('film prediction runtime end to end: ok');
}

// AIR-1283 (ADR 0035 section 6): a run opened before a deploy that changes the contract takes no submit and no hold. The "deploy" is the same built Worker with another fingerprint prompt version.
export async function contractFence({file,profileHash}){
 const copy=file+'.contract';fs.copyFileSync(file,copy);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-contract-'));
 fs.cpSync(path.dirname(workerBundle().index),dir,{recursive:true});
 const index=path.join(dir,'index.js'),source=fs.readFileSync(index,'utf8'),line='const FINGERPRINT_PROMPT_VERSION=1;';
 assert.ok(source.includes(line));fs.chmodSync(index,0o600);fs.writeFileSync(index,source.replace(line,'const FINGERPRINT_PROMPT_VERSION=2;'));
 fs.writeFileSync(path.join(dir,'package.json'),'{"type":"module"}');
 try{
  await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async({tool,env,worker,jwt,site})=>{
   readyFilms(copy);
   const next=(await import(pathToFileURL(index).href)).default;
   const post=async(handler,route,body)=>{const waiting=[],response=await handler.fetch(new Request(site+'/api/enrichment/batch/'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:site,'Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify(body)}),env,{waitUntil:promise=>waiting.push(promise)});const data=await response.json();await Promise.allSettled(waiting);return {status:response.status,data};};
   const start=await tool('prediction_batch_start',{taskId:'task00',trigger:'scheduled'});assert.equal(start.data.status,'running',start.text);
   const own={runId:start.data.runId,epoch:start.data.lease.epoch,taskId:'task00'},prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
   assert.equal((await tool('prediction_batch_hold',{...own,items:[{filmId:'film--1',prediction}]})).data.status,'held');
   const state=()=>JSON.stringify(['prediction_run','prediction_batch_stage','film_prediction_retry','film_prediction_version','film_prediction_pointer'].map(table=>sql(copy,'SELECT * FROM '+table)));
   const before=state();
   for(const [route,body] of [['submit',{...own,items:[{filmId:'film--2',failure:{kind:'parse_error'}}]}],['submit',{...own,useHeld:true}],['hold',{...own,items:[{filmId:'film--2',prediction}]}]]){
    const out=await post(next,route,body);assert.deepEqual([out.status,out.data.code],[409,'contract_changed'],route+' '+JSON.stringify(out.data));
   }
   assert.equal(state(),before,'no failure, retry attempt or held commit was written');
   const same=await post(worker,'submit',{...own,useHeld:true});assert.equal(same.status,200,JSON.stringify(same.data));assert.equal(same.data.results[0].status,'created');
  }});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
 console.log('film prediction contract fence: ok');
}
