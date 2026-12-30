// «Не тот фильм» (ADR 0306 amendment): the button's records on the typed Film read, the current film of the Limb card, and replace, «Отвязать»,
// «Только отвязать» and «Не фильм» through the existing owner routes. Built Worker, real migrated schema, signed Access JWT, TMDB stubbed. Offline.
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
const names=['Туман','Берег','Остров','Маяк','Лес','Река','Поле','Фильм 900'];
const items=names.map(name=>item(name.toLowerCase()+'|2001',name,['Поле','Фильм 900'].includes(name)?name:'c1'));
// A second record of the same title, for a group of two.
items.push({...item('фильм 900|2002','Фильм 900','second'),year:2002});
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
let searched=null;
const movie=id=>({id,title:'Фильм '+id,original_title:'Film '+id,release_date:'2001-05-05',runtime:95,overview:'О фильме.',genres:id===99?[{id:99,name:'документальный'}]:[{id:18,name:'драма'}],credits:{crew:[],cast:[]},translations:{translations:[]},alternative_titles:{titles:[]}});
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
 const url=String(input?.url??input),found=/themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
 if(searched&&/themoviedb\.org\/3\/search\/movie/.test(url))return Response.json({results:searched.map(movie)});
 if(!found)return realFetch(input,init);
 tmdb.push(found[1]);
 return found[1]==='404'?new Response('{}',{status:404}):Response.json(movie(Number(found[1])));
};
const call=async(route,init)=>{const response=await bundle.worker.fetch(new Request(SITE+route,init),env,{waitUntil(){}});return {status:response.status,body:await response.json()};};
const headers=action=>({Origin:SITE,'X-IPTV-Admin-Action':action,'Content-Type':'application/json','Cf-Access-Jwt-Assertion':adminJwt});
const post=(path,body,action='discovery_identity_correct')=>call('/api/admin/discovery-recovery/'+path,{method:'POST',headers:headers(action),body:JSON.stringify(body)});
let serial=0;
const write=async(key,effect,tmdbId)=>{
 const view=await call('/api/admin/discovery-recovery?key='+encodeURIComponent(key));
 const confirmed=await post('identity-confirm',{key,pin:view.body.pin,idempotencyKey:'wrong-match-test-'+String(++serial).padStart(4,'0'),accepted:true,effect,tmdbId,basis:'Выбрано владельцем в Лимбе',...(effect==='assign'?{manualChoice:true}:{})});
 assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
 const done=await post('identity-correct',{confirmation:confirmed.body.confirmation});
 assert.equal(done.body.receipt?.state,'applied',JSON.stringify(done.body));
 return {requestId:confirmed.body.confirmation.idempotencyKey,decisionHash:done.body.receipt.decisionHash};
};
const revoke=async(key,requestId)=>{
 const preview=await call('/api/admin/discovery-recovery/revoke-preview?key='+encodeURIComponent(key)+'&requestId='+requestId);
 const confirmed=await post('revoke-confirm',{key,requestId,pin:preview.body.pin,basis:'Отмена',idempotencyKey:'wrong-match-undo-'+String(++serial).padStart(4,'0'),accepted:true});
 assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
 assert.equal((await post('revoke-execute',{confirmation:confirmed.body.confirmation})).body.receipt?.state,'applied');
};
sqlite(file,`UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='${T}' WHERE id=1;`);
const filmOf=id=>rows(file,`SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value='${id}' AND trusted=1`)[0].film_id;
const shows=async id=>(await call('/api/catalog/film-id/'+encodeURIComponent(filmOf(id))+'?sections=availability')).body.sections.availability;
const card=async key=>(await call('/api/admin/limb/candidates?key='+encodeURIComponent(key))).body;

// An unattached record has no current film.
assert.equal((await card(fog)).current,undefined);
// The record that put a showing on the page is named beside the shows, from the rows the section already reads.
await write(fog,'assign','500');
let section=await shows('500');
assert.deepEqual([section.records,section.shows.length],[[fog],1],JSON.stringify(section));
assert.ok(!('record' in section.shows[0]));
// The card names the current film and never offers it among the choices.
let view=await card(fog);
assert.equal(view.current.tmdbId,'500');
assert.ok(!view.candidates.some(film=>film.tmdbId==='500'));
// An empty list says why: only the current film was found, which is not the same as nothing found at all.
for(const [results,only,count] of [[[500],true,0],[[],undefined,0],[[500,600],undefined,1]]){
 searched=results;
 const read=await card(fog);
 assert.deepEqual([read.searchFailed,read.onlyCurrent,read.candidates.length],[false,only,count],JSON.stringify(read));
}
searched=null;

