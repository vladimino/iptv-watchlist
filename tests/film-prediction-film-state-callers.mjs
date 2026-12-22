import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-918 (ADR 0245 node P17b): the REAL per-film callers over the 0064 relational tables. The Worker world of tests/prediction-recovery-intent.mjs (real Worker code, queue, runner, canonical identity, sqlite D1 stand-in)
// with the dormant `PredictionFilmState` global defined over the REAL P2 repository and P17a facade:
//  * the actual `prediction_film_diagnostics` composition (MCP handler -> loadPredictionDiagnosticSnapshot, the whole load under one route pin): two spellings of one Film, Ratings unavailable or moved, redirected /
//    unknown / conflict / absent, a moved or failed route, a missing reader, queue facts left to P17d, the legacy branch unchanged;
//  * the actual admin recovery-intent PREVIEW (GET /api/admin/prediction-recovery-intent/preview): its per-film state read comes from the addressed adapter under `film_id` and from the old documents under `legacy`.
// Nothing calls a model, TMDB, Cloudflare or production, and no write runs in any read.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped, scopedImports} from '../scripts/bundle-scope.mjs';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as PredictionD1 from '../src/prediction-d1.js';
import * as Intent from '../src/prediction-recovery-intent.js';
import * as FilmPersonAuthority from '../src/film-person-authority.js';
import * as CanonicalCatalogReader from '../src/canonical-catalog-reader.js';
import * as R from '../src/film-prediction-repository.js';
import * as F from '../src/film-prediction-read-facade.js';
import * as S from '../src/film-prediction-film-state.js';
import {BASIS_VERSION} from '../src/prediction-model-input.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';

