// ADR 0186 (AIR-569): the Worker's DORMANT integration of the Watchlist authority. The real src/worker.js and the real repository run in a vm over a sqlite D1 stand-in with the real migration
// chain and a recording R2 stand-in; the unrelated collaborators of beginSync are recorders. Nothing here calls a production database, bucket, Cloudflare or Letterboxd.
// The point of the file: with the tables absent, the marker `epg`, or no binding, the Worker does exactly what it did before (the EPG run fetches Letterboxd and keeps its scan); only a `d1`
// marker replaces the fetch by one read of the last complete snapshot, with no Letterboxd HTTP and no scan, retention, removal hand-over or watchlist Event in the EPG run.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as CatalogReader from '../src/canonical-catalog-reader.js';
import * as Coverage from '../src/watchlist-discovery-coverage.js';
import * as Cache from '../src/metadata-cache.js';
import {PROGRAMME_ACTOR_LIMIT} from '../src/film-person-authority.js';
import {resolveExistingRetentionFilm} from '../src/canonical-rated-admission-producer.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-watchlist-worker-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const chain=upTo=>names.filter(name=>name<=upTo).map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const base=path.join(root,'base.sqlite');sqlite(base,chain('0031_watchlist_authority.sql'));
const legacyBase=path.join(root,'legacy.sqlite');sqlite(legacyBase,chain('0030_epg_checkpoint_authority.sql'));
// An hour before the run, so the snapshot never ages past the 24 h staleness bound on the day the test runs (a fixed date went stale on 22 Nov 2026 10:00 UTC)
const T=new Date(Math.floor(Date.now()/1000)*1000-3600000).toISOString();
const DOCS="INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('mode','{\"schemaVersion\":1,\"mode\":\"external\",\"target\":null,\"epoch\":0,\"drain\":null}',1,'"+T+"');INSERT INTO epg_orchestration_document (key,body,revision,updated_at) VALUES ('lease','{\"holder\":\"h1\",\"kind\":\"executor\",\"modeRevision\":1,\"released\":false,\"expiresAt\":\"2099-01-01T00:00:00.000Z\"}',1,'"+T+"');";
let copies=0;
const database=(marker,{from=base}={})=>{const file=path.join(root,'db-'+(copies++)+'.sqlite');fs.copyFileSync(from,file);sqlite(file,DOCS+marker);return {file,db:d1Standin(file)};};
const D1="UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";

const records=new Map();let puts=[],fetches=[];
const bucket={
 get:async key=>records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null,
 put:async(key,value)=>{puts.push(key);records.set(key,JSON.parse(value));return {etag:'e'};},
 delete:async key=>{puts.push('delete:'+key);records.delete(key);},
 list:async()=>({objects:[],truncated:false}),
};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,WeakMap,JSON,TextEncoder,TextDecoder,Uint8Array,atob,encodeURIComponent,decodeURIComponent,crypto:webcrypto,console:{...console,log:()=>{}},setTimeout});
vm.runInContext("globalThis.MetadataCache={loadMetadataWorkingSet:async()=>({records:{}}),mergeWatchlistFilm:(film,cached)=>({...film,...(cached||{})}),metadataPending:()=>globalThis.__pending===true};",context);
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);vm.runInContext(fs.readFileSync('src/sources.js','utf8'),context);
vm.runInContext(scoped('src/epg-checkpoint-d1.js','EpgCheckpointD1'),context);
vm.runInContext(scoped('src/domain/orchestration-policy.js','OrchestrationPolicy'),context);
vm.runInContext(scoped('src/published-epg.js','PublishedEpg'),context);vm.runInContext(scoped('src/domain/watchlist-composition.js','WatchlistComposition'),context);vm.runInContext(scoped('src/watchlist-d1.js','WatchlistD1'),context);
vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),context);
vm.runInContext(fs.readFileSync('src/epg-orchestration.js','utf8'),context);
const run=code=>vm.runInContext(code,context);
const stubs=(fail=null)=>{
 context.getHTML=async url=>{fetches.push(url);if(fail)throw new Error(fail);return '<html></html>';};
 context.parseWatchlist=()=>({total:2,films:[{id:'film-a',title:'A'},{id:'film-b',title:'B'}],next:null});
 context.sourceConfig=()=>({watchlist:'https://letterboxd.example/u/watchlist/',letterboxdUsername:'u'});
 context.requirePausePresence=async()=>false;context.sealedPublishAvailable=async()=>false;context.ratingsGate=async()=>({active:false});
};
const reset=()=>{records.clear();puts=[];fetches=[];stubs();context.__pending=false;};
const step=(extra={})=>({epgStep:{holder:'h1',modeRevision:1},epgFence:{revision:1},...extra});
const plain=value=>JSON.parse(JSON.stringify(value));
const code=promise=>promise.then(()=>null,error=>error.code||String(error.message));
const film=(i,extra={})=>({id:'lb'+i,title:'Film '+i,year:2000+i,url:'https://letterboxd.com/film/f'+i+'/',...extra});
const seed=async(made,films,at=Date.parse(T))=>{const out=await Watchlist.publishSnapshot(made.db,films,{scanId:'seed',observedAt:new Date(at).toISOString(),completedAt:new Date(at).toISOString()},{now:at});assert.equal(out.ok,true,JSON.stringify(out));return out;};

