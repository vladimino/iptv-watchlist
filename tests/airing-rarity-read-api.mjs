// AIR-1272 / ADR 0322: the rarity reader of the API answers on real SQLite over the whole numbered chain plus the staged carrier, and the routes of the production bundle. Offline; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as PublishedEpg from '../src/published-epg.js';
import {attachRarity,filmRarity,rarityByFilm,rarityFilter,RARITY_CLAIMS_SQL,RARITY_CONTEXT_SQL} from '../src/airing-rarity-read.js';
import {addDays} from '../src/airing-rarity.js';
import {openAvailabilityWindow} from '../src/availability-reader.js';
import {searchFilms} from '../src/film-search-reader.js';
import {guideIndex} from '../src/guide-route.js';
import {filmCardFacts} from '../src/person-page-route.js';
import {madridDayKey} from '../src/domain/orchestration-policy.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql as rawSql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import {loadBundle,buildScenario,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';

const CARRIER=fs.readFileSync('migrations/staged/film-airing-rarity.sql','utf8');
const hour=3600000,now=Date.now(),today=madridDayKey(now),iso=ms=>new Date(ms).toISOString();
const q=value=>value===null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
// A reliable projection: every day of the window stored as covered, a current maintenance pass and notification pass.
const READY=`DELETE FROM film_airing_rarity_state;DELETE FROM notification_pass;
INSERT INTO film_airing_rarity_state (id,fill_started_at,fill_paged_at,fill_completed_at,history_since,last_success_at,maintained_published_at,strict_from_day,early_covered_days)
 VALUES (1,'${iso(now)}','${iso(now)}','${iso(now)}','${addDays(today,-59)}','${iso(now)}','${iso(now)}','${addDays(today,1)}','${JSON.stringify(Array.from({length:60},(_,n)=>addDays(today,-n)))}');
INSERT INTO notification_pass (id,baseline_at,last_success_at) VALUES (1,'${iso(now)}','${iso(now)}');`;
const daysAgo=(...list)=>list.map(n=>addDays(today,-n));
const row=(film,days,extra={})=>{
 const values={film_id:film,recent_days:JSON.stringify(days),latest_day:days[0]??null,rare_from:days.length>5?addDays(days[5],60):null,...extra};
 return `INSERT INTO film_airing_rarity (${Object.keys(values)}) VALUES (${Object.values(values).map(value=>typeof value==='number'?value:q(value))});`;
};

