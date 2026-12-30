// Stage A consumer routing: identity from verified Film claims, then the I2 adapters. Scratch SQLite on the real
// migration chain. No production database is opened. Legacy readers stay in the Worker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {world,sql,rows,one,claimSql,clock,obs,STAMP} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';
import {writeObservation} from '../src/personal-facts.js';
import {LISTING_SQL} from './personal-g1-numbered.mjs';
import {findsPersonalRoute,attachViewPersonalRoute,freezePersonalRoute,resolveConsumerItems} from '../src/personal-consumer-route.js';
import {LISTING_CATALOGUE_SQL} from '../src/watchlist-d1.js';
import {LISTING_PIN_SQL} from '../src/watchlist-listing-evidence.js';
import {workerBundle} from './worker-bundle.mjs';

const tick=clock();
const OPEN_FILM_PERSON="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const R=(value,at,source,extra)=>obs('lb-x','rating',value,at,source,extra);
const write=(env,filmId,kind,observation)=>writeObservation(env,{filmId,kind,observation,sourceKey:'letterboxd:x',now:tick});

function sealListing(w,{evidence=[],pointerVersion=1,capturedThrough=null,sealedGeneration=1}={}){
 const through=capturedThrough??pointerVersion;
 let steps='';
 for(let v=1;v<=pointerVersion;v++)
  steps+=`UPDATE watchlist_current SET version=version+1,revision=revision+1,snapshot_id='snap${v}',list_sha256='${'a'.repeat(64)}',film_count=0,updated_at='${STAMP}' WHERE id=1;\n`;
 sql(w.file,LISTING_SQL+steps
  +`INSERT INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) VALUES (1,'capture',${sealedGeneration-1},${through},'${STAMP}');`
  +(evidence.length?`INSERT INTO watchlist_listing_evidence (source_key,witness_kind,witnessed_at,source_ref) VALUES ${evidence.map(key=>`('${key}','ledger',NULL,'fixture')`).join(',')};`:'')
  +`UPDATE watchlist_listing_capability SET mode='sealed',generation=${sealedGeneration},updated_at='${STAMP}' WHERE id=1;`);
}

function openWorld(films){
 const w=world({films});
 sql(w.file,OPEN_FILM_PERSON);
 return w;
}

const catalogFilm=(id,tmdbId)=>({id,tmdbId:String(tmdbId),canonicalIdentity:'tmdb:'+tmdbId});

{
 const legacy=world({films:['film:a'],stageA:false});
 sql(legacy.file,OPEN_FILM_PERSON+claimSql('film:a','tmdb','101'));
 assert.deepEqual(await findsPersonalRoute(legacy.env,{tmdb_101:catalogFilm('tmdb_101',101)}),{state:'legacy'},'never flipped: Finds keeps the legacy path');
}

{
 const w=openWorld(['film:new','film:rated','film:listed']);
 sql(w.file,claimSql('film:new','tmdb','101')+claimSql('film:rated','tmdb','102')+claimSql('film:listed','tmdb','103'));
 sealListing(w,{evidence:['tmdb:103']});
 await write(w.env,'film:rated','rating',await R(4,'2026-12-01T10:00:00.000Z','owner',{sourceRef:'2'}));
 const generationAfterWrite=one(w.file,'SELECT generation FROM ratings_domain_authority WHERE id=1').generation;
 const catalog={tmdb_101:catalogFilm('tmdb_101',101),tmdb_102:catalogFilm('tmdb_102',102),tmdb_103:catalogFilm('tmdb_103',103)};
 const found=await findsPersonalRoute(w.env,catalog);
 assert.equal(found.state,'ok');
 assert.equal(found.excluded.has('tmdb_101'),false,'a complete unconsumed unlist film stays a Finds candidate');
 assert.equal(found.excluded.has('tmdb_102'),true,'a rated film is excluded by film.id');
 assert.equal(found.excluded.has('tmdb_103'),true,'ever-listed evidence excludes without a Personal watchlist fact');
 const resolved=await resolveConsumerItems(w.env,[{key:'tmdb_101',tmdbId:'101'}]);
 assert.deepEqual(resolved,[{key:'tmdb_101',filmId:'film:new',sourceKeys:['tmdb:101']}]);
 const view=await attachViewPersonalRoute(w.env,{tmdb_101:{actualRating:5,watched:true,prediction:{predictedRating:4.2}},tmdb_102:{actualRating:1,watched:false}});
 assert.equal(view.state,'ok');
 assert.equal(view.films.tmdb_101.personal.coverage.state,'complete');
 assert.equal(view.films.tmdb_101.actualRating,null,'stale legacy shadows do not survive the typed attach');
 assert.equal(view.films.tmdb_102.actualRating,4);
 assert.equal(view.films.tmdb_101.prediction.predictedRating,4.2);
 const freezeRated=await freezePersonalRoute(w.env,'tmdb_102');
 assert.equal(freezeRated.disposition.disposition,'rated');
 assert.equal(freezeRated.actualAtFreeze,4);
 const freezeNew=await freezePersonalRoute(w.env,'tmdb_101');
 assert.equal(freezeNew.disposition.disposition,'unrated');
 assert.equal(freezeNew.actualAtFreeze,null);
 const freezeUnknown=await freezePersonalRoute(w.env,'unknownlid');
 assert.equal(freezeUnknown.disposition.disposition,'unknown','unknown is not unrated');
 assert.equal(one(w.file,'SELECT generation FROM ratings_domain_authority WHERE id=1').generation,generationAfterWrite,'a consumer route read writes nothing');
 assert.equal(rows(w.file,'SELECT * FROM personal_fact').length,1);
}

