// ADR 0311 amendment (27 December 2026): the reviewed bulk removal of the recordings retired by ADR 0172, through the built Worker bundle, the real migrated schema and a signed owner Access JWT.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {loadBundle,Probe,TEAM,ADMIN_AUD,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {file,sqlite,T} from './support/admin-canonical-fixture.mjs';
import {rows} from './support/person-owner-fixture.mjs';
import {CANONICAL_READ_MAX_IDS} from '../src/canonical-read-model.js';
import {POLICY_CANDIDATES_SQL,POLICY_REFUSALS_SQL,REMOVAL_REFUSAL_SQL} from '../src/film-removal-owner.js';

// Ids of the ADR 0172 list; 424242 is not on it.
const film=(id,tmdb,title)=>`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${id}',1,'${title}','${T}');
INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${id}',1,'${T}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${tmdb}',1,0);`;
const admission=(tmdb,state)=>`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_${tmdb}','${tmdb}','movie','tmdb:${tmdb}',1,'${state}','{}');`;
sqlite(file,film('film:tmdb:1777','1777','Concert A')+film('film:tmdb:1781','1781','Returned B')+film('film:tmdb:5205','5205','Rated C')+film('film:tmdb:11019','11019','Admitted D')+film('film:tmdb:11194','11194','Superseded E')+film('film:tmdb:424242','424242','Not listed')
 +admission('11019','current')+admission('11194','superseded')+`
INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('film:tmdb:5205','rating',4,'${T}','owner','k','${'a'.repeat(64)}',1,'${T}');
INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('one','film:tmdb:1781','remove',NULL,'site','${T}');
INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) SELECT 'two','film:tmdb:1781','restore',seq,'site','${T}' FROM film_catalog_removal_decision WHERE request_id='one';
INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'${T}');
UPDATE watchlist_authority SET mode='d1' WHERE id=1;`);
const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.token();
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const call=async(route,init={})=>{const response=await bundle.worker.fetch(new Request(SITE+route,init),env,{waitUntil(){}});return {status:response.status,body:await response.json()};};
const owner={'Cf-Access-Jwt-Assertion':jwt};
const list=async()=>(await call('/api/admin/films/policy-removal',{headers:owner})).body;
const press=(filmId,body,headers={})=>call('/api/admin/films/'+encodeURIComponent(filmId)+'/removal',{method:'POST',headers:{Origin:SITE,'X-IPTV-Admin-Action':'film_removal',...owner,...headers},body:JSON.stringify(body)});
const decisions=()=>rows(file,'SELECT request_id,film_id,kind FROM film_catalog_removal_decision ORDER BY seq').slice(2);
const BATCH='0f8fad5b-d9cb-469f-a165-70867728950e';

// Owner only.
assert.equal((await call('/api/admin/films/policy-removal')).status,403);
// Candidates: listed, live, no current admission. A rating blocks; a restored Film is marked so the page leaves it unticked.
let read=await list();
assert.equal(read.result,'ready');
assert.deepEqual(read.items.map(item=>[item.filmId,item.returned]),[['film:tmdb:1777',false],['film:tmdb:1781',true],['film:tmdb:11194',false]].sort((a,b)=>read.items.findIndex(x=>x.filmId===a[0])-read.items.findIndex(x=>x.filmId===b[0])));
assert.equal(read.items.length,3);
assert.deepEqual(read.blocked.map(item=>[item.filmId,item.reasons,item.rating]),[['film:tmdb:5205',['rating'],4]]);

// One Film per request, through removeFilm with its refusals; the list is re-checked for the Film.
assert.deepEqual((await press('film:tmdb:424242',{action:'remove',batch:BATCH})).body,{result:'refused',reasons:['not_listed']});
assert.deepEqual((await press('film:tmdb:11019',{action:'remove',batch:BATCH})).body,{result:'refused',reasons:['admitted']});
assert.deepEqual((await press('film:tmdb:5205',{action:'remove',batch:BATCH})).body.reasons,['rating']);
assert.equal((await press('film:tmdb:1777',{action:'remove',batch:'x'})).status,400);
assert.equal((await press('film:tmdb:1777',{action:'remove',batch:BATCH},{Origin:'https://evil.test'})).status,403);
assert.deepEqual(decisions(),[]);
assert.equal((await press('film:tmdb:1777',{action:'remove',batch:BATCH})).body.result,'removed');
assert.equal((await press('film:tmdb:11194',{action:'remove'})).body.result,'removed');
assert.deepEqual(decisions().map(row=>row.request_id===`bulk-policy:${BATCH}:film:tmdb:1777`),[true,false]);
assert.deepEqual((await list()).items.map(item=>item.filmId),['film:tmdb:1781']);
// «Убранные» marks what came from the list: that is what «Вернуть все» restores.
const removedList=async()=>(await call('/api/admin/films/removed')).body.items;
assert.deepEqual((await removedList()).map(item=>[item.filmId,item.bulk]).sort(),[['film:tmdb:11194',false],['film:tmdb:1777',true]]);
assert.equal((await press('film:tmdb:1777',{action:'restore'})).body.result,'restored');
assert.deepEqual((await removedList()).map(item=>item.bulk),[false]);
assert.equal((await list()).items.find(item=>item.filmId==='film:tmdb:1777').returned,true);
// A stale «Вернуть все» cannot restore a removal made on the card: the server reads the mark of the active decision.
assert.equal((await press('film:tmdb:1777',{action:'remove'})).body.result,'removed');
assert.deepEqual((await press('film:tmdb:1777',{action:'restore',bulk:true})).body,{result:'refused',reasons:['not_bulk']});
assert.deepEqual((await removedList()).map(item=>item.filmId).sort(),['film:tmdb:11194','film:tmdb:1777']);
assert.equal((await press('film:tmdb:1777',{action:'restore'})).body.result,'restored');
assert.equal((await press('film:tmdb:1777',{action:'remove',batch:BATCH})).body.result,'removed');
assert.equal((await press('film:tmdb:1777',{action:'restore',bulk:true})).body.result,'restored');

