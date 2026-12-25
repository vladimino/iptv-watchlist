// AIR-1073 (ADR 0291 sections 6, 9 and 10, stage 1): the Notification Center UI of public/notifications.js against a mocked `notifications/1` API, and the gate of the
// /notifications document on the built Worker. The DOM behaviour is checked in a browser (Visual QA of the PR); here: what is asked, what is written and what is drawn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';

const context=vm.createContext({URL,URLSearchParams,Intl,Date,console,encodeURIComponent,decodeURIComponent});
vm.runInContext(fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/notifications.js','utf8')+'\n;globalThis.N=Notifications;',context);
const N=context.N,plain=value=>JSON.parse(JSON.stringify(value));
const NOW=Date.parse('2026-12-24T12:00:00.000Z');
const item=(id,extra={})=>({id,filmId:'film:'+id,episodeAt:'2026-12-24T09:00:00.000Z',createdAt:new Date(NOW-(100-id)*60000).toISOString(),readAt:null,
 reasons:[{kind:'find',addedAt:'',addedLater:false,details:{predictedRating:4,confidence:'high'}}],film:{title:'Фильм '+id,titleState:'resolved',originalTitle:'F',year:2024,poster:null},availability:{state:'unknown'},...extra});
const page=(items,{unread=items.length,next=null,latestId=Math.max(0,...items.map(row=>row.id))||null}={})=>({contract:'notifications/1',items,unread,next,latestId});

function api(answers){
 const calls=[];
 const fetch=async(url,options={})=>{
  calls.push([options.method||'GET',url,options.body?JSON.parse(options.body):null]);
  const answer=answers(url,options,calls.length);
  return {status:answer.status??200,ok:(answer.status??200)<300,json:async()=>answer.body};
 };
 return {calls,feed:N.store({fetch,now:()=>NOW})};
}

// ---- feed route answers 404: one read, nothing to show, no write ----
{
 const {calls,feed}=api(()=>({status:404,body:{error:'Not found'}}));
 await feed.load();
 assert.deepEqual([feed.state.status,feed.state.items.length,feed.state.unread],['hidden',0,0]);
 assert.deepEqual(calls.map(call=>call[0]),['GET']);
}
// ---- only 404 hides: every other failure of the first read is shown, never an empty feed ----
for(const [name,fetch] of [
 ['503',async()=>({status:503,ok:false,json:async()=>null})],
 ['500',async()=>({status:500,ok:false,json:async()=>null})],
 ['network',async()=>{throw new TypeError('fetch failed');}],
 ['200 not JSON',async()=>({status:200,ok:true,json:async()=>{throw new SyntaxError('Unexpected token <');}})],
 ['200 other JSON',async()=>({status:200,ok:true,json:async()=>({})})],
]){
 const feed=N.store({fetch});
 assert.equal(feed.state.status,'loading');
 await feed.load();
 assert.equal(feed.state.status,'unavailable',name);
}
// ---- read state changes only on an explicit call; mark all is bounded by the newest seen id; a refused write changes nothing ----
{
 let refuse=false;
 const {calls,feed}=api((url,options)=>{
  if(options.method!=='POST')return url.includes('cursor=')?{body:page([item(1)],{unread:3,latestId:3})}:{body:page([item(3),item(2)],{unread:3,next:'cursor_2'})};
  if(refuse)return {status:503,body:null};
  if(url.endsWith('/read-all'))return {body:{unread:0}};
  const {read}=JSON.parse(options.body);
  return {body:{id:3,readAt:read?'2026-12-24T12:00:00.000Z':null,unread:read?2:3}};
 });
 await feed.load();
 assert.ok(calls.every(call=>call[0]==='GET'),'loading writes nothing');
 await feed.more();
 assert.deepEqual(plain(feed.state.items.map(row=>row.id)),[3,2,1]);
 await feed.load();
 assert.deepEqual(plain(feed.state.items.map(row=>row.id)),[3,2,1],'a refresh keeps the older pages already shown');
 await feed.setRead(3,true);
 assert.deepEqual(calls.at(-1),['POST','/api/notifications/3/read',{read:true}]);
 assert.deepEqual([feed.state.unread,!!feed.state.items[0].readAt],[2,true]);
 refuse=true;
 await feed.setRead(3,false);
 assert.deepEqual([feed.state.unread,!!feed.state.items[0].readAt,!!feed.state.error],[2,true,true]);
 refuse=false;
 await feed.readAll();
 assert.deepEqual(calls.at(-1),['POST','/api/notifications/read-all',{upTo:3}]);
 assert.deepEqual([feed.state.unread,feed.state.items.filter(row=>!row.readAt).length,feed.state.error],[0,0,'']);
}
// ---- the unread view (AIR-1141): read from the server, a read row leaves, older ones refill it, «Все прочитать» empties it, the header list is untouched ----
{
 const rows=Array.from({length:45},(_,n)=>item(45-n));
 const {calls,feed}=api((url,options)=>{
  const unread=()=>rows.filter(row=>!row.readAt);
  if(options.method==='POST'){
   if(url.endsWith('/read-all')){const {upTo}=JSON.parse(options.body);for(const row of rows)if(row.id<=upTo)row.readAt??='x';return {body:{unread:unread().length}};}
   const row=rows.find(found=>url.includes('/'+found.id+'/'));row.readAt=JSON.parse(options.body).read?'x':null;
   return {body:{id:row.id,readAt:row.readAt,unread:unread().length}};
  }
  const query=new URL(url,'https://iptv.test').searchParams,from=Number(query.get('cursor')||100);
  const found=(query.has('unread')?unread():rows).filter(row=>row.id<from);
  return {body:page(found.slice(0,20).map(row=>({...row})),{unread:unread().length,latestId:45,next:found.length>20?String(found[19].id):null})};
 });
 const settle=async()=>{for(let i=0;i<10;i++)await new Promise(resolve=>setImmediate(resolve));};
 const ids=list=>plain(list.map(row=>row.id));
 await feed.load();
 await feed.setUnreadOnly(true);
 assert.deepEqual([calls.at(-1)[1],feed.state.queue.items.length],['/api/notifications?unread=1',20]);
 await feed.setRead(45,true);await settle();
 assert.deepEqual([ids(feed.state.queue.items).includes(45),feed.state.queue.items.length>=20,feed.state.unread],[false,true,44]);
 assert.deepEqual([feed.state.items.length,!!feed.state.items[0].readAt],[20,true],'the header list keeps the row, as read');
 for(const id of ids(feed.state.queue.items)){await feed.setRead(id,true);await settle();}
 assert.deepEqual([ids(feed.state.queue.items),feed.state.unread,feed.state.queue.next],[[5,4,3,2,1],5,null],'never empty while older unread ones exist');
 await feed.setRead(45,false);await settle();
 assert.equal(feed.state.queue.items[0].id,45,'returned to unread, back in its place');
 await feed.readAll(true);await settle();
 assert.deepEqual([feed.state.queue.items.length,feed.state.queue.next,feed.state.unread],[0,null,0]);
 await feed.setUnreadOnly(false);
 assert.deepEqual([feed.state.queue.on,feed.state.items.length],[false,20]);
}
// ---- a mark made here hides the row only from answers requested before it: another device may return it to unread ----
{
 const rows=[item(2),item(1)];
 let held=null,release=null;
 const unread=()=>page(rows.filter(row=>!row.readAt).map(row=>({...row})),{latestId:2});
 const {feed}=api((url,options)=>{
  if(options.method==='POST'){const row=rows.find(found=>url.includes('/'+found.id+'/'));row.readAt='x';return {body:{id:row.id,readAt:row.readAt,unread:1}};}
  // The answer is taken when it is asked for, and delivered when released.
  const answer={body:url.includes('unread=1')?unread():page(rows.map(row=>({...row})))};
  return held&&url.includes('unread=1')?new Promise(resolve=>{release=()=>resolve(answer);}):answer;
 });
 const ids=()=>plain(feed.state.queue.items.map(row=>row.id));
 await feed.setUnreadOnly(true);
 held=true;
 const late=feed.load();
 await feed.setRead(2,true);
 held=false;release();await late;
 assert.deepEqual(ids(),[1],'an answer requested before the mark does not bring the row back');
 await feed.load();
 assert.deepEqual(ids(),[1]);
 rows[0].readAt=null;   // another device
 await feed.load();
 assert.deepEqual(ids(),[2,1],'a later answer is believed');
}
// ---- the two type settings, and no other ----
{
 const {calls,feed}=api((url,options)=>({body:{contract:'notification-settings/1',settings:[{kind:'anticipated',enabled:true},{kind:'find',enabled:options.method!=='POST'}]}}));
 await feed.loadSettings();
 assert.deepEqual(plain(feed.state.settings),{anticipated:true,find:true});
 await feed.setSetting('find',false);
 assert.deepEqual(calls.at(-1),['POST','/api/notification-settings',{kind:'find',enabled:false}]);
 assert.equal(feed.state.settings.find,false);
}
// ---- words and rows ----
{
 assert.equal(N.reasonText({kind:'anticipated'}),'','the label says it');
 assert.equal(N.reasonText({kind:'find',details:{predictedRating:4.5,confidence:'medium'}}),'Прогноз 4.5');
 assert.equal(N.reasonText({kind:'find',details:{predictedRating:4,confidence:'high'}}),'Прогноз 4.0, уверенность высокая');
 // Stage 2 (AIR-1136): role, name and the first known show recorded with the reason.
 const firstShow={startMs:Date.parse('2026-12-27T20:00:00Z'),channelId:'c1',channel:'Канал'};
 assert.equal(N.reasonText({kind:'person',details:{name:'Дени Вильнёв',roles:['director'],firstShow}},NOW),'Режиссёр: Дени Вильнёв · первый показ 27 декабря, 21:00, Канал');
 assert.equal(N.reasonText({kind:'person',details:{name:'Анна',roles:['actor','director']}},NOW),'Режиссёр и актёр: Анна');
 assert.equal(N.reasonText({kind:'person',details:{name:null,roles:['actor']}},NOW),'Актёр: имя неизвестно');
 assert.equal(N.reasonText({kind:'person'},NOW),'');
 assert.equal(N.reasonText({kind:'rare'},NOW),'','a kind without words stays silent');
 assert.equal(N.availabilityText({state:'unknown'},NOW),'Доступность сейчас неизвестна');
 assert.equal(N.availabilityText({state:'unavailable'},NOW),'Сейчас нет известных показов');
 assert.equal(N.availabilityText({state:'soon',nextStartMs:Date.parse('2026-12-25T20:00:00Z')},NOW),'Скоро: 25 декабря, 21:00');
 assert.deepEqual(plain(N.titleOf({titleState:'title_missing',titleFallback:{value:'Alpha'}})),{text:'Alpha',note:'оригинальное название'});
 assert.deepEqual([N.badgeText(3),N.badgeText(120)],['3','99+']);
 const row=N.rowHtml(item(7,{film:{title:'<b>"x"',titleState:'resolved'},reasons:[{kind:'anticipated',addedLater:true}]}),{now:NOW,full:true,home:'/?q=a'});
 assert.match(row,/href="\/film\/film%3A7\?return=%2F%3Fq%3Da"/,'the Film page by film.id, with the way back');
 assert.match(row,/добавлено позже/);
 // AIR-1141: every reason carries the label of its kind, in the header list and on the page; the detail does not repeat it; no bell.
 const three=item(8,{reasons:[{kind:'anticipated'},{kind:'find',details:{predictedRating:4.5}},{kind:'person',details:{name:'Анна',roles:['actor']}},{kind:'rare'}]});
 for(const full of [false,true]){
  const html=N.rowHtml(three,{now:NOW,full});
  assert.deepEqual([...html.matchAll(/class="notify-kind is-(\w+)"><svg[\s\S]*?<\/svg>([^<]+)</g)].map(found=>[found[1],found[2]]),[['anticipated','Особо жду'],['find','Исключительная находка'],['person','Любимая персона']]);
  assert.ok(html.includes('<span class="notify-detail">Прогноз 4.5</span>')&&html.includes('<span class="notify-detail">Актёр: Анна</span>'));
 }
 assert.ok(!row.includes('<b>'),'escaped');
 assert.equal(N.filmHref('tmdb_1'),null);
 assert.match(N.historyHtml([item(7)],{now:NOW}),/<h2 class="notify-day">24 декабря<\/h2>/);
}
// ---- mount over a minimal DOM: the entry and its badge, the history page states, click wiring, the way back, focus ----
function element(attributes={}){
 const children=new Map(),classes=new Set(),listeners={};
 const node={innerHTML:'',textContent:'',hidden:false,title:'',children,appended:[],listeners,
  classList:{add:name=>classes.add(name),remove:name=>classes.delete(name),contains:name=>classes.has(name)},
  setAttribute(name,value){attributes[name]=String(value);},getAttribute:name=>attributes[name]??null,hasAttribute:name=>name in attributes,
  addEventListener(type,listener){(listeners[type]??=[]).push(listener);},appendChild(child){node.appended.push(child);},
  querySelector(selector){if(!children.has(selector))children.set(selector,element());return children.get(selector);},
  contains:other=>other===node,focus(){node.doc.activeElement=node;},closest:()=>null,scrollIntoView(){}};
 return node;
}
async function mounted(href,answer,{history=false}={}){
 const calls=[],listeners={},byId=new Map(),masthead=element();
 const doc={activeElement:null,hidden:false,querySelector:selector=>selector==='.masthead'?masthead:null,
  getElementById:id=>{if(!history)return null;if(!byId.has(id)){const node=element();node.doc=doc;byId.set(id,node);}return byId.get(id);},
  createElement:()=>{const host=element();host.doc=doc;for(const name of ['.notify-button','.notify-panel','.notify-badge']){const child=element();child.doc=doc;host.children.set(name,child);}return host;},
  addEventListener(type,listener){(listeners[type]??=[]).push(listener);}};
 const fetch=async(url,options={})=>{calls.push([options.method||'GET',url,options.body?JSON.parse(options.body):null]);const {status=200,body}=answer(url,options);return {status,ok:status<300,json:async()=>body};};
 const feed=N.store({fetch,now:()=>NOW});
 N.mount(doc,{location:{href,hash:''},addEventListener(){}},feed);
 const settle=async()=>{for(let i=0;i<10;i++)await new Promise(resolve=>setImmediate(resolve));};
 // A press on the element carrying these attributes.
 const press=async(attributes,extra={})=>{
  const target=element(attributes);target.closest=selector=>Object.keys(attributes).some(name=>selector.includes('['+name+']'))?target:null;
  for(const listener of listeners.click)listener({target,composedPath:()=>[masthead.appended[0]],...extra});
  await settle();
 };
 await settle();
 const host=masthead.appended[0],part=name=>host.children.get(name);
 return {calls,doc,masthead,host,part,press,settle,feed,byId,open:async()=>{for(const listener of part('.notify-button').listeners.click)listener();await settle();}};
}
const settingsBody={contract:'notification-settings/1',settings:[{kind:'anticipated',enabled:true},{kind:'find',enabled:true}]};
{
 const off=await mounted('https://iptv.test/',()=>({status:404,body:null}));
 assert.deepEqual([off.masthead.appended.length,off.masthead.classList.contains('has-notify')],[0,false],'no feed route: no entry at all');

 let unread=2;
 const ui=await mounted('https://iptv.test/guide?channel=one',(url,options)=>{
  if(options.method!=='POST')return {body:page([item(2),item(1)],{unread})};
  if(url.endsWith('/read-all'))return {body:{unread:unread=0}};
  return {body:{id:2,readAt:'2026-12-24T12:00:00.000Z',unread:unread=1}};
 });
 assert.deepEqual([ui.part('.notify-badge').textContent,ui.part('.notify-badge').hidden,ui.masthead.classList.contains('has-notify')],['2',false,true]);
 assert.equal(ui.part('.notify-button').getAttribute('aria-label'),'Уведомления, непрочитанных: 2');
 await ui.open();
 const html=ui.part('.notify-panel').innerHTML,back='return='+encodeURIComponent('/guide?channel=one');
 assert.ok(html.includes('/film/film%3A2?'+back)&&html.includes('/notifications?'+back),'links of the «Программа» screen lead back to it');
 assert.ok(ui.calls.every(call=>call[0]==='GET'),'opening writes nothing');
 await ui.press({'data-notify-read':'2','data-read':'true'});
 assert.deepEqual([ui.calls.at(-1),ui.part('.notify-badge').textContent],[['POST','/api/notifications/2/read',{read:true}],'1']);
 await ui.press({'data-notify-all':''});
 assert.deepEqual([ui.calls.at(-1),ui.part('.notify-badge').hidden],[['POST','/api/notifications/read-all',{upTo:2}],true]);
 assert.match(ui.part('.notify-panel').innerHTML,/data-notify-all aria-disabled="true"/,'stays focusable');
 assert.ok(!/data-notify-all disabled/.test(ui.part('.notify-panel').innerHTML));
 const sent=ui.calls.length;
 await ui.press({'data-notify-all':'','aria-disabled':'true'});
 assert.equal(ui.calls.length,sent,'nothing left to read, nothing sent');

 // The history page: a failed first read is shown with a retry, which recovers.
 let fail=true;
 const history=await mounted('https://iptv.test/notifications',url=>url.startsWith('/api/notification-settings')?{body:settingsBody}:fail?{status:500,body:null}:{body:page([item(1)])},{history:true});
 const list=history.byId.get('notify-feed');
 assert.match(list.innerHTML,/сейчас недоступны[\s\S]*data-notify-retry/);
 assert.equal(history.part('.notify-button').getAttribute('aria-label'),'Уведомления');
 fail=false;
 await history.press({'data-notify-retry':''});
 assert.match(list.innerHTML,/film%3A1/);
 // AIR-1136: the server lists `person` once the stage 2 table exists, and only then is «Любимые персоны» drawn.
 const queued=await mounted('https://iptv.test/notifications?show=unread',url=>url.startsWith('/api/notification-settings')?{body:settingsBody}:{body:page([])},{history:true});
 assert.equal(queued.calls.filter(call=>call[1]==='/api/notifications?unread=1').length,1,'the choice survives a reload through the address, read once');
 assert.match(queued.byId.get('notify-feed').innerHTML,/Непрочитанных уведомлений нет\./);
 assert.equal(queued.byId.get('notify-view-unread').getAttribute('aria-pressed'),'true');
 assert.equal(history.byId.get('notify-view-all').getAttribute('aria-pressed'),'true','«Все» by default');
 await history.press({'data-notify-view':'unread'});
 assert.equal(history.calls.at(-1)[1],'/api/notifications?unread=1');
 const stage2=await mounted('https://iptv.test/notifications',url=>url.startsWith('/api/notification-settings')?{body:{...settingsBody,settings:[...settingsBody.settings,{kind:'person',enabled:true}]}}:{body:page([item(1)])},{history:true});
 assert.deepEqual([...stage2.byId.get('notify-settings').innerHTML.matchAll(/data-notify-kind="(\w+)"/g)].map(found=>found[1]),['anticipated','find','person']);
 assert.match(stage2.byId.get('notify-settings').innerHTML,/Любимые персоны/);
 assert.ok(!history.byId.get('notify-settings').innerHTML.includes('Любимые персоны'),'not listed by the server, not drawn');
 assert.equal(history.byId.get('notify-read-all').getAttribute('aria-disabled'),'false');
 const gone=await mounted('https://iptv.test/notifications',()=>({status:404,body:null}),{history:true});
 assert.ok(!gone.byId.get('notify-feed').innerHTML.includes('Загружаем'),'a feed route gone under an open page does not load for ever');
}
// ---- the page: the bell is not this entry, and the history document is served whatever the retired binding holds ----
{
 const source=fs.readFileSync('public/notifications.js','utf8'),index=fs.readFileSync('public/index.html','utf8');
 assert.ok(!source.includes('person-subscriptions'),'the feed shows Person reasons; the bell is person-bell.js');
 assert.ok(!index.includes('class="notify'),'no static control: it is drawn only after the feed answers');
 const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
 const open=async(route,flag)=>worker.fetch(new Request('https://iptv.test'+route),flag===undefined?{}:{NOTIFICATIONS:flag},{waitUntil(){}});
 for(const flag of [undefined,'off','ON','on']){
  const served=await open('/notifications',flag);
  assert.deepEqual([served.status,served.headers.get('Content-Type')],[200,'text/html; charset=utf-8'],String(flag));
  assert.match(await served.text(),/notifications\.js"><\/script>/);
 }
 for(const asset of ['/notifications.js','/notifications.css'])assert.equal((await open(asset)).status,200,asset);
}
console.log('notification ui: ok');
