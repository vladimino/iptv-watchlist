// AIR-1204: what the browser remembers of each page's filters, when it is given back, and that a broken or absent store changes nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const store=new Map();
globalThis.localStorage={getItem:key=>store.get(key)??null,setItem:(key,value)=>store.set(key,String(value)),removeItem:key=>store.delete(key)};
const load=(file,name)=>new Function(fs.readFileSync(file,'utf8')+'\nreturn '+name+';')();
const FilterMemory=load('public/filter-memory.js','FilterMemory');
globalThis.FilterMemory=FilterMemory;

// The search text is never stored; the order is, with the filters.
FilterMemory.save('main','?q=heat&searchIn=plot&genre=a&genre=b&sort=title&return=%2F');
assert.equal(FilterMemory.recall('main',''),'genre=a&genre=b&sort=title');
assert.equal(FilterMemory.recall('main','?return=%2F%3Fx%3D1'),'genre=a&genre=b&sort=title','a parameter that is no filter keeps the address bare');
// An address that names a filter or a search wins.
for(const search of ['?genre=c','?q=x','?sort=title'])assert.equal(FilterMemory.recall('main',search),'');
// Each page has its own entry, and an empty state forgets it.
FilterMemory.save('people','role=actor&q=x');
assert.equal(FilterMemory.recall('people',''),'role=actor');
assert.equal(FilterMemory.recall('person',''),'');
FilterMemory.save('people','');
assert.equal(FilterMemory.recall('people',''),'');
assert.equal(FilterMemory.recall('main',''),'genre=a&genre=b&sort=title');
// Unknown keys of an old or damaged value are dropped.
store.set('iptv.filters.person','{broken');
assert.equal(FilterMemory.recall('person',''),'');
store.set('iptv.filters.person','old=1&status=watched');
assert.equal(FilterMemory.recall('person',''),'status=watched');

// «Фильмы» gives back only what its panel can show, and only on its own bare address.
const ReturnHome=load('public/return-home.js','ReturnHome');
globalThis.ReturnHome=ReturnHome;
const CatalogSearch=load('public/catalog-search.js','CatalogSearch');
store.set('iptv.filters.films','cgenre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0&cseen=maybe&csort=alphabetical');
assert.equal(CatalogSearch.recalledHref('/films'),'/films?csort=alphabetical&cgenre=%D0%94%D1%80%D0%B0%D0%BC%D0%B0');
assert.equal(CatalogSearch.recalledHref('/films?cwatch=1'),'/films?cwatch=1');
assert.equal(CatalogSearch.recalledHref('/'),'/');

// A load of «Программа» never reads its own address as programme filters: they come from the home it returns to.
const app=fs.readFileSync('public/app.js','utf8'),from=app.indexOf('async function finishProgrammeUi(){'),finish=app.slice(from,app.indexOf('\n}',from)+2);
const restoredFrom=async href=>{
 const seen=[];
 await new Function('window','ReturnHome','restoreUrl','recalledHome','guideRequested','personRouteFromLocation','filmIdFromLocation',
  'let programmeReady=false,urlReady=false;const updateSourceInfo=()=>{},initPeopleFilters=()=>{},initFilmCompare=()=>{},refreshGenreOptions=()=>{},registerModelTool=async()=>{},applyFilmScreen=()=>{};\n'+finish+'\nreturn finishProgrammeUi();')
  ({location:{href}},ReturnHome,(...args)=>seen.push(args),value=>value,()=>new URL(href).pathname==='/guide',()=>null,()=>null);
 return seen;
};
assert.deepEqual(await restoredFrom('https://iptv.local/guide?channel=123&anticipated=1'),[['/']]);
assert.deepEqual(await restoredFrom('https://iptv.local/guide?channel=123&return=%2F%3Fgenre%3Da'),[['/?genre=a']]);
assert.deepEqual(await restoredFrom('https://iptv.local/?genre=a'),[[]]);

// A blocked store costs only the memory.
globalThis.localStorage={getItem(){throw new Error('blocked');},setItem(){throw new Error('blocked');},removeItem(){throw new Error('blocked');}};
FilterMemory.save('main','genre=a');
assert.equal(FilterMemory.recall('main',''),'');
delete globalThis.localStorage;
FilterMemory.save('main','genre=a');
assert.equal(FilterMemory.recall('main',''),'');

console.log('filter memory: ok');
