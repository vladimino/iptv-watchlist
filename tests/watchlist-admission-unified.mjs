// AIR-826 / ADR 0241 slice S5a (DORMANT): the Watchlist LID-first adoption adapter (src/watchlist-admission-unified.js), on the
// real migration chain (a sqlite D1 stand-in), the real S2 unified coordinator and the real S3c refusal writer. OFFLINE: the
// bounded follow + TMDB document answers are in-process raw answers in the live shapes, and the positive/negative page cases
// run the REAL parser over the stored real markup fixture (tests/fixtures/air-678-letterboxd-real-markup); no request leaves
// this process and nothing calls the module from a live path.
// Covered: re-proof from raw answers (present-field guard: another lid on the same slug, mismatched shortlink/canonical/
// og:url/code fields, code-less page with and without captured follow provenance, missing year/TMDB agreement, no digest
// fallback), stop/until preservation with pass termination, the uncharged fence refusal, one fenced batch with both claims
// for a minted and for an existing owner of any spelling, the old one-key writer's state converged by attach, replay without
// a second source check (with the actual verified movie identity in the settlement), a lost reply reconciled from current
// state, a retained envelope resubmitted after a non-commit conflict and after a thrown before-commit failure with zero
// additional checks (and mismatched/incomplete envelopes refused without effects), a moved admission generation rejected
// whole, no mint on unresolved / refused / not-proved answers (a typed refusal recorded only as S3c evidence under the
// hold's own attempt), per-film isolation with transport/systemic stops, simultaneous attempts, the closed marker refusing
// before any check, and that the Watchlist occurrence row is carried through byte-identical.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import {evidenceInsertStatement,planIdentityEvidence} from '../src/identity-evidence.js';
import * as Watchlist from '../src/watchlist-d1.js';
import * as ADAPTER from '../src/watchlist-admission-unified.js';
import {WATCHLIST_ROUTE,WATCHLIST_RULE_VERSION,admitWatchlistItem,admitWatchlistItems,classifyWatchlistCheck,classifyWatchlistReason,createWatchlistAcquire,watchlistEvidence,watchlistSettlementOf,watchlistSourceOf,DEFINITE_SOURCE_REASONS,unfamiliarWatchlistReason} from '../src/watchlist-admission-unified.js';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';

