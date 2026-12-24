// ADR 0084, ADR 0162. D1 owns Letterboxd ratings and serves them only while its marker is d1 with cutover open; a marker in
// mode r2, a held cutover or a missing domain with RATINGS_DB_REQUIRED=on is refused, never read from R2.
// Counts below are fixtures. Nothing here calls Cloudflare.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as RatingsD1 from '../src/ratings-d1.js';
import {casOwned, overlayView, viewItems, projectView, putOwned, readOwned, readRatingsAuthority, readRatingsRun, ratingsRunActivity, routeRead} from '../src/ratings-d1.js';
import {d1Standin} from './d1-standin.mjs';
import {applyDecision, ratingsStatements, runRatingsProduction} from '../scripts/ratings-domain-production.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-ratings-d1-'));
let databases=0;
const earlyNames=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache'];
const chainNames=[...earlyNames,'0007_prediction_authority','0008_published_epg_authority'];
function load(names){
 const file=path.join(root,'ratings-'+(databases++)+'.sqlite');
 const db=d1Standin(file);
 for(const name of names)db.sql(fs.readFileSync('migrations/'+name+'.sql','utf8'));
 return db;
}
const one=(db,sql)=>Object.values(db.sql(sql)[0]||{})[0];
const ctx=vm.createContext({crypto:webcrypto,TextEncoder,console,Date,JSON,Map,Set,RatingsD1,structuredClone});
const Facts=vm.runInContext(fs.readFileSync('src/letterboxd-facts.js','utf8')+'\nLetterboxdFacts',ctx);

assert.equal(ratingsStatements().length,9);
assert.match(fs.readFileSync('build.mjs','utf8'),/scoped\('src\/ratings-d1\.js','RatingsD1'\)/);
assert.match(fs.readFileSync('src/worker.js','utf8'),/RatingsD1\.routeRead\(env,key\)/);
assert.match(fs.readFileSync('src/worker.js','utf8'),/RatingsD1\.overlayView\(env,base\)/);
assert.match(fs.readFileSync('wrangler.jsonc','utf8'),/"RATINGS_DB_REQUIRED": "on"/);
assert.match(fs.readFileSync('src/letterboxd-ratings.js','utf8'),/RatingsD1\.putOwned/);
assert.match(fs.readFileSync('src/letterboxd-diary.js','utf8'),/RatingsD1\.readOwned/);
assert.doesNotMatch(fs.readFileSync('src/ratings-d1.js','utf8'),/INTO film |INTO candidate |watchlist_film|prediction_domain/);

{
 const early=load(earlyNames);
 let refused=false;
 try{early.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));}catch{refused=true;}
 assert.equal(refused,true);
 assert.equal(one(early,'SELECT version FROM schema_contract'),6);
 assert.equal(one(early,"SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'ratings_%'"),0);
}

const v8=load(chainNames);
assert.equal(one(v8,'SELECT version FROM schema_contract'),8);
v8.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
assert.equal(one(v8,'SELECT version FROM schema_contract'),10);
assert.equal(one(v8,"SELECT mode FROM ratings_domain_authority"),'r2');
assert.equal(one(v8,"SELECT cutover FROM ratings_domain_authority"),'open');
assert.equal(one(v8,'SELECT generation FROM ratings_domain_authority'),0);
let downgraded=false;
try{v8.sql('UPDATE schema_contract SET version=9 WHERE id=1');}catch{downgraded=true;}
assert.equal(downgraded,true);
assert.equal(one(v8,'SELECT version FROM schema_contract'),10);

const v9=load([...chainNames,'0009_owner_review_authority']);
assert.equal(one(v9,'SELECT version FROM schema_contract'),9);
v9.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
assert.equal(one(v9,'SELECT version FROM schema_contract'),10);
assert.equal(one(v9,"SELECT COUNT(*) FROM sqlite_master WHERE name='owner_review_authority'"),1);

