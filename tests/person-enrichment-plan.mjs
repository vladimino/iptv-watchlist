// AIR-756: the pure Person Enrichment planner (keys, name hierarchy, AI eligibility, fairness, retry). Offline.
import assert from 'node:assert/strict';
import {candidateOfFact,personKeys,PERSON_KEY_PREFIX,decideName,sufficient,mayReplace,aiEligible,rankOf,cohortOf,personClass,nextLane,pickInLane,retryAt,recheckAt,causeDigest,planWork,TRANSPORT_DELAYS_MS} from '../src/person-enrichment-plan.js';
import {unitKeys} from '../src/catalog-enrichment-units.js';

// disjoint receipt namespace
const P='person:tmdb_actor/62';
for(const key of [personKeys.name(P,'tmdb'),personKeys.name(P,'wikidata'),personKeys.ai(P,'v1'),personKeys.portrait(P,'tmdb')]){
 assert.ok(key.startsWith(PERSON_KEY_PREFIX));
 assert.ok(!key.startsWith('enrich:person:'));
 assert.ok(!key.startsWith('enrich:film:'));
}
assert.notEqual(personKeys.name(P,'tmdb'),unitKeys.person(P));
assert.equal(new Set([personKeys.name(P,'tmdb'),personKeys.name(P,'wikidata'),personKeys.ai(P,'v1'),personKeys.ai(P,'v2'),personKeys.portrait(P,'tmdb')]).size,5);

