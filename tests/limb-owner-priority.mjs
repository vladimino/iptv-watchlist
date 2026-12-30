// ADR 0317: an owner answer in the Limb goes ahead of a running Discovery chunk. The owner routes run in the built Worker bundle over a real migrated schema with a
// signed Access JWT; TMDB is stubbed. The «chunk» here holds the real lease and gives it up as the real one does, by reading the request. Offline.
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
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER,TMDB_API_READ_ACCESS_TOKEN:'t',TMDB_REQUEST_INTERVAL_MS:0,DISCOVERY_OWNER_POLL_MS:20,DISCOVERY_OWNER_WAIT_MS:5000};
await probe.jwt();
const adminJwt=await probe.token();

const now=Date.now();
const item=(key,title)=>({key,title,normalizedTitle:title.toLowerCase(),year:2001,durations:[95],shows:[{channelId:'c1',channel:'Первый',start:now+3*3600000,end:now+5*3600000}],seenInLatestSnapshot:true,lastSeenAt:now-3600000,lastAiring:now+3*3600000});
const items=['Туман','Берег','Остров','Маяк','Лес','Река'].map(name=>item(name.toLowerCase()+'|2001',name));
const [fog,shore,island,beacon,wood,river]=items.map(row=>row.key);
// Its own binding, so a fault put on the routes does not touch the chunk.
const writerEnv={...env,DB:d1Standin(file),discoveryLease:null};
const take=async(context={programmeRunId:RUN})=>{const taken=await Authority.acquireLease(writerEnv,context);assert.ok(taken.lease,JSON.stringify(taken.busy));writerEnv.discoveryLease=taken.lease;return taken.lease;};
const first=await take();
await Authority.replaceLedger(writerEnv,{programmeRunId:RUN,items});
await Authority.routeWrite(writerEnv,'epg/discovery-resolution.json',Object.fromEntries(items.map(row=>[row.key,{status:'needs_verification',attempts:1,evidenceKey:Authority.evidenceKey(row),terminalReason:'awaiting_confirmation',retryAt:null}])));
await Authority.replaceCatalog(writerEnv,{tmdb_1:{id:'tmdb_1',tmdbId:'1',canonicalIdentity:'tmdb:1',title:'Другой',year:2001}});
await Authority.releaseLease(writerEnv,first);
// Production state: both Discovery evidence writers are on, so every owner write below passes the ADR 0227 commit-time fence.
await identityFenceOn(env);

const movie=id=>({id,title:'Фильм '+id,original_title:'Film '+id,release_date:'2001-05-05',runtime:95,overview:'О фильме.',genres:[{id:18,name:'драма'}],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}});
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{const found=/themoviedb\.org\/3\/movie\/(\d+)/.exec(String(input?.url??input));return found?Response.json(movie(Number(found[1]))):realFetch(input,init);};
const call=async(route,init)=>{const response=await bundle.worker.fetch(new Request(SITE+route,init),env,{waitUntil(){}});return {status:response.status,body:await response.json()};};
const headers=action=>({Origin:SITE,'X-IPTV-Admin-Action':action,'Content-Type':'application/json','Cf-Access-Jwt-Assertion':adminJwt});
const post=(path,body,action='discovery_identity_correct')=>call('/api/admin/discovery-recovery/'+path,{method:'POST',headers:headers(action),body:JSON.stringify(body)});
let serial=0;
const confirm=async(key,tmdbId)=>{
 const view=await call('/api/admin/discovery-recovery?key='+encodeURIComponent(key));
 const confirmed=await post('identity-confirm',{key,pin:view.body.pin,idempotencyKey:'owner-priority-'+String(++serial).padStart(4,'0'),accepted:true,effect:'assign',tmdbId,basis:'Выбрано владельцем в Лимбе',manualChoice:true});
 assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));return confirmed;
};
const execute=confirmed=>post('identity-correct',{confirmation:confirmed.body.confirmation});
const notFilm=async(key,value)=>post('not-film',{key,expectedDecisionHash:(await call('/api/admin/limb/candidates?key='+encodeURIComponent(key))).body.decisionHash,notFilm:value},'discovery_not_film');
const requested=()=>Authority.readOwnerLeaseRequest(writerEnv);
const requestRow=()=>rows(file,"SELECT state, expires_at FROM discovery_intent WHERE idempotency_key='owner-lease-request:v1'")[0]??null;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// A running chunk: it holds the lease, sees the request, optionally does one last write, and releases.
const chunkGivesWay=async(answer,{beforeRelease=async()=>{}}={})=>{
 const lease=await take();
 const pending=answer();
 for(let tries=0;!await requested();tries++){assert.ok(tries<500,'the refused answer asks for the lease: '+JSON.stringify(await Promise.race([pending,sleep(10)])));await sleep(10);}
 await beforeRelease();
 await Authority.releaseLease(writerEnv,lease);
 const done=await pending;
 assert.equal(await requested(),0,'a served request is withdrawn');
 return done;
};
sqlite(file,`UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='${T}' WHERE id=1;`);

