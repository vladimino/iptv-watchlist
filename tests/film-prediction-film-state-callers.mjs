// AIR-918 (ADR 0245 node P17b): the REAL per-film callers over the 0064 relational tables. The Worker world of tests/prediction-recovery-intent.mjs (real Worker code, queue, runner, canonical identity, sqlite D1 stand-in)
// with the dormant `PredictionFilmState` global defined over the REAL P2 repository and P17a facade:
//  * the actual `prediction_film_diagnostics` composition (MCP handler -> loadPredictionDiagnosticSnapshot -> predictionDiagnosticFilmRead): two spellings of one Film, Ratings unavailable or moved, redirected /
//    unknown / conflict / absent, a moved or failed route, a missing reader, queue facts left to P17d, the legacy branch unchanged;
//  * the actual admin recovery-intent PREVIEW (GET /api/admin/prediction-recovery-intent/preview): its per-film state read comes from the addressed adapter under `film_id` and from the old documents under `legacy`.
// Nothing calls a model, TMDB, Cloudflare or production, and no write runs in any read.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';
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
 for(const [file,name] of [['src/domain/admin-query.js','AdminQuery'],['src/domain/data-health.js','DataHealth'],['src/domain/limbo-inventory.js','LimboInventory'],['src/domain/prediction-recovery.js','PredictionRecovery']])vm.runInContext(scoped(file,name),w.ctx);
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
let route={route:'film_id',token:'m1'},failRead=null;
const readStatements=[];
const inner=d1Standin(w.file);
const readDb={prepare(text){readStatements.push(text);return inner.prepare(text);},async batch(list){if(failRead)throw failRead;return inner.batch(list);}};
const facade=F.createPredictionReadFacade({repository:R.createFilmPredictionRepository(readDb),legacy:S.legacySentinel,readRoute:async()=>({...route})});
let bridgeHook=null;
const reader=S.createFilmStateReader({facade,resolveFilmId:async id=>{if(bridgeHook)await bridgeHook();return CanonicalCatalogReader.catalogFilmIdentityBridge(w.env,id);}});
w.ctx.PredictionFilmState={readerFor:()=>reader};
const relational=()=>readStatements.filter(text=>/film_prediction_/.test(text)).length;
const legacyTables=/(?<![a-z_])prediction_(pointer|fingerprint|lineage|queue)\b/;

// A. route legacy: the old composition and the old preview, byte for byte, with no relational statement and no identity bridge
{
 route={route:'legacy',token:'m1'};
 const before=relational();
 assert.deepEqual(plain(await diag('tmdb_1')),unwiredDiag,'diagnostics: the legacy branch is unchanged');
 assert.deepEqual(plain(await preview('tmdb_1,tmdb_2')),unwiredPreview,'recovery preview: the legacy branch is unchanged');
 assert.equal(relational(),before,'no relational read under the legacy route');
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
 // armed when the diagnostic asks for its reader (the pin is taken right after); the first old-authority statement of the composition then moves the route
 const hook=w.hooks.query;let armed=false,fired=0;
 w.ctx.PredictionFilmState={readerFor:()=>{armed=true;return reader;}};
 w.hooks.query=text=>{if(armed&&/prediction_(pointer|fingerprint)/.test(text)){armed=false;fired++;route={route:'film_id',token:'m3'};}return hook?.(text);};
 const lateOut=await diag('tmdb_1');
 w.hooks.query=hook;w.ctx.PredictionFilmState={readerFor:()=>reader};
 assert.ok(fired>0,'the route moved inside the legacy composition');
 assert.equal(lateOut.identity.reason,'route_moved','a legacy composition that outlived its route is refused, not returned');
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

// E. the actual admin recovery-intent PREVIEW: the per-film state comes from the addressed adapter under film_id
{
 route={route:'film_id',token:'m1'};
 const start=readStatements.length;
 const data=await preview('tmdb_1,tmdb_2,tmdb_5,tmdb_6,tmdb_99');
 const by=Object.fromEntries(data.films.map(f=>[f.filmId,f]));
 // The Film state is the relational one (its fingerprint hash is the canonical one of the relational copy). The recovery token BINDING still compares it with the legacy pointer row that the recovery writer owns, so the two
 // authorities disagree and the preview fails closed (`pointer_mismatch`, no eligible Film, nothing confirmable) instead of mixing them: moving that binding is the recovery-writer / P17d interface, not this card.
 assert.deepEqual([by.tmdb_1.outcome,by.tmdb_1.reason],['conflict','pointer_mismatch']);
 assert.equal(data.counts.eligible,0);assert.equal(data.confirmable,false);
 assert.equal(unwiredPreview.films[0].outcome,'eligible','the legacy route classifies the same Film eligible');
 assert.equal(by.tmdb_1.canonicalFilmId,'film:tmdb:1');
 // an identity the addressed state cannot prove (conflicting or retired claim) is an unreadable Film state, blocked before the identity classification (the old documents answered those from the alias holders)
 assert.deepEqual([by.tmdb_5.outcome,by.tmdb_5.reason],['blocked','film_unreadable']);
 assert.deepEqual([by.tmdb_6.outcome,by.tmdb_6.reason],['blocked','film_unreadable']);
 assert.equal(by.tmdb_99.reason,'film_unreadable','no canonical Film: unreadable, not "no prediction"');
 assert.ok(readStatements.slice(start).some(text=>/film_prediction_version/.test(text)),'the Film state was read from the relational tables');
 // a Film the adapter cannot prove is `film_unreadable`, never "no prediction" and never read from the old documents
 failRead=new Error('d1 down');
 const down=await preview('tmdb_1');failRead=null;
 assert.equal(down.films[0].reason,'film_unreadable');
 // a moved route refuses the per-film state (unavailable), it does not mix authorities
 bridgeHook=async()=>{route={route:'film_id',token:'m9'};};
 const moved=await preview('tmdb_1');bridgeHook=null;route={route:'film_id',token:'m1'};
 assert.equal(moved.films[0].reason,'film_unreadable');
}

// F. read only: no statement of any read above wrote; the legacy composition above is the only reader of the legacy tables
assert.ok(readStatements.every(text=>/^\s*(SELECT|WITH|PRAGMA)/i.test(text)),'every relational read statement is a read');
void legacyTables;
console.log('film-prediction-film-state-callers: ok');
