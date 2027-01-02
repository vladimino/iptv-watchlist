import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

// AIR-1273 / AIR-1274 (ADR 0322): «Редкий гость» on the main page. The server decides rarity; the page marks `rare` only, filters by it, keeps one Finds slot for the best rare,
// and with no `rarity` in the answers behaves as before and never reads that as «not rare».
const hour=3600000,t0=Date.parse('2026-10-15T10:00:00Z');
const html=fs.readFileSync('public/index.html','utf8'),source=fs.readFileSync('public/app.js','utf8');
assert.match(html,/id="rare-only" hidden><span>Редкие гости<\/span>/);
for(const file of ['public/filter-memory.js','src/filter-presets.js'])assert.match(fs.readFileSync(file,'utf8'),/'rare'/,file);

const box=()=>({hidden:false,textContent:'',innerHTML:'',value:'',title:'',checked:false,className:'',classList:{remove(){},add(){},contains(){return false}},style:{},dataset:{},attrs:{},setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k]??null},removeAttribute(){},querySelector(){return box()},focus(){}});
const nodes=new Map();
const node=selector=>{if(!nodes.has(selector))nodes.set(selector,box());return nodes.get(selector);};
const ctx=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,JSON,console,
 document:{querySelector:node,querySelectorAll:()=>[],documentElement:{classList:{toggle(){}}}},window:{history:{state:null,pushState(){},replaceState(){}},location:{href:'https://iptv.local/',pathname:'/',search:'',hash:''}}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/rare-comet.js','utf8')+fs.readFileSync('public/person-card.js','utf8')+fs.readFileSync('public/card-about.js','utf8')+'\n'+fs.readFileSync('public/person-page.js','utf8')+source.replace(/init\(\);\s*$/,''),ctx);
const run=code=>vm.runInContext(code,ctx);
const show=start=>({channelId:'c',channel:'Кино',start,end:start+2*hour});
const film=(id,rarity)=>({id,tmdbId:id.replace('tmdb_',''),title:id,original:id,year:2020,runtime:100,genres:['Драма'],directors:[],actors:[],shows:[show(t0-10*hour)],...(rarity?{rarity:{status:rarity}}:{})});
const install=list=>{ctx.list=list;run('films=list');};
run(`report={updatedAt:new Date(${t0}).toISOString(),window:{from:${t0}-72*${hour},to:${t0}+48*${hour}},films:[]};enrichment={films:{}};ratingsLoaded=true;viewClock=${t0};state.sort='title';`);
const visible=()=>run('visibleFilms().map(f=>f.id)').slice().sort();

assert.equal(run("readUrlState(new URL('https://iptv.local/?rare=1')).rareOnly"),true);
assert.equal(run("readUrlState(new URL('https://iptv.local/?rare=0')).rareOnly"),false);

// No projection: no mark, the switch is not offered, the list is as before.
install([film('tmdb_1'),film('tmdb_2')]);run('render()');
assert.deepEqual(visible(),['tmdb_1','tmdb_2']);
assert.equal(node('#rare-only').hidden,true);
assert.doesNotMatch(node('#movies').innerHTML,/rare-badge/);
// The filter on from an address or a preset with no projection: unknown, not «не найдено», and the switch stays reachable.
run('state.rareOnly=true;render()');
assert.equal(node('#rare-only').hidden,false);
assert.equal(node('#result-count').textContent,'Фильтр «Редкие гости» недоступен');
assert.equal(node('#count-all').textContent,'—');
assert.equal(node('#empty h2').textContent,'Фильтр «Редкие гости» сейчас недоступен');
assert.equal(node('#shortlist-empty').textContent,'Фильтр «Редкие гости» сейчас недоступен. Это не пустой список.');
run("findsSource={films:[],ready:false,error:true};renderFinds()");
assert.doesNotMatch(node('#finds-cards').innerHTML,/Каталог сейчас недоступен/);
run('findsSource={films:[],ready:false,error:false};state.rareOnly=false');
// Rarity only in the Finds answer: the programme grid is still unknown, never zero.
install([film('tmdb_1'),film('tmdb_2')]);run(`findsSource={films:[{...films[0],rarity:{status:'rare'}}],ready:true,error:false};state.rareOnly=true;render()`);
assert.equal(node('#count-all').textContent,'—');
assert.equal(node('#result-count').textContent,'Фильтр «Редкие гости» недоступен');
assert.equal(node('#rare-only').hidden,false);
run('findsSource={films:[],ready:false,error:false};state.rareOnly=false');

