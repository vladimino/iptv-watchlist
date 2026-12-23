import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {sectionsOf} from './support/film-page-sections-fixture.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

// AIR-435 (ADR 0114): Finds, the lists and the film page read the film availability lifecycle through the shared module. A ready archive always wins over a
// repeat; a film with no archive that is on air or ahead is «Скоро» and gets one hourglass in the corner of the poster; the badge and the text follow the clock.
const now=Date.UTC(2026,5,15,10,0,0),hour=3600000,min=60000;
const html=fs.readFileSync('public/index.html','utf8'),css=fs.readFileSync('public/styles.css','utf8'),app=fs.readFileSync('public/app.js','utf8');
assert.ok(html.indexOf('/film-availability.js')>0&&html.indexOf('/film-availability.js')<html.indexOf('/app.js'),'the shared module loads before app.js');

const node=()=>({hidden:true,textContent:'',innerHTML:''});
const nodes={'#finds':node(),'#finds-cards':node(),'#finds-caption':node(),'#finds-title':{...node(),textContent:'Находки'},'#watchlist-title':node(),'#empty':node(),'#film-poster':node()};
const ui=vm.createContext({Date,Intl,Set,Map,console,document:{querySelector:selector=>nodes[selector]||null,querySelectorAll:()=>[]}});
vm.runInContext(fs.readFileSync('public/return-home.js','utf8'),ui);
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch'),ui);
vm.runInContext(app.replace(/init\(\);\s*$/,''),ui);
vm.runInContext(`viewClock=${now};report={runId:'G1',films:[],window:{from:${now-72*hour},to:${now+24*hour}},cutoff:${now}};`,ui);
ui.now=now;

const show=(startOffsetHours,channel='Один',length=2,extra={})=>({channelId:channel,channel,start:now+startOffsetHours*hour,end:now+(startOffsetHours+length)*hour,...extra});
const film=(id,tmdb,title,shows,extra={})=>({id,tmdbId:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title,original:title,year:2020,runtime:extra.runtime===undefined?100:extra.runtime,genres:['Драма'],poster:extra.poster===undefined?'https://image.tmdb.org/t/p/w342/'+id+'.jpg':extra.poster,url:'https://www.themoviedb.org/movie/'+tmdb,directors:[],actors:[],shows,prediction:{predictedRating:4.5,probability4Plus:.8,confidence:'high',matchSignals:[],mainRisk:null,moodIds:[]},fingerprint:null});
const run=(expression,input)=>{ui.input=input;return vm.runInContext(expression,ui);};
const ids=list=>Array.from(list).map(item=>item.id);
const scope=(channels=[],period='all')=>vm.runInContext(`state.channels=new Set(${JSON.stringify(channels)});state.period=${JSON.stringify(period)};`,ui);
const clock=value=>vm.runInContext(`viewClock=${value}`,ui);
const stampOf=ms=>run('madridStamp(input)',ms);
const badges=markup=>(markup.match(/class="soon-badge"/g)||[]).length;
scope();

const archiveRepeat=film('tmdb_1',1,'Архив и повтор',[show(-5),show(2,'Два')]);                  // ended 3 h ago, repeat in 2 h
const futureOnly=film('tmdb_2',2,'Только будущее',[show(5,'Два')]);
const onAirOnly=film('tmdb_3',3,'Идёт сейчас',[show(-0.5)]);                                       // started 30 min ago, ends in 90 min
const noEndRuntime=film('tmdb_4',4,'Без конца, длительность есть',[{channelId:'c',channel:'Три',start:now-30*min}],{runtime:100});
const noEndNoRuntime=film('tmdb_5',5,'Без конца и длительности',[{channelId:'c',channel:'Три',start:now+3*hour}],{runtime:null});
const startedNoEnd=film('tmdb_6',6,'Начался, конца нет',[{channelId:'c',channel:'Три',start:now-hour}],{runtime:null});
const catalog=[archiveRepeat,futureOnly,onAirOnly,noEndRuntime,noEndNoRuntime,startedNoEnd];