const tools=loadPageTools();
const REAL=fs.readFileSync('tests/fixtures/air-678-letterboxd-real-markup/movie-with-tmdb-id.html','utf8');
const LANDING='https://letterboxd.com/film/toy-soldiers/';
const DETAIL={id:10750,title:'Toy Soldiers',original_title:'Toy Soldiers',release_date:'1991-06-07'};
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-watchlist-unified-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+POST_G1_CAPTURE_SQL);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;";
const STAMP='2026-11-25T10:00:00.000Z';
const AT='2026-11-25T11:59:00.000Z';
let copies=0;
const fresh=(mode='d1',options)=>{
 const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const db=d1Standin(file,options);
 return {file,db,env:{DB:db}};
};
const now=()=>new Date().toISOString();
const sha=c=>c.repeat(64);
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const films=file=>rows(file,'SELECT id FROM film ORDER BY id').map(row=>row.id);
const claims=file=>rows(file,'SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id ORDER BY film_id,scheme,value');
const receipts=file=>rows(file,'SELECT request_id,state,operation_key,target_id,error_class FROM canonical_write_receipt ORDER BY created_at,request_id');
const snapshot=file=>JSON.stringify([films(file),claims(file),receipts(file),rows(file,'SELECT * FROM film_rated_admission'),rows(file,'SELECT film_id,kind,value FROM film_alias'),rows(file,'SELECT evidence_key,subject_kind,subject_value,relation,polarity,route,method,answer_class FROM film_identity_evidence ORDER BY evidence_key'),rows(file,'SELECT kind,id,revision FROM canonical_revision ORDER BY kind,id')]);
const unchanged=(f,before,message)=>assert.equal(snapshot(f.file),before,message);
// The LID-first hold necessarily reserves and then releases its receipt (the protocol's typed abandon): a refusal after a
// verified check therefore leaves exactly that abandoned hold receipt behind. What must not move is every canonical fact.
const unchangedFacts=(f,before,message)=>{const strip=text=>{const value=JSON.parse(text);value[2]=[];return JSON.stringify(value);};assert.equal(strip(snapshot(f.file)),strip(before),message);assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,0,message+': no receipt applied');};
const seedFilm=(file,id,ids=[],{identity=null}={})=>sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,"+(identity?"'"+identity+"'":'NULL')+",'Seed','"+STAMP+"');"+ids.map(([scheme,value,trusted=1,conflicting=0])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+id+"','"+scheme+"','"+value+"',"+trusted+","+conflicting+",'{}');").join(''));
const commitStatement=statements=>statements.some(item=>/^\s*INSERT INTO film \(/i.test(item.text));
const FID='film:tmdb:10750';
const itemOf=(over={})=>({lid:'1Vuo',slug:'toy-soldiers',firstSeenSnapshotId:'snap-1',firstSeenVersion:7,queuedAt:STAMP,...over});
// The raw answers of the existing bounded check for the real fixture page (lid 1Vuo, tmdb movie 10750): the follow of
// boxd.it/1Vuo and the agreeing TMDB movie document.
const rawCheck=(html=REAL,fetchedOver={},detailOver)=>({fetched:{html,landing:new URL(LANDING),followCode:'1Vuo',...fetchedOver},detail:detailOver!==undefined?detailOver:{detail:DETAIL},observedAt:AT});
const verifiedCheck=()=>rawCheck();
const sub=(from,to,html=REAL)=>{assert.ok(html.includes(from),'fixture contains '+from);return html.replace(from,to);};
const countingCheck=answer=>{const fn=async()=>{fn.calls++;return typeof answer==='function'?answer():answer;};fn.calls=0;return fn;};
// The composing slice's fence proof (required, exact-true; see the module header). Tests pass it explicitly except the fence cases.
const FENCED=async()=>true;
const goItem=(env,item,options={})=>admitWatchlistItem(env,item,{fenceOldWriter:FENCED,tools,...options});
const goItems=(env,items,options={})=>admitWatchlistItems(env,items,{fenceOldWriter:FENCED,tools,...options});

// ===== 1. dormant boundary and the closed surface =====
{
 assert.deepEqual(Object.keys(ADAPTER).sort(),['REFUSAL_POLICIES','RETRY_CLASSES','WATCHLIST_ROUTE','WATCHLIST_RULE_VERSION','admitWatchlistItem','admitWatchlistItems','classifyWatchlistCheck','classifyWatchlistReason','createWatchlistAcquire','watchlistEvidence','watchlistSettlementOf','watchlistSourceOf','DEFINITE_SOURCE_REASONS','unfamiliarWatchlistReason'].sort());
 assert.equal(WATCHLIST_ROUTE,'watchlist_admission');
 const source=fs.readFileSync('src/watchlist-admission-unified.js','utf8');
 assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|setTimeout|setInterval|globalThis\.fetch/.test(source.replace(/\/\/.*$/gm,'')),false,'the adapter makes no request of its own, sleeps nowhere and starts no timer');
 const importers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&/from\s+['"][^'"]*watchlist-admission-unified/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(importers,[],'no source file imports the dormant adapter by ES import (the bundle reaches it through the scoped registration, as with the diary adapter)');
 // AIR-826 cutover (owner option A): the adapter IS bundled for the Watchlist route wiring (scoped registration in
 // build.mjs, after its S2 dependencies); bundle-scope.mjs itself carries no module registry. It stays
 // unreachable from every other route (the wiring branch is watchlist_admission only).
 assert.ok(fs.readFileSync('build.mjs','utf8').includes("scopedImports('src/watchlist-admission-unified.js','WatchlistAdmissionUnified'"),'bundled for the Watchlist wiring');
 assert.ok(fs.readFileSync('build.mjs','utf8').includes("scopedImports('src/film-admission-unified.js','FilmAdmissionUnified'"),'the S2 coordinator chain is bundled with it');
 assert.equal(source.includes('watchlist_admission_pending'),false,'the module never names the Watchlist ledger it must not write');
}

// ===== 2. re-proof from raw answers: the reference is verified, never repaired =====
{
 const item=itemOf();
 const ok=await classifyWatchlistCheck(item,verifiedCheck(),{tools,now:()=>AT});
 assert.deepEqual([ok.state,ok.tmdb,ok.lid,ok.slug,ok.title,ok.year],[ 'verified','10750','1Vuo','toy-soldiers','Toy Soldiers',1991],JSON.stringify(ok));
 assert.match(ok.proofDigest,/^[0-9a-f]{64}$/);
 assert.match(ok.legacyDigest,/^[0-9a-f]{64}$/);
 assert.notEqual(ok.proofDigest,ok.legacyDigest,'the common attach root is not the legacy page digest');
 const evidence=await watchlistEvidence(ok);
 assert.deepEqual([evidence.row.relation,evidence.row.polarity,evidence.row.method,evidence.row.route,evidence.row.sourceRoot,evidence.row.subjectValue,evidence.row.objectValue],['same_work','asserts','page_check','watchlist_admission',ok.proofDigest,'1Vuo','10750']);
 assert.ok(evidence.row.sourceRef.includes(':legacy:'+ok.legacyDigest),'the legacy digest rides as lineage on the evidence row');
 await assert.rejects(()=>watchlistEvidence({state:'unresolved'}),error=>error.code==='film_person_invalid');
 const classify=async(check,over={},options={})=>classifyWatchlistCheck(itemOf(over),check,{tools,now:()=>AT,...options});
 // The old flat contract is not a check any more: no raw follow, no verdict.
 assert.deepEqual([ (await classify({state:'verified',tmdb:'10750',title:'Toy Soldiers',year:1991,filmPath:'/film/toy-soldiers/',proofDigest:sha('e')})).state,(await classify({state:'verified',tmdb:'10750'})).reason],['unresolved','check_unreadable']);
 // The same raw page replayed for another lid sharing the slug: the page's own code refuses it (no substitution).
 assert.deepEqual([...Object.values(await classify(verifiedCheck(),{lid:'Zz9'})).slice(0,0),(await classify(verifiedCheck(),{lid:'Zz9'})).state,(await classify(verifiedCheck(),{lid:'Zz9'})).reason],['conflict','original_code_mismatch']);
 // Present-field contradictions refuse, each with its own name.
 const cases=[
  ['shortlink mismatch',rawCheck(sub('<head>','<head><link rel="shortlink" href="https://boxd.it/Zz9">')),'original_code_mismatch'],
  ['canonical mismatch',rawCheck(sub('<head>','<head><link rel="canonical" href="https://letterboxd.com/film/other-film/">')),'canonical_mismatch'],
  ['og:url mismatch',rawCheck(sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://letterboxd.com/film/other-film/"')),'og_url_disagrees_with_landing'],
  ['two page codes',rawCheck(sub('<input id="url-field-film-0"','<input id="url-field-film-1" type="text" value="https://boxd.it/Zz9" readonly><input id="url-field-film-0"')),'code_conflict'],
  ['foreign page code',rawCheck(sub('value="https://boxd.it/1Vuo"','value="https://elsewhere.test/1Vuo"')),'code_invalid'],
 ];
 for(const [name,check,reason] of cases){
  const seen=await classify(check);
  assert.deepEqual([seen.state,seen.reason],['conflict',reason],name+' '+JSON.stringify(seen));
 }
 // Slug mismatch: the page is another film's page than the snapshot slug.
 assert.deepEqual([(await classify(verifiedCheck(),{slug:'other-film'})).state,(await classify(verifiedCheck(),{slug:'other-film'})).reason],['conflict','slug_mismatch']);
 // Code-less page: only the captured follow's explicit code ties it to the item.
 const noCode=REAL.replace(/<input id="url-field-film-0"[^>]*>/,'');
 assert.notEqual(noCode,REAL);
 assert.equal((await classify(rawCheck(noCode))).state,'verified','the legitimate captured own-code fallback verifies');
 assert.deepEqual([(await classify(rawCheck(noCode,{followCode:undefined}))).state,(await classify(rawCheck(noCode,{followCode:undefined}))).reason],['conflict','follow_provenance_missing']);
 assert.deepEqual([(await classify(rawCheck(noCode,{followCode:'Zz9'}))).state,(await classify(rawCheck(noCode,{followCode:'Zz9'}))).reason],['conflict','original_code_mismatch']);
 assert.deepEqual([(await classify(verifiedCheck(),{})).state],['verified']);
 assert.equal((await classify(rawCheck(REAL,{followCode:'Zz9'}))).reason,'original_code_mismatch','a present follow naming another code refuses whatever the page says');
 // ADR 0277 Amendment 1: a distant release year is not compared; a document of another movie id, or none, never verifies.
 assert.equal((await classify(rawCheck(REAL,{}, {detail:{...DETAIL,release_date:'1995-01-01'}}))).state,'verified');
 const disagree=await classify(rawCheck(REAL,{}, {detail:{...DETAIL,id:99}}));
 assert.deepEqual([disagree.state,disagree.retry],['unresolved','definite'],JSON.stringify(disagree));
 assert.deepEqual([(await classify({fetched:verifiedCheck().fetched})).state,(await classify({fetched:verifiedCheck().fetched})).reason],['unresolved','detail_missing']);
 // No common-root fallback: a landing the attach root cannot normalize refuses instead of using any caller digest.
 const unrooted=await classify(rawCheck(REAL,{landing:new URL('https://letterboxd.com:8443/film/toy-soldiers/')}));
 assert.deepEqual([unrooted.state,unrooted.reason],['unresolved','proof_root_unavailable'],JSON.stringify(unrooted));
 // A TV page with a movie document is not a TV proof. An agreeing TV document verifies.
 const tvHtml=sub('themoviedb.org/movie/10750','themoviedb.org/tv/10750',sub('data-tmdb-type="movie"','data-tmdb-type="tv"'));
 const tv=await classify(rawCheck(tvHtml));
 assert.equal(tv.state,'unresolved',JSON.stringify(tv));
 const tvDoc={id:10750,name:'Toy Soldiers',original_name:'Toy Soldiers',first_air_date:'1991-06-07'};
 const tvOk=await classify(rawCheck(tvHtml,{},{detail:tvDoc}));
 assert.deepEqual([tvOk.state,tvOk.scheme,tvOk.tmdb],['verified','tmdb_tv','10750'],JSON.stringify(tvOk));
 // No slug and no lid never reach a check-shaped answer.
 assert.equal((await classify(verifiedCheck(),{slug:null})).reason,'slug_missing');
 assert.equal((await classify(verifiedCheck(),{lid:'bad id'})).reason,'invalid_lid');
 assert.equal((await classify(null)).reason,'check_unreadable');
 assert.equal((await classifyWatchlistCheck(item,verifiedCheck(),{now:()=>AT})).reason,'page_tools_missing');
 assert.equal((await classifyWatchlistCheck(item,verifiedCheck(),{now:()=>AT})).retry,'transport','missing tools is an uncharged operational failure, never a definite source refusal');
 assert.equal((await classifyWatchlistCheck(item,verifiedCheck(),{now:()=>AT})).stop,true);
 // Transport stops keep stop + until; a 404 keeps the gone class.
 const stop=await classify({fetched:{stop:'rate_limited',until:1893456000000},detail:{detail:DETAIL}});
 assert.deepEqual([stop.state,stop.reason,stop.retry,stop.stop,stop.until],['unresolved','rate_limited','transport',true,1893456000000],JSON.stringify(stop));
 const gone=await classify({fetched:{review:'fetch_failed',status:404},detail:{detail:DETAIL}});
 assert.deepEqual([gone.state,gone.reason,gone.retry],['unresolved','not_found','gone'],JSON.stringify(gone));
 // Only a checker-named policy with a digest is a typed refusal.
 const refused=await classify({state:'refused',policy:'adult',digest:sha('a')});
 assert.deepEqual([refused.state,refused.policy,refused.reason,refused.retry],['refused','adult','policy_adult','definite']);
 assert.equal((await classify({state:'refused',policy:'because',digest:sha('a')})).state,'unresolved');
 assert.equal((await classify({state:'refused',policy:'adult',digest:'x'})).state,'unresolved');
 // The source reference is carried through verbatim.
 assert.deepEqual(watchlistSourceOf(itemOf()),{lid:'1Vuo',slug:'toy-soldiers',firstSeenSnapshotId:'snap-1',firstSeenVersion:7,queuedAt:STAMP});
}

// ===== 3. the settlement mapping: resolved only on a completed admission, pending by reference otherwise =====
{
 const source=watchlistSourceOf(itemOf());
 assert.deepEqual(watchlistSettlementOf({outcome:'admitted',id:FID},{lid:'1Vuo',tmdb:'10750',source}),{lid:'1Vuo',outcome:'admitted',source,state:'resolved',terminal:true,filmId:FID,resolvedBy:'identity:10750'});
 assert.equal(watchlistSettlementOf({outcome:'present',id:FID},{lid:'1Vuo',tmdb:'10750',source}).resolvedBy,'identity:10750');
 // Without a read movie identity the existing fallback form is kept (only where no claim could be read).
 assert.equal(watchlistSettlementOf({outcome:'attached',id:'film:x'},{lid:'1Vuo',source}).resolvedBy,'identity:verified');
 for(const [outcome,retry] of [[{outcome:'conflict',reason:'split_owners'},'definite'],[{outcome:'refused',reason:'not_proved'},'definite'],[{outcome:'refused',reason:'old_writer_not_fenced'},'not_now'],[{outcome:'wait',reason:'in_flight'},'not_now'],[{outcome:'redirect'},'not_now'],[{outcome:'unknown',reason:'release_uncertain'},'not_now']]){
  const settled=watchlistSettlementOf(outcome,{lid:'1Vuo',source});
  assert.deepEqual([settled.state,settled.terminal,settled.retry,settled.source],[ 'pending',false,retry,source],JSON.stringify(outcome));
 }
 const unavailable=watchlistSettlementOf({outcome:'source_unavailable',reason:'rate_limited',detail:{retry:'transport',outcome:'unresolved',stop:true,until:1893456000000}},{lid:'1Vuo',source});
 assert.deepEqual([unavailable.state,unavailable.retry,unavailable.answerOutcome,unavailable.stop,unavailable.until,unavailable.retryAt],['pending','transport','unresolved',true,1893456000000,'2030-01-01T00:00:00.000Z'],JSON.stringify(unavailable));
 // the retained pair rides along untouched
 const pair={tmdb:'10750',lid:'1Vuo',kind:'page_check',proofDigest:sha('e'),sourceCode:'1Vuo'};
 assert.deepEqual(watchlistSettlementOf({outcome:'wait',pendingPair:pair,pendingEvidence:{row:{}}},{lid:'1Vuo',source}).pendingPair,pair);
}

// ===== 3b. the old-writer fence: no proof, no check, no write — uncharged, and a pass stop =====
{
 for(const [name,fence] of [['missing',undefined],['false',async()=>false],['truthy string',async()=>'yes'],['throwing',async()=>{throw new Error('fence unreadable');}]]){
  const f=fresh();const before=snapshot(f.file);const check=countingCheck(verifiedCheck());
  const out=await admitWatchlistItem(f.env,itemOf(),{check,tools,now,...(fence!==undefined?{fenceOldWriter:fence}:{})});
  assert.deepEqual([out.outcome,out.reason,out.terminal,out.settlement.state,out.settlement.retry],['refused','old_writer_not_fenced',false,'pending','not_now'],name+' '+JSON.stringify(out));
  assert.equal(check.calls,0,name+': the source is not checked before the fence');
  unchanged(f,before,name+': nothing written, no receipt, no Film');
 }
 const f=fresh();const asked=[];
 const pass=await admitWatchlistItems(f.env,[itemOf(),itemOf({lid:'Cd2',slug:'other-film'})],{tools,now,checkFor:item=>async()=>{asked.push(item.lid);return verifiedCheck();}});
 assert.deepEqual([pass.stopped.index,pass.stopped.code,pass.results.length,asked],[0,'old_writer_not_fenced',1,[]],JSON.stringify(pass));
 assert.deepEqual(films(f.file),[]);
}

// ===== 4. mint through LID-first: both claims, proof root, evidence and both receipts in one batch; the occurrence row untouched =====
{
 const f=fresh();
 const published=await Watchlist.publishSnapshot(f.db,[{id:'1Vuo',title:'Toy Soldiers',year:1991,url:'https://letterboxd.com/film/toy-soldiers/'}],{scanId:'scan-1',observedAt:STAMP,runId:'run-1',slotKey:'slot-1'},{now:Date.parse(AT)});
 assert.equal(published.ok,true,JSON.stringify(published));
 const pendingBefore=rows(f.file,'SELECT * FROM watchlist_admission_pending')[0];
 assert.deepEqual([pendingBefore.lid,pendingBefore.state,pendingBefore.attempts],['1Vuo','pending',0]);
 const item={lid:pendingBefore.lid,slug:'toy-soldiers',firstSeenSnapshotId:pendingBefore.first_seen_snapshot_id,firstSeenVersion:pendingBefore.first_seen_version,queuedAt:pendingBefore.updated_at};
 const check=countingCheck(verifiedCheck());
 const out=await goItem(f.env,item,{check,now});
 assert.deepEqual([out.outcome,out.id,out.terminal,out.upgraded],['admitted',FID,true,true],JSON.stringify(out));
 assert.deepEqual([out.settlement.state,out.settlement.resolvedBy,out.settlement.filmId],['resolved','identity:10750',FID]);
 assert.deepEqual(out.source,{lid:'1Vuo',slug:'toy-soldiers',firstSeenSnapshotId:pendingBefore.first_seen_snapshot_id,firstSeenVersion:pendingBefore.first_seen_version,queuedAt:pendingBefore.updated_at},'the occurrence is carried through, never rewritten');
 assert.deepEqual(films(f.file),[FID]);
 assert.deepEqual(claims(f.file).map(row=>[row.scheme,row.value,row.trusted,row.conflicting]),[['letterboxd','1Vuo',1,0],['tmdb','10750',1,0]]);
 const evidenceRow=rows(f.file,'SELECT source_root,source_ref FROM film_identity_evidence')[0];
 for(const row of rows(f.file,'SELECT provenance_json FROM film_external_id'))assert.equal(row.provenance_json.includes(evidenceRow.source_root),true,'the exact common proof root is recorded on each claim');
 assert.deepEqual(rows(f.file,'SELECT film_id,tmdb,source_code,archive_sha256,receipt_key FROM film_rated_admission'),[{film_id:FID,tmdb:'10750',source_code:'1Vuo',archive_sha256:evidenceRow.source_root,receipt_key:'d1'}]);
 assert.ok(evidenceRow.source_ref.includes(':legacy:'),'the legacy digest rides as lineage on the evidence row');
 assert.deepEqual(receipts(f.file).filter(row=>row.state==='applied').map(row=>[row.operation_key,row.target_id]),[['admission:lid:1Vuo',FID],['admission:tmdb:10750',FID]],'both keys, one origin, both applied (the LID-first hold receipt is abandoned by the protocol, never applied)');
 assert.equal(receipts(f.file).some(row=>row.state==='abandoned'&&row.operation_key==='admission:lid:1Vuo'),true,'the released hold is the protocol’s typed abandon, not a second writer');
 // the Watchlist row itself is byte-identical: admission wrote no ledger, snapshot, member or slot row
 assert.deepEqual(rows(f.file,'SELECT * FROM watchlist_admission_pending')[0],pendingBefore,'membership authority and the occurrence are untouched by the admission');
 // replay: present from current state, the source is NOT checked again, nothing new is written
 const before=snapshot(f.file);
 const again=await goItem(f.env,item,{check,now});
 assert.deepEqual([again.outcome,again.id,check.calls],['present',FID,1],JSON.stringify(again));
 assert.deepEqual([again.settlement.state,again.settlement.resolvedBy],['resolved','identity:10750'],'the D1-only present carries the actual verified movie identity from the committed claim, not a spelling');
 unchanged(f,before,'replay: one owner, two claims, two receipts, nothing new');
}

// ===== 4b. ADR 0262: a Letterboxd-first TV proof mints tmdb_tv, not a movie claim =====
{
 const f=fresh();
 const tvHtml=REAL.replace('data-tmdb-type="movie"','data-tmdb-type="tv"').replace('themoviedb.org/movie/10750','themoviedb.org/tv/10750');
 const tvDoc={id:10750,name:'Toy Soldiers',original_name:'Toy Soldiers',first_air_date:'1991-06-07'};
 const out=await goItem(f.env,itemOf(),{check:countingCheck(rawCheck(tvHtml,{},{detail:tvDoc})),now});
 assert.deepEqual([out.outcome,out.id,out.terminal],['admitted','film:tmdb_tv:10750',true],JSON.stringify(out));
 assert.deepEqual(claims(f.file).map(row=>[row.scheme,row.value,row.trusted,row.conflicting]),[['letterboxd','1Vuo',1,0],['tmdb_tv','10750',1,0]]);
 assert.equal(rows(f.file,"SELECT canonical_identity FROM film WHERE id='film:tmdb_tv:10750'")[0].canonical_identity,'tmdb_tv:10750');
 assert.deepEqual(rows(f.file,'SELECT film_id FROM film_rated_admission'),[],'TV completeness is claims plus evidence, not the movie admission row');
 assert.equal(rows(f.file,"SELECT object_kind FROM film_identity_evidence")[0].object_kind,'tmdb_tv');
 assert.deepEqual(receipts(f.file).filter(row=>row.state==='applied').map(row=>row.operation_key).sort(),['admission:lid:1Vuo','admission:tmdb_tv:10750']);
 const empty=REAL.replace('data-tmdb-id="10750"','data-tmdb-id=""').replace('themoviedb.org/movie/10750','themoviedb.org/tv/61859');
 const night={id:61859,name:'Toy Soldiers',original_name:'Toy Soldiers',first_air_date:'1991-06-07'};
 const emptySeen=await classifyWatchlistCheck(itemOf(),rawCheck(empty,{},{detail:night}),{tools,now:()=>AT});
 assert.deepEqual([emptySeen.state,emptySeen.scheme,emptySeen.tmdb],['verified','tmdb_tv','61859'],JSON.stringify(emptySeen));
}

// ===== 5. existing owners of any spelling, and the older one-key writer's state converged =====
{
 // (a) a historical Film holds the lid claim only: the movie claim is added to IT
 const f=fresh();seedFilm(f.file,'film:1Vuo',[['letterboxd','1Vuo']]);
 const out=await goItem(f.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([out.outcome,out.id,out.added],['attached','film:1Vuo',['tmdb']],JSON.stringify(out));
 assert.deepEqual(films(f.file),['film:1Vuo']);
 // (b) a historical Film holds the movie claim only under a non-literal id
 const g=fresh();seedFilm(g.file,'film:slug-toy',[['tmdb','10750']],{identity:'tmdb:10750'});
 const out2=await goItem(g.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([out2.outcome,out2.id,out2.added],['attached','film:slug-toy',['letterboxd']],JSON.stringify(out2));
 // (c) the older writer already admitted the pair (tmdb claim + admission row, no lid claim, no evidence): attach converges it
 const h=fresh();seedFilm(h.file,FID,[['tmdb','10750']],{identity:'tmdb:10750'});
 sqlite(h.file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('"+FID+"','10750','1Vuo','"+sha('9')+"','Toy Soldiers',1991,'d1','tmdb_10750','"+STAMP+"','old-writer','"+STAMP+"')");
 const out3=await goItem(h.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([out3.outcome,out3.id,out3.added],['attached',FID,['letterboxd']],JSON.stringify(out3));
 assert.deepEqual(claims(h.file).map(row=>row.scheme+'|'+row.value).sort(),['letterboxd|1Vuo','tmdb|10750']);
 assert.equal(rows(h.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,1,'the attach records this check’s evidence');
 assert.deepEqual(rows(h.file,'SELECT request_id,archive_sha256 FROM film_rated_admission'),[{request_id:'old-writer',archive_sha256:sha('9')}],'keep-first: the older admission row is never overwritten');
}

// ===== 5b. ADR 0217 8b legacy adoption: an existing legacy-key row keeps the ONE causal root =====
{
 const f=fresh();
 seedFilm(f.file,FID,[['tmdb','10750']],{identity:'tmdb:10750'});
 const seen=await classifyWatchlistCheck(itemOf(),verifiedCheck(),{tools,now:()=>AT});
 assert.equal(seen.state,'verified');
 const legacyPlan=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:'1Vuo'},relation:'same_work',object:{kind:'tmdb_movie',value:'10750'},polarity:'asserts',route:'watchlist_admission',method:'page_check',sourceRoot:seen.legacyDigest,
  sourceRef:'watchlist:watchlist-lid-admission-v1:legacy:'+seen.legacyDigest,observedAt:AT});
 const [insertSql,insertParams]=evidenceInsertStatement(legacyPlan,{filmId:FID,requestId:'legacy-seed',at:AT});
 await f.db.prepare(insertSql).bind(...insertParams).run();
 assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,1);
 const out=await goItem(f.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([out.outcome,out.id,out.added],['attached',FID,['letterboxd']],JSON.stringify(out));
 const evRows=rows(f.file,"SELECT source_root,source_ref FROM film_identity_evidence WHERE relation='same_work'");
 assert.equal(evRows.length,1,'no second distinct causal root for the same check: '+JSON.stringify(evRows));
 assert.equal(evRows[0].source_root,seen.legacyDigest,'the legacy root is adopted, not the new common root beside it');
 const lidClaim=rows(f.file,"SELECT provenance_json FROM film_external_id WHERE scheme='letterboxd'")[0];
 assert.ok(lidClaim.provenance_json.includes(seen.legacyDigest),'the added claim records the adopted legacy root');
 assert.ok(!lidClaim.provenance_json.includes(seen.proofDigest),'pair and evidence roots stay consistent under the adopted root');
}

// ===== 6. refusals and conflicts write nothing and stay pending; stops carry stop/until =====
{
 // split owners: the movie claim on one Film, the lid on another
 const f=fresh();seedFilm(f.file,'film:a',[['tmdb','10750']]);seedFilm(f.file,'film:b',[['letterboxd','1Vuo']]);
 const before=snapshot(f.file);
 const split=await goItem(f.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([split.outcome,split.reason,split.settlement.state,split.settlement.retry],['conflict','split_owners','pending','definite'],JSON.stringify(split));
 assert.deepEqual(split.settlement.source.lid,'1Vuo','pending by its source reference');
 unchangedFacts(f,before,'split owners: nothing written, no mint, no receipt');
 // original code mismatch on the captured follow: another lid's follow replayed for this item
 const g=fresh();const beforeG=snapshot(g.file);
 const mismatch=await goItem(g.env,itemOf(),{check:countingCheck(rawCheck(REAL,{followCode:'Zz9'})),now});
 assert.deepEqual([mismatch.outcome,mismatch.reason,mismatch.settlement.retry],['source_unavailable','original_code_mismatch','definite'],JSON.stringify(mismatch));
 unchangedFacts(g,beforeG,'a mismatched original code mints nothing: no canonical fact, no applied receipt');
 // transport stop and gone answers: no Film, settlement carries stop/until and the class
 const t=fresh();
 const stopped=await goItem(t.env,itemOf(),{check:countingCheck({fetched:{stop:'rate_limited',until:1893456000000},detail:{detail:DETAIL}}),now});
 assert.deepEqual([stopped.outcome,stopped.settlement.state,stopped.settlement.retry,stopped.settlement.stop,stopped.settlement.until,stopped.settlement.retryAt],['source_unavailable','pending','transport',true,1893456000000,'2030-01-01T00:00:00.000Z'],JSON.stringify(stopped));
 assert.deepEqual(films(t.file),[]);
 const gone=await goItem(t.env,itemOf(),{check:countingCheck({fetched:{review:'fetch_failed',status:404},detail:{detail:DETAIL}}),now});
 assert.equal(gone.settlement.retry,'gone');
 assert.deepEqual(films(t.file),[]);
 // a missing slug never reaches the check
 const noslug=fresh();const check=countingCheck(verifiedCheck());
 const missing=await goItem(noslug.env,itemOf({slug:null}),{check,now});
 assert.deepEqual([missing.outcome,missing.reason,check.calls],['source_unavailable','slug_missing',0],JSON.stringify(missing));
 // not proved by the ledger (a restricts-only row): S2 refused, never a mint
 const r=fresh();sqlite(r.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('3')+"','film:x','letterboxd_lid','1Vuo','same_work','tmdb_movie','10750','restricts','letterboxd_export_import','title_year_search','"+sha('4')+"','x','"+STAMP+"','live','req2','"+STAMP+"')");
 const beforeR=snapshot(r.file);
 const notProved=await goItem(r.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([notProved.outcome,notProved.reason,notProved.settlement.state],['refused','not_proved','pending'],JSON.stringify(notProved));
 unchangedFacts(r,beforeR,'not proved never mints: no canonical fact, no applied receipt');
}

// ===== 7. a typed refusal is S3c evidence under the hold's own attempt, and stays pending =====
{
 const f=fresh();
 const refusedCheck=countingCheck({state:'refused',policy:'adult',digest:sha('a')});
 const out=await goItem(f.env,itemOf(),{check:refusedCheck,env:f.env,coverageEpoch:'epoch-1',now});
 assert.deepEqual([out.outcome,out.reason],['source_unavailable','policy_adult'],JSON.stringify(out));
 assert.deepEqual([out.detail.refusalRecorded,out.detail.policy,out.settlement.state,out.settlement.retry],[true,'adult','pending','definite'],JSON.stringify(out));
 assert.deepEqual(films(f.file),[],'a refusal is not a Film');
 const row=rows(f.file,"SELECT subject_kind,subject_value,relation,route,method,answer_class,rule_version,source_scope FROM film_identity_evidence WHERE relation='lookup_answer'")[0];
 assert.deepEqual(row,{subject_kind:'letterboxd_lid',subject_value:'1Vuo',relation:'lookup_answer',route:'watchlist_admission',method:'upstream_lookup',answer_class:'refused',rule_version:WATCHLIST_RULE_VERSION,source_scope:'epoch-1'},JSON.stringify(row));
 // without an epoch the same answer is returned unrecorded instead of being stored under a foreign attempt
 const g=fresh();
 const loose=await createWatchlistAcquire({item:itemOf(),check:countingCheck({state:'refused',policy:'adult',digest:sha('a')}),tools})({requestId:'r',attempt:1});
 assert.deepEqual([loose.ok,loose.refusalRecorded,loose.refusalNotRecorded],[false,false,'no_attempt_or_epoch']);
 assert.deepEqual(films(g.file),[]);
}

// ===== 8. lost reply, moved generation (the pin beneath the fence), closed marker =====
{
 // a lost reply: the commit batch landed, the answer was lost; the retry reconciles from current state with no second check
 const g=fresh();
 const real=g.db.batch.bind(g.db);
 let lost=true;
 g.db.batch=async statements=>{const out=await real(statements);if(lost&&commitStatement(statements)){lost=false;throw new Error('connection lost after commit');}return out;};
 const check=countingCheck(verifiedCheck());
 await assert.rejects(()=>goItem(g.env,itemOf(),{check,now}),error=>{assert.equal(error.code,'film_person_unavailable',String(error?.stack||error));assert.equal(error.pendingPair?.lid,'1Vuo','the retained pair survives the lost reply');return true;});
 assert.deepEqual(films(g.file),[FID],'the batch did commit');
 const before=snapshot(g.file);
 const retry=await goItem(g.env,itemOf(),{check,now});
 assert.deepEqual([retry.outcome,retry.id,check.calls],['present',FID,1],JSON.stringify(retry));
 unchanged(g,before,'the lost reply is reconciled: no second write, no second check');
 // a moved admission generation between the pin read and the commit: the whole batch rolls back, and the attempt surfaces
 // as the systemic moved-generation error. The chain triggers are dropped for the move itself, as the refusal writer's own
 // stale-generation fixtures do (in production the d1 generation is terminal, so this is the operator/reset path the pin
 // exists to catch).
 const m=fresh();
 let moved=false;
 const movedCheck=async()=>{if(!moved){moved=true;sqlite(m.file,"DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1");}return verifiedCheck();};
 await assert.rejects(()=>goItem(m.env,itemOf(),{check:movedCheck,now}),code('film_person_generation_moved'));
 assert.equal(moved,true);
 assert.deepEqual(films(m.file),[],'a stale-generation attempt wrote no Film');
 assert.equal(claims(m.file).length,0);
 // closed marker: refused before the source is even checked
 const c=fresh('closed');const closedCheck=countingCheck(verifiedCheck());const beforeC=snapshot(c.file);
 await assert.rejects(()=>goItem(c.env,itemOf(),{check:closedCheck,now}),code('letterboxd_admission_closed'));
 assert.equal(closedCheck.calls,0,'no check under a closed marker');
 unchanged(c,beforeC,'nothing written under closed');
}

// ===== 9. an old writer moves the revision after the plan: the batch rolls back whole and the retry replans =====
{
 let movedOnce=false;
 const f=fresh('d1',{});
 f.env.DB=d1Standin(f.file,{onBatch:async statements=>{
  if(!movedOnce&&commitStatement(statements)){movedOnce=true;sqlite(f.file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+FID+"',5,'"+STAMP+"')");}
  else if(movedOnce&&commitStatement(statements))assert.deepEqual([films(f.file).length,claims(f.file).length],[0,0],'the batch that lost the CAS wrote nothing');
 }});
 const out=await goItem(f.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.equal(movedOnce,true);
 assert.deepEqual([out.outcome,out.id],['admitted',FID],JSON.stringify(out));
 assert.equal(Number(rows(f.file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='"+FID+"'")[0].revision),6);
}

// ===== 10. retained envelope: resubmit after a non-commit outcome and after a thrown failure, with zero new checks =====
{
 // (a) split owners first: the acquired pair is retained on the conflict outcome; once the split is healed in the
 // fixture, the SAME envelope resubmits to the attach with no source check at all.
 const f=fresh();seedFilm(f.file,'film:a',[['tmdb','10750']]);seedFilm(f.file,'film:b',[['letterboxd','1Vuo']]);
 const first=await goItem(f.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.equal(first.outcome,'conflict',JSON.stringify(first));
 assert.deepEqual([first.pendingPair?.lid,first.pendingPair?.tmdb,first.pendingPair?.sourceCode],['1Vuo','10750','1Vuo'],'the acquired pair is retained on the non-commit outcome');
 assert.ok(first.pendingEvidence?.row,'its evidence is retained with it');
 assert.deepEqual(first.envelope,{pair:first.pendingPair,evidence:first.pendingEvidence,source:first.source},'the returned envelope carries the original source automatically');
 assert.deepEqual(first.settlement.envelope,first.envelope,'the settlement carries the same envelope');
 sqlite(f.file,"DELETE FROM film_external_id WHERE film_id='film:b' AND scheme='letterboxd'");
 const spy=countingCheck(()=>{throw new Error('must not check');});
 const retried=await admitWatchlistItem(f.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:first.envelope});
 assert.deepEqual([retried.outcome,retried.id,retried.added,spy.calls],['attached','film:a',['letterboxd'],0],JSON.stringify(retried));
 assert.deepEqual([retried.settlement.state,retried.settlement.resolvedBy],['resolved','identity:10750']);
 // (b) a before-commit failure throws with the envelope on the error; resubmitting it commits with no new check.
 let armed=true;
 const g=fresh('d1',{onBatch:async statements=>{if(armed&&commitStatement(statements)){armed=false;throw new Error('worker died before the commit');}}});
 const check=countingCheck(verifiedCheck());
 let thrown=null;
 try{await goItem(g.env,itemOf(),{check,now});}catch(error){thrown=error;}
 assert.ok(thrown,'the before-commit failure throws');
 assert.equal(thrown.code,'film_person_unavailable',String(thrown?.stack||thrown));
 assert.deepEqual([thrown.pendingPair?.lid,thrown.pendingPair?.tmdb],['1Vuo','10750'],'the retained pair rides on the thrown failure');
 assert.deepEqual(thrown.envelope,{pair:thrown.pendingPair,evidence:thrown.pendingEvidence,source:watchlistSourceOf(itemOf())},'the thrown failure carries the exact envelope with its original source');
 assert.deepEqual(films(g.file),[],'nothing committed before the failure');
 const spy2=countingCheck(()=>{throw new Error('must not check');});
 const committed=await admitWatchlistItem(g.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy2,envelope:thrown.envelope});
 assert.deepEqual([committed.outcome,committed.id,spy2.calls,check.calls],['admitted',FID,0,1],JSON.stringify(committed));
 // (c) a mismatched or incomplete envelope refuses without effects, requests or charges.
 const m=fresh();const beforeM=snapshot(m.file);
 const mismatch=await admitWatchlistItem(m.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:{pair:{...first.envelope.pair,lid:'Zz9',sourceCode:'Zz9'},evidence:first.envelope.evidence,source:first.envelope.source}});
 assert.deepEqual([mismatch.outcome,mismatch.reason,mismatch.settlement.state,mismatch.settlement.retry],['refused','pending_pair_mismatch','pending','not_now'],JSON.stringify(mismatch));
 const missingSource=await admitWatchlistItem(m.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:{pair:first.envelope.pair,evidence:first.envelope.evidence}});
 assert.deepEqual([missingSource.outcome,missingSource.reason,missingSource.settlement.retry],['refused','pending_pair_incomplete','not_now'],JSON.stringify(missingSource));
 const incomplete=await admitWatchlistItem(m.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:{pair:first.envelope.pair,source:first.envelope.source}});
 assert.deepEqual([incomplete.outcome,incomplete.reason],['refused','pending_pair_incomplete'],JSON.stringify(incomplete));
 const wrongSlug=await admitWatchlistItem(m.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:{...first.envelope,source:{...first.envelope.source,slug:'other-film'}}});
 assert.equal(wrongSlug.reason,'pending_pair_mismatch',JSON.stringify(wrongSlug));
 const wrongOccurrence=await admitWatchlistItem(m.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:{...first.envelope,source:{...first.envelope.source,firstSeenVersion:99}}});
 assert.equal(wrongOccurrence.reason,'pending_pair_mismatch',JSON.stringify(wrongOccurrence));
 const wrongQueuedAt=await admitWatchlistItem(m.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:{...first.envelope,source:{...first.envelope.source,queuedAt:'2026-01-01T00:00:00.000Z'}}});
 assert.equal(wrongQueuedAt.reason,'pending_pair_mismatch',JSON.stringify(wrongQueuedAt));
 const wrongRouteEvidence=await planIdentityEvidence({subject:{kind:'letterboxd_lid',value:'1Vuo'},relation:'same_work',object:{kind:'tmdb_movie',value:'10750'},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:first.envelope.pair.proofDigest,sourceRef:'diary:1Vuo:page_check',observedAt:AT});
 const wrongRoute=await admitWatchlistItem(m.env,itemOf(),{fenceOldWriter:FENCED,tools,now,check:spy,envelope:{...first.envelope,evidence:wrongRouteEvidence}});
 assert.deepEqual([wrongRoute.outcome,wrongRoute.reason],['refused','pending_pair_mismatch'],'a Diary-route evidence envelope is not a Watchlist retry, even with a valid recomputed key: '+JSON.stringify(wrongRoute));
 assert.equal(spy.calls,0,'no envelope refusal ever checks the source');
 unchanged(m,beforeM,'mismatched/incomplete envelopes write nothing');
}

// ===== 11. per-film isolation, transport stop, systemic stop, simultaneous attempts =====
{
 // (a) a definite conflict is isolated: the next item still runs (and a non-stop unavailability does not end the pass).
 const f=fresh();
 seedFilm(f.file,'film:a',[['tmdb','10750']]);seedFilm(f.file,'film:b',[['letterboxd','1Vuo']]);
 const seen=[];
 const pass=await goItems(f.env,[itemOf(),itemOf({lid:'Cd2',slug:'other-film'})],{now,checkFor:item=>async()=>{seen.push(item.lid);return item.lid==='Cd2'?{fetched:{review:'fetch_failed',status:404},detail:{detail:DETAIL}}:verifiedCheck();}});
 assert.equal(pass.stopped,null,JSON.stringify(pass));
 assert.deepEqual(pass.results.map(row=>[row.outcome,row.settlement.state]),[['conflict','pending'],['source_unavailable','pending']],JSON.stringify(pass.results));
 assert.deepEqual(seen,['1Vuo','Cd2'],'the conflict did not block the next item');
 // (b) an adapter-level definite conflict (another lid replayed) is isolated the same way, and the good item mints.
 const g=fresh();const seenG=[];
 const passG=await goItems(g.env,[itemOf({lid:'Cd2',slug:'toy-soldiers'}),itemOf()],{now,checkFor:item=>async()=>{seenG.push(item.lid);return verifiedCheck();}});
 assert.equal(passG.stopped,null,JSON.stringify(passG));
 assert.deepEqual(passG.results.map(row=>[row.outcome,row.settlement.state]),[['source_unavailable','pending'],['admitted','resolved']],JSON.stringify(passG.results));
 assert.deepEqual(seenG,['Cd2','1Vuo']);
 assert.deepEqual(films(g.file),[FID]);
 // (c) a transport stop ends the pass at once: no later item is checked.
 const s=fresh();const seenS=[];
 const stopPass=await goItems(s.env,[itemOf(),itemOf({lid:'Cd2',slug:'other-film'}),itemOf({lid:'Ef3',slug:'third-film'})],{now,checkFor:item=>async()=>{
  seenS.push(item.lid);
  if(item.lid==='Cd2')return {fetched:{stop:'forbidden',until:1893456000000},detail:{detail:DETAIL}};
  return verifiedCheck();
 }});
 assert.deepEqual([stopPass.stopped.index,stopPass.stopped.code,stopPass.results.length,seenS],[1,'transport_stop',2,['1Vuo','Cd2']],JSON.stringify(stopPass));
 assert.deepEqual([stopPass.results[1].settlement.stop,stopPass.results[1].settlement.until],[true,1893456000000]);
 assert.deepEqual(films(s.file),[FID],'only the first item admitted before the stop');
 // (c2) a review-shaped 503 is a transport stop too (the live check stops on every transport-class outcome): the
 // pass ends there and the next item is never checked.
 const t503=fresh();const seen503=[];
 const pass503=await goItems(t503.env,[itemOf(),itemOf({lid:'Cd2',slug:'other-film'})],{now,checkFor:item=>async()=>{seen503.push(item.lid);return item.lid==='1Vuo'?{fetched:{review:'fetch_failed',status:503},detail:{detail:DETAIL}}:verifiedCheck();}});
 assert.deepEqual([pass503.stopped.index,pass503.stopped.code,pass503.results.length,seen503],[0,'transport_stop',1,['1Vuo']],JSON.stringify(pass503));
 assert.deepEqual([pass503.results[0].settlement.stop,pass503.results[0].settlement.retry],[true,'transport']);
 // systemic stop: the second item moves the generation inside its check (after classification, at its commit); the
 // third is never attempted
 const m=fresh();
 let thirdCalls=0;
 const sysPass=await goItems(m.env,[itemOf({lid:'Cd2',slug:'other-film'}),itemOf(),itemOf({lid:'Ef3',slug:'third-film'})],{now,checkFor:item=>async()=>{
  if(item.lid==='Cd2')return {fetched:{review:'fetch_failed',status:404},detail:{detail:DETAIL}};
  if(item.lid==='1Vuo'){sqlite(m.file,"DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1");return verifiedCheck();}
  thirdCalls++;
  return verifiedCheck();
 }});
 // The first item is gone (uncharged pass continues); the second item's moved generation rejects its commit whole and
 // stops the pass.
 assert.deepEqual([sysPass.stopped.index,sysPass.stopped.code],[1,'film_person_generation_moved'],JSON.stringify(sysPass));
 assert.equal(thirdCalls,0,'items after the systemic stop are untouched');
 // simultaneous LID-first attempts for one reference: exactly one Film, both claims, the loser present on retry
 const c=fresh();
 const checkA=countingCheck(verifiedCheck()),checkB=countingCheck(verifiedCheck());
 const [a,b]=await Promise.all([goItem(c.env,itemOf(),{check:checkA,now}),goItem(c.env,itemOf(),{check:checkB,now})]);
 assert.ok([a.outcome,b.outcome].includes('admitted'),JSON.stringify([a,b]));
 assert.ok([a.outcome,b.outcome].every(item=>['admitted','present','wait','deferred','source_unavailable'].includes(item)),JSON.stringify([a,b]));
 assert.deepEqual(films(c.file),[FID]);
 assert.equal(claims(c.file).length,2);
 assert.equal((await goItem(c.env,itemOf(),{check:countingCheck(verifiedCheck()),now})).outcome,'present');
}

// ADR 0252 decisions 6/10: a conflict or refusal is charged (definite) only for a typed BUSINESS identity reason; operational, contended, retired-cap and unlisted reasons stay uncharged not-now and non-terminal.
{
 for(const reason of ['ledger_refuted','not_proved','evidence_not_in_force','canonical_identity_mismatch','code_on_other_film','split_owners'])
  assert.deepEqual([reason,watchlistSettlementOf({outcome:'conflict',reason},{lid:'1Vuo'}).retry,watchlistSettlementOf({outcome:'refused',reason},{lid:'1Vuo'}).retry],[reason,'definite','definite']);
 for(const reason of ['evidence_ledger_absent','revision_moved','target_moved','contended','release_uncertain','history_exhausted','operation_key_history_exhausted','something_new',undefined]){
  const a=watchlistSettlementOf({outcome:'conflict',reason},{lid:'1Vuo'}),b=watchlistSettlementOf({outcome:'refused',reason},{lid:'1Vuo'});
  assert.deepEqual([a.retry,a.terminal,a.state,b.retry,b.terminal,b.state],['not_now',false,'pending','not_now',false,'pending'],String(reason));
 }
 // review round 6: only an UNFAMILIAR reason is marked `unclassified` (the caller applies the fixed last-tier delay, no charge); a known operational one is re-readable at once; a business one is charged
 for(const [reason,marked] of [['evidence_ledger_absent',false],['contended',false],['in_flight',false],['something_new',true],['revision_moved',true],['history_exhausted',true]]){
  const out=watchlistSettlementOf({outcome:'refused',reason},{lid:'1Vuo'});
  assert.equal(out.unclassified===true,marked,reason);assert.equal(out.retry,'not_now',reason);
 }
 assert.equal(watchlistSettlementOf({outcome:'refused',reason:'ledger_refuted'},{lid:'1Vuo'}).unclassified,undefined);
}

// P1.2e: the actual source_unavailable mapping (no hand-added flag). An unfamiliar source reason is an uncharged not_now
// marked unclassified; known definite / transport answers keep their class; parity with the Diary inventory.
{
 const unfamiliar=watchlistSettlementOf({outcome:'source_unavailable',reason:'brand_new_source_answer'},{lid:'1Vuo'});
 assert.equal(unfamiliar.retry,'not_now');assert.equal(unfamiliar.unclassified,true);
 const viaRefused=watchlistSettlementOf({outcome:'source_unavailable',reason:'source_unavailable',detail:{outcome:'refused',reason:'brand_new_policy_answer'}},{lid:'1Vuo'});
 assert.equal(viaRefused.retry,'not_now');assert.equal(viaRefused.unclassified,true);
 const known=watchlistSettlementOf({outcome:'source_unavailable',reason:'detail_missing'},{lid:'1Vuo'});
 assert.equal(known.retry,'definite');assert.equal(known.unclassified,undefined);
 const transport=watchlistSettlementOf({outcome:'source_unavailable',reason:'rate_limited'},{lid:'1Vuo'});
 assert.equal(transport.retry,'transport');assert.equal(transport.unclassified,undefined);
 assert.equal(classifyWatchlistReason('brand_new_source_answer'),'not_now');
 assert.equal(unfamiliarWatchlistReason('brand_new_source_answer'),true);assert.equal(unfamiliarWatchlistReason('detail_missing'),false);
}

console.log('watchlist-admission-unified: ok');
