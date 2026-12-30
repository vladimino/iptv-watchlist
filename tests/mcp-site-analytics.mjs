// AIR-1127 (ADR 0293): analytics_query of /mcp/site through the REAL built Worker, over the full migration chain (sqlite D1 stand-in that throws on any write).
// Dataset prediction_outcomes on both prediction routes: the before-the-day rule in Madrid time, exclusions, unknown apart from zero, the engine's grouping and metrics, parity with the accuracy math. Synthetic data only.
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

// Viewings, a replaced prediction and the fingerprint. F1: two versions before the day (the later one counts), one after. F2: only a same-Madrid-day version. F3: rated, no date. F4: no prediction.
// F6: watched twice; the Diary has no rating, the current one stands in.
const day='2026-03-10';
const version=(rating,probability,at,extra={})=>JSON.stringify({predictedRating:rating,probability4Plus:probability,confidence:'high',generatedAt:at,...extra});
const lineage=(key,rating,at,display)=>`INSERT INTO prediction_lineage (film_id,replaced_at,predicted_rating,taste_profile_version,fingerprint_hash,r2_key,content_sha256,display_json) VALUES (${q(key)},${q(at)},${rating},7,'f-old','old-${key}-${at}','${'9'.repeat(64)}',${q(display)});`;
const current=(key,rating,at)=>`UPDATE prediction_pointer SET predicted_rating=${rating},taste_profile_version=8,fingerprint_hash='f1',display_json=${q(version(rating,0.7,at))} WHERE film_id=${q(key)};`;
const viewing=(n,date,rating,rewatch='false')=>`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES (${q(F(n))},'v${n}-${date}','viewing_id','${n}${String(date).slice(-2)}',${q(date)},1,1,${rating},'[]',${q(rewatch)},'[]','[]',${q(AT)},${q(AT)},1,1,${q(AT)});`;
const rated=(n,value)=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F(n))},'rating',${value},${q(AT)},'owner','r${n}','${String(n).repeat(64)}',1,${q(AT)});`;
sqlite(file,"INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','open',1,1,"+q(AT)+');'
 // 23:30 Madrid on the 9th counts; 00:30 Madrid on the 10th does not (CET, UTC+1).
 +current('tmdb_1',5,'2026-03-20T00:00:00.000Z')+lineage('tmdb_1',2,'2026-03-01T00:00:00.000Z',version(2,0.1,'2026-03-01T00:00:00.000Z'))+lineage('tmdb_1',3.5,'2026-03-02T00:00:00.000Z',version(3.5,0.4,'2026-03-09T22:30:00.000Z'))
 +current('tmdb_2',4,'2026-03-09T23:30:00.000Z')+current('tmdb_6',4,'2026-03-01T00:00:00.000Z')
 +viewing(1,day,4.5)+viewing(2,day,4)+viewing(5,'2026-03-11',3)+viewing(6,'2026-03-12','NULL','unknown')+viewing(6,'2026-04-01',5,'true')
 +rated(1,3)+rated(3,4)+rated(6,3)
 +`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,r2_key,content_sha256,features_json) VALUES ('tmdb_6','f1',1,1,'fp6','${'8'.repeat(64)}','{"plotMechanics":["heist"],"moodLabels":[],"execution":{"pace":"fast","stakes":"unknown"}}'),('tmdb_1','f1',1,1,'fp1','${'7'.repeat(64)}','{"plotMechanics":["siege"],"execution":{"pace":"slow"}}');`);
L.film(file,'film:tmdb:8',[]);

const query=args=>ok('analytics_query',{dataset:'prediction_outcomes',...args});
const metrics=[{op:'count'},{op:'mae'},{op:'bias'},{op:'exactMatchRate'},{op:'avg',field:'actualRating'},{op:'min',field:'predictedRating'},{op:'max',field:'predictedRating'},{op:'countDistinct',field:'genre'},{op:'distribution',field:'confidence'},{op:'calibration'}];
const all=await query({metrics});
// F1: actual 4.5 (Diary, not the current 3) against 3.5. F6's first entry has no rating: its current 3 is not used.
assert.deepEqual(all.total,{n:1,metrics:{count:1,mae:1,bias:1,exactMatchRate:0,avg_actualRating:4.5,min_predictedRating:3.5,max_predictedRating:3.5,countDistinct_genre:1,distribution_confidence:{values:{high:1},distinct:1,unknown:0},calibration:{n:1,minimumN:30,brier:null,bins:null}}});
assert.deepEqual(all.exclusions,{rewatchViewings:1,undatedViewings:0,undatedRatings:1,noRatingAtEntry:1,noPrediction:1,noPredictionBeforeWatch:1});
assert.deepEqual([all.coverage.outcomes,all.coverage.rewatchUnknown,all.coverage.withTraits],[1,0,0]);
assert.deepEqual(all.dataSince,{predictions:'2026-03-01T00:00:00.000Z',outcomes:day});

// ADR 0311: the one outcome is F1's; a removed F1 leaves the dataset.
sqlite(file,"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('rm-1','film:tmdb:1','remove',NULL,'site','2026-01-02T00:00:00.000Z')");
assert.equal((await query({metrics})).total.n,0);
sqlite(file,"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) SELECT 'rs-1','film:tmdb:1','restore',seq,'site','2026-01-03T00:00:00.000Z' FROM film_catalog_removal_decision WHERE request_id='rm-1'");
assert.equal((await query({metrics})).total.n,1);

// Traits only from the matching fingerprint: F1's old version has another hash, so it is unknown, not the current 'slow'.
sqlite(file,"UPDATE personal_viewing SET rating_at_entry=3 WHERE film_id='film:tmdb:6' AND watched_date='2026-03-12';");
const traits=await query({groupBy:['execution.pace','plotMechanic']});
assert.deepEqual(traits.groups.map(group=>[group.key,group.n]),[[{'execution.pace':'fast',plotMechanic:'heist'},1]]);
assert.deepEqual(traits.unknown.groupBy,{'execution.pace':1,plotMechanic:1});
assert.deepEqual((await query({groupBy:['execution.stakes']})).unknown.groupBy,{'execution.stakes':2});
// The legacy index stores no sourceBasis: unknown, never guessed.
assert.deepEqual((await query({groupBy:['sourceBasis']})).unknown.groupBy,{sourceBasis:2});

const versions=await query({groupBy:['profileVersion'],metrics:[{op:'bias'}],sort:[{by:'bias',dir:'desc'}]});
assert.deepEqual(versions.groups,[{key:{profileVersion:7},n:1,metrics:{bias:1}},{key:{profileVersion:8},n:1,metrics:{bias:-1}}]);
assert.equal((await query({groupBy:['profileVersion'],metrics:[{op:'bias'}],having:[{metric:'bias',op:'gt',value:0}]})).totalGroups,1);
assert.equal((await query({groupBy:['profileVersion'],limit:1})).groups.length,1);
assert.deepEqual((await query({groupBy:['genre','confidence']})).groups,[{key:{genre:'drama',confidence:'high'},n:2,metrics:{count:2}}]);
for(const [filters,n] of [[[{field:'watchedDate',op:'gte',value:'2026-03-11'}],1],[[{field:'watchedDate',op:'lastDays',value:1}],0],[[{field:'watchedDate',op:'lastDays',value:36500}],2],[[{field:'genre',op:'eq',value:'drama'}],2],[[{field:'profileVersion',op:'in',value:[7]}],1],[[{field:'confidence',op:'ne',value:'high'}],0]])
 assert.equal((await query({filters})).total.n,n,JSON.stringify(filters));
assert.deepEqual((await query({filters:[{field:'execution.pace',op:'eq',value:'fast'}]})).unknown.filters,{'execution.pace':1});

// One day, one outcome, whatever the number of its entries; an entry that disagrees leaves no rating; a first known entry marked as a rewatch is none.
const reset=sql=>sqlite(file,'DELETE FROM personal_viewing;DELETE FROM prediction_lineage;'+sql);
reset(current('tmdb_1',4,'2026-01-01T00:00:00.000Z')+viewing(1,day,4)+viewing(1,day,4).replace("'v1-"+day+"'","'v1b'").replace("'110'","'111'"));
let edge=await query({});
assert.deepEqual([edge.total.n,edge.exclusions.rewatchViewings],[1,1]);
sqlite(file,"UPDATE personal_viewing SET rating_at_entry=2 WHERE viewing_key='v1b';");
edge=await query({});
assert.deepEqual([edge.total.n,edge.exclusions.noRatingAtEntry],[0,1]);
reset(viewing(1,day,4,'true')+viewing(1,'2026-04-01',5));
edge=await query({});
assert.deepEqual([edge.total.n,edge.exclusions.rewatchViewings,edge.coverage.firstViewings],[0,2,0]);
// Summer time: the Madrid day 2026-07-10 starts at 22:00 UTC of the 9th.
for(const [at,n] of [['2026-07-09T21:59:00.000Z',1],['2026-07-09T22:00:00.000Z',0]]){
 reset(current('tmdb_1',4,at)+viewing(1,'2026-07-10',4));
 assert.equal((await query({})).total.n,n,at);
}
// Two storage keys of one Film (tmdb and Letterboxd): the latest version before the day across both.
reset(current('tmdb_1',2,'2026-01-01T00:00:00.000Z')
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(F(1))},'letterboxd','two-keys',1,0);`
 +`INSERT INTO prediction_pointer (film_id,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('two-keys',5,'tk','${'5'.repeat(64)}',${q(AT)},${q(version(5,0.9,'2026-02-01T00:00:00.000Z'))});`
 +viewing(1,day,5));
