import assert from 'node:assert/strict';
import {observePredictionIdentity} from '../src/prediction-identity-observation.js';

const film=id=>({id,canonicalIdentity:null});
const claim=(filmId,scheme,value)=>({filmId,scheme,value,trusted:1,conflicting:0});
const base={claims:[claim('f1','letterboxd','alpha'),claim('f1','tmdb','42')],redirects:[],retirements:[],films:[film('f1')],facts:{alpha:null,tmdb_42:null}};

const ready=observePredictionIdentity({...base,queueId:'alpha'});
assert.equal(ready.status,'ready');
assert.equal(ready.reason,'no_holder');
assert.deepEqual(ready.authorized,['alpha','tmdb_42']);
assert.equal(ready.representative,'alpha');
assert.equal(ready.facts.get('tmdb_42'),null);

const otherWay=observePredictionIdentity({...base,queueId:'tmdb_42',facts:new Map([['alpha',{pointer:true,bodyVerified:true,etag:'b'}]]),});
assert.equal(otherWay.representative,'alpha');
assert.equal(otherWay.facts.get('tmdb_42'),null);

const lids=observePredictionIdentity({queueId:'beta',claims:[claim('f1','letterboxd','alpha'),claim('f1','letterboxd','beta'),claim('f1','tmdb','7')],redirects:[],retirements:[],films:[film('f1')],facts:{alpha:null,beta:{fingerprint:true},tmdb_7:null}});
assert.equal(lids.representative,'beta');
assert.deepEqual(lids.authorized,['alpha','beta','tmdb_7']);

const split=observePredictionIdentity({...base,queueId:'alpha',facts:{alpha:{pointer:true,bodyVerified:true},tmdb_42:{fingerprint:true}}});
assert.equal(split.reason,'multi_holder');

const equivalent=observePredictionIdentity({...base,queueId:'tmdb_42',facts:{alpha:{pointer:true,bodyVerified:true},tmdb_42:{pointer:true,bodyVerified:true}}});
assert.equal(equivalent.reason,'multi_holder');

const body=observePredictionIdentity({...base,queueId:'alpha',facts:{alpha:{pointer:true},tmdb_42:null}});
assert.equal(body.reason,'unproven_body');

const lineage=observePredictionIdentity({...base,queueId:'tmdb_42',facts:{alpha:null,tmdb_42:{lineage:true}}});
assert.equal(lineage.representative,'tmdb_42');

assert.equal(observePredictionIdentity({...base,queueId:'alpha',facts:null}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,queueId:'alpha',facts:{alpha:{unknown:true},tmdb_42:null}}).reason,'facts_unavailable');
assert.equal(observePredictionIdentity({...base,queueId:'alpha',claims:null}).reason,'identity_unavailable');

const proto=observePredictionIdentity({queueId:'__proto__',claims:[claim('f1','letterboxd','__proto__')],redirects:[],retirements:[],films:[film('f1')],facts:Object.create(null)});
assert.equal(proto.status,'ready');
assert.equal(proto.facts.get('__proto__'),null);

assert.equal(observePredictionIdentity({...base,queueId:'tmdb_tv_9'}).reason,'tv_key');
assert.equal(observePredictionIdentity({...base,queueId:'alpha',claims:[...base.claims,{filmId:'f1',scheme:'tmdb_tv',value:'9',trusted:1,conflicting:0}]}).reason,'tv_key');

const retired=observePredictionIdentity({queueId:'alpha',claims:base.claims,redirects:[],retirements:[{movieId:'42',kind:'retire',open:true}],films:[film('f1')],facts:{alpha:null}});
assert.equal(retired.status,'ready');
assert.deepEqual(retired.authorized,['alpha']);
assert.equal(observePredictionIdentity({queueId:'tmdb_42',claims:base.claims,redirects:[],retirements:[{movieId:'42',kind:'retire',open:true}],films:[film('f1')],facts:{alpha:null}}).reason,'retired');

const onlyRetired=observePredictionIdentity({queueId:'tmdb_42',claims:[claim('f1','tmdb','42')],redirects:[],retirements:[{movieId:'42',kind:'retire',open:true}],films:[film('f1')],facts:{}});
assert.equal(onlyRetired.reason,'retired');

const moved=observePredictionIdentity({queueId:'alpha',claims:[claim('old','letterboxd','alpha'),claim('neu','letterboxd','alpha'),claim('neu','tmdb','42')],redirects:[],retirements:[],films:[film('old'),film('neu')],facts:{alpha:null,tmdb_42:null}});
assert.equal(moved.reason,'identity_conflict');

const redirect=observePredictionIdentity({queueId:'alpha',claims:[claim('old','tmdb','42')],redirects:[],retirements:[],films:[film('old')],facts:{}});
assert.equal(redirect.reason,'identity_unproven');

const survivor=observePredictionIdentity({queueId:'alpha',claims:[claim('old','letterboxd','alpha'),claim('neu','letterboxd','alpha'),claim('neu','tmdb','42')],redirects:[{fromId:'old',toId:'neu'}],retirements:[],films:[film('old'),{id:'neu',canonicalIdentity:'tmdb:42'}],facts:{alpha:{fingerprint:true},tmdb_42:null}});
assert.equal(survivor.filmId,'neu');
assert.equal(survivor.representative,'alpha');

const broken=observePredictionIdentity({queueId:'alpha',claims:[claim('old','letterboxd','alpha')],redirects:[{fromId:'old',toId:'missing'}],retirements:[],films:[film('old')],facts:{}});
assert.equal(broken.reason,'redirect_unresolved');

assert.equal(observePredictionIdentity({...base,queueId:'bad id'}).reason,'spelling_invalid');
assert.equal(observePredictionIdentity({...base,queueId:'nope'}).reason,'identity_unproven');
assert.equal(observePredictionIdentity({...base,films:[{id:'f1',canonicalIdentity:'tmdb:99'}],queueId:'alpha'}).reason,'identity_conflict');

console.log('prediction-identity-observation: ok');
