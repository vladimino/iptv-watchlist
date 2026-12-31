// ADR 0271: the frozen response shapes of the Person catalog reads (docs/reference/api/catalog.md). The API and UI units check their
// answers and their fixtures against these. Every object is exact: an unknown or missing key fails.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export const fixture=name=>JSON.parse(fs.readFileSync(new URL('../fixtures/person-catalog/'+name+'.json',import.meta.url),'utf8'));

const nullable=check=>value=>value===null||check(value);
const string=value=>typeof value==='string'&&value.trim().length>0;
const boolean=value=>typeof value==='boolean';
const count=value=>Number.isInteger(value)&&value>=0;
const number=value=>Number.isFinite(value);
const oneOf=(...list)=>value=>list.includes(value);
const roles=value=>Array.isArray(value)&&value.length===new Set(value).size&&value.every(item=>item==='actor'||item==='director');
function exact(value,spec,at,optional={}){
 assert.ok(value&&typeof value==='object'&&!Array.isArray(value),at+' is not an object');
 for(const key of Object.keys(value))assert.ok(Object.hasOwn(spec,key)||Object.hasOwn(optional,key),at+' has the unknown key '+key);
 for(const [key,check] of Object.entries({...spec,...optional})){
  if(!Object.hasOwn(value,key)){assert.ok(!Object.hasOwn(spec,key),at+' lacks '+key);continue;}
  if(typeof check==='function'){const result=check(value[key],at+'.'+key);assert.ok(result!==false,at+'.'+key+' has a bad value: '+JSON.stringify(value[key]));}
 }
}
const each=check=>(value,at)=>{assert.ok(Array.isArray(value),at+' is not a list');value.forEach((item,i)=>check(item,at+'['+i+']'));};

export function portrait(value,at='portrait'){
 exact(value,{status:oneOf('present','absent','unusable','unavailable'),reference:nullable(string),source:nullable(oneOf('tmdb','wikidata')),license:nullable(string),attribution:nullable(string),licenseUrl:nullable(string)},at);
 assert.equal(value.reference!==null,value.status==='present',at+': only a present portrait has a reference');
}
export function personSummary(value,at='person',extra={}){
 exact(value,{...extra,personId:string,name:nullable(string),originalName:nullable(string),roles,counters:(item,path)=>exact(item,{films:nullable(count),watched:nullable(count)},path),portrait:(item,path)=>portrait(item,path)},at,{path:string});
}
const programme=(value,at)=>exact(value,{state:oneOf('complete','incomplete')},at);
const errorBody=(value,at)=>exact(value,{code:string,reason:nullable(string)},at);

