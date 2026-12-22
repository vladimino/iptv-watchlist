import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-621 / ADR 0215 (Accepted), card E3a: family (a), the 714 legacy rated admissions, mapped for the manifest-bound import path (src/identity-evidence-family-a.js), on the sqlite3-CLI D1
// stand-in. No Worker, R2, network or production access; every object below is synthetic and shaped like the real writers' output (src/letterboxd-facts.js, src/letterboxd-rated-candidates.js).
// Covered (ADR 0213 decision 6, ADR 0215 decision 7): the three entry classes and their exact mapping (an inferred pair is `restricts` and never `asserts`, a Diary page check has route `unknown`
// and a null time, a rated-archive check keeps its archive as scope and no invented root), no row and a reported reason for an unsupported shape, the D1 parity (a missing, a different and a D1-only
// admission), the pinned R2 listing, the coherent acquisition under the admission authority marker, reconciled counts, a deterministic manifest digest, a dry run that writes nothing, and the
// import on sqlite (four counts that add up, replay, a live row of the same key, an R2 ETag that moved, an unaccepted residual window).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {evidenceKeyOf,normalizeEvidence} from '../src/identity-evidence.js';
import {loadAndSealManifest,importRun,readImportReport,planManifest} from '../src/identity-evidence-import.js';
import * as FamilyA from '../src/identity-evidence-family-a.js';

const {readExistingLedger,mapAdmission,reconstructFamilyA,readFamilyASources,dryRunFamilyA,ADMISSIONS_KEY}=FamilyA;

const NEW='0046_letterboxd_admission_authority.sql';
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const chain=files.slice(0,files.indexOf(NEW)+1);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-family-a-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const read=name=>fs.readFileSync('migrations/'+name,'utf8');
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const ok=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr+' <- '+text);};
const lit=value=>value===null||value===undefined?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const template=path.join(root,'template.sqlite');
ok(template,chain.map(read).join('\n'));
ok(template,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-20T10:00:00.000Z' WHERE id=1");
let n=0;
const copy=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);return file;};
const BASE=Date.parse('2026-11-29T10:00:00.000Z');
const at=ms=>new Date(BASE+ms).toISOString();
const COHORT=at(0);
const code=expected=>error=>{assert.equal(error.code,expected,String(error?.stack||error));return true;};
const hex=seed=>seed.repeat(64).slice(0,64);
const VERIFIED='2026-10-20T08:00:00.000Z';

// ---- fixtures: one entry per writer that creates one ----
const inferred=(tmdb,lid,over={})=>[ 'tmdb_'+tmdb,{tmdb:String(tmdb),sourceCode:lid,archiveSha256:hex('a'),title:'T'+tmdb,year:2000,filmPath:null,verifiedAt:VERIFIED,identity:'inferred',...over}];
const diary=(tmdb,lid,over={})=>['tmdb_'+tmdb,{tmdb:String(tmdb),sourceCode:lid,archiveSha256:hex('b'),title:'T'+tmdb,year:2001,filmPath:'/film/t'+tmdb+'/',verifiedAt:VERIFIED,identity:'diary_page',...over}];
const rated=(tmdb,code2,over={})=>['tmdb_'+tmdb,{tmdb:String(tmdb),sourceCode:code2,archiveSha256:hex('c'),title:'T'+tmdb,year:2002,filmPath:'/film/t'+tmdb+'/',verifiedAt:VERIFIED,...over}];
const objectOf=(pairs,etag='etag-1')=>({key:ADMISSIONS_KEY,etag,record:{schemaVersion:1,films:Object.fromEntries(pairs)}});
const admissionRow=([key,entry])=>({film_id:'film:tmdb:'+entry.tmdb,film_exists:1,redirected:0,tmdb_rows:1,own_trusted:1,tmdb:entry.tmdb,source_code:entry.sourceCode,archive_sha256:entry.archiveSha256,verified_at:entry.verifiedAt,receipt_key:ADMISSIONS_KEY,receipt_film_key:key});
const ACQ={coherent:true,reason:null,acquiredAt:at(-60000),generationBefore:2,generationAfter:2,mode:'d1'};
const LISTING=(etag='etag-1')=>({complete:true,listedAt:at(-61000),objects:[{key:ADMISSIONS_KEY,etag}]});
const PAIRS=[inferred(101,'lidAAA'),inferred(102,'lidBBB'),diary(103,'lidCCC'),rated(104,'abc123')];
const sourcesOf=(pairs=PAIRS,over={})=>({object:objectOf(pairs),listing:LISTING(),admissions:pairs.map(admissionRow),acquisition:ACQ,...over});
const manifestRows=manifest=>manifest?manifest.chunks.flatMap(chunk=>chunk.rows):[];
const plan=(sources,over={})=>dryRunFamilyA({runId:'run-a',cohortAt:COHORT,sources,acceptR2Residual:true,planManifest,readLedger:async()=>[],...over});
const reconciled=coverage=>Object.values(coverage.reconciled).every(Boolean);
const keyOfInput=input=>evidenceKeyOf(normalizeEvidence({...input,origin:'reconstruction',reconstructionRun:'r',reconstructedFrom:'x'}));

