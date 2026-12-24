// AIR-1100: the «Программа» screen holds the one compact event feed under its channel list, and every way out hands it back.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const nodes=new Map(),session=new Map();
let focused=null,mounted=false;
function node(selector){
 return {selector,innerHTML:'',textContent:'',hidden:false,value:'',checked:false,disabled:false,dataset:{},style:{},parentNode:null,
  classList:{toggle(){},add(){},remove(){},contains(){return false;}},setAttribute(){},getAttribute(){return null;},removeAttribute(){},
  appendChild(child){child.parentNode=this;},focus(){focused=selector;},scrollIntoView(){},closest(){return null;},contains(){return false;},querySelector(){return null;},querySelectorAll(){return [];}};
}
function element(selector){
 // The guide sidebar exists only once GuidePage has mounted it.
 if(selector==='#guide-screen .guide-side'&&!mounted)return null;
 if(!nodes.has(selector))nodes.set(selector,node(selector));
 return nodes.get(selector);
}
const document={documentElement:{classList:{toggle(){}}},querySelector:element,querySelectorAll(){return [];},addEventListener(){}};
const stack=[{href:'https://iptv.example/',state:null}];
let index=0;
const window={
 scrollY:0,scrollTo(){},location:{href:stack[0].href},
 history:{
  get state(){return stack[index].state;},
  pushState(state,_title,url){stack.splice(index+1);stack.push({href:new URL(url,window.location.href).href,state});index++;window.location.href=stack[index].href;},
  replaceState(state,_title,url){stack[index]={href:new URL(url,window.location.href).href,state};window.location.href=stack[index].href;},
  back(){index--;window.location.href=stack[index].href;run('onHistoryNavigation()');},
 },
};
const ctx=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,JSON,document,window,
 sessionStorage:{getItem:key=>session.get(key)??null,setItem:(key,value)=>session.set(key,value)},
 localStorage:{getItem:()=>null,setItem(){}},
 GuidePage:{show(){mounted=true;},hide(){},save(){},paint(){}},
});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),ctx);
const run=code=>vm.runInContext(code,ctx);
const host=()=>element('.activity').parentNode?.selector;
element('#filters').appendChild(element('.activity'));

run('openGuide(null)');
assert.equal(host(),'#guide-screen .guide-side','opening the guide moves the feed under its channel list');
assert.equal(element('#activity-expand').hidden,false,'the compact feed keeps its expand button');

run('openEventsScreen(document.querySelector("#activity-expand"))');
assert.equal(host(),'#events-screen','expanding takes the same node to the events screen');
focused=null;
run('window.history.back()');
assert.equal(new URL(window.location.href).pathname,'/guide');
assert.equal(host(),'#guide-screen .guide-side','Back from events returns the feed to the guide');
assert.equal(focused,'#activity-expand');

run('openFilmsScreen()');
assert.equal(host(),'#filters','«Фильмы» takes the feed back to the main sidebar');
run('openGuide("ch001")');
assert.equal(host(),'#guide-screen .guide-side');
run('openFilm("tmdb_1")');
assert.equal(host(),'#filters','a film page holds the feed in the main sidebar');
run('window.history.back()');
assert.equal(host(),'#guide-screen .guide-side','Back from a film returns the feed to the guide');
run('showHome("/")');
assert.equal(host(),'#filters','«Главная» takes the feed home');

const css=fs.readFileSync('public/guide-page.css','utf8');
assert.match(css,/\.guide-side \.activity\{flex:none;/,'the sidebar flex column never squeezes the feed');
console.log('guide-activity: all sections passed');
