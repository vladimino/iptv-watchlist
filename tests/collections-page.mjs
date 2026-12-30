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
assert.equal(Page.serialize(Page.parse('view=x&shows=y&nearPercent=0&fewCount=abc&sort=year&watchlist=2')),'','an unreadable value is dropped');
assert.equal(Page.apiQuery(Page.parse('')),'sort=name&direction=asc');
assert.equal(Page.apiQuery(Page.parse('view=near&nearPercent=7&shows=soon&watchlist=1&future=1&sort=progress-desc')),'remainingPercentBelow=7&programme=soon&watchlist=true&release=unreleased&sort=progress&direction=desc');
assert.equal(Page.apiQuery(Page.parse('view=few')),'remainingCountBelow=5&sort=name&direction=asc');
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

// ---- a filter that cannot be answered is said, not shown as an empty answer ----
assert.match(Page.failureText(409,{error:'collections_filter_unavailable',message:'collections_filter_unavailable: release'}),/даты выхода.*не значит/);
assert.match(Page.failureText(403,{error:'forbidden'}),/владельцу/);
assert.match(Page.failureText(503,undefined),/недоступны/);

// ---- the served page, its assets and the navigation entry ----
execFileSync(process.execPath,['build.mjs'],{stdio:'pipe'});
const {default:worker}=await import('../dist/server/index.js');
const get=async path=>{const response=await worker.fetch(new Request('https://x.test'+path),{},{waitUntil(){}});assert.equal(response.status,200,path);return response.text();};
const served=await get('/collections');
assert.match(served,/<a id="nav-lists" href="\/collections" data-return-carry>Списки<\/a>/);
assert.match(await get('/'),/href="\/collections"/);
for(const [,path] of served.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g))await get(path);
console.log('collections-page: ok');
