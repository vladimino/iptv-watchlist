// AIR-1260 (ADR 0321 decisions 6 and 7): /api/collections, the collection_* reads and admin actions of /mcp/site and the bounded import, through the built Worker on the real migration chain.
// Offline scratch sqlite; TMDB is answered here. No network or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {loadBundle,Probe,TEAM,AUD,ADMIN_AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import * as Store from '../src/collections-store.js';
import {runImportStep,runImportRun,startImport,importReport,matchImportItem,IMPORT_STEP_ADMISSIONS,IMPORT_ADMISSION_QUERIES,IMPORT_ITEM_QUERIES,IMPORT_RUN_QUERY_BUDGET} from '../src/collections-import.js';

// The owner's exclusion list is a global of the built Worker; the direct imports of src need it too.
vm.runInThisContext(fs.readFileSync('src/domain/resolution-acceptance.js','utf8'));
const T='2026-12-01T00:00:00.000Z';
const exec=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;"
 +"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+T+"';";
const film=(id,tmdb,year)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:${id}',1,NULL,'Film ${id}','${T}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${id}','tmdb','${tmdb}',1,0);`
 +`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('film:${id}',1,${year},'[]','{}','${T}');`;
const world=({admission=true}={})=>{const file=migrated();exec(file,(admission?OPEN:OPEN.split('UPDATE letterboxd_admission_authority')[0])+STAGE_A_OPEN_SQL+film('a','10',2000)+film('b','20',2001)+film('c','30',2002));return file;};

