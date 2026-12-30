// AIR-720 / ADR 0240 decision 6 (review of PR 1434, P1.1): the SERVED presentation shape of an Event read from D1. The D1 record keeps a film list as typed references (a
// Watchlist `added`/`removed`, a Ratings `details.added|updated|rated|resolved`, a Started/Unstarted `film`); every consumer of GET /api/events (the Worker's title presentation, the
// compact/full renderers, the toast plan) reads the LEGACY shape, so the route restores it here from the one inverse of the import mapper (src/event-history-import.js
// `reconstructLegacy`), never a second mapping. Pure, no storage, no localization: the current title is applied afterwards by the existing presentation functions.
// `rev`, `seq`, `occurredAt`, `phase`, `at` and every other served field are kept as they are. A reference the legacy shape cannot carry (a role it does not know) stays in `refs`.
const LISTS=Object.freeze({watchlist:['added','removed'],ratings:['added','updated','rated','resolved']});
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const parse=value=>{if(typeof value!=='string')return value;try{return JSON.parse(value);}catch{return value;}};
const sourceRefOf=ref=>ref.sourceRef??ref.id;
// One film entry exactly as the importer's inverse writes it (`reconstructLegacy.film`): a null optional field is absent, `previousRating` is `from` in a Ratings group.
function filmOf(ref,{ratings=false}={}){
 const out={id:sourceRefOf(ref),title:ref.title??null,year:ref.year??null};
 for(const key of ['tmdb','rating','ratingObservedAt','previousRating'])if(ref[key]!=null)out[key]=ref[key];
 if(ref.explainedBy!=null)out.explainedBy=parse(ref.explainedBy);
 if(ratings&&out.previousRating!==undefined){out.from=out.previousRating;delete out.previousRating;}
 return out;
}
const grouped=refs=>{
 const by=new Map();
 for(const ref of [...refs].sort((a,b)=>a.role<b.role?-1:a.role>b.role?1:a.ord-b.ord)){
  if(!by.has(ref.role))by.set(ref.role,[]);
  by.get(ref.role).push(ref);
 }
 return by;
};
// -> a NEW object: the served Event without `refs`/`refsMore`, with the legacy lists restored. `refs` must be the COMPLETE set (the continuation of `refsMore` is the caller's).
export function legacyShape(event,refs=event.refs){
 if(!isObject(event)||!Array.isArray(refs))return event;
 const {refs:_refs,refsMore:_more,...body}=event;
 const by=grouped(refs),used=new Set();
 if(event.type==='watchlist'){
  for(const role of LISTS.watchlist)if(by.has(role)){body[role]=by.get(role).map(ref=>filmOf(ref));used.add(role);}
 }else if(event.type==='ratings'&&isObject(body.details)){
  const groups={};
  for(const role of LISTS.ratings)if(by.has(role)){groups[role]=by.get(role).map(ref=>filmOf(ref,{ratings:true}));used.add(role);}
  body.details={...body.details,...groups};
 }else if(['started','unstarted','anticipated','unanticipated','collection'].includes(event.type)&&by.has('film')){
  const {id,title,year,tmdb}=filmOf(by.get('film')[0]);
  body.film={id,title,year,...(tmdb!==undefined?{tmdb}:{})};used.add('film');
 }
 const rest=refs.filter(ref=>!used.has(ref.role));
 if(rest.length)body.refs=rest;
 return body;
}
