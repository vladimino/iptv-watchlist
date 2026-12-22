import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-827 / ADR 0241 slice S5b (DORMANT): the Diary bridge LID-first adoption adapter (src/letterboxd-diary-admission.js). OFFLINE: the
// transport and the shared cooldown are in-process fakes; no request leaves this process, the REAL page parser reads REAL sanitized Letterboxd
// markup (tests/fixtures/air-678-letterboxd-real-markup) and invented variants of it, and the integration cases run the adapter as the `acquire`
// of the REAL S2 coordinator (src/film-admission-unified.js) on the real migration chain (a sqlite D1 stand-in). Nothing here calls the module
// from a live path, and the live Diary step regressions run in their own files.
// Covered: the accepted Diary proof on the real markup (slug/shortlink/canonical binding of the ORIGINAL source reference, every
// present code/path observation, the strict raw TMDB observation, captured follow provenance, one movie id, the agreeing TMDB
// document), every non-verified class (transport stops in their own cooldown scopes, gone, unreadable, conflicts, a transport-named
// refusal), the fail-closed gates (transport, slug, page tools, scoped shared cooldown), mint with both claims atomic, replay without
// a source request, existing-owner reuse, split owners, acquired-pair envelope resubmit with zero requests (non-commit, thrown/lost
// reply, invalid envelopes, simultaneous same-reference attempts), legacy-root adoption, a refusal recorded under the hold's own
// attempt with no mint, a moved admission generation, the closed marker (old writer) rejecting before any request, per-film
// isolation, and recovery after a transport failure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import * as DIARY from '../src/letterboxd-diary-admission.js';
import {DIARY_ADMISSION_ROUTE,DIARY_RULE_VERSION,admitDiaryUnified,classifyDiaryCheck,createDiaryAcquire,diaryEvidence,diaryRetryDelayMs} from '../src/letterboxd-diary-admission.js';
import {attachRoot} from '../src/domain/letterboxd-attach-root.js';
import {planIdentityEvidence} from '../src/identity-evidence.js';

const tools=loadPageTools();
const dir='tests/fixtures/air-678-letterboxd-real-markup/';
const REAL=fs.readFileSync(dir+'movie-with-tmdb-id.html','utf8');            // toy-soldiers, lid 1Vuo, TMDB movie 10750, year 1991
const LANDING='https://letterboxd.com/film/toy-soldiers/';
const headers=()=>({get:()=>null});
const okPage=(html=REAL,finalUrl=LANDING)=>({kind:'response',status:200,headers:headers(),html,finalUrl});
const statusPage=(code,extra={})=>({kind:'response',status:code,headers:extra.headers||headers(),html:extra.html||'',finalUrl:extra.finalUrl||LANDING});
const DETAIL={kind:'response',status:200,headers:headers(),detail:{id:10750,title:'Toy Soldiers',release_date:'1991-06-14'}};
const detailWith=(detail,status=200)=>({kind:'response',status,headers:headers(),detail});
const sub=(from,to,html=REAL)=>{assert.ok(html.includes(from),'fixture contains '+from);return html.replace(from,to);};
const AT='2026-12-07T10:00:00.000Z';
const check=(over={},page=okPage(),detail=DETAIL)=>classifyDiaryCheck({lid:'1Vuo',slug:'toy-soldiers',page,detail,...over},{tools,now:AT});
const now=()=>new Date().toISOString();

// ===== 1. the module is dormant and exports a closed surface =====
{
 assert.deepEqual(Object.keys(DIARY).sort(),['DIARY_ADMISSION_ROUTE','DIARY_RULE_VERSION','MAX_BODY_BYTES','REFUSAL_POLICIES','admitDiaryUnified','classifyDiaryCheck','createDiaryAcquire','diaryEvidence','diaryRetryDelayMs'].sort());
 assert.equal(DIARY_ADMISSION_ROUTE,'ratings_diary');
 const source=fs.readFileSync('src/letterboxd-diary-admission.js','utf8');
 assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|setTimeout|setInterval|globalThis\.fetch/.test(source.replace(/\/\/.*$/gm,'')),false,'the adapter makes no request of its own, sleeps nowhere and starts no timer');
 const importers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&/from\s+['"][^'"]*letterboxd-diary-admission/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(importers,[],'no source file imports the dormant adapter');
 // AIR-827 cutover (owner option A): the adapter IS bundled for the Diary route wiring (scoped registration in
 // build.mjs, after its S2 dependencies); bundle-scope.mjs itself carries no module registry. It stays
 // unreachable from every other route (the wiring branch is ratings_diary only).
 assert.ok(fs.readFileSync('build.mjs','utf8').includes("scopedImports('src/letterboxd-diary-admission.js','LetterboxdDiaryAdmission'"),'bundled for the Diary wiring');
 assert.ok(fs.readFileSync('build.mjs','utf8').includes("scopedImports('src/film-admission-unified.js','FilmAdmissionUnified'"),'the S2 coordinator chain is bundled with it');
}

