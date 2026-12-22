// AIR-905 / ADR 0246 G5. After Stage A is open at its flip generation the leftover A readers
// (`ratings_view` overlay, Finds consumed SQL, links index) and dead writers (`projectView`,
// `applyFilmsListScan`, `scan_facts`) are unreachable. Physical DROP is a separate owner GO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {world, sql, claimSql, STAMP} from './personal-facts-support.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';
import * as PublishedEpg from '../src/published-epg.js';
import * as WatchlistD1 from '../src/watchlist-d1.js';
import {d1Standin} from './d1-standin.mjs';
import {effectWriters} from '../src/letterboxd-sync-effects.js';

const HEX='a'.repeat(64);
const AT=STAMP;

{
 assert.deepEqual(WatchlistD1.EFFECTS,['retention','removal_enqueue']);
 assert.ok(WatchlistD1.ALL_EFFECTS.includes('scan_facts'),'leftover pending scan_facts still drain');
 assert.ok(WatchlistD1.RETIRED_EFFECTS.includes('scan_facts'));
 const watchlist=fs.readFileSync('src/letterboxd-sync-watchlist.js','utf8');
 assert.equal(watchlist.includes("only: ['scan_facts']"),false,'pre-admission scan_facts drain is gone');
 const identity=fs.readFileSync('src/letterboxd-diary-identity.js','utf8');
 assert.match(identity,/if\(!own\.factKey&&!relational&&route!=='watchlist_admission'\)/,'Watchlist LID-first does not wait for a Personal factKey');
 const effects=fs.readFileSync('src/letterboxd-sync-effects.js','utf8');
 assert.ok(effects.includes('facts:retired:'));
 assert.equal(effects.includes('facts.applyWatchlistScan'),false);
 const facts=fs.readFileSync('src/letterboxd-facts.js','utf8');
 assert.ok(facts.includes("authority==='d1')return {stored:false,written:0,carried:0,conflicts:0,outcomes:{},retired:true}"));
 const ratings=fs.readFileSync('src/ratings-d1.js','utf8');
 assert.ok(ratings.includes('DROP')===false);
 assert.equal(fs.readFileSync('src/personal-stage-a-route.js','utf8').includes('compatBump:true'),false,'AIR-915 retired the Stage A route compat bump');
}

{
 const writers=effectWriters({
  repository:{readSnapshot:async()=>({ok:true,snapshot:{scanId:'s',films:[],observedAt:AT}})},
  facts:{applyWatchlistScan:async()=>{throw new Error('scan_facts must not write Personal');}},
  retention:{},removal:{},tmdbOf:async()=>{throw new Error('tmdb');},removalRef:async()=>null
 });
 assert.equal(await writers.scan_facts({},{snapshotId:'snap-1'}),'facts:retired:snap-1');
}

{
 const w=world({films:['film:a'],stageA:true});
 sql(w.file,claimSql('film:a','tmdb','42')+claimSql('film:a','letterboxd','lidA'));
 sql(w.file,`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_42','tmdb-42',1,5,1,1,'${AT}');`);
 sql(w.file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES ('film:a','watched',1,'${AT}','owner',NULL,'tmdb:42',NULL,'${HEX}',NULL,1,'${AT}'),('film:a','rating',4,'${AT}','owner',NULL,'tmdb:42',NULL,'${'b'.repeat(64)}',NULL,1,'${AT}');`);
 const overlaid=await RatingsD1.overlayView(w.env,{tmdb_42:{actualRating:9,watched:false,watchlist:true,prediction:{x:1}}});
 assert.equal(overlaid.tmdb_42.actualRating,undefined,'stale ratings_view is not overlaid after A open');
 assert.equal(overlaid.tmdb_42.watched,undefined);
 assert.equal(overlaid.tmdb_42.watchlist,undefined);
 assert.equal(overlaid.tmdb_42.prediction.x,1);
 const items=await RatingsD1.viewItems(w.env,['tmdb_42'],{tmdb_42:{actualRating:9,watched:true,watchlist:true}});
 assert.equal(items.tmdb_42.actualRating,undefined);
 assert.equal(items.tmdb_42.watched,undefined);
 const factView=await RatingsD1.overlayFactView(w.env,{});
 assert.equal(factView.tmdb_42.watched,true);
 assert.equal(factView.tmdb_42.actualRating,4);
 assert.equal(factView.lidA.watched,true);
 assert.equal(factView.tmdb_42.watchlist,undefined,'watchlist membership is not a Personal fact after G4');
 const projected=await RatingsD1.projectView(w.env,[{factKey:'tmdb-42',links:{tmdb:'42'},watched:{value:true},rating:{value:5}}]);
 assert.deepEqual(projected,{owned:true,changed:0});
 const still=w.env.DB.sql("SELECT actual_rating FROM ratings_view WHERE alias_id='tmdb_42'")[0];
 assert.equal(Number(still.actual_rating),5,'projectView does not rewrite ratings_view after A open');
}

{
 // AIR-993: a full page (300 ids) and a second page stay inside D1's 100-parameter limit; one parameter per id failed the footer index on every read.
 const count=350,ids=Array.from({length:count},(_,i)=>'film:p'+String(i).padStart(4,'0'));
 const w=world({films:ids,stageA:true});
 sql(w.file,ids.map((id,i)=>claimSql(id,'tmdb',String(1000+i))).join('')+'INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES '
  +ids.map((id,i)=>`('${id}','rating',4,'${AT}','owner',NULL,'tmdb:${1000+i}',NULL,'${String(i).padStart(64,'0')}',NULL,1,'${AT}')`).join(',')+';');
 const view=await RatingsD1.overlayFactView({...w.env,DB:d1Standin(w.file,{maxBinds:100})},{});
 assert.equal(Object.keys(view).length,count);
 assert.ok(Object.values(view).every(item=>item.actualRating===4));
}

{
 const personal=PublishedEpg.findsPageQuery({programmeRunId:'g',from:1,to:2,now:3,minRating:4,minProbability:.7,limit:16,personalFacts:true});
 assert.match(personal.sql,/personal_fact/);
 assert.doesNotMatch(personal.sql,/ratings_view/);
 assert.doesNotMatch(personal.sql,/r\.watchlist IS NOT NULL/);
 const legacy=PublishedEpg.findsPageQuery({programmeRunId:'g',from:1,to:2,now:3,minRating:4,minProbability:.7,limit:16});
 assert.match(legacy.sql,/ratings_view/);
 assert.doesNotMatch(legacy.sql,/personal_fact/);
}

console.log('personal-stage-a-retirement: leftover A readers/writers skip after Stage A open; scan_facts retired; compat bump retired at AIR-915');
