import assert from 'node:assert/strict';
import {IDENTITY_MAX_REDIRECT_HOPS} from '../src/film-aggregate-resolver.js';
import {observePredictionIdentity} from '../src/prediction-identity-observation.js';

const claim=(film,scheme,value,trusted=1,conflicting=0)=>({film,scheme,value,trusted,conflicting});
const base={
 queueId:'alpha',
 claims:[claim('f1','letterboxd','alpha'),claim('f1','tmdb','42')],
 redirects:[],retirements:[],films:['f1'],facts:{alpha:null,tmdb_42:null},
};

const ready=observePredictionIdentity({...base,queueId:'alpha'});
assert.equal(ready.status,'ready');
assert.equal(ready.reason,'no_holder');
assert.equal(ready.filmId,'f1');
assert.deepEqual(ready.authorized,['alpha','tmdb_42']);
assert.equal(ready.representative,null);
assert.equal(ready.facts.get('tmdb_42'),null);

const held=observePredictionIdentity({...base,queueId:'tmdb_42',facts:new Map([['alpha',{pointer:true,bodyVerified:true}]])});
assert.equal(held.representative,'alpha');
assert.equal(held.facts.get('tmdb_42'),null);

const lids=observePredictionIdentity({
 queueId:'beta',films:['f1'],redirects:[],retirements:[],
 claims:[claim('f1','letterboxd','alpha'),claim('f1','letterboxd','beta'),claim('f1','tmdb','7')],
 facts:{alpha:null,beta:{fingerprint:true},tmdb_7:null},
});
assert.equal(lids.representative,'beta');
assert.deepEqual(lids.authorized,['alpha','beta','tmdb_7']);

assert.equal(observePredictionIdentity({...base,queueId:'alpha',facts:{alpha:{pointer:true,bodyVerified:true},tmdb_42:{fingerprint:true}}}).reason,'multi_holder');
assert.equal(observePredictionIdentity({...base,queueId:'tmdb_42',facts:{alpha:{pointer:true,bodyVerified:true},tmdb_42:{pointer:true,bodyVerified:true}}}).reason,'multi_holder');
assert.equal(observePredictionIdentity({...base,queueId:'alpha',facts:{alpha:{pointer:true},tmdb_42:null}}).reason,'unproven_body');
assert.equal(observePredictionIdentity({...base,queueId:'tmdb_42',facts:{alpha:null,tmdb_42:{lineage:true}}}).representative,'tmdb_42');

assert.equal(observePredictionIdentity({...base,facts:null}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,facts:new Date()}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,facts:{alpha:undefined,tmdb_42:null}}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,facts:{alpha:{unknown:true},tmdb_42:null}}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,facts:{alpha:{pointer:'unknown',bodyVerified:true},tmdb_42:null}}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,facts:{alpha:{fingerprint:'yes'},tmdb_42:null}}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,claims:null}).reason,'identity_unavailable');

const proto=observePredictionIdentity({queueId:'__proto__',claims:[claim('f1','letterboxd','__proto__')],redirects:[],retirements:[],films:['f1'],facts:Object.create(null)});
assert.equal(proto.status,'ready');
assert.equal(proto.facts.get('__proto__'),null);

assert.equal(observePredictionIdentity({...base,queueId:'tmdb_tv:9'}).reason,'tv_key');
assert.equal(observePredictionIdentity({...base,queueId:'bad id'}).reason,'spelling_invalid');
assert.equal(observePredictionIdentity({...base,queueId:'missing'}).reason,'identity_unproven');

const rival=observePredictionIdentity({...base,queueId:'alpha',claims:[...base.claims,{film:'f2',scheme:'tmdb',value:'42',trusted:0,conflicting:0}]});
assert.equal(rival.reason,'identity_conflict');

