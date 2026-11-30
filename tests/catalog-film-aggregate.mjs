// AIR-649: proved aggregate sections replace legacy page facts; an unproved section does not leave the legacy negative.
import assert from 'node:assert/strict';
import {applyProvedFacts,embedAggregate,withholdUnproved} from '../src/catalog-film-aggregate.js';

const page=()=>({id:'tmdb_7',tmdbId:'7',canonicalIdentity:'tmdb:7',title:'Kept',directors:[{id:'tmdb_director/1',name:'Dir'}],actors:[{id:'tmdb_actor/2',name:'Act'}],shows:[{channelId:'old',channel:'Old',start:1,end:2}],programmeRunId:'old-run',actualRating:1,watched:false,prediction:{predictedRating:1},creditsPartial:undefined});
const found=sections=>({contract:'film-aggregate/v1',identity:{verdict:'found',permalink:'/film/tmdb_7'},...sections,history:{status:'limited'}});

const embedded=embedAggregate(found({
 personal:{status:'partial',fields:{watched:{status:'unknown'},rating:{status:'partial',values:[{value:4}]}}},
 predictions:{status:'partial',current:[{storageId:'tmdb_7',predictedRating:4.5}],coverage:{status:'incomplete'}},
 availability:{status:'unknown',reason:'no_authorized_alias'},
 display:{status:'partial',credits:{status:'partial',items:[{role:'director'}]}},
 watchlist:{status:'unknown',source:{member:'unknown'},lag:true},
}));
assert.equal(embedded.history,undefined);
assert.equal(embedded.identity.permalink,'/film/tmdb_7');
const partial=applyProvedFacts(page(),embedded);
assert.equal(Object.hasOwn(partial,'watched'),false);
assert.equal(Object.hasOwn(partial,'actualRating'),false);
assert.equal(Object.hasOwn(partial,'prediction'),false,'a partial forecast is not the legacy value and not the one pointer');
assert.equal(partial.showsUnknown,true);
assert.equal(Object.hasOwn(partial,'shows'),false);
assert.deepEqual(partial.directors,[{id:'tmdb_director/1',name:'Dir'}]);
assert.deepEqual(partial.actors,[{id:'tmdb_actor/2',name:'Act'}]);
assert.equal(partial.creditsPartial,undefined);

const sameDisplay={probability4Plus:0.8,confidence:'high',matchSignals:['a'],mainRisk:null,moodIds:[]};
const otherAlias=applyProvedFacts(page(),embedAggregate(found({
 personal:{status:'present',fields:{watched:{status:'present',value:true},rating:{status:'present',value:4.5}}},
 predictions:{status:'present',current:[{storageId:'l5',predictedRating:4.2,tasteProfileVersion:3,fingerprintHash:'f',display:{...sameDisplay}},{storageId:'tmdb_7',predictedRating:4.2,tasteProfileVersion:3,fingerprintHash:'f',display:{...sameDisplay}}]},
 availability:{status:'present',token:{programmeRunId:'run-new',generation:2},current:[{storageId:'l5',channelId:'c9',channel:'Nine',startMs:50,endMs:80,epgTitle:'Later'}]},
})),{profile:{version:1},freshness:{indexed:()=>true,verdictOf:()=>({outcome:'current'})},film:{fingerprint:{moodIds:['m']}}});
assert.equal(otherAlias.watched,true);
assert.equal(otherAlias.actualRating,4.5);
assert.equal(otherAlias.prediction.predictedRating,4.2);
assert.equal(otherAlias.prediction.compatibility,'current');
assert.equal(otherAlias.prediction.stale,undefined);
assert.deepEqual(otherAlias.prediction.storageIds,['l5','tmdb_7'],'one proved forecast under two aliases stays one forecast');
assert.equal(otherAlias.showsFromAggregate,true);
assert.equal(otherAlias.aggregateProgrammeRunId,'run-new');
assert.deepEqual(otherAlias.shows,[{channelId:'c9',channel:'Nine',start:50,end:80,title:'Later'}],'legacy shows are not mixed with the aggregate generation');

const disagreed=applyProvedFacts(page(),embedAggregate(found({
 predictions:{status:'present',current:[{storageId:'l5',predictedRating:4.2,tasteProfileVersion:3,fingerprintHash:'f',display:{...sameDisplay}},{storageId:'tmdb_7',predictedRating:4.2,tasteProfileVersion:9,fingerprintHash:'g',display:{...sameDisplay,probability4Plus:0.1}}]},
})),{profile:{version:1},freshness:{indexed:()=>false,verdictOf:()=>({outcome:'stale',reason:'profile'})}});
assert.equal(disagreed.predictionUnknown,true,'the same rating with a different display is not the first alias');
assert.equal(Object.hasOwn(disagreed,'prediction'),false);

const stale=applyProvedFacts(page(),embedAggregate(found({
 predictions:{status:'present',current:[{storageId:'tmdb_7',predictedRating:4.2,tasteProfileVersion:3,fingerprintHash:'f',display:sameDisplay}]},
})),{profile:{version:1},freshness:{indexed:()=>false,verdictOf:()=>({outcome:'stale',reason:'profile_moved'})}});
assert.equal(stale.prediction.stale,true);
assert.equal(stale.prediction.staleReason,'profile_moved');

const none=applyProvedFacts(page(),embedAggregate(found({
 personal:{status:'present',fields:{watched:{status:'present',value:false},rating:{status:'absent'}}},
 predictions:{status:'absent',reason:'none'},
 availability:{status:'present',token:{programmeRunId:'run-empty'},current:[]},
})));
assert.deepEqual([none.watched,none.actualRating,none.prediction,none.shows.length,none.showsUnknown],[false,null,null,0,undefined]);

const bare=applyProvedFacts(page(),embedAggregate(found({personal:{status:'unavailable',reason:'personal_unavailable'},predictions:{status:'unavailable'},availability:{status:'unavailable'}})));
assert.equal(Object.hasOwn(bare,'watched'),false,'an unavailable section without fields does not keep the legacy watched mark');
assert.equal(Object.hasOwn(bare,'actualRating'),false);
assert.equal(bare.showsUnknown,true);

for(const verdict of ['retired','conflict','absent','unavailable']){
 const body=embedAggregate({contract:'film-aggregate/v1',identity:{verdict,reason:verdict},display:{status:'present'}});
 assert.equal(body.display,undefined);
 const withheld=applyProvedFacts(page(),body);
 assert.equal(Object.hasOwn(withheld,'watched'),false,verdict+' does not keep the legacy mark');
 assert.equal(withheld.title,'Kept');
}
const failed=withholdUnproved(page());
assert.equal(failed.predictionUnknown,true);
assert.equal(failed.ratingUnknown,true);
assert.equal(Object.hasOwn(failed,'prediction'),false);

const clash=applyProvedFacts(page(),embedAggregate(found({predictions:{status:'conflict',current:[{storageId:'l5',predictedRating:3},{storageId:'tmdb_7',predictedRating:4}]}})));
assert.equal(Object.hasOwn(clash,'prediction'),false,'two current forecasts are not collapsed');

console.log('catalog-film-aggregate: proved alias values replace the legacy page; unproved, unavailable and non-found identities do not keep a false negative; canonical credits stay');
