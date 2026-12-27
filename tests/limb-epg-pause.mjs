// ADR 0135 and the Limb (ADR 0306): while the EPG-priority pause holds, the owner's reads say so up front, and every answer the page offers is either refused
// without a write or, where it is not, stays offered. Built Worker bundle, real migrated schema, signed Access JWT, TMDB stubbed. Offline.
import assert from 'node:assert/strict';
import {loadBundle,Probe,TEAM,ADMIN_AUD,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {file,sqlite,T} from './support/admin-canonical-fixture.mjs';
import {rows} from './support/person-owner-fixture.mjs';
import * as Authority from '../src/discovery-authority.js';
import {candidateOwedDay} from '../src/domain/epg-priority-pause.js';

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
const item=(key,title)=>({key,title,normalizedTitle:title.toLowerCase(),year:2001,durations:[95],shows:[{channelId:'c1',channel:'Первый',start:now+3*3600000,end:now+5*3600000}],seenInLatestSnapshot:true,lastSeenAt:now-3600000,lastAiring:now+3*3600000});
const names=['Туман','Берег','Остров','Маяк','Лес','Река'];
const items=names.map(name=>item(name.toLowerCase()+'|2001',name));
const [fog,shore,island,beacon,wood,river]=items.map(row=>row.key);
const authorityEnv={...env,discoveryLease:null};
const lease=await Authority.acquireLease(authorityEnv,{programmeRunId:RUN});
authorityEnv.discoveryLease=lease.lease;
await Authority.replaceLedger(authorityEnv,{programmeRunId:RUN,items});
await Authority.routeWrite(authorityEnv,'epg/discovery-resolution.json',Object.fromEntries(items.map(row=>[row.key,{status:'needs_verification',attempts:1,evidenceKey:Authority.evidenceKey(row),terminalReason:'awaiting_confirmation',retryAt:null}])));
await Authority.replaceCatalog(authorityEnv,{tmdb_1:{id:'tmdb_1',tmdbId:'1',canonicalIdentity:'tmdb:1',title:'Другой',year:2001}});
await Authority.writeContinuation(authorityEnv,{stage:'paused',reason:null,remainingChunks:6,programmeRunId:RUN,at:new Date().toISOString()},null);
await Authority.routeWrite(authorityEnv,'epg/discovery-status.json',{schemaVersion:2,stage:'complete',programmeRunId:RUN,retryAt:null,at:new Date().toISOString()});
await Authority.releaseLease(authorityEnv,lease.lease);

// TMDB: one movie per id; 99 is a documentary, 404 does not exist.
const tmdb=[];
const movie=id=>({id,title:'Фильм '+id,original_title:'Film '+id,release_date:'2001-05-05',runtime:95,overview:'О фильме.',genres:id===99?[{id:99,name:'документальный'}]:[{id:18,name:'драма'}],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}});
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
let serial=0;
const confirm=async(key,tmdbId)=>{
 const view=await call('/api/admin/discovery-recovery?key='+encodeURIComponent(key));
 assert.equal(view.status,200,JSON.stringify(view.body));
 return post('identity-confirm',{key,pin:view.body.pin,idempotencyKey:'add-film-test-'+String(++serial).padStart(4,'0'),accepted:true,effect:'assign',tmdbId,basis:'Выбрано владельцем в Лимбе',manualChoice:true});
};
const execute=confirmed=>post('identity-correct',{confirmation:confirmed.body.confirmation});
const pick=async(key,tmdbId)=>{const confirmed=await confirm(key,tmdbId);assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));const done=await execute(confirmed);assert.equal(done.body.receipt?.state,'applied',JSON.stringify(done.body));return {done,requestId:confirmed.body.confirmation.idempotencyKey,confirmed};};
const undo=async(key,requestId)=>{
 const preview=await call('/api/admin/discovery-recovery/revoke-preview?key='+encodeURIComponent(key)+'&requestId='+requestId);
 const confirmed=await post('revoke-confirm',{key,requestId,pin:preview.body.pin,basis:'Отмена',idempotencyKey:'add-film-undo-'+String(++serial).padStart(4,'0'),accepted:true});
 assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
 const done=await post('revoke-execute',{confirmation:confirmed.body.confirmation});
 assert.equal(done.body.receipt?.state,'applied',JSON.stringify(done.body));
};
const removeAdded=(key,requestId)=>post('added-film-remove',{key,requestId});
const count=(sql)=>Number(rows(file,sql)[0].n);
const films=()=>count('SELECT COUNT(*) AS n FROM film');
const admitted=id=>count(`SELECT COUNT(*) AS n FROM discovery_admission WHERE film_id='tmdb_${id}'`);
const filmOf=id=>rows(file,`SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value='${id}' AND trusted=1`)[0]?.film_id;
const removed=id=>count(`SELECT COUNT(*) AS n FROM film_removed WHERE film_id='${filmOf(id)}'`);