// 1. Archive plus a future repeat: «Архив», never «Скоро», no hourglass.
let airing=run('findsAiring(input,now)',archiveRepeat);
assert.equal(airing.kind,'catchup');assert.match(airing.text,/^Архив · Один · до /,'the repeat is not named, the archive is');assert.equal(airing.availability.state,'available');
assert.doesNotMatch(run('findsCard(input,now)',archiveRepeat),/soon-badge/,'no hourglass for a film with a ready archive');
// 2. Future only: «Скоро» with the expected archive time from the END of the show, and one hourglass.
airing=run('findsAiring(input,now)',futureOnly);
assert.equal(airing.kind,'next');assert.equal(airing.availability.state,'soon');assert.equal(airing.text,`${stampOf(now+5*hour)} · Два`,'the short form: start and channel only, no promise of the archive');
assert.equal(airing.availability.appearsAt,now+7*hour,'ready at the end of the show, not at its start');
assert.equal(badges(run('findsCard(input,now)',futureOnly)),1,'exactly one hourglass on the find (no double render)');
// 3. Ongoing only: still «Скоро» until the end.
airing=run('findsAiring(input,now)',onAirOnly);
assert.equal(airing.kind,'live');assert.equal(airing.text,'Сейчас в эфире · Один');assert.equal(airing.availability.appearsAt,now+90*min);
assert.equal(badges(run('findsCard(input,now)',onAirOnly)),1);
// 4. No EPG end but a film runtime: the end is start + runtime, said honestly as an estimate.
airing=run('findsAiring(input,now)',noEndRuntime);
assert.equal(airing.kind,'live');assert.equal(airing.availability.appearsAt,now-30*min+100*min);assert.equal(airing.text,'Сейчас в эфире · Три','an estimated end changes the badge label, not the line');
// 5. No end and no runtime: the hour is unknown and nothing is invented; a started show with neither is not a find at all.
airing=run('findsAiring(input,now)',noEndNoRuntime);
assert.equal(airing.kind,'next');assert.equal(airing.text,`${stampOf(now+3*hour)} · Три`,'an unknown end changes nothing in the line');assert.equal(airing.availability.appearsAt,null);
assert.equal(run('findsAiring(input,now).kind',startedNoEnd),'none','a started show with no determinable end is neither an archive nor a promise');
assert.deepEqual(ids(run('buildFinds(input,now)',catalog)).sort(),['tmdb_1','tmdb_2','tmdb_3','tmdb_4','tmdb_5'],'the started show with no end is not offered');

// 6. Dynamic expiration with no new data: the same film is soon, then available the moment the show ends, then gone 72 h after its start.
const single=film('tmdb_9',9,'Часы',[show(-0.5)]);
const at=offsetMs=>{clock(now+offsetMs);return run('findsAiring(input,viewClock)',single);};
assert.equal(at(0).availability.state,'soon');assert.equal(at(90*min-1).availability.state,'soon','a millisecond before the end');
assert.equal(at(90*min).availability.state,'available','exactly at the end, with no delay');assert.equal(at(90*min).kind,'catchup');
assert.equal(at(90*min).availability.archiveUntil,now-30*min+72*hour);
assert.equal(at(72*hour-30*min-1).availability.state,'available');assert.equal(at(72*hour-30*min).availability.state,'unavailable','72 h elapsed from the start');
assert.equal(badges(run('soonBadge(input,{now:viewClock})',single)),0,'no hourglass once unavailable');clock(now+90*min);assert.equal(badges(run('soonBadge(input,{now:viewClock})',single)),0,'no hourglass once the archive exists');
clock(now);assert.equal(badges(run('soonBadge(input,{now:viewClock})',single)),1);

// 7. The period filter is archive-first: «Скоро» (period future) never returns a film with a ready archive, «Архив» never returns a soon film.
scope([],'future');assert.deepEqual(ids(run('buildFinds(input,now)',catalog)).sort(),['tmdb_2','tmdb_3','tmdb_4','tmdb_5'],'archive plus repeat is not «Скоро»');
scope([],'archive');assert.deepEqual(ids(run('buildFinds(input,now)',catalog)),['tmdb_1']);
scope([],'all');assert.deepEqual(ids(run('buildFinds(input,now)',catalog)).sort(),['tmdb_1','tmdb_2','tmdb_3','tmdb_4','tmdb_5']);
// 8. Channel filter: an archive on another channel is not an archive here; a repeat on the selected channel does not hide the archive.
scope(['Два'],'all');assert.equal(run('findsAiring(input,now)',archiveRepeat).kind,'next','on channel Два the film is only a repeat ahead: «Скоро»');
assert.equal(badges(run('findsCard(input,now)',archiveRepeat)),1);
scope(['Один'],'all');assert.equal(run('findsAiring(input,now)',archiveRepeat).kind,'catchup');assert.equal(badges(run('findsCard(input,now)',archiveRepeat)),0);
scope();