// ONE ranking contract: owner > Wikidata ru label > TMDB ru translation > TMDB Cyrillic AKA > validated AI (AIR-980: the dictionary-era bridge tier is retired)
const wdLabel={value:'Брюс Уиллис',source:'wikidata',kind:'ru_label'};
const tmdbTr={value:'Брюс Вилис',source:'tmdb',kind:'ru_translation'};
const tmdbAka={value:'Брюс Уиллис (AKA)',source:'tmdb',kind:'aka'};
const ai={value:'Бруце Вилис',source:'ai',kind:'ru_translation',validated:true};
const bridge={value:'Вилис',source:'bridge',kind:'bridge'}; // AIR-980: no such tier any more; kept as a counter-example
const owner={value:'Брюс Уиллис (владелец)',source:'owner',kind:'owner'};
// PERSISTED facts, in the shape the shared policy reads back (typed kind, value-bound language, identity-verified response proof; AI bound to value and input)
const PROOF={key:'Q2680',responseDigest:'a'.repeat(64)};
const fx=over=>({recordId:'r1',origin:'source',status:'provisional',authority:null,observedAt:'2026-12-01T00:00:00.000Z',...over});
const ru=value=>({language:'ru',languageBasis:'explicit',languageValue:value});
const wdFact=(value='Брюс Уиллис')=>fx({source:'wikidata',value,language:'ru',provenance:{kind:'ru_label',proof:PROOF,...ru(value)}});
const tmdbFact=(value='Брюс Вилис',kind='ru_translation')=>fx({source:'tmdb',value,language:'ru',provenance:{kind,proof:{key:'62',responseDigest:'b'.repeat(64)},...ru(value)}});
const aiFactOf=(value='Бруце Вилис',over={})=>fx({source:'ai',value,language:'ru',provenance:{validated:true,kind:'ru_translation',model:'m',promptVersion:'pn-ai-1',inputDigest:'c'.repeat(64),acceptedValue:value,confidence:'high',quality:'shape_only',...ru(value),...over}});
const ownerFact=(value,observedAt='2026-12-01T00:00:00.000Z',recordId='o1')=>fx({origin:'dimension',status:'reviewed',authority:'owner',source:'owner',value,observedAt,recordId});
const bridgeFact=(value='Вилис')=>fx({origin:'dimension',status:'provisional',source:'dictionary',value});
assert.equal(decideName({candidates:[bridge,ai,tmdbAka,tmdbTr,wdLabel,owner]}).display.value,owner.value);
assert.equal(decideName({candidates:[bridge,ai,tmdbAka,tmdbTr,wdLabel]}).display.tier,'wikidata_ru_label');
assert.equal(decideName({candidates:[bridge,ai,tmdbAka,tmdbTr]}).display.tier,'tmdb_ru_translation');
assert.equal(decideName({candidates:[bridge,ai,tmdbAka]}).display.tier,'tmdb_aka');
assert.equal(decideName({candidates:[bridge,ai]}).display.tier,'ai');
assert.equal(decideName({candidates:[bridge]}).class,'missing');assert.equal(decideName({candidates:[bridge]}).display,null);assert.equal(rankOf(bridge),0);
assert.equal(decideName({candidates:[]}).class,'missing');
// provider ordering is independent of arrival order (TMDB AKA first, Wikidata ru label second, and the reverse)
for(const order of [[{value:'Брюс Вилис',source:'tmdb',kind:'aka'},wdLabel],[wdLabel,{value:'Брюс Вилис',source:'tmdb',kind:'aka'}]]){
 const result=decideName({candidates:order});
 assert.equal(result.display.value,'Брюс Уиллис');assert.equal(result.variants[0].value,'Брюс Вилис');
}
// a raw (unvalidated) AI value, an unknown source or kind never ranks and never displays
const raw={value:'Неверный Latin x',source:'ai',kind:'ru_translation'};
assert.equal(rankOf(raw),0);assert.equal(decideName({candidates:[raw,bridge]}).display,null);assert.equal(decideName({candidates:[raw]}).display,null);
assert.equal(decideName({candidates:[raw]}).variants.length,0,'an unvalidated AI value is not even a variant');
for(const bad of [{value:'Икс',source:'mystery',kind:'ru_label'},{value:'Икс',source:'wikidata',kind:'alias'},{value:'Икс',source:'tmdb',kind:'original'}])assert.equal(decideName({candidates:[bad]}).display,null,JSON.stringify(bad));
// an original is never promoted by Cyrillic alone, and a Cyrillic AKA from a Latin-only source tier needs Cyrillic
assert.equal(decideName({candidates:[{value:'Брюс',source:'tmdb',kind:'original'}]}).display,null);
assert.equal(decideName({candidates:[{value:'Bruce',source:'tmdb',kind:'aka'}]}).display,null);
// same-rank different values: one display, the other is a recorded conflict AND a variant
const tie=decideName({candidates:[{value:'Б',source:'wikidata',kind:'ru_label'},{value:'А',source:'wikidata',kind:'ru_label'}]});
assert.equal(tie.display.value,'А');assert.deepEqual(tie.conflicts.map(c=>c.value),['Б']);assert.equal(tie.variants[0].value,'Б');
// originals and variants survive independently of the display (Willis, Bullock)
const willis=decideName({original:'Bruce Willis',candidates:[wdLabel,tmdbTr,{value:'Брюс Вилис',source:'wikidata',kind:'alias'},{value:'Bruce Willis',source:'tmdb',kind:'original'}]});
assert.equal(willis.original,'Bruce Willis');assert.deepEqual(willis.variants.map(a=>a.value).sort(),['Bruce Willis','Брюс Вилис'].sort());
const bullock=decideName({original:'Sandra Bullock',candidates:[{value:'Сандра Буллок',source:'wikidata',kind:'ru_label'},{value:'Сандра Баллок',source:'wikidata',kind:'alias'}]});
assert.equal(bullock.display.value,'Сандра Буллок');assert.equal(bullock.variants[0].value,'Сандра Баллок');
// Hangul, Thai, Chinese, Japanese: originals are kept as variants, never a Russian display, never sufficient
for(const original of ['송강호','ทอนี่ จา','周润发','渡辺謙']){
 const result=decideName({original,candidates:[{value:original,source:'tmdb',kind:'original'}]});
 assert.equal(result.display,null,original);assert.equal(result.original,original);assert.equal(result.variants[0].value,original);
 assert.equal(sufficient({value:original,source:'tmdb',kind:'original'}),false);
 assert.equal(aiEligible({cohort:'history',effective:null,keys:{tmdb_person:'1',wikidata:null},lookups:{tmdb:'done'},original,inputDigest:'d'}).eligible,true,original);
}
assert.equal(sufficient({value:'Song Kang-ho',source:'wikidata',kind:'ru_label'}),false,'Latin is not a Russian display name');
assert.equal(sufficient(wdLabel),true);assert.equal(sufficient(tmdbAka),true);assert.equal(sufficient(owner),true);assert.equal(sufficient(ai),false);assert.equal(sufficient(bridge),false);

