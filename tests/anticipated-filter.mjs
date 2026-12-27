import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
import {findsPageQuery} from '../src/published-epg.js';

// AIR-1051 (ADR 0285 decision 6): the main-page filter «Особо жду» (`anticipated=1`). It only narrows the programme cards, the shortlist, the Finds and the counters by AND,
// and it never shows all films or «не найдено» while the list is loading or unavailable. The list itself is the real `public/anticipated.js` with a stubbed fetch.
const hour=3600000,t0=Date.parse('2026-10-15T10:00:00Z');
const html=fs.readFileSync('public/index.html','utf8'),source=fs.readFileSync('public/app.js','utf8');
assert.match(html,/id="last-chance-only"><span>Последний шанс<\/span><i aria-hidden="true"><\/i><\/button><button type="button" class="f-switch" role="switch" aria-checked="false" id="anticipated-only"><span>Особо жду<\/span>/,'«Особо жду» is a switch beside «Последний шанс»');

const box=()=>({hidden:false,textContent:'',innerHTML:'',value:'',title:'',checked:false,className:'',classList:{remove(){},add(){},contains(){return false}},style:{},dataset:{},attrs:{},setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k]??null},removeAttribute(){},querySelector(){return box()},focus(){}});
const nodes=new Map();
const node=selector=>{if(!nodes.has(selector))nodes.set(selector,box());return nodes.get(selector);};
let answer={ok:false};
const ctx=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,JSON,console,fetch:async()=>({ok:answer.ok,json:async()=>answer.body}),
 document:{querySelector:node,querySelectorAll:()=>[],documentElement:{classList:{toggle(){}}}},window:{history:{state:null,pushState(){},replaceState(){}},location:{href:'https://iptv.local/',pathname:'/',search:'',hash:''}}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/anticipated.js','utf8')+source.replace(/init\(\);\s*$/,''),ctx);
const run=code=>vm.runInContext(code,ctx);
const show=(start,length=2)=>({channelId:'c',channel:'Кино',start,end:start+length*hour});
const film=(id,shows)=>({id,tmdbId:id.replace('tmdb_',''),title:id,original:id,year:2020,runtime:100,genres:['Драма'],directors:[],actors:[],shows});
ctx.list=[film('tmdb_1',[show(t0-10*hour)]),film('tmdb_2',[show(t0-10*hour)]),film('tmdb_3',[show(t0+5*hour)])];
run(`report={updatedAt:new Date(${t0}).toISOString(),window:{from:${t0}-72*${hour},to:${t0}+48*${hour}},films:[]};films=list;enrichment={films:{}};ratingsLoaded=true;viewClock=${t0};state.sort='title';`);
const visible=()=>run('visibleFilms().map(f=>f.id)').slice().sort();

// URL, history and reset.
assert.equal(run("readUrlState(new URL('https://iptv.local/?anticipated=1')).anticipatedOnly"),true);
assert.equal(run("readUrlState(new URL('https://iptv.local/?anticipated=0')).anticipatedOnly"),false);
run('state.anticipatedOnly=true');
assert.equal(run("urlForState('https://iptv.local/').search"),'?sort=title&anticipated=1');
assert.equal(run("filterStateKey(state)!==filterStateKey({...state,anticipatedOnly:false})"),true);
assert.equal(run('findsContextActive(findsContext())'),true);

// Loading: nothing matches and the page says so, with unknown counters.
run('render()');
assert.deepEqual(visible(),[]);
assert.equal(node('#result-count').textContent,'Загружаем «Особо жду»…');
assert.equal(node('#count-all').textContent,'—');
assert.equal(node('#empty h2').textContent,'Загружаем список «Особо жду»…');

