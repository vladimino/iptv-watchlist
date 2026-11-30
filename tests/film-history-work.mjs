// AIR-651: memory and work of the dormant adapters, and event parity with the legacy history builders.
// No route is switched. The fixtures are the stored document shapes (prediction pointer, ratings document, Diary, legacy log).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {createFilmHistorySources,HISTORY_SOURCE_KEYS,historyRequestByteCeiling} from '../src/film-history-sources.js';
import {readFilmHistory,parseHistoryCursor} from '../src/film-history-aggregate.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {REQUEST_STATEMENT_BUDGET} from '../src/film-aggregate-resolver.js';
import {loadBundledFilmScopes,plain} from './film-aggregate-bundle-scope.mjs';

const legacy=vm.runInNewContext(fs.readFileSync('src/domain/film-history.js','utf8')+'\n;({buildFilmHistory})',{});
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-history-work-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const at='2026-11-25T10:00:00.000Z';
function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
 return value;
}
const hashOf=value=>sha256Hex(JSON.stringify(canonical(value)));
const utf8=text=>new TextEncoder().encode(text).length;
const ISOLATE_BYTES=128*1024*1024;

const bodyCurrent={predictedRating:4,probability4Plus:0.5,confidence:'high',generatedAt:'2026-11-01T00:00:00.000Z',runId:'run-current',tasteProfileVersion:1,tasteProfileHash:'p'};
const bodyPast={predictedRating:3,probability4Plus:0.4,confidence:'low',generatedAt:'2026-10-01T00:00:00.000Z',runId:'run-past'};
const hashCurrent=hashOf(bodyCurrent),hashPast=hashOf(bodyPast);
const keyCurrent='enrichment/films/tmdb_5/predictions/versions/'+hashCurrent+'.json';
const keyPast='enrichment/films/tmdb_5/predictions/versions/'+hashPast+'.json';
const aliasBody={predictedRating:4.5,probability4Plus:0.6,confidence:'high',generatedAt:'2026-11-02T00:00:00.000Z',runId:'run-alias'};
const hashAlias=hashOf(aliasBody);
const keyAlias='enrichment/films/a1/predictions/versions/'+hashAlias+'.json';
const profileBody={profileHash:'p',version:1};
const fact={schemaVersion:1,factKey:'tmdb-5',links:{letterboxd:'a1',tmdb:'5'},redirectTo:null,migrating:null,rating:{value:4,observedAt:'2026-09-06T10:00:00.000Z',source:'owner',observationId:'o1'},ratingHistory:[{kind:'first_observed',recordedAt:'2026-09-06T10:00:00.000Z',value:4,observedAt:'2026-09-06T10:00:00.000Z',source:'owner',observationId:'o1'}]};
const diary={schemaVersion:1,entries:{
 keep:{key:'day:lid:a1|2026-09-03',identity:{type:'letterboxd_lid',value:'a1'},keyBasis:'identity_date',watchedDate:'2026-09-03',viewings:1,viewingsCertain:true,rewatch:false,rewatchRows:0,rewatchUnknownRows:0,aliases:[],firstObservedAt:'2026-09-28T10:00:00.000Z',observedAt:'2026-09-28T10:00:00.000Z',page:1,changes:[]},
 stranger:{key:'day:lid:stranger|2026-09-04',identity:{type:'letterboxd_lid',value:'stranger'},keyBasis:'identity_date',watchedDate:'2026-09-04',viewings:1,viewingsCertain:true,rewatch:false,observedAt:'2026-09-28T10:00:00.000Z'},
}};
const legacyLog=[{filmId:'tmdb_5',observedAt:'2026-09-07T10:00:00.000Z',before:null,after:4,source:'scan'},{filmId:'a1',observedAt:'2026-09-08T10:00:00.000Z',before:4,after:4,source:'scan'},{filmId:'stranger',observedAt:'2026-09-09T10:00:00.000Z',before:1,after:1,source:'scan'}];
const stateBody={lastOutcome:'complete',coverage:{reachedEnd:true}};
const texts=new Map([
 [keyCurrent,JSON.stringify(bodyCurrent)],[keyPast,JSON.stringify(bodyPast)],[keyAlias,JSON.stringify(aliasBody)],
 ['profiles/p',JSON.stringify(profileBody)],[HISTORY_SOURCE_KEYS.legacyLog,JSON.stringify(legacyLog)],
]);
let textBytes=0,textCalls=0;
function bucket(){
 return {
  head(key){const text=texts.get(key);if(text===undefined)return null;return {size:utf8(text),etag:'e:'+key+':'+sha256Hex(text)};},
  async get(key,options){
   const head=this.head(key);if(!head||options?.onlyIf?.etagMatches!==head.etag)return null;
   return {size:head.size,etag:head.etag,async text(){textCalls++;textBytes+=head.size;return texts.get(key);}};
  },
 };
}
const world=path.join(root,'world.sqlite');
fs.copyFileSync(schema,world);
const putDoc=(key,value)=>{const text=JSON.stringify(value);sqlite(world,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(sha256Hex(text))},${q(at)})`);};
sqlite(world,[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
 "UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1",
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:5',1,${q(at)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:5',1,${q(at)})`,
 `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:5','tmdb','5',1,0),('film:tmdb:5','letterboxd','a1',1,0)`,
].join(';\n'));
putDoc('letterboxd/facts/links.json',{'tmdb:5':'tmdb-5','letterboxd:a1':'tmdb-5'});
putDoc('letterboxd/facts/films/tmdb-5.json',fact);
putDoc(HISTORY_SOURCE_KEYS.diaryHistory,diary);
putDoc(HISTORY_SOURCE_KEYS.diaryState,stateBody);
sqlite(world,`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_5','tmdb-5',1,4,NULL,1,${q(at)}),('a1','tmdb-5',1,4,NULL,1,${q(at)})`);
sqlite(world,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_5',${q(keyCurrent)},${q(hashCurrent)},${q(at)},${q('{"moodLabels":["calm"]}')}),('a1',${q(keyAlias)},${q(hashAlias)},${q(at)},${q('{}')})`);
sqlite(world,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('tmdb_5',${q('2026-10-02T00:00:00.000Z')},${q(keyPast)},${q(hashPast)},${q('{}')})`);
sqlite(world,`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (1,'p',1,${q(at)},'profiles/p',${q(hashOf(profileBody))},${q('null')})`);

const db=d1Standin(world);
const env={DB:db,BUCKET:bucket()};
const page=await readFilmHistory(env,'tmdb_5',{sources:createFilmHistorySources(env),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:100});
assert.equal(page.http,200,JSON.stringify(page.body.history&&{status:page.body.history.status,reason:page.body.history.reason,notes:page.body.history.notes}));
assert.equal(page.body.history.status,'present',JSON.stringify({reason:page.body.history.reason,coverage:page.body.history.coverage,sources:page.body.history.sources,notes:page.body.history.notes}));
assert.ok(db.calls.queries<=REQUEST_STATEMENT_BUDGET,String(db.calls.queries));
assert.ok(textBytes<=historyRequestByteCeiling(),String(textBytes));
assert.ok(textCalls>0);
const events=page.body.history.events;
assert.ok(!events.some(event=>JSON.stringify(event).includes('stranger')),'a stranger log or Diary entry is not this film');
const ratingEvents=events.filter(event=>event.type==='rating');
assert.equal(ratingEvents.length,1);
assert.deepEqual(ratingEvents[0].storageIds,['letterboxd:a1','tmdb:5']);

const legacyMain=legacy.buildFilmHistory({filmId:'tmdb_5',filmIds:['tmdb_5','a1'],bundle:{current:{...bodyCurrent,moodLabels:['calm'],r2Key:keyCurrent,contentSha256:hashCurrent},history:[{...bodyPast,replacedAt:'2026-10-02T00:00:00.000Z',r2Key:keyPast,contentSha256:hashPast}]},factRecord:fact,legacyLog:legacyLog.map((entry,ordinal)=>({...entry,ordinal})),profile:{version:1,profileHash:'p'},diary:{history:diary,link:{status:'linked',lid:'a1',via:'fact'}},versionChecks:{'current|0':{status:'linked',r2Key:keyCurrent,contentSha256:hashCurrent},'history|0':{status:'linked',r2Key:keyPast,contentSha256:hashPast}}});
const legacyAlias=legacy.buildFilmHistory({filmId:'a1',filmIds:['a1'],bundle:{current:{...aliasBody,r2Key:keyAlias,contentSha256:hashAlias}},factRecord:null,legacyLog:[],diary:null,versionChecks:{'current|0':{status:'linked',r2Key:keyAlias,contentSha256:hashAlias}}});
const comparable=event=>{const copy={...event};for(const key of ['identity','storageId','storageIds','linkedVia'])delete copy[key];return copy;};
const byIdentity=new Map(events.map(event=>[event.identity,event]));
for(const event of [...legacyMain.events,...legacyAlias.events.filter(event=>event.type==='prediction')]){
 const storageId=event.type==='legacy_rating'?'legacy-log':event.type==='rating'?'fact:tmdb-5':event.type==='diary_viewing'?'a1':event.type==='prediction'&&event.runId==='run-alias'?'a1':'tmdb_5';
 const found=byIdentity.get(storageId+'|'+event.identity);
 assert.ok(found,storageId+'|'+event.identity);
 assert.deepEqual(JSON.parse(JSON.stringify(comparable(found))),JSON.parse(JSON.stringify(comparable(event))));
}
assert.equal(events.length,legacyMain.events.length+legacyAlias.events.filter(event=>event.type==='prediction').length);

const first=await readFilmHistory(env,'tmdb_5',{sources:createFilmHistorySources(env),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:2});
assert.equal(first.http,200);
const cursor=first.body.history.page.nextCursor;
assert.ok(parseHistoryCursor(cursor));
const second=await readFilmHistory(env,'tmdb_5',{sources:createFilmHistorySources(env),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:2,cursor});
assert.equal(second.http,200);
assert.deepEqual(second.body.history.events.map(event=>event.identity),events.slice(2,4).map(event=>event.identity));
texts.set(HISTORY_SOURCE_KEYS.legacyLog,JSON.stringify([...legacyLog,{filmId:'tmdb_5',observedAt:'2026-09-11T10:00:00.000Z',before:4,after:5,source:'scan'}]));
const moved=await readFilmHistory(env,'tmdb_5',{sources:createFilmHistorySources(env),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:2,cursor});
assert.equal(moved.http,409);
assert.equal(moved.body.reason,'source_changed');
texts.set(HISTORY_SOURCE_KEYS.legacyLog,JSON.stringify(legacyLog));

const {FilmHistoryAggregate,FilmHistorySources}=loadBundledFilmScopes();
const bundledDb=d1Standin(world);
const bundledEnv={DB:bundledDb,BUCKET:bucket()};
const bundled=await FilmHistoryAggregate.readFilmHistory(bundledEnv,'tmdb_5',{sources:FilmHistorySources.createFilmHistorySources(bundledEnv),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:100});
assert.deepEqual(plain(bundled),plain(page));

let refusedText=0;
const huge={head(){return {size:4_000_001,etag:'too-big'};},get(){refusedText++;throw new Error('get');}};
const overEnv={DB:d1Standin(world),BUCKET:new Proxy(bucket(),{get(target,prop){return prop==='head'||prop==='get'?(key,...rest)=>key===HISTORY_SOURCE_KEYS.legacyLog?huge[prop](key,...rest):target[prop](key,...rest):target[prop];}})};
const over=await readFilmHistory(overEnv,'tmdb_5',{sources:createFilmHistorySources(overEnv),budgetLimit:REQUEST_STATEMENT_BUDGET,limit:10});
assert.equal(over.body.history.reason,'history_source_over_cap');
assert.equal(refusedText,0);

const overflowEntries={};for(let i=0;i<3;i++)overflowEntries['k'+i]={identity:{type:'letterboxd_lid',value:'a1'}};
const overflowText=JSON.stringify({entries:overflowEntries});
const overflowFile=path.join(root,'overflow.sqlite');
fs.copyFileSync(schema,overflowFile);
sqlite(overflowFile,"UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1");
sqlite(overflowFile,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(HISTORY_SOURCE_KEYS.diaryHistory)},0,${q(overflowText)},${q('etag-over')},${q(at)})`);
const overflow=await createFilmHistorySources({DB:d1Standin(overflowFile),BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}}).diaryHistory({lids:['a1']},{budget:{take(){return true}},limits:{maxBytes:utf8(overflowText),maxScanned:2}});
assert.equal(overflow.status,'over_cap');
assert.equal(overflow.value,undefined);
assert.ok(overflow.bytes<=utf8(overflowText));

const sample={};for(let i=0;i<500;i++)sample['day:'+i]=diary.entries.keep;
const sampleText=JSON.stringify({schemaVersion:1,entries:sample});
const before=process.memoryUsage().heapUsed;
JSON.parse(sampleText);
const ratio=(process.memoryUsage().heapUsed-before)/utf8(sampleText);
assert.ok(ratio>0&&ratio*historyRequestByteCeiling()<ISOLATE_BYTES,String(ratio));

console.log('film-history-work: byte ceiling, entry withhold, legacy event parity, cursor and bundled entrypoint');