// replacement: the STORED display is a persisted fact, mapped by the shared policy first; strictly higher tier only; the owner is protected; equal and lower never replace
assert.equal(mayReplace(ownerFact('X'),wdLabel),false);
assert.equal(mayReplace(ownerFact('X'),{value:'Y',source:'owner',kind:'owner'}),true);
assert.equal(mayReplace(ownerFact('X'),{value:'X',source:'owner',kind:'owner'}),false);
assert.equal(mayReplace(wdFact(),tmdbTr),false,'a lower external tier never replaces Wikidata');
assert.equal(mayReplace(wdFact(),{...wdLabel,value:'Брюс Уиллис'}),false,'an equal display is a no-op');
assert.equal(mayReplace(tmdbFact(),wdLabel),true);assert.equal(mayReplace(bridgeFact(),ai),true);assert.equal(candidateOfFact(bridgeFact()),null);assert.equal(mayReplace(aiFactOf(),tmdbAka),true);assert.equal(mayReplace(tmdbFact('Брюс Уиллис (AKA)','aka'),ai),false);
assert.equal(mayReplace(null,bridge),false);assert.equal(mayReplace(null,raw),false);
// an UNMAPPABLE stored fact (unverified Wikidata label, AI name without value-bound proof) protects nothing
assert.equal(mayReplace(fx({source:'wikidata',value:'Имя',language:'ru',provenance:{kind:'ru_label'}}),tmdbTr),true,'an unverified label is not a protected display');
assert.equal(mayReplace(aiFactOf('Имя',{inputDigest:undefined}),tmdbAka),true);

// the NEWEST same-rank owner decision wins (ADR 0236), whatever the value order or arrival order; older owner values stay as variants with provenance, never as a conflict
{
 const a=candidateOfFact(ownerFact('А старое','2026-01-01T00:00:00.000Z','o-a')),b=candidateOfFact(ownerFact('Я новое','2026-12-01T00:00:00.000Z','o-b'));
 for(const order of [[a,b],[b,a]]){const r=decideName({candidates:order});assert.equal(r.display.value,'Я новое');assert.deepEqual(r.conflicts,[]);assert.deepEqual(r.variants.map(v=>v.value),['А старое']);}
 const c=decideName({candidates:[{value:'Икс',source:'tmdb',kind:'ru_translation'},{value:'Игрек',source:'tmdb',kind:'ru_translation'}]});assert.equal(c.conflicts.length,1,'equal non-owner ranks still conflict');
}
// persisted fact -> candidate: the ONE shared mapping (src/domain/person-name-policy.js)
{
 assert.equal(candidateOfFact(ownerFact('Имя')).source,'owner');
 assert.equal(candidateOfFact(wdFact()).kind,'ru_label');assert.equal(candidateOfFact(tmdbFact()).kind,'ru_translation');assert.equal(candidateOfFact(tmdbFact('Икс (AKA)','aka')).kind,'aka');
 assert.equal(rankOf(candidateOfFact(aiFactOf())),60);
 // the exact review counterexamples: an AI name without the input digest / accepted-value binding is NOT a name; an unverified Wikidata label is not sufficient and does not block the fallback
 assert.equal(candidateOfFact(aiFactOf('Чужое имя',{inputDigest:undefined})),null,'model + prompt version alone are not proof');
 assert.equal(candidateOfFact(aiFactOf('Чужое имя',{acceptedValue:'Другое имя'})),null,'the proof is bound to the stored value');
 assert.equal(candidateOfFact(aiFactOf('Чужое имя',{validated:false})),null);
 assert.equal(candidateOfFact(fx({source:'wikidata',value:'Имя',language:'ru',provenance:{kind:'ru_label'}})),null,'an external label without the identity-verified response proof is not a name');
 assert.equal(candidateOfFact(fx({source:'wikidata',value:'Имя',language:null,provenance:{kind:'ru_label',proof:PROOF}})),null,'without value-bound Russian language evidence');
 assert.equal(candidateOfFact(fx({source:'mystery',value:'Имя'})),null);
 assert.equal(aiEligible({...{cohort:'history',keys:{tmdb_person:null,wikidata:null},lookups:{},original:'Foo',inputDigest:'d'},effectiveFact:fx({source:'wikidata',value:'Имя',language:'ru',provenance:{kind:'ru_label'}})}).eligible,true,'an unverified stored label blocks nothing');
 assert.equal(aiEligible({cohort:'history',keys:{tmdb_person:null,wikidata:null},lookups:{},original:'Foo',inputDigest:'d',effectiveFact:wdFact()}).reason,'sufficient_name','a verified label is sufficient');
}

