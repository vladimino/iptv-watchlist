// AIR-781 / ADR 0243 decision 2: the OPT-IN, Film-only Russian-first policy of resolveLocalization, and the value-bound language evidence that reaches it.
// Offline: the Wikidata answer is a stubbed fetch inside the real src/sources.js acquisition; no network, Worker, R2, D1 production, TMDB or model call.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {resolveLocalization,declaredLanguage,localizationInputsFromRows,AUTOMATIC_SOURCE_ORDER,POLICY_FIXED_ORDER,POLICY_FILM_RUSSIAN_FIRST} from '../src/localization-sources.js';
import {titleSourceOf,titleLanguageEvidence} from '../src/canonical-metadata-sync-producer.js';
import {PROJECTION_RESOLVER} from '../src/film-localization-projection.js';

const RU=value=>({language:'ru',languageBasis:'explicit',languageValue:value});
const auto=(source,value,provenance=null,observedAt='2026-12-01T00:00:00.000Z')=>({source,value,sourceVersion:'v1',provenance,observedAt});
const RF={policy:POLICY_FILM_RUSSIAN_FIRST};

// 1. INERT BY DEFAULT: no option is the fixed-order policy, whatever the provenance says; the resolver identity and order are the v1 ones. Film and Person callers alike.
{
 const input={automatic:[auto('letterboxd','The Matrix'),auto('tmdb','Matrix'),auto('wikidata','Матрица',RU('Матрица'),'2026-01-01T00:00:00.000Z')]};
 const old=resolveLocalization({automatic:input.automatic.map(({provenance,...rest})=>({...rest,provenance:null}))});
 const now=resolveLocalization(input);
 assert.deepEqual([now.source,now.value,now.tier],['letterboxd','The Matrix','automatic'],'declared evidence does not change the default winner');
 assert.deepEqual(now,{...old,provenance:now.provenance,held:now.held},'the default output has no language field and matches the evidence-free result');
 assert.ok(!('language' in now));
 assert.equal(resolveLocalization(input,{policy:POLICY_FIXED_ORDER}).source,'letterboxd');
 // A Person-shaped fixture (same function, no kind) keeps its old winner too.
 const person=resolveLocalization({automatic:[auto('wikidata','Майкл Манн',RU('Майкл Манн')),auto('tmdb','Michael Mann')]});
 assert.deepEqual([person.source,person.value],['tmdb','Michael Mann']);
 assert.equal(PROJECTION_RESOLVER.version,1);
 assert.deepEqual([...PROJECTION_RESOLVER.order],AUTOMATIC_SOURCE_ORDER);
 assert.ok(!('languageFirst' in PROJECTION_RESOLVER));
}
// 2. The opt-in policy: value-bound declared Russian beats unknown-language sources; losers held; no proven Russian keeps the fallback; none stays none.
{
 const r=resolveLocalization({automatic:[auto('letterboxd','The Matrix'),auto('tmdb','Matrix'),auto('wikidata','Матрица',RU('Матрица'),'2026-01-01T00:00:00.000Z')]},RF);
 assert.deepEqual([r.tier,r.source,r.value,r.language],['automatic','wikidata','Матрица','ru']);
 assert.deepEqual(r.held.map(h=>h.value).sort(),['Matrix','The Matrix']);
 const none=resolveLocalization({automatic:[auto('epg','Матрица'),auto('letterboxd','The Matrix')]},RF);
 assert.deepEqual([none.source,none.value,none.language],['letterboxd','The Matrix',null],'Cyrillic alone is not proof');
 assert.equal(resolveLocalization({automatic:[]},RF).tier,'none');
 assert.equal(resolveLocalization({automatic:[auto('tmdb','Matrix')]},RF).value,'Matrix');
 const two=resolveLocalization({automatic:[auto('wikidata','Матрица',RU('Матрица')),auto('tmdb','Матрица 2',RU('Матрица 2'))]},RF);
 assert.equal(two.source,'tmdb','two Russian candidates fall back to the fixed order');
}
// 3. Evidence validation: explicit, well-formed, VALUE-BOUND and a Russian letter (not any Cyrillic-block character).
{
 const ok=(value,provenance)=>declaredLanguage({value,provenance});
 assert.equal(ok('Матрица',RU('Матрица')),'ru');
 assert.equal(ok('Матрица',{language:'ru',languageBasis:'explicit'}),null,'no languageValue');
 assert.equal(ok('Матрица',RU('Другое')),null,'bound to another value');
 assert.equal(ok('Matrix',RU('Matrix')),null,'declared ru without a Russian letter');
 assert.equal(ok('҂҃',RU('҂҃')),null,'Cyrillic-block symbols are not letters');
 assert.equal(ok('Матрица',{...RU('Матрица'),languageBasis:'assumed'}),null);
 assert.equal(ok('Матрица',{...RU('Матрица'),language:'RU'}),null);
 assert.equal(ok('Matrix',{language:'en',languageBasis:'explicit',languageValue:'Matrix'}),'en');
 const r=resolveLocalization({automatic:[auto('letterboxd','The Matrix'),auto('wikidata','Matrix',RU('Matrix'))]},RF);
 assert.equal(r.source,'letterboxd');
}
// 4. Owner, reviewed and revoke stay above the automatic tier under both policies.
{
 const a=[auto('wikidata','Матрица',RU('Матрица'))];
 for(const options of [{},RF]){
  assert.deepEqual([resolveLocalization({owner:{value:'Нео'},automatic:a},options).tier,resolveLocalization({owner:{value:'Нео'},automatic:a},options).value],['owner','Нео']);
  assert.equal(resolveLocalization({reviewed:{value:'Матрица (рев.)'},automatic:a},options).tier,'reviewed');
  assert.equal(resolveLocalization({owner:null,automatic:a},options).tier,'automatic','a revoked owner value returns to the automatic tier');
  assert.ok(resolveLocalization({owner:{value:'Нео'},automatic:a},options).held.some(h=>h.value==='Матрица'&&h.reason==='owner_kept'));
 }
}
// 5. END TO END from the real acquisition: stubbed Wikidata answer -> src/sources.js localizeFilmTitles cache row -> titleSourceOf -> planned source ->
//    stored-row shape -> the same resolver. Legacy rows, a mismatched value or movie, and malformed evidence stay unknown.
{
 const names=[];
 const ctx=vm.createContext({FILM_TITLE_DICTIONARY:[],PERSON_NAME_DICTIONARY:[],Date,Map,Set,JSON,Object,URL,URLSearchParams,AbortSignal,structuredClone,Response,Request,
  fetch:async url=>{names.push(String(url));return {ok:true,json:async()=>({results:{bindings:[{tmdb:{value:'1656'},ru:{value:'Схватка'},film:{value:'http://www.wikidata.org/entity/Q202001'}},{tmdb:{value:'7'},ru:{value:'Ascii only'},film:{value:'http://www.wikidata.org/entity/Q9'}}]}})};}});
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8')+'\n'+fs.readFileSync('src/sources.js','utf8'),ctx);
 const film={id:'28nq',tmdbId:'1656',title:'Heat',original:'Heat',aliases:[],directors:[],actors:[],metadataAt:'2026-12-02T00:00:00.000Z'};
 const cache={};
 await vm.runInContext('localizeFilmTitles',ctx)([film],cache,'off');
 assert.ok(names.length===1&&/LANG\(\?ru\)%3D%22ru%22|LANG\(\?ru\)=/.test(decodeURIComponent(names[0]).replace(/\+/g,' ')),'the acquisition asks Wikidata for the Russian label');
 const row=cache['28nq'];
 assert.equal(row.title,'Схватка');
 assert.deepEqual(JSON.parse(JSON.stringify(row.titleLanguage)),{tag:'ru',basis:'explicit',value:'Схватка',tmdbId:'1656'});
 const source=titleSourceOf(film,cache).source;
 assert.deepEqual(JSON.parse(JSON.stringify(source.provenance)),{sources:['https://www.wikidata.org/wiki/Q202001'],language:'ru',languageBasis:'explicit',languageValue:'Схватка'});
 // The stored source row the fenced writer would hold, read back through the same input builder, then the same resolver.
 const stored={id:'film:tmdb:1656',source:source.source,value:source.value,source_version:source.sourceVersion,provenance_json:JSON.stringify(source.provenance),observed_at:source.observedAt};
 const letterboxd={id:'film:tmdb:1656',source:'letterboxd',value:'Heat',source_version:'v',provenance_json:null,observed_at:'2026-12-03T00:00:00.000Z'};
 const input=localizationInputsFromRows(['film:tmdb:1656'],[],[stored,letterboxd]).get('film:tmdb:1656');
 assert.equal(resolveLocalization(input).value,'Heat','default policy: unchanged winner');
 const ru=resolveLocalization(input,RF);
 assert.deepEqual([ru.value,ru.source,ru.language],['Схватка','wikidata','ru']);
 // Legacy cache row: no evidence, provenance exactly as before, language unknown.
 const legacy={'28nq':{tmdbId:'1656',title:'Схватка',status:'provisional',sources:['https://www.wikidata.org/wiki/Q202001']}};
 assert.deepEqual(JSON.parse(JSON.stringify(titleSourceOf(film,legacy).source.provenance)),{sources:['https://www.wikidata.org/wiki/Q202001']});
 // Mismatched value, mismatched movie, malformed or non-explicit evidence: no language is carried.
 const bad=over=>titleLanguageEvidence(film,{...row,titleLanguage:{...row.titleLanguage,...over}});
 assert.deepEqual(bad({value:'Другое'}),{});
 assert.deepEqual(bad({tmdbId:'999'}),{});
 assert.deepEqual(bad({basis:'assumed'}),{});
 assert.deepEqual(bad({tag:'en'}),{});
 assert.deepEqual(titleLanguageEvidence({...film,tmdbId:'999'},row),{});
 assert.deepEqual(titleLanguageEvidence(film,{...row,titleLanguage:'ru'}),{});
 // A reviewed row is not an automatic source at all.
 assert.equal(titleSourceOf(film,{'28nq':{...row,status:'reviewed'}}),null);
 // The non-Russian-letter Wikidata binding is rejected at acquisition, as before (no row, so no evidence).
 const other={id:'x',tmdbId:'7',title:'T',original:'T',aliases:[],directors:[],actors:[]},c2={};
 await vm.runInContext('localizeFilmTitles',ctx)([other],c2,'off');
 assert.equal(c2.x,undefined);
}
console.log('localization-russian-first: ok');