// Above the maximum of one `displayTitles` call every Film still has its canonical title: the list is read in chunks.
const many=Array.from({length:CANONICAL_READ_MAX_IDS+5},(_,i)=>'film:tmdb:'+(900000+i));
sqlite(file,many.map((id,i)=>film(id,String(900000+i),'Original '+i)
 +`INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${id}','tmdb','Каноническое ${i}','1','{}','loc-${i}','${T}','${T}');
INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('many-${i}','${id}','remove',NULL,'site','${T}');`).join(''));
const long=await removedList();
assert.ok(long.length>CANONICAL_READ_MAX_IDS);
assert.equal(long.filter(item=>item.title.startsWith('Каноническое ')).length,many.length);

// The list reads the pending imports once; per candidate it must answer what the removal asserts: by Film id, by Letterboxd code and by TMDB id.
const hex=c=>c.repeat(64);
sqlite(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:1781','letterboxd','lidB',1,0);
INSERT INTO letterboxd_import_job (id,archive_sha256,generated_at,state,phase,created_at,updated_at) VALUES ('j','${hex('b')}','${T}','running','write','${T}','${T}');
INSERT INTO letterboxd_import_film (job_id,code,uri,name,watched) VALUES ('j','lidB','u','B',1);
INSERT INTO personal_import_intent (archive_sha256,chunk_no,items_hash,origin_generated_at,origin_generated_source,item_count,opened_at) VALUES ('${hex('c')}',0,'${hex('d')}','${T}','owner_declared',1,'${T}');
INSERT INTO personal_import_chunk_item (archive_sha256,chunk_no,lid,tmdb,admit,planned_json,item_digest,state,rev,updated_at) VALUES ('${hex('c')}',0,'lidZ','11194',0,'{}','${hex('e')}','planned',1,'${T}');`);
assert.equal((await press('film:tmdb:11194',{action:'restore'})).body.result,'restored');
const importing=(await list()).blocked.filter(item=>item.reasons.includes('import')).map(item=>item.filmId).sort();
assert.deepEqual(importing,['film:tmdb:11194','film:tmdb:1781']);
for(const id of [...importing,'film:tmdb:1777']){
 const bound=REMOVAL_REFUSAL_SQL.replaceAll('?',`'${id}'`);
 assert.equal(Number(rows(file,bound)[0].import),importing.includes(id)?1:0,id);
}
sqlite(file,`DELETE FROM letterboxd_import_film;DELETE FROM letterboxd_import_job;DELETE FROM personal_import_chunk_item;DELETE FROM personal_import_intent;`);
assert.equal((await press('film:tmdb:11194',{action:'remove'})).body.result,'removed');

// Production D1 is loaded: both list statements reach the Film tables by key.
const ids=JSON.stringify(['1777','1781']);
for(const statement of [POLICY_CANDIDATES_SQL,POLICY_REFUSALS_SQL]){
 const plan=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+statement.replace(/\?/g,`'${ids}'`)+';',encoding:'utf8'}).stdout;
 // The only scans left are the id list itself, the partial index of pending import rows and the list of import intents; no Film-keyed table is walked.
 const scans=plan.split('\n').filter(line=>/\bSCAN\b/.test(line)&&!/VIRTUAL TABLE|letterboxd_import_film_pending|autoindex_personal_import_intent_1|SCAN (job|intent|importing)$/.test(line));
 assert.deepEqual(scans,[],plan);
 assert.doesNotMatch(statement,/discovery_decision_history/);
 // The pending imports are read while the once-only sets are built, never under a correlated (per candidate) step.
 if(statement===POLICY_REFUSALS_SQL){
  assert.equal(plan.match(/letterboxd_import_film_pending/g).length,1,plan);
  assert.equal(plan.match(/autoindex_personal_import_intent_1/g).length,1,plan);
 }
}

// The page: the ticks, one confirmation, one request per Film, stop and continue, lost answers.
const handlers={},box={window:{addEventListener(){},removeEventListener(){}},setTimeout,crypto:{randomUUID:()=>BATCH},Intl,Set};
vm.createContext(box);
const source=fs.readFileSync('src/admin/film-removal-client.js','utf8');
vm.runInContext(`const ADMIN_API='/api/admin';
function adminEscape(v){return String(v??'');}
function adminUrl(s){return '/admin/films?id='+s.id;}
var screen='policy';function adminState(){return {view:'films',removed:screen};}
${source}
adminRunPause=0;`,box);
const sent=[];let answers=()=>({result:'removed'});
box.fetch=async(url,init)=>{sent.push([decodeURIComponent(url.split('/films/')[1].split('/')[0]),JSON.parse(init.body)]);const answer=answers(sent.length);if(!answer)throw new Error('lost');return {ok:true,json:async()=>answer};};
const host={innerHTML:'',querySelector:()=>null,addEventListener:(type,fn)=>{handlers[type]=fn;}};
box.host=host;
const run=text=>vm.runInContext(text,box);
const items=n=>Array.from({length:n},(_,i)=>({filmId:'film:'+i,tmdbId:String(i),title:'T'+i,year:2000,genres:['Music'],returned:i===1}));
box.adminCall=async()=>({ok:true,body:{result:'ready',items:items(5),blocked:[]}});
await run("adminRemovedSeq=1;adminPolicyLoad(host,1)");
assert.match(host.innerHTML,/Можно убрать: 5\. Отмечено: 4\. Оставляешь: 1\./);
assert.match(host.innerHTML,/музыка/);
// Nothing is sent before the confirmation.
await run("adminPolicyPress(host,'run')");
assert.equal(sent.length,0);
run("adminPolicyPress(host,'confirm')");
assert.match(host.innerHTML,/Убрать из каталога 4 фильма\?/);
// Stop after the second Film, then continue with the rest; a refusal is listed.
answers=n=>{if(n===2)run("adminPolicyPress(host,'stop')");return n===4?{result:'refused',reasons:['rating'],rating:3}:{result:'removed'};};
await run("adminPolicyPress(host,'run')");
assert.equal(sent.length,2);
assert.match(host.innerHTML,/Убрано 2 из 4\. Остальные 2 не тронуты\./);
assert.match(host.innerHTML,/Продолжить с оставшимися: 2/);
await run("adminPolicyPress(host,'continue')");
assert.deepEqual(sent.map(([id])=>id),['film:0','film:2','film:3','film:4']);
assert.ok(sent.every(([,body])=>body.action==='remove'&&body.batch===BATCH));
assert.match(host.innerHTML,/Готово, но не всё[\s\S]*Убрано 3 из 4[\s\S]*не убран: оценка 3 из 5/);
// Opening the list again is navigation, never a filled button.
assert.match(host.innerHTML,/class="pc-button is-quiet" data-policy="reload"/);
// Three lost answers in a row stop «Вернуть все».
sent.length=0;answers=()=>null;
run("adminRun=null;screen=true;adminRemovedItems="+JSON.stringify(items(5).map(item=>({...item,bulk:true,removedAt:'2026-12-27T10:00:00.000Z',held:{}}))));
// «Вернуть все» asks once: the first press and «Отмена» send nothing.
await run("adminPolicyPress(host,'restore-run')");
await run("adminPolicyPress(host,'restore-all')");
assert.match(host.innerHTML,/Вернуть в каталог 5 фильмов\?/);
await run("adminPolicyPress(host,'restore-cancel')");
await run("adminPolicyPress(host,'restore-run')");
assert.equal(sent.length,0);
await run("adminPolicyPress(host,'restore-all')");
await run("adminPolicyPress(host,'restore-run')");
assert.equal(sent.length,3);
assert.ok(sent.every(([,body])=>body.action==='restore'&&body.bulk===true&&body.batch===undefined));
assert.match(host.innerHTML,/Возвращено 0 из 5\. Остальные 2 не тронуты\./);
console.log('film-removal-policy: ok');
// A tick is kept in the page only.
run("adminRun=null;adminPolicy={items:"+JSON.stringify(items(3))+",blocked:[],checked:new Set(['film:0','film:1']),confirm:false}");
const tick=(id,checked)=>handlers.change({target:{closest:()=>({checked,getAttribute:()=>id})}});
run("adminBindRemovedList(host)");
tick('film:1',false);tick('film:2',true);
assert.equal(run("[...adminPolicy.checked].join()"),'film:0,film:2');
console.log('film-removal-policy ticks: ok');