// Unavailable: not all films and not «не найдено».
await run('loadAnticipated()');
run('render()');
assert.deepEqual(visible(),[]);
assert.equal(node('#result-count').textContent,'Список «Особо жду» недоступен');
assert.equal(node('#empty h2').textContent,'Не удалось прочитать список «Особо жду»');
run("findsSource={films:[],ready:false,error:true};renderFinds()");
assert.equal(node('#empty').hidden,false,'a refused Finds read does not hide why the list is empty');
assert.doesNotMatch(node('#finds-cards').innerHTML,/Каталог сейчас недоступен/);
run('state.anticipatedOnly=false');assert.deepEqual(visible(),['tmdb_1','tmdb_2','tmdb_3'],'the filter off needs no list');

// Ready: AND with the period and the counters; films outside the page are not added.
answer={ok:true,body:{contract:'anticipated/1',items:[
 {filmId:'f1',ids:['tmdb_1'],subscribedAt:'2026-10-01T00:00:00.000Z',subscribedOn:'2026-10-01'},
 {filmId:'f3',ids:['tmdb_3'],subscribedAt:'2026-10-01T00:00:00.000Z',subscribedOn:'2026-10-01'},
 {filmId:'f9',ids:['tmdb_9'],subscribedAt:'2026-10-01T00:00:00.000Z',subscribedOn:'2026-10-01'}]}};
await run('loadAnticipated()');
run('state.anticipatedOnly=true;render()');
assert.deepEqual(visible(),['tmdb_1','tmdb_3']);
assert.deepEqual([node('#count-all').textContent,node('#count-archive').textContent,node('#count-soon').textContent],[2,1,1]);
run("state.period='archive'");assert.deepEqual(visible(),['tmdb_1']);
assert.equal(run("findsMatchesContext({id:'tmdb_2',tmdbId:'2',title:'x',prediction:{}},findsContext(),Date.now(),null)"),false,'an unsubscribed find is cut');
run("state.period='all'");

// The filtered Finds read failed with the list read: the held page is not the complete filtered result.
run("findsSource={films:[],programmeRunId:'r',ready:true,error:true};renderFinds()");
assert.match(node('#finds-cards').innerHTML,/может быть неполным/);
assert.equal(node('#finds').hidden,false);
run("findsSource={films:[],ready:false,error:false}");

// An honest empty result says what the filter covers.
answer={ok:true,body:{contract:'anticipated/1',items:[]}};
await run('loadAnticipated()');run('render()');
assert.deepEqual(visible(),[]);
assert.match(node('#empty p').textContent,/только фильмы, которые уже есть на главной/);
assert.equal(node('#filter-summary').textContent,'выбрано: 1','the mobile summary counts the filter');

run('reset()');
assert.equal(run('state.anticipatedOnly'),false);assert.equal(node('#anticipated-only').getAttribute('aria-checked'),'false');

// Presets keep the filter.
const presetCtx=vm.createContext({URL,URLSearchParams,crypto});vm.runInContext(fs.readFileSync('src/filter-presets.js','utf8'),presetCtx);
const normalizePresetQuery=query=>presetCtx.normalizePresetQuery(query);
assert.equal(normalizePresetQuery('anticipated=1&lastChance=1'),'lastChance=1&anticipated=1');
assert.equal(normalizePresetQuery('anticipated=yes'),'');

// The Finds page is cut to the subscribed shows BEFORE its LIMIT; no filter means no extra clause.
const base={programmeRunId:'r',from:1,to:2,now:1,minRating:4,minProbability:.7,limit:16};
assert.doesNotMatch(findsPageQuery(base).sql,/IN \(SELECT value FROM json_each/);
const cut=findsPageQuery({...base,showFilmIds:['tmdb_1']});
assert.match(cut.sql,/pe\.value\s*END\)? IN \(SELECT value FROM json_each\(\?\)\)[\s\S]*LIMIT \?|pe\.value IN \(SELECT value FROM json_each\(\?\)\)[\s\S]*LIMIT \?/);
assert.ok(cut.params.includes('["tmdb_1"]'));
assert.match(findsPageQuery({...base,showFilmIds:[]}).sql,/IN \(SELECT value FROM json_each/,'an empty list is an empty page, not no filter');
console.log('anticipated-filter: ok');