// ---- the reader and the Finds page ----
{
 const file=migrated(121),db=d1Standin(file),env={DB:db},G='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const run=text=>rawSql(file,text);
 run(STAGE_A_OPEN_SQL);
 run(`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${G}','published','${iso(now)}','x','${iso(now)}');
 UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${G}',generation=1,watchlist_generation=1;`);
 const film=n=>'film:tmdb:'+(1000+n),films=[1,2,3,4,5,6,7,8].map(film),retired='film:tmdb:9999';
 const show=(n,start,end=start+2*hour)=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason,canonical_film_id) VALUES ('${G}','tmdb_${1000+n}','c${n}-${start}',${start},${end},'One','discovery','slot','${film(n)}');`;
 for(const n of [1,2,3,4,5,6,7,8,9]){
  const id=n===9?retired:film(n),rating=5-n*0.05;
  run(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${iso(now)}');`);
  if(n===9)continue;
  run(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','tmdb','${1000+n}',1,0);`
   +`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json,predicted_rating) VALUES ('tmdb_${1000+n}','pv/${n}','s','${iso(now)}','{"predictedRating":${rating},"probability4Plus":0.8,"confidence":"high","stale":false}',${rating});`);
 }
 // Films 1-3 and 6-8 are on air; film 4 has only an archive about to expire; film 5 has a future show.
 run([1,2,3,6,7,8].map(n=>show(n,now-hour)).join('')+show(4,now-70*hour,now-69*hour)+show(5,now+2*hour));

 // Without the tables: no answer, no key on a card, an unavailable filter.
 const card=()=>({id:'tmdb_1001',tmdbId:'1001'});
 {
  const cards=[card()];
  await attachRarity(env,cards,{nowMs:now});
  assert.deepEqual(cards,[card()]);
  assert.equal(await rarityByFilm(env,films,{nowMs:now}),null);
  assert.deepEqual(await rarityFilter(env,{nowMs:now}),{available:false,reason:'schema_absent'});
  assert.deepEqual(await filmRarity(env,film(1),{nowMs:now}),{state:'unavailable',status:'unknown',reason:'schema_absent'});
 }
 run(CARRIER);
 assert.deepEqual(await rarityFilter(env,{nowMs:now}),{available:false,reason:'not_filled'});
 assert.equal(await rarityByFilm(env,films,{nowMs:now}),null);
 run(READY);
 const episode=iso(now-2*hour),heldDays=daysAgo(0,1,2,3,4,5);
 run(`INSERT INTO film_show_episode (film_id,episode_at,silent,last_show_start_ms) VALUES ('${film(6)}','${episode}',0,${now-hour}),('${film(7)}','${episode}',0,${now-hour});`);
 run(row(film(1),daysAgo(1,2,3,4,5,6))
  +row(film(2),daysAgo(1,2,3,4,5))
  +row(film(3),daysAgo(1),{stale:1})
  +row(film(4),daysAgo(61,62,63,64,65,66))
  +row(film(6),heldDays,{held_episode_at:episode,held_state:'rare',held_from_day:today,held_until:addDays(today,60),held_previous_day:addDays(today,-30)})
  +row(film(7),heldDays,{held_episode_at:episode,held_state:'unknown'})
  +row(retired,daysAgo(2))
  +`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${retired}','${film(8)}','${iso(now)}');`);

 const answers=await rarityByFilm(env,films,{nowMs:now});
 assert.deepEqual(films.map(id=>answers.get(id).status),['not_rare','rare','unknown','rare','rare','rare','unknown','unknown']);
 assert.deepEqual(answers.get(film(3)),{status:'unknown'},'unknown states no frequency');
 const window=(from,extra)=>({days:60,maxRareDays:5,coveredDays:60,from,to:today,...extra}),first=addDays(today,-59);
 assert.deepEqual(answers.get(film(1)),{status:'not_rare',window:window(first,{airingDays:6,airingDaysExact:false,firstAiringDay:null}),lastAiringDay:addDays(today,-1)},'six kept days are "at least six"');
 assert.deepEqual(answers.get(film(2)),{status:'rare',window:window(first,{airingDays:5,airingDaysExact:true,firstAiringDay:addDays(today,-5)}),lastAiringDay:addDays(today,-1)});
 assert.deepEqual(answers.get(film(4)),{status:'rare',window:window(first,{airingDays:0,airingDaysExact:true,firstAiringDay:null}),lastAiringDay:addDays(today,-61)},'aged out with no write');
 assert.equal(answers.get(film(5)).lastAiringDay,null,'a future show and no row: rare, nothing known before');
 assert.deepEqual(answers.get(film(6)).episode,{startDay:today,previousAiringDay:addDays(today,-30),firstKnown:false});
 // Storage ids of list cards: the claim names the Film; two claims naming two Films, or none, are unknown.
 run(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${film(1)}','letterboxd','lidone',1,0);`);
 const cards=[{id:'tmdb_1002'},{id:'lidone',tmdbId:'1001'},{id:'lidone',tmdbId:'1002'},{id:'nobody'}];
 await attachRarity(env,cards,{nowMs:now});
 assert.deepEqual(cards.map(item=>item.rarity.status),['rare','not_rare','unknown','unknown']);

 // «Редкие гости» on /films: `showing` keeps the Films with a current or upcoming show, inside the read and before the limit. Film 10 is rare and has no show.
 run("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;");
 const bare='film:tmdb:1010';
 run(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${bare}',1,'${iso(now)}');`+row(bare,daysAgo(2)));
 run([...films,bare].map((id,n)=>`INSERT OR REPLACE INTO film_search_sort (film_id,unnamed,sort_key) VALUES ('${id}',0,'${id===bare?'0':'f'+n}');`).join(''));
 const search=async(params)=>(await searchFilms(env,params,{rarity:rarityFilter,availability:openAvailabilityWindow,now:()=>now})).body;
 const ids=async params=>{const answer=await search(params);assert.ok(answer.items,JSON.stringify(answer));return answer.items.map(item=>item.filmId);};
 assert.ok((await ids({rare:'1',limit:'50'})).includes(bare));
 assert.deepEqual(await ids({rare:'true',showing:'true',limit:'50'}),[2,4,5,6].map(film));
 assert.deepEqual(await ids({rare:'1',showing:'true',limit:'1'}),[film(2)],'cut before the limit');
 // The same facts reach the /films cards and the «Программа» index.
 const facts=await filmCardFacts(env,new URLSearchParams([['id',film(2)],['id',bare]]),{nowMs:now});
 assert.deepEqual(facts.body.films.map(card=>[card.rarity.status,card.programme]),[['rare','soon'],['rare',null]],JSON.stringify(facts.body));
 const index=async()=>(await guideIndex(env,new URLSearchParams(),{nowMs:now})).body;
 const guide=await index();
 assert.equal(guide.facts.rare,'ok',JSON.stringify(guide));
 assert.deepEqual(guide.films.filter(item=>item[4]===1).map(item=>item[0]).sort(),[2,4,5,6].map(film));
 // The filter cuts before the LIMIT and combines with last chance.
 const where=(await rarityFilter(env,{nowMs:now})).where('pe.film_id');
 const input={programmeRunId:G,generation:1,from:now-96*hour,to:now+24*hour,now,minRating:4,minProbability:.7,limit:2};
 const page=async extra=>(await PublishedEpg.readFindsPage(env,{...input,...extra})).tmdbIds;
 assert.deepEqual(await page({}),['1001','1002']);
 assert.deepEqual(await page({filmPredicate:where}),['1002','1004'],'the not rare and the unknown Films take no place of the page');
 assert.deepEqual(await page({filmPredicate:where,limit:16}),['1002','1004','1005','1006']);
 assert.deepEqual(await page({filmPredicate:where,lastChanceOnly:true}),['1004']);

 // Plans: keyed seeks only; no airing history and no scan of the projection.
 const literal=(text,params)=>{let at=0;return text.replace(/\?/g,()=>{const value=params[at++];return typeof value==='number'?String(value):q(value);});};
 const plan=(text,params)=>String(sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+literal(text,params)+';\n',encoding:'utf8'}).stdout);
 const query=PublishedEpg.findsPageQuery({...input,filmPredicate:where}),explained=plan(query.sql,query.params);
 assert.ok(query.sql.indexOf('film_airing_rarity')<query.sql.indexOf('LIMIT ?',query.sql.indexOf('ORDER BY MAX')));
 assert.doesNotMatch(explained,/airing_history|SCAN rar_[xsrwe]\b|AUTOMATIC.*rar_/,explained);
 assert.match(explained,/SEARCH rar_x USING PRIMARY KEY/,explained);
 const context=plan(RARITY_CONTEXT_SQL,[now,JSON.stringify(films)]);
 assert.match(context,/SEARCH r USING PRIMARY KEY/,context);
 assert.doesNotMatch(context,/SCAN r\b|SCAN e\b/,context);
 const claims=plan(RARITY_CLAIMS_SQL,['["1"]','["a"]']);
 assert.doesNotMatch(claims,/SCAN c\b/,claims);

 // An unreliable projection refuses: every answer goes away together.
 run('UPDATE film_airing_rarity_state SET repair_run=\'repair-1\'');
 assert.deepEqual(await rarityFilter(env,{nowMs:now}),{available:false,reason:'repair_in_progress'});
 assert.equal(await rarityByFilm(env,films,{nowMs:now}),null);
 const closed=await index();
 assert.ok(!('rare' in closed.facts)&&closed.films.every(item=>item.length===4),'no projection: the index is as before');
 assert.doesNotMatch(JSON.stringify((await filmCardFacts(env,new URLSearchParams([['id',film(2)]]),{nowMs:now})).body),/rarity/);
 assert.deepEqual((await search({rare:'1',showing:'true'})).unavailable,[{kind:'filter',facet:'rare',capability:'unavailable',reason:'repair_in_progress'}]);
}