// Confirm goes through too: it no longer refuses the owner as `writer_active`.
const during=await chunkGivesWay(()=>confirm(fog,'500'));
assert.ok(during.body.confirmation);
// Every owner answer of the Limb goes through while a chunk holds the lease: «Это он» with a film added (ADR 0313), «Не фильм» and its undo, «Отменить» and the removal.
const confirmed=await confirm(fog,'500');
const linked=await chunkGivesWay(()=>execute(confirmed));
assert.equal(linked.body.receipt?.state,'applied',JSON.stringify(linked.body));
assert.equal(linked.body.receipt?.filmAdded,true);
assert.equal((await chunkGivesWay(()=>notFilm(beacon,true))).body.changed,true);
assert.equal((await chunkGivesWay(()=>notFilm(beacon,false))).body.changed,true);
const requestId=confirmed.body.confirmation.idempotencyKey;
const preview=await call('/api/admin/discovery-recovery/revoke-preview?key='+encodeURIComponent(fog)+'&requestId='+requestId);
const revoked=await post('revoke-confirm',{key:fog,requestId,pin:preview.body.pin,basis:'Отмена',idempotencyKey:'owner-priority-revoke-1',accepted:true});
assert.equal((await chunkGivesWay(()=>post('revoke-execute',{confirmation:revoked.body.confirmation}))).body.receipt?.state,'applied');
assert.equal((await chunkGivesWay(()=>post('added-film-remove',{key:fog,requestId}))).body.result,'removed');

// Race: the chunk writes the very observation before it releases. The answer is refused and no film is added for it.
const filmsNow=()=>Number(rows(file,'SELECT COUNT(*) AS n FROM film')[0].n),before=filmsNow();
const raced=await confirm(shore,'600');
const refused=await chunkGivesWay(()=>execute(raced),{beforeRelease:async()=>{
 const stored=await Authority.readActiveDecision(writerEnv,shore);
 assert.deepEqual((await Authority.writeDecisionDelta(writerEnv,{[shore]:{previous:stored.decision,next:{...stored.decision,attempts:2}}},{lease:writerEnv.discoveryLease})).written,[shore]);
}});
assert.equal(refused.body.refusal,'record_changed',JSON.stringify(refused.body));
assert.equal(filmsNow(),before);

// A chunk that does not give way in time: the same refusal as before, nothing written; the request stays and lapses by itself.
env.DISCOVERY_OWNER_WAIT_MS=100;
const waiting=await confirm(island,'700');
const stuck=await take();
assert.equal((await execute(waiting)).body.refusal,'lease_held');
assert.equal(filmsNow(),before);
assert.ok(await requested()>Date.now());
assert.equal(requestRow().state,'approved');
// Only a fresh request counts: a past or a far deadline is ignored.
for(const at of [Date.now()-1,Date.now()+3600000]){
 sqlite(file,`UPDATE discovery_intent SET expires_at=${at} WHERE idempotency_key='owner-lease-request:v1';`);
 assert.equal(await requested(),0);
}
await Authority.releaseLease(writerEnv,stuck);