export function list(body){
 if(body.state!=='ok')return exact(body,{contract:oneOf('person-catalog/1'),state:oneOf('error'),error:errorBody},'list');
 exact(body,{contract:oneOf('person-catalog/1'),state:oneOf('ok'),items:each(personSummary)},'list',{next:string,total:count,programme,fallbackSort:oneOf('name')});
 assert.ok(body.items.every(item=>item.name!==null||item.originalName!==null),'the list never holds an unnamed Person');
}
const personHead=(value,at)=>personSummary(value,at,{latinName:nullable(string),path:string});
export function detail(body){
 if(body.verdict==='found')return exact(body,{contract:oneOf('person-detail/1'),verdict:string,personId:string,person:personHead},'detail');
 if(body.verdict==='redirected')return exact(body,{contract:oneOf('person-detail/1'),verdict:string,requestedId:string,personId:string,person:personHead},'detail');
 exact(body,{contract:oneOf('person-detail/1'),verdict:oneOf('absent','invalid','unavailable'),reason:string},'detail');
}
export function filmRow(value,at='film'){
 exact(value,{filmId:string,roles,title:nullable(string),titleState:oneOf('resolved','title_conflict','title_missing','unavailable'),originalTitle:nullable(string),year:nullable(Number.isInteger),poster:nullable(string),
  directors:nullable(item=>Array.isArray(item)&&item.every(string)),directorIds:nullable(item=>Array.isArray(item)&&item.every(string)),genres:item=>Array.isArray(item)&&item.every(string),letterboxdLid:nullable(string),tmdbId:nullable(string),
  watched:(item,path)=>exact(item,{mark:oneOf('watched','unmarked','unavailable'),coverage:oneOf('complete','partial','conflict','unavailable')},path),
  rating:(item,path)=>{exact(item,{state:oneOf('rated','none','unavailable'),value:nullable(number)},path);assert.equal(item.value!==null,item.state==='rated',path);},
  prediction:(item,path)=>{exact(item,{state:oneOf('current','stale','none','unavailable'),predictedRating:nullable(number),probability4Plus:nullable(number),confidence:nullable(string)},path);if(item.state==='none'||item.state==='unavailable')assert.equal(item.predictedRating,null,path);},
  watchlist:nullable(boolean),programme:nullable(oneOf('archive','soon'))},at,{directorPaths:nullable(item=>Array.isArray(item)&&item.every(value=>value===null||typeof value==='string')),characters:item=>Array.isArray(item)&&item.length>0,countries:item=>Array.isArray(item)&&item.length>0&&item.every(string),runtime:item=>number(item)&&item>0});
}
export function filmography(body){
 if(body.verdict==='found'||body.verdict==='redirected')return exact(body,{contract:oneOf('person-filmography/1'),verdict:string,personId:string,order:oneOf('new','old','rating','title'),films:each(filmRow),programme},'filmography',{...(body.verdict==='redirected'?{requestedId:string}:{}),next:string,predictions:oneOf('incomplete')});
 exact(body,{contract:oneOf('person-filmography/1'),verdict:oneOf('absent','invalid','unavailable'),reason:string},'filmography');
}
// The delivered Film detail credits (AIR-997, src/film-detail-route.js). Canonical entries carry name.value, originalName and portrait. Legacy entries carry the
// whole resolved Person name (resolved() in src/canonical-read-model.js) and neither of the two.
const anyText=value=>value===null||typeof value==='string';
function legacyName(value,at){
 exact(value,{value:string,tier:oneOf('owner','reviewed','automatic'),source:string,
  held:each((item,path)=>exact(item,{value:string,source:string,tier:oneOf('reviewed','automatic'),reason:string},path)),
  rejected:each((item,path)=>exact(item,{source:anyText,value:()=>true,reason:string},path))},at,{ownerConflict:Array.isArray});
}
const canonicalName=(value,at)=>exact(value,{value:string},at);
export function creditEntry(value,at='credit',authority='canonical'){
 exact(value,{personId:string,role:oneOf('director','actor'),ordinal:count,roleId:string,...(authority==='canonical'?{name:canonicalName,originalName:nullable(string),portrait:(item,path)=>portrait(item,path)}:{name:legacyName})},at,authority==='canonical'?{path:string}:{});
}
export function credits(section){
 if(section.state!=='resolved')return exact(section,{state:oneOf('unavailable'),reason:string},'credits');
 const role=(value,at)=>exact(value,{state:oneOf('ready','partial','empty'),unnamed:count,truncated:boolean},at);
 exact(section,{state:string,authority:oneOf('canonical','legacy'),people:(value,at)=>{assert.ok(Array.isArray(value),at+' is not a list');value.forEach((item,i)=>creditEntry(item,at+'['+i+']',section.authority));},roles:(value,at)=>exact(value,{director:role,actor:role},at)},'credits');
}
// AIR-1020: the statistics of one Person over the whole filmography.
const filmName={filmId:string,title:nullable(string),titleState:oneOf('resolved','title_conflict','title_missing','unavailable'),originalTitle:nullable(string)};
const namedFilm=(value,at)=>exact(value,filmName,at);
const overFilms=(body,contract,spec,at)=>{
 if(body.verdict!=='found'&&body.verdict!=='redirected')return exact(body,{contract:oneOf(contract),verdict:oneOf('absent','invalid','unavailable'),reason:string},at);
 exact(body,{contract:oneOf(contract),verdict:string,personId:string,...spec},at,{requestedId:string});
};
export function stats(body){
 const extreme=(value,at)=>{if(value!==null)exact(value,{value:number,more:count,film:namedFilm},at);};
 overFilms(body,'person-stats/1',{
  watched:(value,at)=>{exact(value,{films:count,watched:nullable(count),uncertain:nullable(count)},at);},
  ratings:(value,at)=>{if(value===null)return;exact(value,{count,average:nullable(number),unread:count,histogram:(list,path)=>{assert.equal(list.length,10,path);list.forEach(item=>assert.ok(count(item),path));},best:extreme,worst:extreme},at);assert.equal(value.histogram.reduce((a,b)=>a+b,0),value.count,at);}
 },'stats');
}
export function toWatch(body){
 overFilms(body,'person-to-watch/1',{count,uncertain:count,films:each(namedFilm),programme},'toWatch');
}
