import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903. GET /api/catalog/available page: filter+sort+LIMIT in D1 so identity SEARCH
// never materializes the 96h catalogFilms dump. Offline sqlite stand-in; no Cloudflare.
import assert from 'node:assert/strict';
import * as PublishedEpg from '../src/published-epg.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const hour=3600000,now=Date.now(),from=now-72*hour,to=now+24*hour;
const G1='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const file=migrated();
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const pointer=(id,rating,display)=>`(${q(id)},${q('pv/'+id)},'sha','2026-12-20T00:00:00.000Z',${q(JSON.stringify(display))},${rating})`;
const show=(id,start,channel='One')=>`(${q(G1)},${q(id)},${q('c-'+channel)},${start},${start+2*hour},${q(channel)},'discovery','slot')`;
const display=(rating,extra={})=>({predictedRating:rating,probability4Plus:extra.chance??.8,confidence:extra.confidence??'high',stale:extra.stale===true});

sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES (${q(G1)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z')`);
sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id=${q(G1)}, generation=1, watchlist_generation=1`);
const programme={runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}};
const watchlist={updatedAt:new Date(now).toISOString(),films:[{id:'tmdb_3001',tmdbId:'3001'}]};
sql(file,`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES (${q(G1)},'programme',0,${q(JSON.stringify(programme))}),(${q(G1)},'watchlist',0,${q(JSON.stringify(watchlist))})`);
sql(file,`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES (${q(G1)},'watchlist',0,'tmdb_3001')`);

const shows=[],pointers=[];
for(let n=1;n<=40;n++){
 const id='tmdb_'+(1000+n),rating=5-(n-1)*0.01;
 shows.push(show(id,now-hour));
 pointers.push(pointer(id,rating,display(rating)));
}
for(let n=1;n<=20;n++){
 const id='tmdb_'+(2000+n);
 shows.push(show(id,now-hour));
 pointers.push(pointer(id,3,display(3,{chance:.5})));
}
shows.push(show('tmdb_3001',now-hour));
pointers.push(pointer('tmdb_3001',4.9,display(4.9)));
shows.push(show('tmdb_4001',now-80*hour));
pointers.push(pointer('tmdb_4001',4.9,display(4.9)));
shows.push(show('tmdb_4002',now-hour,'Two'));
pointers.push(pointer('tmdb_4002',4.85,display(4.85)));
sql(file,'INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, match_reason) VALUES '+shows.join(','));
sql(file,'INSERT INTO prediction_pointer (film_id, r2_key, content_sha256, updated_at, display_json, predicted_rating) VALUES '+pointers.join(','));

const query=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(query.limit,16);
assert.match(query.sql,/LIMIT \?/);
assert.match(query.sql,/INDEXED BY published_epg_show_by_generation/);
assert.match(query.sql,/GROUP BY s\.film_id/);
assert.match(query.sql,/ORDER BY MAX\(p\.predicted_rating\) DESC/);
assert.doesNotMatch(query.sql,/UNION ALL/);
assert.match(query.sql,/film_external_id/);
assert.match(query.sql,/watchlist_member/);
assert.match(query.sql,/watchlist_current/);
assert.match(query.sql,/a\.mode='d1'/);
assert.match(query.sql,/r\.alias_id=s\.film_id/);
assert.match(query.sql,/r\.alias_id=lid\.value/);
assert.doesNotMatch(query.sql,/alias_id=s\.film_id OR EXISTS/,'consumed must not nested-loop ratings_view behind OR EXISTS');
assert.equal(query.params.at(-1),16,'the bound LIMIT is the page, not the window');

function bind(sqlText,params){
 let index=0;
 return sqlText.replace(/\?/g,()=>{
  const value=params[index++];
  if(value==null)return 'NULL';
  if(typeof value==='number')return String(value);
  return q(value);
 });
}
const plan=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+bind(query.sql,query.params)+';\n',encoding:'utf8'});
assert.equal(plan.status,0,plan.stderr);
assert.ok(plan.stdout.includes('published_epg_show_by_generation'),plan.stdout);
assert.match(plan.stdout,/SEARCH/i,plan.stdout);
assert.doesNotMatch(plan.stdout,/SCAN ratings_view/i,plan.stdout);

const env={DB:d1Standin(file)};
const page=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(page.tmdbIds.length,16,'D1 returns the page, not every window film');
assert.deepEqual(page.tmdbIds,Array.from({length:16},(_,i)=>String(1001+i)),'sort is predicted rating descending');
assert.ok(!page.tmdbIds.includes('3001'),'a watchlist member is not a Find');
assert.ok(!page.tmdbIds.includes('2001'),'below the Finds floor is not a Find');
assert.ok(!page.tmdbIds.includes('4001'),'a show outside the 96h window is not a Find');
assert.ok(page.shows.length>=16,'the follow-up loads shows of the page film_ids only');
const pageFilms=new Set(page.tmdbIds.map(id=>'tmdb_'+id));
assert.ok(page.shows.every(row=>pageFilms.has(String(row.film_id))),'follow-up shows are the page film_ids');

const channelPage=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,channels:['Two'],minRating:4,minProbability:.7,limit:16});
assert.deepEqual(channelPage.tmdbIds,['4002'],'channel is applied in SQL before LIMIT');

sql(file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES "
 +Array.from({length:16},(_,i)=>`('tmdb_${1001+i}','tmdb-${1001+i}',1,NULL,NULL,0,'2026-12-20T00:00:00.000Z')`).join(','));
const unwatched=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(unwatched.tmdbIds.length,16);
assert.ok(!unwatched.tmdbIds.some(id=>Number(id)>=1001&&Number(id)<=1016),'watched/rated is excluded in SQL before LIMIT');
assert.ok(unwatched.tmdbIds.includes('1017'),'the next unwatched floor-passing film enters the page');

sql(file,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_1017','tmdb-1017',NULL,NULL,1,0,'2026-12-20T00:00:00.000Z')");
const listed=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(listed.tmdbIds.includes('1017'),false,'a recorded watchlist fact is excluded in SQL before LIMIT');
assert.ok(listed.tmdbIds.includes('1018'),'the next film without a watchlist fact enters the page');
assert.match(query.sql,/r\.watchlist IS NOT NULL/);

sql(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES "
 +`('tmdb_4002','4002','movie','tmdb:4002',NULL,${q(G1)},1,'current',${q(JSON.stringify({id:'tmdb_4002',tmdbId:'4002',actors:[{id:'tmdb_actor/special',name:'Special'}],directors:[{id:'tmdb_director/1',name:'Director'}],genres:['Драма']}))})`);
const actorPage=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,actorNeedles:['tmdb_actor/special','person:tmdb_actor/special'],minRating:4,minProbability:.7,limit:16});
assert.deepEqual(actorPage.tmdbIds,['4002'],'actor credit is applied in SQL before LIMIT');

const archiveStart=now-3*hour,archiveEnd=now-hour,futureStart=now+12*hour,futureEnd=now+14*hour;
const extraShows=[],extraPointers=[];
for(let n=1;n<=16;n++){
 const id='tmdb_'+(5000+n),rating=4.99-(n-1)*0.001;
 extraShows.push(show(id,archiveStart,'Beta'),show(id,futureStart,'Beta'));
 extraPointers.push(pointer(id,rating,display(rating)));
}
for(let n=1;n<=5;n++){
 const id='tmdb_'+(5100+n),rating=4.5-(n-1)*0.01;
 extraShows.push(show(id,futureStart,'Beta'));
 extraPointers.push(pointer(id,rating,display(rating)));
}
sql(file,'INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, match_reason) VALUES '+extraShows.join(','));
sql(file,'INSERT INTO prediction_pointer (film_id, r2_key, content_sha256, updated_at, display_json, predicted_rating) VALUES '+extraPointers.join(','));
const soonQuery=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,channels:['Beta'],period:'soon',minRating:4,minProbability:.7,limit:16});
assert.match(soonQuery.sql,/HAVING/);
assert.match(soonQuery.sql,/SUM\(CASE WHEN/);
assert.match(query.sql,/ratings_view/);
const soonPage=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,channels:['Beta'],period:'soon',minRating:4,minProbability:.7,limit:16});
assert.deepEqual(soonPage.tmdbIds,Array.from({length:5},(_,i)=>String(5101+i)),'period=soon is lifecycle over channel-scoped shows, not a future-show EXISTS');
assert.ok(!soonPage.tmdbIds.includes('5001'),'archive+future on the selected channel does not spend LIMIT');

await assert.rejects(()=>PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:99,from,to,now,minRating:4,minProbability:.7,limit:16}),error=>error.code==='published_epg_fence');

const capped=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:8000});
assert.equal(capped.limit,PublishedEpg.FINDS_PAGE_CAP);
assert.equal(query.predictionAuthority,'legacy');
assert.match(query.sql,/(?<!film_)prediction_pointer/);

const filmIdQuery=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16,predictionAuthority:'film_id'});
assert.equal(filmIdQuery.predictionAuthority,'film_id');
assert.match(filmIdQuery.sql,/INDEXED BY published_epg_show_by_generation/);
assert.doesNotMatch(filmIdQuery.sql,/prediction_pointer/);
assert.doesNotMatch(filmIdQuery.sql,/film_prediction_/);
assert.match(filmIdQuery.sql,/ratings_view/);
assert.match(filmIdQuery.sql,/film_external_id/);
assert.match(filmIdQuery.sql,/watchlist_member/);
assert.match(filmIdQuery.sql,/GROUP BY s\.film_id/);
assert.match(filmIdQuery.sql,/LIMIT \?/);
assert.equal(filmIdQuery.params.at(-1),16);

const AT='2026-12-20T00:00:00.000Z';
const SHA='a'.repeat(64);
function seedPublished(file){
 sql(file,`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES (${q(G1)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z')`);
 sql(file,`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id=${q(G1)}, generation=1, watchlist_generation=1`);
}
function seedClaims(file,tmdb,lid){
 const filmId='film:tmdb:'+tmdb;
 sql(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(filmId)},1,${q(AT)})`);
 sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES (${q(filmId)},'tmdb',${q(String(tmdb))},1,0,NULL),(${q(filmId)},'letterboxd',${q(lid)},1,0,NULL)`);
}
function seedShows(file,ids,ratingFor){
 const rows=[],ptrs=[];
 for(const id of ids){
  const rating=ratingFor(id);
  rows.push(show(id,now-hour));
  ptrs.push(pointer(id,rating,display(rating)));
 }
 sql(file,'INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, match_reason) VALUES '+rows.join(','));
 sql(file,'INSERT INTO prediction_pointer (film_id, r2_key, content_sha256, updated_at, display_json, predicted_rating) VALUES '+ptrs.join(','));
}

const lidFile=migrated();
seedPublished(lidFile);
const lidMembers=[],lidOpen=[];
for(let n=1;n<=16;n++){
 const tmdb=7000+n,id='tmdb_'+tmdb,lid='wlid'+tmdb;
 lidMembers.push(id);
 seedClaims(lidFile,tmdb,lid);
 sql(lidFile,`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES (${q(G1)},'watchlist',${n-1},${q(lid)})`);
}
for(let n=1;n<=5;n++)lidOpen.push('tmdb_'+(7100+n));
seedShows(lidFile,[...lidMembers,...lidOpen],id=>{
 const n=Number(id.slice(5));
 return n>=7100?4.8-(n-7101)*0.01:5-(n-7001)*0.01;
});
const lidEnv={DB:d1Standin(lidFile)};
const lidPage=await PublishedEpg.readFindsPage(lidEnv,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.deepEqual(lidPage.tmdbIds,lidOpen.map(id=>id.slice(5)),'16 lid members with tmdb_<n> shows do not starve LIMIT');
assert.ok(!lidPage.tmdbIds.includes('7001'),'a generation lid member is excluded via trusted TMDB claim, not film_id equality');
const lidPlan=sqliteSync([lidFile],{input:'EXPLAIN QUERY PLAN '+bind(PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16}).sql,PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16}).params)+';\n',encoding:'utf8'});
assert.equal(lidPlan.status,0,lidPlan.stderr);
assert.match(lidPlan.stdout,/film_external_id/,lidPlan.stdout);
assert.match(lidPlan.stdout,/SEARCH/i,lidPlan.stdout);

