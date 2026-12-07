// AIR-826 / ADR 0241 slice S5a (DORMANT): the Watchlist LID-first adoption adapter (src/watchlist-admission-unified.js), on the
// real migration chain (a sqlite D1 stand-in), the real S2 unified coordinator and the real S3c refusal writer. OFFLINE: the
// bounded page/TMDB check is an in-process fake answering in the check contract; no request leaves this process and nothing
// calls the module from a live path.
// Covered: the pure check classification (slug/short-code/source-code mismatches never repaired), the settlement mapping
// (resolved only on a committed admission, everything else pending by source reference), one fenced batch with both claims
// for a minted and for an existing owner of any spelling, the old one-key writer's state converged by attach, replay without
// a second source check, a lost reply reconciled from current state, a moved admission generation rejected whole, no mint on
// unresolved / refused / not-proved answers (a typed refusal recorded only as S3c evidence under the hold's own attempt),
// per-film isolation with a systemic stop, simultaneous attempts, the closed marker refusing before any check, and that the
// Watchlist occurrence row is carried through byte-identical (membership, SLA clock and pin untouched).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as ADAPTER from '../src/watchlist-admission-unified.js';
import {WATCHLIST_ROUTE,WATCHLIST_RULE_VERSION,admitWatchlistItem,admitWatchlistItems,classifyWatchlistCheck,classifyWatchlistReason,createWatchlistAcquire,watchlistEvidence,watchlistSettlementOf,watchlistSourceOf} from '../src/watchlist-admission-unified.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-watchlist-unified-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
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
const unchangedFacts=(f,before,message)=>{const parts=snapshot(f.file).replace(/^\[/,'[');const strip=text=>{const value=JSON.parse(text);value[2]=[];return JSON.stringify(value);};assert.equal(strip(parts),strip(before),message);assert.equal(rows(f.file,"SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE state='applied'")[0].n,0,message+': no receipt applied');};
const seedFilm=(file,id,ids=[],{identity=null}={})=>sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,"+(identity?"'"+identity+"'":'NULL')+",'Seed','"+STAMP+"');"+ids.map(([scheme,value,trusted=1,conflicting=0])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+id+"','"+scheme+"','"+value+"',"+trusted+","+conflicting+",'{}');").join(''));
const commitStatement=statements=>statements.some(item=>/^\s*INSERT INTO film \(/i.test(item.text));
const FID='film:tmdb:603';
const itemOf=(over={})=>({lid:'Ab1',slug:'the-matrix',firstSeenSnapshotId:'snap-1',firstSeenVersion:7,queuedAt:STAMP,...over});
const verifiedCheck=(over={})=>({state:'verified',tmdb:'603',title:'The Matrix',year:1999,filmPath:'/film/the-matrix/',proofDigest:sha('e'),observedAt:AT,...over});
const countingCheck=answer=>{const fn=async()=>{fn.calls++;return typeof answer==='function'?answer():answer;};fn.calls=0;return fn;};
// The composing slice's fence proof (required, exact-true; see the module header). Tests pass it explicitly except the fence cases.
const FENCED=async()=>true;
const goItem=(env,item,options={})=>admitWatchlistItem(env,item,{fenceOldWriter:FENCED,...options});
const goItems=(env,items,options={})=>admitWatchlistItems(env,items,{fenceOldWriter:FENCED,...options});

// ===== 1. dormant boundary and the closed surface =====
{
 assert.deepEqual(Object.keys(ADAPTER).sort(),['REFUSAL_POLICIES','RETRY_CLASSES','WATCHLIST_ROUTE','WATCHLIST_RULE_VERSION','admitWatchlistItem','admitWatchlistItems','classifyWatchlistCheck','classifyWatchlistReason','createWatchlistAcquire','watchlistEvidence','watchlistSettlementOf','watchlistSourceOf'].sort());
 assert.equal(WATCHLIST_ROUTE,'watchlist_admission');
 const source=fs.readFileSync('src/watchlist-admission-unified.js','utf8');
 assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|setTimeout|setInterval|globalThis\.fetch/.test(source.replace(/\/\/.*$/gm,'')),false,'the adapter makes no request of its own, sleeps nowhere and starts no timer');
 const importers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&/from\s+['"][^'"]*watchlist-admission-unified/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(importers,[],'no source file imports the dormant adapter: it is not wired to any route, job, producer or Admin action');
 assert.equal(fs.readFileSync('build.mjs','utf8').includes('watchlist-admission-unified'),false,'not bundled');
 assert.equal(source.includes('watchlist_admission_pending'),false,'the module never names the Watchlist ledger it must not write');
}

// ===== 2. pure classification: the reference is verified, never repaired =====
{
 const item=itemOf();
 const ok=classifyWatchlistCheck(item,verifiedCheck());
 assert.deepEqual([ok.state,ok.tmdb,ok.lid,ok.slug,ok.title,ok.year,ok.proofDigest],[ 'verified','603','Ab1','the-matrix','The Matrix',1999,sha('e')],JSON.stringify(ok));
 const evidence=await watchlistEvidence(ok);
 assert.deepEqual([evidence.row.relation,evidence.row.polarity,evidence.row.method,evidence.row.route,evidence.row.sourceRoot,evidence.row.subjectValue,evidence.row.objectValue],['same_work','asserts','page_check','watchlist_admission',sha('e'),'Ab1','603']);
 await assert.rejects(()=>watchlistEvidence({state:'unresolved'}),error=>error.code==='film_person_invalid');
 // the common root of the checker wins over its legacy digest (S2 roots evidence in the proof digest)
 assert.equal(classifyWatchlistCheck(item,verifiedCheck({commonRoot:sha('c')})).proofDigest,sha('c'));
 // original-code and page contradictions are conflicts, never replaced values
 for(const [over,reason] of [[{filmPath:'/film/other/'},'slug_mismatch'],[{shortCode:'Zz9'},'shortlink_mismatch'],[{sourceCode:'Zz9'},'source_code_mismatch'],[{year:'1999'},'page_year_inconsistent']])
  assert.deepEqual([...Object.values(classifyWatchlistCheck(item,verifiedCheck(over))).slice(0,0),classifyWatchlistCheck(item,verifiedCheck(over)).state,classifyWatchlistCheck(item,verifiedCheck(over)).reason],['conflict',reason],JSON.stringify(over));
 // malformed verified answers are unresolved
 for(const [over,reason] of [[{tmdb:'tmdb_603'},'tmdb_invalid'],[{tmdb:'0'},'tmdb_invalid'],[{title:' '},'title_missing'],[{proofDigest:'abc'},'proof_digest_missing'],[{commonRoot:'abc',proofDigest:undefined},'proof_digest_missing']])
  assert.deepEqual([classifyWatchlistCheck(item,verifiedCheck(over)).state,classifyWatchlistCheck(item,verifiedCheck(over)).reason],['unresolved',reason],JSON.stringify(over));
 // no slug and no lid never reach a check-shaped answer
 assert.deepEqual([classifyWatchlistCheck(itemOf({slug:null}),verifiedCheck()).state,classifyWatchlistCheck(itemOf({slug:null}),verifiedCheck()).reason],['unresolved','slug_missing']);
 assert.deepEqual([classifyWatchlistCheck(itemOf({lid:'bad id'}),verifiedCheck()).state,classifyWatchlistCheck(itemOf({lid:'bad id'}),verifiedCheck()).reason],['unresolved','invalid_lid']);
 assert.equal(classifyWatchlistCheck(item,null).reason,'check_unreadable');
 // transport / gone classes of ADR 0207 decision 4b
 for(const [reason,cls] of [['rate_limited','transport'],['challenge','transport'],['upstream_5xx','transport'],['not_found','gone'],['in_flight','not_now'],['slug_mismatch','definite'],['whatever','definite']])assert.equal(classifyWatchlistReason(reason),cls,reason);
 assert.deepEqual([classifyWatchlistCheck(item,{state:'unresolved',reason:'rate_limited',stop:true}).retry,classifyWatchlistCheck(item,{state:'unresolved',reason:'rate_limited',stop:true}).stop],['transport',true]);
 assert.equal(classifyWatchlistCheck(item,{state:'pending',reason:'not_found'}).retry,'gone');
 // only a checker-named policy with a digest is a typed refusal
 const refused=classifyWatchlistCheck(item,{state:'refused',policy:'adult',digest:sha('a')});
 assert.deepEqual([refused.state,refused.policy,refused.reason,refused.retry],['refused','adult','policy_adult','definite']);
 assert.equal(classifyWatchlistCheck(item,{state:'refused',policy:'because',digest:sha('a')}).state,'unresolved');
 assert.equal(classifyWatchlistCheck(item,{state:'refused',policy:'adult',digest:'x'}).state,'unresolved');
 // the source reference is carried through verbatim
 assert.deepEqual(watchlistSourceOf(itemOf()),{lid:'Ab1',slug:'the-matrix',firstSeenSnapshotId:'snap-1',firstSeenVersion:7,queuedAt:STAMP});
}

// ===== 3. the settlement mapping: resolved only on a completed admission, pending by reference otherwise =====
{
 const source=watchlistSourceOf(itemOf());
 assert.deepEqual(watchlistSettlementOf({outcome:'admitted',id:FID},{lid:'Ab1',tmdb:'603',source}),{lid:'Ab1',outcome:'admitted',source,state:'resolved',terminal:true,filmId:FID,resolvedBy:'identity:603'});
 assert.equal(watchlistSettlementOf({outcome:'present',id:FID},{lid:'Ab1',tmdb:'603',source}).resolvedBy,'identity:603');
 assert.equal(watchlistSettlementOf({outcome:'attached',id:'film:x'},{lid:'Ab1',source}).resolvedBy,'identity:verified');
 for(const [outcome,retry] of [[{outcome:'conflict',reason:'split_owners'},'definite'],[{outcome:'refused',reason:'not_proved'},'definite'],[{outcome:'wait',reason:'in_flight'},'not_now'],[{outcome:'redirect'},'not_now'],[{outcome:'unknown',reason:'release_uncertain'},'not_now'],[{outcome:'history_exhausted'},'definite']]){
  const settled=watchlistSettlementOf(outcome,{lid:'Ab1',source});
  assert.deepEqual([settled.state,settled.terminal,settled.retry,settled.source],[ 'pending',false,retry,source],JSON.stringify(outcome));
 }
 const unavailable=watchlistSettlementOf({outcome:'source_unavailable',reason:'rate_limited',detail:{retry:'transport',outcome:'unresolved'}},{lid:'Ab1',source});
 assert.deepEqual([unavailable.state,unavailable.retry,unavailable.answerOutcome],['pending','transport','unresolved']);
 // the retained pair rides along untouched
 const pair={tmdb:'603',lid:'Ab1',kind:'page_check',proofDigest:sha('e'),sourceCode:'Ab1'};
 assert.deepEqual(watchlistSettlementOf({outcome:'wait',pendingPair:pair,pendingEvidence:{row:{}}},{lid:'Ab1',source}).pendingPair,pair);
}

// ===== 3b. the old-writer fence: no proof, no check, no write (the S5 per-source contract) =====
{
 for(const [name,fence] of [['missing',undefined],['false',async()=>false],['truthy string',async()=>'yes'],['throwing',async()=>{throw new Error('fence unreadable');}]]){
  const f=fresh();const before=snapshot(f.file);const check=countingCheck(verifiedCheck());
  const out=await admitWatchlistItem(f.env,itemOf(),{check,now,...(fence!==undefined?{fenceOldWriter:fence}:{})});
  assert.deepEqual([out.outcome,out.reason,out.terminal,out.settlement.state,out.settlement.retry],['refused','old_writer_not_fenced',false,'pending','definite'],name+' '+JSON.stringify(out));
  assert.equal(check.calls,0,name+': the source is not checked before the fence');
  unchanged(f,before,name+': nothing written, no receipt, no Film');
 }
 const f=fresh();let asked=0;
 const pass=await admitWatchlistItems(f.env,[itemOf(),itemOf({lid:'Cd2',slug:'other-film'})],{now,checkFor:()=>async()=>{asked++;return verifiedCheck();}});
 assert.deepEqual([pass.stopped,pass.results.map(row=>row.reason),asked],[null,['old_writer_not_fenced','old_writer_not_fenced'],0],JSON.stringify(pass));
 assert.deepEqual(films(f.file),[]);
}

// ===== 4. mint through LID-first: both claims, proof, evidence and both receipts in one batch; the occurrence row untouched =====
{
 const f=fresh();
 const published=await Watchlist.publishSnapshot(f.db,[{id:'Ab1',title:'The Matrix',year:1999,url:'https://letterboxd.com/film/the-matrix/'}],{scanId:'scan-1',observedAt:STAMP,runId:'run-1',slotKey:'slot-1'},{now:Date.parse(AT)});
 assert.equal(published.ok,true,JSON.stringify(published));
 const pendingBefore=rows(f.file,'SELECT * FROM watchlist_admission_pending')[0];
 assert.deepEqual([pendingBefore.lid,pendingBefore.state,pendingBefore.attempts],['Ab1','pending',0]);
 const item={lid:pendingBefore.lid,slug:'the-matrix',firstSeenSnapshotId:pendingBefore.first_seen_snapshot_id,firstSeenVersion:pendingBefore.first_seen_version,queuedAt:pendingBefore.updated_at};
 const check=countingCheck(verifiedCheck());
 const out=await goItem(f.env,item,{check,now});
 assert.deepEqual([out.outcome,out.id,out.terminal,out.upgraded],['admitted',FID,true,true],JSON.stringify(out));
 assert.deepEqual([out.settlement.state,out.settlement.resolvedBy,out.settlement.filmId],['resolved','identity:603',FID]);
 assert.deepEqual(out.source,{lid:'Ab1',slug:'the-matrix',firstSeenSnapshotId:pendingBefore.first_seen_snapshot_id,firstSeenVersion:pendingBefore.first_seen_version,queuedAt:pendingBefore.updated_at},'the occurrence is carried through, never rewritten');
 assert.deepEqual(films(f.file),[FID]);
 assert.deepEqual(claims(f.file).map(row=>[row.scheme,row.value,row.trusted,row.conflicting]),[['letterboxd','Ab1',1,0],['tmdb','603',1,0]]);
 for(const row of rows(f.file,'SELECT provenance_json FROM film_external_id'))assert.equal(row.provenance_json.includes(sha('e')),true,'the exact proof digest is recorded on each claim');
 assert.deepEqual(rows(f.file,'SELECT film_id,tmdb,source_code,archive_sha256,receipt_key FROM film_rated_admission'),[{film_id:FID,tmdb:'603',source_code:'Ab1',archive_sha256:sha('e'),receipt_key:'d1'}]);
 assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,1,'the evidence row commits in the same batch');
 assert.deepEqual(receipts(f.file).filter(row=>row.state==='applied').map(row=>[row.operation_key,row.target_id]),[['admission:lid:Ab1',FID],['admission:tmdb:603',FID]],'both keys, one origin, both applied (the LID-first hold receipt is abandoned by the protocol, never applied)');
 assert.equal(receipts(f.file).some(row=>row.state==='abandoned'&&row.operation_key==='admission:lid:Ab1'),true,'the released hold is the protocol’s typed abandon, not a second writer');
 // the Watchlist row itself is byte-identical: admission wrote no ledger, snapshot, member or slot row
 assert.deepEqual(rows(f.file,'SELECT * FROM watchlist_admission_pending')[0],pendingBefore,'membership authority and the occurrence are untouched by the admission');
 // replay: present from current state, the source is NOT checked again, nothing new is written
 const before=snapshot(f.file);
 const again=await goItem(f.env,item,{check,now});
 assert.deepEqual([again.outcome,again.id,check.calls],['present',FID,1],JSON.stringify(again));
 assert.equal(again.settlement.state,'resolved');
 unchanged(f,before,'replay: one owner, two claims, two receipts, nothing new');
}