const converged=observePredictionIdentity({
 queueId:'alpha',films:['old','neu','survivor'],retirements:[],
 claims:[claim('old','letterboxd','alpha'),claim('neu','letterboxd','alpha'),claim('survivor','tmdb','42')],
 redirects:[{from:'old',to:'survivor'},{from:'neu',to:'survivor'}],
 facts:{tmdb_42:null},
});
assert.equal(converged.reason,'identity_conflict');

const hop=observePredictionIdentity({
 queueId:'alpha',films:['old','mid','neu'],retirements:[],
 claims:[claim('old','letterboxd','alpha'),claim('neu','letterboxd','kept'),claim('neu','tmdb','42')],
 redirects:[{from:'old',to:'mid'},{from:'mid',to:'neu'}],
 facts:{kept:null,tmdb_42:{fingerprint:true}},
});
assert.equal(hop.status,'ready');
assert.equal(hop.filmId,'neu');
assert.deepEqual(hop.authorized,['kept','tmdb_42']);
assert.equal(hop.representative,'tmdb_42');
assert.equal(hop.authorized.includes('alpha'),false);

assert.equal(observePredictionIdentity({
 queueId:'alpha',films:['a','b'],retirements:[],claims:[claim('a','letterboxd','alpha')],
 redirects:[{from:'a',to:'b'},{from:'b',to:'a'}],facts:{},
}).reason,'redirect_cycle');

const corrected=observePredictionIdentity({
 queueId:'kept',films:['f1'],
 claims:[
  claim('f1','letterboxd','kept'),
  claim('f1','tmdb','42',0,1),
  claim('f1','tmdb_tv','9'),
  claim('f1','letterboxd_slug','some-title',0,0),
 ],
 redirects:[],
 retirements:[{seq:1,kind:'retire',movie:'42',supersedes:null}],
 facts:{kept:null},
});
assert.equal(corrected.status,'ready');
assert.deepEqual(corrected.authorized,['kept']);

assert.equal(observePredictionIdentity({
 queueId:'tmdb_42',films:['f1'],claims:[],redirects:[],
 retirements:[{seq:1,kind:'retire',movie:'42',supersedes:null}],facts:{},
}).reason,'retired');
assert.equal(observePredictionIdentity({
 queueId:'tmdb_42',films:['f1'],claims:[claim('f1','tmdb','42',0,1)],redirects:[],
 retirements:[{seq:1,kind:'retire',movie:'42',supersedes:null}],facts:{},
}).reason,'retired');

assert.equal(observePredictionIdentity({
 queueId:'kept',films:['f1'],redirects:[],retirements:[],facts:{kept:null},
 claims:[claim('f1','letterboxd','kept'),claim('f1','letterboxd','tmdb_42')],
}).reason,'unrepresentable_spelling');

{
 const films=['s0'],claims=[claim('s0','letterboxd','start')],redirects=[],facts={kept:null};
 for(let i=1;i<=IDENTITY_MAX_REDIRECT_HOPS;i++){
  films.push('s'+i);
  redirects.push({from:'s'+(i-1),to:'s'+i});
 }
 claims.push(claim('s'+IDENTITY_MAX_REDIRECT_HOPS,'letterboxd','kept'));
 const within=observePredictionIdentity({queueId:'start',films,claims,redirects,retirements:[],facts});
 assert.equal(within.filmId,'s'+IDENTITY_MAX_REDIRECT_HOPS);
 films.push('s'+(IDENTITY_MAX_REDIRECT_HOPS+1));
 redirects.push({from:'s'+IDENTITY_MAX_REDIRECT_HOPS,to:'s'+(IDENTITY_MAX_REDIRECT_HOPS+1)});
 claims.push(claim('s'+(IDENTITY_MAX_REDIRECT_HOPS+1),'letterboxd','kept'));
 assert.equal(observePredictionIdentity({queueId:'start',films,claims,redirects,retirements:[],facts}).reason,'redirect_unresolved');
}

console.log('prediction-identity-observation: ok');