// ===== 1. default: inert =====
{
 for(const [label,marker,from] of [['tables absent (schema 30)','',legacyBase],['marker epg','',base]]){
  const made=database(marker,{from});const env={DB:made.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
  const started=await run('beginSync')(step(env));
  assert.deepEqual(fetches.length>0,true,label+': the EPG run fetches Letterboxd exactly as before');
  assert.equal(started.watchlistCount,2);
  assert.equal(records.get('sync.json').watchlistSnapshot,undefined,label+': the run carries no snapshot pin');
  assert.ok(puts.includes('watchlist-ingest.json'),label+': the ingest success is still recorded');
  assert.equal(await run('composeWatchlistRead')(env,{updatedAt:T,films:[{id:'x'}]},null).then(doc=>doc.films[0].id),'x',label+': readers see the generation document, unchanged');
  assert.equal(await run('epgSnapshotPin')(env),null);
 }
 // no D1 binding at all (every older test harness): legacy, never a refusal
 reset();const env={BUCKET:bucket};assert.equal(await run('epgSnapshotPin')(env),null);
 assert.equal(await run('composeWatchlistRead')(env,{films:[]},null).then(doc=>doc.films.length),0);
}

// ===== 2. d1: one read of the last complete snapshot, no Letterboxd =====
{
 const made=database(D1);const env={DB:made.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 await seed(made,[film(5),film(1),film(3)]);
 const started=await run('beginSync')(step(env));
 assert.deepEqual(fetches,[],'no Letterboxd HTTP in the active branch');
 assert.equal(started.watchlistCount,3);assert.equal(started.pages,0);
 const stored=records.get('sync.json');
 assert.deepEqual(plain(stored.watchlist.map(item=>item.id)),['lb5','lb1','lb3'],'the Letterboxd list order');
 assert.equal(stored.watchlistSnapshot.version,1);assert.equal(typeof stored.watchlistSnapshot.snapshotId,'string');assert.equal(stored.watchlistSnapshot.lastSuccessAt,T);
 assert.equal(stored.watchlistSnapshot.listSha256.length,64);assert.equal(stored.watchlistSnapshot.warning,undefined);
 assert.equal(stored.watchlistObservedAt,T);
 assert.ok(!puts.includes('watchlist-ingest.json'),'the ingest status is not a Letterboxd success when nothing was fetched');
 // the run is self-contained: a commit after the read changes the NEXT run only
 const pinned=stored.watchlist.length;
 // a snapshot of any age is read (no hard TTL), with the warning above 24 hours
 const old=database(D1);const oldEnv={DB:old.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 await seed(old,[film(1),film(2)],Date.parse(T)-30*3600000);
 await run('beginSync')(step(oldEnv));
 assert.deepEqual(fetches,[]);assert.equal(records.get('sync.json').watchlistSnapshot.warning,'watchlist_stale');assert.equal(records.get('sync.json').watchlist.length,2);
 assert.equal(pinned,3);
}

// ===== 2b. review: the pinned run never fetches Letterboxd, not even in the metadata stage =====
{
 const made=database(D1);const env={DB:made.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 await seed(made,[film(1),film(2)]);
 context.__pending=true;stubs('Letterboxd HTTP 503');
 const started=await run('beginSync')(step(env));
 assert.deepEqual(fetches,[],'a failing Letterboxd is never reached');
 assert.equal(started.stage,'epg','members with a not-fresh cache do not send the pinned run to the metadata stage');
 assert.equal(started.remaining,0);assert.deepEqual(plain(records.get('sync.json').pending),[]);assert.equal(records.get('sync.json').watchlist.length,2);
 // AIR-820: an unpinned run starts at `epg` too, whatever the cache would call pending
 const legacy=database('');const legacyEnv={DB:legacy.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();context.__pending=true;stubs();
 const old=await run('beginSync')(step(legacyEnv));
 assert.equal(old.stage,'epg');assert.equal(old.remaining,0);assert.ok(fetches.length>0);
 context.__pending=false;
}

// ===== 2c. review: the prediction queue takes the CURRENT snapshot membership =====
{
 const made=database(D1);const env={DB:made.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 const source={runId:'r1',updatedAt:T,films:[{id:'lb1',title:'One',tmdbId:'1',shows:[{start:1,end:2}]},{id:'lb2',title:'Two',tmdbId:'2',shows:[]},{id:'lb3',title:'Three',tmdbId:'3',shows:[{start:3,end:4}]}]};
 // marker epg: null, the generation membership stays (the caller keeps its own source)
 const epg=database('');
 assert.equal(await run('watchlistQueueMembership')({DB:epg.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},source),null);
 // marker d1: a 1-for-1 replacement between two EPG runs (lb2 out, lb9 in) changes the queue's membership at once
 await seed(made,[film(1),film(9),film(3)]);
 const before=plain(records.size);
 const membership=await run('watchlistQueueMembership')(env,source);
 assert.deepEqual(plain(membership.films.map(item=>item.id)),['lb1','lb9','lb3'],'membership from the snapshot');
 assert.equal(membership.films[0].shows.length,1,'show facts come from the pinned generation record');assert.equal(membership.films[0].tmdbId,'1');
 assert.equal(membership.films.length,3);assert.deepEqual(plain(puts),[],'reading the membership writes nothing and starts no Discovery or EPG writer');
 assert.equal(plain(records.size),before);
 // held: refused like every reader
 const held=database("UPDATE watchlist_authority SET mode='d1',generation=2,writes='held' WHERE id=1;");
 assert.equal(await code(run('watchlistQueueMembership')({DB:held.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},source)),'watchlist_writes_held');
}

// ===== 3. d1 refusals are D1 faults, never an ingest failure, never Letterboxd, never the EPG generation =====
{
 const none=database(D1);const env={DB:none.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 assert.equal(await code(run('beginSync')(step(env))),'watchlist_snapshot_absent');
 assert.deepEqual(fetches,[]);assert.ok(!puts.includes('watchlist-ingest.json')&&!puts.includes('sync.json'),'no ingest failure and no run');
 const held=database("UPDATE watchlist_authority SET mode='d1',generation=2,writes='held' WHERE id=1;");reset();
 assert.equal(await code(run('beginSync')(step({DB:held.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'}))),'watchlist_writes_held');assert.deepEqual(fetches,[]);
 const closed=database("UPDATE schema_contract SET version=31 WHERE id=1;DROP TRIGGER watchlist_cas_required;DELETE FROM watchlist_cas;");reset();
 assert.equal(await code(run('beginSync')(step({DB:closed.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'}))),'watchlist_authority_closed');assert.deepEqual(fetches,[]);
 // a corrupt snapshot is unavailable, not served
 const bad=database(D1);const badEnv={DB:bad.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();await seed(bad,[film(1),film(2)]);
 sqlite(bad.file,"DROP TRIGGER watchlist_member_immutable;UPDATE watchlist_member SET title='tampered' WHERE ordinal=0");
 assert.equal(await code(run('beginSync')(step(badEnv))),'watchlist_unavailable');assert.deepEqual(fetches,[]);
}

// ===== 4. the reader seam =====
{
 const made=database(D1);const env={DB:made.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 await seed(made,[film(2),film(9),film(1)]);
 const generation={updatedAt:T,films:[{id:'lb1',title:'Film 1',shows:[{start:1,end:2}]},{id:'lb2',title:'Film 2',shows:[]},{id:'lb3',title:'Film 3',shows:[{start:3,end:4}]}]};
 const programme={films:generation.films,catalogFilms:[{id:'tmdb_90',tmdbId:90,shows:[{start:5,end:6}]}]};
 // The verified canonical identity source (Film/Person reader in d1 mode); a record may carry `identityBlocked`.
 let metaRecords={lb9:{tmdbId:90}},metaMode='d1',stillCalls=0;
 context.CanonicalCatalogReader={catalogReaderGate:async()=>({mode:metaMode}),catalogMetadataFromD1:async()=>metaRecords,catalogMemberProjectionsFromD1:async(_env,lids)=>new Map(lids.map(lid=>[lid,metaRecords?.[lid]?.tmdbId!=null&&metaRecords[lid].identityBlocked!==true?{state:'found',tmdbId:String(metaRecords[lid].tmdbId),film:{}}:{state:'no_claim'}])),catalogReaderStill:async()=>{stillCalls++;}};
 records.set('metadata.json',{lb9:{tmdbId:90}});
 const doc=await run('composeWatchlistRead')(env,generation,programme);
 assert.deepEqual(plain(doc.films.map(item=>item.id)),['lb2','lb9','lb1'],'membership and order from the snapshot');
 assert.equal(doc.films[1].shows.length,1,'a new film with a read identity and a stored confirmed show joins at once');
 assert.deepEqual(plain(doc.removed.map(item=>item.id)),['lb3'],'a removal is membership-only');
 assert.equal(doc.snapshot.version,1);assert.deepEqual(plain(puts),[],'a read composes and writes nothing');
 assert.equal(stillCalls>0,true,'the identity read is fenced by the Film/Person reader\'s own check');
 // P1: a Letterboxd claim in conflict (`identityBlocked`) is not an identity; it never attaches another Film\'s shows
 metaRecords={lb9:{tmdbId:90,identityBlocked:true}};
 const blocked=await run('composeWatchlistRead')(env,generation,programme);
 assert.deepEqual(plain(blocked.films[1].shows),[],'a blocked claim attaches no shows');assert.equal(blocked.films[1].scheduleKnown,false);
 // P1: a non-d1 Film/Person mode serves unverified metadata.json: never an identity
 metaRecords={lb9:{tmdbId:90}};metaMode='r2';
 assert.deepEqual(plain((await run('composeWatchlistRead')(env,generation,programme)).films[1].shows),[],'an unverified cache record is no identity evidence');
 metaMode='d1';
 // the programme composition compares membership, not length (1-for-1)
 const report={runId:'r1',updatedAt:T,films:generation.films,watchlistCount:3};
 const merged=run('programmeWithWatchlist')(structuredClone(report),doc);
 assert.deepEqual(plain(merged.films.map(item=>item.id)),['lb2','lb9','lb1']);
 const legacyMerged=run('programmeWithWatchlist')(structuredClone(report),{updatedAt:T,films:[{id:'zzz',title:'z'}]});
 assert.deepEqual(plain(legacyMerged.films.map(item=>item.id)),['lb1','lb2','lb3'],'an uncomposed document keeps today\'s equal-length rule');
 // refusals: held, closed and absent never fall back to the EPG generation
 const held=database("UPDATE watchlist_authority SET mode='d1',generation=2,writes='held' WHERE id=1;");
 const e1=await run('composeWatchlistRead')({DB:held.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},generation,programme).then(()=>null,error=>error);
 assert.equal(e1.code,'watchlist_writes_held');assert.equal(e1.watchlistAuthority,true);assert.notEqual(e1.temporary,true,'a held authority is structural: it never degrades into a mirror (review P1)');
 // the SAME database moves between requests: there is no cache, the next request sees the new state (review P1, no per-state database objects)
 const same=database('');const sameEnv={DB:same.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 assert.equal((await run('composeWatchlistRead')(sameEnv,generation,programme)).films.length,3,'marker epg: the generation document');
 sqlite(same.file,D1);await seed(same,[film(2),film(9),film(1)]);
 assert.deepEqual(plain((await run('composeWatchlistRead')(sameEnv,generation,programme)).films.map(item=>item.id)),['lb2','lb9','lb1'],'epg -> d1 on the same binding is seen at once, never the legacy list');
 sqlite(same.file,"UPDATE watchlist_authority SET writes='held',generation=2");
 assert.equal(await code(run('composeWatchlistRead')(sameEnv,generation,programme)),'watchlist_writes_held','d1/open -> d1/held on the same binding is refused at once');
 // a marker move AFTER the composition and before the answer is caught by the route's final fence
 sqlite(same.file,"UPDATE watchlist_authority SET writes='open',generation=3");
 const box={};await run('composeWatchlistRead')(sameEnv,generation,programme,box);
 await run('watchlistStill')(sameEnv,box);
 sqlite(same.file,"UPDATE watchlist_authority SET writes='held',generation=4");
 assert.equal(await code(run('watchlistStill')(sameEnv,box)),'watchlist_authority_moved','a hold between the read and the response is never answered');
 sqlite(same.file,"UPDATE watchlist_authority SET writes='open',generation=5");
 assert.equal(await code(run('watchlistStill')(sameEnv,box)),'watchlist_authority_moved','a new generation is a move too');
 const legacyBox={};const legacyEnv={DB:database('').db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 await run('composeWatchlistRead')(legacyEnv,generation,programme,legacyBox);
 sqlite(legacyEnv.DB&&path.join(root,'db-'+(copies-1)+'.sqlite'),D1);
 assert.equal(await code(run('watchlistStill')(legacyEnv,legacyBox)),'watchlist_authority_moved','an epg -> d1 switch between the read and the response is never answered from the EPG list');
 // a storage error of the marker read is a retryable fault, a contradiction is not
 const failing=database(D1);const flaky=d1Standin(failing.file,{onQuery:async()=>{throw new Error('D1 DB is overloaded');}});
 const transient=await run('composeWatchlistRead')({DB:flaky,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},generation,programme).then(()=>null,error=>error);
 assert.equal(transient.code,'watchlist_unavailable');
 const stillBox={};await run('composeWatchlistRead')(sameEnv,generation,programme,stillBox);
 const stillFlaky=d1Standin(same.file,{onQuery:async()=>{throw new Error('D1 DB is overloaded');}});
 const stillFault=await run('watchlistStill')({DB:stillFlaky,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},stillBox).then(()=>null,error=>error);
 assert.equal(stillFault.code,'watchlist_unavailable','a D1 fault on the closing fence is not a generation move');
 const none=database(D1);
 assert.equal(await code(run('composeWatchlistRead')({DB:none.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},generation,programme)),'watchlist_snapshot_absent');
}

// ===== 4b. review 2: the root-mirror fallback asks the CURRENT authority =====
{
 const made=database('');const env={DB:made.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 const mayWrite=runPin=>run('epgMayWriteWatchlistRoot')(env,runPin);
 assert.equal(await mayWrite({}),true,'marker epg: today\'s fallback is unchanged');
 assert.equal(await mayWrite({watchlistSnapshot:{version:1}}),false,'a pinned run never writes the root');
 // an OLD run (started with the marker epg, no pin) survives epg -> d1 on the same binding: it must stop writing
 sqlite(made.file,D1);
 assert.equal(await mayWrite({}),false,'epg -> d1 while the run is in flight: the unpinned run is fenced by the current authority');
 const flaky=d1Standin(made.file,{onQuery:async()=>{throw new Error('D1 DB is overloaded');}});
 assert.equal(await run('epgMayWriteWatchlistRoot')({DB:flaky,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{}),false,'an unreadable marker fails closed');
 const legacy=path.join(root,'legacy-fence.sqlite');fs.copyFileSync(legacyBase,legacy);
 assert.equal(await run('epgMayWriteWatchlistRoot')({DB:d1Standin(legacy),BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{}),true,'tables absent: unchanged');
}

// ===== 5. the EPG commit tail does not own the scan or the watchlist Event when pinned =====
{
 const calls=[];
 context.LetterboxdFacts={applyWatchlistScan:async()=>{calls.push('scan');}};
 const pinnedRun={runId:'r',watchlistObservedAt:T,watchlistSnapshot:{version:1}};
 const report={films:[{id:'a'}],watchlistCount:1};
 assert.equal(await run('persistScan')({},pinnedRun,report),'ok');
 assert.equal(pinnedRun.scanOutcome,'skipped_snapshot_pinned');assert.deepEqual(calls,[],'no scan facts, retention or removal hand-over from the EPG');
 const legacyRun={runId:'r2',watchlistObservedAt:T};
 context.CanonicalRatedAdmission={ratedAdmissionWriterOpen:async()=>false};
 await run('persistScan')({},legacyRun,report);
 assert.deepEqual(calls,['scan'],'an unpinned run (legacy or an EPG run in flight across a cutover) keeps today\'s tail');
 assert.equal(legacyRun.scanOutcome,'facts_only');
}
// ===== 9. AIR-697 / ADR 0244: a pinned run scans with canonical identity, titles and facts; `metadata_cache` is not read =====
{
 const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
 const made=database(D1+OPEN);const env={DB:made.db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};reset();
 const member=(lid,title,year)=>({id:lid,title,...(year?{year}:{}),url:'https://letterboxd.com/film/'+lid+'/'});
 await seed(made,[member('new1','Anything but Ghosts',2027),member('old1','Cached Film',2000),member('bad1','Disputed Film',2001),member('none1','Unclaimed Film',2002),member('tv1','A Series',2016),member('ret1','Retired Movie',1997)]);
 const filmRow=(id,original)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',1,NULL,'${original}','${T}');`;
 const claim=(id,scheme,value,trusted=1,conflicting=0)=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${id}','${scheme}','${value}',${trusted},${conflicting},NULL);`;
 const meta=(id,year,runtime)=>`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES ('${id}',1,${year},${runtime},'Синопсис','https://image.example/p.jpg',NULL,'["Драма"]',1,'{}',NULL,NULL,'${T}');`;
 sqlite(made.file,filmRow('film:tmdb:1540936','Anything but Ghosts')+claim('film:tmdb:1540936','letterboxd','new1')+claim('film:tmdb:1540936','tmdb','1540936')+meta('film:tmdb:1540936',2027,100)
  +`INSERT INTO film_alias VALUES ('film:tmdb:1540936','title','Кто угодно, только не призраки',NULL);INSERT INTO film_alias VALUES ('film:tmdb:1540936','letterboxd_short_code','XoYm',NULL);`
  +`INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('film:tmdb:1540936','tmdb','Что угодно, кроме призраков','1','{}','r','${T}','${T}');`
  +filmRow('film:tmdb:10','Cached Film')+claim('film:tmdb:10','letterboxd','old1')+claim('film:tmdb:10','tmdb','10')+meta('film:tmdb:10',2000,'NULL')
  +filmRow('film:tmdb:11','Disputed Film')+claim('film:tmdb:11','letterboxd','bad1',0,1)+claim('film:tmdb:11','tmdb','11')
  +filmRow('film:tmdb_tv:61859','A Series')+claim('film:tmdb_tv:61859','letterboxd','tv1')+claim('film:tmdb_tv:61859','tmdb_tv','61859')
  // the production shape of a retired movie id: the movie claim is untrusted, the TV claim is the identity, and the frozen cache still holds the dead number
  +filmRow('film:ret1','Retired Movie')+claim('film:ret1','letterboxd','ret1')+claim('film:ret1','tmdb','17266',0)+claim('film:ret1','tmdb_tv','9687')
  +`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,input_sha256,supersedes_seq,payload_json,recorded_at) VALUES ('r1','film:ret1','retire','ret1','17266','9687','{}','{"by":"owner","at":"2026-10-30","source":"test"}','r2_import','${'a'.repeat(64)}',NULL,'{}','${T}');`);
 const stubbed={FilmPersonAuthority:context.FilmPersonAuthority,CanonicalReadModel:context.CanonicalReadModel,MetadataCache:context.MetadataCache,CanonicalCatalogReader:context.CanonicalCatalogReader,WatchlistDiscoveryCoverage:context.WatchlistDiscoveryCoverage};
 // the pinned run does not read the cache at all: any call fails the run
 context.MetadataCache=new Proxy({},{get:(_target,name)=>()=>assert.fail('a pinned run reached MetadataCache.'+String(name))});
 context.CanonicalReadModel={displayTitles:async(_env,ids)=>({titles:new Map(ids.filter(id=>id==='film:tmdb:10'||id==='film:ret1').map(id=>[id,id==='film:ret1'?{value:'Одиссея (сериал)',tier:'owner'}:{value:'Кэшированный фильм',tier:'reviewed'}]))})};
 // canonical credits: a realistic large cast for one member; every other has none
 const person=(role,i)=>({id:role+'/'+i,name:'Имя Фамилия '+i,original:'Name Surname '+i,holder:'p'+i});
 const people=(role,count)=>Array.from({length:count},(_,i)=>person(role,i));
 context.FilmPersonAuthority={PROGRAMME_ACTOR_LIMIT};
 const castStub=async(_env,films)=>({cast:new Map(films.map(item=>[item.id,item.id==='new1'?{directors:people('director',1),actors:people('actor',200)}:item.id==='old1'?{directors:people('director',1),actors:people('actor',3)}:{creditsUnavailable:true}]))});
 context.CanonicalCatalogReader={...CatalogReader,catalogEmbeddedCast:castStub};context.WatchlistDiscoveryCoverage=Coverage;
 vm.runInContext(fs.readFileSync('src/domain/scored-resolution.js','utf8'),context);
 await run('beginSync')(step(env));
 const list=plain(records.get('sync.json').watchlist),by=Object.fromEntries(list.map(item=>[item.id,item]));
 assert.equal(by.new1.tmdbId,'1540936');assert.equal(by.new1.original,'Anything but Ghosts');assert.equal(by.new1.runtime,100);assert.equal(by.new1.year,2027);assert.equal(by.new1.synopsis,'Синопсис');
 assert.deepEqual(by.new1.genres,['Драма']);assert.equal(by.new1.url,'https://letterboxd.com/film/new1/','the Letterboxd url stays the member\'s');
 assert.deepEqual(by.new1.aliases,['Anything but Ghosts','Кто угодно, только не призраки','Что угодно, кроме призраков']);
 assert.deepEqual(by.new1.directors,people('director',1),'canonical credits');assert.deepEqual(by.new1.actors,people('actor',PROGRAMME_ACTOR_LIMIT),'a large cast is cut to the programme limit');
 assert.ok(JSON.stringify(by.new1).length<4000,'one record stays small for the 256 KiB prediction manifest');
 assert.deepEqual(by.old1.actors,people('actor',3));assert.deepEqual(by.old1.directors,people('director',1));assert.equal(by.tv1.actors,undefined);
 assert.deepEqual(by.new1.tmdbLink,{status:'resolved',link:{type:'movie',id:'1540936'}});
 // canonical identity, title and facts only
 assert.equal(by.old1.tmdbId,'10');assert.deepEqual(by.old1.tmdbLink,{status:'resolved',link:{type:'movie',id:'10'}});
 assert.equal(by.old1.runtime,undefined,'no canonical runtime: nothing fills it');assert.equal(by.old1.synopsis,'Синопсис');assert.equal(by.old1.peopleVersion,1);assert.equal(by.old1.rating,undefined);
 assert.equal(by.old1.title,'Кэшированный фильм');assert.equal(by.old1.titleRu,'Кэшированный фильм');assert.equal(by.old1.canonicalTitle,true);assert.ok(by.old1.aliases.includes('Cached Film'));
 assert.equal(by.ret1.tmdbId,undefined,'a retired movie id is not an identity');assert.equal(by.ret1.tmdbTv,'9687');assert.deepEqual(by.ret1.tmdbLink,{status:'resolved',link:{type:'tv',id:'9687'}});
 assert.equal(by.tv1.tmdbTv,'61859');
 // an owner-retired movie row beside a trusted TV claim is not a conflict: the Film keeps its canonical title and facts
 assert.equal(by.ret1.title,'Одиссея (сериал)');assert.equal(by.ret1.titleAuthority,'owner');assert.ok(by.ret1.aliases.includes('Retired Movie'));
 assert.equal(by.bad1.runtime,undefined,'a blocked member gets no canonical fact');assert.deepEqual(by.bad1.aliases,['Disputed Film']);assert.equal(by.bad1.tmdbLink,undefined);
 // the publication's localization leaves a canonical title and canonical credit names alone
 assert.match(fs.readFileSync('src/worker.js','utf8'),/localizeFilmTitles\(run\.watchlist\.filter\(film=>!film\.canonicalTitle\)/,'no Wikidata label replaces a canonical title');
 const localized=structuredClone(records.get('sync.json').watchlist);
 run('applyEpgLocalization')(localized,{'director/0':{name:'Другой'}});
 assert.equal(localized.find(item=>item.id==='new1').directors[0].name,'Имя Фамилия 0');assert.equal(localized.find(item=>item.id==='old1').title,'Кэшированный фильм');
 assert.equal(by.bad1.tmdbId,undefined,'a conflicting claim gives no identity');
 assert.equal(by.tv1.tmdbId,undefined,'a TV number is never a movie id');
 assert.deepEqual(by.none1.aliases,['Unclaimed Film'],'a member nothing describes is still searched by its own title');
 // the scan of the same run indexes them: a showing on day 3 is matched by the Russian title
 const at=ms=>new Date(ms).toISOString().replace(/[-:T]/g,'').slice(0,14)+' +0000';
 const start=Date.now()+48*3600000;
 const programme=(title,offset)=>`<programme start="${at(start+offset)}" stop="${at(start+offset+100*60000)}" channel="c1"><title>${title}</title></programme>`;
 const xml='<tv><channel id="c1"><display-name>One</display-name></channel>'+programme('Что угодно, кроме призраков (2027)',0)+programme('Unclaimed Film (2002)',3*3600000)+'</tv>';
 const scanned=await run('scanEPG')(new Response(xml).body,records.get('sync.json').watchlist,Date.now());
 assert.deepEqual(plain(scanned.films.map(item=>item.id).sort()),['new1','none1']);
 // a cast the reader refuses leaves the members without credits and the run still starts
 reset();await seed(made,[member('old1','Cached Film',2000)],Date.parse(T));
 context.CanonicalCatalogReader={...CatalogReader,catalogEmbeddedCast:async()=>{throw Object.assign(new Error('canonical_read_unavailable'),{code:'canonical_read_unavailable'});}};
 const pauses=[],timer=context.setTimeout;context.setTimeout=(done,ms)=>{pauses.push(ms);done();};
 await run('beginSync')(step(env));
 assert.equal(records.get('sync.json').watchlist[0].actors,undefined);
 assert.deepEqual(pauses,[5000,12000],'two bounded retries, each pause past the D1 window');
 // the cast of many members is read in batches: a D1 overload window costs a retry, not the credits, and a batch that stays refused costs only its own members
 const many=Array.from({length:250},(_,i)=>({id:'m'+i}));
 const overloaded=()=>Object.assign(new Error('canonical_read_unavailable'),{code:'canonical_read_unavailable',cause:new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.')});
 for(const [label,refuses,missing] of [['transient',(_batch,call)=>call===2,[]],['one batch stays refused',batch=>batch.some(item=>item.id==='m100'),many.slice(100,200).map(item=>item.id)]]){
  let calls=0;const sizes=[],films=structuredClone(many),lines=[],log=context.console;
  context.console={...console,log:line=>lines.push(JSON.parse(line))};
  context.CanonicalCatalogReader={...CatalogReader,catalogEmbeddedCast:async(_env,batch)=>{sizes.push(batch.length);if(refuses(batch,++calls))throw overloaded();return {cast:new Map(batch.map(item=>[item.id,{directors:people('director',1),actors:people('actor',1)}]))};}};
  await run('epgMemberCredits')(env,films);
  context.console=log;
  assert.deepEqual(sizes.slice(0,3),[100,100,50],label);
  assert.deepEqual(films.filter(item=>!item.actors).map(item=>item.id),missing,label);
  assert.equal(lines[0].class,'d1_overloaded',label);assert.equal(lines[0].films,100,label);
 }
 context.setTimeout=timer;
 // removals and rated-admission retention: the identity is the canonical one, never a stored copy's
 const tmdb=await run('letterboxdTmdbOf')(env,['new1','old1','bad1','none1','tv1','ret1']);
 assert.deepEqual(plain([...tmdb]),[['new1','1540936'],['old1','10'],['bad1',null],['none1',null],['tv1',null],['ret1',null]]);
 // without the dead movie number the same Film is still found by its Letterboxd claim, as it was with it
 for(const tmdbId of [undefined,'17266'])assert.equal(await resolveExistingRetentionFilm(env,{lid:'ret1',tmdbId}),'film:ret1');
 // Watchlist Event labels: canonical title and movie id; a member with no proven Film keeps the snapshot's own title
 const described=plain(await run('describeWatchlistChanges')(env,{added:[member('old1','Cached Film',2000),member('none1','Unclaimed Film',2002)],removed:[member('ret1','Retired Movie')]}));
 assert.deepEqual(described.added,[{id:'old1',title:'Кэшированный фильм',year:2000,tmdb:'10'},{id:'none1',title:'Unclaimed Film',year:2002}]);
 assert.deepEqual(described.removed,[{id:'ret1',title:'Одиссея (сериал)'}]);
 Object.assign(context,stubbed);
}
console.log('watchlist-worker: ok');
