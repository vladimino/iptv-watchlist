// AIR-1264: the Admin section «Списки» through the built Worker on the real migration chain: the served page, its three reads (owner only, write nothing) and the
// page script's own commands (restore local and global, continue and close an import, manual addition) against the real API. Offline scratch sqlite; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {loadBundle,Probe,ADMIN_AUD,OWNER,SITE,TEAM} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';

const T='2026-12-01T00:00:00.000Z';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
const film=(id,tmdb)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'Film ${id}','${T}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','tmdb','${tmdb}',1,0);`
 +`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:${id}',1,2000,'[]','{}','${T}');`;
const file=migrated();
{const run=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+OPEN+STAGE_A_OPEN_SQL+film('a','10')+film('b','20')+film('c','30'),encoding:'utf8'});assert.equal(run.status,0,run.stderr);}
const dump=()=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<28}).stdout);

const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.token();
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER};
const call=async(path,init={},token=jwt)=>bundle.worker.fetch(new Request(SITE+path,{...init,headers:{...(token?{'Cf-Access-Jwt-Assertion':token}:{}),...(init.method==='POST'?{Origin:SITE}:{}),...init.headers}}),env,{waitUntil(){}});
const get=async path=>{const response=await call(path);assert.equal(response.status,200,path);return response.json();};
const post=async command=>{const response=await call('/api/collections',{method:'POST',headers:{'X-IPTV-Admin-Action':'collections','Content-Type':'application/json'},body:JSON.stringify(command)});const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));return body;};

