// AIR-996 (ADR 0246, ADR 0216 decision 6a): after the Stage A flip the Film history reads the ratings of the canonical Film from the relational rows, never from the frozen documents or `ratings_view`.
// Real migration chain through the sqlite D1 stand-in; the ratings are written by the real fact writer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {observe,writeObservation,recordSourceObservation} from '../src/personal-facts.js';
import {readFilmHistory} from '../src/film-history-aggregate.js';
import {createFilmHistorySources} from '../src/film-history-sources.js';
import {PERSONAL_HISTORY_MAX,PERSONAL_RATING_HISTORY_SQL,readPersonalRatingHistory} from '../src/personal-rating-history.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {loadBundledFilmScopes,plain} from './film-aggregate-bundle-scope.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-history-personal-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const run=(file,text,args=['-bail'])=>{const r=sqliteSync([...args,file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const AT='2026-11-25T10:00:00.000Z',FILM='film:tmdb:5',KEY='tmdb-5',SRC='letterboxd:a1';
const d=(day,month=12)=>'2026-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0')+'T10:00:00.000Z';
const schema=path.join(root,'schema.sqlite');
run(schema,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
run(schema,["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1","UPDATE prediction_domain_authority SET mode='d1' WHERE id=1","UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1"].join(';')+';');
const filmSql=(id,claims=[])=>`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
 +claims.map(([scheme,value])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);`).join('');
const documentSql=(key,value)=>{const text=JSON.stringify(value);return `INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(sha256Hex(text))},${q(AT)});`;};
const stageSql=(state='open',generation=1,flip=1)=>`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A',${q(state)},${generation},${flip===null?'NULL':flip},${q(AT)}) ON CONFLICT(stage) DO UPDATE SET state=excluded.state,generation=excluded.generation,flip_generation=excluded.flip_generation;`;
const O=(value,at,source='owner',ref='r')=>observe({factKey:KEY,fact:'rating',value,observedAt:at,source,sourceRef:ref});
const rate=(file,value,at,recordedAt,{film=FILM,source='owner'}={})=>O(value,at,source).then(observation=>writeObservation({DB:d1Standin(file)},{filmId:film,kind:'rating',observation,sourceKey:SRC,now:()=>recordedAt}));
let n=0;
// The production shape: the frozen documents hold the one rating that existed at the flip, the relational rows were imported from them, and Stage A is open.
const base=path.join(root,'base.sqlite');
fs.copyFileSync(schema,base);
const first=await O(4,d(1));
run(base,filmSql(FILM,[['tmdb','5'],['letterboxd','a1']])+filmSql('film:other')
 +documentSql('letterboxd/facts/links.json',{'tmdb:5':KEY,'letterboxd:a1':KEY})
 +documentSql('letterboxd/facts/films/'+KEY+'.json',{schemaVersion:1,factKey:KEY,links:{letterboxd:'a1',tmdb:'5'},redirectTo:null,migrating:null,rating:first,ratingHistory:[{kind:'first_observed',recordedAt:d(2),...first,previous:null}]})
 +documentSql('letterboxd/diary/history.json',{schemaVersion:1,entries:{}})+documentSql('letterboxd/diary/state.json',{lastOutcome:'complete',coverage:{reachedEnd:true}})
 +`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_5',${q(KEY)},1,4,NULL,1,${q(AT)}),('a1',${q(KEY)},1,4,NULL,1,${q(AT)});`
 +stageSql());
await rate(base,4,d(1),d(2));
const world=(extra='')=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(base,file);if(extra)run(file,extra);return file;};
// A statement over the frozen stores: `ratings_view` rows or a facts document key (the schema probe of the ratings authority names the tables and reads no row).
const FROZEN=/FROM ratings_view|letterboxd\/facts\/|WITH g AS/;
const noBucket={head:async()=>null,get:async()=>null};
// The relational Predictions route, reduced to what this history needs: a proven absence. The Predictions branch has its own suite (film-history-prediction-route.mjs).
const filmRoute={routed:true,predictionRoute:async()=>({route:'film_id',token:'m1'}),predictionByFilm:async()=>({status:'missing',token:'absent:film',bytes:0,scanned:0})};
const read=async(file,{route='film_id',impl={readFilmHistory,createFilmHistorySources},id='tmdb_5',options={},limit=100,cursor,budgetLimit}={})=>{
 const seen=[],DB=d1Standin(file,{...options,onQuery:async(text,...rest)=>{seen.push(text+' '+JSON.stringify(rest));await options.onQuery?.(text,...rest);}}),env={DB,BUCKET:noBucket};
 const own=impl.createFilmHistorySources(env),recheck=own.recheck;
 const sources=route==='film_id'?{...own,...filmRoute,recheck:async(list,ctx)=>{
  const mine=list.filter(item=>item.source==='predictionRoute'||item.source==='filmPredictions'),rest=list.filter(item=>!mine.includes(item));
  const out=rest.length?await recheck(rest,ctx):{tokens:[],bytes:0,scanned:0};return {...out,tokens:[...mine,...out.tokens]};}}:own;
 const out=await impl.readFilmHistory(env,id,{limit,cursor,sources,...(budgetLimit?{budgetLimit}:{})});
 return {...out,h:out.body.history,seen,used:DB.calls.queries+DB.calls.statements};
};
const ratings=h=>h.events.filter(e=>e.type==='rating');
const shape=e=>[e.kind,e.value,e.previous?.value??null,e.at];

// 1. A rating written after the flip is in the history and is the current value, on both Predictions routes; no frozen store is read, and the answer is the same once the frozen rows are gone.
for(const route of ['film_id','legacy']){
 const file=world();
 const before=await read(file,{route});
 assert.equal(before.http,200,JSON.stringify(before.body));
 assert.deepEqual([before.h.status,before.h.coverage.status,ratings(before.h).map(shape)],['present','complete',[['first_observed',4,null,d(2)]]],route+' '+JSON.stringify(before.h));
 await rate(file,2,d(20),d(20));
 const after=await read(file,{route});
 assert.deepEqual(ratings(after.h).map(shape),[['first_observed',4,null,d(2)],['changed',2,4,d(20)]],route+': the change after the flip is in the history');
 assert.deepEqual([after.h.current.rating.status,after.h.current.rating.values.length,after.h.current.rating.values[0].value,after.h.current.rating.values[0].filmId],['present',1,2,FILM]);
 assert.equal(after.h.current.rating.values[0].provenance.observationId,ratings(after.h)[1].observationId,'the client marks the event that carries the current rating');
 assert.equal(ratings(after.h)[1].previous.observationId,ratings(after.h)[0].observationId);
 assert.deepEqual(ratings(after.h).map(e=>[e.identity,e.storageIds]),ratings(after.h).map(e=>['fact:'+FILM+'|rating|a|'+e.observationId+'|0',[FILM]]));
 assert.deepEqual(after.seen.filter(text=>FROZEN.test(text)),[],route+': no frozen document and no ratings_view statement');
 run(file,"DELETE FROM ratings_view;DELETE FROM ratings_document WHERE key GLOB 'letterboxd/facts/*';");
 const gone=await read(file,{route});
 assert.deepEqual(gone.body,after.body,route+': the deleted frozen rows change nothing');
}
// 2. Before a recorded flip the document evidence still answers, exactly one authority at a time.
{
 const file=world(stageSql('closed',1,null));
 run(file,"INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present) VALUES ('x',"+q(FILM)+","+q(FILM)+",'first_observed',0,"+q(d(9))+",1,"+q(d(9))+",'owner',NULL,"+q('b'.repeat(64))+",0);");
 const out=await read(file);
 assert.deepEqual(ratings(out.h).map(e=>e.identity),['fact:'+KEY+'|rating|a|'+first.observationId+'|0']);
 assert.ok(out.seen.some(text=>FROZEN.test(text)));
}
// 3. A recorded flip that is held or moved withdraws the ratings, typed; the frozen documents are never the fallback.
for(const [state,generation,reason] of [['held',1,'stage_not_open'],['open',2,'marker_generation_mismatch']]){
 const file=world(stageSql(state,generation,1));
 const out=await read(file);
 assert.deepEqual([out.h.personal,out.h.status,ratings(out.h),out.h.current.rating.status],[{status:'unavailable',reason},'partial',[],'unknown'],JSON.stringify(out.h));
 const legacyRoute=await read(file,{route:'legacy'});
 assert.deepEqual([legacyRoute.h.status,legacyRoute.h.reason,legacyRoute.h.events],['unavailable',reason,undefined]);
 assert.deepEqual([...out.seen,...legacyRoute.seen].filter(text=>FROZEN.test(text)),[]);
}
// 4. A schema without the rows is a failed read, not a reason to serve the documents.
{
 const out=await read(world('DROP TABLE personal_rating_history;'));
 assert.deepEqual([out.h.personal,ratings(out.h)],[{status:'unavailable',reason:'personal_unavailable'},[]]);
 assert.deepEqual(out.seen.filter(text=>FROZEN.test(text)),[]);
}
// 5. An open source observation of the Film makes the coverage incomplete: the events stay, no current value is certified.
{
 const file=world();
 await recordSourceObservation({DB:d1Standin(file)},{sourceKey:SRC,kind:'rating',observation:await O(3,d(21),'letterboxd_films_list'),claim:{scheme:'letterboxd',value:'a1'},now:()=>d(21)});
 const out=await read(file);
 assert.deepEqual([out.h.status,out.h.reason,out.h.coverage.status,out.h.coverage.reason],['partial','coverage_incomplete','incomplete','open_source_observation'],JSON.stringify(out.h));
 assert.deepEqual([ratings(out.h).length,out.h.current.rating.status,out.h.current.rating.values[0].value],[1,'partial',4]);
}
// 6. A cursor is bound to the rows and to the marker.
{
 const file=world();await rate(file,3,d(10),d(10));
 const page=await read(file,{limit:1});
 assert.equal(page.h.page.total,2);
 const next=await read(file,{limit:1,cursor:page.h.page.nextCursor});
 assert.deepEqual(ratings(next.h).map(shape),[['changed',3,4,d(10)]]);
 await rate(file,2,d(20),d(20));
 const moved=await read(file,{limit:1,cursor:page.h.page.nextCursor});
 assert.deepEqual([moved.http,moved.body.reason],[409,'coverage_changed']);
}
// 7. A write between the capture and the final fence: the ratings are withdrawn (film_id route) or the history is refused (legacy route), never a mix. A history row alone is such a write too.
const eventSql=({id,origin=FILM,film=FILM,kind='first_observed',occurrence=0,at=d(3),value=1.5,previous=null})=>"INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) VALUES ("
 +[origin+'|'+kind+'|'+id+'|'+occurrence,origin,film,kind,occurrence,at,value,at,'owner',null,id,previous?1:0,previous?.value??null,previous?.at??null,previous?'owner':null,previous?.id??null].map(q).join(',')+');';
for(const route of ['film_id','legacy'])for(const write of ["UPDATE personal_fact SET rev=rev+1 WHERE kind='rating';",eventSql({id:'e'.repeat(64)})]){
 const file=world();
 let captures=0;
 const out=await read(file,{route,options:{onQuery:async text=>{if(text.includes('personal_rating_history')&&++captures===2)run(file,write);}}});
 assert.equal(captures,2,'one capture and one fence');
 if(route==='film_id')assert.deepEqual([out.h.personal,ratings(out.h)],[{status:'unavailable',reason:'generation_moved'},[]]);
 else assert.deepEqual([out.h.status,out.h.reason],['unavailable','generation_moved']);
}
// The ratings authority gates the Diary of the same history, so its move is caught by the same fence.
{
 const file=world();let captures=0;
 const out=await read(file,{options:{onQuery:async text=>{if(text.includes('personal_rating_history')&&++captures===2)run(file,'UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1;');}}});
 assert.equal(out.h.personal.reason,'generation_moved');
}
// 8. The Film is the key: ratings need no alias, and a reassigned event keeps the identity of the Film it was recorded for.
{
 const file=world(filmSql('film:tv',[['tmdb_tv','77']]));
 await rate(file,3.5,d(5),d(5),{film:'film:tv'});
 const tv=await read(file,{id:'film:tv'});
 assert.equal(tv.http,200,JSON.stringify(tv.body));
 assert.deepEqual([tv.h.aliases.storageIds,tv.h.personal,ratings(tv.h).map(shape),tv.h.current.rating.values[0].value],[[],{status:'read'},[['first_observed',3.5,null,d(5)]],3.5]);
 const id='c'.repeat(64);
 run(file,`INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present) VALUES ('film:other|a|${id}|0','film:other',${q(FILM)},'first_observed',0,${q(d(3))},1.5,${q(d(3))},'owner',NULL,'${id}',0);`);
 const merged=await read(file);
 assert.deepEqual(ratings(merged.h).map(e=>[e.identity.split('|')[0],e.value]),[['fact:'+FILM,4],['fact:film:other',1.5]]);
 assert.deepEqual([merged.h.current.rating.status,merged.h.current.rating.values.map(v=>v.value)],['present',[4]],'the history of another origin is not a second current value');
 assert.ok(!merged.h.notes.includes('rating_history_starts_after_current_value'));
 // The current rating came with the reassigned event: it stays with the origin that holds its observation, so the history is not reported as starting later.
 run(file,filmSql('film:joined')+`INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present) VALUES ('film:other|a|${id}|1','film:other','film:joined','first_observed',1,${q(d(3))},1.5,${q(d(3))},'owner',NULL,'${id}',0);
INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,rev,updated_at) VALUES ('film:joined','rating',1.5,${q(d(3))},'owner',NULL,'tmdb:9','${id}',1,${q(d(3))});`);
 const joined=await read(file,{id:'film:joined'});
 assert.deepEqual([ratings(joined.h).map(e=>e.identity),joined.h.current.rating.values.map(v=>[v.filmId,v.value]),joined.h.notes.includes('rating_history_starts_after_current_value')],[['fact:film:other|rating|a|'+id+'|1'],[['film:joined',1.5]],false]);
}
// The holder of the current rating is the latest event of its observation that is not a rollback, whatever the insertion order; a rollback keeps its own shape.
{
 const id='f'.repeat(64),file=world(filmSql('film:a')+filmSql('film:b')+filmSql('film:c')+filmSql('film:held'));
 run(file,eventSql({id,origin:'film:b',film:'film:held',at:d(5)})+eventSql({id,origin:'film:a',film:'film:held',at:d(3)})+eventSql({id,origin:'film:c',film:'film:held',kind:'rolled_back',at:d(7),previous:{value:4,at:d(6),id:'9'.repeat(64)}})
  +`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,rev,updated_at) VALUES ('film:held','rating',1.5,${q(d(5))},'owner',NULL,'tmdb:9','${id}',1,${q(d(5))});`);
 const db={prepare:text=>d1Standin(file).prepare(text)},facts=(await readPersonalRatingHistory(db,'film:held')).facts;
 assert.deepEqual(facts.map(item=>[item.factKey,item.record.rating?.value??null,item.record.ratingHistory.length]),[['film:a',null,1],['film:b',1.5,1],['film:c',null,1]]);
 const out=await read(file,{id:'film:held'});
 assert.deepEqual(ratings(out.h).map(e=>[e.kind,e.at,e.value,e.previous?.value??null]),[['first_observed',d(3),1.5,null],['first_observed',d(5),1.5,null],['rolled_back',d(7),null,null]]);
}
// Aliases over the per-scheme cap leave the alias-keyed sources incomplete: the ratings stay, the coverage says so.
{
 const file=world(Array.from({length:40},(_,i)=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(FILM)},'letterboxd','z${i}',1,0);`).join(''));
 const out=await read(file);
 assert.deepEqual([out.h.coverage.status,out.h.coverage.reason,ratings(out.h).map(e=>e.value)],['incomplete','discovery_cap',[4]],JSON.stringify(out.h.coverage));
}
// 9. A current rating without a history row (an import without events), and a stored "no rating".
{
 const file=world(filmSql('film:tmdb:6',[['tmdb','6']]));
 run(file,`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,rev,updated_at) VALUES ('film:tmdb:6','rating',NULL,${q(d(4))},'owner',NULL,'tmdb:6','${'d'.repeat(64)}',1,${q(d(4))});`);
 const out=await read(file,{id:'tmdb_6'});
 assert.deepEqual([out.h.events,out.h.current.rating.status,out.h.current.rating.values[0].value,out.h.notes.includes('rating_history_starts_after_current_value')],[[],'present',null,true]);
 const none=await read(world(filmSql('film:tmdb:7',[['tmdb','7']])),{id:'tmdb_7'});
 assert.deepEqual([none.h.status,none.h.events,none.h.current.rating],['present',[],{status:'absent',values:[]}]);
}
// 10. Bounded work: indexed by film_id, refused over the cap, cheaper than the document evidence, and typed at every budget.
{
 const plan=run(base,'EXPLAIN QUERY PLAN '+PERSONAL_RATING_HISTORY_SQL.replace(/\?/g,()=>q(FILM)).replace(/LIMIT '[^']*'/,'LIMIT 5')+';');
 assert.match(plan,/SEARCH personal_rating_history USING INDEX personal_rating_history_holder \(film_id=\?\)/);
 assert.ok(!/SCAN (personal_|film_external|ratings_document|ratings_view)/.test(plan),plan);
 const insert=count=>'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<'+count+") INSERT INTO personal_rating_history (event_id,origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,prev_present,prev_value,prev_observed_at,prev_source,prev_observation_id) SELECT 'e'||i,"+q(FILM)+','+q(FILM)+",'changed',i,"+q(d(6))+',4,'+q(d(6))+",'owner',NULL,"+q('e'.repeat(64))+",1,3,"+q(d(1))+",'owner',"+q('f'.repeat(64))+' FROM c;';
 const full=await read(world(insert(PERSONAL_HISTORY_MAX-1)));
 assert.deepEqual([full.h.personal.status,full.h.page.total],['read',PERSONAL_HISTORY_MAX]);
 const over=await read(world(insert(PERSONAL_HISTORY_MAX)));
 assert.deepEqual([over.h.personal,ratings(over.h)],[{status:'unavailable',reason:'history_source_over_cap'},[]]);
 const now=await read(world()),documents=await read(world(stageSql('closed',1,null)));
 assert.ok(now.used<documents.used,now.used+' < '+documents.used);
 // The statement reserved for the relational fence is given back when the documents answer: their read fits the budget it really uses.
 assert.equal((await read(world(stageSql('closed',1,null)),{budgetLimit:documents.used})).h.status,'present');
 for(let limit=1;limit<=now.used;limit++){
  const out=await read(world(),{budgetLimit:limit});
  assert.ok(out.used<=limit);
  if(out.http===503)assert.equal(out.body.identity.reason,'budget_exceeded');
  else if(limit<now.used)assert.deepEqual([out.h.status,out.h.reason],['unavailable','budget_exceeded'],'limit '+limit+' '+JSON.stringify(out.h));
  else assert.equal(out.h.status,'present');
 }
}
// 11. The built Worker binds the same reader.
{
 const {FilmHistoryAggregate,FilmHistorySources}=loadBundledFilmScopes();
 const impl={readFilmHistory:FilmHistoryAggregate.readFilmHistory,createFilmHistorySources:FilmHistorySources.createFilmHistorySources};
 const file=world();await rate(file,2,d(20),d(20));
 for(const route of ['film_id','legacy'])assert.deepEqual(plain((await read(file,{route,impl})).body),plain((await read(file,{route})).body),route);
}
console.log('film-history-personal: ok');