// The publication's own lease and the EPG-priority pause (ADR 0135) refuse at once and ask for nothing.
env.DISCOVERY_OWNER_WAIT_MS=60000;
sqlite(file,"DELETE FROM discovery_intent WHERE idempotency_key='owner-lease-request:v1';");
const publication=await take({programmeRunId:RUN,role:'epg'});
assert.equal((await execute(waiting)).body.refusal,'lease_held');
assert.equal(requestRow(),null);
await Authority.releaseLease(writerEnv,publication);
sqlite(file,"UPDATE published_epg_authority SET madrid_run_key='2020-01-01' WHERE id=1;");
assert.equal((await execute(waiting)).body.refusal,'lease_held');
assert.equal((await notFilm(wood,true)).body.refusal,'lease_held');
assert.equal(requestRow(),null);
sqlite(file,`UPDATE published_epg_authority SET madrid_run_key='${candidateOwedDay(Date.now())}' WHERE id=1;`);

// A record the chunk writes while the confirmation waits is refused `record_changed`.
const changing=items.find(row=>row.key===river).key;
const view=await call('/api/admin/discovery-recovery?key='+encodeURIComponent(changing));
const late=await chunkGivesWay(()=>post('identity-confirm',{key:changing,pin:view.body.pin,idempotencyKey:'owner-priority-changed',accepted:true,effect:'assign',tmdbId:'800',basis:'Выбрано',manualChoice:true}),{beforeRelease:async()=>{
 const stored=await Authority.readActiveDecision(writerEnv,changing);
 assert.deepEqual((await Authority.writeDecisionDelta(writerEnv,{[changing]:{previous:stored.decision,next:{...stored.decision,attempts:3}}},{lease:writerEnv.discoveryLease})).written,[changing]);
}});
assert.equal(late.body.refusal,'record_changed',JSON.stringify(late.body));

// The long wait ends as soon as the publication holds the lease.
const ends=answer=>Promise.race([answer,sleep(20000).then(()=>assert.fail('the answer is still waiting'))]);
const asked=async()=>{for(let tries=0;!await requested();tries++){assert.ok(tries<500,'asks for the lease');await sleep(10);}};
const withdraw=()=>sqlite(file,"DELETE FROM discovery_intent WHERE idempotency_key='owner-lease-request:v1';");
let held=await take();
let pending=execute(waiting);
await asked();
sqlite(file,"UPDATE discovery_lease SET holder_kind='epg' WHERE id=1;");
assert.equal((await ends(pending)).body.refusal,'lease_held');
await Authority.releaseLease(writerEnv,held);

// A failure while waiting (the request, the poll, the retried take) is the ordinary refusal, not an unknown answer.
const prepare=env.DB.prepare.bind(env.DB);
const fail=match=>{env.DB.prepare=sql=>{if(match(sql))throw new Error('D1_ERROR: overloaded');return prepare(sql);};};
const faults={
 request:sql=>/INSERT[^;]*discovery_intent/i.test(sql),
 poll:sql=>/^SELECT lease_id, expires_at(, holder_kind)? FROM discovery_lease/.test(sql),
 take:sql=>/UPDATE discovery_lease/i.test(sql),
};
for(const [name,match] of Object.entries(faults)){
 withdraw();
 held=await take();
 // The poll and the take fail only once the wait has begun.
 if(name==='request')fail(match);
 pending=execute(waiting);
 if(name!=='request'){await asked();fail(match);}
 if(name==='take')await Authority.releaseLease(writerEnv,held);
 const answer=await ends(pending);
 env.DB.prepare=prepare;
 assert.deepEqual([answer.status<500,answer.body.refusal],[true,'lease_held'],name+' '+JSON.stringify(answer));
 if(name!=='take')await Authority.releaseLease(writerEnv,held);
}
console.log('limb-owner-priority: ok');
