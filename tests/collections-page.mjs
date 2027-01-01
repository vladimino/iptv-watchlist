// AIR-1261: the «Списки» overview page: its pure rules (ring colour boundaries, query building, unavailable answers, cards) and the served assets and navigation. No browser, network or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';

const load=(file,name,extra='')=>new Function(extra+fs.readFileSync(file,'utf8')+';return '+name+';')();
const Page=load('public/collections.js','CollectionsPage');
const known=(watched,total)=>({state:'known',watched,total,percent:total?Math.floor(watched*100/total):0,complete:total>0&&watched===total});

// ---- ring colour: exact counts, the blue limit follows the setting, 100 only when everything is watched ----
for(const [watched,total,near,tone] of [
 [0,0,5,'gray'],[0,10,5,'gray'],[1,1000,5,'red'],[249,1000,5,'red'],[25,100,5,'yellow'],[95,100,5,'yellow'],[951,1000,5,'blue'],[999,1000,5,'blue'],[100,100,5,'green'],[90,100,5,'yellow'],[91,100,10,'blue'],
])assert.equal(Page.tone(known(watched,total),near),tone,`${watched}/${total} near ${near}`);
assert.equal(Page.tone({state:'unavailable',total:3},5),'unknown');

// ---- state, address and API query ----
assert.equal(Page.serialize(Page.parse('')),'');
assert.equal(Page.serialize(Page.parse('view=x&shows=y&nearPercent=40&fewCount=9&sort=year&watchlist=2')),'','an unreadable value is dropped');
assert.equal(Page.apiQuery(Page.parse('')),'sort=name&direction=asc');
assert.equal(Page.apiQuery(Page.parse('view=near&nearPercent=40&shows=soon&watchlist=1&future=1&sort=progress-desc'),{nearPercent:7,fewCount:3}),'remainingPercentBelow=7&programme=soon&watchlist=true&sort=progress&direction=desc');
assert.equal(Page.apiQuery(Page.parse('view=few')),'remainingCountBelow=5&sort=name&direction=asc');
assert.equal(Page.apiQuery(Page.parse('view=few'),{nearPercent:7,fewCount:3}),'remainingCountBelow=3&sort=name&direction=asc');
assert.equal(Page.apiQuery(Page.parse('view=half')),'overHalf=true&sort=name&direction=asc');
assert.equal(Page.apiQuery(Page.parse('view=done')),'completed=true&sort=name&direction=asc');

// ---- cards ----
const item={id:'collection:a b',name:'<i>Noir</i>',sourceCount:2,progress:known(999,1000),segments:{watched:999,released:0,unreleased:0,unknown:0,unreadRelease:1}};
const html=Page.card(item,5);
assert.match(html,/99%/);assert.doesNotMatch(html,/100%|<i>Noir/);
assert.match(html,/href="\/collections\/collection%3Aa%20b"/);
assert.match(html,/Дата выхода неизвестна: <b>1<\/b>/,'facts that were not read are unknown, never released or future');
assert.doesNotMatch(html,/Будущие/);
const empty=Page.card({...item,sourceCount:0,progress:known(0,0),segments:{watched:0,released:0,unreleased:0,unknown:0,unreadRelease:0}},5);
assert.match(empty,/Пока нет фильмов/);assert.doesNotMatch(empty,/завершён/);
const blind=Page.card({...item,progress:{state:'unavailable',watched:null,total:3,percent:null,complete:null},segments:null},5);
assert.match(blind,/прогресс недоступен/);assert.doesNotMatch(blind,/lists-bar|0%/);

// ---- counters, future links and the matched count (AIR-1261 rework) ----
const counted={...item,progress:known(1,9),segments:{watched:1,released:4,unreleased:2,unknown:2,unreadRelease:0},unwatched:{archive:3,soon:0,watchlist:null},matching:2};
const withCounts=Page.card(counted,5,Page.parse('shows=archive&watchlist=1'));
assert.match(withCounts,/href="\/collections\/collection%3Aa%20b\?watched=no&amp;programme=archive"[^>]*>.*?В архиве <b>3<\/b>/);
assert.doesNotMatch(withCounts,/Скоро <b>|Watchlist <b>/,'a zero and an unknown count are not shown');
assert.match(withCounts,/<a href="\/collections\/collection%3Aa%20b\?watched=no&amp;release=unreleased">Будущие: <b>2<\/b><\/a>/);
assert.doesNotMatch(withCounts,/release=unknown|>Дата выхода неизвестна: <b>2<\/b><\/a>/,'an unknown date is no future release and no link');
assert.match(withCounts,/Не смотрел, в архиве и в Watchlist: <b>2<\/b>/);
assert.match(withCounts,/watched=no&amp;programme=archive&amp;watchlist=1" aria-label="Открыть/);
assert.doesNotMatch(Page.card(counted,5),/lists-match/,'only under «Показы» or «Только Watchlist»');
assert.match(Page.card({...counted,unwatched:{archive:0,soon:1,watchlist:4}},5),/programme=soon"[\s\S]*watched=no&amp;watchlist=1"/);
const bars=card=>card.match(/<div class="lists-bar">.*?<\/ul>/)[0];
assert.equal(bars(withCounts),bars(Page.card(counted,5)),'filters change neither bar nor legend');
assert.match(withCounts,/data-rename title="Переименовать" aria-label="Переименовать «[^"]+»"><svg/);
assert.match(withCounts,/data-delete title="Удалить" aria-label="Удалить «[^"]+»"><svg/);

