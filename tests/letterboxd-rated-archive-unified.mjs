// AIR-828 / ADR 0241 slice S5c (DORMANT): the rated-archive LID-first adoption
// (src/letterboxd-rated-archive-unified.js). OFFLINE: the page/TMDB check answers are hand-built from the
// REAL sanitized Letterboxd markup (tests/fixtures/air-678-letterboxd-real-markup) and invented variants of
// it; the integration cases run the adapter into the REAL unified coordinator (S2) on the real migration
// chain (a sqlite D1 stand-in). No request leaves this process and nothing calls the module from a live path.
// Covered: the accepted proof of the item's OWN code (real markup verified; a page naming another code, two
// codes, a TV id, a disagreeing TMDB document, a changed intended/historical movie all refuse), transport
// stops spending nothing, the common proof root, mint with both claims + evidence + admission row + both
// receipts in one batch, reuse of an existing owner of any id spelling (by either claim), split owners,
// replay after a lost reply, simultaneous calls converging to one Film, the injected old-writer fence
// failing closed, a closed admission marker refusing before any effect, no mint on unresolved/refused
// checks, per-item isolation (a conflicted item does not block the next), and that no rating row is written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {loadPageTools} from '../scripts/letterboxd-identity-resolve.mjs';
import {RATED_UNIFIED_ROUTE,RATED_UNIFIED_SOURCE,admitRatedArchiveUnified,classifyRatedArchiveCheck,ratedArchiveEvidence} from '../src/letterboxd-rated-archive-unified.js';
import * as ADAPTER from '../src/letterboxd-rated-archive-unified.js';

const tools=loadPageTools();
const dir='tests/fixtures/air-678-letterboxd-real-markup/';
const REAL=fs.readFileSync(dir+'movie-with-tmdb-id.html','utf8');            // toy-soldiers, lid 1Vuo, TMDB movie 10750
const LANDING=new URL('https://letterboxd.com/film/toy-soldiers/');
const ARCHIVE='a'.repeat(64);
const AT='2026-12-07T10:00:00.000Z';
const DETAIL={id:'10750',title:'Toy Soldiers',original_title:'Toy Soldiers',release_date:'1991-09-01'};
const itemOf=(over={})=>({code:'1Vuo',archiveSha256:ARCHIVE,...over});
const checkOf=(over={})=>({fetched:{html:REAL,landing:LANDING},detail:{detail:DETAIL},observedAt:AT,...over});
const sub=(from,to,html=REAL)=>{assert.ok(html.includes(from),'fixture contains '+from);return html.replace(from,to);};
const classify=(item= itemOf(),check=checkOf(),over={})=>classifyRatedArchiveCheck(item,check,{tools,now:()=>AT,...over});

// ===== 1. wired surface: bundled only behind the rated step, closed exports =====
{
 assert.deepEqual(Object.keys(ADAPTER).sort(),['RATED_UNIFIED_ROUTE','RATED_UNIFIED_SOURCE','admitRatedArchiveUnified','classifyRatedArchiveCheck','ratedArchiveEvidence','ratedLegacyRoot'].sort());
 assert.equal(RATED_UNIFIED_ROUTE,'letterboxd_rated_archive');
 const source=fs.readFileSync('src/letterboxd-rated-archive-unified.js','utf8');
 assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|setTimeout|setInterval|globalThis\.fetch/.test(source.replace(/\/\/.*$/gm,'')),false,'the adapter makes no request of its own and starts no timer');
 assert.equal(source.includes('film_identity_evidence'),false,'the adapter names no ledger table (the ledger-owned helpers speak for it)');
 const importers=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&/from\s+['"][^'"]*letterboxd-rated-archive-unified/.test(fs.readFileSync(path.join('src',String(file)),'utf8')));
 assert.deepEqual(importers,['letterboxd-archive-job.js'],'only the archive import job (AIR-1079) imports the adapter; the bundled step reaches it by its scoped global');
 const build=fs.readFileSync('build.mjs','utf8');
 assert.ok(build.includes("scopedImports('src/letterboxd-rated-archive-unified.js','LetterboxdRatedArchiveUnified'"),'the adapter is bundled by scopedImports');
 assert.ok(build.includes("scopedImports('src/film-admission-unified.js','FilmAdmissionUnified'"),'the unified coordinator is bundled by scopedImports');
 const users=fs.readdirSync('src',{recursive:true}).filter(file=>String(file).endsWith('.js')&&fs.readFileSync(path.join('src',String(file)),'utf8').includes('LetterboxdRatedArchiveUnified')).map(file=>'src/'+String(file).replaceAll('\\','/'));
 assert.deepEqual(users,['src/letterboxd-rated-candidates.js'],'only the rated step reaches the adapter global');
}

