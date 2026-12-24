// AIR-1050 (ADR 0285 decisions 3 and 6): the «Особо жду» bell of public/anticipated.js against a mocked API of the ADR contract,
// and its place on the programme card, the Finds card and the Film page actions of public/app.js. Nothing here leaves the process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {scoped} from '../scripts/bundle-scope.mjs';

const source=fs.readFileSync('public/anticipated.js','utf8');
const json=(body,status=200)=>({ok:status>=200&&status<300,status,json:async()=>body});
const list=items=>json({contract:'anticipated/1',items});
const ITEM={filmId:'film:f1',ids:['1Vuo','tmdb_603'],subscribedAt:'2026-12-23T09:00:00.000Z',subscribedOn:'2026-12-23'};
function load(handler,extra={}){
 const calls=[],listeners={};
 const document={hidden:false,addEventListener:(type,fn)=>{listeners[type]=fn;},querySelectorAll:()=>[]};
 const ctx=vm.createContext({...extra,console,Intl,Date,URL,document,fetch:async(url,options={})=>{calls.push({url,method:options.method||'GET',body:options.body&&JSON.parse(options.body)});return handler(calls.at(-1));}});
 vm.runInContext(source,ctx);
 const run=code=>vm.runInContext(code,ctx);
 return {ctx,run,calls,listeners,module:run('Anticipated')};
}
const pressed=html=>/aria-pressed="(\w+)"/.exec(html)?.[1]??null;