// ===== 2. the accepted Diary proof on the REAL markup =====
{
 const proof=await check();
 assert.deepEqual([proof.state,proof.lid,proof.slug,proof.tmdb,proof.path,proof.title,proof.year,proof.observedAt],['verified','1Vuo','toy-soldiers','10750','/film/toy-soldiers/','Toy Soldiers',1991,AT],JSON.stringify(proof));
 assert.match(proof.proofDigest,/^[0-9a-f]{64}$/);
 assert.equal((await check()).proofDigest,proof.proofDigest,'the digest is a pure function of the observed pair, not of the time');
 // the proof digest is the ONE common attach root of this check (ADR 0217 decision 8b), never the legacy Diary digest
 const common=await attachRoot({lid:'1Vuo',slug:'toy-soldiers',path:'/film/toy-soldiers/',tmdb:'10750',title:'Toy Soldiers',year:1991,finalUrl:LANDING,detail:DETAIL.detail});
 assert.equal(proof.proofDigest,common.root,'the proof is rooted in the common attach root');
 assert.match(proof.legacyDigest,/^[0-9a-f]{64}$/);
 assert.notEqual(proof.legacyDigest,proof.proofDigest,'the legacy Diary digest is provenance only, not the root');
 const evidence=await diaryEvidence(proof);
 assert.deepEqual([evidence.row.relation,evidence.row.polarity,evidence.row.method,evidence.row.route,evidence.row.sourceRoot],['same_work','asserts','page_check','ratings_diary',proof.proofDigest]);
 await assert.rejects(()=>diaryEvidence(proof,{route:'discovery_scan'}),error=>error.code==='film_person_invalid','a route outside the page-check routes is refused');
 // the TMDB document must agree: another id, another title, another year and a TV document never verify
 for(const [detail,reason] of [
  [detailWith({id:10751,title:'Toy Soldiers',release_date:'1991-06-14'}),'detail_id_mismatch'],
  [detailWith({id:10750,title:'Other Film',release_date:'1991-06-14'}),'detail_title_mismatch'],
  [detailWith({id:10750,title:'Toy Soldiers',release_date:'2010-06-14'}),'detail_year_mismatch'],
  [detailWith({id:10750,media_type:'tv',title:'Toy Soldiers',release_date:'1991-06-14'}),'tmdb_tv'],
 ])assert.deepEqual(await check({},okPage(),detail).then(r=>[r.state,r.reason]),['conflict',reason],reason);
 assert.deepEqual(await check({},okPage(),detailWith(null,404)).then(r=>[r.state,r.answerClass,r.retry]),['unresolved','not_found','gone']);
 assert.deepEqual(await check({},okPage(),{kind:'failure',cause:'timeout'}).then(r=>[r.state,r.reason,r.retry]),['unresolved','timeout','transport']);
}