const T='2026-11-17T10:00:00.000Z';
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
async function world(films=6,options={}){
 const w=await flowWorld({films,...options});
 Object.assign(w.ctx,{PredictionRecoveryIntent:Intent,FilmPersonAuthority,CanonicalCatalogReader,Headers,Uint32Array,DataView,atob,btoa,structuredClone,TextDecoder,
  ASSETS:{},INITIAL_PERSONAL_RATINGS:{},FILM_TITLE_DICTIONARY:[],PERSON_NAME_DICTIONARY:[]});
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'),w.ctx);
 for(const [file,name] of [['src/domain/data-health.js','DataHealth'],['src/domain/limbo-inventory.js','LimboInventory'],['src/domain/prediction-recovery.js','PredictionRecovery']])vm.runInContext(scoped(file,name),w.ctx);
 for(const file of ['src/admin/owner-reviews.js','src/admin/read.js','src/admin/limbo.js','src/prediction-diagnostics.js','src/admin/prediction-recovery.js','src/admin/prediction-recovery-intent.js'])vm.runInContext(fs.readFileSync(file,'utf8'),w.ctx);
 // Canonical identities: tmdb_1..n trusted; the last one is retired by a redirect, the one before it carries a conflicting claim.
 sql(w.file,VERIFY);
 // Production-faithful prediction marker (AIR-478 preflight, 18 Nov 2026): mode d1 with writes held. `writes` is the r2-mode gate; the
 // activation leaves it held, and every D1 writer checks mode d1 and its own CAS only.
 sql(w.file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
 assert.deepEqual(sql(w.file,'SELECT mode,writes FROM prediction_domain_authority'),[{mode:'d1',writes:'held'}]);
 const ids=Array.from({length:films},(_,i)=>i+1);
 sql(w.file,'INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES '+ids.map(n=>`('film:tmdb:${n}',1,'tmdb:${n}','Orig','${T}')`).join(','));
 sql(w.file,'INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES '+ids.map(n=>`('film:tmdb:${n}','tmdb','${n}',1,0,NULL)`).join(',')+`,('film:tmdb:${films-1}','tmdb','9${films-1}',0,1,NULL)`);
 sql(w.file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:${films}','film:tmdb:1','${T}')`);
 w.admin=async(path,{method='GET',body=null,owner=true}={})=>{
  const headers={'Content-Type':'application/json'};
  if(method==='POST'&&owner)Object.assign(headers,{Origin:'https://site.example','Cf-Access-Jwt-Assertion':'jwt','X-IPTV-Admin-Action':'prediction_recovery_intent'});
  const r=await w.ctx.worker.fetch(new Request('https://site.example/api/admin/prediction-recovery-intent/'+path,{method,headers,...(body?{body:JSON.stringify(body)}:{})}),w.env);
  return {status:r.status,data:await r.json()};
 };
 return w;
}
const start=async w=>{const r=await w.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled'});assert.equal(r.status,200,JSON.stringify(r.data).slice(0,300));return r.data;};
const submitAll=async(w,m,prediction=w.prediction)=>{const r=await w.api('batch/submit',{runId:m.runId,epoch:m.lease.epoch,items:m.films.map(f=>({filmId:f.filmId,...(f.plan==='prediction_only'?{}:{fingerprint:w.fingerprint}),prediction}))});assert.equal(r.status,200,JSON.stringify(r.data).slice(0,300));return r.data;};
const complete=async(w,m,reason)=>{const r=await w.api('complete',{runId:m.runId,...(reason?{reason}:{})});assert.equal(r.status,200,JSON.stringify(r.data).slice(0,300));};
const queueDoc=w=>JSON.parse(sql(w.file,'SELECT chunk_text FROM prediction_queue ORDER BY seq').map(r=>r.chunk_text).join(''));
const outstanding=w=>{const q=queueDoc(w);return [...q.hotPending,...q.coldPending].sort();};
const pointers=w=>sql(w.file,'SELECT film_id,display_json FROM prediction_pointer ORDER BY film_id');
const history=w=>sql(w.file,'SELECT film_id,replaced_at,r2_key FROM prediction_lineage ORDER BY film_id,replaced_at');
const intents=w=>sql(w.file,'SELECT cohort_id,film_id,state,mode,fingerprint_token FROM prediction_recovery_intent ORDER BY film_id,created_at');
const revision=w=>sql(w.file,'SELECT revision FROM prediction_recovery_revision')[0].revision;
const domainImage=w=>JSON.stringify(['prediction_pointer','prediction_fingerprint','prediction_lineage','prediction_queue','prediction_lease','prediction_run','prediction_domain_authority'].map(t=>sql(w.file,'SELECT * FROM '+t)));
const r2Image=w=>JSON.stringify([...w.records.entries()].sort(([a],[b])=>a.localeCompare(b)));
// Every film scored once by the ordinary runner.
async function scoredWorld(films=6,options={}){
 const w=await world(films,options);
 // The relational tables hold a profile hash as a 64-hex digest (the P2 contract); the flow world's placeholder `p` is replaced before anything is scored.
 const profile={version:1,profileHash:'ab'.repeat(32),profile:{ratingScale:'Half stars'}};
 w.records.set('enrichment/profile/versions/1.json',profile);
 await PredictionD1.saveMutable(w.env,'enrichment/profile/current.json',profile);
 assert.equal((await w.api('queue/reconcile',{})).status,200);
 const m=await start(w);assert.equal(m.films.length,films);
 const s=await submitAll(w,m);assert.ok(s.results.every(x=>x.status==='created'));
 await complete(w,m);
 assert.deepEqual(outstanding(w),[],'every film is current');
 return w;
}

// ---- the world, the legacy baseline, then the same Films committed to the relational tables ----------------------------------------------------------------------------------------------------------------------------------
const w=await scoredWorld(6);
// the second spelling of film:tmdb:1 (its trusted Letterboxd claim)
sql(w.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:1','letterboxd','lid1',1,0,NULL)");
Object.assign(w.ctx,{CanonicalCatalogReader,FilmPersonAuthority});
vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace(/^export /gm,''),w.ctx);
const diag=async(filmId,{membership=false}={})=>{
 const reply=await w.ctx.mcpCallTool({name:'prediction_film_diagnostics',arguments:{filmId,...(membership?{queueMembership:true}:{})}},'2025-11-25',w.env,{});
 assert.ok(!reply.result.isError,JSON.stringify(reply.result).slice(0,300));
 return JSON.parse(reply.result.content[0].text);
};
const preview=async films=>{const r=await w.admin('preview?films='+films+'&mode=prediction_only');assert.equal(r.status,200,JSON.stringify(r.data).slice(0,300));return r.data;};
const plain=value=>JSON.parse(JSON.stringify(value,(key,item)=>key==='evaluatedAt'?undefined:item));
const unwiredDiag=plain(await diag('tmdb_1')),unwiredPreview=plain(await preview('tmdb_1,tmdb_2'));
assert.equal(unwiredDiag.fingerprint.presence,'recorded');
const legacyStates={};
for(const n of [1,2,3])legacyStates[n]=await w.ctx.readFilmState(w.env,'tmdb_'+n);

const T2='2026-12-10T10:00:00.000Z';
const RUN='run-p17b';
sql(w.file,`INSERT OR REPLACE INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{"runId":"${RUN}","epoch":1,"submitGate":{"token":"tok"}}')`);
const H=label=>sha256Hex('p17b-callers:'+label);
const basis=label=>({basis_version:BASIS_VERSION,year_state:'present',year_digest:H(label+':y'),year_digest_source:'field_row',runtime_state:'present',runtime_digest:H(label+':r'),runtime_digest_source:'field_row',synopsis_state:'present',synopsis_digest:H(label+':s'),synopsis_digest_source:'value',
 genres_state:'missing',genres_digest:null,genres_digest_source:null,original_title_state:'present',original_title:'Original '+label,credits_state:'present',credits_signature:'director:p1',credits_people_version:1});
let tick=0;
const writer=R.createFilmPredictionRepository(d1Standin(w.file),{now:()=>new Date(Date.parse(T2)+(tick++)*1000).toISOString()});
const fence={control:{},lease:{runId:RUN,epoch:1,token:'tok'}};
async function commitFrom(n){
 const filmId='film:tmdb:'+n,state=legacyStates[n];
 const {fingerprintHash:_h,fingerprintSchemaVersion,fingerprintPromptVersion,generatedAt,...rest}=state.fingerprint;
 const identity=R.fingerprintIdentityOf({...rest,fingerprintSchemaVersion});
 const generation={runId:RUN,inputDigest:'in-'+n,discriminator:0,...identity,schemaVersion:fingerprintSchemaVersion,promptVersion:fingerprintPromptVersion??1,produced:'generated',generatedAt:generatedAt??T2};
 const payload={...state.predictions.current,filmId,fingerprintHash:identity.fingerprintHash,fingerprintSchemaVersion,runId:RUN};
 const version={versionId:R.versionIdOf(payload),payloadJson:canonicalJson(payload),predictedRating:payload.predictedRating,probability4Plus:payload.probability4Plus,confidence:payload.confidence,profileVersion:payload.tasteProfileVersion,profileHash:payload.tasteProfileHash,predictionPromptVersion:payload.predictionPromptVersion,runId:RUN,generatedAt:payload.generatedAt};
 const result=await writer.commitVersion({filmId,expected:{state:'absent'},version,generation,basis:basis('v'+n),generationBasis:basis('g'+n),fence});
 assert.equal(result.ok,true,JSON.stringify(result));
 return {payload,identity};
}
const committed={1:await commitFrom(1),2:await commitFrom(2),3:await commitFrom(3)};
// film:tmdb:3: the prediction is then marked in conflict (a Film-level state, not an identity problem)
assert.equal((await writer.markConflict({filmId:'film:tmdb:3',expected:R.expectedFromOutcome((await writer.readCurrent(['film:tmdb:3']))['film:tmdb:3']),reason:'material_disagreement',fence})).ok,true);


// ---- the reader over the REAL repository and facade, route and failures controllable, every read statement observed ------------------------------------------------------------------------------------------------------
let route={route:'film_id',token:'m1'},failRead=null,routeScript=null,batchTamper=null;
const readStatements=[];
const inner=d1Standin(w.file);
const readDb={prepare(text){readStatements.push(text);return inner.prepare(text);},async batch(list){if(failRead)throw failRead;const out=await inner.batch(list);return batchTamper?batchTamper(out):out;}};
const facade=F.createPredictionReadFacade({repository:R.createFilmPredictionRepository(readDb),legacy:S.legacySentinel,readRoute:async()=>routeScript?routeScript():({...route})});
let bridgeHook=null;
const reader=S.createFilmStateReader({facade,resolveFilmId:async id=>{if(bridgeHook)await bridgeHook();return CanonicalCatalogReader.catalogFilmIdentityBridge(w.env,id);}});
w.ctx.PredictionFilmState={readerFor:()=>reader};
const relational=()=>readStatements.filter(text=>/film_prediction_/.test(text)).length;
const legacyTables=/(?<![a-z_])prediction_(pointer|fingerprint|lineage|queue)\b/;
// every old-authority read of an operation: D1 statements of the old prediction tables (and the recovery rows) and R2 reads of the old per-film, queue and view-index documents
const bucketName=Object.keys(w.env).find(name=>typeof w.env[name]?.get==='function'&&typeof w.env[name]?.put==='function');
const bucketGet=w.env[bucketName].get.bind(w.env[bucketName]);
const r2Seen=[];w.env[bucketName].get=async key=>{r2Seen.push(String(key));return bucketGet(key);};
const d1Seen=[];
// `recovery`: the recovery rows and the prediction authority marker (the ordinary freshness rule of a diagnostic reads them; the recovery preview on the unimplemented branch must not)
const oldAuthority=()=>({d1:d1Seen.filter(text=>!/sqlite_master/.test(text)&&legacyTables.test(text)),r2:r2Seen.filter(key=>/queue|view-index|predictions\.json|fingerprint\.json/.test(key)),recovery:d1Seen.filter(text=>/prediction_recovery_|prediction_domain_authority/.test(text))});
async function observe(fn){
 d1Seen.length=0;r2Seen.length=0;const r0=relational(),prior=w.hooks.query;w.hooks.query=text=>{d1Seen.push(text);return prior?.(text);};
 try{const out=await fn();return {out,...oldAuthority(),relational:relational()-r0};}finally{w.hooks.query=prior;}
}

// A. route legacy: the old composition and the old preview, byte for byte, with no relational statement and no identity bridge
{
 route={route:'legacy',token:'m1'};
 const before=relational();
 assert.deepEqual(plain(await diag('tmdb_1')),unwiredDiag,'diagnostics: the legacy branch is unchanged');
 assert.deepEqual(plain(await preview('tmdb_1,tmdb_2')),unwiredPreview,'recovery preview: the legacy branch is unchanged');
 assert.equal(relational(),before,'no relational read under the legacy route');
}

// A2. the OLD queue and index hold work for tmdb_1: pending in the hot lane with a retry record. The legacy branch reports it; the addressed branch must neither read nor reinterpret it
const pendingLegacy=await (async()=>{
 const key=vm.runInContext('predictionQueueKey',w.ctx),q=structuredClone(await vm.runInContext('loadJSON',w.ctx)(w.env,key));
 q.hotPending=[...(q.hotPending||[]),'tmdb_1'];
 q.retries={...(q.retries||{}),tmdb_1:{attempts:2,kind:'validation_error',scope:'item',failedAt:'2026-12-10T09:00:00.000Z',retryAt:'2099-01-01T00:00:00.000Z',lastRunId:'r0'}};
 await PredictionD1.saveMutable(w.env,key,q);
 route={route:'legacy',token:'m1'};
 const out=plain(await diag('tmdb_1'));
 assert.equal(out.lane,'hot','the old queue holds tmdb_1');assert.equal(out.retry.classification,'validation_error');assert.equal(out.index,'agreed');
 assert.equal(out.identity.pointer.queue,'tmdb_1');
 return out;
})();
void pendingLegacy;

// H. AIR-918 third review: the legacy RECOVERY overlay is a second authority of currency; under film_id the diagnostic never consults it. A NON-EMPTY active old intent denies the old prediction version under the legacy
// tokens; the relational diagnostic neither reads that intent nor asserts currency it could not prove (compatibility only, current/stale unknown), and a pure "not current" would stay final.
{
 route={route:'legacy',token:'m1'};
 const none=await diag('tmdb_1');
 const old=sql(w.file,"SELECT json_extract(display_json,'$.generatedAt')||'|'||json_extract(display_json,'$.fingerprintHash')||'|'||ifnull(json_extract(display_json,'$.tasteProfileHash'),'') AS t FROM prediction_pointer WHERE film_id='tmdb_1'")[0].t;
 const cohort='pr_'+'a'.repeat(24);
 sql(w.file,`INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('${cohort}','owner-key-0000000h','${'1'.repeat(64)}','${'2'.repeat(64)}','prediction_only',1,'active','2026-12-10T10:00:00.000Z','2999-01-01T00:00:00.000Z')`);
 sql(w.file,`INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,tmdb,mode,prediction_token,state,created_at,expires_at) VALUES ('${cohort}','tmdb_1','film:tmdb:1','1','prediction_only','${old}','active','2026-12-10T10:00:00.000Z','2999-01-01T00:00:00.000Z')`);
 sql(w.file,"UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1");
 assert.equal(intents(w).filter(i=>i.state==='active').length,1,'a non-empty active old intent');
 route={route:'legacy',token:'m1'};
 const legacy=await observe(()=>diag('tmdb_1'));
 assert.ok(legacy.recovery.length>0,'the legacy composition reads the recovery overlay');
 assert.notDeepEqual(legacy.out.prediction,none.prediction,'the active old intent changes the legacy verdict: '+JSON.stringify(legacy.out.prediction));
 route={route:'film_id',token:'m1'};
 const rel=await observe(()=>diag('tmdb_1'));
 assert.deepEqual(rel.recovery.filter(text=>/prediction_recovery_/.test(text)),[],'no recovery token, key or marker is consulted for a new-authority currency assertion');
 assert.deepEqual([rel.d1,rel.r2],[[],[]]);
 assert.equal(rel.out.prediction.current,null);assert.equal(rel.out.prediction.stale,'unknown');assert.equal(rel.out.prediction.cause,'recovery_unread');assert.equal(rel.out.prediction.currency,'compatibility_only');assert.equal(rel.out.prediction.compatible,true);
 // the intent is closed again so no later section depends on it
 sql(w.file,"UPDATE prediction_recovery_intent SET state='cancelled',closed_at='2026-12-10T10:00:01.000Z' WHERE state='active'");
 sql(w.file,"UPDATE prediction_recovery_cohort SET state='cancelled',cancelled_at='2026-12-10T10:00:01.000Z'");
 sql(w.file,"UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1");
}

// B. film_id: two spellings of ONE Film are one canonical Film, one prediction, no holder voting; no Ratings requirement
{
 route={route:'film_id',token:'m1'};
 const before=relational();
 const bySpelling={};
 for(const spelling of ['tmdb_1','lid1']){
  const out=bySpelling[spelling]=await diag(spelling);
  assert.equal(out.identity.status,'present',spelling+JSON.stringify(out.identity));
  assert.equal(out.identity.attribution,'canonical');
  assert.equal(out.identity.survivor,'film:tmdb:1');
  assert.deepEqual(out.identity.storageIds,['film:tmdb:1'],'one canonical Film: no alias set, no second holder');
  assert.notEqual(out.identity.reason,'multiple_pointers');
  assert.equal(out.fingerprint.presence,'recorded');assert.equal(out.prediction.presence,'recorded');
 }
 assert.deepEqual(bySpelling.lid1.prediction,bySpelling.tmdb_1.prediction,'the same prediction once, whichever spelling is asked');
 assert.ok(relational()>before,'the relational tables answered');
 // Ratings unavailable or moved never degrade the Prediction attribution: no Ratings read exists on this branch
 sql(w.file,"DELETE FROM ratings_view");
 sql(w.file,"DELETE FROM ratings_document");
 const noRatings=await diag('tmdb_1');
 assert.equal(noRatings.identity.status,'present');assert.equal(noRatings.identity.attribution,'canonical');assert.equal(noRatings.fingerprint.presence,'recorded');
 // queue-specific facts are P17d: no queue computation is claimed here, and nothing leaks from the legacy holders
 const q=await diag('tmdb_1',{membership:true});
 assert.equal(q.membership.status,'not_comparable');assert.equal(q.membership.notComparableReason,'queue_computation_p17d');
 // the actual MCP output over a NON-EMPTY old pending / retry / index fixture: every queue-derived fact is unknown or not comparable (never a false absence), the deferred interface is published, and the old queue, index and
 // Prediction documents are not read at all on this branch
 const seen=await observe(()=>diag('tmdb_1'));
 const o=seen.out;
 assert.deepEqual([o.lane,o.eligibleNow,o.cause],['unknown',null,'queue_computation_p17d'],'lane, eligibility and cause are not claimed');
 assert.equal(o.retry.classification,'unknown');assert.equal(o.index,'unknown');assert.equal(o.identity.pointer.queue,'unknown');assert.equal(o.identity.pointer.record,'film:tmdb:1');
 assert.deepEqual([o.snapshot.consistent,o.snapshot.partial,o.snapshot.reasons],[false,true,['queue_computation_p17d']],'the snapshot is not consistent: the queue computation is P17d');
 assert.deepEqual([o.addressed.state,o.addressed.queueComputation],['present','p17d'],'the addressed marker is in the public output');
 assert.deepEqual([seen.d1,seen.r2],[[],[]],'no old queue, index, pointer, fingerprint or recovery document is read under film_id');
 assert.ok(seen.relational>0);
 // absent: the Film exists, no prediction was ever stored
 const absent=await diag('tmdb_4');
 assert.deepEqual([absent.identity.status,absent.fingerprint.presence],['present','not_recorded']);
}

// C. retired, unknown, conflict (a redirected canonical id is not a valid MCP argument; it is covered with the typed states in tests/film-prediction-film-state.mjs): typed, never a prediction and never a legacy answer
{
 const retired=await diag('tmdb_6');                      // the identity bridge refuses a retired claim
 assert.equal(retired.identity.status,'none');assert.equal(retired.identity.reason,'identity_retired');
 const unknown=await diag('tmdb_99');
 assert.deepEqual([unknown.identity.status,unknown.identity.reason],['none','no_canonical_film']);
 assert.equal(unknown.fingerprint.presence,'unknown');
 const conflict=await diag('tmdb_5');                     // a conflicting external claim
 assert.deepEqual([conflict.identity.status,conflict.identity.reason],['conflict','identity_conflict']);
 const predictionConflict=await diag('tmdb_3');      // identity is fine, the Film's prediction is in conflict
 assert.equal(predictionConflict.identity.status,'present');
 assert.equal(predictionConflict.fingerprint.presence,'unknown');assert.equal(predictionConflict.prediction.presence,'unknown');
}

// D. route and read faults: refused or unknown, never a mixed answer, never the old authority
{
 // the route moves while the identity bridge runs
 bridgeHook=async()=>{route={route:'film_id',token:'m2'};};
 route={route:'film_id',token:'m1'};
 const moved=await diag('tmdb_1');
 bridgeHook=null;
 assert.deepEqual([moved.identity.status,moved.identity.reason],['unavailable','route_moved']);
 assert.equal(moved.fingerprint.presence,'unknown');
 // film_id -> legacy while the bridge runs
 bridgeHook=async()=>{route={route:'legacy',token:'m1'};};
 route={route:'film_id',token:'m1'};
 assert.equal((await diag('tmdb_1')).identity.reason,'route_moved');
 bridgeHook=null;
 // legacy -> film_id during the old composition
 route={route:'legacy',token:'m1'};
 // The route is SCRIPTED per read: the first read (the pin) says `legacy`, every later read says `film_id`. A legacy composition that selected a route of its own for a nested record read would read the relational tables here;
 // the pin's own legacy reads select none, so the route is read exactly twice (start and end of the operation), nothing relational is read and the late answer is refused.
 let reads=0;routeScript=()=>{reads++;return {route:reads===1?'legacy':'film_id',token:reads===1?'m1':'m3'};};
 const late=await observe(()=>diag('tmdb_1'));routeScript=null;const lateOut=late.out;
 assert.equal(reads,2,'no nested route selection: the route is read at the start and at the end of the pinned operation only');
 assert.equal(lateOut.identity.reason,'route_moved','a legacy composition that outlived its route is refused, not returned');
 assert.equal(late.relational,0,'the nested record reads are the pin\'s own legacy reads: the opposite (relational) authority is never read after the route moved');
 assert.deepEqual([lateOut.lane,lateOut.eligibleNow,lateOut.retry.classification],['unknown',null,'unknown'],'a refused answer carries no queue claim of the old authority');
 assert.ok(late.d1.length>0,'the old composition did run inside the pin (its reads are discarded with the refused answer)');
 // same-mode token change: refused the same way, still no relational read and no nested route read
 reads=0;routeScript=()=>{reads++;return {route:'legacy',token:reads===1?'m1':'m2'};};
 const sameMode=await observe(()=>diag('tmdb_1'));routeScript=null;
 assert.equal(reads,2);assert.equal(sameMode.out.identity.reason,'route_moved');assert.equal(sameMode.relational,0);
 // an unchanged pin answers from the old authority (the route is read twice, nothing relational)
 reads=0;routeScript=()=>{reads++;return {route:'legacy',token:'m1'};};
 const steady=await observe(()=>diag('tmdb_1'));routeScript=null;
 assert.equal(reads,2);assert.equal(steady.relational,0);assert.equal(steady.out.lane,'hot','the old queue answers under a steady legacy pin');
 // an unreadable route
 const broken=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:R.createFilmPredictionRepository(readDb),legacy:S.legacySentinel,readRoute:async()=>{throw new Error('down');}})});
 w.ctx.PredictionFilmState={readerFor:()=>broken};
 assert.equal((await diag('tmdb_1')).identity.reason,'route_unreadable');
 // a missing reader behind a defined global is a misconfiguration, not an unwired bundle
 w.ctx.PredictionFilmState={readerFor:()=>null};
 assert.equal((await diag('tmdb_1')).identity.reason,'reader_unavailable');
 // a failed relational read under film_id: identity stays proven, the record is unknown, the old documents are not read
 w.ctx.PredictionFilmState={readerFor:()=>reader};
 route={route:'film_id',token:'m1'};failRead=new Error('d1 down');
 const failed=await diag('tmdb_1');failRead=null;
 assert.equal(failed.identity.status,'present');assert.equal(failed.fingerprint.presence,'unknown');
}

