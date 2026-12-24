// AIR-1086 (ADR 0293): the Film, Person and taste tools of /mcp/site through the REAL built Worker, over the full migration chain (sqlite D1 stand-in that throws on any write).
// Parity is checked against the site's own HTTP answer of the same Worker. Synthetic data only; no network, no provider.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import * as L from './prediction-p17e-bundle-lib.mjs';
import {canonize,credit,ownerName,reindex,seedPerson} from './support/person-search-fixture.mjs';
import {normalizeFilmSearchText} from '../src/domain/film-search.js';

const {q,AT,sqlite}=L;
const TEAM='https://site-films-team.cloudflareaccess.com',AUD='b2'.repeat(32),OWNER='owner@example.test',HOST='https://iptv.example';
const signing=await crypto.webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await crypto.webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const now=Math.floor(Date.now()/1000),input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:OWNER,exp:now+600,iat:now,nbf:now,iss:TEAM,sub:'owner',type:'app'});
const token=input+'.'+Buffer.from(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');

// ---- the world: one actor in six Films ----
const file=L.blank(),F=n=>'film:tmdb:'+n,ACTOR='person:tmdb_actor/190',TITLES=['Alpha','Bravo','Charlie','Delta','Echo','Foxtrot'];
for(let n=1;n<=6;n++){
 L.film(file,F(n),n===5?[]:[['tmdb',String(n)]]);
 const title=TITLES[n-1],name=normalizeFilmSearchText(title);
 sqlite(file,`UPDATE film SET original_title=${q(title)} WHERE id=${q(F(n))};`
  +`INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,content_sha256,updated_at) VALUES (${q(F(n))},1,${2000+n},100,'["Drama"]','{}','${'a'.repeat(64)}',${q(AT)});`
  +`INSERT INTO film_search_sort (film_id,sort_key,unnamed) VALUES (${q(F(n))},${q(name)},0);INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES ('name',${q(name)},${q(F(n))},0,1);`);
}
await seedPerson(file,ACTOR,['Clint Eastwood']);
ownerName(file,ACTOR,'Клинт Иствуд');
sqlite(file,[1,2,3,4,5,6].map(n=>credit(ACTOR,ACTOR,F(n),'actor')).join(''));
canonize(file);
await reindex(file,[ACTOR]);
sqlite(file,"INSERT OR REPLACE INTO person_search_state (id,state) VALUES (1,'open');INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,"+q(AT)+');');
// Legacy-route pointers: 4.5, 3, 4.5 (watched), none, no trusted id, 4.
const HASH=L.sha256('p17e:profile');
for(const [n,rating] of [[1,4.5],[2,3],[3,4.5],[6,4]]){
 const display={predictedRating:rating,probability4Plus:0.6,confidence:'medium',matchSignals:[],mainRisk:'',tasteProfileVersion:1,tasteProfileHash:HASH,fingerprintHash:'f1',fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,generatedAt:AT};
 sqlite(file,`INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_${n}',1,${q(HASH)},'f1',1,1,${rating},'k${n}','${'c'.repeat(64)}',${q(AT)},${q(JSON.stringify(display))});`);
}
const objects=L.activeProfile(file);
objects.set('enrichment/profile/current.json',JSON.stringify({version:1,profileHash:HASH,profile:{likes:['slow burn']}}));
sqlite(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F(3))},'watched',1,${q(AT)},'owner','k3','${'d'.repeat(64)}',1,${q(AT)});`);

const bundle=L.loadBundle('dormant');
bundle.world.AbortSignal=AbortSignal;
bundle.world.fetch=async url=>{assert.equal(String(url),TEAM+'/cdn-cgi/access/certs','only the signing keys are fetched');return Response.json({keys:[jwk]});};
const wrapped=L.envOf(file,{objects});
const env={...wrapped.env,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const post=async(method,params,at='/mcp/site')=>(await bundle.worker.fetch(new Request(HOST+at,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':token},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),env,{waitUntil(){}})).json();
const call=async(name,args={})=>(await post('tools/call',{name,arguments:args})).result;
const ok=async(name,args)=>{const result=await call(name,args);assert.ok(!result.isError,name+' '+result.content[0].text.slice(0,400));return result.structuredContent;};
const http=async path=>(await bundle.worker.fetch(new Request(HOST+path),env,{waitUntil(){}})).json();
const same=(mcp,site)=>{const {httpStatus,...body}=mcp;assert.equal(httpStatus,200);assert.deepEqual(body,site);};

const listed=await post('tools/list');assert.ok(listed.result,JSON.stringify(listed));
const names=listed.result.tools.map(tool=>tool.name);
for(const name of ['film_search','film_get','film_history','film_prediction','person_search','person_get','person_filmography','taste_profile'])assert.ok(names.includes(name),name);
assert.ok(!names.includes('prediction_quality'),'deferred');

// Films.
const search=await ok('film_search',{q:'alpha'});
assert.deepEqual(search.items.map(item=>item.filmId),[F(1)]);
const searched=await ok('film_search',{limit:2});
assert.equal(searched.items.length,2);assert.ok(searched.next);
assert.equal((await ok('film_search',{limit:2,cursor:searched.next})).items.length,2);
const got=await ok('film_get',{filmId:F(1)});
assert.deepEqual(Object.keys(got.sections),['metadata','credits','watchlist','availability','personal']);
same(got,await http('/api/catalog/film-id/'+encodeURIComponent(F(1))+'?sections=watchlist,availability,personal'));
const predicted=await ok('film_prediction',{filmId:F(1)});
assert.equal(predicted.sections.predictions.prediction.predictedRating,4.5);
same(predicted,await http('/api/catalog/film-id/'+encodeURIComponent(F(1))+'?sections=predictions'));
const unpredicted=await ok('film_prediction',{filmId:F(4)});
assert.equal(unpredicted.sections.predictions.prediction,null,'no prediction is not a zero rating');
const history=await call('film_history',{filmId:F(1),limit:5});
assert.deepEqual(history.structuredContent,{httpStatus:history.structuredContent.httpStatus,...await http('/api/enrichment/history?limit=5&filmId='+encodeURIComponent(F(1)))});

// Persons.
const found=await ok('person_search',{q:'иствуд'});
assert.deepEqual(found.items.map(item=>item.personId),[ACTOR]);
same(await ok('person_get',{personId:ACTOR}),await http('/api/catalog/person/'+encodeURIComponent(ACTOR)));
const all=await ok('person_filmography',{personId:ACTOR});
assert.equal(all.films.length,6);
assert.deepEqual(Object.fromEntries(all.films.map(film=>[film.filmId,film.prediction.state])),{[F(1)]:'stored',[F(2)]:'stored',[F(3)]:'stored',[F(4)]:'none',[F(5)]:'unavailable',[F(6)]:'stored'});
assert.equal(all.films.find(film=>film.filmId===F(5)).prediction.predictedRating,null);

// The acceptance scenario: unwatched films with a named actor predicted 4+.
const wanted={personId:found.items[0].personId,role:'actor',status:'unmarked',minPredictedRating:4};
const four=await ok('person_filmography',wanted);
assert.deepEqual(four.films.map(film=>film.filmId),[F(6),F(1)]);
assert.deepEqual(four.scanned,{films:5,withoutPrediction:1,predictionUnavailable:1});
assert.equal(four.next,undefined);
// A filtered walk loses and repeats nothing.
const walked=[];let cursor;
do{const page=await ok('person_filmography',{...wanted,limit:1,...(cursor?{cursor}:{})});assert.ok(page.films.length<=1);walked.push(...page.films.map(film=>film.filmId));cursor=page.next;}while(cursor);
assert.deepEqual(walked,[F(6),F(1)]);

// A stored mark is unchecked: the tool says so to the client. The programme state covers every source page, not only the last one.
assert.match(listed.result.tools.find(tool=>tool.name==='person_filmography').description,/"stored" means freshness is unchecked.*film_prediction/);
const route=vm.runInContext('PersonPageRoute',bundle.world),real=route.personPageFilmography;
for(const incompletePage of [1,2]){
 const states=[];
 route.personPageFilmography=async(...args)=>{const answer=await real(...args);states.push(answer.body.programme.state);const state=states.length===incompletePage?'incomplete':'complete';return {...answer,body:{...answer.body,programme:{state}}};};
 const merged=await ok('person_filmography',{...wanted,limit:2});
 assert.ok(states.length>2,'several source pages');assert.equal(merged.programme.state,'incomplete','page '+incompletePage);
}
route.personPageFilmography=async(...args)=>{const answer=await real(...args);return {...answer,body:{...answer.body,programme:{state:'complete'}}};};
assert.equal((await ok('person_filmography',{...wanted,limit:2})).programme.state,'complete');
route.personPageFilmography=real;

// Taste profile: the body of the site route.
same(await ok('taste_profile'),await http('/api/enrichment/profile'));

// Negative cases: typed refusals, closed arguments, no other publication.
for(const [name,args] of [['film_get',{}],['film_get',{filmId:''}],['film_get',{filmId:F(1),sections:['nope']}],['film_search',{limit:51}],['film_search',{extra:1}],['film_history',{filmId:F(1),limit:101}],
 ['person_filmography',{personId:ACTOR,minPredictedRating:6}],['person_filmography',{personId:ACTOR,status:'unwatched'}],['person_search',{watched:'1'}]])assert.equal((await call(name,args)).isError,true,name+' '+JSON.stringify(args));
for(const [name,args] of [['film_get',{filmId:'film:tmdb:999'}],['film_get',{filmId:'a/b'}],['person_get',{personId:'person:tmdb_actor/999999'}],['person_filmography',{personId:ACTOR,cursor:'broken'}],['person_filmography',{personId:ACTOR,cursor:'broken',minPredictedRating:4}],['film_search',{cursor:'broken'}]])assert.equal((await call(name,args)).isError,true,name+' '+JSON.stringify(args));
assert.equal((await post('tools/call',{name:'film_get',arguments:{filmId:F(1)}},'/mcp/ops')).result,undefined,'/mcp/ops stays closed without its own audience');
console.log('mcp-site-films: films, persons, taste and the unwatched 4+ scenario on /mcp/site, parity with the site reads, no write');