// ===== 3. the original source reference binds the check (no attribution to another work) =====
{
 // the Diary row's slug is not the landing's slug: another film's page, whatever it carries
 assert.deepEqual(await check({slug:'other-film'}).then(r=>[r.state,r.reason]),['conflict','slug_mismatch']);
 assert.deepEqual(await check({lid:'bad id!'}).then(r=>[r.state,r.reason,r.retry]),['unresolved','invalid_lid','definite']);
 assert.deepEqual(await check({slug:null}).then(r=>[r.state,r.reason]),['unresolved','slug_missing']);
 // a legacy shortlink or canonical that disagrees with the landing contradicts the row's lid
 assert.deepEqual(await check({},okPage(sub('<head>','<head><link rel="shortlink" href="https://boxd.it/Zz9">'))).then(r=>[r.state,r.reason]),['conflict','shortlink_mismatch']);
 assert.deepEqual(await check({},okPage(sub('<head>','<head><link rel="canonical" href="https://letterboxd.com/film/other-film/">'))).then(r=>[r.state,r.reason]),['conflict','canonical_mismatch']);
 // two movie ids, a TV type, no movie id: never one verified movie
 assert.deepEqual(await check({},okPage(sub('</body>','<div data-tmdb-id="603"></div></body>'))).then(r=>[r.state,r.reason]),['conflict','tmdb_multiple']);
 const tvHtml=sub('themoviedb.org/movie/10750','themoviedb.org/tv/10750',sub('data-tmdb-type="movie"','data-tmdb-type="tv"'));
 assert.deepEqual(await check({},okPage(tvHtml)).then(r=>[r.state,r.reason]),['conflict','tmdb_not_tv']);
 const tvOk=await check({},okPage(tvHtml),{kind:'response',status:200,headers:headers(),detail:{id:10750,name:'Toy Soldiers',original_name:'Toy Soldiers',first_air_date:'1991-06-14'}});
 assert.deepEqual([tvOk.state,tvOk.scheme,tvOk.tmdb],['verified','tmdb_tv','10750'],JSON.stringify(tvOk));
 assert.deepEqual(await check({},okPage(sub('data-tmdb-id="10750"','data-tmdb-id=""',sub('themoviedb.org/movie/10750','themoviedb.org/movie/')))).then(r=>[r.state,r.reason]),['unresolved','tmdb_missing']);
 // every PRESENT observation binds: the real page's own code field names 1Vuo, so this row's lid Zz9 never verifies on it
 assert.deepEqual(await check({lid:'Zz9'}).then(r=>[r.state,r.reason]),['conflict','original_code_mismatch']);
 // og:url observations: a different landing path, a foreign host
 assert.deepEqual(await check({},okPage(sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://letterboxd.com/film/other-film/"'))).then(r=>[r.state,r.reason]),['conflict','og_url_disagrees_with_landing']);
 assert.deepEqual(await check({},okPage(sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://example.com/film/toy-soldiers/"'))).then(r=>[r.state,r.reason]),['conflict','og_url_foreign']);
 // two page code fields naming different codes conflict; a malformed code value refuses
 assert.deepEqual(await check({},okPage(sub('</body>','<input id="url-field-film-1" type="text" value="https://boxd.it/Ab12"></body>'))).then(r=>[r.state,r.reason]),['conflict','code_conflict']);
 assert.deepEqual(await check({},okPage(sub('value="https://boxd.it/1Vuo"','value="https://boxd.it/bad code!"'))).then(r=>[r.state,r.reason]),['conflict','code_invalid']);
 // a raw malformed TMDB id or type ANYWHERE refuses even beside the valid parsed movie (strict raw observation)
 assert.deepEqual(await check({},okPage(sub('</body>','<div data-tmdb-id="abc"></div></body>'))).then(r=>[r.state,r.reason]),['conflict','tmdb_malformed']);
 assert.deepEqual(await check({},okPage(sub('</body>','<div data-tmdb-type="movie2"></div></body>'))).then(r=>[r.state,r.reason]),['conflict','tmdb_malformed']);
 // captured follow provenance: a page naming NO code verifies only with the transport's own-code echo of THIS follow
 const codeless=REAL.replace(/<input[^>]*url-field-film-0[^>]*>/,'');
 assert.ok(!codeless.includes('url-field-film-0'),'the code-less variant actually removed the code field');
 assert.equal((await check({},{...okPage(codeless),followCode:'1Vuo'})).state,'verified','captured own-follow provenance legitimates the code-less fallback');
 assert.deepEqual(await check({},okPage(codeless)).then(r=>[r.state,r.reason]),['unresolved','follow_provenance_missing']);
 assert.deepEqual(await check({},{...okPage(codeless),followCode:'Zz9'}).then(r=>[r.state,r.reason]),['conflict','original_code_mismatch']);
 // a present followCode naming another lid refuses whatever the page says
 assert.deepEqual(await check({},{...okPage(),followCode:'Zz9'}).then(r=>[r.state,r.reason]),['conflict','original_code_mismatch']);
}

// ===== 4. transport stops, gone, unreadable: no proof, no absence, no Film =====
{
 const stop=async(page,expected)=>{const out=await check({},page);assert.deepEqual([out.state,out.answerClass,out.retry,out.stop===true],expected,JSON.stringify(out));};
 await stop(statusPage(429),['unresolved','rate_limited','transport',true]);
 await stop(statusPage(403),['unresolved','forbidden','transport',true]);
 await stop(statusPage(200,{html:'<html><head><title>Just a moment...</title></head><body>cf-chl</body></html>'}),['unresolved','challenge','transport',true]);
 await stop(statusPage(500),['unresolved','upstream_5xx','transport',true]);
 await stop(statusPage(404),['unresolved','not_found','gone',false]);
 await stop(statusPage(410),['unresolved','not_found','gone',false]);
 await stop({kind:'failure',cause:'timeout'},['unresolved','timeout','transport',true]);
 await stop({kind:'failure',cause:'network'},['unresolved','network_error','transport',true]);
 // unreadable answers charge a review like the live check, and never read as absence
 for(const [page,reason] of [
  [okPage(REAL.slice(0,REAL.length-400)),'truncated_body'],
  [okPage(''),'body_missing'],
  [okPage(REAL,'https://letterboxd.com/tmdb/10750'),'not_a_landing'],
  [statusPage(302),'status_302'],
 ]){const out=await check({},page);assert.deepEqual([out.state,out.reason,out.retry],['unresolved',reason,'definite'],reason);}
 for(const bad of [null,undefined,'x',[],{},{kind:'surprise'}])assert.equal((await classifyDiaryCheck({lid:'1Vuo',slug:'toy-soldiers',page:bad,detail:DETAIL},{tools,now:AT})).state,'unresolved',JSON.stringify(bad));
 // a transport-named refusal is typed evidence; an unnamed one is only unreadable (never inferred from page text)
 const refused=await check({},{kind:'refusal',policy:'tv'});
 assert.deepEqual([refused.state,refused.answerClass,refused.reason,refused.retry],['refused','refused','policy_tv','definite']);
 assert.match(refused.digest,/^[0-9a-f]{64}$/);
 assert.equal((await check({},{kind:'refusal',policy:'tv'})).digest,refused.digest,'the refusal digest is stable per lid and policy');
 assert.equal((await check({},{kind:'refusal',policy:'mystery'})).state,'unresolved');
 assert.equal((await classifyDiaryCheck({lid:'1Vuo',slug:'toy-soldiers',page:okPage(),detail:DETAIL},{now:AT})).reason,'page_tools_missing');
 // the retry classes keep the live Diary values (ADR 0207 decision 4b)
 assert.deepEqual([diaryRetryDelayMs('transport',1),diaryRetryDelayMs('transport',6)], [15*60000,15*60000*32]);
 assert.deepEqual([diaryRetryDelayMs('definite',1),diaryRetryDelayMs('gone',3),diaryRetryDelayMs('definite',9)], [12*3600000,48*3600000,48*3600000]);
 assert.equal(diaryRetryDelayMs('not_now',3),0);
}

// ===== 5. the acquire: gates fail closed before any request, the happy path is bounded =====
const cooldownFake=(over={})=>{const calls=[],peeks=[];return {calls,peeks,
 peek:async scope=>{peeks.push(scope);return over.peekByScope?.[scope]??over.peek??{mode:'enforce',skip:false};},
 after:async(scope,answer)=>{calls.push({scope,status:answer.status});if(over.after)await over.after(scope,answer);}};};
const transportFake=(over={})=>{const calls={follow:0,detail:0};return {calls,transport:{
 authorized:over.authorized!==false,scope:over.scope||'letterboxd',
 follow:async()=>{calls.follow++;return over.follow?over.follow():okPage();},
 movieDetail:async()=>{calls.detail++;return over.movieDetail?over.movieDetail():DETAIL;},
 tvDetail:async()=>{calls.detail++;return over.tvDetail?over.tvDetail():DETAIL;}}}};
{
 const {transport,calls}=transportFake();
 const cd=cooldownFake();
 const acquire=createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport,cooldown:cd,now:()=>AT});
 const got=await acquire({requestId:'r1',attempt:1});
 assert.equal(got.ok,true,JSON.stringify(got));
 assert.deepEqual([got.pair.tmdb,got.pair.lid,got.pair.kind,got.pair.sourceCode,got.pair.title,got.pair.year],['10750','1Vuo','page_check','1Vuo','Toy Soldiers',1991]);
 assert.equal(got.evidence.row.sourceRoot,got.pair.proofDigest);
 assert.deepEqual(calls,{follow:1,detail:1},'one bounded follow and one detail, in that order');
 assert.deepEqual(cd.peeks,['letterboxd','tmdb'],'each request gated freshly in its OWN scope: follow=letterboxd, detail=tmdb');
}
{
 // no slug: the original reference cannot be checked, and no request is made
 const {transport,calls}=transportFake();
 const got=await createDiaryAcquire({lid:'1Vuo',slug:null,tools,transport,cooldown:cooldownFake(),now:()=>AT})({requestId:'r',attempt:1});
 assert.deepEqual([got.ok,got.reason,got.retry],[false,'slug_missing','definite']);
 assert.deepEqual(calls,{follow:0,detail:0});
 // unauthorized or unscoped transport, missing tools, an unprovided or non-enforcing cooldown: all fail closed before any call
 for(const [options,reason] of [
  [{transport:transportFake({authorized:false}).transport},'transport_not_authorized'],
  [{transport:transportFake({scope:'tmdb'}).transport},'transport_not_authorized'],
  [{transport:transportFake().transport,tools:null},'page_tools_missing'],
  [{transport:transportFake().transport,cooldown:null},'cooldown_not_provided'],
  [{transport:transportFake().transport,cooldown:cooldownFake({peek:{mode:'enforce'}})},'cooldown_invalid'],
  [{transport:transportFake().transport,cooldown:cooldownFake({peek:{mode:'enforce',skip:true,until:'2026-12-07T11:00:00.000Z'}})},'upstream_cooldown'],
 ]){
  const fake=transportFake();
  const got=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:fake.transport,cooldown:cooldownFake(),now:()=>AT,...options})({requestId:'r',attempt:1});
  assert.deepEqual([got.ok,got.reason],[false,reason],reason);
  assert.equal(got.stop,true,reason+' is an uncharged operational stop for the caller pass');
  assert.deepEqual(fake.calls,{follow:0,detail:0},reason+' made no request');
 }
 // the shared coordinator's own modes proceed exactly as the live guard does: `off` is not a refusal, only an exact skip is
 {
  const fake=transportFake();
  const got=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:fake.transport,cooldown:cooldownFake({peek:{mode:'off',skip:false}}),now:()=>AT})({requestId:'r',attempt:1});
  assert.equal(got.ok,true,'cooldown off proceeds under the live contract');
  assert.deepEqual(fake.calls,{follow:1,detail:1});
 }
 // a page conflict stops before TMDB is asked, and a lost reply is a transport answer, never a retry inside the acquire
 const fake=transportFake({follow:()=>okPage(REAL,LANDING.replace('toy-soldiers','other-film'))});
 const conflicted=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:fake.transport,cooldown:cooldownFake(),now:()=>AT})({requestId:'r',attempt:1});
 assert.deepEqual([conflicted.ok,conflicted.outcome,conflicted.reason],[false,'conflict','slug_mismatch']);
 assert.deepEqual(fake.calls,{follow:1,detail:0});
 const lost=transportFake({follow:()=>{throw new Error('lost reply');}});
 const afterLost=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:lost.transport,cooldown:cooldownFake(),now:()=>AT})({requestId:'r',attempt:1});
 assert.deepEqual([afterLost.ok,afterLost.reason,afterLost.retry],[false,'network_error','transport']);
 assert.equal(afterLost.stop,true,'a transport stop surfaces as stop for the caller pass');
 assert.deepEqual(lost.calls,{follow:1,detail:0},'one attempt only: the caller retries under its own backoff');
 // scopes are independent credentials: a TMDB cooldown skip after a successful follow stops WITHOUT asking TMDB and
 // preserves `until`; a TMDB 429 is recorded ONLY under `tmdb`; a follow 5xx stops the pass like every transport class
 {
  const cd=cooldownFake({peekByScope:{tmdb:{mode:'enforce',skip:true,until:'2026-12-07T11:00:00.000Z'}}});
  const scoped=transportFake();
  const got=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:scoped.transport,cooldown:cd,now:()=>AT})({requestId:'r',attempt:1});
  assert.deepEqual([got.ok,got.reason,got.stop,got.until],[false,'upstream_cooldown',true,'2026-12-07T11:00:00.000Z'],JSON.stringify(got));
  assert.deepEqual(scoped.calls,{follow:1,detail:0},'the follow ran; TMDB was never asked under its cooldown');
  assert.deepEqual(cd.peeks,['letterboxd','tmdb']);
  const cd429=cooldownFake();
  const limited=transportFake({movieDetail:()=>({kind:'response',status:429,headers:headers(),detail:null})});
  const got429=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:limited.transport,cooldown:cd429,now:()=>AT})({requestId:'r',attempt:1});
  assert.deepEqual([got429.ok,got429.reason,got429.stop],[false,'rate_limited',true],JSON.stringify(got429));
  assert.deepEqual(cd429.calls.filter(c=>c.status===429),[{scope:'tmdb',status:429}],'a TMDB 429 cools ONLY the tmdb scope, never letterboxd');
  const five=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:transportFake({follow:()=>statusPage(500)}).transport,cooldown:cooldownFake(),now:()=>AT})({requestId:'r',attempt:1});
  assert.deepEqual([five.ok,five.reason,five.stop],[false,'upstream_5xx',true],JSON.stringify(five));
 }
}
{
 // a transport-named refusal is recorded under THIS hold's own attempt, and only there
 const seen=[];
 const recordRefusal=async(env,input)=>{seen.push(input);return {state:'recorded'};};
 const fake=transportFake({follow:()=>({kind:'refusal',policy:'tv'})});
 const got=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:fake.transport,cooldown:cooldownFake(),now:()=>AT,env:{DB:{}},coverageEpoch:'epoch-1',recordRefusal})({requestId:'req-1',attempt:2});
 assert.deepEqual([got.ok,got.outcome,got.reason,got.refusalRecorded],[false,'refused','policy_tv',true]);
 assert.equal(seen.length,1);
 assert.deepEqual([seen[0].proposition.scheme,seen[0].proposition.id,seen[0].answerClass,seen[0].ruleVersion,seen[0].route,seen[0].sourceScope],[ 'letterboxd_lid','1Vuo','refused',DIARY_RULE_VERSION,'ratings_diary','epoch-1']);
 assert.deepEqual([seen[0].mark.operationKey,seen[0].mark.requestId,seen[0].mark.attempt],['admission:lid:1Vuo','req-1',2]);
 const unrecorded=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:fake.transport,cooldown:cooldownFake(),now:()=>AT})({requestId:'req-1',attempt:2});
 assert.deepEqual([unrecorded.outcome,unrecorded.refusalRecorded,unrecorded.refusalNotRecorded],['refused',false,'no_attempt_or_epoch']);
}

