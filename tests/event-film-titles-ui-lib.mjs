// AIR-721: the REAL browser renderer (eventHTML of public/app.js) and the REAL toast code (loadEvents, eventToastDetail) in a vm, for tests that feed them a response of the real Events route. Offline. The same harness code as tests/event-film-titles-ui.mjs.
import fs from 'node:fs';
import vm from 'node:vm';
import {scoped} from '../scripts/bundle-scope.mjs';

export function uiHarness(){
 const app=fs.readFileSync('public/app.js','utf8');
 const page=vm.createContext({URL,URLSearchParams,Set,Map,Date,Intl,document:{querySelector:()=>null,querySelectorAll:()=>[]},window:{location:{href:'https://iptv.example/'}}});
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+app.replace(/init\(\);\s*$/,''),page);
 const card=event=>{page.ev=event;return vm.runInContext('eventHTML(ev)',page);};
 const hrefs=html=>[...html.matchAll(/<a href="([^"]+)">/g)].map(m=>m[1]);
 const grab=(from,to)=>app.slice(app.indexOf(from),app.indexOf(to,app.indexOf(from)));
 const production=grab('const EVENT_STATUS_BADGES','function eventResultFrom')+grab('const PRESENTATION_ERROR_CODES','function eventMatchesResult')+app.match(/^const NORMAL_RUN_REASONS=.*$/m)[0];
 const block=app.slice(app.indexOf('// AIR-707'),app.indexOf('function initFilmCompare('));
 const timers=new Map();let tid=0;
 const region={children:[],appendChild(n){n.parentNode=region;region.children.push(n);return n;},removeChild(n){region.children.splice(region.children.indexOf(n),1);},setAttribute(){}};
 let script=[];
 const ctx={
  document:{getElementById:()=>region,body:{},createElement:()=>({attrs:{},setAttribute(k,v){this.attrs[k]=v;},addEventListener(t,f){this[t]=f;}})},
  setTimeout:(f,ms)=>{timers.set(++tid,{f,ms});return tid;},clearTimeout:id=>timers.delete(id),
  fetch:async()=>{const next=script.shift();return next?{ok:true,json:async()=>next}:{ok:false};},
  escapeHTML:v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
  KNOWN_EVENT_TYPES:new Set(['epg','watchlist','started','unstarted','enrichment','ratings','catalog_enrichment','canonical_producer','discovery']),
  eventLoading:false,eventLoadingMore:false,eventCursor:null,eventsReady:false,activityNote:'',eventsScreen:false,loadedEvents:new Map(),
  eventPaging:{error:null,stuck:false,seen:new Set()},eventSearch:{controller:null,state:'idle'},
  syncActivityTail(){},resetEventPrefetch(){},cancelEventSearch(){},renderActivity(){},eventFilterActive:()=>false,startEventSearch(){},$:()=>null,
 };
 vm.createContext(ctx);
 vm.runInContext(production+'\n'+block+'\nthis.api={loadEvents,eventToastDetail,toastQueue,toastActive};',ctx);
 const refresh=async body=>{script=[structuredClone(body)];return ctx.api.loadEvents(false,{quiet:true});};
 return {card,hrefs,region,ctx,refresh,toastDetail:ctx.api.eventToastDetail};
}
