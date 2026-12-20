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
assert.match(filmIdQuery.sql,/GROUP BY s\.film_id/);
assert.match(filmIdQuery.sql,/LIMIT \?/);
assert.equal(filmIdQuery.params.at(-1),16);

console.log('published-epg-finds-page ok');
