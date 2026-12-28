// AIR-903. GET /api/catalog/available page: filter+sort+LIMIT in D1 so identity SEARCH
// never materializes the 96h catalogFilms dump. Offline sqlite stand-in; no Cloudflare.
import assert from 'node:assert/strict';
import * as PublishedEpg from '../src/published-epg.js';
import {findsPageRead} from './finds-page-read.mjs';
import {canonicalRecoveryProvider} from '../src/film-prediction-runtime.js';
import {createPredictionViewRead} from '../src/prediction-view-reader.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql as rawSql} from './prediction-d1-flow-lib.mjs';
import {attaching,FILM_PERSON_OPEN_SQL} from './attach-shows.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {filmPredictionSql} from './finds-film-id-seed.mjs';
import {STAGE_A_OPEN_SQL,watchedFactSql,watchedMovieSql} from './stage-a-consumed.mjs';

const sql=attaching(rawSql);
const hour=3600000,now=Date.now(),from=now-72*hour,to=now+24*hour;
const G1='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const file=migrated();
sql(file,STAGE_A_OPEN_SQL);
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
assert.match(query.sql,/GROUP BY 'tmdb_'\|\|pe\.value/);
assert.match(query.sql,/ORDER BY MAX\(p\.predicted_rating\) DESC/);
assert.doesNotMatch(query.sql,/UNION ALL/);
assert.match(query.sql,/film_external_id/);
assert.match(query.sql,/watchlist_film w ON w\.film_id=tmdb\.film_id/);
assert.doesNotMatch(query.sql,/watchlist_member|watchlist_current/);
// AIR-946: in the floor page the exclusions correlate on the joined pointer, after the floor, so they are evaluated only for passing shows.
assert.match(query.sql,/pf\.film_id=p\.film_id|pf\.film_id='tmdb_'/);
assert.ok(query.sql.indexOf('p.predicted_rating>=?')<query.sql.indexOf('p.film_id NOT IN'),'the floor comes before the exclusions');
assert.match(query.sql,/pf\.film_id=tmdb\.film_id/);
assert.doesNotMatch(query.sql,/ratings_view/);
assert.doesNotMatch(query.sql,/film_id=s\.film_id OR EXISTS/,'consumed must not nested-loop the fact rows behind OR EXISTS');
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
assert.doesNotMatch(plan.stdout,/SCAN (pf|personal_fact)\b/i,plan.stdout);

const env={DB:d1Standin(file)};
const page=await findsPageRead(env,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(page.tmdbIds.length,16,'D1 returns the page, not every window film');
assert.deepEqual(page.tmdbIds,Array.from({length:16},(_,i)=>String(1001+i)),'sort is predicted rating descending');
assert.ok(!page.tmdbIds.includes('3001'),'a watchlist member is not a Find');
assert.ok(!page.tmdbIds.includes('2001'),'below the Finds floor is not a Find');
assert.ok(!page.tmdbIds.includes('4001'),'a show outside the 96h window is not a Find');
assert.ok(page.tmdbIds.every(id=>page.showsByTmdb.get(id)?.length),'every page Film has its by-film showings');
const pageFilms=new Set(page.tmdbIds.map(id=>'tmdb_'+id));

// AIR-1051: «Особо жду» cuts the shows before the LIMIT, so a find ranked below the first page is still found.
const wanted=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16,showFilmIds:['tmdb_1030']});
assert.ok(!page.tmdbIds.includes('1030'),'rank 30 is outside the unfiltered page');
assert.deepEqual(wanted.tmdbIds,['1030']);
assert.deepEqual((await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16,showFilmIds:[]})).tmdbIds,[]);

const channelPage=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,channels:['Two'],minRating:4,minProbability:.7,limit:16});
assert.deepEqual(channelPage.tmdbIds,['4002'],'channel is applied in SQL before LIMIT');

sql(file,Array.from({length:16},(_,i)=>watchedMovieSql(1001+i)).join(''));
const unwatched=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(unwatched.tmdbIds.length,16);
assert.ok(!unwatched.tmdbIds.some(id=>Number(id)>=1001&&Number(id)<=1016),'watched/rated is excluded in SQL before LIMIT');
assert.ok(unwatched.tmdbIds.includes('1017'),'the next unwatched floor-passing film enters the page');

