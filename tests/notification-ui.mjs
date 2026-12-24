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

// ---- flag off: one read, nothing to show, no write ----
{
 const {calls,feed}=api(()=>({status:404,body:{error:'Not found'}}));
 await feed.load();
 assert.deepEqual([feed.state.status,feed.state.items.length,feed.state.unread],['hidden',0,0]);
 assert.deepEqual(calls.map(call=>call[0]),['GET']);
}
// ---- an unreadable store is not an empty feed ----
{
 const {feed}=api(()=>({status:503,body:null}));
 await feed.load();
 assert.equal(feed.state.status,'unavailable');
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
 assert.equal(N.reasonText({kind:'anticipated'}),'Особо жду');
 assert.equal(N.reasonText({kind:'find',details:{predictedRating:4.5,confidence:'medium'}}),'Находка: прогноз 4.5');
 assert.equal(N.reasonText({kind:'find',details:{predictedRating:4,confidence:'high'}}),'Находка: прогноз 4.0, уверенность высокая');
 assert.equal(N.reasonText({kind:'person'}),'','stage 1 has no Person reason');
 assert.equal(N.availabilityText({state:'unknown'},NOW),'Доступность сейчас неизвестна');
 assert.equal(N.availabilityText({state:'unavailable'},NOW),'Сейчас нет известных показов');
 assert.equal(N.availabilityText({state:'soon',nextStartMs:Date.parse('2026-12-25T20:00:00Z')},NOW),'Скоро: 25 декабря, 21:00');
 assert.deepEqual(plain(N.titleOf({titleState:'title_missing',titleFallback:{value:'Alpha'}})),{text:'Alpha',note:'оригинальное название'});
 assert.deepEqual([N.badgeText(3),N.badgeText(120)],['3','99+']);
 const row=N.rowHtml(item(7,{film:{title:'<b>"x"',titleState:'resolved'},reasons:[{kind:'anticipated',addedLater:true}]}),{now:NOW,full:true,home:'/?q=a'});
 assert.match(row,/href="\/film\/film%3A7\?return=%2F%3Fq%3Da"/,'the Film page by film.id, with the way back');
 assert.match(row,/добавлено позже/);
 assert.ok(!row.includes('<b>'),'escaped');
 assert.equal(N.filmHref('tmdb_1'),null);
 assert.match(N.historyHtml([item(7)],{now:NOW}),/<h2 class="notify-day">24 декабря<\/h2>/);
}
// ---- the page: the bell is not this entry, and the history document exists only with the flag on ----
{
 const source=fs.readFileSync('public/notifications.js','utf8'),index=fs.readFileSync('public/index.html','utf8');
 assert.ok(!/person|персон/i.test(source),'no Person control in stage 1');
 assert.ok(!index.includes('class="notify'),'no static control: it is drawn only after the feed answers');
 const {default:worker}=await import(pathToFileURL(workerBundle().index).href);
 const open=async(route,flag)=>worker.fetch(new Request('https://iptv.test'+route),flag===undefined?{}:{NOTIFICATIONS:flag},{waitUntil(){}});
 for(const flag of [undefined,'off','ON'])assert.equal((await open('/notifications',flag)).status,404,String(flag));
 const on=await open('/notifications','on');
 assert.deepEqual([on.status,on.headers.get('Content-Type')],[200,'text/html; charset=utf-8']);
 assert.match(await on.text(),/notifications\.js"><\/script>/);
 for(const asset of ['/notifications.js','/notifications.css'])assert.equal((await open(asset,'on')).status,200,asset);
}
console.log('notification ui: ok');
