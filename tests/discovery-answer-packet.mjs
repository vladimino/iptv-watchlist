// AIR-1289 (ADR 0326): the packet of independent «Лимб» answers on /mcp/site, through the built Worker bundle, the real migrated schema and a signed Access JWT.
// TMDB is a local stub. Offline.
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
const names=['Туман','Берег','Остров','Маяк','Лес','Река','Поле','Фильм 900','Гора','Степь'];
const items=names.map(name=>item(name.toLowerCase()+'|2001',name,['Поле','Фильм 900'].includes(name)?name:'c1'));
// A second record of the same title, for a group of two.
items.push({...item('фильм 900|2002','Фильм 900','second'),year:2002});
const extraKeys=Array.from({length:8},(_,i)=>'лента '+i+'|2001');
items.push(...extraKeys.map((key,i)=>item(key,'Лента '+i,'extra'+i)));
const namesake='фильм 900|2002';
const [fog,shore,island,beacon,wood,river,field,hill]=items.map(row=>row.key);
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

// Bulk reads: a full packet costs a constant number of queries, and each row is what a preview of that item alone says.
const bulk=[...items.slice(0,10).map((row,i)=>i%3===2?{key:row.key,effect:'not_film'}:{key:row.key,effect:['assign','reject'][i%3],tmdbId:['1','700'][i%3]}),{key:extraKeys[0],effect:'assign',tmdbId:'111',addFilm:true},{key:extraKeys[1],effect:'assign',tmdbId:'111'},...Array.from({length:38},(_,i)=>({key:'нет '+i+'|2001',effect:'assign',tmdbId:'1'}))];
const bulkFrom=env.DB.calls.queries,bulkSeen=await preview(bulk);
assert.equal(bulkSeen.error,false,bulkSeen.text);
const bulkRows=bulkSeen.body.items;
assert.ok(env.DB.calls.queries-bulkFrom<=60,'queries '+(env.DB.calls.queries-bulkFrom));
assert.equal(bulkRows.length,50);
for(const [index,item] of bulk.slice(0,13).entries())assert.deepEqual(bulkRows[index],(await preview([item])).body.items[0],item.key);
// Two keys of one new movie read it from TMDB once.
{
 const stubbed=globalThis.fetch;let reads=0;
 globalThis.fetch=async(input,init)=>{if(String(input?.url??input).includes('/movie/600'))reads++;return stubbed(input,init);};
 await preview([{key:items[9].key,effect:'assign',tmdbId:'600',addFilm:true},{key:'лента 1|2001',effect:'assign',tmdbId:'600',addFilm:true}]);
 globalThis.fetch=stubbed;
 assert.equal(reads,1);
}
// The preview writes nothing and names what would not run.
assert.deepEqual((await preview([{key:items[9].key,effect:'reject',tmdbId:'700'},{key:'лента 2|2001',effect:'assign',tmdbId:'111',addFilm:true},{key:'лента 1|2001',effect:'assign',tmdbId:'111',addFilm:true,manualChoice:true}])).body.items.map(row=>row.reason??'ok'),['not_on_decision','year_conflict','ok']);
const wanted=[
 {key:a,effect:'assign',tmdbId:'500',addFilm:true},
 {key:b,effect:'assign',tmdbId:'600',addFilm:true},
 {key:c,effect:'assign',tmdbId:'600',addFilm:true},
 {key:d,effect:'assign',tmdbId:'1'},
 {key:e,effect:'assign',tmdbId:'1'},
 {key:f,effect:'not_film'},
];
const intents=()=>count('SELECT COUNT(*) AS n FROM discovery_intent');
const seen=await preview([...wanted,{key:'степь|2001',effect:'assign',tmdbId:'800'}]);
assert.equal(seen.error,false,seen.text);
assert.deepEqual(seen.body.items.map(row=>row.reason??'ok'),['ok','ok','ok','ok','ok','ok','film_absent']);
assert.deepEqual([intents(),films('500'),films('600')],[0,0,0]);
assert.notEqual((await tool('admin_preview',{action,items:wanted},adminJwt)).status,200,'another audience is refused');
assert.match((await preview([wanted[0],{...wanted[0],tmdbId:'2'}])).text,/listed twice/);
const manifest=hashed(wanted,seen);
assert.match((await confirm([{...manifest[0],expectedDecisionHash:'stale'}])).text,/record_changed/);