sql(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES "
 +`('tmdb_4002','4002','movie','tmdb:4002',NULL,${q(G1)},1,'current',${q(JSON.stringify({id:'tmdb_4002',tmdbId:'4002',actors:[{id:'tmdb_actor/special',name:'Special'}],directors:[{id:'tmdb_director/1',name:'Director'}],genres:['Драма']}))})`);
const actorPage=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,actorNeedles:['tmdb_actor/special','person:tmdb_actor/special'],minRating:4,minProbability:.7,limit:16});
assert.deepEqual(actorPage.tmdbIds,['4002'],'actor credit is applied in SQL before LIMIT');
// AIR-1236: countries are OR and cut before the LIMIT; a Film without stored countries matches none. tmdb_1030..1032 sit below the first page.
for(const [n,codes] of [[1030,['US']],[1031,['FR','GB']],[1032,['DE']]]){
 const id='film:country-'+n;
 sql(file,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,NULL,'2026-12-20T00:00:00.000Z')`);
 sql(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'tmdb',${q(String(n))},1,0)`);
 codes.forEach((code,position)=>sql(file,`INSERT INTO film_production_country (film_id,country_code,position) VALUES (${q(id)},${q(code)},${position})`));
}
const byCountries=async countries=>(await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,countries,minRating:4,minProbability:.7,limit:16})).tmdbIds;
assert.deepEqual(await byCountries(['US']),['1030'],'a find below the first page is not lost behind the LIMIT');
assert.deepEqual(await byCountries(['GB','US']),['1030','1031'],'any selected country');
assert.deepEqual(await byCountries(['JP']),[],'no stored country, no match');
assert.equal((await byCountries([])).length,16,'an empty selection is no filter');
const byGenres=async genreNeedles=>(await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,genreNeedles,minRating:4,minProbability:.7,limit:16})).tmdbIds;
assert.deepEqual(await byGenres([['Драма','драма']]),['4002'],'a genre is applied in SQL before LIMIT');
assert.deepEqual(await byGenres([['Драма','драма'],['Комедия','комедия']]),[],'genres are AND in SQL: every selected genre is asked for');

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
const soonPage=await PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:1,from,to,now,channels:['Beta'],period:'soon',minRating:4,minProbability:.7,limit:16});
assert.deepEqual(soonPage.tmdbIds,Array.from({length:5},(_,i)=>String(5101+i)),'period=soon is lifecycle over channel-scoped shows, not a future-show EXISTS');
assert.ok(!soonPage.tmdbIds.includes('5001'),'archive+future on the selected channel does not spend LIMIT');

// ADR 0311: a removed Film is not a Find; the next one enters the page. The legacy show id maps to the Film by its trusted tmdb claim.
const removeFilm=id=>"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('rm-"+id+"','"+id+"','remove',NULL,'site','2026-12-26T12:00:00.000Z')";
const request={programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16};
const before=(await PublishedEpg.readFindsPage(env,request)).tmdbIds;
sql(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:gone',1,'2026-12-26T00:00:00Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:gone','tmdb','"+before[0]+"',1,0)");
assert.deepEqual((await PublishedEpg.readFindsPage(env,request)).tmdbIds,before,'a Film alone changes nothing');
sql(file,removeFilm('film:gone'));
const after=(await PublishedEpg.readFindsPage(env,request)).tmdbIds;
assert.ok(!after.includes(before[0])&&after.length===16,'the removed Film leaves before the LIMIT');

await assert.rejects(()=>PublishedEpg.readFindsPage(env,{programmeRunId:G1,generation:99,from,to,now,minRating:4,minProbability:.7,limit:16}),error=>error.code==='published_epg_fence');

const capped=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:8000});
assert.equal(capped.limit,PublishedEpg.FINDS_PAGE_CAP);
assert.equal(query.predictionAuthority,'legacy');
assert.match(query.sql,/(?<!film_)prediction_pointer/);