// AI eligibility: explicit answers for every APPLICABLE verified lookup, current sufficiency, exact input digest
const base={cohort:'history',effective:null,keys:{tmdb_person:'62',wikidata:'Q1'},lookups:{tmdb:'done',wikidata:'absent'},original:'Foo Bar',inputDigest:'d1'};
assert.equal(aiEligible(base).eligible,true);
assert.equal(aiEligible({...base,lookups:{}}).reason,'lookups_unanswered','keys present, no recorded answer');
assert.equal(aiEligible({...base,lookups:{tmdb:'done'}}).reason,'lookups_unanswered');
assert.equal(aiEligible({...base,lookups:{tmdb:'done',wikidata:'mystery'}}).reason,'lookups_unanswered','an arbitrary status never passes');
assert.equal(aiEligible({...base,lookups:{tmdb:'failed',wikidata:'done'}}).reason,'lookups_unanswered');
assert.equal(aiEligible({...base,keys:{tmdb_person:null,wikidata:null},lookups:{}}).eligible,true,'a PROVEN empty inventory means the lookups are not applicable');
assert.equal(aiEligible({...base,keys:{},lookups:{}}).reason,'inventory_unknown','a missing inventory is missing facts, not evidence of absence');
assert.equal(aiEligible({cohort:'history',original:'Bruce Willis',inputDigest:'x'}).reason,'inventory_unknown');
assert.equal(aiEligible({...base,keys:{tmdb_person:'62'},lookups:{}}).reason,'inventory_unknown','the writer\'s key names are the contract; a half inventory is unknown');
assert.equal(aiEligible({...base,keys:{tmdb:'62',wikidata:null},lookups:{tmdb:'done'}}).reason,'inventory_unknown','the old untyped key name is not an inventory');
assert.equal(aiEligible({...base,keys:{tmdb_person:'62',wikidata:null},lookups:{tmdb:'done'}}).eligible,true,'only the applicable lookup is required');
assert.equal(aiEligible({...base,effectiveFact:wdFact()}).reason,'sufficient_name');
assert.equal(aiEligible({...base,effectiveFact:bridgeFact()}).eligible,true,'a dictionary-era row is no stored display: the AI fallback stays eligible (AIR-980)');
assert.equal(aiEligible({...base,effectiveFact:aiFactOf()}).eligible,true,'a validated AI name never stops a re-run of a new input');
for(const bad of ['',' ','abc','0','Q','q1','12x',{},7])assert.equal(aiEligible({...base,keys:{tmdb_person:bad,wikidata:null},lookups:{tmdb:'done'}}).reason,'inventory_unknown','an invalid typed key is not a proven absence: '+JSON.stringify(bad));
assert.equal(aiEligible({...base,keys:{tmdb_person:'',wikidata:''},lookups:{}}).reason,'inventory_unknown','empty strings are not proven absence');
assert.equal(aiEligible({...base,keys:{tmdb_person:null,wikidata:'12'},lookups:{}}).reason,'inventory_unknown');
assert.equal(aiEligible({...base,cohort:'live'}).reason,'not_historical');assert.equal(aiEligible({...base,cohort:'new'}).reason,'not_historical');
assert.equal(aiEligible({...base,original:' '}).reason,'no_original');
assert.equal(aiEligible({...base,inputDigest:null}).reason,'no_input_digest');
assert.equal(aiEligible({...base,answeredDigest:'d1'}).reason,'already_current');
assert.equal(aiEligible({...base,answeredDigest:'d0'}).eligible,true,'a different input digest is a new input');

