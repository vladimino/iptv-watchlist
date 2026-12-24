// AIR-1127 (ADR 0293): catalog_stats of /mcp/site through the REAL built Worker, over the full migration chain (sqlite D1 stand-in that throws on any write).
// Every count is checked against the existing reads of the same Worker (film_search, person_filmography). Synthetic data only; no network, no provider.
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

// A rating, a Watchlist member, a second genre spelling and a merged (redirected) Film that must not be counted.
sqlite(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F(1))},'rating',4,${q(AT)},'owner','k1','${'e'.repeat(64)}',1,${q(AT)}),(${q(F(2))},'watched',0,${q(AT)},'owner','k2','${'f'.repeat(64)}',1,${q(AT)});`
 +`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F(1))},${q(AT)}),(${q(F(4))},${q(AT)});UPDATE film_metadata SET genres_json='["история","Drama"]' WHERE film_id=${q(F(2))};`
 +`UPDATE film_metadata SET year=NULL,genres_json='[]' WHERE film_id=${q(F(6))};`
 );
L.film(file,F(7),[]);
sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(F(7))},${q(F(1))},${q(AT)});`);
const stats=args=>ok('catalog_stats',args);
const searchCount=async args=>{let n=0,cursor;do{const page=await ok('film_search',{limit:50,...args,...(cursor?{cursor}:{})});assert.deepEqual(page.unavailable??[],[]);n+=page.items.length;cursor=page.next;}while(cursor);return n;};

const all=await stats({});
assert.equal(all.catalogFilms,6,'the redirect source is not a Film');
assert.equal(all.matched.films,await searchCount({}));
assert.equal(all.groups,undefined);
assert.deepEqual(all.coverage,{withYear:5,withGenres:5,withMyRating:1,withPrediction:4,watched:2,markedNotWatched:1,noWatchFact:3});
assert.deepEqual([all.matched.rated,all.matched.averageRating,all.matched.predicted,all.matched.averagePrediction],[1,4,4,4]);
for(const args of [{watched:true},{watched:false},{rated:true},{rated:false},{ratingMin:4},{watchlist:true},{watchlist:false},{yearMin:2002,yearMax:2004},{watched:false,watchlist:true}])
 assert.equal((await stats(args)).matched.films,await searchCount(args),JSON.stringify(args));
assert.equal((await stats({yearMin:2000})).excludedUnknownYear,1);

const years=await stats({groupBy:'year'});
assert.deepEqual(years.groups.map(group=>[group.key,group.films]),[[2005,1],[2004,1],[2003,1],[2002,1],[2001,1]]);
assert.equal(years.unknownFilms,1);
for(const group of years.groups)assert.equal(group.films,await searchCount({yearMin:group.key,yearMax:group.key}));
assert.deepEqual(years.groups.at(-1),{key:2001,films:1,rated:1,averageRating:4,predicted:1,averagePrediction:4.5});
assert.deepEqual(years.groups[0],{key:2005,films:1,rated:0,averageRating:null,predicted:0,averagePrediction:null});
assert.deepEqual((await stats({groupBy:'decade'})).groups.map(group=>[group.key,group.films]),[[2000,5]]);

const genres=await stats({groupBy:'genre'});
assert.deepEqual(genres.groups.map(group=>[group.key,group.films]),[['drama',5],['история',1]]);
assert.equal(genres.unknownFilms,1);
assert.equal(genres.groups[0].films,await searchCount({genre:'Drama'}));

const mine=await stats({groupBy:'my_rating'});
assert.deepEqual([mine.groups.map(group=>[group.key,group.films]),mine.unknownFilms],[[[4,1]],5]);

const actors=await stats({groupBy:'actor'});
const filmography=await ok('person_filmography',{personId:ACTOR});
assert.deepEqual(actors.groups.map(group=>[group.key,group.name,group.films]),[[ACTOR,'Клинт Иствуд',filmography.films.length]]);
assert.deepEqual([actors.totalGroups,actors.unknownFilms,actors.groups[0].rated,actors.groups[0].predicted],[1,0,1,4]);
const listed=await stats({groupBy:'actor',watchlist:true});
assert.equal(listed.groups[0].films,(await ok('person_filmography',{personId:ACTOR,watchlist:true})).films.length);
const directors=await stats({groupBy:'director'});
assert.deepEqual([directors.groups,directors.totalGroups,directors.unknownFilms],[[],0,6]);

assert.equal((await stats({available:true})).matched.films,(await ok('film_search',{available:true})).items.length);

for(const args of [{groupBy:'country'},{limit:201},{groupBy:'actor',limit:51},{ratingMin:6},{yearMin:1.5},{watched:'1'},{extra:1}])assert.equal((await call('catalog_stats',args)).isError,true,JSON.stringify(args));
// The `film_id` prediction route (unreachable in production today): the relational prediction answers, never the legacy one.
await L.relational(file,F(1),{rating:2});
const routed=L.loadBundle('seam',{seam:{route:async()=>({route:'film_id',token:'t1'}),planner:null,context:null,recovery:null}});
routed.world.AbortSignal=AbortSignal;routed.world.fetch=bundle.world.fetch;
const relationalAnswer=await (await routed.worker.fetch(new Request(HOST+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'catalog_stats',arguments:{}}})}),env,{waitUntil(){}})).json();
assert.deepEqual([relationalAnswer.result.structuredContent.matched.predicted,relationalAnswer.result.structuredContent.matched.averagePrediction],[1,2]);

sqlite(file,"UPDATE personal_stage SET state='closed' WHERE stage='A';");
const refusedRead=await call('catalog_stats',{});
assert.equal(refusedRead.isError,true);assert.equal(refusedRead.structuredContent.error,'personal_unavailable');
console.log('mcp-site-analytics: catalog statistics on /mcp/site agree with the existing reads, unknown apart from zero, redirects counted once, no write');
