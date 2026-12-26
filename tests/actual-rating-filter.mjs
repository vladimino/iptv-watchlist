import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

// AIR-585, AIR-1106: «Моя оценка» filters the grid by the stored Letterboxd rating (actualRating), never by the prediction, with the ranges
// of «Фильмы». «Любая» is no constraint; an unknown fact matches no range; the thresholds 3.5 and 4.5 of old links keep «or above».
// Synthetic data only.
const html=fs.readFileSync('public/index.html','utf8');
const chanceAt=html.indexOf('<fieldset class="probability-filter">'),ratingAt=html.indexOf('<fieldset class="actual-rating-filter">');
assert.ok(chanceAt>0&&ratingAt>chanceAt,'«Моя оценка» sits after «Шанс 4.0+»');
const fieldset=html.slice(ratingAt,html.indexOf('</fieldset>',ratingAt));
assert.match(fieldset,/<legend>Моя оценка<\/legend>/);
assert.match(fieldset,/class="prediction-options f-seg" role="group"/);
assert.deepEqual([...fieldset.matchAll(/data-my-rating="([^"]+)" aria-pressed="(true|false)"( hidden)?>([^<]+)</g)].map(m=>[m[1],m[2],!!m[3],m[4]]),
 [['any','true',false,'Любая'],['4','false',false,'4 и выше'],['3','false',false,'3–3,5'],['low','false',false,'до 2,5'],['none','false',false,'Без оценки'],['3.5','false',true,'3.5+'],['4.5','false',true,'4.5+']]);
const between=html.slice(chanceAt,ratingAt);assert.equal((between.match(/<fieldset/g)||[]).length,1,'directly under «Шанс 4.0+»');

const box=(extra={})=>({hidden:false,textContent:'',innerHTML:'',value:'',title:'',checked:false,disabled:false,className:'',classList:{remove(){},add(){},toggle(){},contains(){return false}},style:{},dataset:{},attrs:{},setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k]??null},removeAttribute(){},querySelector(){return box()},querySelectorAll(){return []},addEventListener(){},focus(){},...extra});
const nodes=new Map();
const buttons=['any','4','3','low','none','3.5','4.5'].map(value=>box({dataset:{myRating:value}}));
const document={querySelector:selector=>{if(!nodes.has(selector))nodes.set(selector,box());return nodes.get(selector);},querySelectorAll:selector=>selector==='[data-my-rating]'?buttons:[],documentElement:{classList:{toggle(){}}},addEventListener(){}};
const ctx=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,JSON,console,document,window:{history:{state:null,pushState(){},replaceState(){}},location:{href:'https://iptv.local/',pathname:'/',search:'',hash:''}}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ctx);
const run=code=>vm.runInContext(code,ctx);

const now=Date.now();
const film=(id,title)=>({id,title,original:title,aliases:[],year:2020,runtime:100,genres:['Драма'],directors:[],actors:[],shows:[{start:now,offset:0}]});
ctx.sample=[
 film('r35','Оценка 3.5'),film('r40','Оценка 4.0'),film('r45','Оценка 4.5'),film('r50','Оценка 5'),film('r30','Оценка 3.0'),
 film('none','Без оценки, высокий прогноз'),film('watched','Просмотрен без оценки'),
 film('numeric-string','Строка-число'),film('bad-string','Строка'),film('bad-step','Не полшага'),film('bad-range','Вне диапазона'),film('bad-bool','Булево'),film('missing','Нет записи')
];
ctx.saved={films:{
 r35:{actualRating:3.5,prediction:{predictedRating:3,probability4Plus:.2}},
 r40:{actualRating:4,prediction:{predictedRating:3,probability4Plus:.1}},
 r45:{actualRating:4.5,prediction:null},
 r50:{actualRating:5,prediction:{predictedRating:4.5,probability4Plus:.9}},
 r30:{actualRating:3,prediction:{predictedRating:5,probability4Plus:.99}},
 none:{actualRating:null,prediction:{predictedRating:5,probability4Plus:.99}},
 watched:{actualRating:null,watched:true,prediction:{predictedRating:4.5,probability4Plus:.9}},
 'numeric-string':{actualRating:'4.5'},'bad-string':{actualRating:'abc'},'bad-step':{actualRating:4.2},'bad-range':{actualRating:6},'bad-bool':{actualRating:true}
}};
run('films=sample;enrichment=saved;ratingsLoaded=true;enrichmentUnavailable=false;WINDOW_START=CUTOFF-72*3600000;WINDOW_END=CUTOFF+24*3600000;state.sort="title";state.period="all"');
const ids=()=>Array.from(run('films.filter(eligible).map(f=>f.id)')).sort();
const all=ctx.sample.map(f=>f.id).sort();