// 9. Ranking: on equal predictions a ready archive comes before a soon film; ties are otherwise unchanged.
assert.equal(ids(run('buildFinds(input,now)',[futureOnly,archiveRepeat,onAirOnly]))[0],'tmdb_1','the ready archive is first on equal predictions');

// 9b. Overlapping shows: the named channel is the one whose effective end is the promised time, never another show's channel with this show's end.
{
 const stamp=ms=>run('madridStamp(input)',ms);
 const overlap=film('tmdb_20',20,'Наложение',[show(-2,'Первый',4),show(-1,'Второй',1.5)]);          // 08:00-12:00 and 09:00-10:30 at 10:00
 let a=run('findsAiring(input,now)',overlap);
 assert.equal(a.availability.appearsAt,now+30*min);assert.equal(a.show.channel,'Второй');assert.equal(a.kind,'live');assert.equal(a.text,'Сейчас в эфире · Второй');
 const futureEarlier=film('tmdb_21',21,'Будущий кончится раньше',[show(-2,'Первый',6),show(0.25,'Второй',0.75)]);   // on air until +4 h, a future show ends at +1 h
 a=run('findsAiring(input,now)',futureEarlier);
 assert.equal(a.availability.appearsAt,now+hour);assert.equal(a.kind,'next');assert.equal(a.show.channel,'Второй');assert.equal(a.text,`${stamp(now+0.25*hour)} · Второй`);
 const sameEnd=film('tmdb_22',22,'Один конец',[show(-1,'Первый',2),show(-0.5,'Второй',1.5)]);       // both end at +1 h: the earlier start is named
 assert.equal(run('findsAiring(input,now).show.channel',sameEnd),'Первый');
 const ignored=film('tmdb_23',23,'Начался без конца',[{channelId:'c',channel:'Первый',start:now-hour},show(3,'Второй')],{runtime:null});   // the started show with no end is ignored
 a=run('findsAiring(input,now)',ignored);assert.equal(a.kind,'next');assert.equal(a.show.channel,'Второй');assert.equal(a.availability.appearsAtKnown,true);
 const partial=film('tmdb_24',24,'Один конец неизвестен',[{channelId:'c',channel:'Первый',start:now+2*hour},show(3,'Второй')],{runtime:null});   // one future end is unknown: no hour is promised
 a=run('findsAiring(input,now)',partial);
 assert.equal(a.availability.appearsAtKnown,false);assert.equal(a.kind,'next');assert.equal(a.show.channel,'Первый','the nearest start is named');assert.equal(a.text,`${stamp(now+2*hour)} · Первый`);
}