// One confirmation; the call budget splits the run, the next call continues and repeats nothing.
const issued=await confirm(manifest);
assert.equal(issued.error,false,issued.text);
assert.deepEqual([intents(),films('500')],[0,0],'confirm writes no answer');
assert.match((await run({...issued.body.confirmation,pin:'x'.repeat(64)})).text,/confirmation_mismatch|invalid_request/);
env.DISCOVERY_PACKET_QUERY_BUDGET=400;
const before=env.DB.calls.queries;
const first=await run(issued.body.confirmation);
// Query ceiling of one add and one existing Film: 798 before the run reused its gate, schema and TMDB answers, 502 after; then one enrichment wake per call.
assert.ok(env.DB.calls.queries-before<=600,'queries '+(env.DB.calls.queries-before));
assert.equal(first.error,false,first.text);
assert.deepEqual([first.body.state,first.body.stopped,first.body.totals.applied,first.body.totals.remaining],['partial','call_budget',2,4],first.text);
delete env.DISCOVERY_PACKET_QUERY_BUDGET;
const second=await run(issued.body.confirmation);
assert.deepEqual([second.body.state,second.body.totals.applied,second.body.totals.filmsAdded,second.body.totals.markedNotFilm,second.body.totals.refused,second.body.totals.remaining],['finished',6,2,1,0,0],second.text);
assert.deepEqual([films('500'),films('600')],[1,1],'two keys of one new film add it once');
for(const row of second.body.items.filter(row=>row.outcome==='applied'))assert.ok(row.readback.decisionHash,row.key);
const answered=intents();
const again=await run(issued.body.confirmation);
assert.deepEqual([again.body.totals,intents()],[second.body.totals,answered]);

// An answer undone after the packet is not replayed by the same confirmation.
const mark=(await tool('admin_preview',{action:'discovery_not_film',key:f})).body;
const undo=await tool('admin_execute',{action:'discovery_not_film',step:'confirm',idempotencyKey:idem(),key:f,notFilm:false,expectedDecisionHash:mark.decisionHash});
await tool('admin_execute',{action:'discovery_not_film',step:'run',confirmation:undo.body.confirmation});
await run(issued.body.confirmation);
assert.equal((await tool('admin_preview',{action:'discovery_not_film',key:f})).body.notFilm,false);

// A record that changed after the confirmation is refused alone; a held lease stops the packet and the items stay for the next call.
const [g,h]=['гора|2001','степь|2001'];
const two=[{key:g,effect:'not_film'},{key:h,effect:'not_film'}];
const next=await confirm(hashed(two,await preview(two)));
sqlite(file,`UPDATE discovery_decision SET decision_hash='changed' WHERE observation_key='${g}'`);
const mixed=await run(next.body.confirmation);
assert.deepEqual(mixed.body.items.map(row=>row.reason??row.outcome),['record_changed','applied'],mixed.text);
// A held Discovery lease refuses nothing for good: the item waits and the same confirmation runs it later.
const note=key=>({key,effect:'not_film'});
const one=async key=>{const list=[note(key)];return (await confirm(hashed(list,await preview(list)))).body.confirmation;};
const assigned=async(key,tmdbId,extraFlags={},idempotencyKey=idem())=>{const list=[{key,effect:'assign',tmdbId,...extraFlags}];return confirm(hashed(list,await preview(list)),idempotencyKey);};
const free=extraKeys[0];
env.DISCOVERY_OWNER_POLL_MS=1;env.DISCOVERY_OWNER_WAIT_MS=5;
const busy=await assigned(free,'1',{},'x'.repeat(80));
assert.equal(busy.error,false,busy.text);
const holderEnv={...env,discoveryLease:null};
const holder=await Authority.acquireLease(holderEnv,{programmeRunId:RUN});
const waiting=await run(busy.body.confirmation);
assert.deepEqual([waiting.body.state,waiting.body.totals.refused,waiting.body.totals.remaining],['partial',0,1],waiting.text);
await Authority.releaseLease(holderEnv,holder.lease);
const resumed=await run(busy.body.confirmation);
assert.deepEqual(resumed.body.items.map(row=>row.outcome),['applied'],resumed.text);

// Documentary and unknown TMDB ids are refused in the preview, before the owner approves.
assert.deepEqual((await preview([{key:extraKeys[1],effect:'assign',tmdbId:'99',addFilm:true},{key:extraKeys[2],effect:'assign',tmdbId:'404',addFilm:true}])).body.items.map(row=>row.eligible),[false,false]);