const snapFile=migrated();
seedPublished(snapFile);
const snapMembers=[],snapOpen=[];
const memberRows=[];
for(let n=1;n<=16;n++){
 const tmdb=7200+n,id='tmdb_'+tmdb,lid='cur'+tmdb;
 snapMembers.push(id);
 seedClaims(snapFile,tmdb,lid);
 memberRows.push(`('snap-lid',${n-1},${q(lid)},'Lid ${n}','https://letterboxd.com/film/${lid}/')`);
}
for(let n=1;n<=5;n++)snapOpen.push('tmdb_'+(7300+n));
seedShows(snapFile,[...snapMembers,...snapOpen],id=>{
 const n=Number(id.slice(5));
 return n>=7300?4.8-(n-7301)*0.01:5-(n-7201)*0.01;
});
sql(snapFile,`INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('snap-lid','a',16,${q(SHA)},${q(AT)})`);
sql(snapFile,`INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('snap-lid',1,'scan',${q(AT)},${q(AT)},16,${q(SHA)},0)`);
sql(snapFile,'INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,url) VALUES '+memberRows.join(','));
sql(snapFile,`UPDATE watchlist_current SET version=1,snapshot_id='snap-lid',list_sha256=${q(SHA)},film_count=16,revision=revision+1,updated_at=${q(AT)} WHERE id=1`);
const snapEnv={DB:d1Standin(snapFile)};
const epgSnap=await PublishedEpg.readFindsPage(snapEnv,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.ok(epgSnap.tmdbIds.includes('7201'),'current snapshot membership is not applied while the Watchlist marker is epg');
sql(snapFile,"UPDATE watchlist_authority SET mode='d1'");
const d1Snap=await PublishedEpg.readFindsPage(snapEnv,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.deepEqual(d1Snap.tmdbIds,snapOpen.map(id=>id.slice(5)),'when the marker is d1, current snapshot lids exclude tmdb_<n> shows before LIMIT');
assert.ok(!d1Snap.tmdbIds.includes('7201'),'a current-snapshot lid member is not a Find');

const factFile=migrated();
seedPublished(factFile);
seedClaims(factFile,7401,'fact7401');
seedShows(factFile,['tmdb_7401','tmdb_7402'],id=>id==='tmdb_7401'?4.9:4.8);
sql(factFile,"INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('fact7401','fact-7401',NULL,NULL,1,0,'2026-12-20T00:00:00.000Z')");
const factPage=await PublishedEpg.readFindsPage({DB:d1Standin(factFile)},{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.deepEqual(factPage.tmdbIds,['7402'],'a lid-keyed ratings_view.watchlist fact excludes the bridged tmdb_<n> show');

const scaleFile=migrated();
seedPublished(scaleFile);
const scaleIds=[],scaleFacts=[];
for(let n=1;n<=400;n++)scaleIds.push('tmdb_'+(8000+n));
seedShows(scaleFile,scaleIds,()=>4.5);
for(let n=1;n<=3000;n++)scaleFacts.push(`('fact${n}','k${n}',1,NULL,NULL,0,${q(AT)})`);
sql(scaleFile,'INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES '+scaleFacts.join(','));
const scaleQuery=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16});
const scalePlan=sqliteSync([scaleFile],{input:'EXPLAIN QUERY PLAN '+bind(scaleQuery.sql,scaleQuery.params)+';\n',encoding:'utf8'});
assert.equal(scalePlan.status,0,scalePlan.stderr);
assert.doesNotMatch(scalePlan.stdout,/SCAN ratings_view/i,scalePlan.stdout);
assert.match(scalePlan.stdout,/SEARCH r USING|USING INTEGER PRIMARY KEY/i,scalePlan.stdout);
const scalePage=await PublishedEpg.readFindsPage({DB:d1Standin(scaleFile)},{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(scalePage.tmdbIds.length,16);

const personalQuery=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16,personalFacts:true});
assert.match(personalQuery.sql,/personal_fact/);
assert.doesNotMatch(personalQuery.sql,/ratings_view/);
assert.doesNotMatch(personalQuery.sql,/r\.watchlist IS NOT NULL/);
const personalPlan=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+bind(personalQuery.sql,personalQuery.params)+';\n',encoding:'utf8'});
assert.equal(personalPlan.status,0,personalPlan.stderr);
assert.doesNotMatch(personalPlan.stdout,/SCAN personal_fact/i,personalPlan.stdout);

console.log('published-epg-finds-page ok');