// ===== 2. the accepted proof of the item's own code, on the real markup =====
{
 const seen=await classify();
 assert.deepEqual([seen.state,seen.code,seen.archiveSha256,seen.tmdb,seen.title,seen.year,seen.path,seen.slug],['verified','1Vuo',ARCHIVE,'10750','Toy Soldiers',1991,'/film/toy-soldiers/','toy-soldiers'],JSON.stringify(seen));
 assert.match(seen.proofDigest,/^[0-9a-f]{64}$/);
 assert.match(seen.legacyDigest,/^[0-9a-f]{64}$/);
 assert.deepEqual(await classify(),seen,'the proof is a pure function of the check answers, time does not enter the digests');
 // a string landing (its href) verifies the same way
 assert.equal((await classify(itemOf(),checkOf({fetched:{html:REAL,landing:String(LANDING)}}))).state,'verified');
 const evidence=await ratedArchiveEvidence(seen);
 assert.deepEqual([evidence.row.subjectKind,evidence.row.subjectValue,evidence.row.relation,evidence.row.objectKind,evidence.row.objectValue,evidence.row.polarity,evidence.row.route,evidence.row.method,evidence.row.sourceScope,evidence.row.sourceRoot],
  ['letterboxd_lid','1Vuo','same_work','tmdb_movie','10750','asserts','letterboxd_rated_archive','page_check',ARCHIVE,seen.proofDigest],JSON.stringify(evidence.row));
 assert.equal(evidence.row.sourceRef.startsWith('rated-archive-unified:'+ARCHIVE.slice(0,12)+':legacy:'+seen.legacyDigest),true,'archive provenance and the legacy digest ride on the row');
 await assert.rejects(()=>ratedArchiveEvidence({state:'refused'}),error=>error.code==='film_person_invalid','only a verified verdict plans evidence');
}