// «Любая» is no constraint: films without a rating, with a broken rating or with no enrichment entry stay.
assert.deepEqual(ids(),all);
// Range boundaries, inclusive; the prediction never stands in for the rating; watched is not rated; invalid ratings never pass.
const at=range=>{ctx.range=range;run('state.myRating=range');return ids();};
// A numeric string is the rating the «МОЯ ОЦЕНКА» badge already shows (ratingValue), so it is filtered the same way.
assert.deepEqual(at('4'),['numeric-string','r40','r45','r50'],'4.0 is «4 и выше», 3.5 is not');
assert.deepEqual(at('3'),['r30','r35'],'«3–3,5» takes both ends');
assert.deepEqual(at('low'),[],'3.0 is above «до 2,5»');
assert.deepEqual(at('none'),['watched'],'only a known watched Film without a rating; a missing or unknown fact matches nothing');
// The thresholds of old links keep «or above».
assert.deepEqual(at('3.5'),['numeric-string','r35','r40','r45','r50']);
assert.deepEqual(at('4.5'),['numeric-string','r45','r50']);
for(const value of ['4','3','low','3.5','4.5']){const kept=at(value);for(const id of ['none','watched','bad-string','bad-step','bad-range','bad-bool','missing'])assert.ok(!kept.includes(id),`${id} is excluded by ${value}`);}
// The typed Personal facts: unknown or partial is neither a rating nor «Без оценки».
ctx.typed=(watched,state,coverage)=>({actualRating:null,personal:{watched,rating:{state},coverage:{state:coverage}}});
run('enrichment={films:{r35:typed(true,"none","complete"),r40:typed(true,"none","partial"),r45:typed(true,"unknown","complete"),r50:typed(false,"none","complete")}}');
assert.deepEqual(at('none'),['r35']);
// Two legacy entries of one Film that disagree are a conflict: it is neither a rating nor «Без оценки».
ctx.sample.push({...film('7','Две оценки'),id:'r7',tmdbId:'7'});
run('films=sample;enrichment={films:{r7:{actualRating:4,watched:true},tmdb_7:{actualRating:5,watched:true}}}');
assert.equal(run('filmEnrichmentItem(films.find(f=>f.id==="r7")).actualRating'),undefined,'the two spellings are read together');
for(const range of ['none','4','3','low','3.5','4.5'])assert.ok(!at(range).includes('r7'),`a conflict matches no range: ${range}`);
ctx.sample.pop();
run('films=sample;enrichment=saved;state.myRating="4"');

// Independent of the other filters and combined with AND; nothing is switched or cleared automatically.
run('state.myRating="4";state.viewing="rewatch"');assert.deepEqual(ids(),['numeric-string','r40','r45','r50']);
run('state.viewing="new"');assert.deepEqual(ids(),[],'«Просмотрено: Нет» + a rating is the honest empty set');
assert.equal(run('state.viewing'),'new','viewing is not switched by the rating filter');
run('state.viewing="any";state.minPrediction=4.5');assert.deepEqual(ids(),['r50'],'AND with «Прогноз»: the forecast threshold still reads the forecast');
run('state.minPrediction=null;state.minProbability=.85');assert.deepEqual(ids(),['r50'],'AND with «Шанс 4.0+»');
run('state.minProbability=null;state.query="оценка 4"');assert.deepEqual(ids(),['r40','r45'],'AND with search');
run('state.query="";state.myRating=null');assert.deepEqual(ids(),all);