assert.deepEqual((await query({metrics:[{op:'max',field:'predictedRating'}]})).total,{n:1,metrics:{max_predictedRating:5}});

// Parity with the accuracy math at 30+ outcomes.
const rows=Array.from({length:40},(_,i)=>({actualRating:(i%10+1)/2,predictedRating:((i*3)%10+1)/2,probability4Plus:(i%11)/10}));
const engine=vm.runInContext(`(()=>{const rows=${JSON.stringify(rows)};return JSON.stringify(accuracyMetrics(rows.map(r=>({probability4Plus:r.probability4Plus,actual4Plus:r.actualRating>=4,predicted4Plus:false,exactHit:r.actualRating===r.predictedRating,absoluteError:Math.abs(r.actualRating-r.predictedRating),signedError:r.actualRating-r.predictedRating}))));})()`,bundle.world);
const site=JSON.parse(engine);
sqlite(file,'DELETE FROM personal_viewing;DELETE FROM prediction_lineage;DELETE FROM prediction_pointer;'+rows.map((row,i)=>{const id='film:tmdb:'+(100+i);return `INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'tmdb','${100+i}',1,0);`
 +`INSERT INTO prediction_pointer (film_id,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_${100+i}',${row.predictedRating},'p${i}','${'6'.repeat(64)}',${q(AT)},${q(version(row.predictedRating,row.probability4Plus,'2026-01-01T00:00:00.000Z'))});`
 +`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES (${q(id)},'p${i}','viewing_id','${900+i}','2026-02-01',1,1,${row.actualRating},'[]','false','[]','[]',${q(AT)},${q(AT)},1,1,${q(AT)});`;}).join(''));
