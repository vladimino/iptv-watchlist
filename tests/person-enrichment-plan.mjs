// AIR-756: the pure Person Enrichment planner (keys, name hierarchy, AI eligibility, fairness, retry). Offline.
import assert from 'node:assert/strict';
import {personKeys,PERSON_KEY_PREFIX,decideName,sufficient,mayReplace,aiEligible,cohortOf,personClass,nextLane,pickInLane,retryAt,recheckAt,causeDigest,planWork,TRANSPORT_DELAYS_MS} from '../src/person-enrichment-plan.js';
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

// hierarchy: owner > external > ai > bridge > missing
const ext={value:'Брюс Уиллис',source:'wikidata',kind:'ru_label'};
const ai={value:'Бруце Вилис',source:'ai',kind:'ru_translation'};
const bridge={value:'Вилис',source:'bridge'};
const owner={value:'Брюс Уиллис (владелец)',source:'owner'};
assert.equal(decideName({candidates:[bridge,ai,ext,owner]}).display.value,owner.value);
assert.equal(decideName({candidates:[bridge,ai,ext]}).display.source,'wikidata');
assert.equal(decideName({candidates:[bridge,ai]}).class,'ai');
assert.equal(decideName({candidates:[bridge]}).class,'bridge');
assert.equal(decideName({candidates:[]}).class,'missing');
// originals and aliases are preserved (Willis, Bullock)
const willis=decideName({original:'Bruce Willis',candidates:[ext,{value:'Брюс Уиллис',source:'tmdb',kind:'ru_translation'},{value:'Брюс Вилис',source:'wikidata',kind:'alias'},{value:'Bruce Willis',source:'tmdb',kind:'original'}]});
assert.equal(willis.original,'Bruce Willis');
assert.deepEqual(willis.aliases.map(a=>a.value),['Брюс Вилис','Bruce Willis']);
const bullock=decideName({original:'Sandra Bullock',candidates:[{value:'Сандра Буллок',source:'wikidata',kind:'ru_label'},{value:'Сандра Баллок',source:'wikidata',kind:'alias'}]});
assert.equal(bullock.display.value,'Сандра Буллок');assert.equal(bullock.aliases[0].value,'Сандра Баллок');
// scripts: Hangul, Thai, Chinese, Japanese are never a Russian display name, they stay as originals and aliases
for(const original of ['송강호','ทอนี่ จา','周润发','渡辺謙']){
 const result=decideName({original,candidates:[{value:original,source:'tmdb',kind:'original'}]});
 assert.equal(result.display,null,original);assert.equal(result.original,original);assert.equal(sufficient({value:original,source:'tmdb',kind:'original'}),false);
 assert.equal(aiEligible({cohort:'history',hasSufficientName:false,lookups:{tmdb:'done',wikidata:'absent'},original}).eligible,true,original+' needs the fallback');
}
// multilingual ids and romanization: a Latin-only external name is not sufficient
assert.equal(sufficient({value:'Song Kang-ho',source:'wikidata',kind:'alias'}),false);
assert.equal(sufficient({value:'Сон Кан Хо',source:'wikidata',kind:'ru_label'}),true);
assert.equal(sufficient(owner),true);assert.equal(sufficient(ai),false);assert.equal(sufficient(bridge),false);

// replacement: owner is protected, never downgraded
assert.equal(mayReplace({value:'X',class:'owner'},ext),false);
assert.equal(mayReplace({value:'X',class:'owner'},owner),true);
assert.equal(mayReplace({value:'Вилис',class:'bridge'},ai),true);
assert.equal(mayReplace({value:'Брюс Уиллис',class:'external'},ai),false);
assert.equal(mayReplace(null,bridge),true);

// AI eligibility
const base={cohort:'history',hasSufficientName:false,lookups:{tmdb:'done',wikidata:'absent'},original:'Foo Bar'};
assert.equal(aiEligible(base).eligible,true);
assert.equal(aiEligible({...base,hasSufficientName:true}).reason,'sufficient_name');
assert.equal(aiEligible({...base,cohort:'live'}).reason,'not_historical');
assert.equal(aiEligible({...base,cohort:'new'}).reason,'not_historical');
assert.equal(aiEligible({...base,lookups:{tmdb:'failed',wikidata:'done'}}).reason,'lookups_unanswered');
assert.equal(aiEligible({...base,lookups:{tmdb:'pending',wikidata:'done'}}).reason,'lookups_unanswered');
assert.equal(aiEligible({...base,original:' '}).reason,'no_original');
assert.equal(aiEligible({...base,aiVersion:'v1',currentVersion:'v1'}).reason,'already_current');
assert.equal(aiEligible({...base,aiVersion:'v1',currentVersion:'v2'}).eligible,true);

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