// Film identity: the same resolution as «Пересмотр» (filmEnrichmentItem), so a rating that the item drops as conflicting does not pass.
assert.equal(run('ratingValue(filmEnrichmentItem(films.find(f=>f.id==="r40")))'),4);
const app=fs.readFileSync('public/app.js','utf8');
const meets=app.slice(app.indexOf('function meetsActualRating(film){'),app.indexOf('function hasActualRating('));
assert.match(meets,/filmEnrichmentItem\(film\)[\s\S]*ratingValue\(item\)/,'reads the stored rating through filmEnrichmentItem and ratingValue');
assert.doesNotMatch(meets,/prediction/,'never reads the prediction');

// Before the ratings load: thresholds are disabled, a restored threshold excludes nothing it cannot prove, and the empty state says it is loading.
run('ratingsLoaded=false;enrichment={films:{}};state.myRating="4";render()');
assert.deepEqual(buttons.map(b=>b.disabled),[false,true,true,true,true,true,true],'ranges are unavailable until the ratings load');
assert.deepEqual(buttons.map(b=>b.attrs['aria-pressed']),['false','true','false','false','false','false','false']);
assert.deepEqual(buttons.map(b=>!!b.hidden),[false,false,false,false,false,true,true],'the old thresholds are not offered');
assert.equal(nodes.get('#empty h2').textContent,'Загружаем оценки и прогнозы…','no false «Таких фильмов не найдено»');
assert.match(nodes.get('#empty p').textContent,/как только они загрузятся/);
run('enrichmentUnavailable=true;render()');assert.equal(nodes.get('#empty h2').textContent,'Таких фильмов не найдено');assert.match(nodes.get('#empty p').textContent,/Прогнозы сейчас недоступны/);
run('enrichmentUnavailable=false;enrichment=saved;ratingsLoaded=true;render()');
assert.deepEqual(buttons.map(b=>b.disabled),[false,false,false,false,false,false,false]);
assert.equal(nodes.get('#empty h2').textContent,'Таких фильмов не найдено');
assert.equal(nodes.get('#filter-summary').textContent,'выбрано: 1','the collapsed button says how many filters are chosen');
assert.equal(Number.parseInt(nodes.get('#result-count').textContent),4,'the count reads the same filtered set');
assert.deepEqual(Array.from(run('buildShortlist(visibleFilms(),"available").map(x=>x.film.id)')).every(id=>['numeric-string','r40','r45','r50'].includes(id)),true,'the shortlist is drawn from the same set');

// Reset clears it; the default is «Любая».
run('reset()');assert.equal(run('state.myRating'),null);assert.equal(nodes.get('#filter-summary').textContent,'Все фильмы');

