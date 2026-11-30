// AIR-649: the permanent film page embeds FilmAggregate sections and does not state a negative the section did not prove.
import assert from 'node:assert/strict';
import {applyProvedFacts,embedAggregate} from '../src/catalog-film-aggregate.js';

const page=()=>({id:'tmdb_7',tmdbId:'7',canonicalIdentity:'tmdb:7',title:'Kept',directors:[{id:'tmdb_director/1',name:'Dir'}],actors:[{id:'tmdb_actor/1',name:'Act'}],shows:[],actualRating:null,watched:false,prediction:null,creditsPartial:undefined});
const found=sections=>({contract:'film-aggregate/v1',identity:{verdict:'found',permalink:'/film/tmdb_7'},...sections,history:{status:'limited',href:'/api/enrichment/history?filmId=tmdb_7'}});

const embedded=embedAggregate(found({personal:{status:'partial',fields:{watched:{status:'unknown'},rating:{status:'partial',values:[{value:4}]}}},predictions:{status:'partial',coverage:{status:'incomplete',reason:'unresolved_candidate'}},availability:{status:'unknown',reason:'no_authorized_alias'},display:{status:'partial',credits:{status:'partial',items:[{role:'director',name:'Dir'}]}},watchlist:{status:'unknown',source:{member:'unknown',reason:'source_held'},lag:true}}));
assert.equal(embedded.history,undefined,'history is not migrated onto this consumer');
assert.equal(embedded.identity.permalink,'/film/tmdb_7','the public permalink stays on the identity');
assert.equal(embedded.watchlist.lag,true);
const partial=applyProvedFacts(page(),embedded);
assert.equal(Object.hasOwn(partial,'watched'),false,'unknown watched is not false');
assert.equal(Object.hasOwn(partial,'actualRating'),false,'a partial rating is not null and not a single current value');
assert.equal(Object.hasOwn(partial,'prediction'),false,'incomplete coverage does not publish one forecast as the forecast');
assert.equal(partial.showsUnknown,true);
assert.equal(Object.hasOwn(partial,'shows'),false,'unknown availability is not an empty show list');
assert.deepEqual(partial.directors,[{id:'tmdb_director/1',name:'Dir'}],'the canonical role list is not replaced by the 60-cap display selection');
assert.equal(partial.creditsPartial,undefined,'a truncated aggregate credit page does not mark the canonical 200-per-role read partial');

const proved=applyProvedFacts(page(),embedAggregate(found({
 personal:{status:'present',fields:{watched:{status:'present',value:true},rating:{status:'absent'}}},
 predictions:{status:'absent',reason:'none'},
 availability:{status:'present',current:[]},
})));
assert.deepEqual([proved.watched,proved.actualRating,proved.prediction,proved.shows,proved.showsUnknown],[true,null,null,[],undefined],'proved values stay: watched, no rating, no forecast, no current shows');

const conflict=applyProvedFacts(page(),embedAggregate(found({personal:{status:'conflict',fields:{watched:{status:'conflict',values:[{value:true},{value:false}]},rating:{status:'conflict',values:[{value:4},{value:5}]}}},predictions:{status:'conflict',current:[{predictedRating:3},{predictedRating:4}]}})));
assert.equal(Object.hasOwn(conflict,'watched'),false);
assert.equal(Object.hasOwn(conflict,'actualRating'),false);
assert.equal(Object.hasOwn(conflict,'prediction'),false,'two current values are not collapsed');

for(const verdict of ['retired','conflict','absent']){
 const body=embedAggregate({contract:'film-aggregate/v1',identity:{verdict,reason:verdict},display:{status:'present'}});
 assert.equal(body.display,undefined,verdict+' carries no section');
 assert.deepEqual(applyProvedFacts(page(),body).watched,false,'a non-found identity does not rewrite the catalog page');
}
const moved=embedAggregate({contract:'film-aggregate/v1',identity:{verdict:'unavailable',reason:'identity_moved'}});
assert.equal(moved.personal,undefined);
assert.equal(applyProvedFacts(page(),moved).title,'Kept');

console.log('catalog-film-aggregate: sections embed without history; unknown, partial and conflict are not false, null or empty; proved negatives stay; canonical credits are not replaced by the 60-cap selection');