// ===== 3. everything that is not the item's verified proof refuses or spends nothing =====
{
 const cases=[
  ['transport stop on the page',itemOf(),checkOf({fetched:{stop:'rate_limited',until:1}}),['unavailable','rate_limited','transport']],
  ['5xx on the page',itemOf(),checkOf({fetched:{review:'fetch_failed',status:503}}),['unavailable','upstream_5xx','transport']],
  ['transport stop on the TMDB answer',itemOf(),checkOf({detail:{stop:'tmdb_unavailable'}}),['unavailable','tmdb_unavailable','transport']],
  ['404 on the page is gone, never absence',itemOf(),checkOf({fetched:{review:'fetch_failed',status:404}}),['refused','not_found','gone']],
  ['404 on the TMDB movie',itemOf(),checkOf({detail:{review:'fetch_failed',status:404}}),['refused','tmdb_contradiction','definite']],
  ['TV page with a movie document',itemOf(),checkOf({fetched:{html:sub('themoviedb.org/movie/10750','themoviedb.org/tv/10750',sub('data-tmdb-type="movie"','data-tmdb-type="tv"')),landing:LANDING}}),['refused','tmdb_not_tv','definite']],
  ['the TMDB document names another movie',itemOf(),checkOf({detail:{detail:{...DETAIL,id:'99999'}}}),['refused','detail_id_mismatch','definite']],
  ['the TMDB document disagrees on title',itemOf(),checkOf({detail:{detail:{...DETAIL,title:'Another Film',original_title:'Another Film'}}}),['refused','detail_title_mismatch','definite']],
  ['two movie ids on one page',itemOf(),checkOf({fetched:{html:sub('</body>','<div data-tmdb-id="10751"></div></body>'),landing:LANDING}}),['refused','page_unreadable','definite']],
  ['the page names another code (url-field)',itemOf(),checkOf({fetched:{html:sub('value="https://boxd.it/1Vuo"','value="https://boxd.it/Zz9"'),landing:LANDING}}),['refused','original_code_mismatch','definite']],
  ['the page names another code (shortlink)',itemOf(),checkOf({fetched:{html:sub('<head>','<head><link rel="shortlink" href="https://boxd.it/Zz9">'),landing:LANDING}}),['refused','original_code_mismatch','definite']],
  ['two codes on one page',itemOf(),checkOf({fetched:{html:sub('<input id="url-field-film-0"','<input id="url-field-film-1" type="text" value="https://boxd.it/Zz9" readonly><input id="url-field-film-0"'),landing:LANDING}}),['refused','code_conflict','definite']],
  ['a present but unreadable code field (foreign host)',itemOf(),checkOf({fetched:{html:sub('value="https://boxd.it/1Vuo"','value="https://elsewhere.test/1Vuo"'),landing:LANDING}}),['refused','code_invalid','definite']],
  ['a canonical path disagreeing with the landing',itemOf(),checkOf({fetched:{html:sub('<head>','<head><link rel="canonical" href="https://letterboxd.com/film/another-film/">'),landing:LANDING}}),['refused','canonical_mismatch','definite']],
  ['an og:url naming another path',itemOf(),checkOf({fetched:{html:sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://letterboxd.com/film/other-film/"'),landing:LANDING}}),['refused','og_url_disagrees_with_landing','definite']],
  ['an og:url on a foreign host',itemOf(),checkOf({fetched:{html:sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://elsewhere.test/film/toy-soldiers/"'),landing:LANDING}}),['refused','og_url_foreign','definite']],
  ['an unreadable og:url (query)',itemOf(),checkOf({fetched:{html:sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://letterboxd.com/film/toy-soldiers/?x=1"'),landing:LANDING}}),['refused','og_url_invalid','definite']],
  ['a code-less page without follow provenance',itemOf(),checkOf({fetched:{html:REAL.replace(/<input id="url-field-film-0"[^>]*>/,''),landing:LANDING}}),['refused','follow_provenance_missing','definite']],
  ['a code-less page whose follow was for another code',itemOf(),checkOf({fetched:{html:REAL.replace(/<input id="url-field-film-0"[^>]*>/,''),landing:LANDING,followCode:'Zz9'}}),['refused','original_code_mismatch','definite']],
  ['a mismatched follow provenance beside a page-named code',itemOf(),checkOf({fetched:{html:REAL,landing:LANDING,followCode:'Zz9'}}),['refused','original_code_mismatch','definite']],
  ['a changed intended movie',itemOf({intendedTmdb:'603'}),checkOf(),['refused','source_changed','definite']],
  ['a historical alias naming another movie',itemOf({historicalTmdb:'603'}),checkOf(),['refused','historical_alias_conflict','definite']],
  ['a malformed item code',itemOf({code:'bad code!'}),checkOf(),['refused','invalid_code','definite']],
  ['a missing archive digest',itemOf({archiveSha256:'xyz'}),checkOf(),['refused','invalid_archive','definite']],
  ['a malformed intended movie',itemOf({intendedTmdb:'tmdb_10750'}),checkOf(),['refused','invalid_intent','definite']],
 ];
 for(const [name,item,check,want]of cases){
  const out=await classifyRatedArchiveCheck(item,check,{tools,now:()=>AT});
  assert.deepEqual([out.state,out.reason,out.retryClass],want,name+': '+JSON.stringify(out));
 }
 // fail-closed plumbing
 assert.deepEqual([await classifyRatedArchiveCheck(itemOf(),checkOf(),{now:()=>AT}).then(r=>[r.state,r.reason,r.retryClass])],[['refused','page_tools_missing','transport']]);
 assert.deepEqual([await classify(itemOf(),checkOf({fetched:{html:REAL,landing:'not a url'}})).then(r=>[r.state,r.reason])],[['refused','landing_invalid']]);
 assert.deepEqual([await classify(itemOf(),checkOf({observedAt:'not-a-date'})).then(r=>[r.state,r.reason,r.retryClass])],[['refused','invalid_observation_time','transport']]);
 assert.deepEqual([await classify(itemOf(),{observedAt:AT}).then(r=>[r.state,r.reason])],[['refused','check_missing']]);
 // the legitimate redirect fallback: a code-less page verifies on the captured follow's own code
 const fallback=await classify(itemOf(),checkOf({fetched:{html:REAL.replace(/<input id="url-field-film-0"[^>]*>/,''),landing:LANDING,followCode:'1Vuo'}}));
 assert.deepEqual([fallback.state,fallback.tmdb,fallback.code],['verified','10750','1Vuo'],JSON.stringify(fallback));
 assert.match(fallback.proofDigest,/^[0-9a-f]{64}$/);
}

// ===== integration harness (the real migration chain, a sqlite D1 stand-in) =====
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-rated-unified-'));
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
const now=()=>new Date().toISOString();
let copies=0;
const fresh=(mode='d1')=>{
 const file=path.join(root,'r-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='closed')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1");
 if(mode==='d1')sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");
 const db=d1Standin(file);
 return {file,db,env:{DB:db}};
};
const films=file=>rows(file,'SELECT id FROM film ORDER BY id').map(row=>row.id);
const claims=file=>rows(file,'SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id ORDER BY film_id,scheme,value');
const receipts=file=>rows(file,'SELECT request_id,state,operation_key,target_id,error_class,origin FROM canonical_write_receipt ORDER BY created_at,request_id');
const snapshot=file=>JSON.stringify([films(file),claims(file),receipts(file),rows(file,'SELECT * FROM film_rated_admission ORDER BY film_id'),rows(file,'SELECT film_id,kind,value FROM film_alias ORDER BY film_id,kind,value'),rows(file,'SELECT subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope FROM film_identity_evidence ORDER BY evidence_key'),rows(file,'SELECT kind,id,revision FROM canonical_revision ORDER BY kind,id')]);
const seedFilm=(file,id,ids=[],{identity=null}={})=>sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('"+id+"',1,"+(identity?"'"+identity+"'":'NULL')+",'Seed','"+STAMP+"');"+ids.map(([scheme,value,trusted=1,conflicting=0])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+id+"','"+scheme+"','"+value+"',"+trusted+","+conflicting+",'{}');").join(''));
const FID='film:tmdb:10750';
const fenced={fenceOldWriter:async()=>true};
const admit=(env,over={},options=fenced)=>admitRatedArchiveUnified(env,{item:itemOf(),check:checkOf(),tools,now,...over},options);

// ===== 4. mint: both claims, proof evidence, admission row and both receipts in one batch; replay is present =====
{
 const f=fresh();
 const out=await admit(f.env);
 assert.deepEqual([out.outcome,out.id,out.terminal,out.added,out.code,out.archiveSha256],['admitted',FID,true,['tmdb','letterboxd'],'1Vuo',ARCHIVE],JSON.stringify(out));
 assert.deepEqual(films(f.file),[FID]);
 assert.deepEqual(claims(f.file).map(row=>[row.film_id,row.scheme,row.value,row.trusted,row.conflicting]),[[FID,'letterboxd','1Vuo',1,0],[FID,'tmdb','10750',1,0]]);
 for(const row of rows(f.file,'SELECT provenance_json FROM film_external_id'))assert.equal(row.provenance_json.includes(out.pendingPair??'')||row.provenance_json.length>0,true);
 const proofRows=rows(f.file,'SELECT provenance_json FROM film_external_id');
 const ev=rows(f.file,'SELECT subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,source_ref FROM film_identity_evidence');
 assert.equal(ev.length,1,'the proof evidence commits in the same batch');
 assert.deepEqual([ev[0].subject_kind,ev[0].subject_value,ev[0].object_kind,ev[0].object_value,ev[0].polarity,ev[0].route,ev[0].method,ev[0].source_scope],[ 'letterboxd_lid','1Vuo','tmdb_movie','10750','asserts','letterboxd_rated_archive','page_check',ARCHIVE]);
 assert.equal(proofRows.every(row=>row.provenance_json.includes(ev[0].source_root)),true,'each claim carries the exact proof root');
 const admitted=rows(f.file,'SELECT film_id,tmdb,source_code,archive_sha256,receipt_key FROM film_rated_admission');
 assert.deepEqual(admitted,[{film_id:FID,tmdb:'10750',source_code:'1Vuo',archive_sha256:ev[0].source_root,receipt_key:'d1'}],'the admission row names the pair (its archive_sha256 is the proof root under the unified contract; the archive digest is the evidence scope above)');
 assert.deepEqual(rows(f.file,'SELECT kind,value FROM film_alias'),[{kind:'letterboxd_short_code',value:'1Vuo'}]);
 const list=receipts(f.file);
 assert.deepEqual(list.map(row=>[row.operation_key,row.state,row.target_id]),[['admission:lid:1Vuo','applied',FID],['admission:tmdb:10750','applied',FID]],'both keys applied in the same batch');
 assert.equal(new Set(list.map(row=>row.origin)).size,1,'one origin for both keys');
 assert.equal(Number(rows(f.file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='"+FID+"'")[0]?.revision??0),1,'one revision bump');
 assert.equal(Number(rows(f.file,'SELECT COUNT(*) AS n FROM personal_fact')[0].n),0,'no rating fact is written by admission');
 const before=snapshot(f.file);
 const again=await admit(f.env);
 assert.deepEqual([again.outcome,again.id],['present',FID],'a lost reply replays as present, proven from current state');
 assert.equal(snapshot(f.file),before,'replay writes nothing: one Film, two claims, two receipts, one evidence row');
}

// ===== 4b. ADR 0277 (AIR-815): a movie page without a year (the real page minus its years) admits with the year unknown; two years stay refused =====
{
 const strip=html=>html.replace(/(<meta[^>]*property="og:title"[^>]*content="[^"]*?) \(\d{4}\)"/,'$1"').replace(/"releasedEvent"\s*:\s*\[[\s\S]*?\],?/,'').replace(/,(\s*})/g,'$1');
 const bare=strip(REAL);
 const check=checkOf({fetched:{html:bare,landing:LANDING},detail:{detail:{...DETAIL,release_date:''}}});
 const verdict=await classify(itemOf(),check);
 assert.deepEqual([verdict.state,verdict.year,verdict.tmdb],['verified',null,'10750'],JSON.stringify(verdict));
 assert.equal((await classify(itemOf(),checkOf({fetched:{html:bare,landing:LANDING},detail:{detail:{...DETAIL,title:'Other',original_title:'Other'}}}))).reason,'detail_title_mismatch');
 assert.notEqual((await classify()).proofDigest,verdict.proofDigest);
 const f=fresh();
 const out=await admit(f.env,{check});
 assert.deepEqual([out.outcome,out.id],['admitted',FID],JSON.stringify(out));
 assert.deepEqual(rows(f.file,'SELECT year FROM film_rated_admission'),[{year:null}]);
}

// ===== 5. existing owners of any id spelling are reused, by either claim =====
{
 const f=fresh();seedFilm(f.file,'film:slug-matrix',[['tmdb','10750']],{identity:'tmdb:10750'});
 const out=await admit(f.env);
 assert.deepEqual([out.outcome,out.id,out.added],['attached','film:slug-matrix',['letterboxd']],JSON.stringify(out));
 assert.deepEqual(films(f.file),['film:slug-matrix'],'no second Film for the movie held under a non-literal id');
 const g=fresh();seedFilm(g.file,'film:hist-1Vuo',[['letterboxd','1Vuo']]);
 const out2=await admit(g.env);
 assert.deepEqual([out2.outcome,out2.id,out2.added],['attached','film:hist-1Vuo',['tmdb']],'the lid holder is found although it holds no movie id yet');
 assert.deepEqual(films(g.file),['film:hist-1Vuo']);
}

// ===== 6. split owners refuse with nothing written, and the next item still proceeds (per-item isolation) =====
{
 const f=fresh();seedFilm(f.file,'film:a',[['tmdb','10750']]);seedFilm(f.file,'film:b',[['letterboxd','1Vuo']]);
 const before=snapshot(f.file);
 const out=await admit(f.env);
 assert.deepEqual([out.outcome,out.reason,out.terminal],['conflict','split_owners',true],JSON.stringify(out));
 assert.equal(snapshot(f.file),before,'two owners: nothing written, no merge, no mint');
 // a second, unrelated item on the same database is admitted by the next call
 const item2={code:'Ab9',archiveSha256:ARCHIVE};
 const html2=sub('themoviedb.org/movie/10750','themoviedb.org/movie/10751',sub('value="https://boxd.it/1Vuo"','value="https://boxd.it/Ab9"',sub('data-tmdb-id="10750"','data-tmdb-id="10751"')));
 const check2={fetched:{html:html2,landing:LANDING},detail:{detail:{...DETAIL,id:'10751'}},observedAt:AT};
 const out2=await admitRatedArchiveUnified(f.env,{item:item2,check:check2,tools,now},fenced);
 assert.deepEqual([out2.outcome,out2.id,out2.added],['admitted','film:tmdb:10751',['tmdb','letterboxd']],'per-item isolation: the refused item did not block the next: '+JSON.stringify(out2));
}

// ===== 7. the old-writer fence fails closed before any effect =====
{
 for(const [name,options]of [['missing fence',{}],['fence says false',{fenceOldWriter:async()=>false}],['fence says a non-true value',{fenceOldWriter:async()=>'yes'}],['fence throws',{fenceOldWriter:async()=>{throw new Error('unreadable');}}]]){
  const f=fresh();const before=snapshot(f.file);
  const out=await admit(f.env,{},options);
  assert.deepEqual([out.outcome,out.reason,out.terminal],['refused','old_writer_not_fenced',true],name+': '+JSON.stringify(out));
  assert.equal(snapshot(f.file),before,name+': nothing written');
 }
}

// ===== 8. no mint on unresolved or refused checks; a closed marker refuses before any effect =====
{
 const refusedCases=[
  ['TV page with a movie document',checkOf({fetched:{html:sub('themoviedb.org/movie/10750','themoviedb.org/tv/10750',sub('data-tmdb-type="movie"','data-tmdb-type="tv"')),landing:LANDING}}),['refused','tmdb_not_tv',true]],
  ['another code on the page',checkOf({fetched:{html:sub('value="https://boxd.it/1Vuo"','value="https://boxd.it/Zz9"'),landing:LANDING}}),['refused','original_code_mismatch',true]],
  ['TMDB document disagrees',checkOf({detail:{detail:{...DETAIL,id:'99999'}}}),['refused','detail_id_mismatch',true]],
  ['a canonical path disagreeing with the landing',checkOf({fetched:{html:sub('<head>','<head><link rel="canonical" href="https://letterboxd.com/film/another-film/">'),landing:LANDING}}),['refused','canonical_mismatch',true]],
  ['an og:url naming another path',checkOf({fetched:{html:sub('property="og:url" content="https://letterboxd.com/film/toy-soldiers/"','property="og:url" content="https://letterboxd.com/film/other-film/"'),landing:LANDING}}),['refused','og_url_disagrees_with_landing',true]],
  ['a present but unreadable code field',checkOf({fetched:{html:sub('value="https://boxd.it/1Vuo"','value="https://elsewhere.test/1Vuo"'),landing:LANDING}}),['refused','code_invalid',true]],
  ['a code-less page with no follow provenance',checkOf({fetched:{html:REAL.replace(/<input id="url-field-film-0"[^>]*>/,''),landing:LANDING}}),['refused','follow_provenance_missing',true]],
  ['a code-less page followed for another code',checkOf({fetched:{html:REAL.replace(/<input id="url-field-film-0"[^>]*>/,''),landing:LANDING,followCode:'Zz9'}}),['refused','original_code_mismatch',true]],
 ];
 for(const [name,check,want]of refusedCases){
  const f=fresh();const before=snapshot(f.file);
  const out=await admit(f.env,{check});
  assert.deepEqual([out.outcome,out.reason,out.terminal],want,name+': '+JSON.stringify(out));
  assert.equal(snapshot(f.file),before,name+': nothing written, nothing minted');
 }
 const f=fresh();const before=snapshot(f.file);
 const stopped=await admit(f.env,{check:checkOf({detail:{review:'fetch_failed',status:503}})});
 assert.deepEqual([stopped.outcome,stopped.reason,stopped.terminal,stopped.retryClass],['source_unavailable','upstream_5xx',false,'transport'],JSON.stringify(stopped));
 assert.equal(snapshot(f.file),before,'a transport stop writes nothing and mints nothing');
 const g=fresh('closed');const beforeG=snapshot(g.file);
 await assert.rejects(()=>admit(g.env),error=>error.code==='letterboxd_admission_closed','the coordinator marker refuses first');
 assert.equal(snapshot(g.file),beforeG,'closed marker: no effect');
}

// ===== 9. the legitimate redirect fallback admits through the real coordinator =====
{
 const f=fresh();
 const fallbackCheck=checkOf({fetched:{html:REAL.replace(/<input id="url-field-film-0"[^>]*>/,''),landing:LANDING,followCode:'1Vuo'}});
 const out=await admit(f.env,{check:fallbackCheck});
 assert.deepEqual([out.outcome,out.id,out.added],['admitted',FID,['tmdb','letterboxd']],'a code-less page on its own captured follow admits: '+JSON.stringify(out));
 assert.deepEqual(claims(f.file).map(row=>row.scheme+'|'+row.value),['letterboxd|1Vuo','tmdb|10750']);
 assert.equal(rows(f.file,'SELECT COUNT(*) AS n FROM film_identity_evidence')[0].n,1);
}

// ===== 10. simultaneous calls for one pair converge to one Film with both claims =====
{
 const f=fresh();
 const both=await Promise.all([admit(f.env),admit(f.env)]);
 const outcomes=both.map(out=>out.outcome).sort();
 assert.equal(outcomes.filter(outcome=>outcome==='admitted').length,1,'exactly one commit mints: '+JSON.stringify(both));
 assert.ok(outcomes.every(outcome=>['admitted','present','attached','wait'].includes(outcome)),JSON.stringify(both));
 assert.deepEqual(films(f.file),[FID],'one Film however the race resolves');
 assert.deepEqual(claims(f.file).map(row=>row.scheme+'|'+row.value),['letterboxd|1Vuo','tmdb|10750']);
 const applied=receipts(f.file).filter(row=>row.state==='applied');
 assert.deepEqual(applied.map(row=>row.operation_key).sort(),['admission:lid:1Vuo','admission:tmdb:10750'],'both keys settled by the one commit');
}

console.log('letterboxd-rated-archive-unified: ok');
