// AIR-1264: the Admin section «Списки» through the built Worker on the real migration chain: the served page, its reads (owner only, write nothing, paged and searched on the
// server), the commands (restore, move an exclusion between one list and everywhere, match or dismiss a waiting import item) and the page script against the same Worker.
// Offline scratch sqlite; TMDB is answered here. No network or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {loadBundle,Probe,ADMIN_AUD,OWNER,SITE,TEAM} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';

const T='2026-12-01T00:00:00.000Z';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
 +"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+T+"';";
const film=(id,tmdb,title)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'${title}','${T}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','tmdb','${tmdb}',1,0);`
 +`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:${id}',1,2000,'[]','{}','${T}');`;
// 22 more globally excluded Films, so that the first page of exclusions ends before the list does.
const extra=Array.from({length:22},(_,at)=>String(at+1).padStart(2,'0'));
const file=migrated();
{const run=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+OPEN+STAGE_A_OPEN_SQL+film('a','10','Alpha')+film('b','20','Beta')+film('c','30','Gamma')+extra.map(n=>film('x'+n,'5'+n,'Zulu '+n)).join(''),encoding:'utf8'});assert.equal(run.status,0,run.stderr);}
const dump=()=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<28}).stdout);

const movie=id=>({id:Number(id),title:'Movie '+id,original_title:'Movie '+id,overview:'A story.',runtime:100,release_date:'1999-05-01',adult:false,genres:[{id:18,name:'драма'}],production_countries:[{iso_3166_1:'FR'}],credits:{crew:[{job:'Director',name:'Someone'}],cast:[]}});
const movies=new Map([['100',movie(100)],['10',movie(10)],['103',{...movie(103),adult:true}],['888',503]]);
let searched=['100','10'];
const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.token();
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
 const url=String(input?.url??input);
 if(!url.startsWith('https://api.themoviedb.org/'))return realFetch(input,init);
 if(url.includes('/3/search/movie'))return Response.json({results:searched.map(id=>movies.get(id))});
 const answer=movies.get(/\/3\/movie\/(\d+)/.exec(url)?.[1]);
 return typeof answer==='object'?Response.json(answer):new Response('{}',{status:answer??404});
};

const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER,TMDB_REQUEST_INTERVAL_MS:0,TMDB_API_READ_ACCESS_TOKEN:'t'};
const call=async(path,init={},token=jwt)=>bundle.worker.fetch(new Request(SITE+path,{...init,headers:{...(token?{'Cf-Access-Jwt-Assertion':token}:{}),...(init.method==='POST'?{Origin:SITE}:{}),...init.headers}}),env,{waitUntil(){}});
const get=async path=>{const response=await call(path);assert.equal(response.status,200,path);return response.json();};
const post=async command=>{const response=await call('/api/collections',{method:'POST',headers:{'X-IPTV-Admin-Action':'collections','Content-Type':'application/json'},body:JSON.stringify(command)});const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;};
const members=async id=>(await get('/api/collections/'+encodeURIComponent(id))).items.map(item=>item.filmId).sort();
const board=async(query='')=>get('/api/collections/exclusions?detail=1'+query);
const waiting=async(query='')=>get('/api/collections/unsettled'+query);

