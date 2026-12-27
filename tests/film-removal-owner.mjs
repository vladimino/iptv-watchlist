// AIR-1195 / ADR 0311: «Убрать из каталога» and the restore, through the built Worker bundle, the real migrated schema and a signed owner Access JWT.
// The acceptance case of the card is «Туман», `film:tmdb:49426`.
import assert from 'node:assert/strict';
import {loadBundle,Probe,TEAM,ADMIN_AUD,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {file,sqlite,T} from './support/admin-canonical-fixture.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import * as Index from '../src/domain/film-search-index.js';
import {rows} from './support/person-owner-fixture.mjs';

const ID='film:tmdb:49426';
sqlite(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${ID}',1,'Туман','${T}');
INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${ID}',1,'${T}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${ID}','tmdb','49426',1,0),('${ID}','letterboxd','lidTuman',1,0);
INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${T}');
UPDATE watchlist_authority SET mode='d1' WHERE id=1;`);
const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.jwt();
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const adminJwt=await probe.token();
const call=async(route,init)=>{const response=await bundle.worker.fetch(new Request(SITE+route,init),env,{waitUntil(){}});return {status:response.status,body:await response.json()};};
const url=id=>'/api/admin/films/'+encodeURIComponent(id)+'/removal';
const press=(action,id=ID,headers={})=>call(url(id),{method:'POST',headers:{Origin:SITE,'X-IPTV-Admin-Action':'film_removal','Cf-Access-Jwt-Assertion':adminJwt,...headers},body:JSON.stringify({action})});
const state=async()=>(await call(url(ID))).body;
const decisions=()=>rows(file,'SELECT kind,origin FROM film_catalog_removal_decision ORDER BY seq').map(row=>row.kind+':'+row.origin);
const terms=()=>rows(file,`SELECT COUNT(*) AS n FROM film_search_term WHERE film_id='${ID}'`)[0].n;
const found=async()=>(await call('/api/admin/film-search?q='+encodeURIComponent('Туман'))).body.items.length;
const exec=text=>sqlite(file,text);

assert.deepEqual(await state(),{state:'live'});
// Only the owner's own page writes: a wrong origin, action header or no Access JWT changes nothing.
for(const headers of [{Origin:'https://evil.test'},{'X-IPTV-Admin-Action':'film_tmdb_replace'},{'Cf-Access-Jwt-Assertion':''}])assert.ok((await press('remove',ID,headers)).status>=401);
assert.deepEqual(decisions(),[]);

// Decision 9: each fact of the owner, and each unfinished import or synchronization, refuses; so does an unreadable state. Nothing is written.
const refusals=async()=>{const {body}=await press('preview');assert.equal(body.result,'refused',JSON.stringify(body));assert.equal((await press('remove')).body.result,'refused');assert.deepEqual(decisions(),[]);return body;};
const fact=(kind,value)=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('${ID}','${kind}',${value},'${T}','owner','k','${'a'.repeat(64)}',1,'${T}')`;
exec(fact('rating',3.5));
const rated=await refusals();
assert.deepEqual([rated.reasons,rated.rating],[['rating'],3.5]);
exec(`DELETE FROM personal_fact WHERE film_id='${ID}'`);
exec(fact('watched',1));assert.deepEqual((await refusals()).reasons,['watched']);
exec(`DELETE FROM personal_fact WHERE film_id='${ID}'`);
exec(`INSERT INTO watchlist_film (film_id,updated_at) VALUES ('${ID}','${T}')`);assert.deepEqual((await refusals()).reasons,['watchlist']);
exec(`DELETE FROM watchlist_film WHERE film_id='${ID}'`);
exec(`INSERT INTO film_anticipation (film_id,subscribed_at,subscribed_on) VALUES ('${ID}','${T}','2026-12-16')`);assert.deepEqual((await refusals()).reasons,['anticipated']);
exec(`DELETE FROM film_anticipation`);
exec(`INSERT INTO watchlist_membership_handoff (lid,first_version,state,attempts,updated_at) VALUES ('lidTuman',1,'pending',0,'${T}')`);assert.deepEqual((await refusals()).reasons,['sync']);
exec(`DELETE FROM watchlist_membership_handoff`);
exec(`INSERT INTO letterboxd_import_job (id,archive_sha256,generated_at,state,phase,created_at,updated_at) VALUES ('j','${'b'.repeat(64)}','${T}','running','write','${T}','${T}');
INSERT INTO letterboxd_import_film (job_id,code,uri,name,watched) VALUES ('j','lidTuman','u','Туман',1)`);
assert.deepEqual((await refusals()).reasons,['import']);
exec(`DELETE FROM letterboxd_import_film;DELETE FROM letterboxd_import_job`);
exec(`UPDATE personal_stage SET state='closed' WHERE stage='A'`);assert.deepEqual((await refusals()).reasons,['unreadable']);
exec(`UPDATE personal_stage SET state='open' WHERE stage='A'`);

// The confirmation reads and writes nothing.
const ready=(await press('preview')).body;
assert.deepEqual([ready.result,ready.title,ready.directors,ready.actors],['ready','Туман',0,0]);
assert.deepEqual(decisions(),[]);
// The Film is in the search index before the removal.
const unit=Index.planFilmSearchReplace(Index.buildFilmSearchRows({filmId:ID,displayTitle:null,originalTitle:'Туман',aliases:[]}));
await env.DB.batch(unit.map(item=>env.DB.prepare(item.sql).bind(...item.params)));
assert.ok(terms()>0&&await found()>0);

// The bell was rung and cleared before: two stored Events name the Film.
switchEventsToD1(file);
const bell=on=>call('/api/anticipated',{method:'POST',headers:{Origin:SITE,'Content-Type':'application/json','Cf-Access-Jwt-Assertion':adminJwt},body:JSON.stringify({id:ID,anticipated:on})});
assert.deepEqual([(await bell(true)).status,(await bell(false)).status],[200,200]);
const eventLinks=async()=>(await call('/api/events')).body.events.map(event=>[event.type,event.filmId??null,event.film.filmId??null,event.film.removed??false,event.film.title]);
const linked=[['unanticipated',ID,ID,false,'Туман'],['anticipated',ID,ID,false,'Туман']];
assert.deepEqual(await eventLinks(),linked);

// «Туман» goes: the decision, the empty search unit, «не найдено» by its direct address, «Убранные» holds it.
const removed=(await press('remove')).body;
assert.equal(removed.result,'removed');
assert.deepEqual(decisions(),['remove:site']);
assert.equal(terms(),0);
assert.equal((await state()).state,'removed');
assert.equal((await press('remove')).body.result,'removed','a repeat writes nothing');
assert.deepEqual(decisions(),['remove:site']);
assert.equal((await call('/api/films/'+encodeURIComponent(ID))).status,404);
assert.equal(await found(),0);
// Decision 15: the stored Events stay, with their stored text (none here: the title was a read-side overlay), and lose the link.
assert.deepEqual(await eventLinks(),linked.map(([type])=>[type,null,null,true,undefined]));
const list=(await call('/api/admin/films/removed')).body.items;
assert.deepEqual(list.map(item=>[item.filmId,item.title,item.tmdbId,item.rating,item.watchlist]),[[ID,'Туман','49426',null,false]]);
// Decision 2: a fact that arrives later is kept and shown in «Убранные»; the Film stays removed.
exec(fact('rating',4)+`;INSERT INTO watchlist_film (film_id,updated_at) VALUES ('${ID}','${T}')`);
assert.equal((await state()).state,'removed');
assert.deepEqual((await call('/api/admin/films/removed')).body.items.map(item=>[item.rating,item.watchlist]),[[4,true]]);
// Restore is allowed whatever the Film holds, and writes the search unit again.
assert.equal((await press('restore')).body.result,'restored');
assert.deepEqual(decisions(),['remove:site','restore:site']);
assert.ok(terms()>0);
assert.ok(await found()>0);
assert.deepEqual(await eventLinks(),linked);
assert.deepEqual((await call('/api/admin/films/removed')).body.items,[]);
assert.equal((await press('restore')).body.result,'restored');
assert.deepEqual(decisions(),['remove:site','restore:site']);
exec(`DELETE FROM personal_fact WHERE film_id='${ID}';DELETE FROM watchlist_film WHERE film_id='${ID}'`);

// The number of a merged Film is refused: the action belongs to the survivor.
exec(`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','${ID}','${T}')`);
assert.deepEqual((await press('remove','film:old')).body,{result:'merged',to:ID});

// The same action on /mcp/site.
const tool=async(name,args)=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
 const body=await response.json();assert.ok(body?.result,JSON.stringify(body));
 return {error:body.result.isError===true,data:body.result.structuredContent??null};
};
const execute=async(catalogOperation,idempotencyKey)=>{
 const issued=await tool('admin_execute',{action:'film_catalog',step:'confirm',idempotencyKey,canonicalFilmId:ID,catalogOperation});
 assert.equal(issued.error,false,JSON.stringify(issued.data));
 return issued.data.confirmation;
};
exec(fact('rating',2));
assert.equal((await tool('admin_execute',{action:'film_catalog',step:'confirm',idempotencyKey:'removal-test-000000000',canonicalFilmId:ID,catalogOperation:'remove'})).data.refusal,'has_owner_facts');
exec(`DELETE FROM personal_fact WHERE film_id='${ID}'`);
const confirmation=await execute('remove','removal-test-000000001');
const done=await tool('admin_execute',{action:'film_catalog',step:'run',confirmation});
assert.deepEqual([done.error,done.data.result,done.data.readback.state],[false,'removed','removed'],JSON.stringify(done.data));
assert.equal((await tool('admin_execute',{action:'film_catalog',step:'run',confirmation})).data.idempotent,true);
const back=await tool('admin_execute',{action:'film_catalog',step:'run',confirmation:await execute('restore','removal-test-000000002')});
assert.deepEqual([back.error,back.data.result],[false,'restored'],JSON.stringify(back.data));
assert.deepEqual(decisions().slice(2),['remove:mcp','restore:mcp']);
console.log('film-removal-owner: ok');