// ---- the routes of the production bundle: unchanged until the projection answers ----
{
 const bundle=await loadBundle();
 const scenario=await buildScenario('d1',{byFilm:true}),file=scenario.dbFile,run=text=>d1Standin(file).sql(text);
 run('DROP TABLE film_airing_rarity;DROP TABLE film_airing_rarity_state;'); // the schema before 0122
 run(STAGE_A_OPEN_SQL);
 const bucket=new MemoryBucket();
 for(const [key,item] of scenario.snapshot)bucket.objects.set(key,{text:item.text,customMetadata:{}});
 run(`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:42',1,'${iso(now)}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:42','tmdb','42',1,0);`);
 const writes=[];
 const call=async path=>{
  const db=d1Standin(file),pages=[],prepare=db.prepare.bind(db);
  db.prepare=text=>{if(/ AS k1,/.test(text))pages.push(text);if(/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text))writes.push(text);return prepare(text);};
  const response=await bundle.worker.fetch(new Request(SITE+path),{DB:db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
  const body=await response.json();
  delete body.generatedAt;delete body.window;delete body.work;
  return {status:response.status,body,pages};
 };
 const PATHS=['/api/watchlist','/api/programme?catalog=none','/api/catalog/available','/api/catalog/available?lastChance=1','/api/catalog/search?watchlist=true'];
 const all=async()=>{const out=[];for(const path of PATHS){const answer=await call(path);assert.equal(answer.status,200,path+' '+JSON.stringify(answer.body));out.push(answer.body);}return out;};
 const absent=await all();
 assert.doesNotMatch(JSON.stringify(absent),/rarity/);
 const refused=async reason=>{
  const finds=await call('/api/catalog/available?rare=1&lastChance=1');
  assert.deepEqual([finds.status,finds.body.code,finds.body.reason,finds.pages.length],[503,'rarity_unavailable',reason,0],'refused, never an empty page');
  const search=await call('/api/catalog/search?watchlist=true&rare=1');
  assert.deepEqual([search.status,search.body.items,search.body.unavailable],[200,[],[{kind:'filter',facet:'rare',capability:'unavailable',reason}]]);
 };
 await refused('schema_absent');
 run(CARRIER);
 assert.deepEqual(await all(),absent,'the empty tables change nothing');
 await refused('not_filled');
 run(READY+row('film:tmdb:42',daysAgo(1,2)));
 const ready=await all();
 for(const index of [0,1])assert.deepEqual([ready[index].films[0].rarity.status,ready[index].films[0].rarity.window.airingDays],['rare',2],PATHS[index]);
 const strip=body=>JSON.parse(JSON.stringify(body,(key,value)=>key==='rarity'?undefined:value));
 assert.deepEqual(ready.map(strip),absent,'a ready projection only adds `rarity`');
 const finds=await call('/api/catalog/available?rare=1&lastChance=1');
 assert.equal(finds.status,200,JSON.stringify(finds.body));
 assert.ok(finds.pages.length>0&&finds.pages.every(text=>text.includes('film_airing_rarity')&&text.includes('LIMIT ?')),'the condition is in the page statement');
 const rare=await call('/api/catalog/search?watchlist=true&rare=1');
 assert.equal(rare.status,200);assert.equal(rare.body.unavailable,undefined,JSON.stringify(rare.body));
 const section=await call('/api/catalog/film-id/film%3Atmdb%3A42?sections=rarity');
 assert.equal(section.status,200,JSON.stringify(section.body));
 assert.match(JSON.stringify(section.body),/"rarity":\{"state":"present","status":"rare"/);
 assert.deepEqual(writes,[],'no GET wrote');
}
console.log('airing-rarity-read-api: ok');
