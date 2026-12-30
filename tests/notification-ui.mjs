// AIR-1073 (ADR 0291 sections 6, 9 and 10, stage 1): the Notification Center UI of public/notifications.js against a mocked `notifications/1` API, and the gate of the
// /notifications document on the built Worker. The DOM behaviour is checked in a browser (Visual QA of the PR); here: what is asked, what is written and what is drawn.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';

const context=vm.createContext({URL,URLSearchParams,Intl,Date,console,encodeURIComponent,decodeURIComponent});
vm.runInContext(fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/rare-comet.js','utf8')+fs.readFileSync('public/notifications.js','utf8')+'\n;globalThis.N=Notifications;',context);
const N=context.N,plain=value=>JSON.parse(JSON.stringify(value));
const NOW=Date.parse('2026-12-24T12:00:00.000Z');
const EVA={id:'person:tmdb_actor/1',name:'Ева Грин'};
const item=(id,extra={})=>({id,filmId:'film:'+id,createdAt:new Date(NOW-(100-id)*60000).toISOString(),readAt:null,film:{title:'Фильм '+id,titleState:'resolved',originalTitle:'F',year:2024,poster:null},
 also:[],find:null,addedLater:false,showing:{state:'none',startMs:null,channel:null},...extra});

// A server of `notifications/2` over rows {id,group,readAt}: the groups by their newest row, `preview` rows each, 20 per group page.
const typeOfRow=row=>row.group.startsWith('person:')?'person':row.group;
function server(rows,{groupPage=10}={}){
 const calls=[];
 const api=(url,options)=>{
  const unreadRows=()=>rows.filter(row=>!row.readAt),head=()=>({contract:'notifications/2',unread:unreadRows().length,total:rows.length,latestId:Math.max(0,...rows.map(row=>row.id))||null,
   types:Object.fromEntries(['person','anticipated','find'].map(type=>{const own=rows.filter(row=>typeOfRow(row)===type);return [type,{total:own.length,unread:own.filter(row=>!row.readAt).length}];}))});
  if(options.method==='POST'){
   const body=JSON.parse(options.body);
   if(url.endsWith('/read-all')){for(const row of rows)if(row.id<=body.upTo&&(!body.group||row.group===body.group)&&(!body.type||typeOfRow(row)===body.type))row.readAt??='x';return {body:{unread:unreadRows().length}};}
   const row=rows.find(found=>url.includes('/'+found.id+'/'));row.readAt=body.read?'x':null;
   return {body:{id:row.id,readAt:row.readAt,unread:unreadRows().length,...(row.expired?{visible:false}:{})}};
  }
  const query=new URL(url,'https://iptv.test').searchParams,upTo=Number(query.get('upTo')||1e9),view=(query.has('unread')?unreadRows():rows).filter(row=>row.id<=upTo&&(!query.get('type')||typeOfRow(row)===query.get('type'))).sort((a,b)=>b.id-a.id),brief=query.has('brief');
  const itemsOf=key=>view.filter(row=>row.group===key);
  const card=row=>item(row.id,{readAt:row.readAt,...(row.showing?{showing:row.showing}:{})});
  if(query.has('group')){
   const found=itemsOf(query.get('group')).filter(row=>row.id<Number(query.get('cursor')||1e9));
   return {body:{...head(),group:query.get('group'),items:found.slice(0,20).map(card),next:found.length>20?String(found[19].id):null}};
  }
  const keys=[...new Set(view.map(row=>row.group))],from=Number(query.get('cursor')||0),shown=keys.slice(from,from+(brief?5:groupPage));
  return {body:{...head(),nextGroups:from+shown.length<keys.length?String(from+shown.length):null,groups:shown.map(key=>{
   const own=itemsOf(key),preview=own.slice(0,brief?2:3),kind=key.startsWith('person:')?'person':key;
   return {key,kind,person:kind==='person'?EVA:null,count:own.length,unread:own.filter(row=>!row.readAt).length,latestAt:card(own[0]).createdAt,items:preview.map(card),next:own.length>preview.length?String(preview.at(-1).id):null};
  })}};
 };
 const fetch=async(url,options={})=>{calls.push([options.method||'GET',url,options.body?JSON.parse(options.body):null]);const answer=api(url,options);return {status:200,ok:true,json:async()=>plain(answer.body)};};
 return {calls,api,fetch,feed:N.store({fetch,now:()=>NOW})};
}
const settle=async()=>{for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};
const ids=group=>plain(group.items.map(row=>row.id));

// ---- rare guest words (ADR 0322): days only between two known ends with every day between them covered; a first known airing is not «never» ----
{
 const group={key:'rare',kind:'rare'},text=rare=>N.rowHtml(item(1,{rare}),group,{now:NOW});
 assert.match(text({kind:'rare',startDay:'2027-03-01',previousDay:'2027-01-30',coveredDays:29}),/снова в программе после 29 дней/);
 assert.match(text({kind:'rare',startDay:'2027-03-01',previousDay:'2027-01-30',coveredDays:20}),/снова в программе после перерыва/);
 assert.match(text({kind:'rare',startDay:'2027-03-01',previousDay:null,coveredDays:null}),/первый известный показ/);
}

// ---- feed route answers 404: one read, nothing to show, no write ----
{
 const calls=[];
 const feed=N.store({fetch:async(url,options={})=>{calls.push(options.method||'GET');return {status:404,ok:false,json:async()=>null};}});
 await feed.load();
 assert.deepEqual([feed.state.status,feed.state.menu.length,feed.state.unread],['hidden',0,0]);
 assert.deepEqual(calls,['GET']);
}
// ---- only 404 hides: every other failure of the first read is shown, never an empty feed ----
for(const [name,fetch] of [
 ['503',async()=>({status:503,ok:false,json:async()=>null})],
 ['network',async()=>{throw new TypeError('fetch failed');}],
 ['200 not JSON',async()=>({status:200,ok:true,json:async()=>{throw new SyntaxError('Unexpected token <');}})],
 ['200 other JSON',async()=>({status:200,ok:true,json:async()=>({contract:'notifications/1',items:[]})})],
]){
 const feed=N.store({fetch});
 assert.equal(feed.state.status,'loading');
 await feed.load();
 assert.equal(feed.state.status,'unavailable',name);
}
// ---- the grouped unread view: a read row leaves, the group stays filled and reachable to its end, counts follow ----
{
 const rows=Array.from({length:30},(_,n)=>({id:n+1,group:n<5?'find':EVA.id,readAt:null}));
 const {calls,feed}=server(rows);
 await feed.load();await feed.openView(true);await settle();
 assert.ok(calls.every(call=>call[0]==='GET'),'loading writes nothing');
 const view=feed.state.view;
 assert.deepEqual(plain(view.groups.map(group=>[group.key,group.count,group.items.length])),[[EVA.id,25,3],['find',5,3]]);
 for(const id of [30,29,28]){await feed.setRead(id,true);await settle();}
 const [eva]=view.groups;
 assert.deepEqual([eva.count,eva.unread,eva.items.length>0,feed.state.unread],[22,22,true,27],'emptied preview refills from the group page');
 while(eva.next){await feed.moreGroup(EVA.id);}
 assert.deepEqual(ids(eva),Array.from({length:22},(_,n)=>27-n),'every row of the group is reachable');
 // One group only, bounded by the newest notification the view has seen.
 rows.push({id:31,group:'find',readAt:null});   // arrives after the view was read
 await feed.readAll(view.latestId,'find');await settle();
 assert.deepEqual(calls.find(call=>call[1].endsWith('read-all'))[2],{upTo:30,group:'find'});
 assert.equal(rows.at(-1).readAt,null,'created after the view was loaded: stays unread');
 await feed.readAll(31);await settle();
 assert.deepEqual([view.groups.length,feed.state.unread,feed.state.menu.length],[0,0,0]);
}
// ---- all view: a mark keeps the row, undo returns it; more groups load on request; a focus never reloads the list, newer ones are offered (AIR-1251) ----
{
 const rows=Array.from({length:12},(_,n)=>({id:n+1,group:'person:'+n,readAt:null}));
 rows.push(...Array.from({length:6},(_,n)=>({id:100+n,group:'find',readAt:null})));
 const {calls,feed}=server(rows);
 await feed.load();await feed.openView(false);await settle();
 const view=feed.state.view;
 assert.deepEqual([view.groups.length,!!view.nextGroups,calls.some(call=>call[1]==='/api/notifications?brief=1&unread=1')],[10,true,true]);
 await feed.moreGroups();
 assert.deepEqual([view.groups.length,view.nextGroups],[13,null]);
 await feed.moreGroup('find');
 assert.equal(view.groups[0].items.length,6);
 await feed.load();await settle();
 assert.deepEqual([view.groups[0].items.length,feed.hasNewer()],[6,false],'nothing new: opened rows stay');
 await feed.setRead(105,true);
 assert.deepEqual([view.groups[0].count,view.groups[0].unread,!!view.groups[0].items[0].readAt],[6,5,true]);
 await feed.setRead(105,false);
 assert.deepEqual([view.groups[0].unread,view.groups[0].items[0].readAt],[6,null]);
 // A newer notification and a mark made elsewhere, then what a tab switch or focus does: the header is read, the list is not touched.
 rows.push({id:200,group:'person:3',readAt:null});rows.find(row=>row.id===105).readAt='x';
 const before=JSON.stringify(view.groups),sent=calls.length;
 await feed.load();await settle();
 assert.deepEqual(calls.slice(sent).map(call=>call[1]),['/api/notifications?brief=1&unread=1']);
 assert.deepEqual([JSON.stringify(view.groups)===before,feed.state.unread,feed.hasNewer()],[true,18,true],'counters move, the list does not');
 await feed.refresh();await settle();
 assert.deepEqual([view.groups[0].key,view.groups.length,feed.hasNewer()],['person:3',10,false],'the explicit refresh reads the view again');
}
// ---- a row whose 14 days are over leaves the «Все» view once it is read (AIR-1150) ----
{
 const rows=[{id:2,group:'anticipated',readAt:null},{id:1,group:'anticipated',readAt:null,expired:true}];
 const {feed}=server(rows);
 await feed.load();await feed.openView(false);await settle();
 await feed.setRead(1,true);
 const [group]=feed.state.view.groups;
 assert.deepEqual([ids(group),group.count,group.unread,feed.state.view.unread],[[2],1,1,1]);
}
// ---- a group mark and "mark all" change the shown rows in place: nothing moves, loaded pages stay (AIR-1251) ----
for(const unreadOnly of [false,true]){
 const rows=Array.from({length:30},(_,n)=>({id:n+1,group:'person:'+(n%12),readAt:null}));
 rows.push(...Array.from({length:30},(_,n)=>({id:100+n,group:'find',readAt:null})));
 const {calls,feed}=server(rows);
 await feed.load();await feed.openView(unreadOnly);await settle();
 const view=feed.state.view;
 await feed.moreGroups();await feed.moreGroup('find');
 const order=()=>plain(view.groups.map(group=>group.key)),shownRows=()=>view.groups.map(group=>group.items.length);
 const keys=order(),held=shownRows();
 assert.deepEqual([keys.length,held[0]],[13,23]);
 const reads=()=>calls.filter(call=>call[0]==='GET'&&!call[1].includes('brief=1')).length,sent=reads();
 await feed.readAll(view.latestId,keys[2]);await settle();
 assert.deepEqual(order(),unreadOnly?keys.filter(key=>key!==keys[2]):keys,'the other groups keep their places');
 assert.equal(view.groups[0].items.length,23,'the loaded pages stay');
 assert.equal(view.unread,60-rows.filter(row=>row.readAt).length);
 assert.equal(reads(),sent,'the view is not read again');
 await feed.readAll(view.latestId);await settle();
 assert.deepEqual([view.unread,view.groups.length,view.groups.every(group=>!group.unread&&group.items.every(row=>row.readAt))],[0,unreadOnly?0:13,true]);
 assert.equal(reads(),sent);
}
// ---- the count asked for is what gets marked, although a notification arrived before a later page of groups was loaded ----
{
 const rows=Array.from({length:12},(_,n)=>({id:n+1,group:'person:'+n,readAt:null}));
 const {feed}=server(rows);
 await feed.load();await feed.openView(true);await settle();
 const view=feed.state.view;
 rows.push({id:13,group:'person:0',readAt:null});   // arrives in a group of the second page
 await feed.moreGroups();
 const late=view.groups.find(group=>group.key==='person:0');
 assert.deepEqual([late.count,late.unread,view.unread],[1,1,12]);
 await feed.readAll(view.latestId,'person:0');await settle();
 assert.deepEqual(rows.filter(row=>row.readAt).map(row=>row.id),[1]);
}
// ---- a refused write changes nothing and says so ----
{
 const {api}=server([{id:1,group:'find',readAt:null}]);
 const feed=N.store({fetch:async(url,options={})=>options.method==='POST'?{status:503,ok:false,json:async()=>null}:{status:200,ok:true,json:async()=>api(url,options).body}});
 await feed.load();await feed.openView(true);await settle();
 await feed.setRead(1,true);
 assert.deepEqual([feed.state.unread,feed.state.view.groups[0].items.length,!!feed.state.error],[1,1,true]);
}
// ---- words, groups and rows ----
{
 const at=Date.parse('2026-12-24T20:00:00Z');
 assert.equal(N.showText({state:'recording',startMs:at,channel:'Канал'},NOW),'Запись есть: 24 дек, 21:00 · Канал');
 assert.equal(N.showText({state:'soon',startMs:at,channel:'Канал'},NOW),'Скоро: 24 дек, 21:00 · Канал');
 assert.equal(N.showText({state:'later',startMs:at,channel:null},NOW),'В программе: 24 дек, 21:00');
 assert.equal(N.showText({state:'none'},NOW),'Сейчас нет известных показов');
 assert.equal(N.showText({state:'unknown'},NOW),'Показы сейчас неизвестны');
 // «added» in Europe/Madrid: today, yesterday, a date, another year.
 assert.deepEqual(['2026-12-24T09:12:00Z','2026-12-23T21:40:00Z','2026-12-22T23:30:00Z','2026-12-20T05:00:00Z','2025-12-20T05:00:00Z'].map(iso=>N.addedText(iso,NOW)),
  ['сегодня, 10:12','вчера, 22:40','вчера, 00:30','20 дек, 06:00','20 дек 2025, 06:00']);
 assert.deepEqual([1,2,5,11,21,22].map(N.notificationsText),['1 уведомление','2 уведомления','5 уведомлений','11 уведомлений','21 уведомление','22 уведомления']);
 assert.deepEqual([1,2,5,11,31].map(N.unreadText),['1 непрочитанное','2 непрочитанных','5 непрочитанных','11 непрочитанных','31 непрочитанное']);
 assert.equal(N.markedText(1),'1 уведомление будет помечено прочитанным.');
 assert.equal(N.markedText(137),'137 уведомлений будут помечены прочитанными.');
 assert.deepEqual(plain(N.titleOf({titleState:'title_missing',titleFallback:{value:'Alpha'}})),{text:'Alpha',note:'оригинальное название'});
 assert.deepEqual([N.badgeText(3),N.badgeText(120),N.filmHref('tmdb_1')],['3','99+',null]);

 const group={key:EVA.id,kind:'person',person:EVA,count:12,unread:12,items:[item(7,{film:{title:'<b>"x"',titleState:'resolved',year:2007},addedLater:true,also:[{kind:'find'}],find:{predictedRating:4.5}})],next:'c'};
 const html=N.groupHtml(group,{now:NOW,home:'/?q=a',unreadView:true});
 assert.match(html,/<a href="\/person\/person%3Atmdb_actor%2F1">Ева Грин<\/a>/);
 assert.match(html,/Любимая персона · 12 непрочитанных</);
 assert.match(html,/Пометить группу прочитанной/);
 assert.match(html,/осталось 11/);
 assert.match(html,/href="\/film\/7\?return=%2F%3Fq%3Da"/,'the Film page by film.id, with the way back');
 assert.match(html,/также: исключительная находка \(прогноз 4\.5\) · <em>причина добавлена позже<\/em>/);
 assert.match(html,/<span>добавлено<\/span>/);
 assert.ok(!html.includes('<b>')&&!/Актёр|Актриса|Режиссёр/.test(html),'escaped; no role is named');
 const all=N.groupHtml({...group,person:null,key:'anticipated',kind:'anticipated',count:3,unread:0,next:null},{now:NOW});
 assert.match(all,/Особо жду[\s\S]*>3 уведомления<[\s\S]*aria-disabled="true"/);
 assert.ok(all.includes('M6 16V11a6'),'the bell of «Особо жду»');
 const find=N.groupHtml({key:'find',kind:'find',person:null,count:2,unread:1,items:[item(2,{find:{predictedRating:4,confidence:'high'},also:[{kind:'person',person:EVA}]})],next:null},{now:NOW});
 assert.match(find,/прогноз 4\.0, уверенность высокая · также: <a href="\/person\/[^"]+">Ева Грин<\/a>/);
 assert.match(find,/2 уведомления · 1 непрочитанное/);
 const menu=N.menuHtml([{...group,latestAt:'2026-12-24T09:12:00Z'}],{now:NOW,history:'/notifications?show=unread'});
 assert.match(menu,/последнее: сегодня, 10:12/);
 assert.match(menu,/notify-menu-count[^>]*>12</);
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
async function mounted(href,answer,{history=false,navigation='navigate',storage=new Map()}={}){
 const calls=[],listeners={},byId=new Map(),masthead=element(),dialogs=[];
 const doc={activeElement:null,hidden:false,querySelector:selector=>selector==='.masthead'?masthead:null,
  body:{appendChild(node){dialogs.push(node);}},
  getElementById:id=>{if(!history)return null;if(!byId.has(id)){const node=element();node.doc=doc;byId.set(id,node);}return byId.get(id);},
  createElement:tag=>{
   const node=element();node.doc=doc;
   if(tag==='dialog'){node.showModal=()=>{node.shown=true;};node.remove=()=>{node.shown=false;};node.close=()=>{for(const listener of node.listeners.close)listener();};return node;}
   for(const name of ['.notify-button','.notify-panel','.notify-badge']){const child=element();child.doc=doc;node.children.set(name,child);}
   return node;
  },
  addEventListener(type,listener){(listeners[type]??=[]).push(listener);}};
 const fetch=async(url,options={})=>{calls.push([options.method||'GET',url,options.body?JSON.parse(options.body):null]);const {status=200,body}=answer(url,options);return {status,ok:status<300,json:async()=>plain(body)};};
 const feed=N.store({fetch,now:()=>NOW});
 const windowListeners={},scrolls=[];
 const win={location:{href,hash:''},scrollY:640,scrollTo:(x,y)=>scrolls.push(y),history:{replaceState(){}},performance:{getEntriesByType:()=>[{type:navigation}]},
  sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
  addEventListener(type,listener){(windowListeners[type]??=[]).push(listener);}};
 N.mount(doc,win,feed);
 const fire=async type=>{for(const listener of windowListeners[type]||[])listener({});await settle();};
 // A press on the element carrying these attributes.
 const press=async attributes=>{
  const target=element(attributes);target.doc=doc;target.closest=selector=>Object.keys(attributes).some(name=>selector.includes('['+name+']'))?target:null;
  for(const listener of listeners.click)listener({target,composedPath:()=>[masthead.appended[0]]});
  await settle();
 };
 // The answer given in the open confirmation dialog.
 const choose=async name=>{const node=dialogs.at(-1),target={closest:selector=>selector==='['+name+']'?target:null};for(const listener of node.listeners.click)listener({target});await settle();};
 await settle();
 const host=masthead.appended[0],part=name=>host.children.get(name);
 return {calls,doc,masthead,host,part,press,choose,dialogs,feed,byId,fire,scrolls,storage,win,open:async()=>{for(const listener of part('.notify-button').listeners.click)listener();await settle();}};
}
const settingsBody={contract:'notification-settings/1',settings:[{kind:'anticipated',enabled:true},{kind:'find',enabled:true}]};
{
 const off=await mounted('https://iptv.test/',()=>({status:404,body:null}));
 assert.deepEqual([off.masthead.appended.length,off.masthead.classList.contains('has-notify')],[0,false],'no feed route: no entry at all');

 const rows=[{id:1,group:'find',readAt:null},{id:2,group:EVA.id,readAt:null}];
 const ui=await mounted('https://iptv.test/guide?channel=one',server(rows).api);
 assert.deepEqual([ui.part('.notify-badge').textContent,ui.part('.notify-badge').hidden,ui.masthead.classList.contains('has-notify')],['2',false,true]);
 assert.equal(ui.part('.notify-button').getAttribute('aria-label'),'Уведомления, непрочитанных: 2');
 await ui.open();
 const html=ui.part('.notify-panel').innerHTML,back='return='+encodeURIComponent('/guide?channel=one');
 assert.match(html,/Уведомления · 2/);
 assert.match(html,/Ева Грин[\s\S]*Фильм 2[\s\S]*Исключительные находки/);
 assert.ok(html.includes('/notifications?show=unread&'+back)||html.includes('/notifications?show=unread&amp;'+back),'links of the «Программа» screen lead back to it');
 assert.ok(ui.calls.every(call=>call[0]==='GET'),'opening writes nothing');
 // Mark all asks first; «Отмена» writes nothing.
 await ui.press({'data-notify-all':''});
 assert.match(ui.dialogs.at(-1).innerHTML,/2 уведомления будут помечены прочитанными\. Отменить это действие нельзя\./);
 assert.match(ui.dialogs.at(-1).innerHTML,/data-notify-cancel autofocus/);
 await ui.choose('data-notify-cancel');
 assert.ok(ui.calls.every(call=>call[0]==='GET'));
 await ui.press({'data-notify-all':''});
 await ui.choose('data-notify-confirm');
 assert.deepEqual([ui.calls.find(call=>call[0]==='POST'),ui.part('.notify-badge').hidden],[['POST','/api/notifications/read-all',{upTo:2}],true]);
 assert.match(ui.part('.notify-panel').innerHTML,/data-notify-all aria-disabled="true"[\s\S]*/,'stays focusable');
 assert.match(ui.part('.notify-panel').innerHTML,/Непрочитанных уведомлений нет\./);
 const sent=ui.calls.length;
 await ui.press({'data-notify-all':'','aria-disabled':'true'});
 assert.equal(ui.calls.length,sent,'nothing left to read, nothing sent');

 // The history page: a failed first read is shown with a retry, which recovers; counters on both tabs.
 let fail=true;
 const store=server([{id:1,group:'find',readAt:null},{id:2,group:EVA.id,readAt:'x'}]);
 const history=await mounted('https://iptv.test/notifications',(url,options)=>url.startsWith('/api/notification-settings')?{body:settingsBody}:fail?{status:500,body:null}:store.api(url,options),{history:true});
 const list=history.byId.get('notify-feed');
 assert.match(list.innerHTML,/сейчас недоступны[\s\S]*data-notify-retry/);
 fail=false;
 await history.press({'data-notify-retry':''});
 assert.match(list.innerHTML,/href="\/film\/1["?]/);
 assert.deepEqual([history.byId.get('notify-count-all').textContent,history.byId.get('notify-count-unread').textContent],['2','1']);
 assert.equal(history.byId.get('notify-view-all').getAttribute('aria-pressed'),'true','«Все» by default');
 // A group mark asks with the group's own count and sends the view's bound.
 await history.press({'data-notify-group-read':'find'});
 assert.match(history.dialogs.at(-1).innerHTML,/Пометить находки прочитанными\?[\s\S]*1 уведомление будет помечено прочитанным/);
 await history.choose('data-notify-confirm');
 assert.deepEqual(history.calls.find(call=>call[0]==='POST'),['POST','/api/notifications/read-all',{upTo:2,group:'find'}]);
 await history.press({'data-notify-view':'unread'});
 assert.ok(history.calls.some(call=>call[1]==='/api/notifications?unread=1'));

 const queued=await mounted('https://iptv.test/notifications?show=unread',url=>url.startsWith('/api/notification-settings')?{body:settingsBody}:server([]).api(url,{}),{history:true});
 assert.equal(queued.calls.filter(call=>call[1]==='/api/notifications?unread=1').length,1,'the choice survives a reload through the address, read once');
 assert.match(queued.byId.get('notify-feed').innerHTML,/Непрочитанных уведомлений нет\./);
 assert.equal(queued.byId.get('notify-view-unread').getAttribute('aria-pressed'),'true');
 // AIR-1188: the type settings are on «Настройки»; this page only links there and never reads them.
 assert.ok(!history.calls.some(call=>String(call[1]).startsWith('/api/notification-settings')));
 // AIR-1251: one settings link at the top, no block at the bottom, and the site footer the admin pages use.
 const page=fs.readFileSync('public/notifications.html','utf8');
 assert.deepEqual(page.match(/href="[^"]*settings[^"]*"/g),['href="/admin/settings"']);
 assert.ok(!page.includes('Что присылать'));
 assert.match(page,/<body class="admin-page">[\s\S]*<main class="admin-shell">[\s\S]*<script src="\/status-footer\.js">/);
 const gone=await mounted('https://iptv.test/notifications',()=>({status:404,body:null}),{history:true});
 assert.ok(!gone.byId.get('notify-feed').innerHTML.includes('Загружаем'),'a feed route gone under an open page does not load for ever');
}
// ---- Back to the history page restores the loaded groups and the scroll position without reading the view; a reload reads it (AIR-1251) ----
{
 const rows=Array.from({length:30},(_,n)=>({id:n+1,group:n<20?'find':EVA.id,readAt:null}));
 const {api}=server(rows),storage=new Map(),url='https://iptv.test/notifications?show=unread';
 const viewReads=ui=>ui.calls.filter(call=>!call[1].includes('brief=1')).length;
 const first=await mounted(url,api,{history:true,storage});
 await first.press({'data-notify-group-more':'find'});
 const html=first.byId.get('notify-feed').innerHTML;
 await first.fire('focus');
 assert.equal(first.byId.get('notify-feed').innerHTML,html,'a focus changes nothing in the list');
 await first.fire('pagehide');
 rows.push({id:31,group:EVA.id,readAt:null});
 const back=await mounted(url,api,{history:true,storage,navigation:'back_forward'});
 assert.deepEqual([viewReads(back),back.byId.get('notify-feed').innerHTML,back.scrolls[0],back.win.history.scrollRestoration],[0,html,640,'manual']);
 assert.match(back.byId.get('notify-fresh').innerHTML,/data-notify-refresh/,'what arrived meanwhile is offered, not inserted');
 await back.press({'data-notify-refresh':''});
 assert.deepEqual([viewReads(back),back.byId.get('notify-fresh').innerHTML],[1,'']);
 for(const options of [{navigation:'reload',storage},{navigation:'back_forward',storage:new Map()}])
  assert.equal(viewReads(await mounted(url,api,{history:true,...options})),1);
}
// ---- the type filter (AIR-1251): kept in the address, counted, and «Пометить все прочитанными» covers only it ----
{
 const rows=[{id:1,group:'find',readAt:null},{id:2,group:'anticipated',readAt:null},{id:3,group:'find',readAt:null},{id:4,group:EVA.id,readAt:'x'}];
 const {api}=server(rows),storage=new Map();
 const ui=await mounted('https://iptv.test/notifications?type=find',api,{history:true,storage});
 assert.ok(ui.calls.some(call=>call[1]==='/api/notifications?type=find'));
 const count=name=>ui.byId.get('notify-type-count-'+name).textContent;
 assert.deepEqual(['all','person','anticipated','find'].map(count),['4','1','1','2']);
 assert.deepEqual([ui.byId.get('notify-count-all').textContent,ui.byId.get('notify-count-unread').textContent],['2','2']);
 assert.equal(ui.byId.get('notify-type-find').getAttribute('aria-pressed'),'true');
 await ui.press({'data-notify-all':'',id:'notify-read-all'});
 assert.match(ui.dialogs.at(-1).innerHTML,/фильтре «Исключительные находки»[\s\S]*2 уведомления будут помечены[\s\S]*Остальные типы не изменятся/);
 await ui.choose('data-notify-confirm');
 assert.deepEqual(ui.calls.find(call=>call[0]==='POST'),['POST','/api/notifications/read-all',{upTo:4,type:'find'}]);
 assert.equal(rows[1].readAt,null,'another type stays unread');
 await ui.press({'data-notify-view':'unread'});
 assert.ok(ui.calls.some(call=>call[1]==='/api/notifications?unread=1&type=find'),'the view switch keeps the type');
 await ui.press({'data-notify-type':'anticipated'});
 await ui.fire('pagehide');
 const back=await mounted('https://iptv.test/notifications?show=unread&type=anticipated',api,{history:true,storage,navigation:'back_forward'});
 assert.ok(back.calls.every(call=>call[1].includes('brief=1')),'Back restores the filtered view');
 assert.match(back.byId.get('notify-feed').innerHTML,/Фильм 2/);
}
// ---- the events feed beside the list: the built script draws every event type with public/app.js's renderer (AIR-1251) ----
{
 const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
 const script=await (await worker.fetch(new Request('https://iptv.test/events-feed.js'),{},{waitUntil(){}})).text();
 // The build takes the renderer by name with what it names; a call it missed would only fail on the event that reaches it.
 const app=fs.readFileSync('public/app.js','utf8'),declared=text=>new Set([...text.matchAll(/^(?:async )?(?:function|const|let|var) ([A-Za-z_$][\w$]*)/gm)].map(found=>found[1]));
 const own=declared(script),elsewhere=new Set(['matchAnticipated','matchHintText','anticipatedButton','anticipatedFilmIds','viewClock','render']);   // page globals, and the loader's own `render`
 assert.deepEqual([...declared(app)].filter(name=>!own.has(name)&&!elsewhere.has(name)&&new RegExp('(?<![.\\w$])'+name+'\\(').test(script)),[]);
 const types=['epg','watchlist','started','unstarted','anticipated','unanticipated','taste_profile','ratings','discovery','enrichment','catalog_posters','canonical_producer','catalog_enrichment'];
 const events=types.map((type,n)=>({id:'e'+n,type,at:new Date(NOW-n*60000).toISOString()}));
 const nodes=new Map(),node=id=>{if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:false,scrollTop:0,href:'',addEventListener(){},querySelectorAll:()=>[]});return nodes.get(id);};
 const asked=[],sandbox=vm.createContext({URL,URLSearchParams,Intl,Date,console,encodeURIComponent,decodeURIComponent,window:{location:{search:''},addEventListener(){}},
  setInterval(){},document:{getElementById:node,querySelector:()=>node('scroll'),addEventListener(){}},fetch:async url=>{asked.push(url);return {ok:true,json:async()=>({events,cursor:null})};}});
 vm.runInContext(fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/countries.js','utf8')+fs.readFileSync('public/scroll-tail.js','utf8')+script,sandbox);
 await settle();
 assert.deepEqual([asked,(node('activity-list').innerHTML.match(/class="activity-event/g)||[]).length,node('activity-status').textContent],[['/api/events'],types.length,'']);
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