// cohorts and fairness: no Film starvation, Person history shares the background lane only
assert.equal(cohortOf({liveCredit:true}),'live');
assert.equal(cohortOf({admittedAt:'2026-12-02T00:00:00.000Z',cutoffAt:'2026-12-01T00:00:00.000Z'}),'new');
assert.equal(cohortOf({admittedAt:'2026-11-01T00:00:00.000Z',cutoffAt:'2026-12-01T00:00:00.000Z'}),'history');
assert.equal(personClass('live'),'live');assert.equal(personClass('new'),'live');assert.equal(personClass('history'),'background');
{
 // a million history Persons and a steady stream of live Films: simulate 800 committed units
 let live=0,background=0,filmBackgroundWins=0;
 for(let i=0;i<800;i++){
  const lane=nextLane({filmLive:true,filmBackground:true,personLive:false,personHistory:true,committedLive:live,committedBackground:background});
  if(lane==='background')background++;else live++;
 }
 assert.ok(background>=90&&background<=110,'about one unit in eight is background: '+background);
 assert.equal(nextLane({filmLive:false,filmBackground:false,personLive:false,personHistory:false}),null);
 assert.equal(nextLane({filmLive:false,filmBackground:false,personLive:false,personHistory:true}),'background');
 // inside a lane a Film is never starved by Person work
 let film=0,person=0;
 for(let i=0;i<400;i++){const who=pickInLane({filmDue:true,personDue:true,committedFilm:film,committedPerson:person});if(who==='person')person++;else film++;}
 assert.ok(film>person*2,'films keep the larger share: '+film+'/'+person);
 assert.equal(pickInLane({filmDue:false,personDue:false}),null);assert.equal(pickInLane({filmDue:true,personDue:false}),'film');assert.equal(pickInLane({filmDue:false,personDue:true}),'person');
}

// retry and recheck
const now='2026-12-05T10:00:00.000Z';
assert.equal(retryAt(now,1),'2026-12-05T10:01:00.000Z');
assert.equal(retryAt(now,99),new Date(Date.parse(now)+TRANSPORT_DELAYS_MS.at(-1)).toISOString());
assert.equal(recheckAt(now,'bogus'),null);assert.ok(recheckAt(now,'complete')>now);

// idempotent cause digest and nothing while the scope is off
assert.equal(await causeDigest({a:1,b:['x']}),await causeDigest({a:1,b:['x']}));
assert.notEqual(await causeDigest({a:1}),await causeDigest({a:2}));
assert.deepEqual(planWork({scope:null,persons:[1]}),{work:[],reason:'scope_off'});
assert.deepEqual(planWork({scope:{activated:1,enabled:0},persons:[1]}).work,[]);
assert.deepEqual(planWork({scope:{activated:0,enabled:0},persons:[1]}).work,[]);
assert.deepEqual(planWork({scope:{activated:1,enabled:1},persons:[1]}).work,[1]);
console.log('person enrichment plan: ok');