// ===== 5. existing owners of any spelling, and the older one-key writer's state converged =====
{
 // (a) a historical Film holds the lid claim only: the movie claim is added to IT
 const f=fresh();seedFilm(f.file,'film:Ab1',[['letterboxd','Ab1']]);
 const out=await goItem(f.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([out.outcome,out.id,out.added],['attached','film:Ab1',['tmdb']],JSON.stringify(out));
 assert.deepEqual(films(f.file),['film:Ab1']);
 // (b) a historical Film holds the movie claim only under a non-literal id
 const g=fresh();seedFilm(g.file,'film:slug-matrix',[['tmdb','603']],{identity:'tmdb:603'});
 const out2=await goItem(g.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([out2.outcome,out2.id,out2.added],['attached','film:slug-matrix',['letterboxd']],JSON.stringify(out2));
 // (c) the older writer already admitted the pair (tmdb claim + admission row, no lid claim, no evidence): attach converges it
 const h=fresh();seedFilm(h.file,FID,[['tmdb','603']],{identity:'tmdb:603'});
 sqlite(h.file,"INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('"+FID+"','603','Ab1','"+sha('9')+"','The Matrix',1999,'d1','tmdb_603','"+STAMP+"','old-writer','"+STAMP+"')");
 const out3=await goItem(h.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([out3.outcome,out3.id,out3.added],['attached',FID,['letterboxd']],JSON.stringify(out3));
 assert.deepEqual(claims(h.file).map(row=>row.scheme+'|'+row.value).sort(),['letterboxd|Ab1','tmdb|603']);
 assert.equal(rows(h.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,1,'the attach records this check’s evidence');
 assert.deepEqual(rows(h.file,'SELECT request_id,archive_sha256 FROM film_rated_admission'),[{request_id:'old-writer',archive_sha256:sha('9')}],'keep-first: the older admission row is never overwritten');
}

// ===== 6. refusals and conflicts write nothing and stay pending =====
{
 // split owners: the movie claim on one Film, the lid on another
 const f=fresh();seedFilm(f.file,'film:a',[['tmdb','603']]);seedFilm(f.file,'film:b',[['letterboxd','Ab1']]);
 const before=snapshot(f.file);
 const split=await goItem(f.env,itemOf(),{check:countingCheck(verifiedCheck()),now});
 assert.deepEqual([split.outcome,split.reason,split.settlement.state,split.settlement.retry],['conflict','split_owners','pending','definite'],JSON.stringify(split));
 assert.deepEqual(split.settlement.source.lid,'Ab1','pending by its source reference');
 unchangedFacts(f,before,'split owners: nothing written, no mint, no receipt');
 // original code mismatch: the checker names another source code for this lid
 const g=fresh();const beforeG=snapshot(g.file);
 const mismatch=await goItem(g.env,itemOf(),{check:countingCheck(verifiedCheck({sourceCode:'Zz9'})),now});
 assert.deepEqual([mismatch.outcome,mismatch.reason,mismatch.settlement.retry],['source_unavailable','source_code_mismatch','definite'],JSON.stringify(mismatch));
 unchangedFacts(g,beforeG,'a mismatched original code mints nothing: no canonical fact, no applied receipt');
 // unresolved transport and gone answers: no attempt spent here, no Film, settlement carries the class
 const t=fresh();
 const stopped=await goItem(t.env,itemOf(),{check:countingCheck({state:'unresolved',reason:'rate_limited',stop:true}),now});
 assert.deepEqual([stopped.outcome,stopped.settlement.state,stopped.settlement.retry],['source_unavailable','pending','transport'],JSON.stringify(stopped));
 assert.deepEqual(films(t.file),[]);
 const gone=await goItem(t.env,itemOf(),{check:countingCheck({state:'unresolved',reason:'not_found'}),now});
 assert.equal(gone.settlement.retry,'gone');
 assert.deepEqual(films(t.file),[]);
 // a missing slug never reaches the check
 const noslug=fresh();const check=countingCheck(verifiedCheck());
 const missing=await goItem(noslug.env,itemOf({slug:null}),{check,now});
 assert.deepEqual([missing.outcome,missing.reason,check.calls],['source_unavailable','slug_missing',0],JSON.stringify(missing));
 // not proved by the ledger (a restricts-only row): S2 refused, never a mint
 const r=fresh();sqlite(r.file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_ref,observed_at,origin,request_id,recorded_at) VALUES ('"+sha('3')+"','film:x','letterboxd_lid','Ab1','same_work','tmdb_movie','603','restricts','letterboxd_export_import','title_year_search','"+sha('4')+"','x','"+STAMP+"','live','req2','"+STAMP+"')");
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
 assert.deepEqual(row,{subject_kind:'letterboxd_lid',subject_value:'Ab1',relation:'lookup_answer',route:'watchlist_admission',method:'upstream_lookup',answer_class:'refused',rule_version:WATCHLIST_RULE_VERSION,source_scope:'epoch-1'},JSON.stringify(row));
 // without an epoch the same answer is returned unrecorded instead of being stored under a foreign attempt
 const g=fresh();
 const loose=await createWatchlistAcquire({item:itemOf(),check:countingCheck({state:'refused',policy:'adult',digest:sha('a')})})({requestId:'r',attempt:1});
 assert.deepEqual([loose.ok,loose.refusalRecorded,loose.refusalNotRecorded],[false,false,'no_attempt_or_epoch']);
 assert.deepEqual(films(g.file),[]);
}

// ===== 8. lost reply, moved generation (old-writer fence), closed marker =====
{
 // a lost reply: the commit batch landed, the answer was lost; the retry reconciles from current state with no second check
 const g=fresh();
 const real=g.db.batch.bind(g.db);
 let lost=true;
 g.db.batch=async statements=>{const out=await real(statements);if(lost&&commitStatement(statements)){lost=false;throw new Error('connection lost after commit');}return out;};
 const check=countingCheck(verifiedCheck());
 await assert.rejects(()=>goItem(g.env,itemOf(),{check,now}),error=>{assert.equal(error.code,'film_person_unavailable',String(error?.stack||error));assert.equal(error.pendingPair?.lid,'Ab1','the retained pair survives the lost reply');return true;});
 assert.deepEqual(films(g.file),[FID],'the batch did commit');
 const before=snapshot(g.file);
 const retry=await goItem(g.env,itemOf(),{check,now});
 assert.deepEqual([retry.outcome,retry.id,check.calls],['present',FID,1],JSON.stringify(retry));
 unchanged(g,before,'the lost reply is reconciled: no second write, no second check');
 // a moved admission generation between the pin read and the commit: the whole batch rolls back (the source-specific
 // old-writer fence at cutover rides on this same pin), and the attempt surfaces as the systemic moved-generation error.
 // The chain triggers are dropped for the move itself, as the refusal writer's own stale-generation fixtures do (in
 // production the d1 generation is terminal, so this is the operator/reset path the pin exists to catch).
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

// ===== 10. per-film isolation, systemic stop, simultaneous attempts =====
{
 const f=fresh();
 seedFilm(f.file,'film:a',[['tmdb','603']]);seedFilm(f.file,'film:b',[['letterboxd','Ab1']]);
 const items=[itemOf(),itemOf({lid:'Cd2',slug:'other-film'}),itemOf({lid:'Ef3',slug:'third-film'})];
 const answers={Ab1:verifiedCheck(),Cd2:{state:'verified',tmdb:'777',title:'Other',year:2001,filmPath:'/film/other-film/',proofDigest:sha('b'),observedAt:AT},Ef3:{state:'unresolved',reason:'rate_limited'}};
 const pass=await goItems(f.env,items,{now,checkFor:item=>countingCheck(answers[item.lid])});
 assert.equal(pass.stopped,null);
 assert.deepEqual(pass.results.map(row=>[row.outcome,row.settlement.state]),[['conflict','pending'],['admitted','resolved'],['source_unavailable','pending']],JSON.stringify(pass.results));
 assert.deepEqual(films(f.file).sort(),['film:a','film:b','film:tmdb:777'],'one refusal never blocks the others');
 // systemic stop: the second item moves the generation inside its check; the third is never attempted
 const s=fresh();
 let thirdCalls=0;
 const stopPass=await goItems(s.env,[itemOf(),itemOf({lid:'Cd2',slug:'other-film'}),itemOf({lid:'Ef3',slug:'third-film'})],{now,checkFor:item=>async()=>{
  if(item.lid==='Cd2'){sqlite(s.file,"DROP TRIGGER letterboxd_admission_authority_chain;DROP TRIGGER letterboxd_admission_authority_one_way;UPDATE letterboxd_admission_authority SET generation=generation+1 WHERE id=1");return {state:'verified',tmdb:'777',title:'Other',year:2001,filmPath:'/film/other-film/',proofDigest:sha('b'),observedAt:AT};}
  if(item.lid==='Ef3')thirdCalls++;
  return verifiedCheck({tmdb:'888',filmPath:'/film/third-film/',proofDigest:sha('c')});
 }});
 assert.deepEqual([stopPass.stopped.index,stopPass.stopped.code],[1,'film_person_generation_moved'],JSON.stringify(stopPass));
 assert.equal(stopPass.results.length,1);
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

console.log('watchlist-admission-unified: ok');
