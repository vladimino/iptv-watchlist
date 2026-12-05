// AIR-781 / ADR 0243 decision 2: the Russian-first policy of the automatic tier of resolveLocalization. Pure, offline: no Worker, R2, TMDB, Wikidata or model call.
import assert from 'node:assert/strict';
import {resolveLocalization,declaredLanguage,AUTOMATIC_SOURCE_ORDER} from '../src/localization-sources.js';
import {PROJECTION_RESOLVER} from '../src/film-localization-projection.js';

const RU={language:'ru',languageBasis:'explicit'};
const auto=(source,value,provenance=null,observedAt='2026-12-01T00:00:00.000Z')=>({source,value,sourceVersion:'v1',provenance,observedAt});
const resolve=input=>resolveLocalization(input);

// 1. A declared Russian candidate beats a higher-ranked source of unknown language, whatever the clocks say; the loser is held, never discarded.
{
 const r=resolve({automatic:[auto('letterboxd','The Matrix'),auto('tmdb','Matrix'),auto('wikidata','Матрица',RU,'2026-01-01T00:00:00.000Z')]});
 assert.deepEqual([r.tier,r.source,r.value,r.language],['automatic','wikidata','Матрица','ru']);
 assert.deepEqual(r.held.map(h=>h.value).sort(),['Matrix','The Matrix']);
}
// 2. No proven Russian source: the existing fixed order and fallback are unchanged, and no language is claimed (unknown is not English).
{
 const r=resolve({automatic:[auto('epg','Матрица'),auto('letterboxd','The Matrix')]});
 assert.deepEqual([r.source,r.value,r.language],['letterboxd','The Matrix',null],'a Cyrillic value with no declared language is not promoted');
 assert.equal(resolve({automatic:[auto('tmdb','Matrix')]}).value,'Matrix');
 assert.equal(resolve({automatic:[]}).tier,'none','missing title stays typed none, nothing invented');
}
// 3. A declaration is only trusted when explicit, well-formed and consistent with the value.
{
 assert.equal(declaredLanguage({value:'Матрица',provenance:RU}),'ru');
 assert.equal(declaredLanguage({value:'Matrix',provenance:RU}),null,'declared ru without Cyrillic is not Russian');
 assert.equal(declaredLanguage({value:'Матрица',provenance:{language:'ru',languageBasis:'assumed'}}),null);
 assert.equal(declaredLanguage({value:'Матрица',provenance:{language:'RU',languageBasis:'explicit'}}),null);
 assert.equal(declaredLanguage({value:'Matrix',provenance:{language:'en',languageBasis:'explicit'}}),'en');
 assert.equal(declaredLanguage({value:'Матрица',provenance:null}),null);
 const r=resolve({automatic:[auto('letterboxd','The Matrix'),auto('wikidata','Matrix',RU)]});
 assert.equal(r.source,'letterboxd','a mislabelled Russian candidate does not win');
}
// 4. Two Russian candidates fall back to the existing order, then recency.
{
 const r=resolve({automatic:[auto('wikidata','Матрица',RU),auto('tmdb','Матрица: перезагрузка',RU)]});
 assert.equal(r.source,'tmdb');
}
// 5. Owner and reviewed tiers stay above, and a lower tier never replaces them (owner apply, reviewed, revoke = owner null).
{
 const auto2=[auto('wikidata','Матрица',RU)];
 assert.deepEqual([resolve({owner:{value:'Нео'},automatic:auto2}).tier,resolve({owner:{value:'Нео'},automatic:auto2}).value],['owner','Нео']);
 assert.equal(resolve({reviewed:{value:'Матрица (рев.)'},automatic:auto2}).tier,'reviewed');
 assert.equal(resolve({owner:null,automatic:auto2}).tier,'automatic','a revoked owner value returns to the automatic Russian value');
 assert.ok(resolve({owner:{value:'Нео'},automatic:auto2}).held.some(h=>h.value==='Матрица'&&h.reason==='owner_kept'));
}
// 6. The resolver identity changed, so a stored projection built by the old policy is stale for the existing bounded reconciler, and the order itself is untouched.
assert.equal(PROJECTION_RESOLVER.version,2);
assert.equal(PROJECTION_RESOLVER.languageFirst,'ru');
assert.deepEqual([...PROJECTION_RESOLVER.order],AUTOMATIC_SOURCE_ORDER);
console.log('localization-russian-first: ok');