// E. the actual admin recovery-intent PREVIEW and CONFIRMATION under film_id: ONE route pin for the whole request, the addressed canonical facts per Film, and a refusal that does not depend on any token comparison
{
 route={route:'film_id',token:'m1'};
 // make the OLD recovery tokens equal the relational ones: if the old token binding were still consulted, the preview of tmdb_1 could now match and become eligible
 const rel=await reader.state('film:tmdb:1'),pl=rel.prediction.payload;
 sql(w.file,`UPDATE prediction_pointer SET display_json=json_set(display_json,'$.generatedAt','${pl.generatedAt}','$.fingerprintHash','${pl.fingerprintHash}','$.tasteProfileHash','${pl.tasteProfileHash}') WHERE film_id='tmdb_1'`);
 sql(w.file,`UPDATE prediction_fingerprint SET fingerprint_hash='${rel.fingerprint.fingerprintHash}',generated_at='${rel.fingerprint.generatedAt}' WHERE film_id='tmdb_1'`);
 const tokens=sql(w.file,"SELECT json_extract(display_json,'$.generatedAt')||'|'||json_extract(display_json,'$.fingerprintHash')||'|'||ifnull(json_extract(display_json,'$.tasteProfileHash'),'') AS t FROM prediction_pointer WHERE film_id='tmdb_1'")[0].t;
 assert.equal(tokens,Intent.predictionToken(pl),'the old and the relational prediction tokens are EQUAL');
 const seen=await observe(()=>preview('tmdb_1,tmdb_2,tmdb_5,tmdb_6,tmdb_99'));
 const data=seen.out,by=Object.fromEntries(data.films.map(f=>[f.filmId,f]));
 assert.equal(data.confirmable,false);assert.equal(data.refusal,'recovery_film_id_route_not_ready');assert.equal(data.counts.eligible,0);assert.equal(data.budget.films,0);assert.equal(data.expectedEffect,'none');
 assert.deepEqual([by.tmdb_1.outcome,by.tmdb_1.reason],['blocked','recovery_film_id_route_not_ready'],'refused although the old and the relational tokens are equal');
 assert.deepEqual([by.tmdb_1.canonicalFilmId,by.tmdb_1.addressed.state,by.tmdb_1.addressed.versionId],['film:tmdb:1','present',rel.prediction.versionId],'the addressed canonical facts come through the seam');
 assert.deepEqual([by.tmdb_2.outcome,by.tmdb_2.addressed.state],['blocked','present']);
 assert.deepEqual([by.tmdb_5.outcome,by.tmdb_5.reason],['conflict','identity_conflict']);
 assert.deepEqual([by.tmdb_6.outcome,by.tmdb_6.reason],['blocked','identity_retired']);
 assert.deepEqual([by.tmdb_99.outcome,by.tmdb_99.reason],['blocked','identity_absent'],'no canonical Film: absent identity, not "no prediction"');
 assert.deepEqual([seen.d1,seen.r2,seen.recovery],[[],[],[]],'no legacy pointer, fingerprint, token, queue, marker or recovery row is read on the unimplemented branch');
 assert.ok(seen.relational>0,'the Film state was read from the relational tables');
 // the CONFIRMATION runs the same preview and refuses, writes nothing and calls no writer, with the same equal tokens
 const writes0=w.stats.writeBatches,before=sql(w.file,'SELECT COUNT(*) AS n FROM prediction_recovery_intent')[0].n;
 const confirmBody={films:['tmdb_1'],mode:'prediction_only',ttlHours:72,idempotencyKey:'owner-key-00000042'};
 const scope=(await preview('tmdb_1')).scopeHash;
 const refusedConfirm=await w.admin('confirm',{method:'POST',body:{...confirmBody,scopeHash:scope}});
 assert.equal(refusedConfirm.status,409,JSON.stringify(refusedConfirm.data));assert.equal(refusedConfirm.data.refusal,'recovery_film_id_route_not_ready');
 assert.equal(w.stats.writeBatches,writes0,'no write');assert.equal(sql(w.file,'SELECT COUNT(*) AS n FROM prediction_recovery_intent')[0].n,before);
 // one pin for the request: the route moves while the FIRST Film's identity is resolved, and EVERY Film is refused with the same typed reason, not some of them from the old route and some from the new
 let calls=0;bridgeHook=async()=>{if(calls++===0)route={route:'film_id',token:'m2'};};
 const moved=await preview('tmdb_1,tmdb_2,tmdb_4');bridgeHook=null;route={route:'film_id',token:'m1'};
 assert.equal(moved.refusal,'route_moved');assert.equal(moved.confirmable,false);assert.deepEqual(moved.films.map(f=>[f.outcome,f.reason]),[['blocked','route_moved'],['blocked','route_moved'],['blocked','route_moved']]);
 // an identity that cannot be read is typed for that Film; the request stays refused
 calls=0;bridgeHook=async()=>{if(calls++===0)throw Object.assign(new Error('down'),{code:'identity_down'});};
 const unreadable=await preview('tmdb_1,tmdb_2');bridgeHook=null;
 assert.equal(unreadable.confirmable,false);assert.equal(unreadable.films.filter(f=>f.reason==='identity_unavailable').length,1);
 // a failed relational read: the Film state is unknown, never "no prediction", never read from the old documents
 failRead=new Error('d1 down');
 const down=await observe(()=>preview('tmdb_1'));failRead=null;
 assert.deepEqual([down.out.films[0].outcome,down.out.films[0].addressed.state],['blocked','unknown']);assert.deepEqual([down.d1,down.r2,down.recovery],[[],[],[]]);
 // a moved or unreadable route and a missing reader refuse the request
 const broken=S.createFilmStateReader({facade:F.createPredictionReadFacade({repository:R.createFilmPredictionRepository(readDb),legacy:S.legacySentinel,readRoute:async()=>{throw new Error('down');}})});
 w.ctx.PredictionFilmState={readerFor:()=>broken};
 assert.equal((await preview('tmdb_1')).refusal,'route_unreadable');
 w.ctx.PredictionFilmState={readerFor:()=>null};
 assert.equal((await preview('tmdb_1')).refusal,'reader_unavailable');
 w.ctx.PredictionFilmState={readerFor:()=>reader};
 // the legacy route keeps the old classification of the same Film, and a request that spans a legacy pin is not mixed: the old preview is unchanged
 route={route:'legacy',token:'m1'};
 const legacyAgain=plain(await preview('tmdb_2'));
 assert.equal(legacyAgain.films[0].outcome,'eligible','the old route classifies from the old tokens');
 route={route:'film_id',token:'m1'};
}