const filmIdQuery=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16,predictionAuthority:'film_id'});
assert.equal(filmIdQuery.predictionAuthority,'film_id');
assert.match(filmIdQuery.sql,/INDEXED BY published_epg_show_by_generation/);
assert.doesNotMatch(filmIdQuery.sql,/(?<!film_)prediction_pointer/);
assert.match(filmIdQuery.sql,/film_prediction_pointer/);
assert.match(filmIdQuery.sql,/film_prediction_version/);
assert.match(filmIdQuery.sql,/personal_fact/);
assert.match(filmIdQuery.sql,/film_external_id/);
assert.match(filmIdQuery.sql,/watchlist_film/);
assert.match(filmIdQuery.sql,/GROUP BY 'tmdb_'\|\|/);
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
sql(lidFile,STAGE_A_OPEN_SQL);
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
sql(snapFile,STAGE_A_OPEN_SQL);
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
const listedOnly=await PublishedEpg.readFindsPage(snapEnv,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.ok(listedOnly.tmdbIds.includes('7201'),'a listed Letterboxd id alone is not membership');
sql(snapFile,`INSERT INTO watchlist_film (film_id,updated_at) SELECT film_id,${q(AT)} FROM film_external_id WHERE scheme='letterboxd' AND value LIKE 'cur72%'`);
const d1Snap=await PublishedEpg.readFindsPage(snapEnv,{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.deepEqual(d1Snap.tmdbIds,snapOpen.map(id=>id.slice(5)),'member Films exclude their tmdb_<n> shows before LIMIT');

const factFile=migrated();
sql(factFile,STAGE_A_OPEN_SQL);
seedPublished(factFile);
seedClaims(factFile,7401,'fact7401');
seedShows(factFile,['tmdb_7401','tmdb_7402'],id=>id==='tmdb_7401'?4.9:4.8);
sql(factFile,watchedFactSql('film:tmdb:7401'));
const factPage=await PublishedEpg.readFindsPage({DB:d1Standin(factFile)},{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.deepEqual(factPage.tmdbIds,['7402'],'a fact of the Film that owns the TMDB movie excludes the bridged tmdb_<n> show');

// A rating alone is consumption; `watched` = 0 is not.
for(const [kind,value,expected] of [['rating',3.5,['7402']],['watched',0,['7401','7402']]]){
 const kindFile=migrated();
 sql(kindFile,STAGE_A_OPEN_SQL);seedPublished(kindFile);seedClaims(kindFile,7401,'kind7401');
 seedShows(kindFile,['tmdb_7401','tmdb_7402'],id=>id==='tmdb_7401'?4.9:4.8);
 sql(kindFile,watchedFactSql('film:tmdb:7401').replace("'watched',1,",`'${kind}',${value},`));
 const page=await PublishedEpg.readFindsPage({DB:d1Standin(kindFile)},{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
 assert.deepEqual(page.tmdbIds,expected,kind+' '+value);
}

const scaleFile=migrated();
sql(scaleFile,STAGE_A_OPEN_SQL);
seedPublished(scaleFile);
const scaleIds=[];
for(let n=1;n<=400;n++)scaleIds.push('tmdb_'+(8000+n));
seedShows(scaleFile,scaleIds,()=>4.5);
sql(scaleFile,Array.from({length:3000},(_,i)=>watchedMovieSql(20000+i)).join(''));
const scaleQuery=PublishedEpg.findsPageQuery({programmeRunId:G1,from,to,now,minRating:4,minProbability:.7,limit:16});
const scalePlan=sqliteSync([scaleFile],{input:'EXPLAIN QUERY PLAN '+bind(scaleQuery.sql,scaleQuery.params)+';\n',encoding:'utf8'});
assert.equal(scalePlan.status,0,scalePlan.stderr);
assert.doesNotMatch(scalePlan.stdout,/SCAN (pf|personal_fact)\b/i,scalePlan.stdout);
assert.match(scalePlan.stdout,/SEARCH pf USING/i,scalePlan.stdout);
const scalePage=await PublishedEpg.readFindsPage({DB:d1Standin(scaleFile)},{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
assert.equal(scalePage.tmdbIds.length,16);

// The `film_id` page is the legacy page over the relational authority: the same floor before the LIMIT and the same order, not the first 16 Films by id. The verdicts below are held by both authorities.
{
 const parityFile=migrated();
 sql(parityFile,STAGE_A_OPEN_SQL);seedPublished(parityFile);
 const verdicts=[];
 // 16 Films that sort first by id and fail the floor in each of its ways; no prediction at all; a conflict.
 for(let n=1;n<=16;n++)verdicts.push([9000+n,[{rating:3.5},{rating:5,chance:.6},{rating:5,confidence:'low'},{rating:5,stale:true}][n%4]]);
 verdicts.push([9017,null],[9018,{rating:5,conflict:true}]);
 // 24 passing Films, better ones later by id; equal ratings are ordered by probability, then by id.
 for(let n=1;n<=24;n++)verdicts.push([9100+n,{rating:n>16?5:n>8?4.5:4,chance:.7+(n%3)*.05}]);
 const rows=[],ptrs=[];
 let relational='';
 for(const [tmdb,verdict] of verdicts){
  const id='tmdb_'+tmdb,filmId='film:tmdb:'+tmdb;
  seedClaims(parityFile,tmdb,'par'+tmdb);
  rows.push(show(id,now-hour));
  if(!verdict)continue;
  const {rating,chance=.8,confidence='high',stale=false,conflict=false}=verdict;
  if(!conflict)ptrs.push(pointer(id,rating,display(rating,{chance,confidence,stale})));
  relational+=filmPredictionSql(filmId,tmdb,verdict);
 }
 sql(parityFile,'INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, end_ms, channel, basis, match_reason) VALUES '+rows.join(','));
 sql(parityFile,'INSERT INTO prediction_pointer (film_id, r2_key, content_sha256, updated_at, display_json, predicted_rating) VALUES '+ptrs.join(','));
 sql(parityFile,relational);
 const env={DB:d1Standin(parityFile)};
 const input={programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16};
 const legacy=await PublishedEpg.readFindsPage(env,input);
 const byId=await PublishedEpg.readFindsPage(env,{...input,predictionAuthority:'film_id'});
 assert.equal(legacy.tmdbIds.length,16);
 assert.deepEqual(byId.tmdbIds,legacy.tmdbIds,'film_id selects and orders the best 16 Films, as legacy does');
  // Bounded D1 cost: one set-based statement whose prediction reads are indexed seeks per window show.
 const built=PublishedEpg.findsPageQuery({...input,predictionAuthority:'film_id'});
 const planned=sqliteSync([parityFile],{input:'EXPLAIN QUERY PLAN '+bind(built.sql,built.params)+';\n',encoding:'utf8'});
 assert.equal(planned.status,0,planned.stderr);
 for(const alias of ['pe','p','v'])assert.match(planned.stdout,new RegExp('SEARCH '+alias+' USING'),planned.stdout);
 assert.doesNotMatch(planned.stdout,/SCAN (pe|p|v)\b/,planned.stdout);
 const statements=[];
 await PublishedEpg.readFindsPage({DB:d1Standin(parityFile,{onQuery:async text=>{statements.push(text);}})},{...input,predictionAuthority:'film_id'});
 assert.equal(statements.filter(text=>/published_epg_show/.test(text)).length,1,'the page stays one statement');
 // Materially stale versions leave before the LIMIT: the page stays full with the next best Films, at the cost of one bound list in the same statement.
 const staleVersions=legacy.tmdbIds.slice(0,8).map(tmdb=>'film:tmdb:'+tmdb+'|'+Number(tmdb).toString(16).padStart(64,'0'));
 const full=await PublishedEpg.readFindsPage(env,{...input,predictionAuthority:'film_id',limit:80});
 const refilled=await PublishedEpg.readFindsPage(env,{...input,predictionAuthority:'film_id',staleVersions});
 assert.equal(refilled.tmdbIds.length,16,'stale Films take no page slot');
 assert.deepEqual(refilled.tmdbIds,full.tmdbIds.slice(8,24),'the same order over what remains');
 assert.deepEqual((await PublishedEpg.readFindsPage(env,{...input,staleVersions})).tmdbIds,legacy.tmdbIds,'legacy has no such list');
 const excluding=PublishedEpg.findsPageQuery({...input,predictionAuthority:'film_id',staleVersions});
 assert.equal(excluding.params.length,built.params.length+1,'one bound parameter however many versions');
 const excludingPlan=sqliteSync([parityFile],{input:'EXPLAIN QUERY PLAN '+bind(excluding.sql,excluding.params)+';\n',encoding:'utf8'});
 assert.equal(excludingPlan.status,0,excludingPlan.stderr);
 assert.match(excludingPlan.stdout,/LIST SUBQUERY/,excludingPlan.stdout);
 assert.doesNotMatch(excludingPlan.stdout,/CORRELATED LIST SUBQUERY/,'the list is built once, not per show');
 // The list the runtime provider builds is in the form the page matches: a Film whose stored year differs from the current one leaves the page.
 const top=Number(legacy.tmdbIds[0]),topFilm='film:tmdb:'+top,version=top.toString(16).padStart(64,'0');
 sql(parityFile,`INSERT INTO film_prediction_basis (film_id,version_id,role,year_state,year_digest,year_digest_source,recorded_at) VALUES (${q(topFilm)},'${version}','generated_with','present','${'b'.repeat(64)}','field_row','${AT}');`
  +`INSERT INTO film_metadata_field (film_id,field,tier,source,origin,observed_at,checked_at,value_digest,write_key,written_revision,updated_at) VALUES (${q(topFilm)},'year','released','tmdb','catalog_enrichment','${AT}','${AT}','${'c'.repeat(64)}','k',1,'${AT}');`);
 const fromRuntime=(await canonicalRecoveryProvider(env.DB)).staleVersions();
 assert.deepEqual(fromRuntime,[topFilm+'|'+version]);
 assert.deepEqual((await PublishedEpg.readFindsPage(env,{...input,predictionAuthority:'film_id',staleVersions:fromRuntime})).tmdbIds,full.tmdbIds.slice(1,17));
 // The request pays for one recovery read: the list and the later verdicts come from the same provider.
 let providers=0;
 const provider={coverage:'canonical',ready:true,revision:'r1',deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,staleVersions:()=>staleVersions,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'})};
 const scope=await createPredictionViewRead({facadeFor:()=>({route:async()=>({route:'film_id',token:'t'})}),recoveryFor:async()=>{providers++;return provider;}}).select({});
 assert.deepEqual(await scope.staleVersions(),staleVersions);
 await scope.recovery();
 assert.equal(providers,1);
 await scope.still();
}

// Without an open Stage A there is no source of consumed facts: the page is refused, never served as if nothing was watched.
for(const statement of ["DELETE FROM personal_stage","UPDATE personal_stage SET state='held'","UPDATE personal_stage SET generation=2"]){
 const closedFile=migrated();
 sql(closedFile,STAGE_A_OPEN_SQL);seedPublished(closedFile);sql(closedFile,statement+" WHERE stage='A'");
 await assert.rejects(()=>PublishedEpg.readFindsPage({DB:d1Standin(closedFile)},{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16}),error=>error.code==='published_epg_unavailable',statement);
}

// AIR-1155: a show row is offered through its `film.id`, never through its storage key.
{
 const idFile=migrated();
 rawSql(idFile,STAGE_A_OPEN_SQL);
 rawSql(idFile,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES (${q(G1)},'published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z')`);
 rawSql(idFile,`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id=${q(G1)},generation=1,watchlist_generation=1`);
 rawSql(idFile,FILM_PERSON_OPEN_SQL.slice(0,-1));
 rawSql(idFile,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:survivor',1,'2026-01-01T00:00:00.000Z'),('film:bare',1,'2026-01-01T00:00:00.000Z');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:survivor','tmdb','501',1,0);
INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:merged','film:survivor','2026-01-01T00:00:00.000Z')`);
 const row=(key,offset,canonical,tmdb)=>`(${q(G1)},${q(key)},'c-one',${now-offset*hour},${now-offset*hour+hour},'One','discovery','slot',${canonical?q(canonical):'NULL'},${tmdb?q(tmdb):'NULL'})`;
 // The merged record's row, a row nobody attached (old readers offered it by its key) and a row whose reference is not a trusted claim of its Film.
 rawSql(idFile,'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason,canonical_film_id,source_tmdb) VALUES '+[row('tmdb_500',3,'film:merged','501'),row('tmdb_502',5,null,null),row('tmdb_503',7,'film:bare','503')].join(','));
 rawSql(idFile,'INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES '+['tmdb_500','tmdb_501','tmdb_502','tmdb_503'].map(id=>pointer(id,4.5,display(4.5))).join(','));
 const read=await findsPageRead({DB:d1Standin(idFile)},{programmeRunId:G1,generation:1,from,to,now,minRating:4,minProbability:.7,limit:16});
 assert.deepEqual(read.tmdbIds,['501'],'the merged row is offered under the survivor; unattached and unclaimed rows are not offered');
 assert.equal(read.showsByTmdb.get('501')?.length,1);
}

console.log('published-epg-finds-page ok');