// Projection answers: rare only is marked; unknown and not_rare are not; the filter, URL, state key, summary and reset.
install([film('tmdb_1','rare'),film('tmdb_2','not_rare'),film('tmdb_3','unknown')]);run('render()');
assert.equal(node('#rare-only').hidden,false);
assert.equal(node('#movies').innerHTML.match(/class="rare-badge" role="img" aria-label="Редкий гость" title="Редкий гость"/g).length,1);
run('state.rareOnly=true;render()');
assert.deepEqual(visible(),['tmdb_1']);
assert.equal(node('#count-all').textContent,1);
assert.equal(node('#filter-summary').textContent,'выбрано: 1');
assert.equal(run("urlForState('https://iptv.local/').search"),'?sort=title&rare=1');
assert.equal(run('filterStateKey(state)!==filterStateKey({...state,rareOnly:false})'),true);
assert.equal(run('findsContextActive(findsContext())'),true);
// AND with «Последний шанс»: a rare film with three days left is not a last chance.
run('state.lastChanceOnly=true');assert.deepEqual(visible(),[]);
run('reset()');assert.equal(run('state.rareOnly'),false);

// Finds: one slot for the best rare when the rating order leaves it out; no second one, no duplicate, no empty slot.
const find=(n,rating,rare,extra={})=>({...film('tmdb_'+(100+n),rare?'rare':'not_rare'),title:'F'+n,original:'F'+n,prediction:{predictedRating:rating,probability4Plus:.9,confidence:'high'},...extra});
const picked=list=>{ctx.finds=list;return Array.from(run(`buildFinds(finds,${t0},null,null).map(f=>f.title)`));};
run('films=[]');
const seven=[1,2,3,4,5,6,7].map(n=>find(n,5-n*0.05,false));
assert.deepEqual(picked(seven),['F1','F2','F3','F4','F5'],'no rare: ordinary finds');
assert.deepEqual(picked([...seven,find(8,4.1,true),find(9,4.05,true)]),['F1','F2','F3','F4','F8'],'the best rare takes the last slot only');
assert.deepEqual(picked([find(8,5,true),...seven,find(9,4.05,true)]),['F8','F1','F2','F3','F4'],'a rare already picked displaces nothing');
assert.deepEqual(picked([seven[0],find(8,4.1,true)]),['F1','F8'],'free slots are filled as usual');
assert.deepEqual(picked([...seven,find(8,4.1,true,{id:'other',tmdbId:'101'})]),['F1','F2','F3','F4','F5'],'the same film under another id is not added twice');
assert.deepEqual(picked([...seven,{...find(8,4.1,true),rarity:{status:'unknown'}}]),['F1','F2','F3','F4','F5'],'unknown has no priority');
assert.equal(run(`findsMatchesContext(finds[0],{...findsContext(),rareOnly:true},${t0},null)`),false);
ctx.one=find(8,4.1,true);assert.match(run(`findsCard(one,${t0},null)`),/rare-badge/);

// A failed rare=1 read over an earlier page: the client-narrowed rest is never shown as empty or complete.
run(`report.runId='G1';state.rareOnly=true`);
for(const held of [[seven[0]],[seven[0],find(8,4.1,true)]]){
 ctx.held=held;run("findsSource={films:held,programmeRunId:'G1',ready:true,error:true};renderFinds()");
 assert.equal(node('#finds').hidden,false);
 assert.match(node('#finds-cards').innerHTML,/role="alert">Не удалось обновить «Находки» по фильтру «Редкие гости»\. Список может быть неполным\./);
}
run('findsSource.error=false;renderFinds()');
assert.doesNotMatch(node('#finds-cards').innerHTML,/Не удалось обновить/);
run("findsSource={films:[],ready:false,error:false};state.rareOnly=false;delete report.runId");

