// AIR-756: Person lookup by proven keys, offline with stub fetches.
import assert from 'node:assert/strict';
import {parseTmdbPerson,parseWikidataEntity,lookup} from '../src/person-enrichment-sources.js';
import {decideName,sufficient} from '../src/person-enrichment-plan.js';

const tmdb={id:62,name:'Bruce Willis',also_known_as:['Брюс Вилис','ブルース・ウィリス'],translations:{translations:[{iso_639_1:'ru',data:{name:'Брюс Уиллис'}},{iso_639_1:'fr',data:{name:'Bruce'}},{iso_639_1:'ru',data:{name:''}}]},external_ids:{wikidata_id:'Q2680',imdb_id:'nm0000246'}};
const parsed=parseTmdbPerson(tmdb,'62');
assert.equal(parsed.status,'found');assert.deepEqual(parsed.proof,{source:'tmdb',key:'62',entityId:'62',language:'ru',type:'person'});assert.deepEqual(parsed.externalIds,{wikidata:'Q2680',imdb_nm:'nm0000246'});
assert.deepEqual(parsed.candidates.filter(c=>c.kind==='ru_translation').map(c=>c.value),['Брюс Уиллис']);
assert.deepEqual(parsed.candidates.filter(c=>c.kind==='aka').map(c=>c.value),['Брюс Вилис','ブルース・ウィリス']);
const named=decideName({original:parsed.original,candidates:parsed.candidates});
assert.equal(named.display.value,'Брюс Уиллис');assert.ok(named.variants.some(a=>a.value==='Брюс Вилис'));assert.equal(named.original,'Bruce Willis');
assert.equal(parseTmdbPerson({id:7,name:'송강호'},'7').candidates[0].kind,'original');assert.equal(sufficient(parseTmdbPerson({id:7,name:'송강호'},'7').candidates[0]),false);assert.equal(parseTmdbPerson({id:7,name:'송강호'},'7').status,'found','a verified entity with only an original is found (the original is kept, the Russian name is a gap), never an absence');
{
 const r=parseTmdbPerson({id:62,name:'Bruce Willis',also_known_as:[],translations:{translations:[]}},62);assert.equal(r.status,'found');assert.equal(r.original,'Bruce Willis');assert.deepEqual(r.candidates.map(c=>c.kind),['original']);
 assert.equal(parseTmdbPerson({id:62},62).status,'unverified','a body with no name is malformed, never an absence');assert.equal(parseTmdbPerson({id:62},62).reason,'malformed_entity');
 const w=parseWikidataEntity({entities:{Q2680:{id:'Q2680',missing:''}}},'Q2680');assert.equal(w.status,'absent');assert.equal(w.reason,'entity_missing');assert.equal(w.proof,null,'a missing entity claims no entity proof');
 assert.equal(parseWikidataEntity({entities:{Q2680:{id:'Q2680'}}},'Q2680').status,'unverified','an entity without labels is a malformed shape');
 const empty=parseWikidataEntity({entities:{Q2680:{id:'Q2680',labels:{}}}},'Q2680');assert.equal(empty.status,'absent');assert.equal(empty.reason,'no_names');assert.equal(empty.proof.entityId,'Q2680','a valid empty entity is verified');
 const en=parseWikidataEntity({entities:{Q2680:{id:'Q2680',labels:{en:{value:'Bruce Willis'}}}}},'Q2680');assert.equal(en.status,'found');assert.equal(en.original,'Bruce Willis');
}
assert.equal(parseTmdbPerson({id:5,external_ids:{wikidata_id:'bogus',imdb_id:'x'}},'5').externalIds.wikidata,undefined);
// identity: another id, an empty object and any other shape are UNVERIFIED (a data problem), never an absence
const wrong=parseTmdbPerson({id:999,name:'Sandra Bullock',also_known_as:['Сандра Буллок']},'62');
assert.equal(wrong.status,'unverified');assert.equal(wrong.reason,'id_mismatch');assert.deepEqual(wrong.candidates,[]);
for(const body of [{},null,[],'x',{name:'No id',also_known_as:['Икс']}])assert.equal(parseTmdbPerson(body,'62').status,'unverified',JSON.stringify(body));
assert.equal(parseTmdbPerson({id:62},'bogus').reason,'bad_key');

const wd={entities:{Q2680:{labels:{ru:{value:'Брюс Уиллис'},en:{value:'Bruce Willis'}},aliases:{ru:[{value:'Брюс Вилис'},{value:'Брюс Уиллис'}]}}}};
const w=parseWikidataEntity(wd,'Q2680');
assert.equal(w.status,'found');assert.deepEqual(w.candidates.map(c=>c.kind),['ru_label','alias','original']);
assert.equal(parseWikidataEntity({entities:{Q1:{labels:{en:{value:'X'}}}}},'Q1').status,'found','an English-only entity keeps its original (no Russian name is a gap, not an absence)');
assert.equal(parseWikidataEntity({},'Q2680').status,'unverified');assert.equal(parseWikidataEntity(wd,'../x').status,'unverified');assert.equal(parseWikidataEntity({entities:{Q2680:{id:'Q1',labels:{ru:{value:'Икс'}}}}},'Q2680').reason,'id_mismatch');assert.equal(parseWikidataEntity(wd,'Q2680').proof.entityId,'Q2680');
const bullock=parseWikidataEntity({entities:{Q1:{labels:{ru:{value:'Сандра Буллок'}},aliases:{ru:[{value:'Сандра Баллок'}]}}}},'Q1');
assert.equal(decideName({candidates:bullock.candidates}).variants[0].value,'Сандра Баллок');

// lookup: failure is not absence; keys are validated, never a name search
const respond=(status,body)=>async()=>({status,ok:status>=200&&status<300,json:async()=>{if(body===undefined)throw new Error('x');return body;}});
const okLookup=await lookup({source:'tmdb',key:'62',fetchImpl:respond(200,tmdb)});
assert.equal(okLookup.status,'found');assert.equal(okLookup.proof.responseDigest.length,64);
assert.equal((await lookup({source:'tmdb',key:'62',fetchImpl:respond(200,{id:999,name:'Sandra Bullock',also_known_as:['Сандра Буллок']})})).status,'unverified','a 200 with another entity is not found');
assert.equal((await lookup({source:'tmdb',key:'62',fetchImpl:respond(200,{})})).status,'unverified','an empty 200 is not an absence');
assert.equal((await lookup({source:'tmdb',key:'62',fetchImpl:respond(404,{})})).status,'absent');
for(const status of [429,500,503,403])assert.equal((await lookup({source:'tmdb',key:'62',fetchImpl:respond(status,{})})).status,'failed',String(status));
assert.equal((await lookup({source:'wikidata',key:'Q2680',fetchImpl:respond(200)})).reason,'bad_json');
assert.equal((await lookup({source:'wikidata',key:'Q2680',fetchImpl:async()=>{throw new TypeError('net');}})).status,'failed');
let called=false;const spy=async()=>{called=true;return respond(200,{})();};
for(const [source,key] of [['tmdb','62; drop'],['tmdb','../x'],['wikidata','Bruce Willis'],['imdb','nm1'],['tmdb','']])assert.equal((await lookup({source,key,fetchImpl:spy})).status,'unverified');
assert.equal(called,false,'an unproven key never reaches the network');
let seen;await lookup({source:'tmdb',key:'62',fetchImpl:async(url)=>{seen=url;return respond(404,{})();}});
assert.ok(seen.startsWith('https://api.themoviedb.org/3/person/62?'));
console.log('person enrichment sources: ok');
