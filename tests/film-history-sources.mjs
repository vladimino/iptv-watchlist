// AIR-651: source adapters enforce byte, entry and etag checks before a body is materialized, and recheck reads those facts again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {createFilmHistorySources,HISTORY_SOURCE_KEYS,historyRequestByteCeiling} from '../src/film-history-sources.js';
import {HISTORY_SOURCE_LIMITS,readFilmHistory} from '../src/film-history-aggregate.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {createStatementBudget,REQUEST_STATEMENT_BUDGET} from '../src/film-aggregate-resolver.js';
import {loadBundledFilmScopes} from './film-aggregate-bundle-scope.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-history-sources-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const budget=()=>createStatementBudget(80);
const canonical=value=>sha256Hex(JSON.stringify(value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value));

function ratingsDb(body,etag='etag-diary',extra=''){
 const file=path.join(root,'r-'+Math.random().toString(16).slice(2)+'.sqlite');
 fs.copyFileSync(schema,file);
 sqlite(file,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1");
 sqlite(file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryHistory)},0,${q(body)},${q(etag)},${q('2026-11-30T00:00:00.000Z')})`);
 if(extra)sqlite(file,extra);
 return file;
}
const diaryBody=JSON.stringify({schemaVersion:1,entries:{keep:{identity:{type:'letterboxd_lid',value:'lidA'}},drop:{identity:{type:'letterboxd_lid',value:'other'}}}});
const sqls=[];
const db=d1Standin(ratingsDb(diaryBody),{onQuery:text=>sqls.push(text)});
const sources=createFilmHistorySources({DB:db,BUCKET:{head(){throw new Error('r2')},get(){throw new Error('r2')}}});
const read=await sources.diaryHistory({lids:['lidA']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
assert.equal(read.status,'recorded');
assert.equal(read.token,'d1:etag-diary:'+read.token.split(':')[2]+':1:'+new TextEncoder().encode(diaryBody).length);
assert.deepEqual(Object.keys(read.value.entries),['keep']);
assert.equal(read.scanned,2);
assert.ok(sqls.some(sql=>sql.includes('LENGTH(CAST(body AS BLOB))')));
assert.ok(sqls.some(sql=>/SELECT part, body/.test(sql)));

const yo='Ё';
assert.equal(yo.length,1);assert.equal(new TextEncoder().encode(yo).length,2);
const fatSql=[];
const fat=d1Standin(ratingsDb(yo,'etag-fat'),{onQuery:text=>fatSql.push(text)});
const fatSources=createFilmHistorySources({DB:fat,BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}});
const over=await fatSources.diaryHistory({lids:['lidA']},{budget:budget(),limits:{maxBytes:1,maxScanned:100}});
assert.equal(over.status,'over_cap');
assert.equal(over.value,undefined);
assert.ok(fatSql.every(sql=>!/SELECT part, body/.test(sql)),fatSql.join('\n'));
const fits=await fatSources.diaryHistory({lids:[]},{budget:budget(),limits:{maxBytes:2,maxScanned:100}});
assert.equal(fits.status,'unreadable');

const many=JSON.stringify({entries:{a:{identity:{value:'a'}},b:{identity:{value:'b'}}}});
const manyDb=d1Standin(ratingsDb(many,'etag-many'));
const counted=await createFilmHistorySources({DB:manyDb,BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}}).diaryHistory({lids:['a']},{budget:budget(),limits:{maxBytes:1000,maxScanned:1}});
assert.equal(counted.status,'over_cap');
assert.equal(counted.scanned,2);
assert.equal(counted.value,undefined);

const mixedSql=[];
const mixedFile=ratingsDb('{"entries":{}}','etag-a',`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryHistory)},1,${q('x')},${q('etag-b')},${q('2026-11-30T00:00:00.000Z')})`);
const mixed=d1Standin(mixedFile,{onQuery:text=>mixedSql.push(text)});
const mixedRead=await createFilmHistorySources({DB:mixed,BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}}).diaryHistory({lids:[]},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
assert.equal(mixedRead.status,'unreadable');
assert.ok(mixedSql.every(sql=>!/SELECT part, body/.test(sql)));

const refused=createFilmHistorySources({DB:{prepare(){return {bind(){return {async first(){throw new Error('statement ran');},async all(){throw new Error('statement ran');}};}};}},BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}});
await assert.rejects(()=>refused.diaryHistory({lids:[]},{budget:{take(){return false}},limits:HISTORY_SOURCE_LIMITS.diaryHistory}),error=>error.code==='budget_exceeded');

let got=0;
const legacy={
 head(){return {size:HISTORY_SOURCE_LIMITS.legacyLog.maxBytes+1,etag:'too-big'};},
 get(){got++;throw new Error('body');},
};
const legacyOver=await createFilmHistorySources({DB:null,BUCKET:legacy}).legacyLog({storageIds:['tmdb_5']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(legacyOver.status,'over_cap');
assert.equal(got,0);
assert.equal(legacyOver.token,'too-big');

const body=JSON.stringify([{filmId:'tmdb_5',after:4},{filmId:'other',after:1}]);
let onlyIf=null;
const small={
 head(){return {size:new TextEncoder().encode(body).length,etag:'log-etag'};},
 async get(_key,options){onlyIf=options;return {size:new TextEncoder().encode(body).length,etag:'log-etag',async text(){return body;}};},
};
const smallSources=createFilmHistorySources({DB:null,BUCKET:small});
const logged=await smallSources.legacyLog({storageIds:['tmdb_5']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(logged.status,'recorded');
assert.equal(logged.scanned,2);
assert.deepEqual(logged.value.map(entry=>entry.filmId),['tmdb_5']);
assert.equal(logged.value[0].ordinal,0);
assert.deepEqual(onlyIf,{onlyIf:{etagMatches:'log-etag'}});
const moved={head(){return {size:body.length,etag:'log-etag'};},async get(){return null;}};
const raced=await createFilmHistorySources({DB:null,BUCKET:moved}).legacyLog({storageIds:[]},{limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(raced.status,'unreadable');
assert.equal(raced.token,'unreadable:r2:moved');
const grown={head(){return {size:4,etag:'e'};},get(){return {size:historyRequestByteCeiling(),etag:'e',text(){throw new Error('text');}};}};
const grew=await createFilmHistorySources({DB:null,BUCKET:grown}).legacyLog({storageIds:[]},{limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(grew.status,'unreadable');
const unbound=await createFilmHistorySources({DB:null,BUCKET:null}).legacyLog({storageIds:[]},{limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(unbound.status,'unreadable');
assert.equal(unbound.token,'unreadable:r2:binding');

const versionObject={b:1,a:2};
const versionText=JSON.stringify(versionObject);
const hash=canonical(versionObject);
assert.notEqual(hash,sha256Hex(versionText));
let versionGets=0;
const versionBucket={
 head(key){
  if(key==='enrichment/films/tmdb_5/predictions/versions/'+hash+'.json')return {size:new TextEncoder().encode(versionText).length,etag:'ver'};
  if(key==='big')return {size:historyRequestByteCeiling()+1,etag:'huge'};
  return null;
 },
 async get(){versionGets++;return {size:new TextEncoder().encode(versionText).length,etag:'ver',async text(){return versionText;}};},
};
const versionSources=createFilmHistorySources({DB:null,BUCKET:versionBucket});
const linked=await versionSources.predictionVersion({record:{r2Key:'enrichment/films/tmdb_5/predictions/versions/'+hash+'.json',contentSha256:hash}},{limits:HISTORY_SOURCE_LIMITS.predictionVersion});
assert.equal(linked.status,'linked');
assert.equal(versionGets,1);
const huge=await versionSources.predictionVersion({record:{r2Key:'big',contentSha256:'abc'}},{limits:HISTORY_SOURCE_LIMITS.predictionVersion});
assert.equal(huge.status,'over_cap');
assert.equal(versionGets,1);
const missing=await versionSources.predictionVersion({record:{r2Key:'gone',contentSha256:'abc'}},{limits:HISTORY_SOURCE_LIMITS.predictionVersion});
assert.equal(missing.status,'missing');
assert.match(missing.token,/^absent:predictionVersion:r2-g0$/);
const back=await smallSources.recheck([{source:'legacyLog',key:'rating-observations',status:'recorded',token:'log-etag'}],{budget:budget(),limits:HISTORY_SOURCE_LIMITS.recheck});
assert.equal(back.tokens[0].token,'log-etag');
small.head=()=>null;
const deleted=await smallSources.recheck([{source:'legacyLog',key:'rating-observations',status:'recorded',token:'log-etag'}],{budget:budget(),limits:HISTORY_SOURCE_LIMITS.recheck});
assert.equal(deleted.tokens[0].status,'missing');
assert.notEqual(deleted.tokens[0].token,'log-etag');

const bundleText=JSON.stringify({current:{predictedRating:4},history:[{predictedRating:3},{predictedRating:2}]});
const bundleBytes=new TextEncoder().encode(bundleText).length;
const bundleBucket={head(){return {size:bundleBytes,etag:'bundle'};},async get(){return {size:bundleBytes,etag:'bundle',async text(){return bundleText;}};}};
const bundleOver=await createFilmHistorySources({DB:null,BUCKET:bundleBucket}).predictionBundle({storageId:'tmdb_5'},{budget:budget(),limits:{maxBytes:bundleBytes,maxScanned:2}});
assert.equal(bundleOver.status,'over_cap');
assert.equal(bundleOver.scanned,3);
assert.equal(bundleOver.value,undefined);

// D1 prediction: a metadata-only display change moves the token, and a missing bundle is queried rather than replayed.
const predFile=path.join(root,'pred.sqlite');
fs.copyFileSync(schema,predFile);
sqlite(predFile,"UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1");
const display='{"mood":"ё"}';
const predBody={predictedRating:4};
const predText=JSON.stringify({predictedRating:4});
const predHash=canonical(predBody);
sqlite(predFile,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_5',${q('versions/a')},${q(predHash)},${q('2026-11-30T00:00:00.000Z')},${q(display)})`);
const objects=new Map([['versions/a',{text:predText,etag:'body-a',size:new TextEncoder().encode(predText).length}]]);
const predBucket={
 head(key){const object=objects.get(key);return object?{size:object.size,etag:object.etag}:null;},
 async get(key,options){const object=objects.get(key);if(!object||options?.onlyIf?.etagMatches!==object.etag)return null;return {size:object.size,etag:object.etag,async text(){return object.text;}};},
};
const predDb=d1Standin(predFile);
const predSources=createFilmHistorySources({DB:predDb,BUCKET:predBucket});
const absent=await predSources.predictionBundle({storageId:'tmdb_9'},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.predictions});
assert.match(absent.token,/^absent:predictions:prediction-g/);
const againAbsent=await predSources.recheck([{source:'predictions',key:'tmdb_9',status:'missing',token:'stale'}],{budget:budget(),limits:HISTORY_SOURCE_LIMITS.recheck});
assert.equal(againAbsent.tokens[0].token,absent.token);
assert.notEqual(againAbsent.tokens[0].token,'stale');
const present=await predSources.predictionBundle({storageId:'tmdb_5'},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.predictions});
assert.equal(present.status,'recorded');
assert.equal(present.value.current.predictedRating,4);
assert.equal(present.value.current.mood,'ё');
sqlite(predFile,`UPDATE prediction_pointer SET display_json=${q('{"mood":"ё2"}')} WHERE film_id='tmdb_5'`);
const movedMeta=await predSources.recheck([{source:'predictions',key:'tmdb_5',status:'recorded',token:present.token}],{budget:budget(),limits:HISTORY_SOURCE_LIMITS.recheck});
assert.notEqual(movedMeta.tokens[0].token,present.token);
objects.delete('versions/a');
const goneBody=await createFilmHistorySources({DB:d1Standin(predFile),BUCKET:predBucket}).recheck([{source:'predictions',key:'tmdb_5',status:'recorded',token:present.token}],{budget:budget(),limits:HISTORY_SOURCE_LIMITS.recheck});
assert.equal(goneBody.tokens[0].status,'missing');

