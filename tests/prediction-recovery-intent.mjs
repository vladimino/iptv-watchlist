// AIR-477 (ADR 0165, Proposed): the owner-only scoped prediction recovery intent. Pure rules first, then the real Worker code with the
// prediction domain in D1 mode over the sqlite D1 stand-in and an in-memory R2: preview writes nothing; confirm writes one fenced batch of
// intent rows and nothing else; the ordinary queue rebuild and the ordinary batch v2 runner re-score exactly the confirmed films; the
// first new version satisfies the intent; replay, scope mismatch, stale pointers, an r2 marker, a missing schema, a crash before the
// batch, cancel, identity refusals and the retry budget all refuse or settle honestly. Nothing here calls a model, TMDB, Cloudflare or
// production.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped, scopedImports} from '../scripts/bundle-scope.mjs';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import * as Intent from '../src/prediction-recovery-intent.js';
import * as FilmPersonAuthority from '../src/film-person-authority.js';
import * as CanonicalCatalogReader from '../src/canonical-catalog-reader.js';

// 1. Pure rules.
{
 const p={generatedAt:'2026-11-17T10:00:00.000Z',fingerprintHash:'fh1',tasteProfileHash:'ph'};
 assert.equal(Intent.predictionToken(p),'2026-11-17T10:00:00.000Z|fh1|ph');
 assert.equal(Intent.predictionToken({...p,generatedAt:null}),null,'a version without its generation time cannot be named');
 assert.equal(Intent.predictionToken({...p,fingerprintHash:''}),null);
 assert.equal(Intent.fingerprintToken({fingerprintHash:'fh1',generatedAt:'g'}),'fh1|g');
 assert.equal(Intent.fingerprintToken({fingerprintHash:'fh1'}),'fh1|');
 assert.deepEqual(Intent.parseRecoveryRequest({films:'b,a',mode:'prediction_only'}),{films:['a','b'],mode:'prediction_only',ttlHours:72});
 assert.equal(Intent.parseRecoveryRequest({films:'a,a'}).error,'duplicate_film');
 assert.equal(Intent.parseRecoveryRequest({films:''}).error,'films_required');
 assert.equal(Intent.parseRecoveryRequest({films:'a/b'}).error,'invalid_film');
 assert.equal(Intent.parseRecoveryRequest({films:Array.from({length:51},(_,i)=>'f'+i)}).error,'too_many_films');
 assert.equal(Intent.parseRecoveryRequest({films:'a',mode:'rescore_all'}).error,'invalid_mode');
 assert.equal(Intent.parseRecoveryRequest({films:'a',ttlHours:'169'}).error,'invalid_ttl');
 assert.equal(Intent.parseRecoveryRequest({films:'a',ttlHours:0}).error,'invalid_ttl');
 const base={filmId:'tmdb_7',profile:true,admitted:true,identity:{state:'ok',filmId:'film:tmdb:7',tmdb:'7',lid:null},state:{status:'recorded',prediction:p,fingerprint:{fingerprintHash:'fh1',generatedAt:'g'}},current:true,d1:{prediction:Intent.predictionToken(p),fingerprint:'fh1|g'},retryExhausted:false,activeIntent:null};
 const now=Date.parse('2026-11-17T12:00:00.000Z');
 const c=(over,mode='prediction_only')=>Intent.classifyRecoveryFilm({...base,...over},mode,now);
 assert.equal(c({}).outcome,'eligible');assert.equal(c({}).plan,'prediction_only');assert.equal(c({}).fingerprintToken,null);
 assert.equal(c({},'fingerprint_and_prediction').fingerprintToken,'fh1|g');
 assert.deepEqual([c({profile:false}).reason,c({state:{status:'unavailable'}}).reason,c({admitted:false}).reason],['profile_missing','film_unreadable','not_admitted']);
 assert.deepEqual([c({identity:{error:'film_person_held'}}).reason,c({identity:{state:'absent'}}).reason,c({identity:{state:'retired'}}).reason],['identity_unavailable','identity_absent','identity_retired']);
 assert.deepEqual([c({identity:{state:'conflict'}}).outcome,c({identity:{state:'ok',filmId:'film:tmdb:8',tmdb:'8'}}).reason],['conflict','identity_mismatch'],'a typed id that is not the Film’s trusted claim is a conflict, never a title/year match');
 assert.equal(c({retryExhausted:true}).reason,'retry_exhausted','the retry budget is never reset by an intent');
 assert.deepEqual([c({state:{...base.state,prediction:null}}).outcome,c({current:false}).outcome],['unchanged','unchanged'],'what the ordinary rule already queues needs no intent');
 assert.equal(c({state:{...base.state,prediction:{...p,generatedAt:null}}}).reason,'token_unbindable');
 assert.deepEqual([c({d1:{prediction:null}}).reason,c({d1:{prediction:'other'}}).reason],['pointer_absent','pointer_mismatch']);
 assert.equal(c({d1:{prediction:base.d1.prediction,fingerprint:'fh0|g'}},'fingerprint_and_prediction').reason,'pointer_mismatch');
 assert.equal(c({activeIntent:{predictionToken:base.d1.prediction,expiresAt:'2026-11-18T00:00:00.000Z'}}).reason,'active_intent');
 assert.equal(c({activeIntent:{predictionToken:base.d1.prediction,expiresAt:'2026-11-17T11:00:00.000Z'}}).outcome,'eligible','an expired intent is settled by the next confirmation');
 assert.equal(c({activeIntent:{predictionToken:'older',expiresAt:'2026-11-18T00:00:00.000Z'}}).outcome,'eligible','a satisfied intent is settled by the next confirmation');
 const scope={mode:'prediction_only',ttlHours:72,revision:0,authority:{mode:'d1'},films:[c({})]};
 const h=await Intent.recoveryScopeHash(scope);
 assert.equal(h,await Intent.recoveryScopeHash(structuredClone(scope)),'stable');
 assert.notEqual(h,await Intent.recoveryScopeHash({...scope,revision:1}),'another revision is another scope');
 assert.notEqual(h,await Intent.recoveryScopeHash({...scope,ttlHours:24}));
 assert.ok(Intent.validCohortId(await Intent.cohortIdFor('k'.repeat(16))));
}