const after=load(chainNames);
after.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
let refusedAfter=false;
try{after.sql(fs.readFileSync('migrations/0009_owner_review_authority.sql','utf8'));}catch{refusedAfter=true;}
assert.equal(refusedAfter,true);
assert.equal(one(after,'SELECT version FROM schema_contract'),10);
assert.equal(one(after,"SELECT COUNT(*) FROM sqlite_master WHERE name='owner_review_authority'"),0);
assert.equal(one(after,"SELECT mode FROM ratings_domain_authority"),'r2');

await assert.rejects(readRatingsAuthority(v8,{}),error=>error.code==='ratings_domain_unavailable','the inserted r2 marker is refused (ADR 0162)');
assert.equal((await readRatingsAuthority(load(chainNames),{})).mode,'r2');
await assert.rejects(readRatingsAuthority(null,{RATINGS_DB_REQUIRED:'on'}),error=>error.code==='ratings_domain_unavailable');
assert.equal((await readRatingsAuthority(null,{})).ready,false);
const partial=load(chainNames);
partial.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
partial.sql('DROP TABLE ratings_view');
await assert.rejects(readRatingsAuthority(partial,{RATINGS_DB_REQUIRED:'on'}),error=>error.code==='ratings_domain_unavailable');

assert.equal(applyDecision({schemaVersion:8,ratings:{ratings_domain_authority:false,ratings_domain_cas:false,ratings_document:false,ratings_view:false},prerequisite:true}),'apply');
assert.equal(applyDecision({schemaVersion:9,ratings:{ratings_domain_authority:false,ratings_domain_cas:false,ratings_document:false,ratings_view:false},prerequisite:true}),'apply');
assert.equal(applyDecision({schemaVersion:10,ratings:{ratings_domain_authority:true,ratings_domain_cas:true,ratings_document:true,ratings_view:true},prerequisite:true}),'already_applied');
assert.equal(applyDecision({schemaVersion:8,ratings:{ratings_domain_authority:true,ratings_domain_cas:false,ratings_document:false,ratings_view:false},prerequisite:true}),'partial_schema');
assert.equal(applyDecision({schemaVersion:6,ratings:{ratings_domain_authority:false,ratings_domain_cas:false,ratings_document:false,ratings_view:false},prerequisite:false}),'schema_unexpected');
assert.equal(applyDecision({schemaVersion:8,ratings:{ratings_domain_authority:false,ratings_domain_cas:false,ratings_document:false,ratings_view:false},prerequisite:false}),'published_prerequisite');

function bucket(){
 const records=new Map();
 return {records,async get(key){return records.has(key)?{etag:'r2',json:async()=>structuredClone(records.get(key))}:null;},async put(key,value){records.set(key,JSON.parse(value));return {etag:'r2'};}};
}
const filmText=JSON.stringify({schemaVersion:1,factKey:'lb-abc',links:{letterboxd:'abc',tmdb:'5'},redirectTo:null,migrating:null,watched:{value:true,effectiveOn:null,observedAt:'2026-01-02T00:00:00.000Z',source:'letterboxd_diary',sourceRef:null,observationId:'a'},rating:{value:null,effectiveOn:null,observedAt:'2026-01-02T00:00:00.000Z',source:'letterboxd_diary',sourceRef:null,observationId:'b'},ratingHistory:[{kind:'first_observed',value:null},{kind:'changed',value:4}]});
const linksText=JSON.stringify({'letterboxd:abc':'lb-abc','tmdb:5':'lb-abc'});
const queueText=JSON.stringify({schemaVersion:2,films:{abc:{url:'https://letterboxd.com/film/abc/',state:'pending',attempts:0,refs:[{eventKey:'events/items/0000000000001-old.json',sourceRunId:'run',at:'2026-01-01T00:00:00.000Z',resolved:false}]}},droppedRefs:[]});
const docs=[{key:'letterboxd/facts/films/lb-abc.json',text:filmText},{key:'letterboxd/facts/links.json',text:linksText},{key:'enrichment/removal-rating-lookups.json',text:queueText}];

