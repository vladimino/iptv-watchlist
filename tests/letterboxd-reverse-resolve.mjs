// AIR-824 / ADR 0241 slice S4a (DORMANT): the reverse resolve-or-import adapter (src/letterboxd-reverse-resolve.js). OFFLINE: the transport, the shared cooldown and the Watchlist-priority probe are in-process fakes; no request leaves this
// process, the REAL page parser reads REAL sanitized Letterboxd markup (tests/fixtures/air-678-letterboxd-real-markup) and invented variants of it, and the integration cases run the adapter as the `acquire` of the REAL S2 coordinator
// (src/film-admission-unified.js) on the real migration chain (a sqlite D1 stand-in). Nothing here calls the module from a live path.
// Covered: positive proof, movie vs TV, mismatch / ambiguity, malformed and partial pages, challenge / 403 / 429 / 5xx / 404 / unfollowed redirects, explicit refusal (named by the transport only), the fail-closed gates (transport,
// scope, route, priority, shared cooldown), read-first, ONE import per call, lost-reply reconciliation without replay, the caller's backoff, settled-result reuse, simultaneous LID-first / TMDB-first, refusal retention under the hold's
// own attempt, reservation expiry, and that nothing is ever derived as absence, a Film or a claim from a non-verified answer.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import {planIdentityEvidence} from '../src/identity-evidence.js';
import {admitUnified,admitUnifiedEach} from '../src/film-admission-unified.js';
import * as REVERSE from '../src/letterboxd-reverse-resolve.js';
import {REVERSE_RULE_VERSION,classifyReverseAnswer,createReverseAcquire,reverseEvidence,reverseRetryDelayMs} from '../src/letterboxd-reverse-resolve.js';

const tools=loadPageTools();
const dir='tests/fixtures/air-678-letterboxd-real-markup/';
const REAL=fs.readFileSync(dir+'movie-with-tmdb-id.html','utf8');            // toy-soldiers, lid 1Vuo, TMDB movie 10750
const TV_ZERO=fs.readFileSync(dir+'tv-zero-empty-body-id.html','utf8');
const TV=fs.readFileSync(dir+'tv-empty-body-id.html','utf8');
const LANDING='https://letterboxd.com/film/toy-soldiers/';
const headers=map=>({get:key=>map[key.toLowerCase()]??null});
const ok=(html=REAL,finalUrl=LANDING)=>({kind:'response',status:200,headers:headers({}),html,finalUrl});
const status=(code,extra={})=>({kind:'response',status:code,headers:headers(extra.headers||{}),html:extra.html||'',finalUrl:extra.finalUrl||LANDING});
const sub=(from,to,html=REAL)=>{assert.ok(html.includes(from),'fixture contains '+from);return html.replace(from,to);};
const AT='2026-12-06T10:00:00.000Z';
const classify=(answer,over={})=>classifyReverseAnswer(answer,{tmdb:'10750',tools,now:AT,...over});
const sha=text=>crypto.createHash('sha256').update(String(text)).digest('hex');

// ===== 1. the module is dormant and exports a closed surface =====
{
 assert.deepEqual(Object.keys(REVERSE).sort(),['MAX_BODY_BYTES','RETRY_CLASSES','REFUSAL_POLICIES','REVERSE_RULE_VERSION','REVERSE_SCOPE','classifyReverseAnswer','createReverseAcquire','reverseEvidence','reverseRetryDelayMs'].sort());
 const source=fs.readFileSync('src/letterboxd-reverse-resolve.js','utf8');
 assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|setTimeout|setInterval|globalThis\.fetch/.test(source.replace(/\/\/.*$/gm,'')),false,'the adapter makes no request of its own, sleeps nowhere and starts no timer');
 // AIR-825 S4b composition: the ONLY importer is the inactive Phase 1 verification module, which takes the pure classifier alone. The acquire factory (the part that sends an import and writes evidence) is referenced by no
 // shipped source: no route, job, producer, Workflow or Admin action composes `createReverseAcquire`.
 const importers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&/from\s+['"][^'"]*letterboxd-reverse-resolve/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(importers.map(file=>String(file).replace(/\\/g,'/')),['letterboxd-reverse-verification.js'],'only the inactive Phase 1 verification module imports the adapter');
 const acquireUsers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&String(file)!=='letterboxd-reverse-resolve.js'&&/createReverseAcquire/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(acquireUsers,[],'createReverseAcquire is composed nowhere');
 assert.match(fs.readFileSync('src/letterboxd-reverse-verification.js','utf8').replace(/\/\/.*$/gm,''),/import \{classifyReverseAnswer\} from '\.\/letterboxd-reverse-resolve\.js'/,'the composition imports the classifier alone');
}

