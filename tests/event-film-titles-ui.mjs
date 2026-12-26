// AIR-721: the REAL renderer (compact feed and /events share eventHTML) and the REAL toast code over the response of the real Worker route. A later title changes strings only:
// the same links, the same ids, no new toast, no new journal card. Offline.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {world,eventsOf,seed,route,by} from './event-film-titles-lib.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

const fetchPage=async open=>{const file=world({open}),{body}=await route(file,await seed(file,eventsOf())).get();return body;};
const localized=await fetchPage(true),plain=await fetchPage(false);

// ---- the journal renderer: the one eventHTML the compact feed and the /events screen both call
const app=fs.readFileSync('public/app.js','utf8');
const page=vm.createContext({URL,URLSearchParams,Set,Map,Date,Intl,document:{querySelector:()=>null,querySelectorAll:()=>[]},window:{location:{href:'https://iptv.example/'}}});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+app.replace(/init\(\);\s*$/,''),page);
const card=event=>{page.ev=event;return vm.runInContext('eventHTML(ev)',page);};
const hrefs=html=>[...html.matchAll(/<a href="([^"]+)">/g)].map(m=>m[1]);
for(const id of ['st','wl']){
 const after=card(by(localized,id)),before=card(by(plain,id));
 assert.notEqual(after,before,id+': the visible title changed');
 // Events whose Films the read proved link the canonical Film pages; the unproven plain page has no link.
 assert.deepEqual(hrefs(after),id==='st'?['/film/tmdb:6950']:['/film/tmdb:6950','/film/tmdb:100','/film/tmdb:101','/film/tmdb:104'],id+': the links');
 assert.deepEqual(hrefs(before),[],id+': no link without a proven film.id');
}
const started=card(by(localized,'st'));
assert.match(started,/<a href="[^"]*21io[^"]*">Эпидемия \(1995\)<\/a>|<a href="[^"]*6950[^"]*">Эпидемия \(1995\)<\/a>/,'the Outbreak event reads «Эпидемия (1995)» and links to the same Film');
assert.ok(!started.includes('Outcast'));
const watch=card(by(localized,'wl'));
for(const title of ['Эпидемия','Рецензированное','Автоматическое','No Ru','Retired Snapshot','Conflict Snapshot','Redirect Snapshot','Unknown Snapshot'])assert.ok(watch.includes(title),'the watchlist card shows «'+title+'»');
assert.ok(!watch.includes('Old A')&&!watch.includes('Outcast'));
page.d=by(localized,'pr').details;const predictions=vm.runInContext('predictionDetailsHTML(d)+predictionTechnicalHTML(d)',page);
assert.ok(predictions.includes('Рецензированное')&&predictions.includes('Автоматическое')&&!predictions.includes('Pred EN'),'prediction details');
// the historical Ratings group «Оценка записана в событие об удалении» through the real ratingsDetailsHTML and eventHTML
page.r=by(localized,'rt').details;page.q=by(plain,'rt').details;
const ratingsCardOf=details=>{page.rc={id:'rt-card',type:'ratings',at:'2026-11-29T14:00:00.000Z',state:'finished',details};return vm.runInContext('eventHTML(rc)',page);};
const resolvedNow=ratingsCardOf(page.r),resolvedBefore=ratingsCardOf(page.q);
assert.ok(resolvedNow.includes('Оценка записана в событие об удалении'),'the group is drawn');
assert.ok(resolvedNow.includes('Рецензированное')&&resolvedNow.includes('Resolved Conflict')&&resolvedNow.includes('Resolved Unknown')&&!resolvedNow.includes('Resolved EN'),'proven film named, conflict and unknown keep their text');
assert.ok(hrefs(resolvedNow).every(href=>/^\/film\/tmdb:\d+$/.test(href)),'only canonical links');assert.deepEqual(hrefs(resolvedBefore),[],'no link without a proven film.id');
assert.ok(resolvedNow.includes('4,5 ★')&&resolvedNow.includes('2 ★')&&resolvedNow.includes('3 ★'),'the same ratings');
const group=html=>{const from=html.indexOf('<p class="event-group-title">Оценка записана');return html.slice(from,html.indexOf('</ul>',from));};
const unlinked=html=>html.replace(/<a href="[^"]*">([^<]*)<\/a>/g,'$1');
assert.equal(unlinked(group(resolvedNow)).replace('Рецензированное','Resolved EN'),group(resolvedBefore),'only the title string differs (count and layout identical)');
assert.equal(group(resolvedNow).match(/<li>/g).length,3,'the count of the group is unchanged');
assert.ok(card(by(localized,'rt')).includes('Рецензированное'),'and through eventHTML');
const unknown=card(by(localized,'un'));
assert.ok(unknown.includes('Unknown'),'an unproven identity keeps its stored text in the card');
const timeless=html=>html.replace(/datetime="[^"]+"/g,'datetime').replace(/(<time datetime[^>]*>)[^<]*(<\/time>)/g,'$1DATE$2');
assert.equal(timeless(card(by(localized,'ep'))),timeless(card(by(plain,'ep'))),'an event without a film reference renders exactly as before');

