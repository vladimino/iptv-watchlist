// ADR 0084, ADR 0162. D1 owns Letterboxd ratings and serves them only while its marker is d1 with cutover open; a marker in
// mode r2, a held cutover or a missing domain with RATINGS_DB_REQUIRED=on is refused, never read from R2.
// Counts below are fixtures. Nothing here calls Cloudflare.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as RatingsD1 from '../src/ratings-d1.js';
import {casOwned, overlayView, viewItems, projectView, putOwned, readOwned, readRatingsAuthority, readRatingsRun, ratingsRunActivity, routeRead} from '../src/ratings-d1.js';
import {d1Standin} from './d1-standin.mjs';
import {OPEN_C_SQL,installStageC} from './reservation-guard-fixture.mjs';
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
// Fixture bodies for the refused writes.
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
 // Open, with no flipped-stage route for the key: the document store is gone (AIR-1039), so writes are refused and reads fail closed.
 db.sql("UPDATE ratings_domain_authority SET cutover='open'");
 assert.deepEqual(await putOwned(env,'letterboxd/facts/links.json',null,JSON.parse(linksText)),{owned:true,saved:null,refused:true});
 await assert.rejects(casOwned(env,'letterboxd/facts/films/lb-abc.json',{},()=>JSON.parse(filmText)),error=>error.code==='ratings_domain_unavailable');
 await assert.rejects(routeRead(env,'letterboxd/facts/films/lb-abc.json'),error=>error.code==='ratings_domain_unavailable');
 assert.deepEqual(await projectView(env,[{factKey:'lb-out',links:{letterboxd:'out'},watched:{value:true},rating:{value:null}}]),{owned:true,changed:0},'there is no projection to write');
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
}

{
 // The operator status read of the run: after the Stage C flip it is the relational run row, never an R2 object.
 await installStageC();
 const db=load(fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).map(name=>name.slice(0,-4)).sort());
 db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3");
 db.sql(OPEN_C_SQL);
 const env={DB:db,BUCKET:bucket(),RATINGS_DB_REQUIRED:'on'};
 const expiresAt=new Date(Date.now()+60000).toISOString();
 const stale=await putOwned(env,'letterboxd/ratings/run.json',null,{schemaVersion:1,runId:'run-1',state:'finished'});
 assert.ok(stale.saved,JSON.stringify(stale));
 env.BUCKET.records.set('letterboxd/ratings/run.json',{state:'idle'});
 const running=await putOwned(env,'letterboxd/ratings/run.json',stale.saved.etag,{schemaVersion:1,runId:'run-1',state:'running',lease:{step:'step-1',expiresAt}});
 assert.ok(running.saved,JSON.stringify(running));
 const live=await readRatingsRun(env);
 assert.equal(live.source,'d1');
 assert.equal(ratingsRunActivity(live.value,Date.now()),'active');
 assert.equal(ratingsRunActivity(env.BUCKET.records.get('letterboxd/ratings/run.json'),Date.now()),'idle');
 assert.equal((await putOwned(env,'letterboxd/ratings/run.json','not-the-etag',{schemaVersion:1,runId:'run-1',state:'finished'})).saved,null,'a stale etag does not overwrite');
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