{
 const listingCatalogue=sql=>/sqlite_master/i.test(sql)&&/watchlist_listing_/i.test(sql);
 const writes=sql=>/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
 const w=openWorld(['film:new','film:rated','film:listed']);
 sql(w.file,claimSql('film:new','tmdb','101')+claimSql('film:rated','tmdb','102')+claimSql('film:listed','tmdb','103'));
 sealListing(w,{evidence:['tmdb:103']});
 const catalog={tmdb_101:catalogFilm('tmdb_101',101),tmdb_102:catalogFilm('tmdb_102',102),tmdb_103:catalogFilm('tmdb_103',103)};
 const findsSeen=[];
 w.env.DB=d1Standin(w.file,{onQuery:text=>findsSeen.push(text)});
 const found=await findsPersonalRoute(w.env,catalog);
 assert.equal(found.state,'ok');
 assert.equal(found.excluded.has('tmdb_103'),true);
 assert.equal(findsSeen.some(listingCatalogue),false,'GET Finds does not scan sqlite_master for listing objects');
 assert.equal(findsSeen.some(sql=>sql.includes(LISTING_CATALOGUE_SQL)),false);
 assert.ok(findsSeen.some(sql=>sql===LISTING_PIN_SQL||sql.includes(LISTING_PIN_SQL)),'GET Finds pins capability⋈pointer');
 assert.ok(findsSeen.some(sql=>/watchlist_listing_evidence WHERE source_key IN/i.test(sql)),'everListed IN remains');
 assert.equal(findsSeen.some(writes),false,'GET Finds listing pin is write-free');
 const viewSeen=[];
 w.env.DB=d1Standin(w.file,{onQuery:text=>viewSeen.push(text)});
 const view=await attachViewPersonalRoute(w.env,{tmdb_101:{actualRating:5,watched:true},tmdb_103:{actualRating:1}});
 assert.equal(view.state,'ok');
 assert.equal(viewSeen.some(listingCatalogue),false,'GET view attach does not scan sqlite_master for listing objects');
 assert.equal(viewSeen.some(sql=>sql.includes(LISTING_CATALOGUE_SQL)),false);
 assert.equal(viewSeen.some(sql=>/watchlist_listing_evidence WHERE source_key IN/i.test(sql)),false,'view attach does not page everListed');
 assert.equal(viewSeen.some(writes),false,'GET view attach is write-free');
}

