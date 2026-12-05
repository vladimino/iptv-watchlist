// AIR-756: Person lookup by proven keys, offline with stub fetches.
import assert from 'node:assert/strict';
import {parseTmdbPerson,parseWikidataEntity,lookup} from '../src/person-enrichment-sources.js';
import {decideName,sufficient} from '../src/person-enrichment-plan.js';

const tmdb={name:'Bruce Willis',also_known_as:['Брюс Вилис','ブルース・ウィリス'],translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Уиллис'}},{iso_639_1:'fr',data:{name:'Bruce'}},{iso_639_1:'ru',data:{name:''}}]},external_ids:{wikidata_id:'Q2680',imdb_id:'nm0000246'}};
const parsed=parseTmdbPerson(tmdb);
assert.equal(parsed.status,'found');assert.deepEqual(parsed.externalIds,{wikidata:'Q2680',imdb_nm:'nm0000246'});
assert.deepEqual(parsed.candidates.filter(c=>c.kind==='ru_translation').map(c=>c.value),['Брюс Уиллис']);
const named=decideName({original:parsed.original,candidates:parsed.candidates});
assert.equal(named.display.value,'Брюс Уиллис');assert.ok(named.aliases.some(a=>a.value==='Брюс Вилис'));assert.equal(named.original,'Bruce Willis');
assert.equal(parseTmdbPerson({name:'송강호'}).candidates[0].kind,'original');assert.equal(sufficient(parseTmdbPerson({name:'송강호'}).candidates[0]),false);
assert.equal(parseTmdbPerson({external_ids:{wikidata_id:'bogus',imdb_id:'x'}}).externalIds.wikidata,undefined);
assert.equal(parseTmdbPerson(null).status,'malformed');assert.equal(parseTmdbPerson([]).status,'malformed');assert.equal(parseTmdbPerson({}).status,'absent');

const wd={entities:{Q2680:{labels:{ru:{value:'Брюс Уиллис'},en:{value:'Bruce Willis'}},aliases:{ru:[{value:'Брюс Вилис'},{value:'Брюс Уиллис'}]}}}};
const w=parseWikidataEntity(wd,'Q2680');
assert.equal(w.status,'found');assert.deepEqual(w.candidates.map(c=>c.kind),['ru_label','alias','original']);
assert.equal(parseWikidataEntity({entities:{Q1:{labels:{en:{value:'X'}}}}},'Q1').status,'absent','an English-only entity has no Russian name');
assert.equal(parseWikidataEntity({},'Q2680').status,'malformed');assert.equal(parseWikidataEntity(wd,'../x').status,'malformed');
const bullock=parseWikidataEntity({entities:{Q1:{labels:{ru:{value:'Сандра Буллок'}},aliases:{ru:[{value:'Сандра Баллок'}]}}}},'Q1');
assert.equal(decideName({candidates:bullock.candidates}).aliases[0].value,'Сандра Баллок');

// lookup: failure is not absence; keys are validated, never a name search
const respond=(status,body)=>async()=>({status,ok:status>=200&&status<300,json:async()=>{if(body===undefined)throw new Error('x');return body;}});
assert.equal((await lookup({source:'tmdb',key:'62',fetchImpl:respond(200,tmdb)})).status,'found');
assert.equal((await lookup({source:'tmdb',key:'62',fetchImpl:respond(404,{})})).status,'absent');
for(const status of [429,500,503,403])assert.equal((await lookup({source:'tmdb',key:'62',fetchImpl:respond(status,{})})).status,'failed',String(status));
assert.equal((await lookup({source:'wikidata',key:'Q2680',fetchImpl:respond(200)})).reason,'bad_json');
assert.equal((await lookup({source:'wikidata',key:'Q2680',fetchImpl:async()=>{throw new TypeError('net');}})).status,'failed');
let called=false;const spy=async()=>{called=true;return respond(200,{})();};
for(const [source,key] of [['tmdb','62; drop'],['tmdb','../x'],['wikidata','Bruce Willis'],['imdb','nm1'],['tmdb','']])assert.equal((await lookup({source,key,fetchImpl:spy})).status,'malformed');
assert.equal(called,false,'an unproven key never reaches the network');
let seen;await lookup({source:'tmdb',key:'62',fetchImpl:async(url)=>{seen=url;return respond(404,{})();}});
assert.ok(seen.startsWith('https://api.themoviedb.org/3/person/62?'));
console.log('person enrichment sources: ok');
