// AIR-1200 (ADR 0313): «Это он» adds a movie that is not in the catalogue and «Отменить» removes it, through the built Worker bundle, the real migrated
// schema, the owner's browser routes and a signed Access JWT. TMDB is a local stub. Offline.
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

// The canonical admission is closed: said at confirm, nothing is written.
assert.equal((await confirm(fog,'500')).body.reason,'writer_closed');
sqlite(file,`UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='${T}' WHERE id=1;`);

// Refusals are said at confirm, before any catalogue write: a documentary, a dead TMDB id, a retired id.
const before=films();
for(const [id,reason] of [['99','policy_excluded'],['404','tmdb_not_found']]){
 const refused=await confirm(fog,id);
 assert.deepEqual([refused.status,refused.body.reason],[409,reason],JSON.stringify(refused.body));
 assert.equal(admitted(id),0);
}
assert.equal(films(),before);
assert.equal(count('SELECT COUNT(*) AS n FROM discovery_intent'),0,'a refusal issues nothing');
// MCP and every non-browser caller add nothing: the writer they share keeps `film_absent` (checked in tests/discovery-authority.mjs); the group gate refuses too.
assert.equal((await call('/api/admin/discovery-recovery/group-preview?tmdbId=555')).body.reason,'film_absent');

// «Это он»: confirm writes no catalogue fact; execute adds the film, then the ordinary decision.
const asked=await confirm(fog,'500');
assert.equal(asked.status,200,JSON.stringify(asked.body));
assert.deepEqual([asked.body.command.addFilm,admitted('500'),films()],[true,0,before]);
assert.equal(filmOf('500'),undefined);
const added=await execute(asked);
assert.equal(added.body.receipt?.state,'applied',JSON.stringify(added.body));
assert.deepEqual([added.body.receipt.filmAdded,admitted('500'),Boolean(filmOf('500'))],[true,1,true]);
const afterAdd=films();
// AIR-1187: the showings are attached by the answer itself, with no Discovery chunk.
const attached=key=>count(`SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='${RUN}' AND basis='discovery' AND match_reason='${key}'`);
assert.equal(attached(fog),1);
assert.equal(tmdb.filter(id=>id==='500').length,2,'one read at confirm, one at execute');
const replay=await execute(asked);
assert.deepEqual([replay.body.replayed,replay.body.receipt.filmAdded,films()],[true,true,afterAdd]);

// Undo: removal waits for the revoke; then the added film goes to «Убранные», and cannot be assigned while it is there.
const requestId=asked.body.confirmation.idempotencyKey;
assert.equal((await removeAdded(fog,requestId)).body.refusal,'not_revoked');
assert.equal(attached(fog),1);
assert.equal((await removeAdded(shore,requestId)).body.refusal,'not_added');
assert.equal((await post('added-film-remove',{key:fog,requestId},'film_removal')).status,403);
await undo(fog,requestId);
assert.equal(attached(fog),0,"«Отменить» removes the attached showings");
assert.equal(removed('500'),0);
const gone=await removeAdded(fog,requestId);
assert.equal(gone.body.result,'removed',JSON.stringify(gone.body));
assert.equal(removed('500'),1);
assert.equal((await removeAdded(fog,requestId)).body.result,'removed','a repeat changes nothing');
const hidden=await confirm(shore,'500');
assert.deepEqual([hidden.body.reason,hidden.body.filmId],['film_removed',filmOf('500')],JSON.stringify(hidden.body));
assert.equal((await call('/api/admin/discovery-recovery/group-preview?tmdbId=500')).body.reason,'film_removed');

// Another answer holds the movie: the link is revoked, the film stays and the reason is said. That other answer added nothing.
const first=await pick(shore,'600');
const second=await pick(island,'600');
assert.deepEqual([first.done.body.receipt.filmAdded,second.done.body.receipt.filmAdded??false],[true,false]);
await undo(shore,first.requestId);
assert.deepEqual((await removeAdded(shore,first.requestId)).body.reasons,['other_answer']);
assert.equal(removed('600'),0);
await undo(island,second.requestId);
assert.equal((await removeAdded(island,second.requestId)).body.refusal,'not_added');