// AIR-1302: listing evidence stored under a movie id a Film has left still counts, for a replaced id (ADR 0305) and a retired claim (ADR 0057); an id another Film claims does not.
{
 const retire="INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r-104','film:tv','retire','tvlid','104','9','{}','{\"by\":\"owner\",\"at\":\""+STAMP+"\",\"source\":\"t\"}','owner_request','{}','"+STAMP+"');";
 const build=rival=>{
  const w=openWorld(['film:moved','film:tv','film:rival']);
  sql(w.file,claimSql('film:moved','tmdb','101')+claimSql('film:moved','tmdb_dead','100',{trusted:0})+claimSql('film:tv','tmdb_tv','9')+claimSql('film:tv','tmdb','104',{trusted:0})+claimSql('film:tv','letterboxd','tvlid')+retire
   +(rival?claimSql('film:rival','tmdb_dead','100',{trusted:0})+claimSql('film:rival','tmdb','104',{trusted:0}):''));
  sealListing(w,{evidence:['tmdb:100','tmdb:104']});
  return w;
 };
 const w=build(false),seen=[];
 w.env.DB=d1Standin(w.file,{onQuery:text=>seen.push(text)});
 assert.deepEqual(await resolveConsumerItems(w.env,[{key:'tmdb_101',tmdbId:'101'},{key:'tvlid'},{key:'both',tmdbId:'100',letterboxd:'tvlid'},{key:'tmdb_104',tmdbId:'104'}]),[
  {key:'tmdb_101',filmId:'film:moved',sourceKeys:['tmdb:101','tmdb:100']},
  {key:'tvlid',filmId:'film:tv',sourceKeys:['letterboxd:tvlid','tmdb:104']},
  {key:'both',filmId:null,sourceKeys:[]},
  {key:'tmdb_104',filmId:null,sourceKeys:[]},
 ],'a former id of another Film contradicts a reference; a bare retired id names no Film');
 assert.equal((await findsPersonalRoute(w.env,{tmdb_101:catalogFilm('tmdb_101',101)})).excluded.has('tmdb_101'),true,'listed under the replaced id is still listed');
 const rivalled=build(true);
 assert.deepEqual(await resolveConsumerItems(rivalled.env,[{key:'tmdb_101',tmdbId:'101'},{key:'tvlid'}]),[
  {key:'tmdb_101',filmId:'film:moved',sourceKeys:['tmdb:101']},
  {key:'tvlid',filmId:'film:tv',sourceKeys:['letterboxd:tvlid']},
 ],'an id another Film claims is never joined');
}

{
 const moved=openWorld(['film:a']);
 sql(moved.file,claimSql('film:a','tmdb','101')+"UPDATE personal_stage SET state='held',generation=2 WHERE stage='A';");
 sealListing(moved);
 const refused=await findsPersonalRoute(moved.env,{tmdb_101:catalogFilm('tmdb_101',101)});
 assert.equal(refused.state,'unavailable','a flipped marker that is no longer open fails closed');
}

{
 const unsealed=openWorld(['film:a']);
 sql(unsealed.file,claimSql('film:a','tmdb','101')+LISTING_SQL+"INSERT INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) VALUES (1,'capture',0,0,'"+STAMP+"');");
 const refused=await findsPersonalRoute(unsealed.env,{tmdb_101:catalogFilm('tmdb_101',101)});
 assert.equal(refused.state,'unavailable','unsealed listing evidence refuses Finds rather than reading as empty');
 const view=await attachViewPersonalRoute(unsealed.env,{tmdb_101:{actualRating:9,prediction:{predictedRating:4}}});
 assert.equal(view.state,'ok','the enrichment view does not page listing evidence');
 assert.equal(view.films.tmdb_101.actualRating,null);
 assert.equal(view.films.tmdb_101.personal.coverage.state,'complete');
}

{
 for(const file of ['src/worker.js','src/enrichment.js']){
  const text=fs.readFileSync(file,'utf8');
  assert.ok(text.includes('PersonalConsumerRoute'),file+' adopts the consumer route');
  assert.ok(!/personal_fact|personal_stage/.test(text),file+' does not name Personal tables');
 }
 assert.ok(fs.readFileSync('src/worker.js','utf8').includes('catalogConsumed'),'legacy Finds readers stay for the later retirement');
 const worker=fs.readFileSync('src/worker.js','utf8');
 assert.equal(worker.includes('paintFacts'),false,'derivedViewIndex does not overlay every personal_fact row');
 assert.equal(worker.includes('LISTING_CATALOGUE_SQL'),false);
 assert.equal(/sqlite_master[\s\S]{0,200}watchlist_listing_/.test(worker),false,'derivedViewIndex does not catalogue listing objects');
 assert.ok(worker.includes('findsPersonalRoute'),'GET catalog/available uses the Finds consumer route');
 assert.ok(fs.readFileSync('build.mjs','utf8').includes('personal-consumers.js'));
 assert.ok(fs.readFileSync('build.mjs','utf8').includes('watchlist-listing-evidence.js'));
 const WB=workerBundle();
 const bundle=fs.readFileSync(WB.index,'utf8');
 for(const name of ['readPersonalConsumerAuthority','readPersonalConsumerTerms','everListed','PersonalConsumerRoute','findsPersonalRoute','attachPersonalToEntries'])
  assert.ok(bundle.includes(name),'the bundle contains '+name);
 assert.ok(bundle.includes('catalogConsumed'),'the bundle still contains the legacy consumed reader');
}

console.log('Personal consumer route: identity, Finds, view, footer, freeze and bundle wiring passed');