// ---- the toast: a title-only refresh never creates a toast, and the line shows the current title
const src=app;
const grab=(from,to)=>src.slice(src.indexOf(from),src.indexOf(to,src.indexOf(from)));
const production=grab('const EVENT_STATUS_BADGES','function eventResultFrom')+grab('const PRESENTATION_ERROR_CODES','function eventMatchesResult')+src.match(/^const NORMAL_RUN_REASONS=.*$/m)[0];
const block=src.slice(src.indexOf('// AIR-707'),src.indexOf('function initFilmCompare('));
const timers=new Map();let tid=0;
const region={children:[],appendChild(n){n.parentNode=region;region.children.push(n);return n;},removeChild(n){region.children.splice(region.children.indexOf(n),1);},setAttribute(){}};
let script=[];const requests=[];
const ctx={
 document:{getElementById:()=>region,body:{},createElement:()=>({attrs:{},setAttribute(k,v){this.attrs[k]=v;},addEventListener(t,f){this[t]=f;}})},
 setTimeout:(f,ms)=>{timers.set(++tid,{f,ms});return tid;},clearTimeout:id=>timers.delete(id),
 fetch:async url=>{requests.push(url);const next=script.shift();return next?{ok:true,json:async()=>next}:{ok:false};},
 escapeHTML:v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
 KNOWN_EVENT_TYPES:new Set(['epg','watchlist','started','unstarted','enrichment','ratings','catalog_enrichment','canonical_producer','discovery']),
 eventLoading:false,eventLoadingMore:false,eventCursor:null,eventsReady:false,activityNote:'',eventsScreen:false,loadedEvents:new Map(),
 eventPaging:{error:null,stuck:false,seen:new Set()},eventSearch:{controller:null,state:'idle'},
 syncActivityTail(){},resetEventPrefetch(){},cancelEventSearch(){},renderActivity(){},eventFilterActive:()=>false,startEventSearch(){},$:()=>null,
};
vm.createContext(ctx);
vm.runInContext(production+'\n'+block+'\nthis.api={loadEvents,eventToastDetail,toastQueue,toastActive};',ctx);
const {loadEvents,eventToastDetail}=ctx.api;
const refresh=async body=>{script=[structuredClone(body)];return loadEvents(false,{quiet:true});};
assert.equal(await refresh(plain),true);
assert.equal(region.children.length,0,'the first successful read only records ids');
assert.equal(await refresh(localized),true);
assert.equal(region.children.length,0,'the same events with a current title are NOT announced again');
assert.equal(ctx.api.toastQueue.length,0);
assert.deepEqual([...ctx.loadedEvents.keys()].sort(),localized.events.map(e=>e.id).sort(),'the journal holds the same events, by the same ids');
assert.equal(eventToastDetail(by(localized,'st')),'Эпидемия (1995)','the toast line shows the current title');
assert.equal(eventToastDetail(by(plain,'st')),'Outcast (1995)');
page.o={added:[{id:'tmdb_104',title:'Kandahar',titleLabel:'original_title',tmdb:'104',rating:3}]};
assert.match(vm.runInContext('ratingsDetailsHTML(o)',page),/>Kandahar, исходное название<\/span><span class="event-stars"[^>]*>3 ★/,'a Ratings line labels the original title');
const blank={id:'blank-started',type:'started',at:'2026-11-29T14:00:00.000Z',film:{id:'one',title:null,year:1999,tmdb:'11'}};
const blankCard=card(blank);
assert.match(blankCard,/Название недоступно \(1999\)/,'a started event with no stored title says so and keeps the year');
assert.doesNotMatch(blankCard,/<a /,'a reference with no proven film.id is not linked');
assert.equal(eventToastDetail(blank),'Название недоступно (1999)');
const clash={id:'clash-started',type:'started',at:'2026-11-29T14:00:00.000Z',film:{id:'one',title:null,year:2012,tmdb:'32',titleState:'title_conflict'}};
const clashCard=card(clash);
assert.match(clashCard,/Названия расходятся \(2012\)/);
assert.doesNotMatch(clashCard,/Название недоступно|Фильм/);
assert.doesNotMatch(clashCard,/<a /);
assert.equal(eventToastDetail(clash),'Названия расходятся (2012)');
const labelled={id:'labelled-started',type:'started',at:'2026-11-29T14:00:00.000Z',film:{id:'one',title:'Оригинал',year:2001,tmdb:'12',titleLabel:'original_title'}};
const labelledCard=card(labelled);
assert.match(labelledCard,/Оригинал, исходное название \(2001\)/);
assert.doesNotMatch(labelledCard,/Название недоступно|Названия расходятся/);
assert.doesNotMatch(labelledCard,/<a /);
assert.equal(eventToastDetail(labelled),'Оригинал, исходное название (2001)');
// a genuinely new event with a current title is still announced once
const fresh={...localized,events:[{id:'new1',type:'started',at:'2026-11-29T14:00:00.000Z',film:{id:'21io',title:'Эпидемия',year:1995,tmdb:'6950'}},...localized.events]};
await refresh(fresh);
assert.equal(region.children.length,1,'a new event toasts once');
assert.match(region.children[0].attrs['aria-label'],/Начал смотреть: Эпидемия \(1995\)/);
await refresh(fresh);
assert.equal(region.children.length,1,'and not again');
console.log('event-film-titles-ui ok');