// Replace: the showing moves; the film left behind has none and names no record.
const replaced=await write(fog,'assign','600');
assert.deepEqual([(await shows('600')).records,(await shows('500')).shows,(await shows('500')).records],[[fog],[],undefined]);
// «Отвязать» takes the new link back and does not restore the old one.
await revoke(fog,replaced.requestId);
assert.deepEqual([(await shows('600')).shows,(await shows('500')).shows,(await card(fog)).current],[[],[],undefined]);

// «Только отвязать» refuses the current film on this record.
await write(shore,'assign','700');
await write(shore,'reject','700');
assert.deepEqual([(await shows('700')).shows,(await card(shore)).current],[[],undefined]);

// «Не фильм»: a linked record refuses the mark, so the page unlinks first and marks over the new decision.
await write(island,'assign','800');
const notFilm=hash=>post('not-film',{key:island,expectedDecisionHash:hash,notFilm:true},'discovery_not_film');
assert.equal((await notFilm((await card(island)).decisionHash)).body.reason,'already_resolved');
const unlinked=await write(island,'reject','800');
assert.equal((await notFilm(unlinked.decisionHash)).body.changed,true);
assert.deepEqual((await shows('800')).shows,[]);
// ADR 0267: between a publication and its Discovery replay the readers also serve the previous run's rows. A rejected or replaced Film must not come back from them.
sqlite(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('run-before','published','2000-01-01T00:00:00.000Z','x','2000-01-01T00:00:00.000Z','2000-01-01T00:00:00.000Z');`);
const carry=key=>sqlite(file,`CREATE TABLE carried AS SELECT * FROM published_epg_show WHERE basis='discovery' AND match_reason='${key}' AND programme_run_id<>'run-before';
UPDATE carried SET programme_run_id='run-before';INSERT OR REPLACE INTO published_epg_show SELECT * FROM carried;DROP TABLE carried;`);
const previous=key=>rows(file,`SELECT film_id FROM published_epg_show WHERE programme_run_id='run-before' AND match_reason='${key}'`);

await write(shore,'assign','900');
carry(shore);
assert.equal(previous(shore).length,1);
await write(shore,'reject','900');
assert.deepEqual([(await shows('900')).shows,previous(shore)],[[],[]]);

await write(fog,'assign','901');
carry(fog);
const swapped=await write(fog,'assign','902');
assert.deepEqual([(await shows('901')).shows,previous(fog)],[[],[]]);
// «Отвязать» after a replacement: neither Film comes back, and the replaced one stays rejected, so no machine attaches it again.
await revoke(fog,swapped.requestId);
assert.deepEqual([(await shows('901')).shows,(await shows('902')).shows],[[],[]]);
const decision=JSON.parse(rows(file,`SELECT payload_json FROM discovery_decision WHERE observation_key='${fog}'`)[0].payload_json);
assert.ok(decision.rejectedTmdbIds.includes('901'),JSON.stringify(decision));
assert.equal(decision.revokedOwnerAssign.tmdbId,'902');
// A write the database refuses still answers the closed 503, and the Worker log names the real cause; the refused batch leaves no witness.
sqlite(file,`CREATE TRIGGER test_refuse_history BEFORE INSERT ON discovery_decision_history BEGIN SELECT RAISE(ABORT,'test_history_refused'); END;`);
const logged=[],realLog=console.log;
console.log=line=>logged.push(String(line));
const lost=await post('not-film',{key:beacon,expectedDecisionHash:(await card(beacon)).decisionHash,notFilm:true},'discovery_not_film');
console.log=realLog;
sqlite(file,'DROP TRIGGER test_refuse_history;');
assert.deepEqual([lost.status,lost.body],[503,{error:'storage_unavailable',refusal:'storage_unavailable'}]);
const failure=logged.map(line=>{try{return JSON.parse(line);}catch{return {};}}).find(line=>line.event==='discovery_recovery_failed');
assert.equal(failure?.action,'not-film');
assert.match(JSON.stringify(failure.chain),/test_history_refused/);
assert.equal(rows(file,'SELECT COUNT(*) AS n FROM identity_evidence_commit_witness')[0].n,0);
globalThis.fetch=realFetch;
console.log('limb wrong match ok');