// ===== 1. the mapping of each entry class =====
{
 const [k1,e1]=inferred(101,'lidAAA'),a1=mapAdmission(k1,e1);
 assert.equal(a1.class,'a1');
 assert.equal(a1.input.polarity,'restricts','an inferred pair is never upgraded');
 assert.equal(a1.input.route,'letterboxd_export_import');assert.equal(a1.input.method,'title_year_search');
 assert.equal(a1.input.subject.kind,'letterboxd_lid');assert.equal(a1.input.sourceRoot,hex('a'));assert.equal(a1.input.observedAt,VERIFIED);
 // The reconstructed row shares its key with a live row of the same fact (same route, method, root, no scope): coverage by key.
 const live=normalizeEvidence({origin:'live',subject:{kind:'letterboxd_lid',value:'lidAAA'},relation:'same_work',object:{kind:'tmdb_movie',value:'101'},polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',sourceRoot:hex('a'),sourceRef:'chunk:3',observedAt:at(-5000)});
 assert.equal(await keyOfInput(a1.input),await evidenceKeyOf(live),'a reconstructed row and a live row of one fact share an evidence key');

 const [k2,e2]=diary(103,'lidCCC'),a2=mapAdmission(k2,e2);
 assert.equal(a2.class,'a2');assert.equal(a2.input.polarity,'asserts');assert.equal(a2.input.route,'unknown','the receipt keeps no caller');
 assert.equal(a2.input.method,'page_check');assert.equal(a2.input.observedAt,null,'ADR 0213 scenario 14: a null time');assert.equal(a2.input.sourceRoot,hex('b'));

 const [k3,e3]=rated(104,'abc123'),a3=mapAdmission(k3,e3);
 assert.equal(a3.class,'a3');assert.equal(a3.input.route,'letterboxd_rated_archive');assert.equal(a3.input.subject.kind,'letterboxd_short_code');
 assert.equal(a3.input.sourceScope,hex('c'),'the archive is the scope');assert.equal(a3.input.sourceRoot,null,'no root is invented');assert.equal(a3.input.observedAt,VERIFIED);
}

// ===== 2. nothing is invented: unsupported shapes give no row and a reason =====
for(const [name,pair,reason] of [
 ['an unknown identity kind',inferred(111,'lidX',{identity:'future_kind'}),'unknown_identity_kind'],
 ['no identity and no film path',rated(112,'abc',{filmPath:null}),'no_identity_and_no_film_path'],
 ['an invalid key',['not-a-key',inferred(1,'a')[1]],'invalid_key'],
 ['a movie id that disagrees with the key',inferred(113,'lidY',{tmdb:'999'}),'tmdb_mismatch'],
 ['a missing archive digest',inferred(114,'lidZ',{archiveSha256:null}),'archive_digest_invalid'],
 ['an invalid short code',inferred(115,'bad code'),'source_code_invalid'],
 ['an unreadable verification time',inferred(116,'lidV',{verifiedAt:'yesterday'}),'verified_at_invalid'],
 ['a watchlist field (a candidate, not a verified Film)',inferred(117,'lidW',{watchlist:true}),'watchlist_field'],
]){
 assert.equal(mapAdmission(pair[0],pair[1]).none,reason,name);
}
assert.equal(mapAdmission('tmdb_1',null).none,'entry_unreadable');
{
 const bad=[...PAIRS,inferred(120,'lidU',{identity:'future_kind'})];
 const {records,coverage}=reconstructFamilyA({cohortAt:COHORT,sources:sourcesOf(bad),acceptR2Residual:true});
 assert.equal(records.length,4,'the unsupported entry stages nothing');
 assert.equal(coverage.complete,false,'an unsupported entry keeps the dry run incomplete');assert.equal(coverage.unresolved.noRowEntries,1);
 assert.equal(coverage.excluded.noRow.unknown_identity_kind,1);assert.equal(reconciled(coverage),true);
}

// ===== 3. coverage, counts and a deterministic manifest =====
{
 const result=await plan(sourcesOf());
 assert.equal(result.coverage.complete,true);assert.equal(reconciled(result.coverage),true);
 assert.deepEqual(result.coverage.counts,{rowsMapped:4,timeUnknown:1,rootUnknown:1,routeUnknown:1,a1:{rows:2},a2:{rows:1},a3:{rows:1}});
 assert.equal(result.coverage.dispositions.d1_parity.agree,4);
 assert.equal(manifestRows(result.manifest).length,4);assert.equal(typeof result.digest,'string');assert.equal(result.digest.length,64);
 const shuffled=[...PAIRS].reverse();
 const again=await plan(sourcesOf(shuffled));
 assert.equal(again.digest,result.digest,'the manifest does not depend on the order the object listed its entries');
 const other=await plan(sourcesOf([...PAIRS,inferred(130,'lidN')]));
 assert.notEqual(other.digest,result.digest,'another cohort is another digest');
 assert.equal(result.manifest.chunks.flatMap(chunk=>chunk.sources).every(source=>source.kind==='r2_object'&&source.key===ADMISSIONS_KEY&&source.etag==='etag-1'),true,'every record is a logical record of the one pinned object');
 assert.equal(result.report.r2Residual.length,1,'the residual window of the one object is stated');
}

// ===== 4. the R2 residual window needs the owner's acceptance =====
{
 const result=await dryRunFamilyA({runId:'run-a',cohortAt:COHORT,sources:sourcesOf(),acceptR2Residual:false,planManifest});
 assert.equal(result.manifest,null);assert.equal(result.coverage.complete,false);
 assert.equal(result.report.excluded.every(item=>item.reason==='r2_residual_not_accepted'),true);
}

// ===== 5. D1 parity: the frozen object and the canonical admissions must agree =====
{
 const missing=await plan(sourcesOf(PAIRS,{admissions:PAIRS.slice(1).map(admissionRow)}));
 assert.equal(missing.coverage.complete,false);assert.equal(missing.coverage.dispositions.d1_parity.d1_missing,1);assert.equal(missing.coverage.dispositions.entries.parity_failed,1);
 assert.equal(manifestRows(missing.manifest).length,3,'an entry without its admission row stages nothing');
 const other=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===0?{...admissionRow(pair),archive_sha256:hex('f')}:admissionRow(pair))}));
 assert.equal(other.coverage.dispositions.d1_parity.d1_mismatch,1);assert.equal(other.coverage.complete,false);
 const time=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===1?{...admissionRow(pair),verified_at:at(5)}:admissionRow(pair))}));
 assert.equal(time.coverage.dispositions.d1_parity.d1_mismatch,1);
 const native=admissionRow(inferred(140,'lidE'));native.receipt_key='d1';
 const arrival=await plan(sourcesOf(PAIRS,{admissions:[...PAIRS.map(admissionRow),native]}));
 assert.equal(arrival.coverage.complete,true,'a healthy post-A2 admission is outside the cohort, not a freeze violation');
 assert.equal(arrival.coverage.d1Native.arrivals,1);assert.equal(arrival.digest,(await plan(sourcesOf())).digest,'a D1-native arrival never changes the manifest');
 assert.equal(manifestRows(arrival.manifest).length,4);
 const extra=await plan(sourcesOf(PAIRS,{admissions:[...PAIRS.map(admissionRow),admissionRow(inferred(141,'lidF'))]}));
 assert.equal(extra.coverage.unresolved.historicalOnlyAdmissions,1);assert.equal(extra.coverage.unresolvedCount,1);assert.equal(extra.coverage.complete,false,'a historical receipt the frozen object does not list is a failure');
 const strange=admissionRow(inferred(142,'lidG'));strange.receipt_key='other';
 const unknownOrigin=await plan(sourcesOf(PAIRS,{admissions:[...PAIRS.map(admissionRow),strange]}));
 assert.equal(unknownOrigin.coverage.unresolved.unknownReceiptAdmissions,1);assert.equal(unknownOrigin.coverage.complete,false);
 const occupied=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===0?{...admissionRow(pair),receipt_key:'d1'}:admissionRow(pair))}));
 assert.equal(occupied.coverage.dispositions.d1_parity.d1_native_occupies_entry,1);assert.equal(occupied.coverage.complete,false);assert.equal(manifestRows(occupied.manifest).length,3);
 const origin=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===0?{...admissionRow(pair),receipt_key:'elsewhere'}:admissionRow(pair))}));
 assert.equal(origin.coverage.dispositions.d1_parity.receipt_origin_unknown,1);assert.equal(origin.coverage.complete,false);
 const logical=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===0?{...admissionRow(pair),receipt_film_key:'tmdb_999'}:admissionRow(pair))}));
 assert.equal(logical.coverage.dispositions.d1_parity.receipt_key_mismatch,1);assert.equal(logical.coverage.complete,false,'fields match but the logical receipt key does not');
 for(const [name,patch] of [['no TMDB owner',{tmdb_rows:0,own_trusted:0}],['another Film owns the movie id',{tmdb_rows:1,own_trusted:0}],['two TMDB rows',{tmdb_rows:2,own_trusted:1}]]){
  const bad=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===0?{...admissionRow(pair),...patch}:admissionRow(pair))}));
  assert.equal(bad.coverage.dispositions.d1_parity.film_binding_inconsistent,1,name);assert.equal(bad.coverage.complete,false,name);
 }
 const both=await plan(sourcesOf([...PAIRS,inferred(150,'lidH',{identity:'future_kind'})],{admissions:[...PAIRS.map(admissionRow)]}));
 assert.equal(both.coverage.unresolvedCount,1,'one logical record in two problems counts once');assert.equal(both.coverage.unresolved.issueCount,2,'issue counts are labelled apart');
 const gone=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===0?{...admissionRow(pair),film_exists:0}:admissionRow(pair))}));
 assert.equal(gone.coverage.dispositions.d1_parity.film_missing,1);assert.equal(gone.coverage.complete,false);
 const merged=await plan(sourcesOf(PAIRS,{admissions:PAIRS.map((pair,index)=>index===0?{...admissionRow(pair),redirected:1}:admissionRow(pair))}));
 assert.equal(merged.coverage.dispositions.d1_parity.film_redirected,1);assert.equal(merged.coverage.complete,false,'a merged Film is reported, never chased');
 const twice=await plan(sourcesOf(PAIRS,{admissions:[...PAIRS.map(admissionRow),admissionRow(PAIRS[0])]}));
 assert.equal(twice.coverage.dispositions.d1_parity.d1_duplicate,1);assert.equal(twice.coverage.complete,false);
}