const broken=await createFilmHistorySources({DB:d1Standin(ratingsDb('{"entries":{"a":1,}}','etag-bad')),BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}}).diaryHistory({lids:['a']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
assert.equal(broken.status,'unreadable');
const wide={};for(let i=0;i<70;i++)wide['f'+i]=i;wide.filmId='tmdb_5';
const wideRead=await createFilmHistorySources({DB:null,BUCKET:{head(){const text=JSON.stringify([wide]);return {size:new TextEncoder().encode(text).length,etag:'wide'};},async get(_key,options){const text=JSON.stringify([wide]);if(options?.onlyIf?.etagMatches!=='wide')return null;return {size:new TextEncoder().encode(text).length,etag:'wide',async text(){return text;}};}}}).legacyLog({storageIds:['tmdb_5']},{limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(wideRead.status,'recorded');
assert.equal(wideRead.value[0].f69,69);
const protoText=JSON.stringify({entries:{['__proto__']:{identity:{type:'letterboxd_lid',value:'lidA'}}}});
const protoRead=await createFilmHistorySources({DB:d1Standin(ratingsDb(protoText,'etag-proto')),BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}}).diaryHistory({lids:['lidA']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
assert.equal(protoRead.status,'recorded');
assert.equal(Object.hasOwn(protoRead.value.entries,'__proto__'),true);
assert.equal(protoRead.value.entries['__proto__'].identity.value,'lidA');
const dup=JSON.parse('{"entries":{"a":{"identity":{"value":"lidA"}},"a":{"identity":{"value":"lidB"}}}}');
assert.equal(dup.entries.a.identity.value,'lidB');
const gapSql=[];
const gapFile=ratingsDb('{"entries":{}}','etag-gap',`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryHistory)},2,${q('x')},${q('etag-gap')},${q('2026-11-30T00:00:00.000Z')})`);
const gap=await createFilmHistorySources({DB:d1Standin(gapFile,{onQuery:text=>gapSql.push(text)}),BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}}).diaryHistory({lids:[]},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
assert.equal(gap.status,'unreadable');
assert.ok(gapSql.every(sql=>!/SELECT part, body/.test(sql)));

const heavy='{"m":"'+'y'.repeat(400000)+'"}';
const heavyFile=path.join(root,'heavy.sqlite');
fs.copyFileSync(schema,heavyFile);
sqlite(heavyFile,"UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1");
for(const at of ['1','2','3'])sqlite(heavyFile,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('tmdb_5',${q(at)},${q('versions/'+at)},'abc',${q(heavy)})`);
const heavySql=[];
let heavyGets=0;
const heavyRead=await createFilmHistorySources({DB:d1Standin(heavyFile,{onQuery:text=>heavySql.push(text)}),BUCKET:{head(){return {size:10,etag:'h'};},get(){heavyGets++;return null;}}}).predictionBundle({storageId:'tmdb_5'},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.predictions});
assert.equal(heavyRead.status,'over_cap');
assert.equal(heavyGets,0);
assert.ok(heavySql.every(sql=>!/display_json AS display/.test(sql)));
const pairFile=path.join(root,'pair.sqlite');
fs.copyFileSync(schema,pairFile);
sqlite(pairFile,"UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1");
sqlite(pairFile,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_5','versions/p','abc',${q('2026-11-30T00:00:00.000Z')},${q('{"mood":"x"}')})`);
sqlite(pairFile,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('tmdb_5',${q('1')},'versions/q','def',${q('{"mood":"y"}')})`);
let pairGets=0;
const pairRead=await createFilmHistorySources({DB:d1Standin(pairFile),BUCKET:{head(){return {size:600000,etag:'big'};},get(){pairGets++;throw new Error('get');}}}).predictionBundle({storageId:'tmdb_5'},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.predictions});
assert.equal(pairRead.status,'over_cap');
assert.equal(pairGets,0);
const profileFile=path.join(root,'profile-cap.sqlite');
fs.copyFileSync(schema,profileFile);
sqlite(profileFile,"UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1");
sqlite(profileFile,`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (1,'p',1,${q('2026-11-30T00:00:00.000Z')},'profiles/p','abc',${q('x'.repeat(150000))})`);
let profileGets=0;
const profileCap=await createFilmHistorySources({DB:d1Standin(profileFile),BUCKET:{head(){return {size:100000,etag:'p'};},get(){profileGets++;throw new Error('get');}}}).profile({},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.profile});
assert.equal(profileCap.status,'over_cap');
assert.equal(profileGets,0);
let movedText=0;
const movedBody=await createFilmHistorySources({DB:d1Standin(profileFile),BUCKET:{
 head(){return {size:20,etag:'p'};},
 get(){return {size:200000,etag:'p',text(){movedText++;throw new Error('text');}};},
}}).profile({},{budget:budget(),limits:{maxBytes:1000,maxScanned:1}});
assert.equal(movedBody.status,'over_cap');
assert.equal(movedText,0);

// Integrated reader: a real version key, two pages, and the same events from the D1 diary and the R2 diary.
const bodyA={predictedRating:4,generatedAt:'2026-11-01T00:00:00.000Z'};
const bodyB={predictedRating:3,generatedAt:'2026-10-01T00:00:00.000Z',replacedAt:'2026-10-02T00:00:00.000Z'};
const textA=JSON.stringify(canonical(bodyA)===undefined?bodyA:bodyA);
const hashA=canonical(bodyA),hashB=canonical(bodyB);
const keyA='enrichment/films/tmdb_5/predictions/versions/'+hashA+'.json';
const keyB='enrichment/films/tmdb_5/predictions/versions/'+hashB+'.json';
const diaryJson={entries:{v:{identity:{type:'letterboxd_lid',value:'a1'},keyBasis:'identity_date',watchedDate:'2026-09-03',viewings:1,viewingsCertain:true,rewatch:false,observedAt:'2026-09-28T10:00:00.000Z'}}};
const world=path.join(root,'world.sqlite');
fs.copyFileSync(schema,world);
const at='2026-11-25T10:00:00.000Z';
const putDoc=(key,value)=>{const text=JSON.stringify(value);sqlite(world,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(canonical(text))},${q(at)})`);};
sqlite(world,[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
 "UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1",
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:5',1,${q(at)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:5',1,${q(at)});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:5','tmdb','5',1,0),('film:tmdb:5','letterboxd','a1',1,0)`,
].join(';\n'));
putDoc('letterboxd/facts/links.json',{'tmdb:5':'tmdb-5','letterboxd:a1':'tmdb-5'});
putDoc('letterboxd/facts/films/tmdb-5.json',{schemaVersion:1,factKey:'tmdb-5',links:{letterboxd:'a1',tmdb:'5'},redirectTo:null,migrating:null});
putDoc(HISTORY_SOURCE_KEYS.diaryHistory,diaryJson);
putDoc(HISTORY_SOURCE_KEYS.diaryState,{lastOutcome:'complete',coverage:{reachedEnd:true}});
sqlite(world,`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_5','tmdb-5',1,4,NULL,1,${q(at)}),('a1','tmdb-5',1,4,NULL,1,${q(at)})`);
sqlite(world,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_5',${q(keyA)},${q(hashA)},${q(at)},${q('{"mood":"x"}')})`);
sqlite(world,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('tmdb_5',${q('2026-10-02T00:00:00.000Z')},${q(keyB)},${q(hashB)},${q('{"mood":"y"}')})`);
sqlite(world,`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (1,'p',1,${q(at)},'profiles/p',${q(canonical({profileHash:'p',version:1}))},${q('null')})`);
const stages={};
let stage='identity';
const calls=d1Standin(world,{onQuery:()=>{stages[stage]=(stages[stage]||0)+1;}});
const texts=new Map([[keyA,JSON.stringify(bodyA)],[keyB,JSON.stringify(bodyB)],['profiles/p','{"profileHash":"p","version":1}'],[HISTORY_SOURCE_KEYS.legacyLog,'[{"filmId":"tmdb_5","after":4,"at":"2026-09-01T10:00:00.000Z"}]']]);
const integratedBucket={
 head(key){const text=texts.get(key)??'[]';return {size:new TextEncoder().encode(text).length,etag:'e:'+key};},
 async get(key,options){const head=integratedBucket.head(key);if(options?.onlyIf?.etagMatches!==head.etag)return null;return {size:head.size,etag:head.etag,async text(){return texts.get(key)??'[]';}};},
};
const env={DB:calls,BUCKET:integratedBucket};
const rawSources=createFilmHistorySources(env);
const staged=new Proxy(rawSources,{get(target,prop){const fn=target[prop];return typeof fn!=='function'?fn:(...args)=>{stage=String(prop);return fn.apply(target,args);};}});
const page=await readFilmHistory(env,'tmdb_5',{sources:staged,budgetLimit:REQUEST_STATEMENT_BUDGET,limit:1});
assert.ok(calls.calls.queries<=REQUEST_STATEMENT_BUDGET,JSON.stringify({queries:calls.calls.queries,stages}));
assert.equal(page.http,200,JSON.stringify(page.body.history&&{status:page.body.history.status,reason:page.body.history.reason}));
assert.equal(page.body.history.events?.length,1,JSON.stringify(page.body.history&&{status:page.body.history.status,reason:page.body.history.reason,notes:page.body.history.notes,sources:page.body.history.sources}));
assert.equal(page.body.history.events[0].version?.status??'not-prediction',page.body.history.events[0].type==='prediction'?'linked':'not-prediction');
assert.ok(page.body.history.page.nextCursor);
const calls2=d1Standin(world);
const env2={DB:calls2,BUCKET:integratedBucket};
const page2=await readFilmHistory(env2,'tmdb_5',{sources:createFilmHistorySources(env2),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:1,cursor:page.body.history.page.nextCursor});
assert.equal(page2.http,200,JSON.stringify(page2.body).slice(0,300));
assert.notEqual(page2.body.history.events[0].identity,page.body.history.events[0].identity);
assert.ok([page.body.history.events[0],page2.body.history.events[0]].some(event=>event.type==='prediction'&&event.version.status==='linked'));
// The identity stage includes the Stage A marker read that selects the document evidence of this pre-flip world (AIR-996).
assert.deepEqual(stages,{identity:8,predictionBundle:4,profile:1,diaryHistory:6,diaryState:1,recheck:9});
assert.equal(calls.calls.queries+calls.calls.statements,35,JSON.stringify(calls.calls));
const movedFile=path.join(root,'moved.sqlite');
fs.copyFileSync(world,movedFile);
let authorityBatches=0;
const movedDb=d1Standin(movedFile,{onBatch(statements){
 if(!statements.some(item=>/prediction_domain_authority/.test(item.text)))return;
 if(++authorityBatches===2)sqlite(movedFile,"UPDATE prediction_domain_authority SET generation=generation+1, profile_generation=profile_generation+1 WHERE id=1");
}});
const movedPage=await readFilmHistory({DB:movedDb,BUCKET:integratedBucket},'tmdb_5',{sources:createFilmHistorySources({DB:movedDb,BUCKET:integratedBucket}),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:1});
assert.equal(movedPage.body.history.reason,'generation_moved',JSON.stringify(movedPage.body.history&&{status:movedPage.body.history.status,reason:movedPage.body.history.reason}));
const refusedFile=path.join(root,'refused.sqlite');
fs.copyFileSync(world,refusedFile);
let refusedBatches=0;
const refusedDb=d1Standin(refusedFile,{onBatch(statements){
 if(!statements.some(item=>/prediction_domain_authority/.test(item.text)))return;
 if(++refusedBatches===2)sqlite(refusedFile,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");
}});
const refusedPage=await readFilmHistory({DB:refusedDb,BUCKET:integratedBucket},'tmdb_5',{sources:createFilmHistorySources({DB:refusedDb,BUCKET:integratedBucket}),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:1});
assert.equal(refusedPage.body.history.reason,'prediction_unavailable');
const r2Diary=createFilmHistorySources({DB:null,BUCKET:{
 head(key){const text=key.endsWith('history.json')?JSON.stringify(diaryJson):'{"lastOutcome":"complete","coverage":{"reachedEnd":true}}';return {size:new TextEncoder().encode(text).length,etag:'r2'};},
 async get(key,options){if(options?.onlyIf?.etagMatches!=='r2')return null;const text=key.endsWith('history.json')?JSON.stringify(diaryJson):'{"lastOutcome":"complete","coverage":{"reachedEnd":true}}';return {size:new TextEncoder().encode(text).length,etag:'r2',async text(){return text;}};},
}});
const fromR2=await r2Diary.diaryHistory({lids:['a1']},{limits:HISTORY_SOURCE_LIMITS.diaryHistory});
const fromD1=await createFilmHistorySources(env).diaryHistory({lids:['a1']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
assert.equal(fromR2.status,'recorded');
assert.deepEqual(fromD1.value.entries,fromR2.value.entries);
const tinyCalls=d1Standin(world);
const tiny=await readFilmHistory({DB:tinyCalls,BUCKET:integratedBucket},'tmdb_5',{sources:createFilmHistorySources({DB:tinyCalls,BUCKET:integratedBucket}),budgetLimit:8,limit:10});
assert.equal(tiny.body.history.reason,'budget_exceeded');
assert.ok(tinyCalls.calls.queries<=8,String(tinyCalls.calls.queries));

const {FilmHistorySources}=loadBundledFilmScopes();
const bundled=FilmHistorySources.createFilmHistorySources({DB:null,BUCKET:legacy});
const bundledOver=await bundled.legacyLog({storageIds:['tmdb_5']},{limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(bundledOver.status,'over_cap');
assert.equal(bundledOver.token,'too-big');
console.log('film-history-sources: conditional reads, octet caps, entry caps, live recheck and the bundled entrypoint');