{
 const db=load(chainNames);
 db.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
 const env={DB:db};
 // The migration inserts mode r2: refused, not an R2 fallback (ADR 0162).
 await assert.rejects(routeRead(env,'letterboxd/facts/films/lb-abc.json'),error=>error.code==='ratings_domain_unavailable');
 await assert.rejects(putOwned(env,'letterboxd/facts/links.json',null,{}),error=>error.code==='ratings_domain_unavailable');
 // A held cutover is not authority for readers or writers.
 db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='held'");
 await assert.rejects(routeRead(env,'letterboxd/facts/films/lb-abc.json'),error=>error.code==='ratings_domain_not_authoritative');
 await assert.rejects(casOwned(env,'letterboxd/ratings/run.json',{},()=>({schemaVersion:1})),error=>error.code==='ratings_domain_not_authoritative');
 // Open: the documents are written by the normal writers (the import tooling is retired); no view is projected (AIR-1039).
 db.sql("UPDATE ratings_domain_authority SET cutover='open'");
 assert.ok((await putOwned(env,'letterboxd/facts/links.json',null,JSON.parse(linksText))).saved);
 assert.ok((await putOwned(env,'enrichment/removal-rating-lookups.json',null,JSON.parse(queueText))).saved);
 assert.equal((await casOwned(env,'letterboxd/facts/films/lb-abc.json',{},()=>JSON.parse(filmText))).result.changed,true);
 assert.equal(one(db,'SELECT COUNT(*) FROM ratings_view'),0,'the retired projection is not written');
 const routed=await routeRead(env,'letterboxd/facts/films/lb-abc.json');
 assert.equal(routed.handled,true);
 assert.equal(routed.value.ratingHistory.length,2);
 const store=bucket();
 store.records.set('letterboxd/facts/films/lb-abc.json',{rating:{value:1}});
 const hidden=await routeRead({DB:db,BUCKET:store},'letterboxd/facts/films/lb-abc.json');
 assert.equal(hidden.value.rating.value,null);
 const overlaid=await overlayView(env,{abc:{actualRating:9,watched:false,prediction:{predictedRating:3}},other:{fingerprint:{fingerprintHash:'h'}}});
 assert.deepEqual(overlaid,{abc:{prediction:{predictedRating:3}},other:{fingerprint:{fingerprintHash:'h'}}},'the stale R2 personal fields are dropped and the rest is kept');
 // ADR 0162 (review of #742): the view overlays refuse a held cutover or an r2 marker instead of returning the stale R2 facts they were given.
 const stale={abc:{actualRating:5,watched:false,watchlist:true}};
 db.sql("UPDATE ratings_domain_authority SET cutover='held'");
 await assert.rejects(overlayView(env,structuredClone(stale)),error=>error.code==='ratings_domain_not_authoritative','a held cutover does not serve the R2 view index');
 await assert.rejects(viewItems(env,['abc'],structuredClone(stale)),error=>error.code==='ratings_domain_not_authoritative','a held cutover does not serve the R2 view facts');
 db.sql("UPDATE ratings_domain_authority SET mode='r2', cutover='open'");
 await assert.rejects(overlayView(env,structuredClone(stale)),error=>error.code==='ratings_domain_unavailable');
 await assert.rejects(viewItems(env,['abc'],structuredClone(stale)),error=>error.code==='ratings_domain_unavailable');
 db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open'");
 const served=(await viewItems(env,['abc'],structuredClone(stale))).abc;
 assert.deepEqual(served,{},'open: the stale R2 rating and mark are not served');
 // AIR-983: one request's chunked overlay (the Finds loop) reads the authority verdict and the Stage A probe once; later chunks cost no D1 statement.
 {
  let prepared=0;
  const counting={DB:new Proxy(env.DB,{get(target,prop){const value=Reflect.get(target,prop,target);if(prop==='prepare')return sql=>{prepared++;return value.call(target,sql);};return typeof value==='function'?value.bind(target):value;}})};
  const shared={};let facts={};
  prepared=0;facts=await viewItems(counting,['abc'],facts,shared);const first=prepared;
  prepared=0;facts=await viewItems(counting,['tmdb_5'],facts,shared);facts=await viewItems(counting,['other'],facts,shared);
  assert.ok(first>2,'the first chunk reads the authority and the Stage A probe: '+first);
  assert.equal(prepared,0,'the later chunks cost no D1 statement: '+prepared);
  assert.equal(viewItems.length,3,'the overlay seam still sees an arity of 3');
  assert.deepEqual(facts,{abc:{},tmdb_5:{},other:{}});
 }
 // The uninstalled local domain (no binding, or no ratings tables without RATINGS_DB_REQUIRED) keeps its input; production refuses it.
 assert.deepEqual(await overlayView({},structuredClone(stale)),stale);
 assert.deepEqual(await viewItems({},['abc'],structuredClone(stale)),stale);
 const bare=load(chainNames);
 assert.deepEqual(await overlayView({DB:bare},structuredClone(stale)),stale);
 await assert.rejects(viewItems({DB:bare,RATINGS_DB_REQUIRED:'on'},['abc'],structuredClone(stale)),error=>error.code==='ratings_domain_unavailable');
 const queue=await readOwned(env,'enrichment/removal-rating-lookups.json');
 assert.equal(queue.value.films.abc.refs[0].resolved,false);
 assert.equal(queue.value.films.abc.watched,undefined);
}