// ===== 5b. a composition that already recorded the actual responses is never re-recorded =====
{
 const cd=cooldownFake();
 const fake=transportFake({movieDetail:()=>({...DETAIL,cooldownRecorded:true})});
 const got=await createDiaryAcquire({lid:'1Vuo',slug:'toy-soldiers',tools,transport:fake.transport,cooldown:cd,now:()=>AT})({requestId:'r',attempt:1});
 assert.equal(got.ok,true,JSON.stringify(got));
 assert.deepEqual(cd.calls.filter(c=>c.scope==='tmdb'),[],'the already-recorded TMDB answer was not re-recorded synthetically');
 assert.deepEqual(cd.peeks,['letterboxd','tmdb'],'both scopes still gated before their requests');
}

// ===== 6. integration on the real migration chain: the Diary adoption through S2 =====
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-diary-admission-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
const STAMP='2026-12-07T09:00:00.000Z';
let copies=0;
const fresh=(mode='d1')=>{
 const file=path.join(root,'d-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 return {file,env:{DB:d1Standin(file)}};
};
const seedFilm=(file,id,ids=[])=>sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,NULL,'Seed','"+STAMP+"');"+ids.map(([scheme,value,trusted=1,conflicting=0])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+id+"','"+scheme+"','"+value+"',"+trusted+","+conflicting+",'{}');").join(''));
const filmRows=f=>rows(f.file,'SELECT id,canonical_identity FROM film ORDER BY id');
const claimRows=f=>rows(f.file,'SELECT film_id,scheme,value,trusted FROM film_external_id ORDER BY film_id,scheme,value');
const diaryAdopt=(f,over={})=>admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:transportFake().transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,...over});
{
 // mint: both claims, the admission row, the evidence and both receipts in the coordinator's one batch
 const f=fresh();
 const out=await diaryAdopt(f);
 assert.deepEqual([out.outcome,out.id,out.added,out.terminal],['admitted','film:tmdb:10750',['tmdb','letterboxd'],true],JSON.stringify(out));
 assert.deepEqual([out.pair?.tmdb,out.pair?.lid,out.evidenceRoot===out.pair?.proofDigest,out.pair?.title,out.pair?.year],['10750','1Vuo',true,'Toy Soldiers',1991],'a committed outcome carries the acquired pair and its root for the wiring link/handoff');
 assert.deepEqual(claimRows(f),[
  {film_id:'film:tmdb:10750',scheme:'letterboxd',value:'1Vuo',trusted:1},
  {film_id:'film:tmdb:10750',scheme:'tmdb',value:'10750',trusted:1}]);
 const admission=rows(f.file,'SELECT tmdb,source_code,receipt_key FROM film_rated_admission');
 assert.deepEqual(admission,[{tmdb:'10750',source_code:'1Vuo',receipt_key:'d1'}]);
 const evidence=rows(f.file,"SELECT relation,polarity,method,route,subject_value,object_value FROM film_identity_evidence WHERE relation='same_work'");
 assert.deepEqual(evidence,[{relation:'same_work',polarity:'asserts',method:'page_check',route:'ratings_diary',subject_value:'1Vuo',object_value:'10750'}]);
 const tails=rows(f.file,"SELECT operation_key,state FROM canonical_write_receipt WHERE state='applied' ORDER BY operation_key");
 assert.deepEqual(tails.map(r=>r.operation_key),['admission:lid:1Vuo','admission:tmdb:10750']);
 // replay: a settled complete pair is answered from D1 and the source is never asked again
 const fake=transportFake();
 const again=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:fake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true});
 assert.deepEqual([again.outcome,again.id],['present','film:tmdb:10750']);
 assert.deepEqual(fake.calls,{follow:0,detail:0},'replay reused the settled pair without a source request');
 assert.equal(filmRows(f).length,1);
}
{
 const f=fresh();
 const tvHtml=REAL.replace('data-tmdb-type="movie"','data-tmdb-type="tv"').replace('themoviedb.org/movie/10750','themoviedb.org/tv/10750');
 const tvDetail={kind:'response',status:200,headers:headers(),detail:{id:10750,name:'Toy Soldiers',original_name:'Toy Soldiers',first_air_date:'1991-06-14'}};
 const fake=transportFake({follow:()=>okPage(tvHtml),tvDetail:()=>tvDetail});
 const out=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:fake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true});
 assert.deepEqual([out.outcome,out.id,out.added],['admitted','film:tmdb_tv:10750',['tmdb_tv','letterboxd']],JSON.stringify(out));
 assert.deepEqual(claimRows(f),[
  {film_id:'film:tmdb_tv:10750',scheme:'letterboxd',value:'1Vuo',trusted:1},
  {film_id:'film:tmdb_tv:10750',scheme:'tmdb_tv',value:'10750',trusted:1}]);
 assert.equal(filmRows(f)[0].canonical_identity,'tmdb_tv:10750');
 assert.deepEqual(rows(f.file,'SELECT film_id FROM film_rated_admission'),[]);
}
{
 // existing owner of any spelling is reused; only the missing verified claim is added, in the same batch
 const f=fresh();seedFilm(f.file,'film:legacy-9',[['letterboxd','1Vuo']]);
 const out=await diaryAdopt(f);
 assert.deepEqual([out.outcome,out.id,out.added],['attached','film:legacy-9',['tmdb']]);
 assert.deepEqual(filmRows(f).map(r=>r.id),['film:legacy-9'],'no second Film was minted');
 assert.deepEqual(claimRows(f).map(r=>[r.scheme,r.value]),[['letterboxd','1Vuo'],['tmdb','10750']]);
}
{
 // two owners: the tmdb claim and the lid claim live on different Films -> conflict, nothing written
 const f=fresh();seedFilm(f.file,'film:tmdb:10750',[['tmdb','10750']]);seedFilm(f.file,'film:other-1',[['letterboxd','1Vuo']]);
 const before=[filmRows(f),claimRows(f),rows(f.file,'SELECT * FROM film_rated_admission'),rows(f.file,"SELECT * FROM film_identity_evidence WHERE relation='same_work'")];
 const out=await diaryAdopt(f);
 assert.deepEqual([out.outcome,out.reason],['conflict','split_owners'],JSON.stringify(out));
 assert.deepEqual([filmRows(f),claimRows(f),rows(f.file,'SELECT * FROM film_rated_admission'),rows(f.file,"SELECT * FROM film_identity_evidence WHERE relation='same_work'")],before,'a split-owner conflict wrote nothing');
 // the acquired pair rides back on the non-committed outcome with the original source reference: resubmitting it
 // through the pair-known entry needs NO source request and lands on the same conflict, still writing nothing
 assert.deepEqual([out.pendingPair?.lid,out.pendingPair?.sourceCode,out.pendingEvidence?.row?.route,out.source?.slug],['1Vuo','1Vuo','ratings_diary','toy-soldiers'],JSON.stringify(out));
 const retryFake=transportFake();
 const retried=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:retryFake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,pendingPair:out.pendingPair,pendingEvidence:out.pendingEvidence,source:out.source});
 assert.deepEqual([retried.outcome,retried.reason],['conflict','split_owners'],JSON.stringify(retried));
 assert.deepEqual(retryFake.calls,{follow:0,detail:0},'envelope resubmit made no source request');
 assert.deepEqual(claimRows(f).map(r=>[r.scheme,r.value]),before[1].map(r=>[r.scheme,r.value]),'envelope resubmit wrote nothing');
 // per-film isolation: the refused pair does not block an independent Diary id — a GENUINELY distinct verified
 // reference (its own page names that code) attaches to the tmdb owner in the other database
 const second=fresh();seedFilm(second.file,'film:tmdb:10750',[['tmdb','10750']]);
 const zz9=transportFake({follow:()=>okPage(sub('boxd.it/1Vuo','boxd.it/Zz9'))});
 const ok=await admitDiaryUnified(second.env,{lid:'Zz9',slug:'toy-soldiers',transport:zz9.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true});
 assert.deepEqual([ok.outcome,ok.id],['attached','film:tmdb:10750'],JSON.stringify(ok));
}
{
 // unresolved and conflict leave no Film and no claim: the Diary row stays pending work, never attributed
 const f=fresh();
 const gone=await diaryAdopt(f,{transport:transportFake({follow:()=>statusPage(404)}).transport});
 assert.deepEqual([gone.outcome,gone.reason],[ 'source_unavailable','not_found']);
 const mismatch=await diaryAdopt(f,{transport:transportFake({follow:()=>okPage(REAL,LANDING.replace('toy-soldiers','other-film'))}).transport});
 assert.deepEqual([mismatch.outcome,mismatch.reason],['source_unavailable','slug_mismatch']);
 assert.deepEqual(filmRows(f),[]);
 assert.deepEqual(claimRows(f),[]);
 // recovery by ordinary caller retry after a transport failure (no pair was ever acquired in the failures above)
 const recovered=await diaryAdopt(f);
 assert.deepEqual([recovered.outcome,recovered.id],['admitted','film:tmdb:10750']);
}
{
 // a transport-named refusal is recorded under the hold's own attempt and mints nothing
 const f=fresh();
 const out=await diaryAdopt(f,{transport:transportFake({follow:()=>({kind:'refusal',policy:'tv'})}).transport,coverageEpoch:'epoch-1'});
 assert.deepEqual([out.outcome,out.reason],['source_unavailable','policy_tv'],JSON.stringify(out));
 assert.deepEqual(filmRows(f),[]);
 const refusal=rows(f.file,"SELECT answer_class,rule_version,subject_value FROM film_identity_evidence WHERE relation='lookup_answer'");
 assert.deepEqual(refusal,[{answer_class:'refused',rule_version:DIARY_RULE_VERSION,subject_value:'1Vuo'}]);
}
{
 // the old writer fence: under a closed marker the adoption refuses before any request, exactly like S2
 const f=fresh('closed');
 const fake=transportFake();
 await assert.rejects(()=>admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:fake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true}),error=>error.code==='letterboxd_admission_closed');
 assert.deepEqual(fake.calls,{follow:0,detail:0},'no source request was made under the closed marker');
 assert.deepEqual(filmRows(f),[]);
}
{
 // the source-specific old-writer fence: missing, false or throwing refuses before any S2 effect and before any source request
 const f=fresh();
 for(const fenceOldWriter of [undefined,async()=>false,async()=>{throw new Error('fence down');},async()=>'yes']){
  const fake=transportFake();
  const out=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:fake.transport,tools,cooldown:cooldownFake(),now,...(fenceOldWriter===undefined?{}:{fenceOldWriter})});
  assert.deepEqual([out.outcome,out.reason,out.terminal,out.retry,out.stop===true],['refused','old_writer_not_fenced',false,'not_now',true],String(fenceOldWriter)+': the uncharged fence refusal stops the caller pass');
  assert.deepEqual(fake.calls,{follow:0,detail:0},'no source request was made without the fence');
 }
 assert.deepEqual(filmRows(f),[],'an unfenced attempt wrote no Film');
}
{
 // a moved admission generation mid-check: the commit's pin is stale, the batch writes nothing. This is a
 // BEFORE-COMMIT failure (the pin moved between acquire and commit; nothing committed), not a lost reply.
 // (the chain triggers are dropped for the move itself, as the sibling S5a fixtures do)
 const f=fresh();
 const moving=transportFake({follow:()=>{sqlite(f.file,"DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1");return okPage();}});
 let thrown=null;
 try{await diaryAdopt(f,{transport:moving.transport});}catch(error){thrown=error;}
 assert.equal(thrown?.code,'film_person_generation_moved',String(thrown?.code));
 // the thrown error carries the acquired envelope WITH the original Diary source reference for resubmission
 assert.deepEqual([thrown.pendingPair?.lid,thrown.pendingPair?.sourceCode,thrown.pendingEvidence?.row?.route,thrown.source?.slug],['1Vuo','1Vuo','ratings_diary','toy-soldiers'],JSON.stringify(thrown?.pendingPair));
 assert.deepEqual(filmRows(f),[],'a stale generation wrote no Film');
 assert.deepEqual(claimRows(f),[]);
 // recovery from the thrown envelope: resubmitting it commits the SAME pair with zero source requests
 const retryFake=transportFake();
 const recovered=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:retryFake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,pendingPair:thrown.pendingPair,pendingEvidence:thrown.pendingEvidence,source:thrown.source});
 assert.deepEqual([recovered.outcome,recovered.id],['admitted','film:tmdb:10750'],JSON.stringify(recovered));
 assert.deepEqual(retryFake.calls,{follow:0,detail:0},'thrown-envelope recovery made no source request');
 assert.deepEqual(claimRows(f).map(r=>[r.scheme,r.value]),[['letterboxd','1Vuo'],['tmdb','10750']]);
}
{
 // the durable intended movie binds BEFORE any commit: a proof naming another movie is a charged
 // source change with no Film, claims or evidence written; the intended movie itself admits normally
 const f=fresh();
 const changed=await diaryAdopt(f,{intendedTmdb:'999'});
 assert.deepEqual([changed.outcome,changed.reason,changed.detail?.outcome,changed.detail?.charged],['source_unavailable','source_changed','source_changed',true],JSON.stringify(changed));
 assert.deepEqual(filmRows(f),[],'a source change over the intent wrote no Film');
 assert.deepEqual(claimRows(f),[]);
 const f2=fresh();
 const intended=await diaryAdopt(f2,{intendedTmdb:'10750'});
 assert.deepEqual([intended.outcome,intended.id],['admitted','film:tmdb:10750'],JSON.stringify(intended));
 // and an envelope retained for another movie is refused uncharged, with no request
 const f3=fresh();seedFilm(f3.file,'film:tmdb:10750',[['tmdb','10750']]);seedFilm(f3.file,'film:other-1',[['letterboxd','1Vuo']]);
 const split=await diaryAdopt(f3);
 const fake=transportFake();
 const refused=await admitDiaryUnified(f3.env,{lid:'1Vuo',slug:'toy-soldiers',transport:fake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,pendingPair:split.pendingPair,pendingEvidence:split.pendingEvidence,source:split.source,intendedTmdb:'999'});
 assert.deepEqual([refused.outcome,refused.reason,refused.retry],['refused','pending_pair_mismatch','not_now'],JSON.stringify(refused));
 assert.deepEqual(fake.calls,{follow:0,detail:0});
}
{
 // envelope discipline: a mismatched, wrong-route or incomplete retained pair refuses without effects,
 // source requests or charges (the valid envelope is the split-owner one retained above, rebuilt here)
 const f=fresh();seedFilm(f.file,'film:tmdb:10750',[['tmdb','10750']]);seedFilm(f.file,'film:other-1',[['letterboxd','1Vuo']]);
 const split=await diaryAdopt(f);
 assert.equal(split.outcome,'conflict',JSON.stringify(split));
 assert.ok(split.pendingPair&&split.pendingEvidence,'the non-commit outcome retained its envelope');
 const cases=[
  [{pendingPair:{...split.pendingPair,lid:'Zz9',sourceCode:'Zz9'},pendingEvidence:split.pendingEvidence,source:split.source},'pending_pair_mismatch'],
  [{pendingPair:split.pendingPair,pendingEvidence:{...split.pendingEvidence,row:{...split.pendingEvidence.row,route:'watchlist_admission'}},source:split.source},'pending_pair_mismatch'],
  [{pendingPair:split.pendingPair,source:split.source},'pending_pair_incomplete'],
  [{pendingPair:split.pendingPair,pendingEvidence:split.pendingEvidence},'pending_pair_incomplete'],
  [{pendingPair:split.pendingPair,pendingEvidence:split.pendingEvidence,source:{lid:'1Vuo'}},'pending_pair_mismatch'],
  [{envelope:{pair:split.pendingPair,evidence:split.pendingEvidence,source:{lid:'1Vuo',slug:'other-film'}}},'pending_pair_mismatch'],
  [{envelope:{pair:split.pendingPair,evidence:split.pendingEvidence}},'pending_pair_incomplete'],
 ];
 for(const [extras,reason] of cases){
  const fake=transportFake();
  const out=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:fake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,...extras});
  assert.deepEqual([out.outcome,out.reason,out.terminal,out.retry],['refused',reason,false,'not_now'],JSON.stringify(out));
  assert.deepEqual(fake.calls,{follow:0,detail:0},reason+' made no source request');
 }
 // the same retained pair under a DIFFERENT Diary slug is another original reference: never resubmitted here
 const changedSlug=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'other-film',transport:transportFake().transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,pendingPair:split.pendingPair,pendingEvidence:split.pendingEvidence,source:split.source});
 assert.deepEqual([changedSlug.outcome,changedSlug.reason,changedSlug.retry],['refused','pending_pair_mismatch','not_now'],JSON.stringify(changedSlug));
 assert.deepEqual(claimRows(f).map(r=>[r.scheme,r.value]),[['letterboxd','1Vuo'],['tmdb','10750']],'invalid envelopes wrote nothing (only the seeds stand)');
}
{
 // simultaneous same-reference attempts: exactly one bounded source check and one Film; the loser never fetches
 const f=fresh();
 const a=transportFake(),b=transportFake();
 const [ra,rb]=await Promise.all([
  admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:a.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true}),
  admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:b.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true})]);
 assert.ok(['admitted','present','wait'].includes(ra.outcome)&&['admitted','present','wait'].includes(rb.outcome),JSON.stringify([ra,rb]));
 assert.equal(filmRows(f).length,1,'one Film for the simultaneous reference');
 assert.equal(a.calls.follow+b.calls.follow,1,'exactly one follow across both attempts');
 assert.equal(a.calls.detail+b.calls.detail,1,'exactly one detail across both attempts');
}
{
 // ADR 0217 8b legacy adoption: a Diary or Watchlist check that already recorded under the LEGACY root keeps
 // that ONE root — this check's pair and evidence adopt it instead of minting a second causal root
 const proof=await check();
 for(const seedRoute of ['ratings_diary','watchlist_admission']){
  const f=fresh();seedFilm(f.file,'film:tmdb:10750',[['tmdb','10750']]);
  const legacyPlan=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:'1Vuo'},relation:'same_work',object:{kind:'tmdb_movie',value:'10750'},polarity:'asserts',route:seedRoute,method:'page_check',sourceRoot:proof.legacyDigest,sourceRef:'diary:1Vuo:legacy:'+proof.legacyDigest,observedAt:AT});
  const r=legacyPlan.row,lit=v=>v===null||v===undefined?'NULL':"'"+String(v).replace(/'/g,"''")+"'";
  sqlite(f.file,'INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,source_scope,scope_evidence_key,supersedes_key,observed_at,origin,reconstruction_run,reconstructed_from,request_id,recorded_at) VALUES ('+[
   legacyPlan.evidenceKey,'film:tmdb:10750',r.subjectKind,r.subjectValue,r.relation,r.objectKind,r.objectValue,r.polarity,r.route,r.method,r.sourceRoot,r.sourceRef,r.sourceScope,r.scopeEvidenceKey,r.supersedesKey,r.observedAt,r.origin,r.reconstructionRun,r.reconstructedFrom,'legacy-seed-'+seedRoute,STAMP].map(lit).join(',')+');');
  const out=await diaryAdopt(f);
  assert.deepEqual([out.outcome,out.id,out.added],['attached','film:tmdb:10750',['letterboxd']],seedRoute+' '+JSON.stringify(out));
  const roots=rows(f.file,"SELECT route,source_root FROM film_identity_evidence WHERE relation='same_work' AND subject_value='1Vuo' ORDER BY route");
  assert.ok(roots.length>=1&&roots.every(r=>r.source_root===proof.legacyDigest),seedRoute+' adopted the legacy root and recorded no common-root row: '+JSON.stringify(roots));
  assert.deepEqual(claimRows(f).map(r=>[r.scheme,r.value]),[['letterboxd','1Vuo'],['tmdb','10750']]);
 }
}
{
 // a COMMITTED-but-lost reply at the adapter boundary (the physical batch-throws-after-commit fixture is S2's own,
 // film-admission-unified.mjs §10): the retained envelope resubmits and commits, that reply is DISCARDED as lost,
 // and the SAME returned envelope resubmits again — reconciled from current state with zero further upstream calls
 const f=fresh();seedFilm(f.file,'film:tmdb:10750',[['tmdb','10750']]);seedFilm(f.file,'film:other-1',[['letterboxd','1Vuo']]);
 const split=await diaryAdopt(f);
 assert.equal(split.outcome,'conflict',JSON.stringify(split));
 sqlite(f.file,"DELETE FROM film_external_id WHERE film_id='film:other-1' AND scheme='letterboxd'");
 const lostFake=transportFake();
 const committed=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:lostFake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,pendingPair:split.pendingPair,pendingEvidence:split.pendingEvidence,source:split.source});
 assert.deepEqual([committed.outcome,committed.id],['attached','film:tmdb:10750'],JSON.stringify(committed)); // the reply the caller lost
 assert.deepEqual(lostFake.calls,{follow:0,detail:0},'the committing resubmit made no source request');
 const againFake=transportFake();
 const again=await admitDiaryUnified(f.env,{lid:'1Vuo',slug:'toy-soldiers',transport:againFake.transport,tools,cooldown:cooldownFake(),now,fenceOldWriter:async()=>true,pendingPair:split.pendingPair,pendingEvidence:split.pendingEvidence,source:split.source});
 assert.deepEqual([again.outcome,again.id],['present','film:tmdb:10750'],JSON.stringify(again));
 assert.deepEqual(againFake.calls,{follow:0,detail:0},'committed-but-lost reply reconciled with zero further upstream calls');
 assert.deepEqual(claimRows(f).map(r=>[r.scheme,r.value]),[['letterboxd','1Vuo'],['tmdb','10750']]);
 assert.equal(filmRows(f).length,2,'no second Film was minted by the lost-reply retry');
}
console.log('letterboxd-diary-admission: OK');
