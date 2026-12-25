// AIR-1136 (ADR 0291 step 9): the Person bell client (public/person-bell.js) over a scripted API. Offline.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source=fs.readFileSync('public/person-bell.js','utf8');
const tick=async()=>{for(let i=0;i<8;i++)await new Promise(resolve=>setImmediate(resolve));};
class Button{
 attrs={};setAttribute(name,value){this.attrs[name]=String(value);}removeAttribute(name){delete this.attrs[name];}getAttribute(name){return this.attrs[name]??null;}
}
// One slot: the markup is only checked for the label; the button and the message keep their identity across paints.
function slotNode(id){
 let button=null,message=null;
 const node={html:'',getAttribute:name=>name==='data-person-bell'?id:'Анна',set innerHTML(value){node.html=value;button=value?new Button():null;message=value?{textContent:'',hidden:true}:null;},get innerHTML(){return node.html;},
  querySelector:selector=>selector==='button'?button:message,button:()=>button,message:()=>message};
 return node;
}
function open(answer){
 const calls=[],held=[],node=slotNode('person:a'),handlers={};
 const document={hidden:false,addEventListener:(type,listener)=>{handlers[type]=listener;},querySelectorAll:()=>[node]};
 const fetch=(url,options={})=>new Promise((resolve,reject)=>{
  calls.push([options.method||'GET',url,options.body?JSON.parse(options.body):undefined]);
  const reply=(status,body)=>resolve({ok:status<300,status,json:async()=>body});
  const given=answer(options.method||'GET',calls.length);
  if(given)reply(...given);else held.push({reply,reject});
 });
 const bell=new Function('document','fetch',source+';return PersonBell;')(document,fetch);
 const press=(detail=1)=>handlers.click({detail,preventDefault(){},target:{closest:selector=>selector==='.person-bell-button'?{closest:()=>node}:null}});
 return {bell,node,calls,held,press,handlers};
}
const list=(...ids)=>[200,{contract:'person-subscriptions/1',subscriptions:ids.map(personId=>({personId,subscribedAt:'2026-12-25T00:00:00.000Z'}))}];

assert.equal(open(()=>null).bell.slot('person:"x"','A<b'),'<span class="person-bell" data-person-bell="person:&quot;x&quot;" data-person-bell-name="A&lt;b"></span>');

// Flag off (404), table absent (503) and an unreadable answer: no bell at all.
for(const refusal of [[404,{}],[503,{code:'person_subscriptions_unavailable'}],[200,{contract:'other'}]]){
 const app=open(()=>refusal);app.bell.start();await tick();
 assert.deepEqual([app.bell.status(),app.node.innerHTML],['unavailable',''],String(refusal[0]));
}
{
 const app=open(method=>method==='GET'?list():null);
 app.bell.start();await tick();
 const button=app.node.button();
 assert.match(app.node.innerHTML,/aria-label="Сообщать о фильмах в программе: Анна"/);
 assert.equal(button.getAttribute('aria-pressed'),'false');
 // A double click and a second press while the write runs send one request.
 app.press(1);app.press(2);app.press(1);await tick();
 assert.deepEqual(app.calls.filter(call=>call[0]==='POST'),[['POST','/api/person-subscriptions',{personId:'person:a',subscribed:true}]]);
 assert.deepEqual([button.getAttribute('aria-pressed'),button.getAttribute('aria-busy'),button.getAttribute('aria-disabled')],['true','true','true']);
 app.held.shift().reply(200,{personId:'person:a',subscribed:true});await tick();
 assert.deepEqual([button.getAttribute('aria-pressed'),button.getAttribute('aria-busy'),button.getAttribute('aria-disabled'),app.bell.version()],['true','false',null,1]);
 assert.equal(app.node.button(),button,'the same button stays, so the keyboard does too');
 // The second click of a double click after a fast answer does not switch it back.
 app.press(2);await tick();
 assert.equal(app.calls.filter(call=>call[0]==='POST').length,1);
}
// A refused write restores the state and says so.
{
 const app=open(method=>method==='GET'?list('person:a'):[500,{}]);
 app.bell.start();await tick();app.press();await tick();
 assert.equal(app.node.button().getAttribute('aria-pressed'),'true');
 assert.deepEqual([app.node.message().hidden,app.bell.version()],[false,0]);
 assert.match(app.node.message().textContent,/Не удалось сохранить/);
}
// Offline: the write and the re-read both fail, the bell and its message stay. A later 404 (flag off) takes it away.
{
 let reads=0;
 const app=open(method=>method!=='GET'?[500,{}]:++reads===1?list():reads===2?[503,{}]:[404,{}]);
 app.bell.start();await tick();app.press();await tick();
 assert.deepEqual([app.bell.status(),app.node.button().getAttribute('aria-pressed'),app.node.message().hidden],['ready','false',false]);
 await app.bell.load();
 assert.deepEqual([app.bell.status(),app.node.innerHTML],['unavailable','']);
}
// A list read that crossed a write is dropped.
{
 let reads=0;
 const app=open(method=>method==='GET'&&++reads===1?list():null);
 app.bell.start();await tick();
 app.bell.load();app.press();await tick();
 const [stale,write]=app.held;
 write.reply(200,{personId:'person:a',subscribed:true});await tick();
 stale.reply(...list());await tick();
 assert.equal(app.node.button().getAttribute('aria-pressed'),'true');
}
console.log('person-bell-ui: ok');