// ---- search: a part of the name, case and ё aside; in the address, not remembered; reset keeps it ----
const named=['Лучшие фильмы 2025','Лучшие фильмы 2026','Нуар','Ёлки'].map(name=>({name}));
const found=q=>Page.search(named,q).map(entry=>entry.name);
assert.deepEqual(found(' лучшие ФИЛЬМЫ '),['Лучшие фильмы 2025','Лучшие фильмы 2026']);
assert.deepEqual([found('елк'),found('xyz'),found('').length],[['Ёлки'],[],4]);
assert.equal(Page.serialize(Page.parse('q=%D0%BD%D1%83%D0%B0%D1%80&future=1')),'q=%D0%BD%D1%83%D0%B0%D1%80');
assert.equal(Page.apiQuery(Page.parse('q=x')),'sort=name&direction=asc','the search needs no read');
const Memory=new Function(fs.readFileSync('public/filter-memory.js','utf8')+';return FilterMemory;')();
assert.equal(Memory.pick('lists','q=x&view=half&future=1'),'view=half');
assert.match(Page.statusText(Page.parse(''),{items:[item],sources:{programme:'unavailable',watchlist:false}}),/не прочитана.*Watchlist прочитан не полностью/);

// ---- a filter that cannot be answered is said, not shown as an empty answer ----
assert.match(Page.failureText(409,{error:'collections_filter_unavailable',message:'collections_filter_unavailable: release'}),/нужные данные.*не значит/);
assert.match(Page.failureText(403,{error:'forbidden'}),/владельцу/);
assert.match(Page.failureText(503,undefined),/недоступны/);

// ---- a partly read programme is said for empty and non-empty results ----
const shows=Page.parse('shows=soon'),partly=items=>({items,sources:{programme:'incomplete',release:'read',watchlist:true}});
assert.match(Page.statusText(shows,partly([])),/может быть неполным/);
assert.doesNotMatch(Page.statusText(shows,partly([])),/не подходит ни один/);
assert.match(Page.statusText(shows,partly([item])),/^Программа передач прочитана не полностью/);
assert.equal(Page.statusText(shows,{items:[],sources:{programme:'complete'}}),'Под выбранные фильтры не подходит ни один список.');
assert.match(Page.statusText(Page.parse(''),partly([item])),/могут быть занижены\.$/,'the counters depend on the programme without a filter too');
assert.equal(Page.statusText(Page.parse(''),{items:[],sources:{programme:'complete'}}),'','no lists at all is said by the empty card');
assert.deepEqual([0,1,3,5,11,21,22,112].map(Page.countText),['','1 список','3 списка','5 списков','11 списков','21 список','22 списка','112 списков']);

// ---- a dialog closed while its command is on the way still reads the list again ----
for(const ok of [true,false]){
 const nodes=new Map(),node=()=>{const handlers={};return {handlers,value:'',textContent:'',innerHTML:'',hidden:false,disabled:false,dataset:{},addEventListener(type,run){handlers[type]=run;},setAttribute(){},removeAttribute(){},getAttribute:()=>null,focus(){},showModal(){},close(){handlers.close?.();}};};
 const doc={getElementById:id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);},querySelectorAll:()=>[]};
 const calls=[];let answer;
 const win={location:{search:''},history:{replaceState(){}},crypto:{randomUUID:()=>'x'},fetch:(url,options)=>{if(url.endsWith('/limits'))return Promise.resolve({ok:true,json:async()=>({nearPercent:5,fewCount:5,state:'default'})});calls.push(options?.method||'GET');return options?.method==='POST'?new Promise(done=>{answer=done;}):Promise.resolve({ok:true,json:async()=>({items:[]})});}};
 const Mounted=new Function('FilterMemory','ReturnHome','FilterUI',fs.readFileSync('public/collections.js','utf8')+';return CollectionsPage;')({recall:()=>'',save(){}},{keep:href=>href},{paintSwitch(){},paintReset(){}});
 Mounted.mount(doc,win);
 const settle=()=>new Promise(done=>setImmediate(done));
 await settle();
 doc.getElementById('lists-create').handlers.click();
 doc.getElementById('lists-name').value='Noir';
 const submitted=doc.getElementById('lists-form').handlers.submit({preventDefault(){}});
 doc.getElementById('lists-cancel').handlers.click();
 answer({ok,status:ok?200:503,json:async()=>({})});
 await submitted;
 assert.deepEqual(calls,['GET','POST','GET']);
 // No list at all: the empty card stands in for the toolbar and the header button.
 assert.deepEqual(['lists-empty','lists-toolbar','lists-create'].map(id=>doc.getElementById(id).hidden),[false,true,true]);
}

// ---- the limits are the owner's stored setting: none on the public page, no standing explanation, no browser copy ----
const overview=fs.readFileSync('public/collections.html','utf8');
assert.doesNotMatch(overview,/Будущие релизы|lists-future/);
assert.match(overview,/id="lists-search" type="search"/);
assert.doesNotMatch(overview,/near-percent|few-count|остаток меньше|непросмотренного/);
assert.doesNotMatch(fs.readFileSync('public/filter-memory.js','utf8'),/nearPercent|fewCount/);

// ---- the served page, its assets and the navigation entry ----
execFileSync(process.execPath,['build.mjs'],{stdio:'pipe'});
const {default:worker}=await import('../dist/server/index.js');
const get=async path=>{const response=await worker.fetch(new Request('https://x.test'+path),{},{waitUntil(){}});assert.equal(response.status,200,path);return response.text();};
const served=await get('/collections');
assert.match(served,/<a id="nav-lists" href="\/collections" data-return-carry>Списки<\/a>/);
assert.match(await get('/'),/href="\/collections"/);
for(const [,path] of served.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g))await get(path);
console.log('collections-page: ok');