// A «Не фильм» whose result was lost, then undone, is not written again.
const lost=await one(extraKeys[1]);
const put=bucket.put.bind(bucket);let saves=0;
bucket.put=async(name,...rest)=>{if(name.endsWith('.progress.json')&&++saves===2)throw new Error('lost');return put(name,...rest);};
await run(lost);
bucket.put=put;
const state=(await tool('admin_preview',{action:'discovery_not_film',key:extraKeys[1]})).body;
assert.equal(state.notFilm,true);
const back=await tool('admin_execute',{action:'discovery_not_film',step:'confirm',idempotencyKey:idem(),key:extraKeys[1],notFilm:false,expectedDecisionHash:state.decisionHash});
await tool('admin_execute',{action:'discovery_not_film',step:'run',confirmation:back.body.confirmation});
for(const object of bucket.objects.keys())if(object.endsWith(lost.idempotencyKey+'.progress.json')){const held=await (await bucket.get(object)).json();await put(object,JSON.stringify({...held,heldUntil:0}));}
const unproven=await run(lost);
assert.deepEqual(unproven.body.items.map(row=>row.outcome),['unknown'],unproven.text);
assert.equal((await tool('admin_preview',{action:'discovery_not_film',key:extraKeys[1]})).body.notFilm,false);
// A TMDB failure at run is not an answer about the record; a begun item under a held lease stays open; after expiry nothing is executed.
const flaky=await assigned(extraKeys[2],'7001',{addFilm:true});
const stub=globalThis.fetch;
globalThis.fetch=async(input,init)=>String(input?.url??input).includes('/movie/7001')?new Response('{}',{status:500}):stub(input,init);
const down=await run(flaky.body.confirmation);
assert.deepEqual([down.body.totals.refused,down.body.totals.remaining,down.body.items[0].reason],[0,1,'tmdb_unavailable'],down.text);
globalThis.fetch=stub;
assert.deepEqual((await run(flaky.body.confirmation)).body.items.map(row=>row.outcome),['applied']);
const late=await assigned(extraKeys[1],'1');
const realNow=Date.now;
Date.now=()=>realNow()+2*3600000;
const tooLate=await run(late.body.confirmation);
Date.now=realNow;
assert.match(tooLate.text,/confirmation_expired/);
// New films of one call are confirmed and admitted together; each answer still passes its own execute.
const grouped=(from,ids)=>ids.map((id,i)=>({key:extraKeys[from+i],effect:'assign',tmdbId:id,addFilm:true}));
const issue=async list=>confirm(hashed(list,await preview(list)));
const together=await issue(grouped(3,['801','802','803']));
sqlite(file,`UPDATE discovery_decision SET decision_hash='${'f'.repeat(64)}' WHERE observation_key='${extraKeys[4]}'`);
const groupFrom=env.DB.calls.queries;
const added=await run(together.body.confirmation);
assert.deepEqual(added.body.items.map(row=>[row.outcome,row.filmAdded??false]),[['applied',true],['refused',false],['applied',true]],added.text);
assert.deepEqual([films('801'),films('802'),films('803')],[1,0,1],'a record that changed adds no film');
// Query ceiling of a group of two new films and one refused item: 436 with a second observation per item, 362 without.
assert.ok(env.DB.calls.queries-groupFrom<=400,'queries '+(env.DB.calls.queries-groupFrom));
// A refused group admission leaves every answer to its own execute.
const fallback=await issue(grouped(6,['804','805']));
const batch=env.DB.batch;let broke=0;
env.DB.batch=async list=>{if(!broke&&list.filter(st=>/INSERT INTO discovery_admission/.test(st.statement)).length&&list.some(st=>st.params.includes('tmdb_804')&&st.params.includes('tmdb_805'))){broke++;throw new Error('D1 broke');}return batch.call(env.DB,list);};
const alone=await run(fallback.body.confirmation);
env.DB.batch=batch;
assert.equal(broke,1);
assert.deepEqual(alone.body.items.map(row=>[row.outcome,row.filmAdded??false]),[['applied',true],['applied',true]],alone.text);
// A film added with its group is removed like one added alone, after the answer is undone.
{
 const key=extraKeys[3],requestId=added.body.items[0].requestId;
 const step=async(name,args)=>{const issued=await tool('admin_execute',{action:name,step:'confirm',idempotencyKey:idem(),...args});assert.equal(issued.error,false,issued.text);return tool('admin_execute',{action:name,step:'run',confirmation:issued.body.confirmation});};
 const seen=await tool('admin_preview',{action:'discovery_identity_revoke',key,requestId});
 await step('discovery_identity_revoke',{key,pin:seen.body.pin,requestId,basis:'undo'});
 assert.equal((await step('discovery_added_film_remove',{key,requestId})).body.result,'removed');
}
console.log('discovery answer packet ok');