// ===== 2. positive proof on the REAL markup, and everything that is not one =====
{
 const proof=await classify(ok());
 assert.deepEqual([proof.state,proof.tmdb,proof.lid,proof.slug,proof.path,proof.title,proof.observedAt],['verified','10750','1Vuo','toy-soldiers','/film/toy-soldiers/','Toy Soldiers',AT],JSON.stringify(proof));
 assert.match(proof.proofDigest,/^[0-9a-f]{64}$/);
 assert.equal((await classify(ok())).proofDigest,proof.proofDigest,'the digest is a pure function of the observed relation, not of the time');
 const evidence=await reverseEvidence(proof,{route:'watchlist_admission'});
 assert.deepEqual([evidence.row.relation,evidence.row.polarity,evidence.row.method,evidence.row.sourceRoot],['same_work','asserts','page_check',proof.proofDigest]);
 await assert.rejects(()=>reverseEvidence(proof,{route:'discovery_scan'}),error=>error.code==='film_person_invalid','a route outside the page-check routes is refused');
 await assert.rejects(()=>classifyReverseAnswer(ok(),{tmdb:'tmdb_10750',tools,now:AT}),error=>error.code==='film_person_invalid');
 // the requested movie must be the page's own
 const other=await classify(ok(),{tmdb:'10751'});
 assert.deepEqual([other.state,other.answerClass,other.reason],['conflict','mismatch','tmdb_mismatch']);
 // TV / movie: a TV type is a mismatch; the real TV controls carry no readable movie id and are unresolved, never a Film
 assert.deepEqual([await classify(ok(sub('data-tmdb-type="movie"','data-tmdb-type="tv"'))).then(r=>[r.state,r.reason])],[['conflict','tmdb_tv']]);
 for(const [name,html,landing,tmdb] of [['tv-zero',TV_ZERO,'https://letterboxd.com/film/twin-peaks-the-return/','603'],['tv',TV,'https://letterboxd.com/film/the-beatles-get-back/','128876']]){
  const out=await classify(ok(html,landing),{tmdb});
  assert.deepEqual([out.state,out.answerClass,out.reason],['unresolved','unreadable','tmdb_missing'],name);
 }
 // ambiguity: two movie ids, two lids, og:url and landing disagree, a contradicting legacy shortlink or canonical field, two years
 assert.deepEqual(await classify(ok(sub('</body>','<div data-tmdb-id="10751"></div></body>'))).then(r=>[r.state,r.reason]),['conflict','tmdb_multiple']);
 assert.deepEqual(await classify(ok(sub('<input id="url-field-film-0"','<input id="url-field-film-1" type="text" value="https://boxd.it/Zz9" readonly><input id="url-field-film-0"'))).then(r=>[r.state,r.reason]),['conflict','lid_conflict']);
 assert.deepEqual(await classify(ok(sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://letterboxd.com/film/other-film/"'))).then(r=>[r.state,r.reason]),['conflict','og_url_disagrees_with_landing']);
 assert.deepEqual(await classify(ok(sub('<head>','<head><link rel="shortlink" href="https://boxd.it/Zz9">'))).then(r=>[r.state,r.reason]),['conflict','lid_conflict']);
 assert.deepEqual(await classify(ok(sub('<head>','<head><link rel="canonical" href="https://letterboxd.com/film/other-film/">'))).then(r=>[r.state,r.reason]),['conflict','og_url_conflict']);
 // malformed and partial pages never verify and never read as absence
 assert.deepEqual(await classify(ok(REAL.slice(0,REAL.length-400))).then(r=>[r.state,r.reason]),['unresolved','truncated_body']);
 assert.deepEqual(await classify(ok('')).then(r=>[r.state,r.reason]),['unresolved','body_missing']);
 assert.deepEqual(await classify(ok('<html><body>nothing</body></html>')).then(r=>[r.state,r.answerClass]),['unresolved','unreadable']);
 assert.deepEqual(await classify(ok(REAL.replace(/<input id="url-field-film-0"[^>]*>/,''))).then(r=>[r.state,r.reason]),['unresolved','lid_absent']);
 assert.deepEqual(await classify(ok(REAL.replace(/<meta property="og:url"[^>]*>/,''))).then(r=>[r.state,r.reason]),['unresolved','og_url_absent']);
 assert.deepEqual(await classify(ok(sub('value="https://boxd.it/1Vuo"','value="https://elsewhere.test/1Vuo"'))).then(r=>[r.state,r.reason]),['unresolved','lid_invalid']);
 assert.deepEqual(await classify(ok(REAL+'x'.repeat(REVERSE.MAX_BODY_BYTES))).then(r=>[r.state,r.reason]),['unresolved','body_too_large']);
 // a final URL that is not a film landing (an unfollowed redirect, a search page, a foreign host) is not read
 for(const url of ['https://letterboxd.com/tmdb/10750','https://letterboxd.com/film/toy-soldiers/?x=1','https://example.test/film/toy-soldiers/','not a url',null])
  assert.deepEqual(await classify(ok(REAL,url)).then(r=>[r.state,r.reason]),['unresolved','not_a_landing'],String(url));
 assert.deepEqual(await classify(status(302,{headers:{location:'/film/toy-soldiers/'}})).then(r=>[r.state,r.reason]),['unresolved','status_302']);
 // an unknown shape is unreadable, not an error
 for(const bad of [null,undefined,'x',[],{},{kind:'response'},{kind:'surprise'}])assert.equal((await classify(bad)).state,'unresolved',JSON.stringify(bad));
}

// ===== 3. transport stops, generic 404, pending, failures, explicit refusal =====
{
 const stop=async(answer,expected)=>{const out=await classify(answer);assert.deepEqual([out.state,out.answerClass,out.retry,out.stop===true],expected,JSON.stringify(out));return out;};
 await stop(status(429),['unresolved','rate_limited','transport',true]);
 await stop(status(403),['unresolved','forbidden','transport',true]);
 await stop({kind:'response',status:200,headers:headers({'cf-mitigated':'challenge'}),html:'<html></html>',finalUrl:LANDING},['unresolved','challenge','transport',true]);
 await stop(status(503),['unresolved','server_error','transport',false]);
 await stop(status(404),['unresolved','not_found','gone',false]);
 await stop(status(410),['unresolved','not_found','gone',false]);
 await stop({kind:'pending'},['unresolved','import_pending','transport',false]);
 await stop({kind:'failure',cause:'timeout'},['unresolved','timeout','transport',false]);
 await stop({kind:'failure',cause:'network'},['unresolved','transport','transport',false]);
 // a transport-declared typed stop keeps stop/until/reason through classification (AIR-825 round 2); a plain failure stays a non-stop unresolved
 {
  const typed=await classify({kind:'failure',cause:'network',stop:true,until:1893456000000,reason:'yield_to_watchlist',retry:'not_now'});
  assert.deepEqual([typed.state,typed.reason,typed.retry,typed.stop,typed.until],['unresolved','yield_to_watchlist','not_now',true,1893456000000]);
  const bare=await classify({kind:'failure',cause:'network',stop:true});
  assert.deepEqual([bare.retry,bare.stop,bare.until],['transport',true,null]);
 }
 // a generic 404 and every non-verified class carry no absence and no Film signal
 for(const answer of [status(404),status(500),{kind:'pending'},{kind:'failure',cause:'timeout'}]){const out=await classify(answer);assert.equal('proven_absent' in out||out.state==='verified'||out.state==='refused',false,JSON.stringify(out));}
 // ONLY the transport's own named policy refusal is a typed refusal, whatever the body says
 const refused=await classify({kind:'refusal',policy:'adult'});
 assert.deepEqual([refused.state,refused.answerClass,refused.policy,refused.retry],['refused','refused','adult','definite']);
 assert.equal((await classify({kind:'refusal',policy:'adult'})).digest,refused.digest,'the same refusal is one digest (one ledger row, keep-first)');
 assert.notEqual((await classify({kind:'refusal',policy:'video'})).digest,refused.digest);
 assert.equal((await classify({kind:'refusal',policy:'because I said so'})).state,'unresolved','an unknown policy is never a refusal');
 assert.equal((await classify({kind:'response',status:200,headers:headers({}),html:'<html><body>This film cannot be imported (Adult)</body></html>',finalUrl:LANDING})).state,'unresolved','a refusal is never inferred from page text');
 // `not_imported` no longer exists in the contract (owner decision 2026-12-13): it is an unknown answer shape, never a permission for anything
 assert.deepEqual([(await classify({kind:'not_imported'})).state,(await classify({kind:'not_imported'})).reason],['unresolved','answer_shape_unknown']);
 // backoff: the accepted classes, bounded
 assert.deepEqual([1,2,3,6,7,50].map(n=>reverseRetryDelayMs('transport',n)/60000),[15,30,60,480,480,480]);
 assert.deepEqual([1,2,3,5,9].map(n=>reverseRetryDelayMs('definite',n)/3600000),[12,24,48,48,48]);
 assert.deepEqual([reverseRetryDelayMs('not_now',3),reverseRetryDelayMs('transport',0)/60000],[0,15]);
}

// ===== 4. the acquire: fail-closed gates, call order, read first, one import, reconciliation =====
const fakeCooldown=({mode='enforce',skip=false}={})=>{const log=[];return {log,async peek(scope){log.push(['peek',scope]);return {mode,skip,until:skip?'2026-12-06T11:00:00.000Z':null,reason:skip?'rate_limited':null};},async after(scope,response){log.push(['after',scope,response.status]);return null;}};};
const script=(reads,imports)=>{const calls=[];const queue={readState:[...reads],resolveOrImport:[...imports]};
 const make=name=>async arg=>{calls.push(name);assert.equal(arg.tmdb,'10750');const next=queue[name].shift();if(next===undefined)throw new Error(name+' was called more often than scripted');if(next instanceof Error)throw next;return typeof next==='function'?next():next;};
 return {authorized:true,scope:'letterboxd',calls,readState:make('readState'),resolveOrImport:make('resolveOrImport')};};
const baseOptions=over=>({tmdb:'10750',route:'watchlist_admission',tools,cooldown:fakeCooldown(),yieldToWatchlist:async()=>false,now:()=>AT,...over});
const run=async(transport,over={})=>createReverseAcquire(baseOptions({transport,...over}))({requestId:'req-1',attempt:1});
{
 // fail closed BEFORE any call
 const never=script([],[]);
 const gates=[
  ['no transport',{transport:undefined},'transport_not_authorized'],
  ['transport not authorized',{transport:{...never,authorized:false}},'transport_not_authorized'],
  ['transport authorized by a truthy string',{transport:{...never,authorized:'yes'}},'transport_not_authorized'],
  ['wrong scope',{transport:{...never,scope:'tmdb'}},'transport_not_authorized'],
  ['no import operation',{transport:{authorized:true,scope:'letterboxd',readState:never.readState}},'transport_not_authorized'],
  ['route outside the page-check routes',{route:'discovery_scan'},'route_not_allowed'],
  ['no route',{route:undefined},'route_not_allowed'],
  ['invalid movie id',{tmdb:'tmdb_10750'},'invalid_tmdb'],
  ['no page tools',{tools:undefined},'page_tools_missing'],
  ['no priority probe',{yieldToWatchlist:undefined},'priority_not_provided'],
  ['no cooldown',{cooldown:undefined},'cooldown_not_provided'],
  ['cooldown off',{cooldown:fakeCooldown({mode:'off'})},'cooldown_not_enforced'],
  ['cooldown only observing',{cooldown:fakeCooldown({mode:'observe'})},'cooldown_not_enforced'],
 ];
 for(const [name,over,reason] of gates){
  const out=await createReverseAcquire(baseOptions({transport:never,...over}))({requestId:'r',attempt:1});
  assert.deepEqual([out.ok,out.reason,out.calls],[false,reason,{read:0,import:0}],name+': '+JSON.stringify(out));
 }
 assert.deepEqual(never.calls,[],'no gate ever reached the transport');
 // disabled by default: an adapter built with nothing makes no call and fails closed
 assert.equal((await createReverseAcquire()({requestId:'r',attempt:1})).ok,false);
 // Watchlist priority: yields with no request and no cooldown read beyond the gate order
 const yielded=script([],[]);
 const y=await run(yielded,{yieldToWatchlist:async()=>true});
 assert.deepEqual([y.ok,y.reason,y.retry,y.calls],[false,'yield_to_watchlist','not_now',{read:0,import:0}]);
 assert.deepEqual(yielded.calls,[]);
 // an enforced cooldown in force: no request
 const cooling=script([],[]);
 const c=await run(cooling,{cooldown:fakeCooldown({skip:true})});
 assert.deepEqual([c.ok,c.reason,c.retry,c.until,cooling.calls],[false,'upstream_cooldown','transport','2026-12-06T11:00:00.000Z',[]]);
}
{
 // THE FIRST IMPORT IS DIRECT: no read, no search and no recognizer precedes it (owner decision 2026-12-13, AIR-825)
 const u=script([],[ok()]);
 const imported=await run(u);
 assert.equal(imported.ok,true,JSON.stringify(imported));
 assert.deepEqual([imported.pair.tmdb,imported.pair.lid,imported.pair.kind,imported.pair.sourceCode,imported.calls,u.calls],['10750','1Vuo','page_check','1Vuo',{read:0,import:1},['resolveOrImport']]);
 assert.equal(imported.evidence.row.sourceRoot,imported.pair.proofDigest);
 assert.equal('importSent' in imported||'priorImport' in imported,false,'a verified answer carries no retry handoff');
 // LOST REPLY of the import: ONE read-only reconciliation finds the landing; the import is never replayed
 for(const lost of [{kind:'failure',cause:'timeout'},new Error('socket hang up'),status(503),{kind:'pending'},{kind:'not_imported'}]){
  const l=script([ok()],[lost]);
  const found=await run(l);
  assert.equal(found.ok,true,JSON.stringify([lost,found]));
  assert.deepEqual([found.calls,l.calls],[{read:1,import:1},['resolveOrImport','readState']],'reconciled by reading, never by a second import');
 }
 // the reconciliation still sees nothing / pending: unresolved, import sent, NO replay, no absence claim; retry is the caller's under backoff
 for(const after of [{kind:'pending'},status(503),status(404),{kind:'failure',cause:'network'}]){
  const l=script([after],[{kind:'failure',cause:'timeout'}]);
  const out=await run(l);
  assert.deepEqual([out.ok,out.reason,out.importSent,out.importOutcome,out.retry,out.calls],[false,'timeout',true,'unknown','transport',{read:1,import:1}],JSON.stringify([after,out]));
  assert.deepEqual(l.calls,['resolveOrImport','readState']);
  assert.equal(JSON.stringify(out).includes('proven_absent'),false);
 }
 // a 429 / 403 / challenge from the import: written to the shared cooldown ONCE, and nothing is read or sent after it
 for(const [stopAnswer,reason] of [[status(429),'rate_limited'],[status(403),'forbidden'],[{kind:'response',status:200,headers:headers({'cf-mitigated':'challenge'}),html:'<html></html>',finalUrl:LANDING},'challenge']]){
  const cd=fakeCooldown(),onImport=script([],[stopAnswer]);
  const b=await run(onImport,{cooldown:cd});
  assert.deepEqual([b.ok,b.reason,b.importSent,onImport.calls],[false,reason,true,['resolveOrImport']],'no reconciliation read after a cooldown signal: the scope is paused');
  assert.equal(cd.log.filter(item=>item[0]==='after').length,1,'recorded once in the shared cooldown');
  // the same signal on the read of a caller that holds a prior record stops it at once too
  const cd2=fakeCooldown(),onRead=script([stopAnswer],[]);
  const a=await run(onRead,{cooldown:cd2,priorImport:{sent:true,at:'2026-12-06T09:30:00.000Z',streak:1}});
  assert.deepEqual([a.ok,a.reason,a.calls,onRead.calls],[false,reason,{read:1,import:0},['readState']]);
  assert.equal(cd2.log.filter(item=>item[0]==='after').length,1);
 }
 // a verified answer from the IMPORT that names another movie is a conflict, not a reconciliation
 const wrong=script([],[ok(sub('data-tmdb-id="10750"','data-tmdb-id="10751"'))]);
 const w=await run(wrong);
 assert.deepEqual([w.ok,w.outcome,w.answerClass,w.reason,w.importSent,wrong.calls],[false,'conflict','mismatch','tmdb_mismatch',true,['resolveOrImport']]);
 // the caller's own record of an earlier import that may have been sent: ONE read, NEVER a second import (also across a restart), in or past the backoff
 const prior={sent:true,at:'2026-12-06T09:55:00.000Z',streak:1};
 const held=script([status(404)],[]);
 const backoff=await run(held,{priorImport:prior});
 assert.deepEqual([backoff.ok,backoff.reason,backoff.until,backoff.calls,held.calls],[false,'import_backoff','2026-12-06T10:10:00.000Z',{read:1,import:0},['readState']]);
 const due=script([status(404)],[]);
 const unconfirmed=await run(due,{priorImport:{sent:true,at:'2026-12-06T09:30:00.000Z',streak:1}});
 assert.deepEqual([unconfirmed.ok,unconfirmed.reason,unconfirmed.importSent,unconfirmed.importOutcome,unconfirmed.calls,due.calls],[false,'import_unconfirmed',true,'unknown',{read:1,import:0},['readState']],'a read that finds nothing is no proof of absence and never authorizes a second import: '+JSON.stringify(unconfirmed));
 // a landing found by the read settles it before any of that
 const seen=script([ok()],[]);
 assert.equal((await run(seen,{priorImport:prior})).ok,true);
 assert.deepEqual(seen.calls,['readState']);
 // an uncertain read never imports, whatever it answers
 for(const first of [status(503),{kind:'failure',cause:'network'},{kind:'pending'},status(404),ok('<html></html>')]){
  const r=script([first],[]);
  const out=await run(r,{priorImport:{sent:true,at:'2026-12-06T09:30:00.000Z',streak:1}});
  assert.deepEqual([out.ok,out.calls,r.calls],[false,{read:1,import:0},['readState']],JSON.stringify(first));
 }
}

// ===== 4b. the gates are read immediately before EACH request, exactly (review of the side-effect boundary) =====
{
 const live=(over={})=>{const state={skip:false,due:false,mode:'enforce',...over};
  const cooldown={log:[],async peek(){this.log.push('peek');return {mode:state.mode,skip:state.skip,until:state.skip?'2026-12-06T11:00:00.000Z':null,reason:null};},async after(){return null;}};
  return {state,cooldown,yieldToWatchlist:async()=>state.due};};
 const flip=(g,change,answer)=>async()=>{Object.assign(g.state,change);return answer;};
 // the FIRST request is the import: its gates are read immediately before the send, so a cooldown or a due Watchlist check refuses it with no call at all (the gate tests above), and a gate that
 // flips while the import is awaited is caught before the reconciliation read below
 // the import was sent; the cooldown appears (or Watchlist falls due) before the reconciliation: the reconciling read is NOT sent and the sent import stays represented with its handoff
 for(const [name,change,reason] of [['cooldown',{skip:true},'upstream_cooldown'],['watchlist',{due:true},'yield_to_watchlist']]){
  const g=live(),t=script([],[flip(g,change,{kind:'failure',cause:'timeout'})]);
  const out=await run(t,{cooldown:g.cooldown,yieldToWatchlist:g.yieldToWatchlist});
  assert.deepEqual([out.ok,out.reason,out.calls,out.importSent,out.importOutcome,t.calls],[false,reason,{read:0,import:1},true,'unknown',['resolveOrImport']],name+': '+JSON.stringify(out));
  assert.deepEqual([out.priorImport.sent,out.priorImport.at,out.priorImport.streak],[true,AT,1],name+': the handoff the caller must keep');
 }
 // a gate that is malformed, throws or is not exactly `false` / `skip:false` + enforce never authorizes a request (first request or a later one)
 for(const bad of ['false','no',undefined,null,1,0,{}]){
  const t=script([],[]);
  const out=await run(t,{yieldToWatchlist:async()=>bad});
  assert.deepEqual([out.ok,out.reason,t.calls],[false,'priority_invalid',[]],JSON.stringify(bad));
 }
 assert.equal((await run(script([],[]),{yieldToWatchlist:async()=>{throw new Error('x');}})).reason,'priority_invalid');
 for(const [name,gate,reason] of [['no skip',{mode:'enforce'},'cooldown_invalid'],['skip a string',{mode:'enforce',skip:'no'},'cooldown_invalid'],['null',null,'cooldown_invalid'],['no mode',{skip:false},'cooldown_invalid'],['observe',{mode:'observe',skip:false},'cooldown_not_enforced']]){
  const t=script([],[]);
  const out=await run(t,{cooldown:{async peek(){return gate;},async after(){return null;}}});
  assert.deepEqual([out.ok,out.reason,t.calls],[false,reason,[]],name+': '+JSON.stringify(out));
 }
 assert.equal((await run(script([],[]),{cooldown:{async peek(){throw new Error('x');},async after(){return null;}}})).reason,'cooldown_invalid');
 {
  let n=0;const t=script([],[status(503)]);
  const out=await run(t,{cooldown:{async peek(){n++;return n===1?{mode:'enforce',skip:false}:{mode:'enforce'};},async after(){return null;}}});
  assert.deepEqual([out.ok,out.reason,out.calls,out.importSent,t.calls],[false,'cooldown_invalid',{read:0,import:1},true,['resolveOrImport']],'a malformed gate answer before the reconciliation read does not authorize it, and the sent import stays represented');
 }
 // a caller's prior import state that is invalid can never authorize an import; a landing that the read finds still verifies
 for(const bad of [{sent:'true',at:AT,streak:1},{at:AT,streak:1},{sent:false,at:AT,streak:1},{},{sent:1,at:AT,streak:1},{sent:true,at:'garbage',streak:1},{sent:true,streak:1},{sent:true,at:AT,streak:0},{sent:true,at:AT,streak:1.5},{sent:true,at:AT},'sent',[]]){
  const t=script([status(404)],[]);
  const out=await run(t,{priorImport:bad});
  assert.deepEqual([out.ok,out.reason,out.calls.import,t.calls],[false,'prior_import_invalid',0,['readState']],JSON.stringify(bad)+' '+JSON.stringify(out));
  const seen=await run(script([ok()],[]),{priorImport:bad});
  assert.equal(seen.ok,true,'read-only reconciliation of a verified landing is still allowed: '+JSON.stringify(bad));
 }
 {const t=script([status(404)],[]);const out=await run(t,{priorImport:{sent:true,at:AT,streak:1},now:()=>'garbage'});assert.deepEqual([out.ok,out.reason,out.calls.import],[false,'clock_invalid',0]);}
 // the FIRST import (no prior record) validates the timestamp it will record before the send and before the count grows: nothing is sent
 for(const bad of ['garbage',undefined,null,42,'']){
  const t=script([],[status(503)]);
  const out=await run(t,{now:()=>bad});
  assert.deepEqual([out.ok,out.reason,out.calls.import,out.importSent,t.calls],[false,'clock_invalid',0,false,[]],String(bad)+' '+JSON.stringify(out));
 }
 // a failure of the handling AFTER the send keeps the handoff: typed and non-terminal, or (systemic) rethrown carrying it
 {
  const t=script([],[status(503)]);
  const out=await run(t,{cooldown:{async peek(){return {mode:'enforce',skip:false};},async after(){throw new Error('cooldown store broke');}}});
  assert.deepEqual([out.ok,out.reason,out.importSent,out.importOutcome,out.priorImport.sent,out.calls],[false,'acquire_failed',true,'unknown',true,{read:0,import:1}],JSON.stringify(out));
  const u=script([],[status(503)]);
  await assert.rejects(()=>run(u,{cooldown:{async peek(){return {mode:'enforce',skip:false};},async after(){throw Object.assign(new Error('x'),{code:'film_person_fence'});}}}),error=>error.code==='film_person_fence'&&error.importSent===true&&error.priorImport.sent===true&&error.priorImport.streak===1);
 }
 // the handoff of a SENT import: a first import hands over `{sent, at, streak:1}`; a caller that already holds a record only reconciles, sends nothing and invents no new record
 {
  const first=await run(script([status(404)],[{kind:'failure',cause:'timeout'}]));
  assert.deepEqual([first.importSent,first.priorImport.streak,first.priorImport.at],[true,1,AT]);
  const t=script([status(404)],[]);
  const out=await run(t,{priorImport:{sent:true,at:'2026-12-06T08:00:00.000Z',streak:2}});
  assert.deepEqual([out.ok,out.reason,out.importSent,out.priorImport,out.calls,t.calls],[false,'import_unconfirmed',true,{sent:true,at:'2026-12-06T08:00:00.000Z',streak:2},{read:1,import:0},['readState']],'the existing record is returned unchanged (no new stamp, no new streak)');
 }
}

// ===== 5. integration with the REAL S2 coordinator (a sqlite D1 stand-in on the real migration chain) =====
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-reverse-resolve-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const migrations=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,migrations.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
const STAMP='2026-11-25T10:00:00.000Z';
let copies=0;
const fresh=(options)=>{
 const file=path.join(root,'u-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const db=d1Standin(file,options);
 return {file,db,env:{DB:db}};
};
const nowIso=()=>new Date().toISOString();
const films=file=>rows(file,'SELECT id FROM film ORDER BY id').map(row=>row.id);
const claims=file=>rows(file,'SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id ORDER BY film_id,scheme,value');
const receipts=file=>rows(file,'SELECT operation_key,state,error_class FROM canonical_write_receipt ORDER BY created_at,request_id').map(row=>row.operation_key+':'+row.state);
const ledger=file=>rows(file,'SELECT relation,polarity,subject_kind,subject_value,answer_class,rule_version,route,source_scope,film_id FROM film_identity_evidence ORDER BY seq');
const snapshot=file=>JSON.stringify([films(file),claims(file),receipts(file),ledger(file),rows(file,'SELECT * FROM film_rated_admission'),rows(file,'SELECT kind,id,revision FROM canonical_revision ORDER BY kind,id')]);
const FID='film:tmdb:10750';
const reverse=(transport,over={})=>createReverseAcquire(baseOptions({transport,now:nowIso,...over}));
const admit=(env,transport,over={},extra={})=>admitUnified(env,{tmdb:'10750',now:nowIso,acquire:reverse(transport,over),...extra});
{
 // positive: TMDB-first through the reverse adapter mints under S2's ONE commit with both verified claims, the proof digest and the page check
 const f=fresh();
 const t=script([],[ok()]);
 const out=await admit(f.env,t);
 assert.deepEqual([out.outcome,out.id,out.added,out.upgraded],['admitted',FID,['tmdb','letterboxd'],true],JSON.stringify(out));
 assert.deepEqual(films(f.file),[FID]);
 assert.deepEqual(claims(f.file).map(row=>row.scheme+'|'+row.value+'|'+row.trusted+'|'+row.conflicting),['letterboxd|1Vuo|1|0','tmdb|10750|1|0']);
 assert.deepEqual(receipts(f.file).sort(),['admission:lid:1Vuo:applied','admission:tmdb:10750:abandoned','admission:tmdb:10750:applied']);
 assert.deepEqual(ledger(f.file).map(row=>[row.relation,row.polarity,row.subject_kind,row.subject_value,row.film_id]),[['same_work','asserts','letterboxd_lid','1Vuo',FID]]);
 const digest=claims(f.file).length&&rows(f.file,"SELECT provenance_json FROM film_external_id WHERE scheme='letterboxd'")[0].provenance_json;
 assert.ok(digest.includes((await classify(ok())).proofDigest),'the exact proof digest of the landing is recorded on the claim');
 assert.deepEqual(t.calls,['resolveOrImport'],'the first import is direct: no search, no read first');
 // SETTLED RESULT REUSE: the pair is complete on an owner, so a second TMDB-first attempt is answered from D1 and the transport is never touched
 const before=snapshot(f.file),again=script([],[]);
 const second=await admit(f.env,again);
 assert.deepEqual([second.outcome,second.fromD1,again.calls],['present',true,[]]);
 assert.equal(snapshot(f.file),before,'a settled relation is never re-requested and writes nothing');
}
{
 // every non-verified answer: no Film, no claim, no evidence, no receipt left reserved, the hold released, the answer is a typed source_unavailable
 const NOT_A_LANDING=ok(REAL.slice(0,REAL.length-300));
 const cases=[
  ['challenge',[],[status(200,{headers:{'cf-mitigated':'challenge'}})]],
  ['429',[],[status(429)]],
  ['generic 404',[status(404)],[status(404)]],
  ['5xx',[status(502)],[status(502)]],
  ['pending import',[{kind:'pending'}],[{kind:'pending'}]],
  ['TV page',[],[ok(TV,'https://letterboxd.com/film/the-beatles-get-back/')]],
  ['mismatching movie',[],[ok(sub('data-tmdb-id="10750"','data-tmdb-id="10751"'))]],
  ['partial page',[NOT_A_LANDING],[NOT_A_LANDING]],
  ['malformed page',[ok('<html><body>x</body></html>')],[ok('<html><body>x</body></html>')]],
  ['og:url disagrees',[],[ok(sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://letterboxd.com/film/x/"'))]],
 ];
 for(const [name,reads,imports] of cases){
  const f=fresh(),t=script(reads,imports);
  const out=await admit(f.env,t);
  assert.equal(out.outcome,'source_unavailable',name+': '+JSON.stringify(out));
  assert.deepEqual([films(f.file),claims(f.file),ledger(f.file)],[[],[],[]],name+': no Film, no claim, no evidence');
  assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,0,name+': the hold is released');
  assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,0,name);
  assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_rated_admission')[0].n,0);
 }
}
{
 // an explicit refusal named by the transport: recorded as TYPED evidence under the hold's own attempt (S3c), never a Film, never a claim, never absence; replay is keep-first
 const f=fresh();
 const t=script([],[{kind:'refusal',policy:'adult'}]);
 const out=await admit(f.env,t,{coverageEpoch:'epoch:1',env:f.env});
 assert.equal(out.outcome,'source_unavailable',JSON.stringify(out));
 assert.deepEqual([out.detail.outcome,out.detail.answerClass,out.detail.refusalRecorded],['refused','refused',true],JSON.stringify(out.detail));
 assert.deepEqual(films(f.file),[]);assert.deepEqual(claims(f.file),[]);
 assert.deepEqual(ledger(f.file),[{relation:'lookup_answer',polarity:'restricts',subject_kind:'tmdb_movie',subject_value:'10750',answer_class:'refused',rule_version:REVERSE_RULE_VERSION,route:'watchlist_admission',source_scope:'epoch:1',film_id:null}]);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,0,'the hold is released, the refusal spent no attempt');
 const again=await admit(f.env,script([],[{kind:'refusal',policy:'adult'}]),{coverageEpoch:'epoch:1',env:f.env});
 assert.equal(again.detail.refusalRecorded,true);
 assert.equal(ledger(f.file).length,1,'the same refusal is one row (keep-first)');
 // a later verified relation still attaches normally: a refusal is not permission to mint and not a bar either
 const verified=await admit(f.env,script([],[ok()]));
 assert.equal(verified.outcome,'admitted',JSON.stringify(verified));
 // without the epoch or the writer's environment the refusal is returned UNRECORDED, never silently dropped
 const g=fresh();
 const bare=await admit(g.env,script([],[{kind:'refusal',policy:'video'}]));
 assert.deepEqual([bare.detail.outcome,bare.detail.refusalRecorded,bare.detail.refusalNotRecorded],['refused',false,'no_attempt_or_epoch']);
 assert.deepEqual(ledger(g.file),[]);
 // a recording failure of one Film is not systemic and is reported; a systemic code propagates and stops the pass
 const h=fresh();
 const soft=await admit(h.env,script([],[{kind:'refusal',policy:'tv'}]),{coverageEpoch:'epoch:1',env:h.env,recordRefusal:async()=>{throw Object.assign(new Error('x'),{code:'film_person_precondition'});}});
 assert.deepEqual([soft.outcome,soft.detail.refusalRecorded,soft.detail.refusalNotRecorded],['source_unavailable',false,'film_person_precondition']);
 await assert.rejects(()=>admit(h.env,script([],[{kind:'refusal',policy:'tv'}]),{coverageEpoch:'epoch:1',env:h.env,recordRefusal:async()=>{throw Object.assign(new Error('x'),{code:'film_person_fence'});}}),error=>error.code==='film_person_fence');
}
{
 // lost reply of the import, reconciled by READING: one import, the Film is admitted once
 const f=fresh(),t=script([ok()],[new Error('connection reset after the request was sent')]);
 const out=await admit(f.env,t);
 assert.deepEqual([out.outcome,t.calls],['admitted',['resolveOrImport','readState']],JSON.stringify(out));
 assert.deepEqual(films(f.file),[FID]);
 // a lost reply that cannot be reconciled leaves nothing written and the pair is owed to the caller under backoff
 const g=fresh(),u=script([status(404)],[{kind:'failure',cause:'timeout'}]);
 const lost=await admit(g.env,u);
 assert.deepEqual([lost.outcome,lost.detail.importSent,lost.detail.importOutcome,u.calls.filter(name=>name==='resolveOrImport').length],['source_unavailable',true,'unknown',1]);
 assert.deepEqual([films(g.file),claims(g.file),ledger(g.file)],[[],[],[]]);
}
{
 // the shared ledger veto and the claim guards hold at the commit: a landing that names an owner elsewhere is a conflict, nothing is written
 const f=fresh();
 sqlite(f.file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:other',1,'Seed','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:other','letterboxd','1Vuo',1,0,'{}');INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdbowner',1,'Seed','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdbowner','tmdb','10750',1,0,'{}');");
 const before=snapshot(f.file);
 const out=await admit(f.env,script([],[ok()]));
 assert.equal(out.outcome,'conflict',JSON.stringify(out));
 assert.equal(snapshot(f.file).includes('film:tmdb:10750'),false,'split owners never mint');
 void before;
 // a ledger refutation of the pair vetoes the commit
 const g=fresh();
 sqlite(g.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('1')+"','film:x','letterboxd_lid','1Vuo','same_work','tmdb_movie','10750','refutes','owner_action','owner_statement','"+sha('2')+"','owner','"+STAMP+"','live','req1','"+STAMP+"')");
 const vetoed=await admit(g.env,script([],[ok()]));
 assert.notEqual(vetoed.outcome,'admitted',JSON.stringify(vetoed));
 assert.deepEqual(films(g.file),[]);
}
{
 // SIMULTANEOUS: a LID-first attempt of the same pair arrives while the TMDB-first attempt holds the movie key: it is in_flight, the adapter's own work proceeds, one Film
 const f=fresh();
 let racer=null;
 const t=script([],[async()=>{
  const pair={tmdb:'10750',lid:'1Vuo',kind:'page_check',proofDigest:(await classify(ok())).proofDigest,title:'Toy Soldiers',year:1991};
  racer=await admitUnified(f.env,{pair,evidence:await reverseEvidence(await classify(ok()),{route:'ratings_diary'}),now:nowIso});
  return ok();
 }]);
 const out=await admit(f.env,t);
 assert.equal(racer.outcome,'wait',JSON.stringify(racer));
 assert.equal(out.outcome,'admitted',JSON.stringify(out));
 assert.deepEqual(films(f.file),[FID]);assert.equal(claims(f.file).length,2);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,0);
 // LID-first already admitted this pair: the TMDB-first attempt is answered from D1 and never reaches the transport
 const g=fresh();
 const proof=await classify(ok());
 const pair={tmdb:'10750',lid:'1Vuo',kind:'page_check',proofDigest:proof.proofDigest,title:proof.title,year:proof.year};
 assert.equal((await admitUnified(g.env,{pair,evidence:await reverseEvidence(proof,{route:'ratings_diary'}),now:nowIso})).outcome,'admitted');
 const idle=script([],[]);
 const present=await admit(g.env,idle);
 assert.deepEqual([present.outcome,present.fromD1,idle.calls],['present',true,[]]);
}
{
 // RESERVATION EXPIRY: the attempt of the held pair expires between the reservation and the commit; a competitor abandoned it, the WHOLE batch rolls back, and the next attempt commits
 let abandoned=false;
 const f=fresh();
 f.env.DB=d1Standin(f.file,{onBatch:async statements=>{
  if(!abandoned&&statements.some(item=>/^\s*INSERT INTO film \(/i.test(item.text))){
   abandoned=true;
   sqlite(f.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE operation_key='admission:lid:1Vuo' AND state='pending'");
  }
 }});
 const first=await admit(f.env,script([],[ok()]));
 assert.equal(abandoned,true);
 assert.equal(first.outcome,'admitted',JSON.stringify(first));
 assert.deepEqual(films(f.file),[FID]);
}
{
 // no priority is ever taken by this adapter: with a due Watchlist check the hold is released and nothing is requested, no Film, no refusal row
 const f=fresh(),t=script([],[]);
 const out=await admit(f.env,t,{yieldToWatchlist:async()=>true});
 assert.deepEqual([out.outcome,out.detail.reason,out.detail.retry,t.calls],['source_unavailable','yield_to_watchlist','not_now',[]]);
 assert.deepEqual([films(f.file),ledger(f.file)],[[],[]]);
 assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='pending'")[0].n,0);
 // disabled by default: no transport, no call, fail closed
 const g=fresh();
 const none=await admitUnified(g.env,{tmdb:'10750',now:nowIso,acquire:createReverseAcquire({tmdb:'10750',route:'watchlist_admission',tools})});
 assert.deepEqual([none.outcome,none.detail.reason],['source_unavailable','transport_not_authorized']);
 // absence is never enabled: the adapter derives no `proven_absent` anywhere
 assert.equal(fs.readFileSync('src/letterboxd-reverse-resolve.js','utf8').replace(/\/\/.*$/gm,'').includes('proven_absent'),false);
}
{
 // the retry handoff survives an UNCONFIRMED release (real S2): import timeout, inconclusive reconciliation, a competitor superseded the hold so the release cannot be confirmed
 const f=fresh();
 const t=script([status(404)],[{kind:'failure',cause:'timeout'}]);
 const inner=reverse(t);
 const out=await admitUnified(f.env,{tmdb:'10750',now:nowIso,acquire:async ctx=>{
  const answer=await inner(ctx);
  sqlite(f.file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='superseded_by_retry',next_attempt_at=NULL,updated_at='"+STAMP+"',settled_at='"+STAMP+"' WHERE operation_key='admission:tmdb:10750' AND state='pending'");
  return answer;
 }});
 assert.deepEqual([out.outcome,out.reason],['unknown','release_uncertain'],JSON.stringify(out));
 assert.deepEqual([out.detail.importSent,out.detail.importOutcome,out.detail.priorImport.sent,out.detail.priorImport.streak],[true,'unknown',true,1],'the handoff the next caller must retain: '+JSON.stringify(out.detail));
 assert.deepEqual([films(f.file),claims(f.file),ledger(f.file)],[[],[],[]]);
 // the next attempt, using the returned handoff, only reads and does NOT import inside the backoff
 const next=script([status(404)],[]);
 const again=await admit(f.env,next,{priorImport:out.detail.priorImport});
 assert.deepEqual([again.outcome,again.detail.reason,again.detail.importSent,next.calls],['source_unavailable','import_backoff',true,['readState']],JSON.stringify(again));
 // and a landing that appeared meanwhile settles it with no import at all
 const found=await admit(f.env,script([ok()],[]),{priorImport:out.detail.priorImport});
 assert.equal(found.outcome,'admitted',JSON.stringify(found));
 // sequential real S2 regression: each returned handoff is passed to the next invocation across a backoff read and an expired-backoff unresolved read: exactly ONE import in total, the record is never lost or re-stamped, a later landing settles
 {
  const h=fresh();
  const first=script([status(404)],[{kind:'failure',cause:'timeout'}]);
  const o1=await admit(h.env,first);
  assert.deepEqual([o1.detail.importSent,first.calls],[true,['resolveOrImport','readState']],JSON.stringify(o1));
  const record=o1.detail.priorImport;
  const second=script([status(404)],[]);
  const o2=await admit(h.env,second,{priorImport:record});
  assert.deepEqual([o2.detail.reason,o2.detail.priorImport,second.calls],['import_backoff',record,['readState']],JSON.stringify(o2));
  const later=()=>new Date(Date.parse(record.at)+24*3600*1000).toISOString();
  const third=script([status(404)],[]);
  const o3=await admit(h.env,third,{priorImport:o2.detail.priorImport,now:later});
  assert.deepEqual([o3.detail.reason,o3.detail.priorImport,third.calls],['import_unconfirmed',record,['readState']],JSON.stringify(o3));
  const fourth=script([status(404)],[]);
  const o4=await admit(h.env,fourth,{priorImport:o3.detail.priorImport,now:later});
  assert.deepEqual([o4.detail.reason,o4.detail.priorImport,fourth.calls],['import_unconfirmed',record,['readState']],JSON.stringify(o4));
  const found=script([ok()],[]);
  const o5=await admit(h.env,found,{priorImport:o4.detail.priorImport,now:later});
  assert.equal(o5.outcome,'admitted',JSON.stringify(o5));
  assert.equal([first,second,third,fourth,found].flatMap(t=>t.calls).filter(c=>c==='resolveOrImport').length,1,'exactly one import in total');
 }
 // a malformed prior state through the real coordinator: no import, typed, nothing written
 const g=fresh(),bad=script([status(404)],[]);
 const refused=await admit(g.env,bad,{priorImport:{sent:true,at:'garbage',streak:1}});
 assert.deepEqual([refused.outcome,refused.detail.reason,bad.calls],['source_unavailable','prior_import_invalid',['readState']]);
 assert.deepEqual([films(g.file),ledger(g.file)],[[],[]]);
}
// a systemic stop of the pass keeps the sent-import handoff (like pendingPair), through the real coordinator and admitUnifiedEach
{
 const f=fresh();
 const t=script([],[status(503)]);
 const out=await admitUnifiedEach(f.env,[{tmdb:'10750',now:nowIso,acquire:reverse(t,{cooldown:{async peek(){return {mode:'enforce',skip:false};},async after(){throw Object.assign(new Error('x'),{code:'film_person_fence'});}}})}]);
 assert.equal(out.stopped?.code,'film_person_fence',JSON.stringify(out));
 assert.deepEqual([out.stopped.importSent,out.stopped.priorImport.sent,out.stopped.priorImport.streak,Number.isFinite(Date.parse(out.stopped.priorImport.at))],[true,true,1,true],JSON.stringify(out));
 assert.deepEqual([films(f.file),ledger(f.file)],[[],[]]);
 // no send, no handoff invented
 const g=fresh();
 const n=await admitUnifiedEach(g.env,[{tmdb:'10750',now:nowIso,acquire:async()=>{throw Object.assign(new Error('x'),{code:'film_person_fence'});}}]);
 assert.equal('importSent' in n.stopped||'priorImport' in n.stopped,false);
}
console.log('letterboxd-reverse-resolve: ok');