const many=(await query({metrics:[{op:'mae'},{op:'bias'},{op:'exactMatchRate'},{op:'calibration'}]})).total.metrics;
const close=(a,b)=>assert.ok(a===b||Math.abs(a-b)<1e-3,a+' '+b);
close(many.mae,site.MAE);close(many.bias,site.bias);close(many.exactMatchRate,site.exactHitRate);close(many.calibration.brier,site.calibration.brier);
assert.deepEqual(many.calibration.bins.map(bin=>bin.count),site.calibration.bins.map(bin=>bin.count));

// Closed contract.
for(const args of [{},{dataset:'series'},{filters:[{field:'sourceRefs',op:'eq',value:'x'}]},{filters:[{field:'genre',op:'gt',value:'a'}]},{filters:[{field:'watchedDate',op:'eq',value:'2026-02-30'}]},{filters:[{field:'actualRating',op:'gte',value:4},{field:'actualRating',op:'lte',value:3}]},{filters:[{field:'watchedDate',op:'gt',value:'2026-03-10'},{field:'watchedDate',op:'lt',value:'2026-03-10'}]},{filters:[{field:'genre',op:'eq',value:'a',sql:'1'}]},{groupBy:['genre','confidence','mood']},{metrics:[{op:'avg',field:'genre'}]},{metrics:[{op:'mae',field:'genre'}]},{sort:[{by:'mae'}]},{having:[{metric:'x',op:'gt',value:1}]},{limit:201},{sql:'SELECT 1'}])
 assert.equal((await call('analytics_query',{...(Object.keys(args).length?{dataset:'prediction_outcomes'}:{}),...args})).isError,true,JSON.stringify(args));
