import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const html=fs.readFileSync('public/index.html','utf8'),css=fs.readFileSync('public/styles.css','utf8'),app=fs.readFileSync('public/app.js','utf8'),footerScript=fs.readFileSync('public/status-footer.js','utf8');
for(const label of ["ratings_unreadable:'хранилище оценок не ответило'","ratings_held:'хранилище оценок удержано'"]){assert.match(app,new RegExp(label),label);assert.match(footerScript,new RegExp(label),label);}
const footer=html.match(/<footer class="status-footer"[\s\S]*?<\/footer>/)?.[0]||'';
// AIR-1152: «Моя коллекция», «Покрытие прогнозами» and one status line are always visible; everything else is behind «Показать детали».
const detailsAt=footer.indexOf('<details class="footer-details"'),visible=footer.slice(0,detailsAt),detailsBlock=footer.slice(detailsAt,footer.indexOf('</details>'));
for(const text of ['Моя коллекция','Всего фильмов','Просмотрено','Оценено','В watchlist','Покрытие прогнозами','без прогноза'])assert.match(visible,new RegExp(text,'i'),text);
for(const id of ['footer-total','footer-watched','footer-rated','footer-watchlist','footer-missing','footer-local','footer-window','footer-taste','footer-line','footer-badge','status-stale-note','footer-asof'])assert.match(visible,new RegExp('id="'+id+'"'),id);
assert.match(footer,/<details class="footer-details" id="status-details">/,'details are collapsed by default');
assert.match(footer,/id="status-details-label">Показать детали</);
for(const id of ['footer-cards','footer-queues','status-health-link'])assert.match(detailsBlock,new RegExp('id="'+id+'"'),id);
assert.match(detailsBlock,/href="\/admin\/health" data-return-carry>Здоровье данных</);
assert.doesNotMatch(detailsBlock,/footer-admin-link|href="\/admin"/,'the admin link stays outside the disclosure');
assert.match(footer,/<\/details>\s*<a class="footer-admin-link" href="\/admin" data-return-carry>Админка<\/a>/,'Админка follows the details control and points at /admin');
assert.doesNotMatch(footer,/Новые 4\.0\+|горизонт|wikidata|token|stack|href="\/events"/i);
assert.match(app,/statusDetails\.addEventListener\('toggle'/,'expand/collapse label follows native details state');
assert.match(css,/\.footer-admin-link:focus-visible\{[^}]*outline:2px solid var\(--lime\)/,'the admin link has a visible focus ring');
assert.match(css,/@media\(max-width:620px\)\{[^\n]*\.footer-top/,'narrow screens have their own footer layout');

const context=vm.createContext({Date,Intl,URL,Set,Map});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+app.replace(/init\(\);\s*$/,''),context);
const NOW=Date.parse('2026-11-08T13:00:00Z');
const view=facts=>{context.facts=facts;context.at=NOW;return JSON.parse(vm.runInContext('JSON.stringify(footerView(facts,at))',context).replace(/\u00a0/g,' '));};
const source=(id,extra={})=>({id,state:'healthy',code:'ok',lastSuccessAt:'2026-11-08T11:00:00Z',lastFailureAt:null,...extra});
const coverage={confirmedFilmsTotal:2260,currentPredictionsTotal:2257,windowFilmsTotal:1832,windowCurrentPredictions:1829};
const index={coverage,collection:{state:'ok',total:1234,watched:800,rated:700,watchlist:50},profile:{version:7,updatedAt:'2026-11-05T12:00:00Z'}};
const ru=value=>value.toLocaleString('ru').replace(/\u00a0/g,' ');
const ids=['predictions','letterboxd_watchlist','letterboxd_ratings','epg','resolver','canonical_producer','catalog_enrichment','posters'];
const healthy={integrations:{sources:ids.map(id=>source(id))},schedule:{epg:'2026-11-08T16:00:00Z',watchlist:'2026-11-08T14:00:00Z'}};

let v=view({index,state:healthy});
assert.deepEqual([v.total,v.watched,v.rated,v.watchlist,v.missing],[ru(1234),ru(800),ru(700),ru(50),'3']);
assert.equal(v.local,'99,8%','floored, never rounded up to 100%');assert.equal(v.window,'99,8%');
assert.match(v.localNote,/^2.257 из 2.260$/);assert.equal(v.localMeter,2257/2260*100);
assert.match(v.taste,/^Модель вкуса v7 · обновлена 5 нояб/);
assert.deepEqual(v.cards.map(card=>card.name),['Прогнозы','Watchlist','Оценки','Программа','Находки','Каталог','Метаданные','Постеры']);
assert.equal(v.line.text,'Всё работает');assert.equal(v.line.extra,'следующее: Watchlist · 15:00','the nearest planned start, Madrid time');
assert.equal(v.cards[3].next,'17:00');assert.equal(v.cards[0].next,null,'no invented next start');
// A known zero stays zero; an unknown or non-integer number is «нет данных», never 0 or 100%.
v=view({index:{collection:{state:'ok',total:0,watched:0,rated:0,watchlist:0},coverage:{confirmedFilmsTotal:0,currentPredictionsTotal:0,windowFilmsTotal:0,windowCurrentPredictions:0}}});
assert.deepEqual([v.total,v.watched,v.missing,v.local],['0','0','0','нет данных']);
assert.deepEqual([v.localNote,v.localMeter,v.windowNote,v.windowMeter],['',null,'',null],'an unknown share has no count line and no bar');
for(const broken of [{},{collection:{state:'unknown',total:5},coverage:{}},{collection:{state:'ok',total:'12',watched:1.5},coverage:{confirmedFilmsTotal:10,currentPredictionsTotal:Number.NaN}}]){
 v=view({index:broken});
 for(const key of ['total','watched','missing','local','window'])assert.equal(v[key],'нет данных',key);
 assert.deepEqual([v.cards.length,v.line,v.finds.length],[0,null,0],'nothing read, nothing claimed');
}
// ADR 0315: stored counts carry their Madrid time and marks; without `summary` nothing is added.
{
 const asOf=summary=>{const shown=view({index:{...index,summary}});return [shown.asOf,shown.asOfStale];};
 assert.deepEqual(asOf(undefined),['',false]);
 assert.deepEqual(asOf({computedAt:null,stale:null,previousProfile:null}),['',false],'an unreadable row has no time');
 assert.deepEqual(asOf({computedAt:'2026-11-08T12:05:00Z',stale:false,previousProfile:false}),['Цифры на 13:05',false]);
 assert.deepEqual(asOf({computedAt:'2026-11-07T12:05:00Z',stale:true,previousProfile:null}),['Цифры на вчера 13:05 · устарели',true]);
 assert.deepEqual(asOf({computedAt:'2026-11-08T12:05:00Z',stale:false,previousProfile:true}),['Цифры на 13:05 · прогнозы по прошлой версии модели вкуса',false]);
}
// Problems are named in words, never by code; one broken automation is named, several are listed.
v=view({index,state:{integrations:{sources:[...healthy.integrations.sources.filter(s=>s.id!=='letterboxd_ratings'),source('letterboxd_ratings',{state:'degraded',code:'ratings_blocked'})]}}});
assert.equal(v.line.text,'Оценки: список оценок временно недоступен');assert.equal(v.line.extra,'остальное работает · 7 из 8');assert.equal(v.line.level,'warn');
v=view({state:{integrations:{sources:[source('epg',{state:'failed',code:'epg_http'}),source('resolver',{state:'unknown',code:'no_data',lastSuccessAt:null})]}}});
assert.equal(v.line.level,'fail');assert.equal(v.line.text,'Требуют внимания: Программа, Находки');
assert.equal(v.cards[1].problem,'нет данных','unknown is not a failure');assert.equal(v.cards[1].last,null);
assert.doesNotMatch(JSON.stringify(v.line)+v.cards.map(card=>card.problem).join(),/ratings_|epg_|no_data/);
// «Метаданные» reads the worst of its sources, Catalog Enrichment included.
v=view({state:{integrations:{sources:[source('person_enrichment'),source('catalog_enrichment',{state:'degraded',code:'enrichment_attention'})]}}});
assert.equal(v.cards[0].problem,'дозаполнение фильмов требует внимания');
// Queue blocks: only read numbers, a known zero included.
v=view({recognition:{generatedAt:'2026-11-08T13:00:00Z',epgTmdb:{finds:{active:100,recognized:80,ready:0,retry:null,ambiguous:3}}}});
assert.deepEqual(v.finds.map(row=>[row.label,row.value]),[['Названий в работе','100'],['распознано кандидатов','80'],['неоднозначные','3']],'a half-read retry sum is not shown');
assert.equal(v.findsAt,'на 14:00');
v=view({recognition:{epgTmdb:{finds:{active:100,recognized:80,ready:20,retry:565,ambiguous:204,notFound:2330}}}});
assert.deepEqual(v.finds.map(row=>[row.label,row.value.replace(/[\u00a0\u202f]/g,' '),row.tone]),[['Названий в работе','100',''],['распознано кандидатов','80',''],['ждут попытки','585',''],['неоднозначные','204','warn'],['не найдены после 5 попыток','2 330','warn']]);
// A candidate that was never tried has no decision; it is counted in «ждут попытки» together with the backoff ones.
{
 const ledger=vm.createContext({Date,Map,Set,JSON});
 for(const file of ['src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(file,'utf8'),ledger);
 const server=fs.readFileSync('src/enrichment.js','utf8'),start=server.indexOf('function footerFinds(');
 vm.runInContext(server.slice(start,server.indexOf('\n}',start)+2),ledger);
 const finds=JSON.parse(vm.runInContext(`(()=>{const now=Date.parse('2026-11-08T13:00:00Z'),candidate=key=>({key,title:key,normalizedTitle:key,year:2020,seenInLatestSnapshot:true,shows:[{channelId:'x',channel:'X',start:now,end:now+3600000}],lastAiring:now});
  return JSON.stringify(footerFinds(discoveryCounts([candidate('never|'),candidate('later|')],{'later|':{status:'no_confident_match',attempts:1,retryAt:new Date(now+86400000).toISOString()}},now),{}));})()`,ledger));
 assert.deepEqual([finds.ready,finds.retry],[1,1],'never tried is ready now');
 assert.equal(view({recognition:{epgTmdb:{finds}}}).finds.find(row=>row.label==='ждут попытки').value,'2');
}
// «Находки» counts titles ready to be looked up now; «пуста» only for a known zero of a working automation.
const resolver=(finds,extra={})=>view({state:{integrations:{sources:[source('resolver',extra)]}},recognition:{epgTmdb:{finds}}}).cards[0].queue.replace(/[\u00a0\u202f]/g,' ');
assert.equal(resolver({ready:341}),'341 название');assert.equal(resolver({ready:1002}),'1 002 названия');assert.equal(resolver({ready:0}),'пуста');
assert.equal(resolver({ready:0},{state:'off',code:'x'}),'');assert.equal(resolver({}),'');
// «Метаданные» counts Person tasks (work rows), never people: exact below the cap, above it the drain's fresh measurement with its time, otherwise «больше N».
const metadata=(person,personBacklog)=>{const card=view({state:{integrations:{sources:[source('person_enrichment',person)]}},recognition:{personBacklog}}).cards[0];return [card.queue.replace(/[\u00a0\u202f]/g,' '),card.note];};
const capped={names:{backlog:9000},portraits:{backlog:1001},lowerBound:true};
assert.deepEqual(metadata({names:{backlog:2},portraits:{backlog:1},lowerBound:false}),['3','']);
assert.deepEqual(metadata(capped,{count:936371,at:'2026-11-08T12:00:00Z'}),['936 371','замер 13:00']);
assert.deepEqual(metadata(capped,{count:936371,at:'2026-11-08T08:00:00Z'}),['больше 10 000',''],'an old measurement is not shown');
assert.deepEqual(metadata(capped),['больше 10 000','']);
const empty={names:{backlog:0},portraits:{backlog:0},lowerBound:false};
assert.deepEqual(metadata(empty),['по людям пуста','']);
assert.deepEqual(metadata({...empty,state:'waiting',code:'person_paused'}),['',''],'no «пуста» for a paused lane');
assert.deepEqual(metadata({names:{backlog:null},portraits:{backlog:null}},{count:5,at:'2026-11-08T12:00:00Z'}),['',''],'an unread backlog has no number');
assert.deepEqual(v.people,[],'without stored counts the «Люди» block has no rows');
// With nothing working there is no «остальное работает · 0 из N».
v=view({state:{integrations:{sources:[source('epg',{state:'failed',code:'epg_http'}),source('resolver',{state:'failed',code:'x'})]}}});
assert.equal(v.line.extra,'');
// Paused, off and open coverage are never «Работает», and no queue is called empty for them.
for(const [id,extra,level,problem] of [
 ['catalog_enrichment',{state:'off',code:'enrichment_off'},'off','фильмы: приостановлено'],
 ['person_enrichment',{state:'waiting',code:'person_paused'},'off','персоны: приостановлено'],
 ['catalog_enrichment',{state:'waiting',code:'enrichment_stopped'},'open','последний запуск остановлен'],
 ['canonical_producer',{state:'waiting',code:'producer_partial',coverage:3,unitCount:400,processed:400},'open','есть незакрытые пункты покрытия'],
 ['canonical_producer',{state:'running',code:'producer_lagging',unitCount:400,processed:400},'open','отстаёт от программы'],
 ['canonical_producer',{state:'healthy',code:'producer_current',coverage:2,unitCount:400,processed:400},'open','есть незакрытые пункты покрытия']]){
 v=view({state:{integrations:{sources:[source(id,extra),source('epg')]}}});
 const card=v.cards.find(item=>item.key!=='epg');
 assert.deepEqual([card.level,card.problem],[level,problem],extra.code);
 assert.notEqual(card.queue,'пуста');assert.notEqual(v.line.text,'Всё работает');assert.equal(v.line.extra,'остальное работает · 1 из 2');
}
v=view({state:{integrations:{sources:[source('posters',{lastWeek:{checked:5,hydrated:2,pending:0},freshnessAt:'2026-11-08T03:24:00Z'})]}}});
assert.deepEqual([v.cards[0].extra,v.cards[0].queue],['проверено 5 · новых 2','пуста'],'a mark of the same day as the last check is not repeated');
v=view({state:{integrations:{sources:[source('posters',{lastWeek:{checked:5},freshnessAt:'2026-11-07T03:24:00Z'})]}}});
assert.match(v.cards[0].extra,/^проверено 5 · отметка вчера 04:24$/);

// AIR-993: a part paints only its own values.
{
 const shown=new Map();
 const partContext=vm.createContext({Intl,Date,document:{querySelector(selector){if(!shown.has(selector))shown.set(selector,{textContent:'загрузка…',innerHTML:'',hidden:false,classList:{add(){},remove(){}}});return shown.get(selector);}}});
 const from=app.indexOf('const FOOTER_STATE_TEXT='),to=app.indexOf('async function loadPredictionQueue');
 vm.runInContext('const $=selector=>document.querySelector(selector);'+['madridStamp','madridDay'].map(name=>app.slice(app.indexOf(`function ${name}(`),app.indexOf('\n',app.indexOf(`function ${name}(`)))).join('\n')+'\n'+app.slice(from,to),partContext);
 vm.runInContext("renderFooterStatus({part:'recognition',epgTmdb:{finds:{active:5}}})",partContext);
 assert.match(shown.get('#footer-queues').innerHTML,/Названий в работе/);
 assert.equal(shown.has('#footer-total'),false,'the recognition part leaves the collection alone');
 assert.equal(shown.has('#footer-line'),false,'and the status line');
 assert.match(shown.get('#footer-queues').innerHTML,/<h3>Люди<\/h3><p>не прочитано<\/p>/,'an answer without people counts keeps the block');
 const queues=()=>shown.get('#footer-queues').innerHTML;
 vm.runInContext("delete footerFacts.recognition;renderFooterStatus({part:'state'})",partContext);
 assert.match(queues(),/Фильмы из «Находок»[\s\S]*читаю…/,'before the first recognition answer the block says it is reading');
 assert.match(queues(),/<h3>Люди<\/h3><p>читаю…<\/p>/);
 assert.equal(shown.get('#footer-queues-title').hidden,false);
 vm.runInContext("renderFooterStatus({part:'recognition',degraded:['ledger'],epgTmdb:{finds:null}})",partContext);
 assert.match(queues(),/не прочитано/,'an answer without counts is said, not hidden');assert.doesNotMatch(queues(),/<dd>/);
 assert.match(queues(),/<h3>Люди<\/h3><p>не прочитано<\/p>/);
}
const adminFooterJs=fs.readFileSync('public/status-footer.js','utf8');
const sliceStart='const FOOTER_STATE_TEXT=';
const sliceEnd='footerLoading=false;}\n}';
function footerSlice(source){
  const from=source.indexOf(sliceStart);
  const to=source.indexOf(sliceEnd, from);
  assert.ok(from>=0&&to>from, 'footer reader slice');
  assert.equal(source.indexOf(sliceStart, from+sliceStart.length), -1, 'footer reader slice stays in one place');
  return source.slice(from, to+sliceEnd.length);
}
assert.equal(footerSlice(adminFooterJs), footerSlice(app), 'the admin footer reader matches the programme reader');
for(const name of ['madridStamp','madridDay']){
  const marker=`function ${name}(`;
  const line=source=>source.slice(source.indexOf(marker), source.indexOf('\n', source.indexOf(marker)));
  assert.equal(line(adminFooterJs), line(app), name);
}
assert.deepEqual([...adminFooterJs.matchAll(/fetch\((['"])(.*?)\1[,)+]/g)].map(match=>match[2]), ['/api/enrichment/footer/status?part=']);
assert.doesNotMatch(adminFooterJs, /\/api\/events|\/api\/enrichment\/view|src="\/app\.js"/);
assert.match(adminFooterJs, /querySelector\('main\.admin-shell'\)/);
assert.match(adminFooterJs, /insertAdjacentHTML\('beforeend'/);
assert.match(adminFooterJs, /setInterval\(refreshStatusFooter,60000\)/);
assert.match(adminFooterJs, /visibilitychange/);
assert.match(adminFooterJs, /loadPredictionQueue\(\{quiet:true\}\)/);
const adminMarkup=adminFooterJs.slice(adminFooterJs.indexOf('<footer class="status-footer"'), adminFooterJs.indexOf('</footer>')+'</footer>'.length);
assert.equal(adminMarkup, footer, 'the programme and the admin pages mount the same footer markup, both links /events');
assert.match(adminMarkup, /id="status-details-label">Показать детали/);
assert.match(adminMarkup, /<\/details>\s*<a class="footer-admin-link" href="\/admin" data-return-carry>Админка<\/a>/);
assert.doesNotMatch(html, /status-footer\.js/, 'the programme page keeps its own footer script');
assert.doesNotMatch(css, /html\.film-screen \.status-footer\{display:\s*none/);
assert.doesNotMatch(css, /html\.events-screen \.status-footer\{display:\s*none/);
assert.match(css, /html\.film-screen \.page-heading,html\.film-screen \.demo-note,html\.film-screen \.search-panel,html\.film-screen \.results\{display:none!important\}/, 'AIR-381: the film page replaces only the programme column');
assert.doesNotMatch(css, /html\.film-screen \.workspace\{display:none/);
assert.match(css, /html\.film-screen \.status-footer,html\.events-screen \.status-footer\{margin-top:28px\}/);
assert.match(css, /\.admin-shell>\.status-footer\{margin-top:36px\}/);
assert.doesNotMatch(css, /\.status-footer\{[^}]*position:\s*(?:fixed|sticky)/);

const nodes=new Map();
const listeners=[];
const timers=[];
const calls=[];
let mounted=false, mode='fail', visibility='visible';
function footerNode(){
  const handlers=new Map();
  return {textContent:'', hidden:false, open:false, dataset:{}, handlers, classList:{remove(){}, add(){}}, addEventListener(type,fn){handlers.set(type,fn);}, dispatch(type){handlers.get(type)?.();}};
}
const shell={insertAdjacentHTML(position, markup){assert.equal(position,'beforeend');mounted=true;for(const match of markup.matchAll(/id="([^"]+)"/g))nodes.set(match[1], footerNode());nodes.set('[data-integration="metadata"]', footerNode());}};
const document={
  get visibilityState(){return visibility;},
  body:{classList:{contains(name){return name==='admin-page';}}},
  addEventListener(type,fn){listeners.push({type,fn});},
  querySelector(selector){
    if(selector==='main.admin-shell')return shell;
    if(selector==='.status-footer')return mounted?{className:'status-footer'}:null;
    if(selector==='[data-integration="metadata"]')return nodes.get(selector)||null;
    if(selector.startsWith('#'))return nodes.get(selector.slice(1))||null;
    return null;
  }
};
const healthyFooter={generatedAt:'2026-10-13T09:30:00Z',coverage:{confirmedFilmsTotal:10,currentPredictionsTotal:10,windowFilmsTotal:4,windowCurrentPredictions:4,localPercent:100,windowPercent:100},predictions:{},epgTmdb:{},watchlist:{},integrations:{aggregate:'healthy',attentionCount:0,sources:[{id:'epg',state:'healthy',code:'ok'}]}};
const adminContext=vm.createContext({Date, Intl, document, setInterval(fn,ms){timers.push({fn,ms});}, fetch:async url=>{calls.push(String(url));if(mode==='fail')return {ok:false,status:503};return {ok:true,json:async()=>healthyFooter};}});
async function drain(){for(let i=0;i<40;i++)await new Promise(resolve=>setImmediate(resolve));}
vm.runInContext(adminFooterJs, adminContext);
const textOf=id=>nodes.get(id).textContent;
await drain();
assert.deepEqual(calls, ['state','index'].map(part=>'/api/enrichment/footer/status?part='+part),'two parts on a refresh, one after another; the ledger is not read');
for(const id of ['footer-total','footer-local','footer-window','footer-line'])assert.equal(textOf(id), 'статус недоступен', id);
assert.equal(textOf('footer-taste'), 'статус недоступен', 'a failed read does not invent a taste profile');
assert.equal(timers.length, 1);assert.equal(timers[0].ms, 60000);
visibility='hidden';
timers[0].fn();
assert.equal(calls.length, 2, 'a hidden admin tab does not read the footer');
visibility='visible';
mode='ok';
timers[0].fn();
await drain();
assert.equal(textOf('footer-line'), 'Всё работает');
assert.equal(textOf('footer-local'), '100%');
assert.match(nodes.get('footer-cards').innerHTML, /data-automation="epg"/);
assert.equal(nodes.get('status-stale-note').hidden, true, 'a fresh read shows no stale note');
mode='fail';
timers[0].fn();
await drain();
// Health is unavailable; the counts stay as a labelled stale snapshot, never as a current reading.
assert.equal(textOf('footer-line'), 'статус недоступен');
assert.equal(nodes.get('footer-cards').innerHTML, '', 'old cards are not left as current');
assert.equal(nodes.get('status-stale-note').hidden, false);
assert.match(textOf('status-stale-note'), /^Не удалось обновить\. Показаны данные от /);
assert.doesNotMatch(textOf('footer-line'), /Всё работает/);
assert.equal(textOf('footer-local'), '100%', 'the last confirmed count is kept, with the stale note beside it');
const warned=textOf('status-stale-note');
timers[0].fn();
await drain();
assert.equal(textOf('footer-line'), 'статус недоступен', 'another 503 keeps the warning');
assert.equal(textOf('status-stale-note'), warned, 'the last successful read time stays put');
// AIR-993: health that is on screen is never left as current when its part fails, even while another part has never loaded.
{
 const marked=new Map(),partCalls=[];let broken=['index'];
 const node=()=>({textContent:'загрузка…',hidden:true,dataset:{},classList:{add(){},remove(){}}});
 const partDocument={visibilityState:'visible',body:{classList:{contains:()=>false}},addEventListener(){},querySelector(selector){if(selector==='main.admin-shell'||selector==='.status-footer')return null;if(!marked.has(selector))marked.set(selector,node());return marked.get(selector);}};
 const partContext=vm.createContext({Date,Intl,document:partDocument,setInterval(){},fetch:async url=>{const part=String(url).split('part=')[1];partCalls.push(part);return broken.includes(part)?{ok:false,status:503}:{ok:true,status:200,json:async()=>({part,integrations:{aggregate:'healthy',sources:[{id:'epg',state:'healthy',code:'ok'}]},epgTmdb:{}})};}});
 vm.runInContext(adminFooterJs.replace("mountStatusFooter();\nif(","globalThis.readFooter=loadPredictionQueue;\nmountStatusFooter();\nif("),partContext);
 await partContext.readFooter({quiet:true});
 assert.equal(marked.get('#footer-line').textContent,'Всё работает');
 broken=['state','index'];
 await partContext.readFooter({quiet:true});
 assert.equal(marked.get('#footer-line').textContent,'статус недоступен');
 assert.equal(marked.get('#status-stale-note').hidden,false);
}
const onVisible=listeners.find(item=>item.type==='visibilitychange');
onVisible.fn();
await drain();
assert.equal(textOf('footer-line'), 'статус недоступен', 'a visible refresh of a failed status does not restore the old health');
mode='ok';
onVisible.fn();
await drain();
assert.equal(textOf('footer-line'), 'Всё работает');
assert.equal(textOf('footer-local'), '100%');
assert.match(nodes.get('footer-cards').innerHTML, /data-automation="epg"/);
assert.equal(nodes.get('status-stale-note').hidden, true, 'a recovered read clears the stale note');
assert.equal(calls.length, 12);
const details=nodes.get('status-details');
assert.equal(details.dataset.footerBound, '1');
details.open=true;details.dispatch('toggle');
assert.equal(textOf('status-details-label'), 'Скрыть детали');
await drain();
assert.equal(calls.at(-1), '/api/enrichment/footer/status?part=recognition', 'the queues are read when the details are opened');
assert.equal(calls.length, 13);
details.open=false;details.dispatch('toggle');
assert.equal(textOf('status-details-label'), 'Показать детали');
assert.equal(listeners.filter(item=>item.type==='visibilitychange').length, 1);
console.log('Status footer UI: always-visible blocks, lazy details, named problems, unknown is never zero, stale snapshot, admin parity');

// AIR-1184 (ADR 0309): the «Люди» block and the queue in people come from the stored counts; without them the block says so and no zero is shown.
{
 const facts=people=>({state:{integrations:{sources:[{id:'person_enrichment',state:'healthy',code:'ok',names:{backlog:2},portraits:{backlog:1}}]}},recognition:{epgTmdb:{finds:{}},...(people?{people}:{})}});
 const context=vm.createContext({Intl,Date});
 const from=app.indexOf('const FOOTER_STATE_TEXT='),to=app.indexOf('async function loadPredictionQueue');
 vm.runInContext('const $=()=>null;'+['madridStamp','madridDay'].map(name=>app.slice(app.indexOf(`function ${name}(`),app.indexOf('\n',app.indexOf(`function ${name}(`)))).join('\n')+'\n'+app.slice(from,to),context);
 const viewOf=people=>JSON.parse(JSON.stringify(context.footerView(facts(people))));
 assert.deepEqual(viewOf(null).people,[]);
 const full=viewOf({total:10,ruName:4,portrait:3,nameQueue:5,portraitQueue:6,queued:7,deferred:0,noSource:1,attention:0});
 assert.deepEqual(full.people.map(row=>row.label),['всего людей','с русским именем','с портретом','имя в очереди','портрет в очереди','отложены после ошибки','нет в источниках']);
 assert.deepEqual([full.cards[0].queueLabel,full.cards[0].queue],['людей в очереди','7']);
 assert.equal(viewOf({total:1,attention:2}).people.at(-1).label,'требуют твоего решения');
 assert.equal(viewOf(null).cards[0].queueLabel,'задач по людям в очереди');
 const kept=context.footerView({...facts(),recognition:{people:{total:10,queued:7},keptAt:{people:Date.parse('2026-11-08T11:00:00Z')}}},Date.parse('2026-11-08T12:00:00Z'));
 assert.equal(kept.peopleAt.replace(/\u00a0/g,' '),'на 12:00','kept people counts are dated');
 assert.equal(kept.cards[0].note.replace(/\u00a0/g,' '),'замер 12:00');
}