// ===== 6. the pinned R2 object =====
for(const [name,over,reason] of [
 ['no listing',{listing:undefined},'not_provided'],
 ['an incomplete listing',{listing:{...LISTING(),complete:false}},'listing_incomplete'],
 ['a listing taken after the cohort',{listing:{...LISTING(),listedAt:at(60000)}},'listed_after_cohort'],
 ['an object missing from the listing',{listing:{complete:true,listedAt:at(-61000),objects:[]}},'object_not_in_listing'],
 ['another object in the listing',{listing:{complete:true,listedAt:at(-61000),objects:[{key:ADMISSIONS_KEY,etag:'etag-1'},{key:'other',etag:'e'}]}},'listing_has_other_objects'],
 ['an object read with another ETag than listed',{object:objectOf(PAIRS,'etag-2')},'etag_differs_from_listing'],
 ['an object that was not read',{object:null},'object_not_read'],
 ['an object of an unknown shape',{object:{key:ADMISSIONS_KEY,etag:'etag-1',record:{films:[]}}},'object_shape_unknown'],
]){
 const result=await plan(sourcesOf(PAIRS,over));
 assert.equal(result.coverage.acquisition.r2.established,false,name);assert.equal(result.coverage.acquisition.r2.reason,reason,name);
 assert.equal(result.coverage.complete,false,name);assert.equal(result.manifest,null,name+': nothing is staged without an established source');
}
{
 const empty=await plan(sourcesOf([]));
 assert.equal(empty.coverage.complete,false,'an empty object is never a complete reconstruction');assert.equal(empty.manifest,null);
}