{
 const db=load(chainNames);
 db.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
 db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open'");
 const store=bucket();
 const env={DB:db,BUCKET:store,RATINGS_DB_REQUIRED:'on'};
 const at='2026-02-02T00:00:00.000Z';
 const saved=await Facts.recordFilmFacts(env,'abc',{watched:false,rating:4},{observedAt:at,source:'owner'});
 assert.equal(saved.accepted,true);
 assert.equal(store.records.has('letterboxd/facts/films/lb-abc.json'),false);
 assert.equal(store.records.has('enrichment/view-index.json'),false);
 const read=await Facts.confirmedFilmRating(env,'abc');
 assert.equal(read,4);
 const marked=await Facts.recordOwnerWatchedMark(env,'9',false,{observedAt:at});
 assert.equal(marked.watched,false);
 const noted=await putOwned(env,'letterboxd/facts/conflicts.json',null,{'letterboxd:abc tmdb:8':{links:{letterboxd:'abc',tmdb:'8'},reason:'alias_conflict',count:1}});
 assert.ok(noted.saved);
 const conflict=await readOwned(env,'letterboxd/facts/conflicts.json');
 assert.equal(conflict.value['letterboxd:abc tmdb:8'].reason,'alias_conflict');
 const first=await putOwned(env,'letterboxd/ratings/run.json',null,{schemaVersion:1,checkpoint:{diaryPagesRead:0,diaryNextPage:1},diary:{outcome:'failed'}});
 assert.ok(first.saved);
 const second=await putOwned(env,'letterboxd/ratings/run.json',null,{schemaVersion:1,checkpoint:{diaryPagesRead:1}});
 assert.equal(second.saved,null);
 const run=await readOwned(env,'letterboxd/ratings/run.json');
 assert.equal(run.value.checkpoint.diaryPagesRead,0);
 assert.equal(run.value.diary.outcome,'failed');
 const raced=await putOwned(env,'letterboxd/ratings/run.json','not-the-etag',{schemaVersion:1,checkpoint:{diaryPagesRead:9}});
 assert.equal(raced.saved,null);
 assert.equal((await readOwned(env,'letterboxd/ratings/run.json')).value.checkpoint.diaryPagesRead,0);
 assert.deepEqual(await projectView(env,[{factKey:'lb-out',links:{letterboxd:'out'},watched:{value:true},rating:{value:null}}]),{owned:true,changed:0},'there is no projection to write');
 assert.equal(one(db,'SELECT COUNT(*) FROM ratings_view'),0);
 // A marker put back to r2 (for example by a restore) is refused; nothing is read from R2 (ADR 0162).
 db.sql("UPDATE ratings_domain_authority SET mode='r2'");
 await assert.rejects(routeRead(env,'letterboxd/ratings/run.json'),error=>error.code==='ratings_domain_unavailable');
}