sqlite(file,`UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='${T}' WHERE id=1;`);
const state=async()=>(await call('/api/admin/limb/stuck?state=1')).body;
const reads=async()=>[(await state()).hold,(await call('/api/admin/limb/stuck')).body.hold,(await call('/api/admin/limb/not-film')).body.hold,(await call('/api/admin/limb/candidates?key='+encodeURIComponent(shore))).body.hold];
const all=value=>[value,value,value,value],OPEN=all(null),EPG=all({kind:'epg'});
const notFilm=async(key,value)=>post('not-film',{key,expectedDecisionHash:(await call('/api/admin/limb/candidates?key='+encodeURIComponent(key))).body.decisionHash,notFilm:value},'discovery_not_film');
const restore=filmId=>call('/api/admin/films/'+encodeURIComponent(filmId)+'/removal',{method:'POST',headers:headers('film_removal'),body:JSON.stringify({action:'restore'})});

// Today's programme is out: nothing is said, and the answers that the pause will later refuse are made now.
assert.deepEqual(await reads(),OPEN);
const linked=await pick(fog,'500');
const marked=await notFilm(beacon,true);
assert.equal(marked.status,200,JSON.stringify(marked.body));
// A second added film, undone and removed, for «Вернуть в каталог».
const gone=await pick(wood,'600');
await undo(wood,gone.requestId);
assert.equal((await removeAdded(wood,gone.requestId)).body.result,'removed');
const waiting=await confirm(island,'800');
const revoke=await call('/api/admin/discovery-recovery/revoke-preview?key='+encodeURIComponent(fog)+'&requestId='+linked.requestId);
const revoked=await post('revoke-confirm',{key:fog,requestId:linked.requestId,pin:revoke.body.pin,basis:'Отмена',idempotencyKey:'pause-revoke-0001',accepted:true});
assert.equal(revoked.status,200,JSON.stringify(revoked.body));

// The programme of the owed day is not out: the pause holds, with the row still `clear` (no writer has armed it yet) and then armed.
sqlite(file,"UPDATE published_epg_authority SET madrid_run_key='2020-01-01' WHERE id=1;");
assert.deepEqual(await reads(),EPG);
const snapshot=()=>JSON.stringify(['discovery_decision','discovery_admission','film','film_removed'].map(table=>rows(file,'SELECT * FROM '+table+' ORDER BY 1,2')));
const before=snapshot();
assert.equal((await execute(waiting)).body.refusal,'lease_held','«Это он»');
assert.equal((await post('revoke-execute',{confirmation:revoked.body.confirmation})).body.refusal,'lease_held','«Отменить» an assignment');
assert.equal((await notFilm(river,true)).body.refusal,'lease_held','«Не фильм»');
assert.equal((await notFilm(beacon,false)).body.refusal,'lease_held','«Отменить» / «Вернуть» a «не фильм» mark');
assert.equal((await removeAdded(wood,gone.requestId)).body.refusal,'lease_held','the second half of «Отменить»');
assert.equal(snapshot(),before,'a refused answer writes nothing');
assert.deepEqual(await reads(),EPG);
// «Вернуть в каталог» is not a Discovery write: the pause does not refuse it, so the page keeps it enabled.
assert.equal((await restore(filmOf('600'))).body.result,'restored');

// The programme comes out: the state clears by itself on the next read and the same confirmation is accepted.
sqlite(file,`UPDATE published_epg_authority SET madrid_run_key='${candidateOwedDay(Date.now())}' WHERE id=1;`);
assert.deepEqual(await reads(),OPEN);
assert.equal((await execute(waiting)).body.receipt?.state,'applied');
// The programme is out and Discovery works through it: a live writer over owed work is named with the records left, and the same answers are refused.
const writer=await Authority.acquireLease(authorityEnv,{programmeRunId:RUN});
authorityEnv.discoveryLease=writer.lease;
const stored=await Authority.readContinuation(authorityEnv);
await Authority.writeContinuation(authorityEnv,{stage:'running',hopId:'hop-1',remainingChunks:7,programmeRunId:RUN,at:new Date().toISOString()},stored.etag);
await Authority.routeWrite(authorityEnv,'epg/discovery-status.json',{schemaVersion:2,stage:'running',programmeRunId:RUN,remaining:42,retryAt:null,at:new Date().toISOString()});
assert.deepEqual(await reads(),all({kind:'queue',remaining:42}));
assert.equal((await notFilm(river,true)).body.refusal,'lease_held');
// Between two chunks the lease is free: nothing is said and an answer is accepted.
await Authority.releaseLease(authorityEnv,writer.lease);
assert.deepEqual(await reads(),OPEN);
assert.equal((await notFilm(river,true)).status,200);
// The state read is an extra on the lists: when it fails they are still served, without `hold`; «Проверить» is refused.
const db=env.DB,prepare=db.prepare.bind(db);
db.prepare=sql=>{if(sql.includes('AS live_json')&&!sql.includes('payload_json, d.payload_json'))throw new Error('D1_ERROR: overloaded');return prepare(sql);};
for(const route of ['/api/admin/limb/stuck','/api/admin/limb/not-film']){
 const answer=await call(route);
 assert.equal(answer.status,200,route+' '+JSON.stringify(answer.body));
 assert.ok(Array.isArray(answer.body.rows)&&!('hold' in answer.body),route);
}
assert.equal((await call('/api/admin/limb/stuck?state=1')).status,503);
db.prepare=prepare;
console.log('limb-epg-pause: ok');
