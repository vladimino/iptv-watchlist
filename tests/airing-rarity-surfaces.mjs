import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

// ADR 0322: «Редкий гость» on /films cards, the Person filmography and «Программа», on the shipped browser modules.
// /films and Person: only a rare Film with a current or upcoming show. «Программа»: the shows of rare Films.
const read=file=>fs.readFileSync(file,'utf8');
const ctx=vm.createContext({Date,Intl,URL,URLSearchParams,Set,Map,JSON,console});
vm.runInContext(['public/rare-comet.js','public/return-home.js','public/person-card.js','public/person-page.js','public/catalog-search.js','public/guide-page.js'].map(read).join('\n')
 +'\n;globalThis.api={PersonPage,CatalogSearch,GuideModel};',ctx);
const {PersonPage,CatalogSearch,GuideModel}=ctx.api;
const marked=html=>(html.match(/class="rare-badge"/g)||[]).length;
const facts=(status,programme)=>({filmId:'film:x',title:'X',titleState:'resolved',roles:['actor'],directors:[],directorIds:[],genres:[],watched:{mark:'unmarked',coverage:'complete'},rating:{state:'none',value:null},watchlist:false,programme,...(status?{rarity:{status}}:{})});
const item={filmId:'film:x',title:{value:'X'},titleState:'resolved'};
for(const [status,programme,expected] of [['rare','archive',1],['rare','soon',1],['rare',null,0],['not_rare','archive',0],['unknown','soon',0],[null,'archive',0]]){
 assert.equal(marked(PersonPage.filmHTML(facts(status,programme))),expected,`person ${status} ${programme}`);
 assert.equal(marked(CatalogSearch.cardHTML({type:'film',item,facts:facts(status,programme)})),expected,`films ${status} ${programme}`);
}
// The filter asks for what the tag marks, and keeps its own address key.
const request=new URL(CatalogSearch.requestPath({filters:{rare:'1'}}),'https://iptv.local').searchParams;
assert.deepEqual([request.get('rare'),request.get('showing')],['true','true']);
assert.equal(new URL(CatalogSearch.requestPath({filters:{}}),'https://iptv.local').searchParams.get('showing'),null);
assert.equal(CatalogSearch.locationFor('/films',{sort:'relevance',filters:{rare:'1'}}),'/films?crare=1');
assert.equal(CatalogSearch.readHref('https://iptv.local/films?crare=1').filters.rare,'1');
assert.match(read('public/index.html'),/data-catalog-filter="rare" hidden><span>Редкие гости</);
// «Программа»: the fifth element of an index film.
const shows=GuideModel.flatten({films:[['a',100,0,0,1],['b',100,0,0,0],['c',100,0,0]],channels:[{channelId:'1',shows:[[1,2,0],[3,4,1],[5,6,2]]}]});
assert.equal(shows.map(show=>show.rare).join(),'1,0,');
for(const file of ['public/filter-memory.js','src/filter-presets.js'])assert.match(read(file),/'crare'/,file);
assert.match(read('src/filter-presets.js'),/get\('rare'\)==='1'/);
console.log('airing-rarity-surfaces: ok');