{
 const db=load(chainNames);
 db.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
 db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3");
 const env={DB:db,BUCKET:bucket(),RATINGS_DB_REQUIRED:'on'};
 const expiresAt=new Date(Date.now()+60000).toISOString();
 const stale=await putOwned(env,'letterboxd/ratings/run.json',null,{schemaVersion:1,state:'idle'});
 assert.ok(stale.saved);
 env.BUCKET.records.set('letterboxd/ratings/run.json',{state:'idle'});
 const running=await putOwned(env,'letterboxd/ratings/run.json',stale.saved.etag,{schemaVersion:1,state:'running',lease:{step:'step-1',expiresAt}});
 assert.ok(running.saved);
 const live=await readRatingsRun(env);
 assert.equal(live.source,'d1');
 assert.equal(ratingsRunActivity(live.value,Date.now()),'active');
 assert.equal(ratingsRunActivity(env.BUCKET.records.get('letterboxd/ratings/run.json'),Date.now()),'idle');
 const raced=await putOwned(env,'letterboxd/ratings/run.json',running.saved.etag,{schemaVersion:1,state:'running',lease:{step:'step-2',expiresAt},checkpoint:{diaryPagesRead:2}});
 assert.ok(raced.saved);
 const still=await readRatingsAuthority(db,env);
 assert.equal(still.mode,'d1');
 assert.equal(still.cutover,'open');
 assert.equal((await routeRead(env,'letterboxd/ratings/run.json')).value.checkpoint.diaryPagesRead,2);
}

{
 const db=load(chainNames);
 db.sql(fs.readFileSync('migrations/0010_ratings_authority.sql','utf8'));
 db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open'");
 const env={DB:db,BUCKET:bucket(),RATINGS_DB_REQUIRED:'on'};
 const original=db.batch.bind(db);
 db.batch=async statements=>{
  const text=statements.map(item=>item.text).join('\n');
  if(text.includes('letterboxd/facts/films/lb-abc.json'))throw new Error('killed');
  return original(statements);
 };
 const at='2026-02-02T00:00:00.000Z';
 await assert.rejects(Facts.recordFilmFacts(env,'abc',{watched:false,rating:4},{observedAt:at,source:'owner'}));
 assert.equal(one(db,"SELECT COUNT(*) FROM ratings_document WHERE key='letterboxd/facts/films/lb-abc.json'"),0);
 db.batch=original;
 const saved=await Facts.recordFilmFacts(env,'abc',{watched:false,rating:4},{observedAt:at,source:'owner'});
 assert.equal(saved.accepted,true);
 assert.equal(await Facts.confirmedFilmRating(env,'abc'),4);
}

{
 // With RATINGS_DB_REQUIRED=on (production) a database without the ratings tables is refused; without it the domain is not
 // installed and callers keep the R2 objects (the local stand-in).
 const db=load(chainNames);
 await assert.rejects(readOwned({DB:db,RATINGS_DB_REQUIRED:'on'},'letterboxd/facts/links.json'),error=>error.code==='ratings_domain_unavailable');
 assert.deepEqual(await readOwned({DB:db},'letterboxd/facts/links.json'),{owned:false});
 assert.equal(fs.existsSync('scripts/ratings-domain-production.mjs'),true,'the production entry keeps status and schema apply');
 for(const command of ['--load','--activate','--revert','--release-hold','--seal-hold'])await assert.rejects(runRatingsProduction({argv:['node','x',command,'--target','iptv','--confirm','x'],env:{},fetchImpl(){throw new Error('called');}}),error=>error.reason==='retired',command);
}