// The page is served with the shared navigation and one bundle.
{
 const page=await (await call('/admin/collections')).text(),script=await (await call('/admin-collections.js')).text();
 assert.match(page,/<a href="\/admin\/collections" aria-current="page"[^>]*>Списки<\/a>/);
 assert.match(page,/<script src="\/admin-collections\.js"><\/script>/);
 assert.match(script,/X-IPTV-Admin-Action':'collections'/);
 for(const name of fs.readdirSync('public').filter(name=>/^admin.*\.html$/.test(name)&&name!=='admin-actions.html'))assert.match(fs.readFileSync('public/'+name,'utf8'),/href="\/admin\/collections"/,name);
}

// A world with two lists, a local and a global exclusion of one Film, an open import with unsettled items.
await post({action:'create',id:'collection:mcp:1',name:'Нуар'});
await post({action:'create',id:'collection:2',name:'Комедии'});
for(const [collectionId,filmId] of [['collection:mcp:1','film:a'],['collection:2','film:a'],['collection:mcp:1','film:b']])await post({action:'add',collectionId,filmId});
await post({action:'exclude',collectionId:'collection:mcp:1',filmId:'film:a'});
await post({action:'exclude_global',filmId:'film:a'});
const source={sourceKey:'s1',name:'Sight and Sound',url:'https://example.org/list'};
// Without a TMDB token the admission is a temporary failure, so item 2 stays pending and the import open.
await post({action:'import',importKey:'k1',collectionId:'collection:mcp:1',source,items:[{itemKey:'1',filmId:'film:c'},{itemKey:'2',tmdbId:'999',title:'New one'},{itemKey:'3',title:'Only a title',year:2000}]});

const before=dump();
const board=await get('/api/collections/exclusions?detail=1');
const history=await get('/api/collections/history?collectionId=collection%3Amcp%3A1');
const open=await get('/api/collections/unsettled');
for(const path of ['/api/collections/exclusions?detail=1','/api/collections/history','/api/collections/unsettled']){
 assert.equal((await call(path,{},null)).status,403,path);
 assert.equal((await call(path,{method:'HEAD'})).status,200,path);
}
assert.equal((await call('/api/collections/unsettled?collectionId=collection%3Anone')).status,404);
assert.equal(dump(),before,'reads write nothing');

assert.equal(board.items.length,1);
assert.deepEqual([board.items[0].filmId,board.items[0].year,board.items[0].global!==null,board.items[0].local.map(item=>item.name),board.items[0].memberOf.map(item=>item.name)],['film:a',2000,true,['Нуар'],['Комедии','Нуар']]);
assert.deepEqual(history.sources.map(item=>[item.name,item.url,item.films]),[['Sight and Sound',source.url,1]]);
assert.deepEqual([history.imports[0].state,history.imports[0].sourceUrl,history.imports[0].counts],['open',source.url,{added:1,pending:1,unresolved:1}]);
assert.deepEqual(open.items.map(item=>[item.itemKey,item.outcome,item.current.state]),[['2','pending','admissible'],['3','unresolved','unidentified']]);
assert.equal(open.next,null);

// ---- the page script's commands against the same Worker ----
const node={hidden:false,value:'',dataset:{},addEventListener(){},focus(){},set innerHTML(value){this.html=value;},get innerHTML(){return this.html||'';}};
const context={URLSearchParams,Intl,Date,console,encodeURIComponent,location:{search:'',pathname:'/admin/collections'},history:{replaceState(){}},
 document:{querySelector:()=>node,querySelectorAll:()=>[]},
 fetch:(path,init={})=>call(path,{method:init.method,body:init.body,headers:init.headers})};
vm.createContext(context);
vm.runInContext(fs.readFileSync('src/admin/collections-client.js','utf8')+'\n'+fs.readFileSync('public/admin-collections.js','utf8').replace(/\nclStart\(\);\s*$/,'\n')+'\nglobalThis.page={clState,clAskFor,clConfirmed,clLoad,clQuery,clSearch,clLimitsLoad,clLimitsSave};',context);
const {page}=context;
const confirm=async(tab,key)=>{page.clState.tab=tab;await page.clLoad();page.clState.confirm=page.clAskFor(key);const text=page.clState.confirm.text;await page.clConfirmed();return text;};

// Restore local while the global exclusion stands: not reported as back.
await confirm('exclusions','local:collection:mcp:1:film:a');
assert.match(node.textContent,/всё ещё скрыт во всех списках/);
// Restore global: earlier memberships return.
await post({action:'exclude',collectionId:'collection:mcp:1',filmId:'film:a'});
const warned=await confirm('exclusions','global:film:a');
assert.match(warned,/Вернётся в «Комедии»/);
assert.match(warned,/Останется скрыт в «Нуар»/);
assert.deepEqual((await get('/api/collections/exclusions?detail=1')).items.map(item=>[item.global,item.local.length]),[[null,1]],'the local exclusion survives the global restore');
assert.deepEqual((await get('/api/collections/collection%3A2')).items.map(item=>item.filmId),['film:a']);

// Continue: the stored items are sent back unchanged, so the content key matches (a different content would be refused).
await confirm('unsettled','step:k1');
assert.match(node.textContent,/^Шаг выполнен/);
// Manual addition from the catalogue leaves the import item as it was.
page.clState.tab='unsettled';await page.clLoad();
const item=page.clState.data.items.find(entry=>entry.itemKey==='3');
page.clState.find={id:JSON.stringify(['k1','3']),results:[{filmId:'film:b',title:{value:'Фильм Б'}}]};
page.clState.confirm=page.clAskFor('add:film:b');
assert.match(page.clState.confirm.text,/«Фильм Б».*позиция импорта останется/);
await page.clConfirmed();
assert.match(node.textContent,/уже был добавлен вручную/);
assert.equal((await get('/api/collections/unsettled')).items.find(entry=>entry.itemKey===item.itemKey).outcome,'unresolved');
await confirm('history','close:k1');
assert.equal((await get('/api/collections/history')).imports[0].state,'closed');
// Continued after it was closed elsewhere (the page still shows the old state): no step is claimed.
page.clState.tab='history';await page.clLoad();
page.clState.confirm=page.clAskFor('step:k1');await page.clConfirmed();
assert.match(node.textContent,/^Импорт уже закрыт: шаг не выполнялся/);

// The current state by stored outcome and reason: only a pending item with an unheld TMDB id is called admissible.
{
 await post({action:'import',importKey:'k2',collectionId:'collection:2',source,items:[['p','90'],['r1','91'],['r2','92'],['r3','93'],['u1','94'],['u2','10']].map(([itemKey,tmdbId])=>({itemKey,tmdbId}))});
 const CASES=[['p','pending',null,'admissible'],['r1','refused','policy_excluded','absent'],['r2','refused','not_a_movie','absent'],['r3','refused','title_missing','absent'],['u1','unresolved','year_mismatch','absent'],['u2','unresolved','year_mismatch','member']];
 const rows=CASES.map(([key,outcome,reason])=>`UPDATE collection_import_item SET outcome='${outcome}',reason=${reason?`'${reason}'`:'NULL'},film_id=NULL,source_is_new=NULL WHERE import_key='k2' AND item_key='${key}';`).join('');
 // 'u2' is the held Film film:a, which the import above settled; it is put back as unsettled.
 const run=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+rows,encoding:'utf8'});assert.equal(run.status,0,run.stderr);
 const found=new Map((await get('/api/collections/unsettled?collectionId=collection%3A2')).items.map(entry=>[entry.itemKey,entry]));
 for(const [key,outcome,reason,state] of CASES)assert.deepEqual([found.get(key).outcome,found.get(key).reason,found.get(key).current.state],[outcome,reason,state],key);
}

