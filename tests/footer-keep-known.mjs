// AIR-993: an unread footer block keeps the last read numbers, in both copies of the footer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const HOUR=3600000,now=Date.now();
for(const file of ['public/app.js','public/status-footer.js']){
 const source=fs.readFileSync(file,'utf8'),from=source.indexOf('function footerKeepKnown'),to=source.indexOf('function noteFooterKept');
 let kept=null;
 const keep=new Function('keptFooterPart','FOOTER_KEEP_MS','footerInt',source.slice(from,to)+'return footerKeepKnown;')(()=>kept,24*HOUR,value=>Number.isInteger(value)?value:null);
 const good={part:'index',collection:{state:'ok',total:5,watched:1,rated:1,watchlist:2},coverage:{confirmedFilmsTotal:4,currentPredictionsTotal:3}},bad={part:'index',collection:null,coverage:{confirmedFilmsTotal:null,currentPredictionsTotal:null}};
 assert.equal(keep(bad,now),bad,file+': nothing kept');
 kept={at:now-HOUR,data:good};
 assert.equal(keep(good,now),good,file+': a read answer is not touched');
 const merged=keep(bad,now);
 assert.deepEqual([merged.collection,merged.coverage],[good.collection,good.coverage],file);
 assert.deepEqual(merged.keptAt,{collection:now-HOUR,coverage:now-HOUR},file);
 assert.deepEqual(keep({...good,collection:{...good.collection,watchlist:null}},now).collection,good.collection,file+': an unread watchlist count is not read');
 kept={at:now,data:merged};
 assert.deepEqual(keep(bad,now+HOUR).keptAt,merged.keptAt,file+': the age is that of the read, not of the last copy');
 assert.equal(keep(bad,now+24*HOUR),bad,file+': a day old number is dropped');
 const summary={computedAt:'2026-11-08T12:05:00Z'},unreadRow={...bad,summary:{computedAt:null}};
 kept={at:now-HOUR,data:{...good,summary}};
 assert.equal(keep(unreadRow,now).summary,summary,file+': kept numbers keep their stored time');
 assert.equal('summary' in keep(bad,now),false,file+': an answer without the field gains none');
 const read={part:'recognition',people:{total:7,queued:2},epgTmdb:{finds:null}},unread={part:'recognition',degraded:['person_counts'],epgTmdb:{finds:null}};
 kept={at:now-HOUR,data:read};
 assert.deepEqual([keep(unread,now).people,keep(unread,now).keptAt],[read.people,{people:now-HOUR}],file+': unread people counts keep the last read ones');
 assert.equal(keep(read,now),read,file);
 assert.equal(keep(unread,now+23*HOUR),unread,file+': a day old people count is dropped');
 const found={active:9,recognized:4,ready:1,retry:0},withFinds={...read,epgTmdb:{finds:found}};
 kept={at:now-HOUR,data:withFinds};
 const restored=keep({...read},now);
 assert.deepEqual([restored.epgTmdb.finds,restored.keptAt],[found,{finds:now-HOUR}],file+': unread «Находки» counts keep the last read ones');
 assert.equal(keep(withFinds,now),withFinds,file);
 kept={at:now,data:restored};
 assert.deepEqual(keep({...read},now+HOUR).keptAt,{finds:now-HOUR},file+': their age is that of the read');
 assert.equal(keep({...read},now+24*HOUR).epgTmdb.finds,null,file+': a day old «Находки» count is not restored');
}
for(const file of ['public/app.js','public/status-footer.js']){
 const source=fs.readFileSync(file,'utf8'),from=source.indexOf('function dropExpiredFooter'),to=source.indexOf('function storeFooterPart');
 const [drop,at]=new Function('FOOTER_KEEP_MS',source.slice(from,to)+'return [dropExpiredFooter,footerDataAt];')(24*HOUR);
 const data={coverage:{},keptAt:{coverage:now-25*HOUR}};
 assert.deepEqual(drop(data,now),{coverage:null,keptAt:{}},file+': a copy does not extend the age of a kept block');
 assert.equal(at({keptAt:{coverage:now-HOUR}},now),now-HOUR,file+': the data is as old as its oldest block');
 assert.deepEqual(drop({epgTmdb:{finds:{active:1},other:1},keptAt:{finds:now-25*HOUR}},now),{epgTmdb:{finds:null,other:1},keptAt:{}},file+': an expired kept «Находки» block is cleared where it lives');
}
for(const file of ['public/app.js','public/status-footer.js']){
 const source=fs.readFileSync(file,'utf8'),from=source.indexOf('function oldestFooterAt'),oldest=new Function(source.slice(from,source.indexOf('\n',from))+';return oldestFooterAt;')();
 assert.equal(oldest(now,{keptAt:{coverage:now-HOUR}}),now-HOUR,file+': the stale note is dated by the kept block');
 assert.equal(oldest(0,{keptAt:{coverage:now-HOUR}}),now-HOUR,file);
 assert.equal(oldest(0,undefined),0,file);
}
for(const file of ['public/app.js','public/status-footer.js']){
 const source=fs.readFileSync(file,'utf8'),from=source.indexOf('function footerRemainder'),to=source.indexOf("if(key==='producer')",from);
 const card=new Function('footerInt','footerPlural','footerWhen',source.slice(from,to)+'}return footerRemainder;')(value=>Number.isInteger(value)?value:null,n=>n+' названий',()=>'00:41');
 const of=(ready,keptAt)=>card('resolver',{recognition:{epgTmdb:{finds:{ready}},keptAt}},{},'ok',now);
 assert.deepEqual([of(0,undefined).queue,of(0,{finds:now-HOUR}).queue],['пуста',''],file+': a kept zero does not call the queue empty');
 assert.deepEqual([of(7,{finds:now-HOUR}).note,of(7,undefined).note],['замер 00:41',''],file+': a kept count is dated');
}
for(const file of ['public/app.js','public/status-footer.js']){
 const source=fs.readFileSync(file,'utf8'),from=source.indexOf('function footerKeepKnown'),to=source.indexOf('function noteFooterKept');
 let kept=null;
 const keep=new Function('keptFooterPart','FOOTER_KEEP_MS','footerInt',source.slice(from,to)+'return footerKeepKnown;')(()=>kept,24*HOUR,value=>Number.isInteger(value)?value:null);
 const source_=(state,lastSuccessAt)=>({id:'epg',state,code:state==='unknown'?'no_data':'ok',lastSuccessAt});
 const profile={version:3,updatedAt:'2026-11-08T10:00:00Z'},good={part:'state',profile,integrations:{aggregate:'healthy',sources:[source_('healthy','2026-11-08T11:00:00Z')]}};
 const bad={part:'state',profile:null,degraded:['profile','programme'],integrations:{aggregate:'attention',sources:[source_('unknown',null)]}};
 assert.equal(keep(bad,now),bad,file+': a fresh browser shows the current unknown');
 kept={at:now-HOUR/2,data:good};
 const merged=keep(bad,now),row=merged.integrations.sources[0];
 assert.deepEqual([merged.profile,merged.keptAt],[profile,{profile:now-HOUR/2}],file);
 assert.deepEqual([row.state,row.code,row.lastSuccessAt,merged.integrations.aggregate],['unknown','no_data','2026-11-08T11:00:00Z','attention'],file+': the time is kept, the health is not');
 assert.equal(keep({...bad,degraded:['profile_missing']},now).profile,null,file+': an absent model is not replaced');
 for(const state of ['failed','degraded','off'])assert.equal(keep({...bad,integrations:{sources:[source_(state,null)]}},now).integrations.sources[0].lastSuccessAt,null,file+': only an unknown source is filled');
 kept={at:now,data:merged};
 const late=keep(bad,now+HOUR/2);
 assert.deepEqual([late.profile,late.integrations.sources[0].lastSuccessAt],[null,null],file+': over an hour from the read, not from the copy');
}
console.log('footer keep known: ok');
