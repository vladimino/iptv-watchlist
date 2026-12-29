// The Finds page seeks the shows of a kept candidate set (the Films of the window that have a prediction over the floor) instead of joining every show of the window. The set is read once per run,
// generation, carry, prediction route, floor and profile version and kept for an hour in the isolate. The page must answer as before, a user's own facts must apply at once, and the by-film read of
// the page's Films must list the same showings as the whole-window read. Offline sqlite stand-in over the real migration chain.
import assert from 'node:assert/strict';
import * as PublishedEpg from '../src/published-epg.js';
import {readShowsByTmdb} from '../src/availability-reader.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated, sql as rawSql} from './prediction-d1-flow-lib.mjs';
import {attaching} from './attach-shows.mjs';
import {filmPredictionSql} from './finds-film-id-seed.mjs';
import {STAGE_A_OPEN_SQL,watchedFactSql} from './stage-a-consumed.mjs';

const sql=attaching(rawSql),hour=3600000,now=Date.now(),RUN='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const file=migrated(),base={DB:d1Standin(file)};
sql(file,STAGE_A_OPEN_SQL);
sql(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z')`);
sql(file,`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=1,watchlist_generation=1`);
const show=(n,offset,channel='c'+(n%3))=>`('${RUN}','tmdb_${n}','${channel}',${now+offset*hour},${now+(offset+2)*hour},'Ch${n%3}','discovery','slot')`;
const shows=list=>sql(file,'INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES '+list.join(','));
const pointer=(n,rating)=>sql(file,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES ('tmdb_${n}','k${n}','s','2026-12-20T00:00:00Z','{"predictedRating":${rating},"probability4Plus":0.9,"confidence":"high","stale":false}',${rating})`);
// Films 1..6 pass the floor, 7..12 do not; Film 13 has no prediction yet.
const rows=[];
for(let n=1;n<=13;n++){rows.push(show(n,-n),show(n,n));if(n<=6)pointer(n,4+n/10);else if(n<=12)pointer(n,3);}
shows(rows);

const input=(extra={},at=now)=>({programmeRunId:RUN,generation:1,from:at-72*hour,to:at+24*hour,now:at,minRating:4,minProbability:.7,limit:16,...extra});
const page=async(env,value)=>(await PublishedEpg.readFindsPage(env,value)).tmdbIds.join();
const env={...base},cached=(extra,at)=>page(env,input({...extra,cachedCandidates:true},at)),live=(extra,at)=>page(env,input(extra,at));

// 1. The same answer as the statement over the whole window, under every page filter.
for(const extra of [{},{channels:['Ch1']},{period:'archive'},{period:'soon'},{lastChanceOnly:true},{limit:2},{showFilmIds:['tmdb_2','tmdb_8']},{minRating:4.5}])
 assert.equal(await cached(extra),await live(extra),JSON.stringify(extra));
assert.equal(await cached(),'6,5,4,3,2,1');

// 2. A user's own action applies at once, in both directions: no user fact is part of the kept set.
sql(file,watchedFactSql('film:auto:5'));
assert.equal(await cached(),'6,4,3,2,1','a watched Film leaves at once');
sql(file,"DELETE FROM personal_fact WHERE film_id='film:auto:5'");
assert.equal(await cached(),'6,5,4,3,2,1','and returns at once');

// 3. A floor lost after the set was kept applies at once; a floor newly passed, or a first show, appears when the set is read again.
sql(file,"UPDATE prediction_pointer SET predicted_rating=3 WHERE film_id='tmdb_6'");
assert.equal(await cached(),'5,4,3,2,1');
pointer(13,4.9);
assert.equal(await live(),'13,5,4,3,2,1');
assert.equal(await cached(),'5,4,3,2,1','kept for the hour');
assert.equal(await cached({},now+PublishedEpg.FINDS_CANDIDATES_TTL_MS),await live({},now+PublishedEpg.FINDS_CANDIDATES_TTL_MS),'read again after the hour');

// 4. A new generation or a new active profile version reads the set again within the hour.
const fresh={...base,BUCKET:{}},held=()=>page(fresh,input({cachedCandidates:true}));
await held();
sql(file,"UPDATE prediction_pointer SET predicted_rating=4.95 WHERE film_id='tmdb_7'");
sql(file,"UPDATE prediction_pointer SET display_json='{\"predictedRating\":4.95,\"probability4Plus\":0.9,\"confidence\":\"high\",\"stale\":false}' WHERE film_id='tmdb_7'");
assert.ok(!(await held()).split(',').includes('7'));
sql(file,'UPDATE published_epg_authority SET generation=2');
assert.ok((await page(fresh,input({cachedCandidates:true,generation:2}))).split(',').includes('7'),'the generation is part of the key');
sql(file,"INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256) VALUES (7,'h',1,'2026-12-20T00:00:00Z','k','s')");
sql(file,"UPDATE prediction_pointer SET predicted_rating=4.96,display_json='{\"predictedRating\":4.96,\"probability4Plus\":0.9,\"confidence\":\"high\",\"stale\":false}' WHERE film_id='tmdb_8'");
assert.ok((await page(fresh,input({cachedCandidates:true,generation:2}))).split(',').includes('8'),'the active profile version is part of the key');

// 5. The by-film read of the page's Films lists what the whole-window read lists for them, and nothing of other Films.
const whole=await readShowsByTmdb(base,{nowMs:now,programmeRunId:RUN}),narrow=await readShowsByTmdb(base,{nowMs:now,programmeRunId:RUN,only:PublishedEpg.findsShowingsRows(['1','3'])});
assert.equal(narrow.status,'ok',narrow.reason);
assert.deepEqual([...narrow.showsByTmdb.keys()].sort(),['1','3']);
for(const id of ['1','3'])assert.deepEqual(narrow.showsByTmdb.get(id),whole.showsByTmdb.get(id));

// 6. The film.id prediction route keeps its own set and answers as its statement over the whole window.
for(let n=1;n<=3;n++)sql(file,filmPredictionSql(rawSql(file,`SELECT canonical_film_id AS id FROM published_epg_show WHERE film_id='tmdb_${n}' LIMIT 1`)[0].id,n,{rating:3.5+n/2}));
const byFilm={generation:2,predictionAuthority:'film_id'};
assert.equal(await page({...base},input({...byFilm,cachedCandidates:true})),'3,2,1');
assert.equal(await page({...base},input(byFilm)),'3,2,1');
// 7. The switched store (AIR-1192): its active version keys the set, the legacy `prediction_profile` row does not move any more.
const switched={...base,BUCKET:{}},byStore=()=>page(switched,input({cachedCandidates:true,generation:2}));
await byStore();
sql(file,"UPDATE prediction_pointer SET predicted_rating=4.97,display_json='{\"predictedRating\":4.97,\"probability4Plus\":0.9,\"confidence\":\"high\",\"stale\":false}' WHERE film_id='tmdb_9'");
assert.ok(!(await byStore()).split(',').includes('9'));
sql(file,"INSERT INTO prediction_profile_record (version,profile_hash,active,origin,content_sha256,total_bytes,chunk_count,created_at) VALUES (8,'"+'a'.repeat(64)+"',1,'d1','"+'b'.repeat(64)+"',2,1,'2026-12-21T00:00:00.000Z')");
assert.ok((await byStore()).split(',').includes('9'),'a publication on the switched store reads the set again');

// 8. An ordinary Discovery write does not read the set again within the hour; an owner assign (AIR-1187) is listed by the next request from its `discovery_intent` row.
const assigned={...base,BUCKET:{}},byAssign=(at=now)=>page(assigned,input({cachedCandidates:true,generation:2},at));
pointer(14,4.99);
await byAssign();
shows([show(14,1)]);
sql(file,'UPDATE discovery_authority SET generation=generation+1 WHERE id=1');
assert.ok(!(await byAssign()).split(',').includes('14'),'an ordinary Discovery write waits for the hour');
sql(file,"INSERT INTO discovery_intent (idempotency_key,kind,state,observation_key,command_json) VALUES ('assign-14','identity_assign','receipt','o14','{\"effect\":\"assign\",\"tmdbId\":\"14\"}')");
assert.equal((await byAssign()).split(',')[0],'14','an owner assign is listed at once');
// 9. A kept Film that the owner redirects stays listed through its survivor, without waiting for the hour.
const redirected={...base,BUCKET:{}},byRedirect=()=>page(redirected,input({cachedCandidates:true,generation:2}));
await byRedirect();
const [{id:from}]=rawSql(file,"SELECT canonical_film_id AS id FROM published_epg_show WHERE film_id='tmdb_2' LIMIT 1");
sql(file,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) SELECT 'film:survivor',contract_version,NULL,updated_at FROM film WHERE id='"+from+"'");
sql(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('"+from+"','film:survivor','2026-12-20T00:00:00Z')");
sql(file,"UPDATE film_external_id SET film_id='film:survivor' WHERE film_id='"+from+"'");
sql(file,"UPDATE published_epg_show SET canonical_film_id='film:survivor' WHERE canonical_film_id='"+from+"'");
assert.ok((await byRedirect()).split(',').includes('2'),'the survivor is read with the kept set');
console.log('finds candidates: ok');
