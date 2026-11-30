// AIR-651: the history source adapters enforce the caps before a body is materialized, charge the counted D1 budget,
// and read a token back without the body. The legacy route is not switched. Synthetic fixtures only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {createFilmHistorySources,HISTORY_SOURCE_KEYS,historyRequestByteCeiling} from '../src/film-history-sources.js';
import {HISTORY_SOURCE_LIMITS} from '../src/film-history-aggregate.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {createStatementBudget} from '../src/film-aggregate-resolver.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-history-sources-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1");
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const file=path.join(root,'db.sqlite');
fs.copyFileSync(schema,file);
const diary={schemaVersion:1,entries:{keep:{identity:{type:'letterboxd_lid',value:'lidA'}},drop:{identity:{type:'letterboxd_lid',value:'other'}}}};
const diaryText=JSON.stringify(diary);
sqlite(file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryHistory)},0,${q(diaryText)},${q('etag-diary')},${q('2026-11-30T00:00:00.000Z')})`);
sqlite(file,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryState)},0,${q(JSON.stringify({lastOutcome:'complete',coverage:{reachedEnd:true}}))},${q('etag-state')},${q('2026-11-30T00:00:00.000Z')})`);
const fat=path.join(root,'fat.sqlite');
fs.copyFileSync(schema,fat);
sqlite(fat,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1");
sqlite(fat,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryHistory)},0,${q('x'.repeat(50))},${q('etag-fat')},${q('2026-11-30T00:00:00.000Z')})`);

const sqls=[];
const db=d1Standin(file,{onQuery:text=>sqls.push(text)});
const budget=()=>createStatementBudget(80);
const sources=createFilmHistorySources({DB:db,BUCKET:null});
const limits=HISTORY_SOURCE_LIMITS.diaryHistory;
const read=await sources.diaryHistory({lids:['lidA']},{budget:budget(),limits});
assert.equal(read.status,'recorded');
assert.equal(read.token,'d1:etag-diary');
assert.deepEqual(Object.keys(read.value.entries),['keep']);
assert.equal(read.scanned,2);
assert.ok(sqls.some(sql=>sql.includes('LENGTH(body)')));
assert.ok(sqls.some(sql=>/SELECT part, body/.test(sql)));

const fatSql=[];
const fatDb=d1Standin(fat,{onQuery:text=>fatSql.push(text)});
const fatSources=createFilmHistorySources({DB:fatDb,BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}});
const over=await fatSources.diaryHistory({lids:['lidA']},{budget:budget(),limits:{maxBytes:10,maxScanned:100}});
assert.equal(over.status,'over_cap');
assert.equal(over.token,'d1:etag-fat');
assert.equal(over.value,undefined);
assert.ok(fatSql.every(sql=>!/SELECT part, body/.test(sql)),fatSql.join('\n'));

const refused=createFilmHistorySources({DB:{prepare(){return {bind(){return {async first(){throw new Error('statement ran');},async all(){throw new Error('statement ran');}};}};}},BUCKET:null});
await assert.rejects(()=>refused.diaryHistory({lids:[]},{budget:{take(){return false}},limits}),error=>error.code==='budget_exceeded');

let got=0;
const legacy={head(){return {size:HISTORY_SOURCE_LIMITS.legacyLog.maxBytes+1,etag:'too-big'};},get(){got++;throw new Error('body');}};
const legacySources=createFilmHistorySources({DB:null,BUCKET:legacy});
const legacyOver=await legacySources.legacyLog({storageIds:['tmdb_5']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(legacyOver.status,'over_cap');
assert.equal(got,0);
assert.equal(legacyOver.token,'too-big');

const body=JSON.stringify([{filmId:'tmdb_5',after:4},{filmId:'other',after:1}]);
const small={head(){return {size:body.length,etag:'log-etag'};},async get(){return {async text(){return body;}};}};
const smallSources=createFilmHistorySources({DB:null,BUCKET:small});
const logged=await smallSources.legacyLog({storageIds:['tmdb_5']},{budget:budget(),limits:HISTORY_SOURCE_LIMITS.legacyLog});
assert.equal(logged.status,'recorded');
assert.equal(logged.scanned,2);
assert.deepEqual(logged.value.map(entry=>entry.filmId),['tmdb_5']);
assert.equal(logged.value[0].ordinal,0);
const back=await smallSources.recheck([{source:'legacyLog',key:'rating-observations',status:'recorded',token:'log-etag'}],{budget:budget(),limits:HISTORY_SOURCE_LIMITS.recheck});
assert.equal(back.tokens[0].token,'log-etag');
assert.equal(got,0);

const versionText='{"predictedRating":4}';
const hash=sha256Hex(versionText);
let versionGets=0;
const versionBucket={
 head(key){
  if(key==='enrichment/films/tmdb_5/predictions/versions/'+hash+'.json')return {size:versionText.length,etag:'ver'};
  if(key==='big')return {size:historyRequestByteCeiling()+1,etag:'huge'};
  return null;
 },
 async get(){versionGets++;return {async text(){return versionText;}};},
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

console.log('film-history-sources: adapters stop before an over-cap body, charge the counted budget, and read tokens back');