// G. the CURRENT generation is independent evidence, and a stored body above the allowance is a typed resource answer, at the actual MCP output (the batch result of the real repository is rewritten)
{
 route={route:'film_id',token:'m1'};
 const rewrite=(index,fn)=>out=>out.map((one,i)=>i===index?{...one,results:fn(one.results)}:one);
 const under=async tamper=>{batchTamper=tamper;try{return await diag('tmdb_1');}finally{batchTamper=null;}};
 const intact=await diag('tmdb_1');
 assert.deepEqual([intact.prediction.presence,intact.fingerprint.presence,intact.addressed.state,intact.addressed.fingerprintProblem],['recorded','recorded','present',null]);
 // the current generation row is missing, the exact version and its bound generation are sound: the version stays available, the fingerprint alone is unknown (never "not recorded")
 const missing=await under(rewrite(4,rows=>rows.map(row=>({...row,is_current:0}))));
 assert.deepEqual([missing.prediction.presence,missing.fingerprint.presence,missing.addressed.state,missing.addressed.fingerprintProblem],['recorded','unknown','present','current_generation_unreadable']);
 assert.equal(missing.prediction.cause,'fingerprint_unproved','the prediction is reported, its currency is not claimed');
 assert.equal(missing.identity.status,'present');
 // malformed current content: the same independent failure
 const malformed=await under(rewrite(4,rows=>rows.map(row=>Number(row.is_current)===1?{...row,features_json:'{not json'}:row)));
 assert.deepEqual([malformed.prediction.presence,malformed.fingerprint.presence,malformed.addressed.fingerprintProblem],['recorded','unknown','current_content_unreadable']);
 // a missing BOUND row is a genuine refusal of the Film state (the version cannot be bound), not a partial answer
 const unbound=await under(rewrite(4,rows=>rows.map(row=>({...row,is_bound:0}))));
 assert.deepEqual([unbound.prediction.presence,unbound.fingerprint.presence,unbound.addressed.state,unbound.addressed.reason],['unknown','unknown','unknown','bound_generation_unreadable']);
 // a stored payload above the allowance: typed resource answer (unknown), never an absence
 const oversize=await under(rewrite(3,rows=>rows.map(row=>({...row,payload_bytes:R.STATE_PAYLOAD_BYTES+1,payload_json:null}))));
 assert.deepEqual([oversize.prediction.presence,oversize.addressed.state,oversize.addressed.reason],['unknown','unknown','payload_too_large']);
 // a Film that truly has no prediction is still reported as not recorded
 assert.equal((await diag('tmdb_4')).prediction.presence,'not_recorded');
}

// F. read only: no statement of any read above wrote; the legacy composition above is the only reader of the legacy tables
assert.ok(readStatements.every(text=>/^\s*(SELECT|WITH|PRAGMA)/i.test(text)),'every relational read statement is a read');
void legacyTables;
console.log('film-prediction-film-state-callers: ok');
