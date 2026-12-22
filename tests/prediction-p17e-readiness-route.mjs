// AIR-921 (ADR 0245 P17e): the readiness of the REGISTERED internal Film aggregate route under the `film_id` Predictions route. The real built Worker (`Worker.fetch`, the real dispatch and the
// Worker-side Access JWT check of tests/get-write-audit-lib.mjs), with its ONE seam line replaced by the test seam (synthetic P11 inputs: the X1 admission relation for the real P5 planner, a
// selection context, a canonical recovery provider), over the seeded canonical Film world plus a relational prediction committed by the real P2 writer.
//  1. A healthy relational Film reaches P6 through the registered route (the Worker wires the P5 verdict itself; nothing is injected into the handler), with no legacy prediction statement.
//  2. One pin for the whole operation: a switch to `legacy` after the opening pin leaves the predictions section `route_moved` and reads no legacy prediction table; a re-token at the closing pin
//     drops the evidence; the request stays within the shared statement budget (REQUEST_STATEMENT_BUDGET, 80 since AIR-651; the bound asserted here is the tighter 40).
//     An unreadable opening pin refuses Predictions with no authority read. Every seam provider reads the caller's budgeted binding (a DB-reading context is counted; one that exhausts
//     the reservation yields no evidence and the request stays within 40 statements, half of the ceiling).
//  3. The `film_id` evidence spends a reservation of the shared budget taken before its first read: without room it reads nothing, and what it does not spend is given back.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {loadBundle,buildFilmWorld,Probe,TEAM,ADMIN_AUD,OWNER} from './get-write-audit-lib.mjs';
import {relational,SEAM_LINE,LEGACY_TABLES} from './prediction-p17e-bundle-lib.mjs';
import {PREDICTION_WIRING_LINE} from '../scripts/bundle-scope.mjs';
import {createSelectionPlanner} from '../src/film-prediction-selection.js';
import {reservedDatabase,FILM_ID_EVIDENCE_STATEMENTS} from '../src/film-readiness-composition.js';
import {createStatementBudget} from '../src/film-aggregate-resolver.js';
import {d1Standin} from './d1-standin.mjs';

const ROUTE='/api/internal/film-aggregate',BUDGET=40;
const ENV={MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER};
const bundle=await loadBundle();
assert.equal(bundle.source.split(PREDICTION_WIRING_LINE).length-1,1,'the seam line is in the bundle exactly once');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'p17e-readiness-route-'));
const seamFile=path.join(dir,'index.seam.mjs');
fs.writeFileSync(seamFile,bundle.source.replace(PREDICTION_WIRING_LINE,SEAM_LINE));
// The bundle captures its seam when it is imported: a delegate installed first forwards each call to the seam of the current probe.
let current=null;
globalThis.__P17E_SEAM__=Object.fromEntries(['route','recovery','planner','context'].map(name=>[name,(...args)=>current[name](...args)]));
const seamWorker=(await import(pathToFileURL(seamFile).href)).default;
const probe=Probe(bundle);
probe.target={worker:seamWorker,seeded:{worker:seamWorker}};

const HX=label=>crypto.createHash('sha256').update('p17e:'+label).digest('hex');
const PROVIDERS={admission:{sql:'SELECT id AS film_id,0 AS discovered_ms,1 AS eligible,1 AS model_input_ready,0 AS input_available_ms FROM film'}};
const RECOVERY={coverage:'canonical',ready:true,revision:'r1',size:0,deniesPrediction:()=>false,deniesFingerprint:()=>false,materiallyStale:()=>false,observe:async()=>({coverage:'canonical',ready:true,revision:'r1'})};
const seam=(route=async()=>({route:'film_id',token:'t1'}))=>({route,recovery:async()=>RECOVERY,
 planner:(env,db)=>createSelectionPlanner(db,{providers:PROVIDERS,verdictOf:async facts=>new Map(facts.map(fact=>[fact.filmId,{verdict:'compatible',migration:false}]))}),
 context:async()=>({now:Date.now(),profileHash:HX('profile'),profileVersion:1,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,programmeRunId:'run-1'})});

const world=await buildFilmWorld({open:true});
await relational(world.dbFile,'film:tmdb:5');
const get=async(s,id='tmdb_5')=>{
 current=s;
 const result=await probe.run(world,[ROUTE+'?id='+id,{method:'GET'}],{env:ENV,headers:{'Cf-Access-Jwt-Assertion':await probe.token({})}});
 const body=result.body?JSON.parse(result.body):null;
 return {status:result.status,body,queries:result.queries,legacy:result.texts.filter(text=>LEGACY_TABLES.test(text)&&!/sqlite_master/.test(text)),relational:result.texts.filter(text=>/\bfilm_prediction_[a-z_]+\b/.test(text)&&!/sqlite_master/.test(text))};
};

// 1. P6 through the registered route.
const healthy=await get(seam());
assert.equal(healthy.status,200,JSON.stringify(healthy.body));
assert.equal(healthy.body.predictions.status,'present');
assert.equal(healthy.body.readiness.predictionReady.value,true,'P6 through the registered Worker route: '+JSON.stringify(healthy.body.readiness.predictionReady));
assert.deepEqual(healthy.legacy,[],'no legacy prediction statement');
assert.ok(healthy.queries<=BUDGET,healthy.queries+' statements');

