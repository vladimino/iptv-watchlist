// AIR-1129: the taste datasets (films, viewings) of analytics_query through the REAL built Worker, over the full migration chain (sqlite D1 stand-in that throws on any write). Synthetic data only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as L from './prediction-p17e-bundle-lib.mjs';
import {canonize,credit,merge,ownerName,reindex,rows,seedPerson} from './support/person-search-fixture.mjs';

const {q,AT,sqlite}=L;
const TEAM='https://site-films-team.cloudflareaccess.com',AUD='b2'.repeat(32),OWNER='owner@example.test',HOST='https://iptv.example';
const signing=await crypto.webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await crypto.webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const now=Math.floor(Date.now()/1000),input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:OWNER,exp:now+600,iat:now,nbf:now,iss:TEAM,sub:'owner',type:'app'});
const token=input+'.'+Buffer.from(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');

// ---- the world: two directors, one actor, seven Films (six watched) ----
const file=L.blank(),F=n=>'film:tmdb:'+n,NOLAN='person:tmdb_director/525',LYNCH='person:tmdb_director/5602',ACTOR='person:tmdb_actor/190';
// year, runtime, genres, current rating (null: watched without a rating; undefined: not watched)
const FILMS=[[1999,89,['drama','crime'],5],[1994,90,['crime','drama'],4],[2001,130,['drama'],4.5],[2008,150,[],null],[null,null,null,3],[2010,0,['drama'],4],[2020,100,['drama'],undefined]];
for(const [i,[year,runtime,genres]] of FILMS.entries()){
 const n=i+1;L.film(file,F(n),[['tmdb',String(n)]]);
 if(genres!==null)sqlite(file,`INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,content_sha256,updated_at) VALUES (${q(F(n))},1,${year??'NULL'},${runtime??'NULL'},${q(JSON.stringify(genres))},'{}','${'a'.repeat(64)}',${q(AT)});`);
}
await seedPerson(file,NOLAN,['Christopher Nolan']);await seedPerson(file,LYNCH,['David Lynch']);await seedPerson(file,ACTOR,['Clint Eastwood']);
await seedPerson(file,'person:tmdb_director/190',['Clint Eastwood']);
ownerName(file,NOLAN,'Кристофер Нолан');
// Two records of one credit (two characters) are one credit. F6 has no director.
sqlite(file,[1,2,3,4].map(n=>credit(NOLAN,NOLAN,F(n),'director')).join('')+credit(NOLAN,NOLAN,F(1),'director',1)+credit(LYNCH,LYNCH,F(5),'director')+credit(LYNCH,LYNCH,F(7),'director')
 +[1,3,6,7].map(n=>credit(ACTOR,ACTOR,F(n),'actor')).join(''));
canonize(file);
await reindex(file,[NOLAN,LYNCH,ACTOR]);
// One Person of two records with an AI name scoped to both (valid); an AI name whose scope reaches a record of another Person (a split: not this Person's).
const SECOND='person:tmdb_director/190';
const joined=await merge(file,[ACTOR,SECOND]);
const [{person_id:EASTWOOD}]=rows(file,`SELECT person_id FROM person_record WHERE record_id=${q(ACTOR)}`);
assert.equal(rows(file,`SELECT COUNT(*) AS n FROM person_record WHERE person_id=${q(EASTWOOD)}`)[0].n,2,JSON.stringify(joined));
const aiName=(record,value,scope)=>sqlite(file,`INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(record)},'ai',${q(value)},'v1',${q(JSON.stringify({scope,validated:true,kind:'ru_translation',model:'m',promptVersion:'1',inputDigest:'d',acceptedValue:value}))},'req-${record}',${q(AT)},${q(AT)});`);
aiName(ACTOR,'Клинт Иствуд',[ACTOR,SECOND]);
aiName(LYNCH,'Чужое имя',[LYNCH,ACTOR]);
const fact=(n,kind,value)=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F(n))},${q(kind)},${value},${q(AT)},'owner','${kind}${n}','${String(n).repeat(64)}',1,${q(AT)});`;
const viewing=(n,date,rating,count=1,rewatch='false')=>`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES (${q(F(n))},'v${n}-${date}','viewing_id','${n}${String(date??'00').slice(-2)}',${date===null?'NULL':q(date)},${count},1,${rating},'[]',${q(rewatch)},'[]','[]',${q(AT)},${q(AT)},1,1,${q(AT)});`;
sqlite(file,"INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,"+q(AT)+"),('B','open',1,1,"+q(AT)+');'
 +FILMS.map(([,,,rating],i)=>rating===undefined?fact(i+1,'watched',0):rating===null?fact(i+1,'watched',1):fact(i+1,'rating',rating)).join('')
 +viewing(1,'2026-03-10',5,2)+viewing(2,'2026-04-01','NULL',1,'unknown')+viewing(3,null,4));

const bundle=L.loadBundle('dormant');
bundle.world.AbortSignal=AbortSignal;
bundle.world.fetch=async url=>{assert.equal(String(url),TEAM+'/cdn-cgi/access/certs','only the signing keys are fetched');return Response.json({keys:[jwk]});};
let during=null;
const wrapped=L.envOf(file,{objects:new Map(),onRead:text=>{if(during)during(text);}});
const env={...wrapped.env,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const call=async args=>(await (await bundle.worker.fetch(new Request(HOST+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'analytics_query',arguments:args}})}),env,{waitUntil(){}})).json()).result;
const query=async(dataset,args={})=>{const result=await call({dataset,...args});assert.ok(!result.isError,result.content[0].text.slice(0,400));return result.structuredContent;};
const rating=[{op:'count'},{op:'countKnown',field:'rating'},{op:'avg',field:'rating'},{op:'stddev',field:'rating'}];
const flat=body=>body.groups.map(group=>({...group.key,n:group.n,...group.metrics,...(group.names?{names:group.names}:{})}));

// Watched only; an unrated Film is counted and is no zero in the mean.
const all=await query('films',{metrics:rating});
assert.deepEqual(all.total,{n:6,metrics:{count:6,countKnown_rating:5,avg_rating:4.1,stddev_rating:0.7416}});
assert.deepEqual(all.coverage,{films:6,withoutMetadata:1,rated:5});
assert.deepEqual(all.notStored,['country']);

// Directors with at least N watched Films: the unwatched F7 and the repeated credit do not count; a Film without a director is unknown.
const directors=await query('films',{groupBy:['director'],metrics:rating,having:[{metric:'n',op:'gte',value:2}],sort:[{by:'avg_rating'}]});
assert.deepEqual(flat(directors),[{director:NOLAN,n:4,count:4,countKnown_rating:3,avg_rating:4.5,stddev_rating:0.5,names:{director:'Кристофер Нолан'}}]);
assert.deepEqual(directors.unknown.groupBy,{director:1});
assert.equal(directors.coverage.without_director,1);
const one=await query('films',{groupBy:['director'],metrics:[{op:'stddev',field:'rating'}],filters:[{field:'director',op:'eq',value:LYNCH}]});
assert.deepEqual(one.groups.map(group=>group.metrics.stddev_rating),[null],'one value has no spread');

// Actors among high ratings, decades, genre combinations (order independent), runtime (0 is unknown).
assert.deepEqual(flat(await query('films',{groupBy:['actor'],filters:[{field:'rating',op:'gte',value:4.5}]})),[{actor:EASTWOOD,n:2,count:2,names:{actor:'Клинт Иствуд'}}]);
assert.deepEqual(flat(await query('films',{groupBy:['decade'],sort:[{by:'decade',dir:'asc'}]})).map(row=>[row.decade,row.n]),[[1990,2],[2000,2],[2010,1]]);
const combos=await query('films',{groupBy:['genreCombination']});
assert.deepEqual(flat(combos).map(row=>[row.genreCombination,row.n]),[['crime + drama',2],['drama',2]]);
assert.deepEqual(combos.unknown.groupBy,{genreCombination:2});
const runtime=await query('films',{groupBy:['runtimeBucket'],metrics:[{op:'avg',field:'runtime'}]});
assert.deepEqual(flat(runtime).map(row=>row.runtimeBucket).sort(),['150+','130-149','<90','90-109'].sort());
assert.deepEqual(runtime.unknown.groupBy,{runtimeBucket:2});

// Viewings: one row per viewing, the rating of the entry, unknown date and rating apart.
const viewings=await query('viewings',{metrics:[{op:'count'},{op:'countKnown',field:'ratingAtEntry'},{op:'countKnown',field:'watchedDate'},{op:'countKnown',field:'rewatch'},{op:'countDistinct',field:'filmId'}]});
assert.deepEqual(viewings.total,{n:4,metrics:{count:4,countKnown_ratingAtEntry:3,countKnown_watchedDate:3,countKnown_rewatch:3,countDistinct_filmId:3}});
assert.deepEqual(flat(await query('viewings',{groupBy:['director']})),[{director:NOLAN,n:4,count:4,names:{director:'Кристофер Нолан'}}]);

// No country, and no person read unless the query names a Person.
for(const args of [{groupBy:['country']},{groupBy:['watchedMonth']},{metrics:[{op:'stddev',field:'genre'}]}])assert.equal((await call({dataset:'films',...args})).structuredContent.error,'invalid_arguments');

assert.deepEqual((await query('films',{groupBy:['director'],filters:[{field:'director',op:'eq',value:LYNCH}]})).groups[0].names,{director:'David Lynch'},'a name scoped over another Person is not used');

// Too many group keys refuse. 100,005 distinct genres over five Films (one huge value would cost the sqlite stand-in minutes); nothing later reads the genres.
sqlite(file,[1,2,3,4,6].map(n=>`UPDATE film_metadata SET genres_json=${q(JSON.stringify(Array.from({length:20001},(_,i)=>n+'g'+i)))} WHERE film_id=${q(F(n))};`).join(''));
assert.equal((await call({dataset:'films',groupBy:['genre']})).structuredContent.error,'result_too_large');

// The Person authority moves while the names are read: the answer is refused after hydration, not served.
let moved=false;
during=text=>{if(!moved&&(text.includes('AS name_facts,')||text.includes('CROSS JOIN person_display_name'))){moved=true;sqlite(file,"UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;");}};
const fenced=await call({dataset:'films',groupBy:['director']});
assert.ok(moved,'the names statement ran');
assert.deepEqual([fenced.isError,fenced.structuredContent.error],[true,'person_authority_moved']);
during=null;
// Legacy Person authority: the Person fields are refused, the Film facts are still served.
assert.equal((await call({dataset:'films',groupBy:['actor']})).structuredContent.error,'person_authority_legacy');
assert.equal((await query('films',{groupBy:['decade']})).total.n,6);
// Personal not open: refused, never an empty watched set.
sqlite(file,"UPDATE personal_stage SET state='closed' WHERE stage='B';");
assert.equal((await call({dataset:'viewings'})).isError,true);
console.log('mcp-site-analytics-taste: films and viewings datasets: directors, actors, decades, genre combinations, runtime, spread, unknown apart from zero, Person fence after hydration, no write');