// The search: a long title is cut to the reader's limit, and an empty page with `next` is followed and never reported as the end.
{
 const long='one two three four five six seven eight nine ten '+'x'.repeat(300);
 assert.equal(page.clQuery(long),'one two three four five six seven eight');
 assert.equal([...page.clQuery('я'.repeat(500))].length,200);
 assert.equal((await call('/api/catalog/search?'+new URLSearchParams({q:page.clQuery(long)}))).status,200);
 const real=context.fetch,asked=[];
 page.clState.tab='unsettled';await page.clLoad();
 context.fetch=async path=>{asked.push(path);return Response.json({items:[],next:'c'});};
 asked.length=0;
 page.clState.find={id:JSON.stringify(['k1','3']),q:'',results:undefined};
 await page.clSearch('nothing');
 assert.deepEqual([asked.length,page.clState.find.more],[4,true]);
 assert.match(node.innerHTML,/поиск не дошёл до конца/);
 assert.doesNotMatch(node.innerHTML,/Ничего не найдено/);
 context.fetch=real;
}
// ---- the limits of the «Списки» overview: read on open, written one key at a time by the settings write, and the overview reader follows ----
{
 const settings=async(init={})=>call('/api/admin/settings/values',{method:init.method,body:init.body,headers:init.headers});
 context.fetch=(path,init={})=>path.startsWith('/api/admin/settings/values')?settings(init):call(path,{method:init.method,body:init.body,headers:init.headers});
 const fields={'#cl-near':{},'#cl-few':{},'#cl-limits-save':{},'#cl-limits-status':{}};
 context.document.querySelector=selector=>fields[selector]||node;
 const stored=()=>get('/api/collections/limits');
 await page.clLimitsLoad();
 assert.deepEqual([fields['#cl-near'].value,fields['#cl-few'].value,fields['#cl-near'].disabled],[5,5,false]);
 fields['#cl-near'].value='12';await page.clLimitsSave();
 assert.equal(fields['#cl-limits-status'].textContent,'Сохранено.');
 assert.deepEqual(await stored(),{nearPercent:12,fewCount:5,state:'saved'});
 // Changed elsewhere since this page read it: refused by the revision, and what is stored is shown.
 const other=await settings({method:'POST',headers:{'Content-Type':'application/json','X-IPTV-Admin-Action':'owner_setting'},body:JSON.stringify({key:'collections.near_percent',value:20,expectedRevision:1})});
 assert.equal(other.status,200);
 fields['#cl-near'].value='30';await page.clLimitsSave();
 assert.match(fields['#cl-limits-status'].textContent,/в другом месте/);
 assert.equal(fields['#cl-near'].value,20);
 fields['#cl-few'].value='0';await page.clLimitsSave();
 assert.match(fields['#cl-limits-status'].textContent,/целые числа/);
 assert.deepEqual(await stored(),{nearPercent:20,fewCount:5,state:'saved'});
 context.fetch=async()=>Response.json({error:'x'},{status:503});
 await page.clLimitsLoad();
 assert.deepEqual([fields['#cl-near'].value,fields['#cl-near'].disabled],['',true]);
 assert.match(fields['#cl-limits-status'].textContent,/не прочитаны/);
}

console.log('admin-collections: ok');