// 9c. A film page opened on its own (a catalog film held only by Finds, nothing in the grid or the Finds cards) arms the clock timer too: the badge on the
// poster is removed at the effective end by the page's own re-render, with no request.
{
 const timers=[],requests=[],cleared=[];
 const stub=()=>new Proxy({hidden:false,dataset:{},style:{},classList:{add(){},remove(){},toggle(){}},children:[],addEventListener(){},setAttribute(){},removeAttribute(){},focus(){},contains(){return false;},closest(){return null;},querySelector(){return null;},querySelectorAll(){return [];}},{get:(t,k)=>k in t?t[k]:'' ,set:(t,k,v)=>{t[k]=v;return true;}});
 const els=new Map(),el=sel=>{if(!els.has(sel))els.set(sel,stub());return els.get(sel);};
 const live=vm.createContext({Date,Intl,Promise,Set,Map,URL,URLSearchParams,JSON,console,window:{addEventListener(){},history:{replaceState(){}},location:{pathname:'/',search:''}},location:{pathname:'/',search:'',href:'/'},history:{replaceState(){}},
  document:{querySelector:el,querySelectorAll:()=>[],addEventListener(){},activeElement:null,documentElement:{classList:{toggle(){},add(){},remove(){}}}},
  fetch:async url=>{const text=String(url);requests.push(text);if(!text.includes('/api/catalog/film-id/'))return {ok:false,status:503,json:async()=>({})};return {ok:true,status:200,json:async()=>({contract:'film-detail/1',verdict:'found',filmId:'film:tmdb:30',display:{state:'resolved',title:{value:''}},claims:[{scheme:'tmdb',value:'30'}],sections:sectionsOf(live.solo,live.solo)})};},
  setTimeout:(fn,ms)=>{const timer={fn,ms,unref(){}};timers.push(timer);return timer;},clearTimeout:timer=>{cleared.push(timer);}});
 vm.runInContext(fs.readFileSync('public/return-home.js','utf8'),live);
 vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch'),live);
 vm.runInContext(app.replace(/init\(\);\s*$/,''),live);
 const t0=Date.now(),H=3600000;
 const solo={id:'tmdb_30',tmdbId:'30',canonicalIdentity:'tmdb:30',title:'Только страница',original:'Only page',year:2020,runtime:100,genres:['Драма'],poster:null,url:'https://www.themoviedb.org/movie/30',directors:[],actors:[],shows:[{channelId:'c',channel:'Один',start:t0-H/2,end:t0+20*60000}],prediction:{predictedRating:4.5,probability4Plus:.8,confidence:'high',matchSignals:[],mainRisk:null,moodIds:[]},fingerprint:null};
 live.solo=solo;
 vm.runInContext(`report={runId:'G1',films:[],window:{from:${t0-72*H},to:${t0+24*H}},cutoff:${t0}};viewClock=null;films=[];findsSource={films:[solo],programmeRunId:'G1',generatedAt:null,ready:true,error:false,watchedMarkEnabled:false};filmScreen='tmdb_30';`,live);
 vm.runInContext('ensureTypedFilm(filmScreen)',live);
 for(let i=0;i<6;i++)await Promise.resolve();
 assert.equal(vm.runInContext('resolveFilm(filmScreen).source',live),'catalog','the page film comes from the Finds catalog answer only');
 assert.equal(vm.runInContext('document.querySelectorAll(".movie-card").length',live),0);
 vm.runInContext('renderFilmShell()',live);
 assert.equal(timers.length,1,'the film page alone armed one timer');
 const delay=timers[0].ms;assert.ok(delay>=20*60000&&delay<=21*60000+2000,'the timer is due at the effective end (+1 s), got '+delay);
 assert.equal(el('#film-poster').innerHTML.includes('class="soon-badge"'),true,'the hourglass is on the poster before the end');
 // a second render of the same page does not stack timers (an equal moment is already pending)
 vm.runInContext('renderFilmShell()',live);assert.equal(timers.length,1);assert.equal(cleared.length,0);
 // the clock moves past the end: the timer's own callback re-renders the page and the hourglass is gone, with no request
 vm.runInContext(`viewClock=${t0+30*60000}`,live);const asked=requests.length;timers[0].fn();
 assert.equal(el('#film-poster').innerHTML.includes('soon-badge'),false,'the hourglass disappears at the effective end');
 assert.equal(requests.length,asked,'the clock removes the badge without another request');
 assert.ok(requests.every(url=>url.includes('/api/catalog/film-id/')),'the page asks only the typed detail read');
}