const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.jwt();
const adminJwt=await probe.token();
// TMDB documents by movie id: an object, or an HTTP status.
const movies=new Map(),asked=[];
const movie=(id,over={})=>({id:Number(id),title:'Movie '+id,original_title:'Movie '+id,overview:'A story.',runtime:100,release_date:'1999-05-01',adult:false,genres:[{id:18,name:'драма'}],...over});
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
 const url=String(input?.url??input);
 if(!url.startsWith('https://api.themoviedb.org/'))return realFetch(input,init);
 const id=/\/3\/movie\/(\d+)/.exec(url)?.[1];asked.push(id);
 const answer=movies.get(id)??404;
 return typeof answer==='number'?new Response('{}',{status:answer}):Response.json(answer);
};
const file=world();
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER,TMDB_REQUEST_INTERVAL_MS:0,TMDB_API_READ_ACCESS_TOKEN:'t'};
const count=table=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table}`)[0].n);
const dump=()=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<28}).stdout);

// ---- the browser API ----
const api=async(path,body,{token=adminJwt,headers={}}={})=>{
 const response=await bundle.worker.fetch(new Request(SITE+path,{method:body?'POST':'GET',headers:{...(token?{'Cf-Access-Jwt-Assertion':token}:{}),...(body?{Origin:SITE,'X-IPTV-Admin-Action':'collections','Content-Type':'application/json'}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})}),env,{waitUntil(){}});
 return {status:response.status,body:await response.json().catch(()=>null)};
};
const ok=answer=>{assert.equal(answer.status,200,JSON.stringify(answer.body));return answer.body;};

// Authorization and guards: nothing is read or written without the owner.
{
 const before=dump();
 for(const [options,status] of [[{token:null},403],[{token:jwt},403],[{headers:{Origin:'https://evil.example'}},403],[{headers:{'X-IPTV-Admin-Action':'x'}},403],[{headers:{'Content-Type':'text/plain'}},415]])
  assert.equal((await api('/api/collections',{action:'create',id:'collection:x',name:'X'},options)).status,status);
 assert.equal((await api('/api/collections',null,{token:null})).status,403);
 assert.equal(dump(),before);
}
ok(await api('/api/collections',{action:'create',id:'collection:1',name:'Noir'}));
assert.equal(ok(await api('/api/collections',{action:'create',id:'collection:1',name:'Noir'})).changed,false);
assert.equal((await api('/api/collections',{action:'create',id:'collection:1',name:'Other'})).body.error,'collection_conflict');
assert.equal((await api('/api/collections',{action:'create',id:'collection:1',name:'Noir',extra:1})).status,400);
assert.equal((await api('/api/collections',{action:'nope'})).status,400);

// ---- import: outcomes, admission, negative admission, partial failure, retry ----
const source={sourceKey:'s1',name:'One',url:'https://example.org/1'};
ok(await api('/api/collections',{action:'add',collectionId:'collection:1',filmId:'film:c'}));
ok(await api('/api/collections',{action:'exclude_global',filmId:'film:b'}));
movies.set('100',movie('100'));movies.set('101',503);movies.set('103',movie('103',{adult:true}));movies.set('104',movie('104',{genres:[{id:99,name:'документальный'}]}));movies.set('105',movie('105',{release_date:'1980-01-01'}));
const items=[
 {itemKey:'01',filmId:'film:a',title:'A',year:2000},
 {itemKey:'02',tmdbId:20},
 {itemKey:'03',tmdbId:'30'},
 {itemKey:'04',tmdbId:'100',year:2000},
 {itemKey:'05',tmdbId:'101'},
 {itemKey:'06',tmdbId:'102'},
 {itemKey:'07',tmdbId:'103'},
 {itemKey:'08',tmdbId:'104'},
 {itemKey:'09',tmdbId:'105',year:1999},
 {itemKey:'10',title:'Only a title',year:2000},
 {itemKey:'11',filmId:'film:a',tmdbId:'20'},
 {itemKey:'12',tmdbId:'10',year:1990},
];
const run={action:'import',importKey:'k1',collectionId:'collection:1',source,items};
let report=ok(await api('/api/collections',run));
// At most IMPORT_STEP_ADMISSIONS admissions a call: repeat until only the failing item is left.
for(let turn=0;turn<4&&report.counts.pending>1;turn++)report=ok(await api('/api/collections',run));
const outcomes=Object.fromEntries(report.items.map(item=>[item.itemKey,item.outcome+(item.reason?':'+item.reason:'')]));
assert.deepEqual(outcomes,{'01':'added','02':'excluded_global','03':'already_member','04':'added','05':'pending','06':'refused:not_a_movie','07':'refused:policy_excluded','08':'refused:policy_excluded','09':'unresolved:year_mismatch','10':'unresolved:no_trusted_identity','11':'unresolved:identity_mismatch','12':'unresolved:year_mismatch'});
assert.equal(report.items[2].sourceIsNew,true);
assert.deepEqual([report.import.state,report.newlyAdmittedFilms,report.size],['open',1,{before:1,after:3}]);
assert.equal(count('film'),4,'one Film admitted, none for a refused or unresolved item');
assert.equal(count('discovery_admission'),0);
const provenance=JSON.parse(sql(file,"SELECT provenance_json FROM film_external_id WHERE scheme='tmdb' AND value='100'")[0].provenance_json);
assert.deepEqual([provenance.source,provenance.adr,provenance.importKey,provenance.itemKey],['collections_import','0321','k1','04']);
// The failed source heals: the same call ends the import; a later repeat changes nothing.
movies.set('101',movie('101'));
report=ok(await api('/api/collections',run));
assert.deepEqual([report.import.state,report.counts.added,report.newlyAdmittedFilms,report.size],['processed',3,2,{before:1,after:4}]);
const settled=dump(),requests=asked.length;
report=ok(await api('/api/collections',run));
assert.deepEqual([report.changed,report.newlyAdmittedFilms,asked.length,dump()===settled],[false,2,requests,true]);
assert.equal((await api('/api/collections',{...run,items:items.slice(1)})).body.error,'collection_import_conflict');
// A refused import registers no source.
{
 const sources=count('collection_source'),fresh={sourceKey:'refused',name:'Refused',url:'https://example.com/r'};
 for(const [over,error] of [[{importKey:'k1'},'collection_import_conflict'],[{importKey:'r2',items:[{itemKey:'x',tmdbId:'100'},{itemKey:'x',tmdbId:'101'}]},'collection_invalid'],[{importKey:'r3',items:[{itemKey:'x',title:'t'.repeat(5000)}]},'collection_invalid']])
  assert.equal((await api('/api/collections',{...run,items:items.slice(1),source:fresh,...over})).body.error,error);
 assert.equal(count('collection_source'),sources);
}
// A later edition of the same source and the same films: no second Film, no second recommendation.
const recommendations=count('collection_recommendation');
report=ok(await api('/api/collections',{...run,importKey:'k2',items:[{itemKey:'x',tmdbId:'100'},{itemKey:'y',tmdbId:'100'}]}));
assert.deepEqual([report.counts.already_member,report.newlyAdmittedFilms,count('film'),count('collection_recommendation')],[2,0,5,recommendations]);

// ---- reads write nothing and show provenance ----
{
 const before=dump();
 const one=ok(await api('/api/collections/collection:1?sort=added'));
 assert.deepEqual([one.progress.total,one.collectionSources,one.imports.map(item=>item.importKey).sort()],[4,[{sourceKey:'s1',name:'One',url:source.url,films:recommendations}],['k1','k2']]);
 assert.equal(one.sources.release,'read');
 assert.equal(ok(await api('/api/collections/collection:1?release=unknown')).total,one.total);
 assert.equal(ok(await api('/api/collections?sort=name')).total,1);
 assert.equal(ok(await api('/api/collections/exclusions?collectionId=collection:1')).global.length,1);
 assert.equal(ok(await api('/api/collections/imports/k1?outcome=refused')).items.length,3);
 assert.equal((await api('/api/collections/collection:none')).status,404);
 assert.equal((await api('/api/collections/imports/none')).status,404);
 assert.deepEqual(ok(await api('/api/collections/limits')),{nearPercent:5,fewCount:5,state:'default'});
 assert.equal(dump(),before);
}

// ---- MCP: reads, and writes only through admin_preview / admin_execute ----
const tool=async(name,args)=>{
 const response=await bundle.worker.fetch(new Request(SITE+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':jwt},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
 const {result}=await response.json();
 return {error:result.isError===true,data:result.structuredContent??null,text:result.content?.[0]?.text};
};
const good=result=>{assert.equal(result.error,false,JSON.stringify(result.data??result.text));return result.data;};
let keys=0;
const confirm=async(action,args)=>good(await tool('admin_execute',{action,step:'confirm',idempotencyKey:'collections-'+String(++keys).padStart(10,'0'),...args})).confirmation;
const go=async(action,confirmation)=>tool('admin_execute',{action,step:'run',confirmation});
const act=async(action,args)=>good(await go(action,await confirm(action,args)));
{
 assert.equal(good(await tool('collection_list',{})).total,1);
 assert.equal(good(await tool('collection_get',{id:'collection:1'})).total,4);
 assert.equal(good(await tool('collection_import_get',{importKey:'k1'})).newlyAdmittedFilms,2);
 assert.equal((await tool('collection_get',{id:'collection:none'})).error,true);
 const before=dump();
 good(await tool('admin_preview',{action:'collection_create'}));
 const created=await confirm('collection_create',{collectionName:'Comedy'});
 assert.equal(dump(),before,'preview and confirm write nothing');
 good(await go('collection_create',created));
 const id='collection:collections-'+String(keys).padStart(10,'0');
 assert.equal(good(await go('collection_create',created)).replayed,true);
 await act('collection_rename',{collectionId:id,collectionName:'Comedies'});
 assert.equal((await act('collection_member',{collectionId:id,collectionFilmId:'film:a',collectionMemberChange:'add'})).visibility,'active');
 const removal=await confirm('collection_member',{collectionId:id,collectionFilmId:'film:a',collectionMemberChange:'remove'});
 assert.equal(good(await go('collection_member',removal)).visibility,'excluded_local');
 await act('collection_member',{collectionId:id,collectionFilmId:'film:a',collectionMemberChange:'restore'});
 assert.equal(good(await go('collection_member',removal)).replayed,true,'a replay does not remove again');
 assert.equal(good(await tool('collection_get',{id})).total,1);
 await act('collection_global_exclusion',{collectionFilmId:'film:b',collectionGlobalChange:'restore'});
 assert.equal(count('collection_global_exclusion'),0);
 // An import larger than one step: one run takes several steps and finishes it.
 const ids=Array.from({length:IMPORT_STEP_ADMISSIONS*2+2},(_,at)=>String(200+at));
 for(const tmdb of ids)movies.set(tmdb,movie(tmdb));
 const confirmation=await confirm('collection_import',{collectionImportKey:'m1',collectionId:id,collectionSource:source,collectionItems:ids.map(tmdbId=>({itemKey:tmdbId,tmdbId}))});
 assert.equal(Date.parse(confirmation.expiresAt)-Date.parse(confirmation.confirmedAt),3600000);
 const spent=()=>env.DB.calls.queries+env.DB.calls.statements,asksBefore=asked.length,beforeRun=spent();
 const first=good(await go('collection_import',confirmation));
 assert.deepEqual([first.counts,first.newlyAdmittedFilms,first.import.state,first.remaining,!!first.next,first.step.stoppedBy,first.size],[{added:12},12,'processed',0,false,null,{before:1,after:13}]);
 assert.ok(first.step.steps>=3);
 // The measured cost on the production path (admin run, TMDB client and admission included), batch statements counted one each: the weights keep twice that.
 const perFilm=(spent()-beforeRun)/ids.length;
 console.log(JSON.stringify({measured:'queries_per_admitted_item',perFilm,asks:asked.length-asksBefore}));
 assert.ok(perFilm*2<=IMPORT_ADMISSION_QUERIES+IMPORT_ITEM_QUERIES,'queries per admitted item '+perFilm);
 assert.ok(IMPORT_RUN_QUERY_BUDGET<=7500);
 // A lost reply: the same run again writes no item and asks TMDB nothing.
 const again=good(await go('collection_import',confirmation));
 assert.deepEqual([again.counts,again.step.admissionAttempts,asked.length],[{added:12},0,asksBefore+ids.length]);
 // The query budget ends a run; the next one continues. Past the expiry nothing starts.
 {
  const small=Array.from({length:4},(_,at)=>String(400+at));
  for(const tmdb of small)movies.set(tmdb,movie(tmdb));
  env.COLLECTIONS_RUN_QUERY_BUDGET=1;
  const late=await confirm('collection_import',{collectionImportKey:'m3',collectionId:id,collectionSource:source,collectionItems:small.map((tmdbId,at)=>({itemKey:'e'+at,tmdbId}))});
  // The first piece is always taken, so one resolved row per run; its admission needs a budget of its own.
  env.COLLECTIONS_RUN_QUERY_BUDGET=IMPORT_ADMISSION_QUERIES+IMPORT_ITEM_QUERIES;
  const part=good(await go('collection_import',late));
  assert.deepEqual([part.counts,part.remaining,part.step.stoppedBy],[{added:1,pending:3},3,'call_budget']);
  assert.match(part.next,/same confirmation/);
  delete env.COLLECTIONS_RUN_QUERY_BUDGET;
  const before=dump(),asks=asked.length,RealDate=Date,later=RealDate.now()+61*60000;
  globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[later]));}static now(){return later;}};
  let refused;
  try{refused=await go('collection_import',late);}finally{globalThis.Date=RealDate;}
  assert.deepEqual([refused.error,refused.data.error,asked.length,dump()===before],[true,'confirmation_expired',asks,true]);
  await act('collection_import_close',{collectionImportKey:'m3'});
 }
 const open=await confirm('collection_import',{collectionImportKey:'m2',collectionId:id,collectionSource:source,collectionItems:[{itemKey:'z',tmdbId:'999999'}]});
 movies.set('999999',500);
 assert.equal(good(await go('collection_import',open)).counts.pending,1);
 assert.equal((await act('collection_import_close',{collectionImportKey:'m2'})).import.state,'closed');
 const stale=await confirm('collection_delete',{collectionId:id});
 await act('collection_rename',{collectionId:id,collectionName:'Renamed'});
 assert.equal((await go('collection_delete',stale)).data.error,'state_changed');
 await act('collection_delete',{collectionId:id});
 assert.equal(good(await tool('collection_list',{})).total,1);
}

// ---- the first production import (31.12): 18 Films already in the catalogue; a client that does not echo `scopeKey` as the exact string ----
{
 const id='collection:collection-best-films-2026-20261231-v1';
 ok(await api('/api/collections',{action:'create',id,name:'Лучшие фильмы 2026'}));
 const films=['QFQU','tmdb:1325734','Off0','SEXE','tmdb:687163','tmdb:1339713','tmdb:1195803','tmdb:1083381','tmdb:1401459','tmdb:858024','MwlA','tmdb:969681','tmdb:1329016','nKiA','tmdb:1058424','tmdb:1286656','tmdb:1240889','tmdb:1220564'].map(key=>'film:'+key);
 exec(file,films.map((filmId,at)=>film(filmId.slice(5),9000000+at,2026)).join(''));
 const issue=async(idempotencyKey,collectionImportKey)=>good(await tool('admin_execute',{action:'collection_import',step:'confirm',idempotencyKey,collectionId:id,collectionImportKey,
  collectionSource:{sourceKey:'kinopoisk-best-films',name:'Кинопоиск',url:'https://www.kinopoisk.ru/lists/movies/zarfilms2026/'},collectionItems:films.map((filmId,at)=>({itemKey:filmId,filmId,title:'Фильм '+at,year:2026}))})).confirmation;
 const confirmation=await issue('best2026-kinopoisk-initial-20261231','best2026-kinopoisk-20261231-v1');
 const before=dump(),stored=()=>JSON.stringify([...env.BUCKET.objects].map(([key,value])=>[key,value.text])),kept=stored();
 const {scopeKey,expiresAt,...rest}=confirmation,scope=JSON.parse(scopeKey);
 for(const [submitted,refusal,reason] of [
  [{...rest,scopeKey},'invalid_request',/missing expiresAt;/],
  [{...confirmation,extra:1},'invalid_request',/unknown extra;/],
  [{...confirmation,scopeKey:{...scope,pin:'collection.'+'0'.repeat(32)}},'invalid_request',/changed scopeKey;/],
  [{...confirmation,expiresAt:new Date(Date.parse(expiresAt)+60000).toISOString()},'confirmation_mismatch',/changed expiresAt;/],
  [{...confirmation,idempotencyKey:'never-issued-000001'},'confirmation_missing',/step "confirm"/]]){
  const answer=await go('collection_import',submitted);
  assert.deepEqual([answer.error,answer.data.refusal],[true,refusal],JSON.stringify(answer.data));
  assert.match(answer.data.reason,reason);
 }
 assert.deepEqual([dump()===before,stored()===kept],[true,true],'an invalid confirmation writes nothing');
 // Without scopeKey, parsed into an object, re-serialized in another order, verbatim: the same run, then its replay.
 const run=await go('collection_import',{...rest,expiresAt});
 assert.deepEqual([good(run).counts,run.data.import.state,run.data.remaining,run.data.size],[{added:18},'processed',0,{before:0,after:18}]);
 for(const submitted of [{...confirmation,scopeKey:scope},{...confirmation,scopeKey:JSON.stringify(scope,null,1)},confirmation])
  assert.deepEqual(good(await go('collection_import',submitted)).counts,{added:18});
 // Past the hour the run is refused and nothing is written.
 const late=await issue('best2026-kinopoisk-expiry-20261231','best2026-expiry'),settled=dump(),RealDate=Date,later=RealDate.now()+61*60000;
 globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[later]));}static now(){return later;}};
 let expired;
 try{expired=await go('collection_import',{...late,scopeKey:undefined});}finally{globalThis.Date=RealDate;}
 assert.deepEqual([expired.data.refusal,dump()===settled],['confirmation_expired',true]);
}

// ---- a run of several steps: temporary failures are tried once, an outage and the confirmation expiry end it, two runs at once admit once ----
{
 const f=world(),db=d1Standin(f),on={DB:db},reads=[];
 await Store.createCollection(on,{id:'collection:s',name:'S'});
 const start=(importKey,ids)=>startImport(on,{importKey,collectionId:'collection:s',source,items:ids.map(tmdbId=>({itemKey:tmdbId,tmdbId}))});
 const range=(from,n)=>Array.from({length:n},(_,at)=>String(from+at));
 const read=failing=>async(_,tmdb)=>{reads.push(tmdb);if(failing(tmdb))throw new Error('TMDB HTTP 503');return movie(tmdb);};
 const far=Date.now()+3600000;
 await start('t1',range(500,8));
 let out=await runImportRun(on,{importKey:'t1'},{readMovie:read(tmdb=>tmdb<'503'),expiresAt:far});
 assert.deepEqual([out.stoppedBy,out.temporary,out.settled,reads.length,new Set(reads).size],['temporary_failures',3,5,8,8],'each failing item is tried once');
 // An outage: the run stops long before the list ends.
 reads.length=0;await start('t2',range(600,40));
 out=await runImportRun(on,{importKey:'t2'},{readMovie:read(()=>true),expiresAt:far});
 assert.deepEqual([out.stoppedBy,out.settled,reads.length],['temporary_failures',0,2*IMPORT_STEP_ADMISSIONS]);
 // Expiry during a run: nothing starts after it.
 reads.length=0;await start('t3',range(650,8));
 const filmsBefore=Number(sql(f,'SELECT COUNT(*) AS n FROM film')[0].n);
 const RealDate=Date;let shift=0;
 globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealDate.now()+shift]));}static now(){return RealDate.now()+shift;}};
 try{out=await runImportRun(on,{importKey:'t3'},{readMovie:async(env,tmdb)=>{shift=7200000;return read(()=>false)(env,tmdb);},expiresAt:far});}finally{globalThis.Date=RealDate;}
 assert.deepEqual([out.stoppedBy,out.settled,reads.length],['confirmation_expired',0,IMPORT_STEP_ADMISSIONS],'the group being read is not admitted or written, no other is read');
 assert.equal(Number(sql(f,'SELECT COUNT(*) AS n FROM film')[0].n),filmsBefore);
 // Two runs of one import at once: every item settles, one Film each.
 const films=Number(sql(f,'SELECT COUNT(*) AS n FROM film')[0].n);
 await start('t4',range(680,6));
 await Promise.all([0,1].map(()=>runImportRun(on,{importKey:'t4'},{readMovie:async(_,tmdb)=>movie(tmdb),expiresAt:far})));
 const done=await importReport(on,{importKey:'t4'});
 assert.deepEqual([done.import.state,done.counts,Number(sql(f,'SELECT COUNT(*) AS n FROM film')[0].n)-films],['processed',{added:6},6]);
}

// ---- one step is bulk: a movie twice admits one Film, a refused settling batch is written item by item ----
{
 const f=world(),db=d1Standin(f),on={DB:db};
 await Store.createCollection(on,{id:'collection:b',name:'B'});
 const items=[{itemKey:'1',tmdbId:'900'},{itemKey:'2',tmdbId:'900'},{itemKey:'3',tmdbId:'10'},{itemKey:'4',filmId:'film:a'},{itemKey:'5',tmdbId:'901'}];
 await startImport(on,{importKey:'b1',collectionId:'collection:b',source,items});
 let refusals=1;
 const settling=new WeakSet();
 const flaky={DB:{...db,prepare:text=>{const prepared=db.prepare(text);if(!text.startsWith('UPDATE collection_import_item SET film_id'))return prepared;return {...prepared,bind:(...params)=>{const bound=prepared.bind(...params);settling.add(bound);return bound;}};},batch:async statements=>{
  // The first settling batch is refused as if a Film had moved under it: nothing of it is written.
  if(refusals&&statements.some(statement=>settling.has(statement))){refusals--;throw new Error('FOREIGN KEY constraint failed');}
  return db.batch(statements);
 }}};
 const step=await runImportStep(flaky,{importKey:'b1'},{readMovie:async(_,tmdb)=>movie(tmdb)});
 const done=await importReport(on,{importKey:'b1'});
 assert.deepEqual([refusals,step.settled,step.admissionAttempts,done.import.state,done.counts,done.newlyAdmittedFilms],[0,5,2,'processed',{added:3,already_member:2},2]);
 assert.equal(Number(sql(f,'SELECT COUNT(*) AS n FROM film')[0].n),5);
}

// ---- the movie documents of a step are read together; a twin of a taken movie waits for it, as one item after another ----
{
 const f=world(),db=d1Standin(f),on={DB:{...db,batch:db.batch,prepare:text=>db.prepare(text.replace('ORDER BY random()','ORDER BY item_key'))}};
 await Store.createCollection(on,{id:'collection:p',name:'P'});
 const run=async(importKey,items,readMovie)=>{
  await startImport(on,{importKey,collectionId:'collection:p',source,items});
  const step=await runImportStep(on,{importKey},{readMovie});
  return [step,Object.fromEntries((await importReport(on,{importKey})).items.map(item=>[item.itemKey,item.outcome+(item.reason?':'+item.reason:'')]))];
 };
 let flying=0,most=0;
 const [step]=await run('p1',Array.from({length:IMPORT_STEP_ADMISSIONS},(_,at)=>({itemKey:'i'+at,tmdbId:String(950+at)})),async(_,tmdb)=>{
  most=Math.max(most,++flying);await new Promise(resolve=>setTimeout(resolve,20));flying--;
  if(tmdb==='951')throw new Error('TMDB HTTP 429');
  return movie(tmdb);
 });
 assert.deepEqual([most,step.settled,step.admissionAttempts,step.pendingReasons],[IMPORT_STEP_ADMISSIONS,IMPORT_STEP_ADMISSIONS-1,IMPORT_STEP_ADMISSIONS,{i1:'source_unavailable'}]);
 const reads=[],read=async(_,tmdb)=>{reads.push(tmdb);return movie(tmdb);};
 // The wrong year after the right one is the Film admitted a moment before; the wrong year first stays unresolved and the right one admits.
 let [out,outcomes]=await run('p2',[{itemKey:'a',tmdbId:'960',year:1999},{itemKey:'b',tmdbId:'960',year:1980}],read);
 assert.deepEqual([outcomes,out.admissionAttempts,reads.length],[{a:'added',b:'already_member'},1,1]);
 reads.length=0;[out,outcomes]=await run('p3',[{itemKey:'a',tmdbId:'961',year:1980},{itemKey:'b',tmdbId:'961',year:1999}],read);
 assert.deepEqual([outcomes,out.admissionAttempts,reads.length],[{a:'unresolved:year_mismatch',b:'added'},2,2]);
}

// ---- the confirmation expiry during the reads: what the catalogue answered is already written, nothing read is admitted ----
{
 const f=world(),db=d1Standin(f),on={DB:db};
 await Store.createCollection(on,{id:'collection:e',name:'E'});
 await startImport(on,{importKey:'e1',collectionId:'collection:e',source,items:[{itemKey:'held',filmId:'film:a'},{itemKey:'new',tmdbId:'970'}]});
 const expiresAt=Date.now()+60000,RealDate=Date;let shift=0,step;
 globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealDate.now()+shift]));}static now(){return RealDate.now()+shift;}};
 try{step=await runImportRun(on,{importKey:'e1'},{expiresAt,readMovie:async(_,tmdb)=>{shift=7200000;return movie(tmdb);}});}finally{globalThis.Date=RealDate;}
 assert.deepEqual([step.stoppedBy,step.settled,(await importReport(on,{importKey:'e1'})).counts],['confirmation_expired',1,{added:1,pending:1}]);
}

// ---- one enrichment wake per run call, after the last write: on a full run, on an early stop and on a throw ----
{
 const f=world(),db=d1Standin(f),asks=[];
 let kicks=0;
 const films=()=>Number(sql(f,'SELECT COUNT(*) AS n FROM film')[0].n);
 globalThis.CatalogEnrichmentRunner={hasRunnable:async()=>{asks.push(films());return true;},kick:async()=>{kicks++;}};
 try{
  await Store.createCollection({DB:db},{id:'collection:w',name:'W'});
  const start=(importKey,from,n)=>startImport({DB:db},{importKey,collectionId:'collection:w',source,items:Array.from({length:n},(_,at)=>({itemKey:'i'+at,tmdbId:String(from+at)}))});
  const readMovie=async(_,tmdb)=>movie(tmdb),run=(importKey,env={DB:db},options={})=>runImportRun(env,{importKey},{readMovie,expiresAt:Date.now()+3600000,...options});
  const woke=async(call)=>{asks.length=0;kicks=0;const before=films();await call();return [asks.length,kicks,asks[0]===films(),films()-before];};
  // Seven admissions take two steps.
  await start('w1',700,7);
  assert.deepEqual(await woke(()=>run('w1')),[1,1,true,7]);
  await start('w2',710,4);
  assert.deepEqual(await woke(()=>run('w2',{DB:db},{queryBudget:IMPORT_ADMISSION_QUERIES+IMPORT_ITEM_QUERIES})),[1,1,true,1]);
  // The read of the second step fails after the first one admitted.
  await start('w3',720,7);
  let parents=0;
  const failing={...db,batch:db.batch,prepare:text=>{if(text.startsWith('SELECT import_key,source_key,state')&&++parents===2)throw new Error('lost');return db.prepare(text);}};
  assert.deepEqual(await woke(()=>assert.rejects(run('w3',{DB:failing}),/lost/)),[1,1,true,IMPORT_STEP_ADMISSIONS]);
  // Nothing written, nothing woken.
  assert.deepEqual(await woke(()=>run('w1')),[0,0,false,0]);
 }finally{delete globalThis.CatalogEnrichmentRunner;}
}

// ---- resumption, a closed admission marker, a merge between read and write, and the D1 bounds ----
{
 const f=world({admission:false}),db=d1Standin(f),on={DB:db};
 await Store.createCollection(on,{id:'collection:r',name:'R'});
 await startImport(on,{importKey:'r1',collectionId:'collection:r',source,items:[{itemKey:'n',tmdbId:'300'},{itemKey:'o',filmId:'film:a'}]});
 const step=await runImportStep(on,{importKey:'r1'},{readMovie:async(_,tmdb)=>movie(tmdb)});
 assert.equal(step.stoppedBy,'letterboxd_admission_closed');
 assert.equal(Number((await importReport(on,{importKey:'r1'})).counts.pending)>=1,true);
 const halted=await runImportRun(on,{importKey:'r1'},{readMovie:async(_,tmdb)=>movie(tmdb),expiresAt:Date.now()+3600000});
 assert.deepEqual([halted.stoppedBy,halted.steps],['letterboxd_admission_closed',1]);
 // The Film or the collection moves between the read and the batch: a typed refusal, not a raw database error.
 const moving={DB:{...db,prepare:db.prepare,batch:async statements=>{exec(f,"PRAGMA foreign_keys=OFF;DELETE FROM film WHERE id='film:b';");return db.batch(statements);}}};
 await assert.rejects(Store.addManual(moving,{collectionId:'collection:r',filmId:'film:b',origin:'site'}),error=>error.code==='collection_write_conflict');
 // 2000 long items: every bound value stays under D1's 2,000,000 bytes.
 let largest=0;
 const measured={DB:{...db,batch:db.batch,prepare:text=>{const prepared=db.prepare(text);return {...prepared,bind:(...params)=>{for(const param of params)largest=Math.max(largest,Buffer.byteLength(String(param)));return prepared.bind(...params);}};}}};
 const long=Array.from({length:Store.IMPORT_ITEM_MAX},(_,at)=>({itemKey:String(at).padStart(200,'k'),title:'Ж'.repeat(500),externalScheme:'imdb',externalValue:'t'.repeat(200)}));
 const opened=await startImport(measured,{importKey:'big',collectionId:'collection:r',source,items:long});
 assert.equal(opened.changed,true);
 assert.ok(largest>0&&largest<2000000,'largest bound value '+largest);
 assert.equal(Number(sql(f,"SELECT COUNT(*) AS n FROM collection_import_item WHERE import_key='big'")[0].n),Store.IMPORT_ITEM_MAX);
 // Exclusions past the bound are refused, never cut.
 exec(f,`PRAGMA foreign_keys=OFF;WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${Store.MEMBERSHIP_ROW_MAX+1}) INSERT INTO collection_global_exclusion (film_id,origin,excluded_at) SELECT 'film:x'||i,'site','${T}' FROM n;`);
 await assert.rejects(Store.readExclusions(on),error=>error.code==='collections_too_large');
}
// ---- the owner's exclusions refuse an import and a match (ADR 0321, amendment 2027-01-01); a Film the catalogue already holds is still added ----
{
 const f=world(),db=d1Standin(f),on={DB:db},reads=[],readMovie=async(_,tmdb)=>{reads.push(tmdb);return movie(tmdb);};
 const row=(tmdb,state)=>`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_${tmdb}','${tmdb}','movie','tmdb:${tmdb}',1,'${state}','{}');`;
 // 24970 is on the owner's list and held by film:d; 700 has a superseded admission row.
 exec(f,film('d','24970',2003)+row('700','superseded')+row('701','current'));
 await Store.createCollection(on,{id:'collection:x',name:'X'});
 await startImport(on,{importKey:'x1',collectionId:'collection:x',source,items:[{itemKey:'1',tmdbId:'450202'},{itemKey:'2',tmdbId:'700'},{itemKey:'3',tmdbId:'24970'},{itemKey:'4',tmdbId:'701'}]});
 await runImportRun(on,{importKey:'x1'},{readMovie,expiresAt:Date.now()+3600000});
 const done=await importReport(on,{importKey:'x1'});
 assert.deepEqual(done.items.map(item=>[item.outcome,item.reason]),[['refused','policy_excluded'],['refused','policy_excluded'],['added',null],['added',null]]);
 assert.deepEqual(reads,['701'],'an excluded movie is not even read');
 for(const itemKey of ['1','2']){
  const matched=await matchImportItem(on,{importKey:'x1',itemKey,tmdbId:itemKey==='1'?'700':'450202'},{readMovie});
  assert.deepEqual([matched.changed,matched.outcome,matched.reason],[false,'refused','policy_excluded']);
 }
 assert.equal(Number(sql(f,"SELECT COUNT(*) AS n FROM film_external_id WHERE scheme='tmdb' AND value IN ('450202','700')")[0].n),0);
}
console.log('collections-api: ok');
