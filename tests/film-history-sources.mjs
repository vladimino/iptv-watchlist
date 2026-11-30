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
assert.match(missing.token,/^absent:r2:r2-g0$/);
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

// Integrated reader: the adapters sit on the real readFilmHistory budget.
const world=path.join(root,'world.sqlite');
fs.copyFileSync(schema,world);
sqlite(world,[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
 "UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1",
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:5',1,'2026-11-25T10:00:00.000Z');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:5',1,'2026-11-25T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:5','tmdb','5',1,0)`,
 `INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryHistory)},0,${q(JSON.stringify({entries:{}}))},${q('d')},${q('2026-11-30T00:00:00.000Z')}),(${q(HISTORY_SOURCE_KEYS.diaryState)},0,${q(JSON.stringify({lastOutcome:'complete',coverage:{reachedEnd:true}}))},${q('s')},${q('2026-11-30T00:00:00.000Z')})`,
 `INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_5',${q('versions/current')},${q(canonical({predictedRating:4}))},${q('2026-11-30T00:00:00.000Z')},${q('{"mood":"x"}')})`,
 `INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (1,'p',1,${q('2026-11-30T00:00:00.000Z')},'profiles/p',${q(canonical({version:1,profileHash:'p'}))},${q('null')})`,
].join(';\n'));
const calls=d1Standin(world);
const profileText='{"profileHash":"p","version":1}';
const currentText='{"predictedRating":4}';
const integratedBucket={
 head(key){
  const text=key==='versions/current'?currentText:key==='profiles/p'?profileText:'[]';
  return {size:new TextEncoder().encode(text).length,etag:'e:'+key};
 },
 async get(key,options){
  const head=integratedBucket.head(key);
  if(options?.onlyIf?.etagMatches!==head.etag)return null;
  const text=key==='versions/current'?currentText:key==='profiles/p'?profileText:'[]';
  return {size:head.size,etag:head.etag,async text(){return text;}};
 },
};
const page=await readFilmHistory({DB:calls,BUCKET:integratedBucket},'tmdb_5',{sources:createFilmHistorySources({DB:calls,BUCKET:integratedBucket}),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:10});
assert.ok(calls.calls.queries<=REQUEST_STATEMENT_BUDGET,String(calls.calls.queries));
assert.equal(page.http,200,JSON.stringify(page.body).slice(0,500));
assert.equal(page.body.history.status,'partial',JSON.stringify({reason:page.body.history&&page.body.history.reason,queries:calls.calls.queries}));
assert.ok(page.body.history.events.some(event=>event.type==='prediction'));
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