// A removal refusal (the owner rated the film meanwhile) keeps the film.
const rated=await pick(beacon,'700');
sqlite(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('${filmOf('700')}','rating',4,'${T}','owner','k','${'a'.repeat(64)}',1,'${T}')`);
await undo(beacon,rated.requestId);
assert.deepEqual((await removeAdded(beacon,rated.requestId)).body.reasons,['rating']);
assert.equal(removed('700'),0);

// The Discovery lease is busy at execute: nothing is written and the same confirmation is repeated.
const waiting=await confirm(wood,'800');
const held=await Authority.acquireLease(authorityEnv,{programmeRunId:RUN});
const busy=await execute(waiting);
assert.equal(busy.body.refusal,'lease_held',JSON.stringify(busy.body));
assert.equal(admitted('800'),0);
await Authority.releaseLease(authorityEnv,held.lease);
// A failure between the admission and the decision: the film is in, the decision is not. The same confirmation completes it and still knows it added the film.
sqlite(file,"CREATE TRIGGER add_film_fault BEFORE INSERT ON film BEGIN SELECT RAISE(ABORT,'fault'); END;");
const failed=await execute(waiting);
assert.equal(failed.body.reason,'film_unresolved',JSON.stringify(failed.body));
assert.deepEqual([admitted('800'),Boolean(filmOf('800'))],[1,false]);
sqlite(file,'DROP TRIGGER add_film_fault');
// A new confirmation over the same partial state also records the addition (decision 7).
const again=await pick(wood,'800');
assert.equal(again.done.body.receipt.filmAdded,true);
assert.ok(filmOf('800'));

// The same confirmation repeated after such a failure completes it: the stored `filmAdded` is read, not computed again.
const repeat=await confirm(river,'850');
sqlite(file,"CREATE TRIGGER add_film_fault BEFORE INSERT ON film BEGIN SELECT RAISE(ABORT,'fault'); END;");
assert.equal((await execute(repeat)).body.reason,'film_unresolved');
sqlite(file,'DROP TRIGGER add_film_fault');
const completed=await execute(repeat);
assert.deepEqual([completed.body.receipt?.state,completed.body.receipt?.filmAdded],['applied',true],JSON.stringify(completed.body));
await undo(river,repeat.body.confirmation.idempotencyKey);

// An existing film with no admission row is admitted again but was not added: undo only revokes.
sqlite(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:900',1,'Film 900','${T}');
INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:900',1,'${T}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:900','tmdb','900',1,0);`);
const known=await pick(river,'900');
assert.deepEqual([known.done.body.receipt.filmAdded,admitted('900')],[false,1]);
// The admission write failed and another producer then added the movie: no admission row names this observation, so the new answer added nothing (decision 7).
const lost=await confirm(island,'950');
sqlite(file,"CREATE TRIGGER add_film_fault BEFORE INSERT ON discovery_admission BEGIN SELECT RAISE(ABORT,'fault'); END;");
assert.equal((await execute(lost)).body.reason,'admission_refused');
sqlite(file,'DROP TRIGGER add_film_fault');
assert.deepEqual([admitted('950'),Boolean(filmOf('950'))],[0,false]);
sqlite(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:950',1,'Film 950','${T}');
INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:950',1,'${T}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:950','tmdb','950',1,0);`);
const later=await pick(island,'950');
assert.equal(later.done.body.receipt.filmAdded,false);
await undo(island,later.requestId);
assert.equal((await removeAdded(island,later.requestId)).body.refusal,'not_added');
assert.equal(removed('950'),0);

// AIR-1187: a failure to attach never fails or undoes the answer, and repeating the same confirmation attaches, once.
sqlite(file,"CREATE TRIGGER attach_fault BEFORE INSERT ON published_epg_show BEGIN SELECT RAISE(ABORT,'fault'); END;");
const unattached=await pick(field,'900');
assert.equal(attached(field),0);
sqlite(file,'DROP TRIGGER attach_fault');
// Another confirmation under the same key reads the receipt and writes nothing.
const altered={...unattached.confirmed.body.confirmation,confirmedAt:new Date(Date.parse(unattached.confirmed.body.confirmation.confirmedAt)+1).toISOString()};
assert.equal((await post('identity-correct',{confirmation:altered})).body.replayed,true);
assert.equal(attached(field),0);
for(let turn=0;turn<2;turn++){
 assert.equal((await execute(unattached.confirmed)).body.replayed,true);
 assert.equal(attached(field),1);
}
assert.equal(count(`SELECT COUNT(*) AS n FROM discovery_decision WHERE observation_key='${field}' AND status='verified' AND tmdb_id='900'`),1);
// The group answer attaches through the same owner write.
const group=await call('/api/admin/discovery-recovery/group-preview?tmdbId=900');
const grouped=await post('group-confirm',{tmdbId:'900',pin:group.body.pin,keys:[hill,namesake],idempotencyKey:'add-film-group-0001',basis:'Группа',accepted:true});
assert.equal(grouped.status,200,JSON.stringify(grouped.body));
sqlite(file,"CREATE TRIGGER attach_fault BEFORE INSERT ON published_epg_show BEGIN SELECT RAISE(ABORT,'fault'); END;");
// The run stops after the first key; the resume applies the second and only then attaches the first.
sqlite(file,"CREATE TRIGGER group_stop BEFORE UPDATE ON discovery_intent WHEN NEW.idempotency_key LIKE 'add-film-group-0001%2' AND NEW.state='running' BEGIN SELECT RAISE(ABORT,'fault'); END;");
const run=()=>post('group-execute',{confirmation:grouped.body.confirmation});
const outcomes=answer=>answer.body.outcomes.map(o=>o.reason??o.outcome);
const both=()=>attached(hill)+attached(namesake);
const partial=await run();
assert.deepEqual(outcomes(partial),['applied','unknown'],JSON.stringify(partial.body));
assert.equal(both(),0);
sqlite(file,'DROP TRIGGER attach_fault');sqlite(file,'DROP TRIGGER group_stop');
const resumed=await run();
assert.deepEqual(outcomes(resumed),['applied','applied'],JSON.stringify(resumed.body));
assert.equal(both(),2);
assert.equal((await run()).body.replayed,true);
assert.equal(both(),2);
// Revoke removes only its own observation's rows, and a repeat of the revoked confirmation attaches nothing.
await undo(field,unattached.requestId);
assert.deepEqual([attached(field),both()],[0,2]);
await execute(unattached.confirmed);
assert.equal(attached(field),0);
// «Мои ответы»: the applied assigns the decision still carries, newest first, with the catalogue's own film name; revoked ones are gone.
const listed=await call('/api/admin/limb/answers');
assert.equal(listed.status,200,JSON.stringify(listed.body));
assert.deepEqual(listed.body.answers.map(a=>a.key).sort(),[wood,river,hill,namesake].sort(),JSON.stringify(listed.body));
assert.deepEqual(listed.body.answers.map(a=>a.at),listed.body.answers.map(a=>a.at).sort().reverse(),'newest first');
const woodAnswer=listed.body.answers.find(a=>a.key===wood);
assert.deepEqual([woodAnswer.title,woodAnswer.tmdbId,woodAnswer.filmAdded,woodAnswer.requestId,!!Date.parse(woodAnswer.at)],['Лес','800',true,again.requestId,true],JSON.stringify(woodAnswer));
assert.ok(woodAnswer.film.title);
assert.equal(listed.body.truncated,false);
// A record that left the programme keeps its title.
sqlite(file,`UPDATE discovery_observation SET residence='archive', source_key='archive:x' WHERE observation_key='${wood}'`);
assert.equal((await call('/api/admin/limb/answers')).body.answers.find(a=>a.key===wood).title,'Лес');
// AIR-1276 (ADR 0320): the same answers over /mcp/site. `limb_read` is the page's own read; admin_execute honours a manual choice and adds a film only when asked.
{
 const mcpJwt=await probe.jwt();
 const tool=async(name,args,jwt=mcpJwt)=>{
  const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
  if(response.status!==200)return {status:response.status};
  const {result}=await response.json();
  return {status:200,error:result.isError===true,text:result.content[0].text,body:result.isError?null:JSON.parse(result.content[0].text)};
 };
 const gora='гора|2001',steppe='степь|2001';
 assert.notEqual((await tool('limb_read',{view:'stuck'},adminJwt)).status,200,'another audience is refused');
 const calls=tmdb.length;
 const list=await tool('limb_read',{view:'stuck'});
 assert.deepEqual(list.body.rows,(await call('/api/admin/limb/stuck',{headers:{'Cf-Access-Jwt-Assertion':adminJwt}})).body.rows);
 assert.ok(list.body.rows.some(row=>row.key===gora)&&'next' in list.body);
 assert.equal(tmdb.length,calls,'the list calls no TMDB');
 assert.equal((await tool('limb_read',{view:'stuck',key:gora})).error,true,'an argument the view does not name is refused');
 const choices=await tool('limb_read',{view:'candidates',key:gora,q:'https://www.themoviedb.org/movie/111'});
 assert.deepEqual([choices.body.candidates[0].tmdbId,choices.body.candidates[0].refusal,typeof choices.body.decisionHash],['111','film_absent','string'],choices.text);
 const idem=()=>'mcp-limb-test-'+String(++serial).padStart(4,'0');
 const issue=async(action,args)=>tool('admin_execute',{action,step:'confirm',idempotencyKey:idem(),...args});
 const go=async(action,issued)=>(assert.ok(issued.body,action+': '+issued.text),tool('admin_execute',{action,step:'run',confirmation:issued.body.confirmation}));
 const view=await tool('admin_preview',{action:'discovery_identity_correct',key:gora});
 const assign={key:gora,pin:view.body.pin,effect:'assign',tmdbId:'111',basis:'owner approved'};
 // Without the flags the old answers stay, and nothing is added.
 assert.match((await issue('discovery_identity_correct',assign)).text,/film_absent/);
 assert.match((await issue('discovery_identity_correct',{...assign,addFilm:true})).text,/year_conflict/);
 assert.equal(admitted('111'),0);
 const asked=await issue('discovery_identity_correct',{...assign,addFilm:true,manualChoice:true});
 assert.deepEqual([asked.body.command.addFilm,asked.body.command.manualChoice,admitted('111')],[true,true,0],asked.text);
 const done=await go('discovery_identity_correct',asked);
 assert.deepEqual([done.body.receipt.state,done.body.receipt.filmAdded,admitted('111')],['applied',true,1],done.text);
 assert.equal((await go('discovery_identity_correct',asked)).body.replayed,true);
 const requestId=asked.body.confirmation.idempotencyKey;
 assert.ok((await tool('limb_read',{view:'answers'})).body.answers.some(row=>row.requestId===requestId));
 assert.match((await issue('discovery_added_film_remove',{key:gora,requestId})).text,/not_revoked/);
 assert.equal((await tool('limb_read',{view:'answers'})).body.next,null);
 const revocable=await tool('admin_preview',{action:'discovery_identity_revoke',key:gora,requestId});
 await go('discovery_identity_revoke',await issue('discovery_identity_revoke',{key:gora,pin:revocable.body.pin,requestId,basis:'undo'}));
 const removal=await issue('discovery_added_film_remove',{key:gora,requestId});
 // A refused removal is answered again as a refusal and the same confirmation still works once the reason is gone.
 sqlite(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('${filmOf('111')}','rating',4,'${T}','owner','k2','${'b'.repeat(64)}',1,'${T}')`);
 for(let i=0;i<2;i++)assert.deepEqual((await go('discovery_added_film_remove',removal)).body.reasons,['rating']);
 sqlite(file,`DELETE FROM personal_fact WHERE source_key='k2'`);
 assert.equal((await go('discovery_added_film_remove',removal)).body.result,'removed');
 assert.equal((await go('discovery_added_film_remove',removal)).body.result,'removed');
 assert.equal(removed('111'),1);
 // «Не фильм» and its undo; a stale hash is refused and a replay of an executed mark does not mark again.
 const state=await tool('admin_preview',{action:'discovery_not_film',key:steppe});
 assert.match((await issue('discovery_not_film',{key:steppe,notFilm:true,expectedDecisionHash:'stale'})).text,/record_changed/);
 const mark=await issue('discovery_not_film',{key:steppe,notFilm:true,expectedDecisionHash:state.body.decisionHash});
 assert.equal((await go('discovery_not_film',mark)).body.changed,true);
 const marked=await tool('limb_read',{view:'not_film'});
 const row=marked.body.rows.find(entry=>entry.key===steppe);
 assert.ok(row,marked.text);
 assert.equal((await go('discovery_not_film',await issue('discovery_not_film',{key:steppe,notFilm:false,expectedDecisionHash:row.decisionHash}))).body.changed,true);
 await go('discovery_not_film',mark);
 assert.equal((await tool('admin_preview',{action:'discovery_not_film',key:steppe})).body.notFilm,false);
}
// ADR 0311 amendment 2: a record whose title, year and length agree with a removed Film leaves the queue (the page and `limb_read` read the same handler), and comes back with the film.
{
 const steppe='степь|2001',film=filmOf('500');
 assert.equal(removed('500'),1);
 const owner={headers:{'Cf-Access-Jwt-Assertion':adminJwt}};
 const listed=async()=>(await call('/api/admin/limb/stuck',owner)).body.rows.map(row=>row.key);
 assert.ok((await listed()).includes(steppe),'another title stays');
 const writes=()=>count('SELECT COUNT(*) AS n FROM discovery_decision')+count('SELECT COUNT(*) AS n FROM discovery_intent');
 const before=writes();
 sqlite(file,`INSERT OR REPLACE INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,updated_at) VALUES ('${film}',1,2001,95,'[]','{}','${T}')`);
 sqlite(file,`INSERT INTO film_alias (film_id,kind,value) VALUES ('${film}','title','СТЕПЬ')`);
 assert.ok(!(await listed()).includes(steppe));
 assert.equal(writes(),before,'derived at read, nothing is written');
 // Only title aliases are titles: a Letterboxd short code is an identifier.
 sqlite(file,`UPDATE film_alias SET kind='letterboxd_short_code' WHERE film_id='${film}' AND value='СТЕПЬ'`);
 assert.ok((await listed()).includes(steppe),'a short code is not a title');
 sqlite(file,`UPDATE film_alias SET kind='title' WHERE film_id='${film}' AND value='СТЕПЬ'`);
 // A record that holds the id of a film still in the catalogue is asked about.
 assert.equal(removed('900'),0);
 const held=rows(file,`SELECT payload_json FROM discovery_decision WHERE observation_key='${steppe}'`)[0].payload_json;
 const scored=id=>sqlite(file,`UPDATE discovery_decision SET payload_json=json_set(payload_json,'$.scoring',json_object('acceptedTmdbId','${id}')) WHERE observation_key='${steppe}'`);
 scored('900');
 assert.ok((await listed()).includes(steppe),'a live id keeps the record');
 scored('500');
 assert.ok(!(await listed()).includes(steppe),'the removed id does not');
 sqlite(file,`UPDATE discovery_decision SET payload_json='${held.replace(/'/g,"''")}' WHERE observation_key='${steppe}'`);
 // Any one of the three that disagrees keeps the record in the queue.
 for(const [column,other,own] of [['year',1990,2001],['runtime',140,95]]){
  sqlite(file,`UPDATE film_metadata SET ${column}=${other} WHERE film_id='${film}'`);
  assert.ok((await listed()).includes(steppe),column);
  sqlite(file,`UPDATE film_metadata SET ${column}=${own} WHERE film_id='${film}'`);
 }
 assert.ok(!(await listed()).includes(steppe));
 // The owner's own search says the film is removed, not that the catalogue lacks it.
 const found=await call('/api/admin/limb/candidates?key='+encodeURIComponent(steppe)+'&q='+encodeURIComponent('https://www.themoviedb.org/movie/500'),owner);
 assert.deepEqual([found.body.candidates[0].refusal,found.body.candidates[0].removedFilmId],['film_removed',film],JSON.stringify(found.body));
 const restored=await call('/api/admin/films/'+encodeURIComponent(film)+'/removal',{method:'POST',headers:headers('film_removal'),body:JSON.stringify({action:'restore'})});
 assert.equal(restored.body.result,'restored',JSON.stringify(restored.body));
 assert.ok((await listed()).includes(steppe),'restoring brings the record back');
}
console.log('limb-add-film: ok');
