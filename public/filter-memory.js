// AIR-1204. The filter state of each page, kept in the browser. A page opened without its own parameters gets the stored ones back in its address;
// an address that names any of them wins. Each page saves only on the owner's own action, so a link never replaces what is remembered.
// What is stored is a query string of the page's own keys: the free-text search is not one of them, and a value the page cannot read is dropped by
// the page's own parser. «Программа» keeps its own keys (guide-page.js).
const FilterMemory=(()=>{
 const PREFIX='iptv.filters.',MAX=4000;
 // `keys` are remembered; `search` keys are not, but an address that has one is not a bare one.
 const PAGES={
  main:{keys:['shortlist','view','period','sort','genre','country','mechanic','mood','channel','execution','from','to','runtime','viewing','started','lastChance','anticipated','rare','collection','director','actor','prediction','chance','rating'],search:['q','searchIn']},
  films:{keys:['cwatch','canticipated','cstarted','carchive','csoon','crare','cgenre','ccountry','cyfrom','cyto','cseen','crate','csort'],search:['q']},
  people:{keys:['role','subscribed','watched','watchlist','archive','soon','programme','sort','dir'],search:['q']},
  collection:{keys:['watched','programme','watchlist','started','anticipated','release','rating','prediction','genre','year','from','to','country','lastChance','rare','sort'],search:['source']},
  lists:{keys:['view','shows','watchlist','sort'],search:['q']},
  person:{keys:['role','status','watchlist','programme','anticipated','started','min_prediction','genre','order'],search:[]},
 };
 // The page's own remembered part of a query string.
 function pick(page,query){
  const out=new URLSearchParams();
  for(const [key,value] of new URLSearchParams(String(query||'')))if(PAGES[page].keys.includes(key))out.append(key,value);
  return out.toString();
 }
 // An empty state forgets the page. A full or blocked store only costs the memory.
 function save(page,query){
  const value=pick(page,query);
  try{if(value&&value.length<=MAX)globalThis.localStorage?.setItem(PREFIX+page,value);else globalThis.localStorage?.removeItem(PREFIX+page);}catch{}
 }
 // The stored query for an address with `search`, or '' when the address names a filter itself or nothing usable is stored.
 function recall(page,search){
  const params=new URLSearchParams(String(search||''));
  if([...PAGES[page].keys,...PAGES[page].search].some(key=>params.has(key)))return '';
  try{const stored=String(globalThis.localStorage?.getItem(PREFIX+page)||'');return stored.length<=MAX?pick(page,stored):'';}catch{return '';}
 }
 return {pick,save,recall};
})();