// applyFilters / filter_watchlist_programme: the ranges only; the old thresholds live in old addresses.
for(const bad of [3,4,'5','3.5',Infinity,NaN]){ctx.bad=bad;assert.throws(()=>run('applyFilters({myRating:bad})'),/Invalid own rating filter/);}
assert.equal(run('state.myRating'),null,'a rejected value changes nothing');
let result=run('applyFilters({myRating:"4"})');assert.equal(result.myRating,'4');assert.deepEqual(Array.from(result.films.map(f=>f.id)).sort(),['numeric-string','r40','r45','r50']);
result=run('applyFilters({minPrediction:4})');assert.equal(run('state.myRating'),'4','omitted keeps the current value');
run('applyFilters({viewing:"new"})');assert.equal(run('state.myRating'),null,'«Просмотрено: Нет» clears the rating');
run('applyFilters({myRating:"3"})');assert.equal(run('state.viewing'),'any','a rating clears «Просмотрено: Нет»');
result=run('applyFilters({myRating:null,minPrediction:null})');assert.equal(result.myRating,null);assert.equal(result.films.length,all.length);
assert.match(app,/myRating:\{type:\['string','null'\],enum:\[null,'4','3','low','none'\]/,'the browser tool schema exposes the parameter');

// URL: `rating=4|3|low|none` and the old `3.5|4.5`, absent for «Любая»; invalid values fall back to «Любая»; other params, prediction and chance survive.
const read=url=>run(`readUrlState(new URL(${JSON.stringify(url)}))`);
const serialize=url=>run(`urlForState(new URL(${JSON.stringify(url)})).href`);
for(const [raw,want] of [['3.5','3.5'],['4','4'],['4.0','4'],['4.5','4.5'],['3','3'],['low','low'],['none','none'],['5',null],['abc',null],['',null],['-4',null]])assert.equal(read('https://iptv.example/?rating='+raw).myRating,want,'rating='+raw);
assert.equal(read('https://iptv.example/').myRating,null,'no rating param is «Любая»');
const deep=read('https://iptv.example/?campaign=keep&viewing=rewatch&prediction=4&chance=0.7&rating=4.5#films');
assert.deepEqual([deep.viewing,deep.minPrediction,deep.minProbability,deep.myRating],['rewatch',4,.7,'4.5']);
ctx.deep=deep;run('Object.assign(state,deep)');
const href=serialize('https://iptv.example/?campaign=keep&rating=bogus#films'),params=new URL(href).searchParams;
assert.deepEqual([params.get('campaign'),params.get('viewing'),params.get('prediction'),params.get('chance'),params.get('rating')],['keep','rewatch','4','0.7','4.5']);
assert.equal(new URL(href).hash,'#films');
assert.equal(serialize(href),href,'round trip is deterministic');
assert.equal(read(href).myRating,'4.5','reload / back / forward restore it through readUrlState');
run('state.myRating=null');assert.equal(new URL(serialize(href)).searchParams.has('rating'),false,'«Любая» writes nothing');
assert.ok(run('APP_QUERY_KEYS').includes('rating'),'rating is an app-owned key (stripped on reset, part of the preset key)');
// The state key differs, so a back/forward that only changes the rating is a real state change.
ctx.a={...deep,myRating:'4'};ctx.b={...deep,myRating:'4.5'};assert.notEqual(run('filterStateKey(a)'),run('filterStateKey(b)'));

// Presets keep the parameter on the server and compare it canonically on the page.
run('state.myRating="4"');assert.match(run('presetQuery()'),/(^|&)rating=4(&|$)/);
assert.equal(run('presetKey("rating=4&viewing=rewatch")'),run('presetKey("viewing=rewatch&rating=4")'));
const presets=fs.readFileSync('src/filter-presets.js','utf8');
const normalize=vm.runInContext(presets.replace(/export\s+/g,'')+';normalizePresetQuery',vm.createContext({URL,URLSearchParams,Set,Map,Number,String,Object,Array,JSON,console,crypto:globalThis.crypto}));
assert.equal(normalize('viewing=rewatch&prediction=4&chance=0.7&rating=4.5'),'viewing=rewatch&prediction=4&chance=0.7&rating=4.5');
for(const later of ['3','low','none'])assert.equal(normalize('rating='+later),'rating='+later,'AIR-1106: the range values are stored');
for(const bad of ['5','4.0','abc',''])assert.equal(normalize('rating='+bad),'','preset drops rating='+bad);

// Finds: no find is rated, so a «Моя оценка» choice leaves the section empty (like «Смотрел»).
run('reset()');let context=run('findsContext()');assert.equal(context.myRating,null);assert.equal(run('findsContextActive(findsContext())'),false);
run('state.myRating="3.5"');context=run('findsContext()');assert.equal(run('findsContextActive(findsContext())'),true);
assert.equal(run('findsMatchesContext({id:"tmdb_1",title:"Находка",genres:[],prediction:{predictedRating:5,probability4Plus:.99}},findsContext(),Date.now(),null)'),false);

console.log('«Моя оценка»: placement, ranges and boundaries, invalid and missing ratings, AND with other filters, loading state, summary, applyFilters, URL, presets and finds passed');