// ===== 7. the coherent acquisition under the admission authority marker =====
{
 const file=copy();
 const pairs=[...PAIRS];
 for(const pair of pairs)ok(file,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:"+pair[1].tmdb+"',1,'tmdb:"+pair[1].tmdb+"','"+at(0)+"');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ("+
  ['film:tmdb:'+pair[1].tmdb,pair[1].tmdb,pair[1].sourceCode,pair[1].archiveSha256,pair[1].title,pair[1].year,ADMISSIONS_KEY,pair[0],pair[1].verifiedAt,'req',pair[1].verifiedAt].map(lit).join(',')+");INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+pair[1].tmdb+"','tmdb','"+pair[1].tmdb+"',1,0,'{}')");
 const statements=[];
 const watched={prepare(sql){return {bind(...params){return {all:async()=>{statements.push(sql);return d1Standin(file).prepare(sql).bind(...params).all();}};}};}};
 const nativeSql="INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:900',1,'tmdb:900','"+at(0)+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:900','tmdb','900',1,0,'{}');INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('film:tmdb:900','900','lidNat','"+hex('d')+"','N',2020,'d1','tmdb_900','"+at(10)+"','req','"+at(10)+"')";
 let inserted=false;
 const arriving={prepare(sql){return {bind(...params){return {all:async()=>{
  if(!inserted&&/a\.film_id > \?/.test(sql)){inserted=true;ok(file,nativeSql);}
  return watched.prepare(sql).bind(...params).all();}};}};}};
 const sources=await readFamilyASources(arriving,{pageSize:3});
 assert.equal(inserted,true,'a D1-native admission arrived between pages');
 assert.equal(sources.admissions.length,5);
 assert.equal(statements.every(sql=>/^SELECT /.test(sql)),true,'the extraction only SELECTs');
 assert.equal(sources.acquisition.coherent,true);assert.equal(sources.acquisition.generationBefore,2);
 const result=await plan({...sourcesOf(PAIRS),...sources});
 assert.equal(result.coverage.complete,true);assert.equal(result.coverage.d1Native.arrivals,1,'the native row is counted, not staged');assert.equal(manifestRows(result.manifest).length,4);assert.equal(one(file,'SELECT COUNT(*) FROM film_identity_evidence'),0,'the dry run wrote nothing');
 // A marker that is not `d1` (the object is not frozen), one that moves, and one that cannot be read: no certified manifest.
 const moving=(()=>{let reads=0;return {prepare(sql){return {bind(...params){return {all:async()=>{
  if(/letterboxd_admission_authority/.test(sql)){reads++;return {results:[{mode:'d1',generation:reads===1?2:3}]};}
  return d1Standin(file).prepare(sql).bind(...params).all();}};}};}};})();
 const moved=await readFamilyASources(moving);
 assert.equal(moved.acquisition.coherent,false);assert.equal(moved.acquisition.reason,'generation_moved');
 const refused=await plan({...sourcesOf(PAIRS),...moved});
 assert.equal(refused.manifest,null);assert.equal(refused.report.disposition,'acquisition_not_coherent');
 const closed={prepare(sql){return {bind(...params){return {all:async()=>/letterboxd_admission_authority/.test(sql)?{results:[{mode:'r2',generation:0}]}:d1Standin(file).prepare(sql).bind(...params).all()};}};}};
 assert.equal((await readFamilyASources(closed)).acquisition.reason,'authority_not_d1');
 const unreadable={prepare(){return {bind(){return {all:async()=>({results:[]})};}};}};
 assert.equal((await readFamilyASources(unreadable)).acquisition.reason,'authority_unreadable');
 const malformed={prepare(){return {bind(){return {all:async()=>({})};}};}};
 await assert.rejects(()=>readFamilyASources(malformed),/read_malformed/,'a response without a result array is a failed read, never an empty table');
 const stalled={prepare(sql){return {bind(){return {all:async()=>/letterboxd_admission_authority/.test(sql)?{results:[{mode:'d1',generation:2}]}:{results:[{film_id:'film:a'},{film_id:'film:a'}]}};}};}};
 await assert.rejects(()=>readFamilyASources(stalled,{pageSize:2}),/not_ordered/,'a non-advancing page is a failed read');
 await assert.rejects(()=>readFamilyASources(stalled,{pageSize:1}),/over_limit/);
}

const seedFilms=file=>{for(const [,entry] of PAIRS)ok(file,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:"+entry.tmdb+"',1,'tmdb:"+entry.tmdb+"','"+at(0)+"')");return file;};
// ===== 8. the import on sqlite: four counts, replay, a live row, a moved ETag =====
{
 const file=seedFilms(copy());
 const env={DB:d1Standin(file)};
 const result=await plan(sourcesOf());
 await loadAndSealManifest(env,{manifest:result.manifest,approvedDigest:result.digest,now:at(1000)});
 assert.equal(one(file,'SELECT COUNT(*) FROM film_identity_evidence'),0,'staging writes no ledger row');
 const etags=[];
 const done=await importRun(env,{runId:'run-a',approvedDigest:result.digest,owner:'operator-a',now:at(2000),readEtag:async key=>{etags.push(key);return 'etag-1';}});
 assert.equal(done.state,'complete');assert.deepEqual([...new Set(etags)],[ADMISSIONS_KEY],'the object is re-read by key before its chunks');
 assert.equal(one(file,'SELECT COUNT(*) FROM film_identity_evidence'),4);
 assert.equal(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE origin='reconstruction' AND reconstruction_run='run-a'"),4);
 assert.equal(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE film_id IS NULL"),0,'every row is bound to its admission Film');
 assert.equal(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE polarity='restricts'"),2,'the inferred pairs stay restricts');
 assert.equal(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE route='unknown' AND observed_at IS NULL"),1,'the Diary check keeps an unknown route and a null time');
 assert.equal(one(file,"SELECT COUNT(*) FROM film_identity_evidence WHERE route='letterboxd_rated_archive' AND source_root IS NULL AND source_scope IS NOT NULL"),1);
 assert.equal(one(file,'SELECT COUNT(*) FROM canonical_write_receipt'),0,'no canonical receipt');
 assert.equal(one(file,'SELECT COUNT(*) FROM canonical_revision'),0,'no Film revision moves');
 const report=await readImportReport(env,'run-a');
 const total=report.receipts.reduce((sum,item)=>({inserted:sum.inserted+item.inserted,already:sum.already+item.alreadyImported,live:sum.live+item.liveCovered,equal:sum.equal+item.reconstructedEquivalent}),{inserted:0,already:0,live:0,equal:0});
 assert.deepEqual(total,{inserted:4,already:0,live:0,equal:0});
 // A second run of the same cohort replays the same records: nothing new, all `already_imported`.
 const again=await plan(sourcesOf(),{runId:'run-a2'});
 await loadAndSealManifest(env,{manifest:again.manifest,approvedDigest:again.digest,now:at(3000)});
 await importRun(env,{runId:'run-a2',approvedDigest:again.digest,owner:'operator-a',now:at(4000),readEtag:async()=>'etag-1'});
 assert.equal(one(file,'SELECT COUNT(*) FROM film_identity_evidence'),4,'a replay writes nothing');
 const replay=(await readImportReport(env,'run-a2')).receipts.reduce((sum,item)=>sum+item.alreadyImported,0);
 assert.equal(replay,4);
}
{
 // A live row of the same key (an inferred import that already wrote its evidence live) is `live_covered`, never counted as corroboration.
 const file=seedFilms(copy());
 const env={DB:d1Standin(file)};
 const result=await plan(sourcesOf());
 const [k1,e1]=PAIRS[0],mapped=mapAdmission(k1,e1);
 const keyOf=await keyOfInput(mapped.input);
 ok(file,"INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,observed_at,origin,request_id,recorded_at) VALUES ('"+keyOf+"','film:tmdb:101','letterboxd_lid','lidAAA','same_work','tmdb_movie','101','restricts','letterboxd_export_import','title_year_search','"+hex('a')+"','"+at(-5000)+"','live','live-request','"+at(-4000)+"')");
 const reads=[];
 const spy={prepare(sql){return {bind(...params){return {all:async()=>{reads.push(sql);return d1Standin(file).prepare(sql).bind(...params).all();}};}};}};
 const observed=await plan(sourcesOf(),{readLedger:keys=>readExistingLedger(spy,keys)});
 assert.equal(reads.length>0&&reads.every(sql=>/^SELECT /.test(sql)),true,'the ledger comparison only SELECTs');
 assert.deepEqual({missing:observed.ledger.counts.missing,live:observed.ledger.counts.live_covered,conflict:observed.ledger.counts.existing_conflict},{missing:3,live:1,conflict:0},'the live row is coverage before the import');
 assert.equal(observed.coverage.complete,true);assert.equal(one(file,'SELECT COUNT(*) FROM film_identity_evidence'),1,'the comparison wrote nothing');
 assert.equal(observed.ledger.counts.rootUnknown.missing,1,'the unknown-root row is reported apart');
 // The same key with another source_order, and with another route, is an existing-key conflict that blocks the candidate.
 const keys=observed.ledger.keys;
 const liveRow=(await readExistingLedger(spy,keys))[0];
 const ordered=await plan(sourcesOf(),{readLedger:async()=>[{...liveRow,source_order:7}]});
 assert.equal(ordered.ledger.counts.existing_conflict,1);assert.equal(ordered.ledger.counts.conflictReasons.source_order,1);assert.equal(ordered.coverage.complete,false,'an existing-key conflict blocks the candidate');
 const routed=await plan(sourcesOf(),{readLedger:async()=>[{...liveRow,route:'unknown'}]});
 assert.equal(routed.ledger.counts.conflictReasons.route_method,1,'an unknown route is never equated with a known one');
 const unreadable=await plan(sourcesOf(),{readLedger:async()=>{throw new Error('boom');}});
 assert.equal(unreadable.coverage.ledger.reason,'ledger_unreadable');assert.equal(unreadable.coverage.complete,false,'an unreadable comparison blocks the candidate');
 const absent=await dryRunFamilyA({runId:'run-a',cohortAt:COHORT,sources:sourcesOf(),acceptR2Residual:true,planManifest});
 assert.equal(absent.coverage.ledger.reason,'not_provided');assert.equal(absent.coverage.complete,false);
 await assert.rejects(()=>readExistingLedger({prepare(){return {bind(){return {all:async()=>({results:[{evidence_key:'stranger'}]})};}};}},keys),/ledger_malformed/);
 await loadAndSealManifest(env,{manifest:result.manifest,approvedDigest:result.digest,now:at(1000)});
 await importRun(env,{runId:'run-a',approvedDigest:result.digest,owner:'operator-a',now:at(2000),readEtag:async()=>'etag-1'});
 const after=await plan(sourcesOf(),{runId:'run-a2',readLedger:keys2=>readExistingLedger(spy,keys2)});
 assert.deepEqual({live:after.ledger.counts.live_covered,again:after.ledger.counts.already_imported,missing:after.ledger.counts.missing},{live:1,again:3,missing:0},'imported rows are replays, never independent proof');
 const totals=(await readImportReport(env,'run-a')).receipts.reduce((sum,item)=>({inserted:sum.inserted+item.inserted,live:sum.live+item.liveCovered}),{inserted:0,live:0});
 assert.deepEqual(totals,{inserted:3,live:1});
 assert.equal(one(file,"SELECT origin FROM film_identity_evidence WHERE evidence_key='"+keyOf+"'"),'live','the live row is kept as it was');
}
{
 // The object changed between the dry run and the chunk: the import stops (`r2_moved`) and writes nothing.
 const file=seedFilms(copy());
 const env={DB:d1Standin(file)};
 const result=await plan(sourcesOf());
 await loadAndSealManifest(env,{manifest:result.manifest,approvedDigest:result.digest,now:at(1000)});
 await assert.rejects(()=>importRun(env,{runId:'run-a',approvedDigest:result.digest,owner:'operator-a',now:at(2000),readEtag:async()=>'etag-other'}),code('identity_evidence_import_r2_moved'));
 assert.equal(one(file,'SELECT COUNT(*) FROM film_identity_evidence'),0);
 await assert.rejects(()=>importRun(env,{runId:'run-a',approvedDigest:result.digest,owner:'operator-a',now:at(3000)}),error=>/r2_unavailable|stopped|not_running|invalid/.test(String(error.code)),'no ETag reader, no import');
 // A manifest whose digest is not the approved one is refused before it stages anything.
 const copyFile=copy();
 await assert.rejects(()=>loadAndSealManifest({DB:d1Standin(copyFile)},{manifest:result.manifest,approvedDigest:'0'.repeat(64),now:at(1000)}));
 assert.equal(one(copyFile,'SELECT COUNT(*) FROM identity_evidence_import_run'),0);
}

// ===== 9. dormant: nothing in the Worker imports the module, it never imports the import path, and it contains no write =====
{
 const srcFiles=fs.readdirSync('src',{recursive:true}).filter(name=>String(name).endsWith('.js'));
 const importers=srcFiles.filter(name=>/identity-evidence-family-a/.test(fs.readFileSync(path.join('src',String(name)),'utf8'))&&!String(name).endsWith('identity-evidence-family-a.js'));
 assert.deepEqual(importers,[],'no Worker module imports the family (a) extraction');
 const text=fs.readFileSync('src/identity-evidence-family-a.js','utf8').replace(/\/\/.*$/gm,'');
 assert.equal(/\b(INSERT|UPDATE|DELETE)\s/.test(text),false,'no write statement in the module');
 assert.equal(/from\s+['"]\.\/identity-evidence-import\.js['"]/.test(text),false,'the import path is handed in, never imported');
 await assert.rejects(()=>dryRunFamilyA({runId:'x',cohortAt:COHORT,sources:sourcesOf()}),/plan_manifest_required/);
}
console.log('identity evidence family (a) tests passed');