// ---- the `film_id` prediction route (ADR 0245): history and current predictions from the relational tables, by film.id ----
let tokens=null;
const routed=L.loadBundle('seam',{seam:{route:async()=>({route:'film_id',token:tokens?tokens():'t1'}),planner:null,context:null,recovery:null}});
routed.world.AbortSignal=AbortSignal;routed.world.fetch=bundle.world.fetch;
const relCall=async args=>(await (await routed.worker.fetch(new Request(HOST+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'analytics_query',arguments:args}})}),env,{waitUntil(){}})).json()).result;
const rel=async(args={},dataset='prediction_outcomes')=>{const result=await relCall({dataset,...args});assert.ok(!result.isError,result.content[0].text.slice(0,400));return result.structuredContent;};
const hex=label=>L.sha256('a1166:'+label),stamp=at=>at===null?'NULL':q(at);
// One stored version with the fingerprint content and the generation it is bound to; `basis` undefined stores none.
const stored=(owner,label,rating,at,{basis,pace='slow',origin='legacy_import',invalidated=null}={})=>{
 const features=JSON.stringify({plotMechanics:['m-'+label],execution:{pace},...(basis===undefined?{}:{sourceBasis:basis})}),hash=hex('fp:'+owner+label),event='gen-'+label;
 sqlite(file,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${q(owner)},${q(hash)},${q(features)},${q(L.sha256(features))},${q(AT)});`
  +`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,generated_at,invalidated_at,created_at) VALUES (${q(owner)},${q(event)},${q(hash)},2,1,${q(origin)},${q(at===null?'unknown':'generated')},${stamp(at)},${stamp(invalidated)},${q(AT)});`
  +`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(owner)},${q(hex('v:'+owner+label))},${rating},0.6,'high',7,${q(hex('profile'))},1,${stamp(at)},${q(event)},${q(hash)},2,'{}',${q(hex('p'))},${q(AT)});`);
 return {version:hex('v:'+owner+label),event};
};
const points=(owner,{version,event})=>sqlite(file,`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${q(owner)},'present',${q(version)},${q(event)},${q(AT)});`);
sqlite(file,'DELETE FROM personal_viewing;'+viewing(1,day,4.5)+viewing(2,day,4)+viewing(3,day,4)+viewing(4,day,4)+viewing(5,day,3)+viewing(6,day,3));
// A legacy pointer of the same Film must not be read on this route.
sqlite(file,`INSERT INTO prediction_pointer (film_id,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_1',0.5,'x','${'c'.repeat(64)}',${q(AT)},${q(version(0.5,0.1,'2026-03-05T00:00:00.000Z'))});`);
// F1: an older version, the last one before the day, one after it and one of unknown time.
stored(F(1),'old',3,'2026-03-01T00:00:00.000Z',{basis:'web_research'});
stored(F(1),'before',3.5,'2026-03-09T22:30:00.000Z',{basis:'model_knowledge',pace:'fast',origin:'legacy_import'});
points(F(1),stored(F(1),'after',5,'2026-03-20T00:00:00.000Z',{basis:'mixed'}));
stored(F(1),'undated',1,null,{basis:'metadata'});
// F2: only a same-day version. F3: only a version of unknown time. F4: a conflict pointer and an invalidated generation. F5: the version of a retired id belongs to the survivor. F6: no basis stored.
points(F(2),stored(F(2),'sameday',4,'2026-03-09T23:30:00.000Z',{basis:'mixed'}));
stored(F(3),'undated',4,null,{basis:'mixed'});
stored(F(4),'conflict',4,'2026-03-01T00:00:00.000Z',{basis:'metadata',invalidated:'2026-03-02T00:00:00.000Z'});
sqlite(file,`INSERT INTO film_prediction_pointer (film_id,state,reason,updated_at) VALUES (${q(F(4))},'conflict','material_disagreement',${q(AT)});`);
sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:8',${q(F(5))},${q(AT)});`);
stored('film:tmdb:8','retired',2,'2026-03-01T00:00:00.000Z',{basis:'web_research'});
points(F(6),stored(F(6),'nobasis',3,'2026-03-01T00:00:00.000Z',{basis:undefined}));

const outcomes=await rel({groupBy:['filmId','sourceBasis'],metrics:[{op:'max',field:'predictedRating'}]});
assert.deepEqual(outcomes.groups.map(group=>[group.key.filmId,group.key.sourceBasis,group.metrics.max_predictedRating]).sort(),[[F(1),'model_knowledge',3.5],[F(4),'metadata',4],[F(5),'web_research',2]]);
assert.deepEqual(outcomes.unknown.groupBy,{sourceBasis:1});
assert.deepEqual([outcomes.total.n,outcomes.exclusions.noPredictionBeforeWatch,outcomes.exclusions.noPrediction,outcomes.coverage.withTraits],[4,1,1,4]);
// The traits are those of the version's own binding.
assert.deepEqual((await rel({filters:[{field:'sourceBasis',op:'eq',value:'model_knowledge'}],groupBy:['execution.pace','plotMechanic']})).groups.map(group=>group.key),[{'execution.pace':'fast',plotMechanic:'m-before'}]);
const mixed=await rel({filters:[{field:'sourceBasis',op:'eq',value:'mixed'}]});
assert.deepEqual([mixed.total.n,mixed.unknown.filters],[0,{sourceBasis:1}]);

// A removed Film leaves the dataset.
sqlite(file,"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('rm-2','film:tmdb:4','remove',NULL,'site','2026-01-04T00:00:00.000Z')");
assert.equal((await rel()).total.n,3);

// Current predictions of the watchlist dataset: the version the pointer names; a conflict pointer names none.
sqlite(file,[1,4,6].map(n=>`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F(n))},${q(AT)});`).join(''));
sqlite(file,"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) SELECT 'rs-2','film:tmdb:4','restore',seq,'site','2026-01-05T00:00:00.000Z' FROM film_catalog_removal_decision WHERE request_id='rm-2'");
const list=await rel({groupBy:['filmId','predictedRating']},'watchlist');
assert.deepEqual(list.groups.map(group=>[group.key.filmId,group.key.predictedRating]).sort(),[[F(1),5],[F(6),3]]);
assert.deepEqual([list.unknown.groupBy,list.coverage.predictions],[{predictedRating:1},{state:'ok',withPrediction:2}]);

// A route that moves during the read refuses: two authorities are never mixed.
let observed=0;tokens=()=>'t'+observed++;
assert.equal((await relCall({dataset:'prediction_outcomes'})).structuredContent.error,'facts_moved');
assert.equal((await relCall({dataset:'watchlist',groupBy:['predictedRating']})).isError,true);
tokens=null;
sqlite(file,"UPDATE personal_stage SET state='closed' WHERE stage='B';");
assert.equal((await call('analytics_query',{dataset:'prediction_outcomes'})).structuredContent.error,'personal_unavailable');
console.log('mcp-site-analytics: analytics_query prediction_outcomes on /mcp/site: before-the-day rule, exclusions, unknown, engine metrics and accuracy parity, relational history at film_id, no write');