// 10. The shared badge on every poster surface: one helper, one selector, accessible text, and it works without a poster.
const label=m=>m.match(/aria-label="([^"]+)"/)[1];
const soonMarkup=run('soonBadge(input)',futureOnly);
assert.match(soonMarkup,/^<span class="soon-badge" role="img" aria-label="Скоро: архив появится после [^"]+" title="Скоро: архив появится после [^"]+"><svg [^>]*aria-hidden="true">/);
assert.equal(run('soonBadge(input)',archiveRepeat),'','no badge for a film with a ready archive, even with a future repeat');
assert.equal(run('soonBadge(input)',noEndNoRuntime).includes('время появления архива неизвестно'),true);
assert.equal(label(run('soonBadge(input)',noEndRuntime)).includes('по длительности фильма'),true);
assert.equal(run('posterFrame("<img>","")',null),'<img>','no badge: the poster markup is untouched');
assert.equal(run('posterFrame("<img>","<b></b>")',null),'<div class="poster-frame"><b></b><img></div>');
const noPoster=film('tmdb_7',7,'Без постера',[show(5)],{poster:null});
assert.equal(badges(run('findsCard(input,now)',noPoster)),1,'a find without a poster keeps the badge');assert.match(run('findsCard(input,now)',noPoster),/class="poster no-poster"/);
assert.equal(run('filmPosterHTML(input)',futureOnly).includes('class="soon-badge"'),true,'the film page poster carries the same badge');
assert.equal(run('filmPosterHTML(input)',archiveRepeat).includes('soon-badge'),false);
assert.equal(run('filmPosterHTML(input)',noPoster).includes('film-page-poster no-poster'),true);
const similar=run('similarCard({film:input,source:"catalog",theme:null,prediction:{rating:4.5,probability:.8},options:{},badge:"new"},now)',futureOnly);
assert.equal(badges(similar),1,'the similar card shows it once');
assert.equal(badges(run('similarCard({film:input,source:"catalog",theme:null,prediction:{rating:4.5,probability:.8},options:{},badge:"new"},now)',archiveRepeat)),0);
assert.equal(badges(run('card(input)',{...futureOnly,offset:0,shows:futureOnly.shows,runtime:100,genres:['Драма'],original:'x',year:2020})||''),1,'a list card carries it once');

// 10b. The line under the poster is short: the hourglass and its label already say «Скоро» and when the archive is expected, so neither the Finds line nor the
// similar-film line repeats it. The label text itself is unchanged.
{
 const tail=/архив появится|архив ожидается|время появления архива/;
 for(const item of [futureOnly,onAirOnly,noEndRuntime,noEndNoRuntime,overlapFilm()]){
  const finds=run('findsCard(input,now)',item),similar=run('similarCard({film:input,source:"catalog",theme:null,prediction:{rating:4.5,probability:.8},options:{},badge:"new"},now)',item);
  const line=markup=>markup.match(/<p class="(?:finds-airing|film-similar-airing)"[^>]*>([^<]*)<\/p>/)[1];
  assert.doesNotMatch(line(finds),tail,item.id);assert.doesNotMatch(line(similar),tail,item.id);
  assert.equal(line(finds),run('findsAiring(input,now).text',item).replace(/&/g,'&amp;'),'the card shows exactly the line '+item.id);
  assert.equal(badges(finds),1,'one hourglass on the find '+item.id);assert.equal(badges(similar),1,'one hourglass on the similar card '+item.id);assert.match(finds,/class="finds-badge"/,'NEW stays');
  assert.match(label(run('soonBadge(input)',item)),/^Скоро: /,'the badge label keeps its text');
 }
 // an archive with a repeat: the archive line, no hourglass, nothing about a future archive
 const archived=run('findsCard(input,now)',archiveRepeat);assert.match(archived,/data-airing="catchup">Архив · Один · до [^<]+<\/p>/);assert.equal(badges(archived),0);
}
function overlapFilm(){return film('tmdb_20',20,'Наложение',[show(-2,'Первый',4),show(-1,'Второй',1.5)]);}

// 11. CSS contract: the badge sits in a positioned poster container in the opposite corner from NEW, is not interactive, and does not reuse NEW or last chance.
assert.match(css,/\.poster-frame\{position:relative;flex:none\}/);
assert.match(css,/\.soon-badge\{position:absolute;top:-6px;right:-6px;z-index:1;/);
assert.match(css,/#film-poster\{position:relative;/);
assert.doesNotMatch(css,/\.soon-badge[^{]*\{[^}]*(?:cursor:pointer|pointer-events)/,'purely informative');
assert.equal(app.split('class="soon-badge"').length-1,1,'one place writes the badge markup');

// 12. The clock re-renders with no request: soonBadge notes the moment the archive appears, armed after render, and a fixed view clock arms nothing.
assert.match(app,/function armSoonTick\(\)/);assert.match(app,/render\(\);refreshFilmPoster\(\);/);
assert.equal(vm.runInContext('soonTickAt',ui)!==undefined,true);
console.log('Finds availability: archive first, soon only without a ready archive, expected archive time from the effective end, dynamic expiry, archive-first period filter, channel scope, ranking and one shared accessible poster badge on every surface passed');