// The guide card reads `card.rarity`.
ctx.card={state:'present',filmId:'film:x',title:'X',rarity:{status:'rare'}};ctx.showing=show(t0);
assert.match(run(`guideCard(card,showing,${t0}).toString()`),/rare-badge/);
// AIR-1262: both layouts tag a proven Watchlist member only; the collection card names no show, and archive or soon is the member's mark.
assert.doesNotMatch(run(`guideCard(card,showing,${t0})`),/Watchlist<\/span>/);
ctx.card={...ctx.card,watchlist:{state:'present',member:true}};ctx.options={filmId:'film:x',title:'X',watched:true,watchlist:true,rating:null,programme:'archive',sources:'<i data-sources></i>',remove:'<i data-remove></i>'};
assert.match(run(`guideCard(card,showing,${t0})`),/guide-rare"><span class="rare-badge[\s\S]*?catalog-tag-watchlist">Watchlist<\/span>/);
const own=run(`guideCard(card,null,${t0},options)`);
assert.match(own,/coll-card is-watched[\s\S]*coll-status"><span class="catalog-tag catalog-tag-watchlist">Watchlist<\/span><span class="collection-tag is-archive">В архиве<\/span><span class="rare-badge[\s\S]*data-sources[\s\S]*data-remove/);
assert.doesNotMatch(own,/guide-time|guide-when|Нет в программе/);
// AIR-1262: the original title sits under the shown one, and only when it differs.
assert.doesNotMatch(own,/coll-original/);
assert.match(run(`guideCard({...card,originalTitle:'Orig'},null,${t0},options)`),/<\/h3>[\s\S]*?<\/div><p class="coll-original">Orig<\/p><p class="guide-facts">/);
// The mark of the list, not the older one of the card facts.
assert.doesNotMatch(run(`guideCard(card,null,${t0},{...options,watchlist:false})`),/Watchlist<\/span>/);

// «Похожие фильмы»: the same tag for watchlist and catalog candidates, only for rare with a current or upcoming show.
const similar=(source,status,start)=>{ctx.row={source,badge:source==='catalog'?'new':'watchlist',label:'x',prediction:null,film:{...film('tmdb_1',status),shows:start===null?[]:[show(start)]}};return run(`similarCard(row,${t0})`);};
for(const source of ['watchlist','catalog']){
 for(const start of [t0-10*hour,t0+5*hour])assert.match(similar(source,'rare',start),/class="film-tags">Драма<\/div><span class="rare-badge"/,source);
 for(const status of ['not_rare','unknown',undefined])assert.doesNotMatch(similar(source,status,t0-10*hour),/rare-badge/,source);
 assert.doesNotMatch(similar(source,'rare',null),/rare-badge/,source);
}

// The film page: figures from stored facts only, the tag beside the «Показы» heading; a cut count is «не меньше».
const note=rarity=>{ctx.page={rarity};return run('filmRarityNote(page)');};
assert.equal(note({status:'unknown'}),'');
assert.equal(note({status:'not_rare'}),'');
assert.equal(note(undefined),'');
const span={days:60,airingDays:3,airingDaysExact:true,firstAiringDay:'2026-09-01'};
const text=note({status:'rare',window:span,lastAiringDay:'2026-10-02',episode:{startDay:'2026-10-14',previousAiringDay:'2026-09-01',firstKnown:false}});
assert.match(text,/<dt>За 60 дней<\/dt><dd>3 <small>дня показа<\/small>/);
assert.match(text,/<dt>Прошлый раз<\/dt><dd>1 сентября<\/dd>/);
assert.doesNotMatch(text,/2 октября|Редкий гость/);
assert.match(note({status:'rare',window:span,lastAiringDay:'2027-01-02',episode:{previousAiringDay:'2026-12-01'}}),/<dd>1 декабря 2026<\/dd>/);
assert.match(note({status:'rare',window:{...span,airingDays:6,airingDaysExact:false},lastAiringDay:null}),/<dd>не меньше 6 <small>дней показа/);
assert.match(note({status:'rare',window:{...span,airingDays:0},lastAiringDay:null,episode:{firstKnown:true}}),/<dd>0 <small>дней показа.*первое известное появление/);
ctx.page={filmId:'tmdb_1',rarity:{status:'rare',window:span},read:{availability:{state:'ok'}},shows:[]};
assert.match(run('filmAvailability(page)'),/<h2>Показы<\/h2><span class="rare-badge"/);
assert.match(source,/sections=watchlist,availability,personal,predictions,rarity'/);

// One comet definition: the notification script draws no icon of its own, and both served scripts carry the shared one.
for(const file of ['public/app.js','public/notifications.js'])assert.doesNotMatch(fs.readFileSync(file,'utf8'),/function rareCometSVG|ICONS\.rare/,file);
// The served assets: app.js stays a strict script ('use strict' first) and both carry the comet once.
const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
const served=async path=>(await worker.fetch(new Request('https://iptv.test'+path),{},{waitUntil(){}})).text();
for(const path of ['/app.js','/notifications.js'])assert.equal((await served(path)).match(/function rareCometSVG\(/g).length,1,path);
assert.ok((await served('/app.js')).startsWith("'use strict';"),'/app.js');
assert.ok((await served('/notifications.js')).startsWith('// AIR-1073'),'/notifications.js keeps its own head');
console.log('airing-rarity-ui: ok');