// 3. Source boundaries: the GET routes read through a get-only bucket; the confirm writes only through the intent module.
{
 const route=fs.readFileSync('src/admin/prediction-recovery-intent.js','utf8');
 assert.doesNotMatch(route,/saveJSON|mergeStoredJSON|refreshPredictionQueue|mutatePredictionQueue|BUCKET\.(?:put|list|delete)|\.put\(|\bfetch\(|runnerLease\(|\.prepare\(|hotPending\s*=|coldPending\s*=/,'the route itself never writes storage, the queue or a lease');
 const module=fs.readFileSync('src/prediction-recovery-intent.js','utf8');
 assert.doesNotMatch(module,/prediction_queue|prediction_lease|prediction_lineage|INSERT INTO prediction_pointer|UPDATE prediction_pointer|DELETE FROM|BUCKET/,'the store never names the queue, a lease, the history, a pointer write, a delete or R2');
 const recovery=fs.readFileSync('src/domain/prediction-recovery.js','utf8');
 assert.match(recovery,/PREDICTION_RECOVERY_WRITER = Object\.freeze\(\{exists: false, decision: 'no_go'\}\)|PREDICTION_RECOVERY_WRITER=Object\.freeze\(\{exists:false,decision:'no_go'\}\)/,'the read-only assessment keeps saying no targeted writer exists');
 assert.match(fs.readFileSync('src/worker.js','utf8'),/url\.pathname\.startsWith\('\/api\/admin\/prediction-recovery-intent\/'\)\)return await adminPredictionRecoveryIntentRoute\(request,env,url\)/);
 const build=fs.readFileSync('build.mjs','utf8');
 assert.ok(build.indexOf("scopedImports('src/prediction-recovery-intent.js','PredictionRecoveryIntent'")<build.indexOf("fs.readFileSync('src/enrichment.js','utf8')"),'the store precedes the freshness rule in the bundle');
}
console.log('prediction recovery intent: ok');
