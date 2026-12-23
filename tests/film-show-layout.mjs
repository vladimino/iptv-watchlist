import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

// ADR 0114: the film page «Показы» block. The film state and every show phase come from the shared lifecycle; one show is one row (day, time, channel,
// status), on air first and highlighted, then what is ahead, then the archive; five rows, the rest folded; a repeat never turns a ready archive into «Скоро»;
// the expected archive time is a schedule-based calculation; «Последний шанс» is only for a ready archive; an unknown end promises no hour.
const hour=3600000,min=60000;
const app=fs.readFileSync('public/app.js','utf8'),css=fs.readFileSync('public/styles.css','utf8');
const nodes=new Map(),node=()=>({hidden:false,textContent:'',innerHTML:''});
const ui=vm.createContext({Date,Intl,Set,Map,URL,URLSearchParams,console,window:{location:{href:'https://iptv.example/film/f1'}},document:{querySelector:selector=>{if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);},querySelectorAll:()=>[]}});
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch'),ui);
vm.runInContext(fs.readFileSync('public/return-home.js','utf8'),ui);
vm.runInContext(app.replace(/init\(\);\s*$/,''),ui);
const at=(iso)=>{const now=Date.parse(iso);vm.runInContext(`viewClock=${now};report={runId:'G1',films:[],window:{from:${now-72*hour},to:${now+24*hour}},cutoff:${now}};`,ui);return now;};
let now=at('2026-06-15T10:00:00Z');
const show=(offsetHours,channel='Один',length=2,extra={})=>({channelId:'id-'+channel,channel,start:now+offsetHours*hour,end:now+(offsetHours+length)*hour,...extra});
const film=(shows,extra={})=>({id:'f1',title:'Фильм',original:'Film',year:2020,runtime:100,genres:[],directors:[],actors:[],poster:null,shows,...extra});
const block=f=>{ui.f=f;return vm.runInContext('filmAvailability(f)',ui);};
const count=(html,re)=>(html.match(re)||[]).length;
const rows=html=>count(html,/class="show-row/g),channels=(html,name)=>count(html,new RegExp(`data-film-channel="id-${name}"`,'g'));
const state=html=>(html.match(/data-availability="(\w+)"/)||[])[1];

// ---- one show: one row, no head, no repeated date ----
const single=block(film([show(-5)]));
assert.equal(state(single),'available');
assert.equal(rows(single),1);
assert.equal(channels(single,'Один'),1,'the channel appears once');
assert.equal(count(single,/datetime="/g),1,'the show time once');
assert.doesNotMatch(single,/Осталось показов|Ближайший показ|Следующий показ|film-callouts|film-nearest|film-show-group|film-avail-|<details/);
assert.match(single,/class="show-day">сегодня<\/span>/);
assert.match(single,/class="show-phase">архив до /,'the row names its own deadline');
const until=new Date(now-5*hour+72*hour);
assert.ok(single.includes(new Intl.DateTimeFormat('ru',{timeZone:'Europe/Madrid',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}).format(until)),'the deadline is 72 h from the show START, not its end');

// ---- last chance only for a ready archive ----
const last=block(film([show(-69.5,'Один',2)]));                       // starts 69.5 h ago, archive until in 2.5 h
assert.match(last,/Последний шанс/);
assert.match(last,/архив, сегодня до /);
assert.doesNotMatch(block(film([show(-5)])),/Последний шанс/);
const repeatNear=block(film([show(-69.5,'Один',2),show(1,'Два')]));   // a repeat does not extend the deadline and is not the deadline
assert.equal(count(repeatNear,/class="last-chance-badge"/g),1,'a repeat never extends the archive deadline');
assert.doesNotMatch(block(film([show(3)])),/Последний шанс/,'a future-only film has no last chance');
assert.doesNotMatch(block(film([show(-1,'Один',3)])),/Последний шанс/,'a show on air is not a ready archive');

// ---- archive plus future repeats: still available, what is ahead reads «повтор» ----
const both=block(film([show(2,'Два'),show(-6,'Один'),show(20,'Три')]));
assert.equal(state(both),'available');
assert.doesNotMatch(both,/Скоро|Расчёт по расписанию/);
assert.ok(both.indexOf('is-future')<both.indexOf('is-archive'),'ahead before the archive');
assert.equal(count(both,/>повтор</g),2);
assert.equal(rows(both),3);

// ---- soon: future only, and a show on air ----
const soon=block(film([show(5,'Два',2)]));
assert.equal(state(soon),'soon');
assert.match(soon,/>впереди</);
assert.match(soon,/Архив появится после/);
assert.match(soon,/не проверяется/,'a schedule-based calculation, not a provider check');
assert.doesNotMatch(soon,/архив до/);
const live=block(film([show(10,'Повтор'),show(-1,'Эфир',3)]));
assert.equal(state(live),'soon');
assert.match(live,/>в эфире до /);
assert.match(live,/class="show-day">сейчас<\/span>/);
assert.match(live,/show-row is-on-air/);
assert.doesNotMatch(live,/архив до/,'a live show is not an archive');
assert.ok(live.indexOf('data-film-channel="id-Эфир"')<live.indexOf('data-film-channel="id-Повтор"'),'the show on air is first');
assert.match(css,/\.film-show-list \.is-on-air\{background:/,'and highlighted');
// ongoing -> available at the effective end, with no reload
const ongoing=film([show(-1,'Эфир',2)]);
assert.equal(state(block(ongoing)),'soon');
now=at('2026-06-15T11:00:00Z');                                         // exactly the end
ongoing.shows=[{channelId:'id-Эфир',channel:'Эфир',start:now-3*hour,end:now}];
assert.equal(state(block(ongoing)),'available');
now=at('2026-06-15T10:59:59Z');
assert.equal(state(block(ongoing)),'soon','one second before the end the show is still on air');

// ---- unknown end, runtime fallback, no runtime ----
now=at('2026-06-15T10:00:00Z');
const noEnd=(offset,extra)=>film([{channelId:'id-Один',channel:'Один',start:now+offset*hour}],extra);
const estimated=block(noEnd(2,{runtime:90}));
assert.equal(state(estimated),'soon');
assert.match(estimated,/по длительности фильма/,'an estimated end says so');
const unknownFuture=block(noEnd(2,{runtime:undefined}));
assert.equal(state(unknownFuture),'soon');
assert.match(unknownFuture,/время появления архива неизвестно/i,'an unknown end promises no hour');
const unknownStarted=block(noEnd(-1,{runtime:undefined}));
assert.equal(state(unknownStarted),'unavailable','a started show with no end is neither archive nor promised');
assert.match(unknownStarted,/data-phase="unknown"/);
assert.match(unknownStarted,/окончание неизвестно/);
assert.doesNotMatch(unknownStarted,/архив до|Архив появится/);
assert.equal(state(block(noEnd(-1,{runtime:60}))),'available','the film runtime closes a started show with no end');
assert.equal(state(block(noEnd(-1,{runtime:300}))),'soon','a runtime longer than the elapsed time is still on air');

// ---- no shows, stale EPG, catalog-only ----
const EMPTY=/<p class="film-missing">Показов в программе нет\.<\/p>/;
const none=block(film([]));
assert.match(none,EMPTY);
assert.doesNotMatch(none,/film-show-list|data-availability/);
const staleHtml=block(film([show(-100,'Старый',2)]));
assert.match(staleHtml,EMPTY,'a show outside the programme window is not listed');
assert.match(block(film([show(-72,'Граница',2)])),EMPTY,'at exactly start + 72 h the recording is gone');
assert.equal(state(block(film([show(-71.99,'Граница',2)]))),'available');
const catalogOnly=block(film([show(-30,'Ночной')],{catalogRoute:true,id:'tmdb_9'}));
assert.equal(state(catalogOnly),'available');
assert.equal(rows(catalogOnly),1);
// Unknown and unavailable are never «нет»; a cut list with nothing in it proves nothing.
assert.match(block(film([],{showsUnknown:true})),/Показы неизвестны/);
assert.match(block(film([],{showsUnknown:true,read:{availability:{state:'unavailable'}}})),/Показы сейчас прочитать не удалось/);
const cutEmpty=block(film([],{read:{availability:{state:'partial',reason:'shows_limit'}}}));
assert.match(cutEmpty,/Показана только часть показов/);assert.doesNotMatch(cutEmpty,/Показов в программе нет/);

// ---- the rolling 24 hours, 23:50 Madrid ----
now=at('2026-06-15T21:50:00Z');                                         // 23:50 Madrid
assert.equal(state(block(film([{channel:'Один',start:now+30*min,end:now+150*min}]))),'soon','a show after midnight is inside the rolling 24 h');
assert.match(block(film([{channel:'Один',start:now+24*hour,end:now+26*hour}])),EMPTY,'exactly 24 h ahead is outside');

// ---- five rows, the rest folded ----
now=at('2026-06-15T10:00:00Z');
const five=block(film([show(-60,'A'),show(-50,'B'),show(-40,'C'),show(-30,'D'),show(-20,'E')]));
assert.equal(rows(five),5);assert.doesNotMatch(five,/<details/);
const many=block(film([show(-60,'A'),show(-50,'B'),show(-40,'C'),show(-30,'D'),show(-20,'E'),show(-10,'F'),show(-9,'G')]));
assert.equal(rows(many),7);
assert.match(many,/<summary>Ещё 2 показа<\/summary>/);
assert.equal(rows(many.slice(0,many.indexOf('<details'))),5);
const stamps=[...many.matchAll(/class="show-time" datetime="([^"]+)"/g)].map(match=>match[1]);
assert.deepEqual(stamps,[...stamps].sort(),'start order inside one phase');

// ---- reuse of the shared poster mark, no second hourglass, a live refresh ----
assert.doesNotMatch(app,/function nearestAvailable|function filmNowLine|film-callouts/,'the nearest panel code is gone');
assert.equal(count(app,/class="soon-badge"/g),1,'the one hourglass is drawn only by soonBadge');
for(const html of [single,soon,live,both])assert.doesNotMatch(html,/soon-badge|hourglass/,'the block draws no hourglass of its own');
assert.match(app,/refreshFilmPoster\(\);refreshFilmAvailability\(\)/,'the shared tick refreshes the block too');
assert.doesNotMatch(css,/\.film-callouts|\.film-nearest|\.is-nearest/);

// ---- the page does not request anything to render ----
assert.doesNotMatch(app.slice(app.indexOf('function filmAvailability(film)'),app.indexOf('function refreshFilmAvailability')),/fetch\(/);
console.log('Film show layout: one row per show, on air then ahead then archive, five rows then the fold, soon only without an archive, last chance only for a ready archive, effective end and unknown end, no shows, stale EPG, catalog-only, 23:50 Madrid and the clock-driven transition passed');