// The page is served with the shared navigation and one bundle; the imports tab and the limits form are gone.
{
 const page=await (await call('/admin/collections')).text(),script=await (await call('/admin-collections.js')).text();
 assert.match(page,/<a href="\/admin\/collections" aria-current="page"[^>]*>Списки<\/a>/);
 assert.match(page,/<script src="\/admin-collections\.js"><\/script>/);
 assert.doesNotMatch(page,/<select|Источники и импорты|Пороги обзора/);
 assert.match(script,/X-IPTV-Admin-Action':'collections'/);
 for(const name of fs.readdirSync('public').filter(name=>/^admin.*\.html$/.test(name)&&name!=='admin-actions.html'))assert.match(fs.readFileSync('public/'+name,'utf8'),/href="\/admin\/collections"/,name);
}

// A world: two lists, a local and a global exclusion of one Film, 22 more global ones, an open import and a second, processed one.
const noir='collection:mcp:1',fun='collection:2';
await post({action:'create',id:noir,name:'Нуар'});
await post({action:'create',id:fun,name:'Комедии'});
for(const [collectionId,filmId] of [[noir,'film:a'],[fun,'film:a']])await post({action:'add',collectionId,filmId});
await post({action:'exclude',collectionId:noir,filmId:'film:a'});
await post({action:'exclude_global',filmId:'film:a'});
for(const n of extra)await post({action:'exclude_global',filmId:'film:x'+n});
const source={sourceKey:'s1',name:'Sight and Sound',url:'https://example.org/list'};
// TMDB answers 404 for 999: a refusal. An item without an identity stays unresolved.
await post({action:'import',importKey:'k1',collectionId:noir,source,items:[{itemKey:'1',title:'Only a title',year:1975},{itemKey:'2',tmdbId:'999',title:'Not there'},{itemKey:'3',title:'Another'},{itemKey:'4',title:'Fourth'}]});

const before=dump();
const first=await board();
assert.equal(first.items.length,20);
assert.equal(first.next,20);
assert.deepEqual(first.counts,{exclusions:24,unsettled:4});
assert.deepEqual(first.lists.map(list=>list.name),['Комедии','Нуар']);
assert.deepEqual(first.items.slice(0,2).map(item=>[item.title,item.scope,item.name,item.memberOf.length,item.hiddenIn.length]),[['Alpha','global',null,2,1],['Alpha','list','Нуар',2,1]]);
const rest=await board('&offset=20');
assert.deepEqual([rest.items.length,rest.next],[4,null]);
// The search goes over every exclusion, not over the shown page.
assert.deepEqual((await board('&q=zulu%2022')).items.map(item=>item.title),['Zulu 22']);
const open=await waiting();
assert.deepEqual(open.items.map(item=>[item.itemKey,item.outcome,item.reason,item.collectionName]),[['1','unresolved','no_trusted_identity','Нуар'],['2','refused','not_a_movie','Нуар'],['3','unresolved','no_trusted_identity','Нуар'],['4','unresolved','no_trusted_identity','Нуар']]);
assert.deepEqual((await waiting('?q=only')).items.map(item=>item.itemKey),['1']);
const candidates=await get('/api/collections/candidates?importKey=k1&itemKey=1');
assert.deepEqual(candidates.candidates.map(entry=>[entry.tmdbId,entry.filmId,entry.directors[0]]),[['100',null,'Someone'],['10','film:a','Someone']]);
assert.equal((await call('/api/collections/candidates?importKey=k1&itemKey=none')).status,404);
for(const path of ['/api/collections/exclusions?detail=1','/api/collections/unsettled','/api/collections/candidates?importKey=k1&itemKey=1']){
 assert.equal((await call(path,{},null)).status,403,path);
 assert.equal((await call(path,{method:'HEAD'})).status,200,path);
}
assert.notEqual((await call('/api/collections/history')).status,200,'the imports read is gone with its tab');
assert.equal(dump(),before,'reads write nothing');

// ---- the switch between one list and everywhere ----
const rowsOf=async film=>(await board('&q='+film)).items.map(item=>item.scope+':'+(item.name??''));
const provenance=()=>sql(file,'SELECT collection_id,film_id,source_key FROM collection_recommendation UNION ALL SELECT collection_id,film_id,NULL FROM collection_manual_addition ORDER BY 1,2,3');
const held=provenance();
// The decision table: which exclusions stand (local in «Нуар», global) x direction of the move. A move never lands on an existing exclusion.
{
 const move=scope=>post({action:'exclusion_scope',filmId:'film:a',collectionId:noir,scope});
 const state=async(local,global)=>{
  await post({action:local?'exclude':'restore',collectionId:noir,filmId:'film:a'});
  await post({action:global?'exclude_global':'restore_global',filmId:'film:a'});
 };
 const stored=()=>sql(file,"SELECT collection_id FROM collection_exclusion WHERE film_id='film:a' UNION ALL SELECT 'global' FROM collection_global_exclusion WHERE film_id='film:a' ORDER BY 1").map(row=>row.collection_id).join();
 const events=()=>sql(file,'SELECT COUNT(*) AS n FROM event_record')[0].n;
 // Both write paths: without Events, then with the Event journal on.
 for(const journal of [false,true]){
  if(journal){const run=sqliteSync(['-bail',file],{input:"UPDATE event_authority SET mode='d1',generation=1,switched_at='"+T+"';",encoding:'utf8'});assert.equal(run.status,0,run.stderr);}
  for(const [local,global,scope,changed,after,reason] of [
  [false,false,'global',false,'','no_exclusion'],[false,false,'list',false,'','no_exclusion'],
  [true,false,'global',true,'global'],[true,false,'list',false,noir,'no_exclusion'],
  [false,true,'global',false,'global','no_exclusion'],[false,true,'list',true,noir],
  [true,true,'global',false,noir+',global','already_excluded'],[true,true,'list',false,noir+',global','already_excluded'],
 ]){
  await state(local,global);
  const count=events(),answer=await move(scope),row=JSON.stringify([local,global,scope]);
  assert.deepEqual([answer.changed,answer.reason,stored()],[changed,reason,after.split(',').sort().join()],row);
  assert.equal(events()-count,changed&&journal?1:0,row+' events');
  }
 }
 // Both stand: neither row offers a move onto the other, and lifting the global one leaves the local one.
 await state(true,true);
 const both=(await board('&q=alpha')).items;
 assert.deepEqual(both.map(item=>[item.scope,item.global,item.hiddenIn.length]),[['global',true,1],['list',true,1]]);
 await post({action:'restore_global',filmId:'film:a'});
 assert.deepEqual([await members(noir),await members(fun)],[[],['film:a']]);
 await post({action:'exclude_global',filmId:'film:a'});
 await post({action:'restore',collectionId:noir,filmId:'film:a'});
}
assert.deepEqual(provenance(),held,'no switch touches a recommendation or an addition');
assert.equal((await call('/api/collections',{method:'POST',headers:{'X-IPTV-Admin-Action':'collections','Content-Type':'application/json'},body:JSON.stringify({action:'exclusion_scope',filmId:'film:a',collectionId:noir,scope:'x'})})).status,400);

// ---- the waiting items ----
// A TMDB movie outside the catalogue is admitted by the import's own path, and the Film joins the list with the import's source.
const matched=await post({action:'match',importKey:'k1',itemKey:'1',tmdbId:'100'});
assert.deepEqual([matched.changed,matched.outcome],[true,'added']);
assert.deepEqual(await members(noir),[matched.filmId]);
assert.deepEqual(sql(file,`SELECT source_key FROM collection_recommendation WHERE film_id='${matched.filmId}'`).map(row=>row.source_key),['s1']);
assert.equal(JSON.parse(sql(file,"SELECT provenance_json FROM film_external_id WHERE scheme='tmdb' AND value='100'")[0].provenance_json).source,'collections_import');
assert.deepEqual((await waiting()).items.map(item=>item.itemKey),['2','3','4']);
// A repeat, or another tab that picked another Film, does nothing and says which Film answered the item.
for(const pick of [{tmdbId:'100'},{filmId:'film:c'}]){
 const stale=await post({action:'match',importKey:'k1',itemKey:'1',...pick});
 assert.deepEqual([stale.changed,stale.answered,stale.outcome,stale.filmId],[false,true,'added',matched.filmId]);
}
assert.deepEqual(await members(noir),[matched.filmId]);
// A catalogue Film; one hidden everywhere is recorded and stays hidden.
const hidden=await post({action:'match',importKey:'k1',itemKey:'2',filmId:'film:a'});
assert.deepEqual([hidden.changed,hidden.outcome],[true,'excluded_global']);
// A refused movie leaves the item waiting.
const refused=await post({action:'match',importKey:'k1',itemKey:'3',tmdbId:'103'});
assert.deepEqual([refused.changed,refused.reason],[false,'policy_excluded']);
assert.deepEqual((await waiting()).items.map(item=>item.itemKey),['3','4']);
// «Не фильм».
assert.equal((await post({action:'dismiss',importKey:'k1',itemKey:'3'})).changed,true);
assert.deepEqual((({changed,answered})=>[changed,answered])(await post({action:'dismiss',importKey:'k1',itemKey:'3'})),[false,true]);
const gone=await post({action:'match',importKey:'k1',itemKey:'3',filmId:'film:c'});
assert.deepEqual([gone.changed,gone.answered,gone.reason],[false,true,'owner_not_film']);
assert.deepEqual([(await waiting()).items.map(item=>item.itemKey),(await waiting()).counts.unsettled],[['4'],1]);
// A pending item of an open import: TMDB answers 503, so it stays pending, and answering it processes the import.
{
 await post({action:'import',importKey:'k2',collectionId:fun,source,items:[{itemKey:'p',tmdbId:'888',title:'Pending'}]});
 assert.equal(sql(file,"SELECT state FROM collection_import WHERE import_key='k2'")[0].state,'open');
 await post({action:'match',importKey:'k2',itemKey:'p',filmId:'film:b'});
 assert.equal(sql(file,"SELECT state FROM collection_import WHERE import_key='k2'")[0].state,'processed');
 assert.equal(sql(file,"SELECT COUNT(*) AS n FROM collection_import WHERE state='open'")[0].n,0,'no match run is left open');
}

// ---- the page script against the same Worker ----
const node={hidden:false,value:'',dataset:{},addEventListener(){},focus(){},querySelector:()=>null,set innerHTML(value){this.html=value;},get innerHTML(){return this.html||'';}};
const context={URLSearchParams,Intl,Date,console,encodeURIComponent,setTimeout,clearTimeout,location:{search:'',pathname:'/admin/collections'},history:{replaceState(){}},
 document:{querySelector:()=>node,querySelectorAll:()=>[]},
 fetch:(path,init={})=>call(path,{method:init.method,body:init.body,headers:init.headers})};
vm.createContext(context);
vm.runInContext(['src/admin/match-cards.js','src/admin/collections-client.js','public/admin-collections.js'].map(path=>fs.readFileSync(path,'utf8')).join('\n').replace(/\nclStart\(\);\s*$/,'\n')
 +'\nglobalThis.page={clState,clExclusionAsk,clUnsettledAsk,clConfirmed,clLoad,clLoadMore,clQuery,clSearch,clRender};',context);
const {page}=context;
await page.clLoad();
assert.equal(page.clState.data.items.length,20);
assert.match(node.innerHTML,/Показать еще/);
await page.clLoadMore({});
assert.equal(page.clState.data.items.length,23);
assert.match(node.innerHTML,/<a [^>]*>Alpha<\/a><span class="cl-dim">, 2000<\/span>.*везде/);
assert.doesNotMatch(node.innerHTML,/Происхождение/);
// Everywhere -> one list: the list is picked, the confirmation names who gets the Film back.
page.clState.confirm=page.clExclusionAsk('move:global:film:a');
assert.equal(page.clState.confirm.picked,'','two lists hold the Film: one must be picked');
assert.match(page.clState.confirm.text(noir),/В «Комедии» он появится снова/);
page.clState.confirm.picked=noir;await page.clConfirmed();
assert.match(node.textContent,/только в выбранном списке/);
assert.deepEqual(await rowsOf('alpha'),['list:Нуар']);
page.clState.confirm=page.clExclusionAsk('move:local:collection:mcp:1:film:a');
assert.match(page.clState.confirm.text,/во всех списках/);
await page.clConfirmed();
assert.match(node.textContent,/скрыт везде/);
page.clState.confirm=page.clExclusionAsk('global:film:a');
assert.match(page.clState.confirm.text,/Вернётся в «Комедии», «Нуар»/);
await page.clConfirmed();
assert.deepEqual(await members(fun),['film:a','film:b']);

// With both exclusions standing no move onto the other one is offered.
await post({action:'exclude',collectionId:noir,filmId:'film:a'});await post({action:'exclude_global',filmId:'film:a'});
page.clState.q='alpha';await page.clLoad();
assert.equal(page.clState.data.items.length,2);
assert.doesNotMatch(node.innerHTML,/data-ask="move:local:/,'the local row offers no move');
assert.deepEqual(page.clExclusionAsk('move:global:film:a').choices.map(list=>list.name),['Комедии'],'the global row offers only lists without their own exclusion');
page.clState.q='';await post({action:'restore_global',filmId:'film:a'});await post({action:'restore',collectionId:noir,filmId:'film:a'});

// The unresolved tab: the «Лимб» cards, a pick, and the queue empties.
page.clState.tab='unsettled';await page.clLoad();
assert.match(node.innerHTML,/Fourth.*«Нуар» · нет надёжного id.*Добавить.*Убрать/s);
page.clState.find={id:JSON.stringify(['k1','4']),q:''};
searched=['10'];await page.clSearch('Fourth');
assert.match(node.innerHTML,/class="wz-film".*Movie 10.*Не фильм/s);
page.clState.confirm=page.clUnsettledAsk('pick:10');
assert.match(page.clState.confirm.text,/Добавить «Movie 10».* в «Нуар»\?$/);
await page.clConfirmed();
assert.deepEqual([page.clState.data.items.length,page.clState.data.counts.unsettled],[0,0]);
assert.match(node.innerHTML,/Нерешённых позиций нет/);

// Stale tab: the page holds a row that was answered meanwhile. It never claims its own pick or its own removal.
{
 await post({action:'import',importKey:'k3',collectionId:noir,source,items:[{itemKey:'s1',title:'Stale one'},{itemKey:'s2',title:'Stale two'},{itemKey:'s3',title:'Stale three'}]});
 const pickInPage=async itemKey=>{
  page.clState.find={id:JSON.stringify(['k3',itemKey]),q:''};searched=['10'];await page.clSearch('Movie');
  page.clState.confirm=page.clUnsettledAsk('pick:10');
 };
 await page.clLoad();await pickInPage('s1');
 await post({action:'match',importKey:'k3',itemKey:'s1',filmId:'film:c'});
 await page.clConfirmed();
 assert.match(node.textContent,/уже разобрали/);assert.doesNotMatch(node.textContent,/Movie 10|остал/);
 await pickInPage('s2');
 await post({action:'dismiss',importKey:'k3',itemKey:'s2'});
 await page.clConfirmed();
 assert.match(node.textContent,/уже разобрали/);assert.doesNotMatch(node.textContent,/остал/);
 page.clState.confirm=page.clUnsettledAsk('drop:'+JSON.stringify(['k3','s3']));
 await post({action:'match',importKey:'k3',itemKey:'s3',filmId:'film:c'});
 await page.clConfirmed();
 assert.match(node.textContent,/уже разобрали/);assert.doesNotMatch(node.textContent,/убран/);
}

// A long title is cut to the catalogue search's limit.
{
 const long='one two three four five six seven eight nine ten '+'x'.repeat(300);
 assert.equal(page.clQuery(long),'one two three four five six seven eight');
 assert.equal([...page.clQuery('я'.repeat(500))].length,200);
}

// ---- the limits of the «Списки» overview: a section of «Настройки», written by the settings write, and the overview reader follows ----
{
 const settings=await (await call('/admin-settings.js')).text();
 assert.match(settings,/settingsGroup\('Списки'/);
 const values=await get('/api/admin/settings/values');
 assert.deepEqual([values.rules.collectionsNearPercent,values.rules.collectionsFewCount],[5,5]);
 const written=await call('/api/admin/settings/values',{method:'POST',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'owner_setting'},body:JSON.stringify({key:'collections.near_percent',value:12,expectedRevision:0})});
 assert.equal(written.status,200);
 assert.deepEqual(await get('/api/collections/limits'),{nearPercent:12,fewCount:5,state:'saved'});
}

console.log('admin-collections: ok');