// 2. One pin for the whole operation.
let reads=0;await get(seam(async()=>{reads++;return {route:'film_id',token:'t1'};}));
assert.ok(reads>=3,'opening pin, section route, closing pins');
const switched=await get(seam((()=>{let n=0;return async()=>(++n>=2?{route:'legacy',token:'t1'}:{route:'film_id',token:'t1'});})()));
assert.equal(switched.status,200);
assert.equal(switched.body.predictions.status,'unavailable');assert.equal(switched.body.predictions.reason,'route_moved','a switch after the opening pin is moved, never a fresh legacy read');
assert.notEqual(switched.body.readiness.predictionReady.value,true);
assert.deepEqual(switched.legacy,[],'no legacy prediction statement after the switch');
const legacyToFilmId=await get(seam((()=>{let n=0;return async()=>(++n>=2?{route:'film_id',token:'t1'}:{route:'legacy',token:'t1'});})()));
assert.equal(legacyToFilmId.body.predictions.reason,'route_moved');assert.equal(legacyToFilmId.body.readiness.predictionReady.value,'unknown');
assert.deepEqual(legacyToFilmId.legacy.filter(text=>/prediction_pointer/.test(text)&&!/prediction_profile/.test(text)).length<=1,true,'at most the opening legacy capture; no final legacy capture after the switch');
const retoken=await get(seam((()=>{let n=0;return async()=>({route:'film_id',token:++n>=reads?'t2':'t1'});})()));
assert.equal(retoken.status,200);assert.equal(retoken.body.readiness.predictionReady.value,'unknown','a re-token at the closing pin drops the evidence');
const noContext=await get({...seam(),context:async()=>{throw new Error('context_unreadable');}});
assert.equal(noContext.body.readiness.predictionReady.value,'unknown');

// An opening pin that cannot be read refuses the Predictions section for the whole operation, whatever the route reads afterwards: no authority is read and nothing is certified.
for(const later of ['legacy','film_id']){
 const transient=await get(seam((()=>{let n=0;return async()=>{if(++n===1)throw new Error('route_unreadable');return {route:later,token:'t1'};};})()));
 assert.equal(transient.status,200);
 assert.equal(transient.body.predictions.status,'unavailable',later+': '+JSON.stringify(transient.body.predictions));
 assert.notEqual(transient.body.readiness.predictionReady.value,true);
 assert.deepEqual(transient.legacy,[],later+': no legacy prediction statement under an unreadable opening pin');
 assert.deepEqual(transient.relational,[],later+': no relational prediction statement under an unreadable opening pin');
}
// The seam's shared budget contract: a provider that reads D1 reads the caller's budgeted binding. A context that reads a few statements is counted in the request; one that would exceed the
// evidence reservation is refused there, so the request stays within 40 statements, half of REQUEST_STATEMENT_BUDGET.
{
 const reading=n=>async env=>{for(let i=0;i<n;i++)await env.DB.prepare('SELECT COUNT(*) AS n FROM film').first();return seam().context();};
 const light=await get({...seam(),context:reading(1)});
 assert.equal(light.body.readiness.predictionReady.value,true,'a context read within the reservation still certifies');
 assert.ok(light.queries===healthy.queries+1,'the provider read is the caller\'s statement: '+light.queries+' vs '+healthy.queries);
 const heavy=await get({...seam(),context:reading(30)});
 assert.equal(heavy.status,200);assert.equal(heavy.body.readiness.predictionReady.value,'unknown','a provider that exhausts the reservation yields no evidence');
 assert.ok(heavy.queries<=BUDGET,'the request stays within the shared budget: '+heavy.queries);
 const routeReads=await get(seam(async env=>{await env.DB.prepare('SELECT 1 AS x').first();return {route:'film_id',token:'t1'};}));
 assert.ok(routeReads.queries<=BUDGET&&routeReads.queries>healthy.queries,'route reads are counted in the request: '+routeReads.queries);
}

// 3. The reservation of the shared budget.
{
 const file=path.join(dir,'r.sqlite');const db=d1Standin(file);db.sql('CREATE TABLE t (x INTEGER)');
 const roomy=createStatementBudget(BUDGET);roomy.take(BUDGET-FILM_ID_EVIDENCE_STATEMENTS);
 const reserved=reservedDatabase(db,roomy,FILM_ID_EVIDENCE_STATEMENTS);
 assert.ok(reserved,'the reservation fits exactly');
 await reserved.db.prepare('SELECT x FROM t').all();
 assert.deepEqual([roomy.used,roomy.reserved],[BUDGET-FILM_ID_EVIDENCE_STATEMENTS+1,FILM_ID_EVIDENCE_STATEMENTS-1]);
 reserved.release();
 assert.deepEqual([roomy.used,roomy.reserved,roomy.available],[BUDGET-FILM_ID_EVIDENCE_STATEMENTS+1,0,FILM_ID_EVIDENCE_STATEMENTS-1],'what was not spent is given back');
 const tight=createStatementBudget(BUDGET);tight.take(BUDGET-FILM_ID_EVIDENCE_STATEMENTS+1);
 assert.equal(reservedDatabase(db,tight,FILM_ID_EVIDENCE_STATEMENTS),null,'without room nothing is reserved');
 assert.deepEqual([tight.used,tight.reserved],[BUDGET-FILM_ID_EVIDENCE_STATEMENTS+1,0]);
 const small=createStatementBudget(2);const two=reservedDatabase(db,small,2);
 await two.db.prepare('SELECT x FROM t').all();await two.db.prepare('SELECT x FROM t').all();
 await assert.rejects(()=>two.db.prepare('SELECT x FROM t').all(),/budget_exceeded/,'a read beyond the reservation is refused before it runs');
 two.release();assert.deepEqual([small.used,small.reserved],[2,0]);
 await assert.rejects(()=>reservedDatabase(db,createStatementBudget(4),2).db.prepare('INSERT INTO t VALUES (1)').run(),/readiness_write_refused/);
}
fs.rmSync(dir,{recursive:true,force:true});
console.log('prediction P17e readiness route: the registered Worker route reaches P6 under film_id; one pin for sections and capture; the evidence spends a released reservation of the shared budget');