// Loading and unavailable: disabled, a reason, and never a pressed state that would read as «off».
{
 const page=load(()=>json({code:'anticipated_unavailable'},503));
 assert.equal(page.run('anticipatedStatus()'),'loading');
 let html=page.run("anticipatedButton(['1Vuo'])");
 assert.match(html,/aria-disabled="true"/);assert.match(html,/загружается/);assert.equal(pressed(html),null);
 assert.equal(await page.run('loadAnticipated()'),false);
 assert.equal(page.run('anticipatedStatus()'),'unavailable');
 html=page.run("anticipatedButton(['1Vuo'])");
 assert.match(html,/aria-disabled="true"/);assert.match(html,/недоступен/);assert.equal(pressed(html),null);
 assert.equal(page.run("matchAnticipated(['1Vuo'])"),null);
 assert.equal(await page.module.toggle(['1Vuo']),false);
 assert.equal(page.calls.filter(call=>call.method==='POST').length,0);
}
// A wrong shape is unavailable, not an empty list; so is a network failure.
for(const handler of [()=>json({items:[]}),()=>json({contract:'anticipated/1',items:[{}]}),()=>{throw new Error('offline');}]){
 const page=load(handler);await page.run('loadAnticipated()');assert.equal(page.run('anticipatedStatus()'),'unavailable');
}
// Ready: matching by any typed spelling and by film:<id>; the date in the tooltip and the note.
{
 const page=load(()=>list([ITEM]));
 let changes=0;page.ctx.seen=()=>changes++;const off=page.run('onAnticipatedChange(seen)');
 await page.run('loadAnticipated()');
 assert.equal(page.run('anticipatedStatus()'),'ready');assert.equal(changes,1);
 for(const ids of ["'tmdb_603'","['x','1Vuo']","'film:f1'"])assert.equal(page.run(`matchAnticipated(${ids}).filmId`),'film:f1');
 assert.equal(page.run("matchAnticipated(['tmdb_604'])"),null);
 assert.equal(page.run("matchAnticipated(['tmdb_tv:603'])"),null,'a TV id is not the movie id');
 const html=page.run("anticipatedButton('tmdb_603',{title:'Матрица'})");
 assert.equal(pressed(html),'true');assert.match(html,/Особо жду с 23\.12\.2026\. Нажми, чтобы убрать/);
 // The Film page bell names the date in its tooltip and its accessible name; there is no separate line.
 const filmBell=page.run("anticipatedButton('1Vuo',{title:'Матрица',filmPage:true})");
 assert.match(filmBell,/aria-label="Особо жду с 23\.12\.2026: Матрица"/);
 assert.match(filmBell,/title="Особо жду с 23\.12\.2026\. Нажми, чтобы убрать"/);
 assert.doesNotMatch(filmBell,/<p |>Особо жду с/);
 assert.match(html,/aria-label="Особо жду: Матрица"/,'cards keep their name');
 assert.equal(pressed(page.run("anticipatedButton('zzz')")),'false');
 assert.equal(page.run("anticipatedButton('tmdb_x')"),'','no typed id, no bell');
 off();await page.run('loadAnticipated()');assert.equal(changes,1);
}
// Only a proven movie identity adds a TMDB spelling.
{
 const page=load(()=>list([]));
 assert.equal(page.run("anticipatedFilmIds({id:'1Vuo',tmdbId:'603'}).join()"),'1Vuo');
 assert.equal(page.run("anticipatedFilmIds({id:'1Vuo',tmdbId:'603',canonicalIdentity:'tmdb:603'}).join()"),'1Vuo,tmdb_603');
 assert.equal(page.run("anticipatedFilmIds({id:'1Vuo',tmdbId:'603',tmdbLink:{status:'resolved',link:{type:'movie',id:603}}}).join()"),'1Vuo,tmdb_603');
}
// Writes: exact POST body, then the list is read again; off removes.
{
 let items=[];
 const page=load(call=>{
  if(call.method==='GET')return list(items);
  items=call.body.anticipated?[ITEM]:[];
  return json({filmId:'film:f1',anticipated:call.body.anticipated,subscribedAt:call.body.anticipated?ITEM.subscribedAt:null});
 });
 await page.run('loadAnticipated()');
 assert.equal(await page.module.toggle(['1Vuo','tmdb_603']),true);
 assert.deepEqual(page.calls[1].body,{id:'1Vuo',anticipated:true});
 assert.equal(page.calls[2].method,'GET');
 assert.equal(page.run("matchAnticipated('tmdb_603').filmId"),'film:f1');
 assert.equal(await page.module.toggle(['tmdb_603']),true);
 assert.deepEqual(page.calls[3].body,{id:'tmdb_603',anticipated:false});
 assert.equal(page.run("matchAnticipated('1Vuo')"),null);
}
// A failed write restores the previous state and says how to retry.
for(const before of [[],[ITEM]]){
 const page=load(call=>call.method==='GET'?list(before):json({code:'unavailable'},503));
 await page.run('loadAnticipated()');
 assert.equal(await page.module.toggle(['1Vuo']),false);
 const html=page.run("anticipatedButton('1Vuo')");
 assert.equal(pressed(html),String(!!before.length));assert.match(html,/Не удалось сохранить/);assert.doesNotMatch(html,/aria-disabled/);
}
// 409 film_not_in_catalog disables that bell with the reason, and only that one.
{
 const page=load(call=>call.method==='GET'?list([]):json({code:'film_not_in_catalog'},409));
 await page.run('loadAnticipated()');
 await page.module.toggle(['tmdb_5']);
 const html=page.run("anticipatedButton('tmdb_5')");
 assert.match(html,/aria-disabled="true"/);assert.match(html,/Фильм ещё не в каталоге/);assert.equal(pressed(html),'false');
 assert.doesNotMatch(page.run("anticipatedButton('tmdb_6')"),/aria-disabled/);
}
// A read that started before a write cannot overwrite it; a second press while saving is ignored.
{
 let release,reads=0;
 const page=load(call=>{
  if(call.method==='POST')return json({filmId:'film:f1',anticipated:true,subscribedAt:ITEM.subscribedAt});
  reads++;
  if(reads===2)return new Promise(resolve=>{release=resolve;});
  return list(reads>2?[ITEM]:[]);
 });
 await page.run('loadAnticipated()');
 const stale=page.run('loadAnticipated()');
 const saving=page.module.toggle(['1Vuo']);
 assert.equal(await page.module.toggle(['1Vuo']),false);
 await saving;
 release(list([]));await stale;
 assert.equal(page.run("matchAnticipated('1Vuo').filmId"),'film:f1');
 assert.equal(page.calls.filter(call=>call.method==='POST').length,1);
}
// Start: one click binding, one read, and a read on return to a visible tab only.
{
 const page=load(()=>list([]));
 page.run('startAnticipated();startAnticipated()');
 assert.equal(page.calls.length,1);
 await page.run('loadAnticipated()');
 page.ctx.document.hidden=true;page.listeners.visibilitychange();
 assert.equal(page.calls.length,1);
 page.ctx.document.hidden=false;page.listeners.visibilitychange();
 assert.equal(page.calls.length,2);
 assert.equal(typeof page.listeners.click,'function');
}
// refresh() patches bells already on the page, so they stay in sync without a re-render.
{
 const attrs=new Map([['aria-pressed','false']]);
 const control={setAttribute:(k,v)=>attrs.set(k,v),removeAttribute:k=>attrs.delete(k)},message={textContent:'',hidden:true};
 const node={getAttribute:name=>name==='data-anticipated'?'1Vuo':name==='data-anticipated-film'?'':'Матрица',querySelector:s=>s==='.anticipated-button'?control:message};
 const page=load(()=>list([ITEM]));
 page.ctx.document.querySelectorAll=selector=>selector==='[data-anticipated]'?[node,node]:[];
 await page.run('loadAnticipated()');
 assert.equal(attrs.get('aria-pressed'),'true');assert.equal(attrs.has('aria-disabled'),false);
 assert.equal(attrs.get('aria-label'),'Особо жду с 23.12.2026: Матрица','a patched Film page bell names the date');
}
// A Film without external ids is matched by its own id, `film:` prefix included.
{
 const page=load(()=>list([{...ITEM,ids:[]}]));
 await page.run('loadAnticipated()');
 assert.equal(page.run("matchAnticipated('film:f1').filmId"),'film:f1');
 assert.equal(page.run("anticipatedFilmIds({id:'1Vuo',filmId:'film:f1',tmdbId:'7',tmdbLink:{status:'resolved',link:{type:'tv',id:7}}}).join()"),'1Vuo,film:f1,tmdb_tv:7');
}
// A fresh list that already shows the wanted state clears the retry message; a successful load forgets a 409.
{
 let items=[],code=503;
 const page=load(call=>call.method==='GET'?list(items):json({code:code===409?'film_not_in_catalog':'x'},code));
 await page.run('loadAnticipated()');
 await page.module.toggle(['1Vuo']);
 assert.match(page.run("anticipatedButton('1Vuo')"),/Не удалось сохранить/);
 items=[ITEM];await page.run('loadAnticipated()');
 assert.doesNotMatch(page.run("anticipatedButton('1Vuo')"),/Не удалось сохранить/);
 code=409;await page.module.toggle(['tmdb_5']);
 assert.match(page.run("anticipatedButton('tmdb_5')"),/aria-disabled/);
 await page.run('loadAnticipated()');
 assert.doesNotMatch(page.run("anticipatedButton('tmdb_5')"),/aria-disabled|каталоге/);
}
// The Film page bell draws no text line: why it is off is its tooltip and accessible name.
{
 const page=load(()=>json({},503));
 await page.run('loadAnticipated()');
 const off=page.run("anticipatedButton('1Vuo',{filmPage:true})");
 assert.match(off,/aria-disabled="true"/);assert.match(off,/title="Список «Особо жду» недоступен"/);assert.match(off,/aria-label="Список «Особо жду» недоступен"/);
 assert.doesNotMatch(off,/anticipated-message|role="status"/);
 assert.match(page.run("anticipatedButton('1Vuo')"),/role="status" hidden></);
}
// A failed read is retried once after a delay, and again by a press on the unavailable bell.
{
 const timers=[];
 const page=load(()=>json({},503),{setTimeout:(fn,ms)=>timers.push({fn,ms})});
 await page.run('loadAnticipated()');
 assert.equal(timers.length,1);assert.equal(timers[0].ms,5000);
 await timers[0].fn();
 assert.equal(page.calls.length,2);assert.equal(timers.length,1,'only once');
 page.module.onClick({target:{closest:()=>({getAttribute:()=>'true'})}});
 await page.run('loadAnticipated()');
 assert.equal(page.calls.length,3);
}
// A manual watched mark, and its undo, read the list again.
{
 const ctx=vm.createContext({Date,Intl,Set,Map,URL,console,document:{querySelector:()=>({})},fetch:async()=>json({watched:true})});
 let reads=0;
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ctx);
 ctx.reloadAnticipated=()=>reads++;
 await vm.runInContext("postWatchedMark('603',true)",ctx);
 assert.equal(reads,1);
}
// A press that did not take effect is reported once to the listener, for the Film page's floating hint; a saved one is not.
{
 let ok=false;
 const page=load(call=>call.method==='GET'?list([]):ok?json({filmId:'film:f1',anticipated:true,subscribedAt:'2026-12-23T00:00:00Z'}):json({},503));
 await page.run('loadAnticipated()');
 page.run('var seen=[];onAnticipatedFailure((message,ids)=>seen.push(message+"|"+ids.join()))');
 await page.module.toggle(['1Vuo']);
 assert.deepEqual([...page.run('seen')],['Не удалось сохранить. Нажми на колокольчик ещё раз.|1Vuo']);
 assert.doesNotMatch(page.run("anticipatedButton('1Vuo',{filmPage:true})"),/Не удалось/,'no line under the Film page icon');
 ok=true;await page.module.toggle(['1Vuo']);
 assert.equal(page.run('seen.length'),1);
}
// A press on a dimmed Film page bell reports the reason for the floating hint; a card's bell does not.
{
 const page=load(()=>json({},503));
 await page.run('loadAnticipated()');
 page.run('var seen=[];onAnticipatedFailure((message,ids)=>seen.push(message+"|"+ids.join()))');
 const press=film=>{const node={getAttribute:name=>name==='data-anticipated'?'1Vuo':film?'':null},control={getAttribute:name=>({'aria-disabled':'true','aria-busy':'false',title:'Список «Особо жду» недоступен'})[name],closest:()=>node};page.module.onClick({target:{closest:()=>control},preventDefault(){}});};
 press(false);assert.equal(page.run('seen.length'),0);
 press(true);assert.deepEqual([...page.run('seen')],['Список «Особо жду» недоступен|1Vuo']);
}
// The bell places in app.js.
{
 const ctx=vm.createContext({Date,Intl,Set,Map,URL,console,document:{querySelector:()=>({})}});
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+source+'\n'+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ctx);
 const film={id:'1Vuo',tmdbId:'603',title:'Матрица',original:'The Matrix',year:1999,runtime:136,genres:[],shows:[],directors:[],actors:[],url:'https://letterboxd.com/film/the-matrix/'};
 ctx.film=film;ctx.input={profile:null,films:{}};vm.runInContext('enrichment=input;films=[film]',ctx);
 for(const code of ['card(film)','findsCard({...film,canonicalIdentity:"tmdb:603"})','filmActions(film)'])assert.match(vm.runInContext(code,ctx),/class="anticipated-button"/,code);
 assert.doesNotMatch(vm.runInContext('filmActions(film)',ctx),/anticipated-note|<p /,'the Film page has no date line');
 assert.match(vm.runInContext('filmActions({...film,catalogOnly:true,catalogRoute:true})',ctx),/class="anticipated-button"/,'a catalog Film has the bell too');
 // ADR 0285 amendment 4: the «Программа» card has no bell; the «Особо жду» filter stays.
 Object.assign(ctx,{window:{location:{href:'https://iptv.local/guide'}},show:{start:Date.UTC(2026,11,23,9),end:null,channelId:'c1',channelName:'One',runtime:100,basis:null,matchReason:null},
  data:{state:'ok',filmId:'film:tmdb:603',title:'Матрица',links:{state:'present',tmdbId:'603'},credits:{state:'absent'}}});
 const guide=vm.runInContext('guideCard(data,show,show.start)',ctx);
 assert.doesNotMatch(guide,/anticipated/,'ADR 0285 amendment 4: a show already in the programme needs no bell');
 // The corner shows one badge: my rating, else the forecast with its confidence, else nothing.
 ctx.PersonPage={badgeHTML:({value})=>`<b class="mine">${value}</b>`};
 const forecast={state:'present',value:{predictedRating:3.8,probability4Plus:.55,confidence:'medium'}},base=ctx.data;
 const corner=extra=>{ctx.data2={...base,...extra};return vm.runInContext('guideCard(data2,show,show.start)',ctx);};
 assert.match(corner({prediction:forecast}),/guide-forecast[^>]*aria-label="Прогноз 3,8 из 5, уверенность средняя"/);
 assert.doesNotMatch(corner({prediction:forecast,personal:{state:'present',rating:4}}),/guide-forecast/);
 assert.match(corner({prediction:{state:'present',value:{...forecast.value,stale:true}}}),/ждёт пересчёта/);
 assert.doesNotMatch(corner({}),/guide-mine/);
}
// The guide keeps its filter when a channel is chosen on it; a link from another screen starts without it.
{
 const app=fs.readFileSync('public/app.js','utf8');
 assert.match(app,/searchParams\.get\('anticipated'\)==='1';\n const query=\[channel/);
}
assert.match(fs.readFileSync('public/index.html','utf8'),/anticipated\.js"><\/script>[\s\S]*app\.js/);
console.log('anticipated-ui ok');
