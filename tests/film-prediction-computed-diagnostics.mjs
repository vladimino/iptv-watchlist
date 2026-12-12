// AIR-920 (ADR 0245 node P17d): dormant computed diagnostics on the real migration chain. Both routes, exact counts against an unclassified frontier, retry and recovery, pending pages, per-film causes, hot-parity classification with no queue read, health counts, and a limbo film_id read that does not GET the queue object.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import * as S from '../src/film-prediction-selection.js';
import * as D from '../src/film-prediction-computed-diagnostics.js';
import {evaluateDataHealth} from '../src/domain/data-health.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';

const hx=label=>sha256Hex('p17d:'+label);
const iso=ms=>new Date(ms).toISOString();
const NOW=Date.parse('2026-06-01T12:00:00.000Z');
const DAY=86400000;
const q=v=>v==null?'NULL':typeof v==='number'?String(v):"'"+String(v).replace(/'/g,"''")+"'";
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p17d-'));
process.on('exit',()=>fs.rmSync(dir,{recursive:true,force:true}));
const template=migrated();
sql(template,`
CREATE TABLE fx_admission (film_id TEXT PRIMARY KEY, discovered_ms INTEGER NOT NULL, eligible INTEGER NOT NULL, model_input_ready INTEGER NOT NULL, input_available_ms INTEGER) WITHOUT ROWID;
CREATE TABLE fx_hot (film_id TEXT PRIMARY KEY, rank INTEGER NOT NULL, expires_in_ms INTEGER, available INTEGER NOT NULL, earliest_start_ms INTEGER) WITHOUT ROWID;
CREATE TABLE fx_member (film_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE fx_watched (film_id TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_start (film_id TEXT PRIMARY KEY, earliest_start_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_recovery (film_id TEXT PRIMARY KEY, cohort_ms INTEGER NOT NULL, denied_version_id TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_need (film_id TEXT PRIMARY KEY, need_arose_ms INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE fx_basis (film_id TEXT PRIMARY KEY, basis_version INTEGER NOT NULL DEFAULT 1, year_state TEXT, year_digest TEXT, runtime_state TEXT, runtime_digest TEXT, synopsis_state TEXT, synopsis_digest TEXT, genres_state TEXT, genres_digest TEXT, original_title_state TEXT, original_title TEXT, credits_state TEXT, credits_signature TEXT) WITHOUT ROWID;
`);
const PROVIDERS={
 admission:{sql:'SELECT film_id,discovered_ms,eligible,model_input_ready,input_available_ms FROM fx_admission'},
 hot:{sql:'SELECT film_id,rank,expires_in_ms,available,earliest_start_ms FROM fx_hot'},
 membership:{sql:'SELECT film_id FROM fx_member'},
 watched:{sql:'SELECT film_id,state FROM fx_watched'},
 start:{sql:'SELECT film_id,earliest_start_ms FROM fx_start'},
 recovery:{sql:'SELECT film_id,cohort_ms,denied_version_id FROM fx_recovery'},
 need:{sql:'SELECT film_id,need_arose_ms FROM fx_need'},
 basis:{sql:'SELECT film_id,basis_version,year_state,year_digest,runtime_state,runtime_digest,synopsis_state,synopsis_digest,genres_state,genres_digest,original_title_state,original_title,credits_state,credits_signature FROM fx_basis'},
};
const CONTEXT={now:NOW,profileHash:hx('active'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-1'};

function pointerSql(id,{profile='active',denied=false}={}){
 const hash=hx('fp-'+id),version=hx('v-'+id),digest=hx('basis-'+id),bound='gen-bound-'+id,current='gen-'+id;
 const out=[];
 out.push(`INSERT INTO film_prediction_fingerprint VALUES (${q(id)},${q(hash)},'{}',${q(hx('c:'+hash))},${q(iso(NOW))})`);
 const generation=(event)=>`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,prompt_version_source,origin,produced,invalidated_at,created_at) VALUES (${q(id)},${q(event)},${q(hash)},1,1,'recorded','legacy_import','unknown',NULL,${q(iso(NOW))})`;
 out.push(generation(bound),generation(current));
 out.push(`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${q(id)},${q(version)},3.5,0.45,'medium',1,${q(hx(profile))},1,NULL,NULL,${q(bound)},${q(hash)},1,'{}',${q(hx('payload'))},${q(iso(NOW))})`);
 out.push(`INSERT INTO film_prediction_pointer VALUES (${q(id)},'present',${q(version)},${q(current)},NULL,${q(iso(NOW))})`);
 const basis=(owner,value)=>`INSERT INTO film_prediction_basis (film_id,${owner},role,basis_status,observed_at,basis_version,year_state,year_digest,year_digest_source,runtime_state,synopsis_state,genres_state,original_title_state,credits_state,recorded_at) VALUES (${q(id)},${q(value)},'generated_with',NULL,NULL,1,'present',${q(digest)},'field_row','missing','missing','missing','missing','missing',${q(iso(NOW))})`;
 out.push(basis('version_id',version),basis('generation_event_id',current));
 if(denied)out.push(`INSERT INTO fx_recovery VALUES (${q(id)},${NOW-DAY},${q(version)})`);
 return out;
}
function filmSql(id,{hot=false,pointer=null,need=true}={}){
 const out=[`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES (${q(id)},1,${q(id)},${q(iso(NOW))})`];
 out.push(`INSERT INTO fx_admission VALUES (${q(id)},${NOW-2*DAY},1,1,${NOW-2*DAY})`);
 const empty=`'missing',NULL`;
 out.push(`INSERT INTO fx_basis VALUES (${q(id)},1,'present',${q(hx('basis-'+id))},${empty},${empty},${empty},'missing',NULL,'missing',NULL)`);
 if(need)out.push(`INSERT INTO fx_need VALUES (${q(id)},${NOW-2*DAY})`);
 if(hot)out.push(`INSERT INTO fx_hot VALUES (${q(id)},0,3600000,1,${NOW})`);
 if(pointer)out.push(...pointerSql(id,pointer));
 return out;
}
function world(routeMode='film_id'){
 const file=path.join(dir,'p17d-'+process.pid+'-'+Math.random().toString(16).slice(2)+'.sqlite');
 fs.copyFileSync(template,file);
 const rows=[
  ...filmSql('film:hot',{hot:true}),
  ...filmSql('film:cold'),
  ...filmSql('film:frontier',{pointer:{profile:'old'}}),
  ...filmSql('film:current',{pointer:{profile:'active'}}),
  ...filmSql('film:backoff',{hot:true}),
  ...filmSql('film:exhausted'),
  ...filmSql('film:recovery',{pointer:{profile:'active',denied:true}}),
  `INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,updated_at) VALUES ('film:backoff',2,${q(iso(NOW+DAY))},${q(iso(NOW-DAY))},'validation_error','run-b',${q(iso(NOW))})`,
  `INSERT INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,updated_at) VALUES ('film:exhausted',10,NULL,${q(iso(NOW-DAY))},'storage_error','run-e',${q(iso(NOW))})`,
 ];
 sql(file,'BEGIN;\n'+rows.join(';\n')+';\nCOMMIT');
 const texts=[];
 const db=d1Standin(file,{onQuery:async text=>{texts.push(text);if(/^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)/i.test(text))throw new Error('write: '+text.slice(0,80));}});
 const verdictOf=async facts=>new Map(facts.map(fact=>[fact.filmId,fact.filmId==='film:frontier'?{verdict:'unknown',migration:false}:{verdict:'compatible',migration:false}]));
 const planner=S.createSelectionPlanner(db,{providers:PROVIDERS,verdictOf});
 let mode=routeMode,token='t1',reads=0;
 const facade={route:async()=>{reads++;if(mode==='move'&&reads>1)return {route:'legacy',token:'t2'};if(mode==='unreadable')return {problem:'marker_down'};return {route:mode==='move'?'film_id':mode,token};}};
 const reader=D.createComputedDiagnostics({db,facade,planner,context:async()=>CONTEXT,resolveFilmId:async storedId=>storedId==='stored-hot'?{state:'ok',filmId:'film:hot'}:storedId==='stored-unknown'?{state:'absent'}:typeof storedId==='string'&&storedId.startsWith('film:')?{state:'ok',filmId:storedId}:null});
 return {reader,texts,facade,setRoute:value=>{mode=value;token='t1';reads=0;}};
}

{
 const {reader,texts}=world();
 const before=texts.length;
 const status=await reader.operation({legacy:async()=>{throw new Error('legacy read');},filmId:async()=>reader.status()});
 assert.equal(texts.length>before,true);
 assert.equal(texts.some(text=>/INSERT|UPDATE|DELETE/i.test(text)),false);
 assert.equal(texts.some(text=>/prediction-queue/.test(text)),false);
 assert.equal(status.computed,true);
 assert.equal(status.hotRemaining,1,'exact hot missing work');
 assert.equal(status.coldRemaining,null,'cold lane has an unclassified frontier');
 assert.equal(status.pendingCount,null);
 assert.equal(status.deferredByRetry,1);
 assert.equal(status.retryExhausted,1);
 assert.equal(status.recoveryWaiting,1);
 assert.equal(status.refreshedAt,null);
 assert.equal(status.lastBatch,null);
 assert.equal(status.metrics,null);
 assert.equal(status.frontier.hot.exact,1);
 assert.equal(status.frontier.hot.unclassified,0);
 assert.equal(status.frontier.hot.oldestAgeIsLowerBound,false);
 assert.equal(status.frontier.hot.oldestAgeMs,2*DAY);
 assert.equal(status.frontier.cold.exact,1);
 assert.equal(status.frontier.cold.unclassified,1);
 assert.equal(status.frontier.cold.oldestAgeIsLowerBound,false);
 assert.equal(status.nextRetryAt,iso(NOW+DAY));
 const drained=await reader.filmFacts('film:current');
 assert.equal(drained.cause,'not_in_queue');
 assert.equal(drained.lane,'none');
 assert.equal(drained.eligibleNow,false);
 const hot=await reader.filmFacts('film:hot');
 assert.equal(hot.cause,'ready');
 assert.equal(hot.lane,'hot');
 assert.equal(hot.eligibleNow,true);
 const frontier=await reader.filmFacts('film:frontier');
 assert.equal(frontier.cause,'frontier_unknown');
 assert.equal(frontier.eligibleNow,null);
 assert.equal(frontier.lane,'cold');
 const backoff=await reader.filmFacts('film:backoff');
 assert.equal(backoff.cause,'retry_backoff');
 assert.equal(backoff.eligibleNow,false);
 assert.equal(backoff.retry.attempts,2);
 assert.equal(backoff.retry.retryAt,iso(NOW+DAY));
 assert.equal(backoff.retry.classification,'validation_error');
 const exhausted=await reader.filmFacts('film:exhausted');
 assert.equal(exhausted.cause,'prediction_retry_exhausted');
 assert.equal(exhausted.retry.classification,'storage_error');
 const missing=await reader.filmFacts('film:not-admitted');
 assert.equal(missing.found,false);
 assert.equal(missing.lane,'unknown');
 assert.equal(missing.eligibleNow,null);
 const parityTexts=texts.length;
 const parity=reader.hotParity(NOW);
 assert.equal(parity.verdict,'not_applicable');
 assert.deepEqual(parity.reasons,['legacy_only_cutover_parity']);
 assert.equal(parity.classification,'legacy_only');
 assert.equal(parity.queueRead,false);
 assert.equal(texts.length,parityTexts,'hot parity reads no queue and no table');
}

{
 const moved=world('move');
 await assert.rejects(()=>moved.reader.operation({legacy:async()=>{throw new Error('legacy');},filmId:async()=>moved.reader.status()}),error=>error instanceof D.ComputedDiagnosticsError&&error.code==='route_moved');
 const unread=world('unreadable');
 await assert.rejects(()=>unread.reader.operation({legacy:async()=>'legacy',filmId:async()=>'film'}),error=>error.code==='route_unreadable');
 const legacy=world('legacy');
 const loads=[];
 const value=await legacy.reader.operation({legacy:async()=>{loads.push('queue');return {from:'legacy'};},filmId:async()=>{loads.push('film');return {from:'film'};}});
 assert.deepEqual(value,{from:'legacy'});
 assert.deepEqual(loads,['queue']);
}

{
 const {reader}=world();
 const page=async(cursor,filter='all')=>reader.pending({filter,limit:1,cursor},NOW);
 const ids=[];
 let cursor;
 for(let n=0;n<8;n++){
  const result=await page(cursor);
  assert.equal(result.status,'recorded');
  ids.push(...result.items.map(item=>item.filmId+(item.eligibleNow===null?':unknown':item.eligibleNow?':ready':':held')));
  cursor=result.nextCursor;
  if(!cursor)break;
 }
 assert.deepEqual(ids,['film:hot:ready','film:cold:ready','film:frontier:unknown','film:backoff:held','film:exhausted:held']);
 assert.equal(cursor,null);
 const eligible=await reader.pending({filter:'eligible',limit:20},NOW);
 assert.deepEqual(eligible.items.map(item=>item.filmId),['film:hot','film:cold']);
 const stale=await reader.pending({filter:'all',limit:1,cursor:'pd1.e30='},NOW);
 assert.equal(stale.status,'snapshot_changed');
 const bad=await reader.pending({filter:'all',limit:1,cursor:'pd2.not-json'},NOW);
 assert.match(bad.error,/cursor/);
}

{
 const {reader}=world();
 const overlay=await reader.healthOverlay([{recordId:'rec-hot',storedId:'stored-hot'},{recordId:'rec-unknown',storedId:'stored-unknown'},{recordId:'rec-current',storedId:'film:current'}]);
 assert.equal(overlay.computed,true);
 assert.equal(overlay.membership['rec-hot'],true);
 assert.equal(overlay.membership['rec-unknown'],null);
 assert.equal(overlay.membership['rec-current'],false);
 assert.equal(overlay.counts.provenEligible,2);
 assert.equal(overlay.counts.eligible,null);
 assert.equal(overlay.counts.unclassified,1);
 assert.equal(overlay.counts.deferred,1);
 assert.equal(overlay.counts.exhausted,1);
 assert.ok(overlay.sample.length<=10);
 const health=evaluateDataHealth({
  now:iso(NOW),
  published:{programmeRunId:'run-1',phase:'published',publishedAt:iso(NOW),observedAt:iso(NOW)},
  coverage:{films:'complete'},
  films:[
   {id:'rec-hot',observedAt:iso(NOW),prediction:{status:'missing',updatedAt:null,attempts:0}},
   {id:'rec-unknown',observedAt:iso(NOW),prediction:{status:'stale',updatedAt:null,attempts:0}},
   {id:'rec-current',observedAt:iso(NOW),prediction:{status:'current',updatedAt:iso(NOW)}},
  ],
  predictionQueue:overlay,
 });
 const reasons=health.issues.map(item=>item.reason);
 assert.ok(reasons.includes('progress_unknown'),reasons.join(','));
 assert.ok(reasons.includes('eligible_work_without_runs'),reasons.join(','));
 assert.ok(reasons.includes('prediction_retry_exhausted'));
 assert.equal(reasons.includes('work_pending'),false,'unknown membership is not treated as absent work');
 const frontier=health.issues.find(item=>item.subject.id==='prediction_frontier');
 assert.equal(frontier.evidence.completeness,'partial');
 assert.equal(frontier.affected.count,1);
}

{
 const {reader,texts}=world();
 const gets=[];
 const bucket={get:async key=>{gets.push(key);return {text:async()=>'x'.repeat(1_000_000)};}};
 const context=vm.createContext({
  canonicalFilmId:id=>typeof id==='string'&&id.startsWith('film:')?id:null,
  adminSameTuple:()=>false,
  ENRICHMENT_KEY:'enrichment/',
  adminLoadSnapshot:async()=>({error:null,tuple:{programmeRunId:'run-1'},records:{films:[{id:'rec-hot',storedId:'stored-hot'}]},info:{}}),
  adminReadObject:async(_bucket,key)=>{gets.push('read:'+key);return {present:true,body:{huge:'x'.repeat(1_000_000)},version:'etag',uploaded:null};},
  derivedViewIndex:async()=>{gets.push('index');return {};},
  viewIndexD1Version:async()=>'token',
  discoveryIndexRead:async()=>({state:'unavailable',reasons:['index_unavailable'],programmeRunId:null,manifest:null,records:[]}),
  PredictionComputedDiagnostics:{readerFor:()=>reader},
 });
 vm.runInContext(fs.readFileSync('src/admin/limbo.js','utf8'),context,{filename:'src/admin/limbo.js'});
 const snapshot=await context.adminLimboLoad({BUCKET:bucket},false);
 assert.equal(gets.length,0,'film_id limbo does not GET the queue object or the view index');
 assert.equal(texts.some(text=>/prediction-queue/.test(text)),false);
 assert.equal(snapshot.films.find(film=>film.id==='rec-hot').prediction.status,'missing');
 assert.ok(snapshot.films.some(film=>film.id==='film:cold'&&film.inProgramme===false));
 assert.equal(snapshot.queueBody.computed,true);
 context.PredictionComputedDiagnostics={readerFor:()=>null};
 await assert.rejects(()=>context.adminLimboLoad({BUCKET:bucket},false),/prediction_computed_diagnostics_unavailable/);
 assert.equal(gets.length,0,'a missing reader reads nothing');
 delete context.PredictionComputedDiagnostics;
 const legacy=await context.adminLimboLoad({BUCKET:bucket},false);
 assert.ok(gets.some(key=>String(key).includes('prediction-queue.json')));
 assert.equal(legacy.queue.present,true);
}

{
 const source=fs.readFileSync('src/film-prediction-computed-diagnostics.js','utf8');
 assert.match(source,/from '\.\/film-prediction-selection\.js'/);
 assert.doesNotMatch(source,/film-prediction-repository/);
 assert.equal(/\b(INSERT|UPDATE|DELETE|REPLACE)\s+(INTO|\w+\s+SET|FROM)\b/i.test(source.replace(/\/\/.*$/gm,'')),false);
 assert.doesNotMatch(fs.readFileSync('build.mjs','utf8'),/film-prediction-computed-diagnostics/);
 for(const file of ['src/enrichment.js','src/prediction-diagnostics.js','src/monitor.js','src/admin/health.js','src/admin/limbo.js']){
  assert.match(fs.readFileSync(file,'utf8'),/PredictionComputedDiagnostics/);
 }
}

console.log('film-prediction-computed-diagnostics ok');
