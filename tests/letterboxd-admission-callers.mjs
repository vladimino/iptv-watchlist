// AIR-602 (card A1) / ADR 0207 decision 4b and 7 (Accepted): the Diary and Watchlist check (`LetterboxdDiaryIdentity.resolve`, the one function both callers go through) over the GENERATED Worker bundle's canonical
// scope chain (the real writers, receipts, operation-key protocol, evidence ledger and the d1 coordinator), the REAL Ratings D1 store and a sqlite D1 stand-in with the real migrations. No network, no production.
// Covered: at `r2` the delivered legacy path is unchanged (R2 receipt, no evidence row, no keyed receipt); at `d1` a verified id is admitted by the coordinator with NO R2 write (one key `admission:lid:<lid>`, keep-first,
// the evidence row of that page check with the CALLER's route in the same batch), the link proceeds, the second caller finds it settled and writes nothing; the typed conflicts become definite pending reasons without
// an admission, a link or an evidence row; a lost check reservation refuses the effect at commit.
import {OPEN_C_SQL, EMPTY_MANIFEST_SQL, installStageC, seedAdmissionDoc, readAdmissionDoc, CLEAR_ADMISSION_DOCS_SQL, CLEAR_DIARY_IDENTITY_SQL, RATED_WRITE, DIARY_WRITE} from './reservation-guard-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {execFileSync} from 'node:child_process';
import {webcrypto,createHash} from 'node:crypto';
import {scoped,scopedImports,scopedReplacing} from '../scripts/bundle-scope.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';
import * as WatchlistD1 from '../src/watchlist-d1.js';
import {admissionStep} from '../src/letterboxd-sync-admission.js';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {lidOnlyProofDigest} from '../src/domain/letterboxd-lid-only-digest.js';
import {attachRoot} from '../src/domain/letterboxd-attach-root.js';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';
import {workerBundle} from './worker-bundle.mjs';
await installStageC();

const WB=workerBundle();
const bundle=fs.readFileSync(WB.index,'utf8');
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-admission-callers-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const template=path.join(root,'template.sqlite');
sqlite(template,files.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+POST_G1_CAPTURE_SQL);
sqlite(template,OPEN_C_SQL+EMPTY_MANIFEST_SQL);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;";
const STAMP='2026-11-25T10:00:00.000Z';
const NOW=Date.parse('2026-11-25T12:00:00.000Z');
let copies=0;
// ADR 0222: at marker `d1` the import coordination documents (rated candidates, chunk intent / receipt / candidates result) are D1 Ratings documents behind a complete-import manifest; there is no R2 copy.
const MANIFEST='letterboxd/imports/documents-manifest.json';
// a complete import of an empty cohort: count, key list and digest agree
const EMPTY_MANIFEST={schemaVersion:1,complete:true,count:0,keys:[],inventorySha256:createHash('sha256').update('[]').digest('hex')};
const sqlText=text=>"'"+String(text).replace(/'/g,"''")+"'";
const setDocD1=(file,key,value)=>seedAdmissionDoc(file,key,value);
const getDocD1=async (file,key)=>readAdmissionDoc(file,key);
const dbFiles=new Set();
const fresh=mode=>{
 const file=path.join(root,'c-'+(copies++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);
 if(mode==='d1'){sqlite(file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'");dbFiles.add(file);}
 return file;
};

// ---- the bundle's scope chain (the real canonical writers) plus the Letterboxd modules, in one vm ----
const start=bundle.indexOf('const OrchestrationPolicy=(()=>{');
const begin=bundle.indexOf('const LetterboxdAdmissionD1=(()=>{');
assert.ok(start>0&&begin>start,'the bundle holds the scoped chain up to the d1 coordinator');
const end=bundle.indexOf('\n})();',begin)+'\n})();'.length;
const r2=new Map(),etags=new Map();let rev=0;const puts=[];
const bucket={
 async get(key){return r2.has(key)?{etag:etags.get(key),json:async()=>structuredClone(r2.get(key))}:null;},
 async put(key,value,options={}){const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&r2.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;r2.set(key,JSON.parse(value));etags.set(key,String(++rev));puts.push(key);return {etag:etags.get(key)};},
};
const headersOf=map=>({get:key=>map[String(key).toLowerCase()]??null});
const http=(status,body,headers={})=>({status,ok:status<300,headers:headersOf(headers),async text(){return body;}});
const site=new Map(),movies=new Map(),calls=[];
const fetchImpl=async url=>{
 url=String(url);calls.push(url);
 const boxd=/^https:\/\/boxd\.it\/([A-Za-z0-9]+)$/.exec(url);
 if(boxd){const item=site.get(boxd[1]);if(item&&item.status)return http(item.status,'');return item?http(301,'',{location:'https://letterboxd.com/film/'+item.slug+'/'}):http(404,'');}
 const film=/^https:\/\/letterboxd\.com\/film\/([a-z0-9-]+)\/$/.exec(url);
 if(film){const item=[...site.values()].find(entry=>entry.slug===film[1]);return item?http(200,item.html):http(404,'');}
 const tm=/api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);if(tm&&movies.has(tm[1]))return http(200,movies.get(tm[1]));
 return http(404,'');
};
const add=(lid,slug,tmdb,title,year)=>{
 site.set(lid,{slug,html:'<html><head><link rel="canonical" href="https://letterboxd.com/film/'+slug+'/"><link rel="shortlink" href="https://boxd.it/'+lid+'"><meta property="og:title" content="'+title+' ('+year+')"><script type="application/ld+json">'+JSON.stringify({name:title,releasedEvent:[{'@type':'PublicationEvent',startDate:String(year)}]})+'</script></head><body class="film" data-tmdb-type="movie" data-tmdb-id="'+tmdb+'"></body></html>'});
 movies.set(tmdb,JSON.stringify({id:Number(tmdb),title,original_title:title,release_date:year+'-05-01'}));
};
const ctx=vm.createContext({URL,Response,Request,Headers,Date,Map,Set,JSON,Object,Number,Promise,TextEncoder,TextDecoder,Uint8Array,AbortSignal,crypto:webcrypto,structuredClone,setTimeout,clearTimeout,console:{...console,log:()=>{}},RatingsD1,fetch:fetchImpl});
Object.assign(ctx,{PersonalStageC:globalThis.PersonalStageC,PersonalStageB:globalThis.PersonalStageB,PersonalStageA:globalThis.PersonalStageA,PersonalFacts:globalThis.PersonalFacts,PersonalGuards:globalThis.PersonalGuards,PersonalControl:globalThis.PersonalControl});
vm.runInContext(bundle.slice(start,end),ctx);
// The Stage A marker and writers, from the real modules (the lid-only and Letterboxd-first TV paths exist only after the flip, AIR-1039).
Object.assign(ctx,{PersonalStageA:await import('../src/personal-stage-a-route.js'),PersonalFacts:await import('../src/personal-facts.js'),PersonalGuards:await import('../src/personal-guards.js')});
for(const file of ['src/domain/tmdb-tv-identity.js','src/sources.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace(/^export default/m,'globalThis.x='),ctx);
vm.runInContext(scoped('src/letterboxd-match.js','LetterboxdMatch')+'\n'+scopedReplacing('src/letterboxd-identity.js','LetterboxdIdentity','const normTitle=LetterboxdMatch.normTitle;\n')+'\n'+scoped('src/domain/letterboxd-rated-admission.js','LetterboxdRatedAdmission')+'\n'+scoped('src/domain/letterboxd-import-registry.js','LetterboxdImportRegistry'),ctx);
vm.runInContext(scopedImports('src/domain/letterboxd-lid-only-proof.js','LetterboxdLidOnlyProof','const {TMDB_STATES,pageTmdbObservation}=LetterboxdRatedAdmission;\nconst {LID_ONLY_PROOF_VERSION,lidOnlyProofDigest,normalizeFilmUrl}=LetterboxdLidOnlyDigest;'),ctx);
if(vm.runInContext('typeof PersonalGuards',ctx)==='undefined')vm.runInContext((await import('../scripts/bundle-scope.mjs')).scopedImports('src/personal-guards.js','PersonalGuards','',{extra:['PersonalGuardError']}),ctx);
for(const file of ['src/letterboxd-facts.js','src/letterboxd-rated-candidates.js','src/letterboxd-diary-identity.js'])vm.runInContext(fs.readFileSync(file,'utf8'),ctx);
vm.runInContext(scopedImports('src/domain/letterboxd-attach-root.js','LetterboxdAttachRoot','const {agreementNorm}=LetterboxdRatedAdmission;\nconst {normalizeFilmUrl}=LetterboxdLidOnlyDigest;'),ctx);
vm.runInContext(scopedImports('src/claim-ledger-veto.js','ClaimLedgerVeto','const {failed,one}=FilmPersonAuthority;\nconst {HISTORICAL_INFERRED_RULE}=IdentityEvidenceVocabulary;'),ctx);
vm.runInContext(scopedImports('src/film-admission-unified.js','FilmAdmissionUnified','const {assertWritable,database,failed,many,one,readAuthority}=FilmPersonAuthority;\nconst {fenced}=CanonicalMutations;\nconst {RETRY_POLICY,digestOf,markFailedAttempt,reserveKeyedReceipts}=CanonicalReceipts;\nconst {OPERATION_KEY_ROUNDS,filmWitnessSpecs,keyedRequestIdOf,ownedAttemptCondition,reconcileOperationKey,runOperationKey}=ReceiptOperationKey;\nconst {FILM_ADMISSION_OPERATION,RATED_ADMISSION_ORIGIN}=CanonicalRatedAdmission;\nconst {admissionClosedError,admissionRoute,authorityAssertion,d1BatchCondition,readAdmissionAuthority}=LetterboxdAdmissionAuthority;\nconst {admissionOperationKey}=LetterboxdAdmissionD1;\nconst {hasLidAdmissionTable,placeIndex}=CanonicalFilmAdmission;\nconst {planFilmSearchIndexUnit}=FilmSearchIndexUnit;\nconst {PAGE_CHECK_ROUTES,evidenceInsertStatement,evidenceKeyOf,evidencePropositionCondition,evidencePropositionRecorded,identityEvidenceStatus,initialSliceShape}=IdentityEvidence;\nconst {claimLedgerEligibleProofGuard,claimLedgerGuard,claimLedgerGuardStatement,readClaimLedgerDecision}=ClaimLedgerVeto;\nconst presentedFilmPolicy=()=>false;'),ctx);
vm.runInContext(scopedImports('src/letterboxd-rated-archive-unified.js','LetterboxdRatedArchiveUnified','const {pageEvidence}=LetterboxdIdentity;\nconst {identityEvidenceStatus,planIdentityEvidence,readEvidence}=IdentityEvidence;\nconst {tmdbCheckState}=LetterboxdRatedAdmission;\nconst {attachRoot}=LetterboxdAttachRoot;\nconst {admitUnified}=FilmAdmissionUnified;\n'),ctx);
vm.runInContext(scoped('src/letterboxd-admission-documents.js','LetterboxdAdmissionDocuments'),ctx);
vm.runInContext("globalThis.derivedViewIndex=async env=>RatingsD1.overlayView(env,{});globalThis.viewIndexD1Version=async env=>'d1:r'+(await RatingsD1.readRatingsAuthority(env?.DB??null,env)).generation;",ctx);
const Facts=vm.runInContext('LetterboxdFacts',ctx),Identity=vm.runInContext('LetterboxdDiaryIdentity',ctx),D1=vm.runInContext('LetterboxdAdmissionD1',ctx);
const ADMISSIONS='letterboxd/admissions/verified-films.json';
const world=file=>({DB:d1Standin(file),BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:'fixture-token'});
const seed=(env,lid,rating=4)=>Facts.applyDiaryEvidence(env,[{lid,watchedDate:'2026-11-15',rating,ratingState:'rated',sourceRef:'diary:viewing:1'}]);
const opts=extra=>({clock:()=>NOW,remaining:()=>120000,fetchImpl,...extra});
const admissionRows=file=>rows(file,'SELECT film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,verified_at,request_id FROM film_rated_admission ORDER BY film_id');
const receipts=(file,prefix=null)=>rows(file,prefix?"SELECT request_id,state,operation_key FROM canonical_write_receipt WHERE operation_key LIKE '"+prefix+"%' ORDER BY created_at,request_id":"SELECT request_id,state,operation_key FROM canonical_write_receipt WHERE operation='film_admission' ORDER BY created_at,request_id");
const evidence=file=>rows(file,'SELECT subject_value,object_value,route,method,source_root,request_id,film_id FROM film_identity_evidence ORDER BY seq');
const reset=()=>{for(const db of dbFiles)sqlite(db,CLEAR_ADMISSION_DOCS_SQL);r2.clear();etags.clear();site.clear();movies.clear();calls.length=0;puts.length=0;};

// ===== A. at r2 the delivered legacy path is unchanged: the R2 receipt entry, the legacy receipt, no evidence row, no operation key =====
{
 reset();
 const file=fresh('r2'),env=world(file);
 await seed(env,'vMEO');add('vMEO','fixture-alpha-2023','900001','Fixture Alpha',2023);
 const out=await Identity.resolve(env,[{lid:'vMEO',slug:'fixture-alpha-2023'}],opts({route:'ratings_diary'}));
 assert.equal(out.outcomes.get('vMEO').class,'settled',JSON.stringify([...out.outcomes]));
 assert.ok(r2.get(ADMISSIONS)?.films?.tmdb_900001,'the R2 receipt entry is written');
 const [row]=admissionRows(file);
 assert.deepEqual([row.film_id,row.source_code,row.receipt_key],['film:tmdb:900001','vMEO',ADMISSIONS],'the legacy row names the R2 object as its receipt');
 assert.equal(evidence(file).length,0,'the legacy path writes no evidence row');
 assert.ok(receipts(file).every(item=>item.operation_key===null),'and no keyed receipt');
 assert.equal(receipts(file).length,1);
}

// ===== B. at d1: the coordinator admits with NO R2 write; the evidence row carries the caller's route; the link proceeds =====
const file=fresh('d1'),env=world(file);
{
 reset();
 await seed(env,'vMEO');add('vMEO','fixture-alpha-2023','900001','Fixture Alpha',2023);
 const out=await Identity.resolve(env,[{lid:'vMEO',slug:'fixture-alpha-2023'}],opts({route:'ratings_diary'}));
 const outcome=out.outcomes.get('vMEO');
 assert.deepEqual([outcome.class,outcome.reason,outcome.checked],['settled','verified',true],JSON.stringify([...out.outcomes]));
 assert.equal(JSON.stringify(out.labels.get('vMEO')),JSON.stringify({title:'Fixture Alpha',year:2023,tmdb:'900001'}),'the label of the verified id');
 assert.equal(r2.has(ADMISSIONS),false,'no R2 admissions object at d1');assert.equal(puts.includes(ADMISSIONS),false);
 const [row]=admissionRows(file);
 assert.deepEqual([row.film_id,row.tmdb,row.source_code,row.title,row.year,row.receipt_key],['film:tmdb:900001','900001','vMEO','Fixture Alpha',2023,'d1']);
 assert.deepEqual(receipts(file).map(item=>[item.state,item.operation_key]),[['applied','admission:lid:vMEO']],'one keyed receipt under the single key');
 assert.equal(receipts(file)[0].request_id,row.request_id);
 const ev=evidence(file);
 assert.equal(ev.length,1);
 assert.deepEqual([ev[0].subject_value,ev[0].object_value,ev[0].route,ev[0].method,ev[0].film_id,ev[0].request_id],['vMEO','900001','ratings_diary','page_check','film:tmdb:900001',row.request_id],'the evidence row of THIS page check, in the admission batch');
 // the pending entry was handed off, not left as a link intent
 const stored=await Facts.readDiaryIdentity(env);
 assert.ok(!stored.films.vMEO||stored.films.vMEO.reason!=='linking','no link intent is left behind');

 // ---- the SECOND caller (the Watchlist admission step) finds it settled: it writes nothing and fetches nothing ----
 calls.length=0;
 const before=JSON.stringify([admissionRows(file),receipts(file)]);
 const again=await Identity.resolve(env,[{lid:'vMEO',slug:'fixture-alpha-2023'}],opts({route:'watchlist_admission'}));
 assert.equal(again.outcomes.get('vMEO').class,'settled');
 assert.equal(JSON.stringify([admissionRows(file),receipts(file)]),before,'no second admission or receipt');
 // This admission records no Letterboxd claim on the Film, so after the Stage A flip the second caller reads the page again and records its own route's evidence.
 assert.deepEqual(evidence(file).map(item=>item.route),['ratings_diary','watchlist_admission']);
}

// ===== C. the Watchlist caller on its own id: the evidence row carries the WATCHLIST route; one key per lid =====
{
 reset();
 await seed(env,'Wl1');add('Wl1','fixture-beta-2021','900002','Fixture Beta',2021);
 const out=await Identity.resolve(env,[{lid:'Wl1',slug:'fixture-beta-2021'}],opts({route:'watchlist_admission'}));
 assert.equal(out.outcomes.get('Wl1').class,'settled',JSON.stringify([...out.outcomes]));
 const ev=evidence(file).find(item=>item.subject_value==='Wl1');
 assert.deepEqual([ev.route,ev.method,ev.object_value],['watchlist_admission','page_check','900002']);
 assert.deepEqual(receipts(file).filter(item=>item.operation_key==='admission:lid:Wl1').map(item=>item.state),['applied']);
 assert.equal(puts.includes(ADMISSIONS),false,'no R2 admissions object at d1');
}

// ===== D. typed conflicts: a definite pending reason, no admission, no link, no evidence row =====
{
 reset();
 // another short code for a movie that is admitted already (vMEO holds 900001)
 await seed(env,'oth1');add('oth1','fixture-alpha-2023','900001','Fixture Alpha',2023);
 const before=JSON.stringify([admissionRows(file),receipts(file),evidence(file)]);
 const out=await Identity.resolve(env,[{lid:'oth1',slug:'fixture-alpha-2023'}],opts({route:'ratings_diary'}));
 const outcome=out.outcomes.get('oth1');
 assert.deepEqual([outcome.class,outcome.reason,outcome.attempts],['definite','other_code',1],JSON.stringify([...out.outcomes]));
 assert.equal((await Facts.diaryLinks(env,['oth1'])).get('oth1').tmdb,null,'no link');
 assert.equal(JSON.stringify([admissionRows(file),receipts(file),evidence(file)]),before,'no admission, receipt or evidence row');
 // a code held by another Film: `Wl1` is admitted for 900002; a page now names another movie for the same code
 await seed(env,'cod1');add('cod1','fixture-gamma-2020','900003','Fixture Gamma',2020);
 const first=await D1.admitVerifiedFilm(env,{kind:'lid',lid:'cod1',receipt:{tmdb:'900004',archiveSha256:'a'.repeat(64),title:'Fixture Delta',year:2019},now:()=>new Date(NOW).toISOString()});
 assert.equal(first.outcome,'admitted');
 const held=JSON.stringify([admissionRows(file),evidence(file)]);
 const out2=await Identity.resolve(env,[{lid:'cod1',slug:'fixture-gamma-2020'}],opts({route:'ratings_diary'}));
 assert.deepEqual([out2.outcomes.get('cod1').class,out2.outcomes.get('cod1').reason],['definite','admission_conflict'],JSON.stringify([...out2.outcomes]));
 assert.equal((await Facts.diaryLinks(env,['cod1'])).get('cod1').tmdb,null,'no link');
 assert.equal(JSON.stringify([admissionRows(file),evidence(file)]),held,'the conflict wrote no admission and no evidence row');
}

// ===== F. ADR 0258: the inferred baseline import is retired. The HTTP prefix writes nothing; an inferred item is refused before an intent. =====
{
 reset();
 const body={origin:{archiveSha256:'c'.repeat(64),generatedAt:'2026-11-20T10:00:00.000Z',generatedAtSource:'archive_name'},chunk:0,items:[{lid:'Bz1',facts:{watched:true},tmdb:'700001',identity:'inferred',admit:{title:'Baseline',year:1999}}]};
 const before=JSON.stringify([...r2.entries()]);
 await assert.rejects(()=>Facts.commitBaselineChunk(env,body),error=>error.code==='invalid_request');
 assert.equal(JSON.stringify([...r2.entries()]),before);
}

// ===== G. the source changed between two attempts: the `linking` intent names A, the page now names B: `source_changed`, no admission, no link =====
{
 reset();
 await seed(env,'chg1');
 const intent={reason:'linking',class:'intent',slug:'fixture-eps-2022',tmdb:'900050',attempts:0,streak:0,queuedAt:new Date(NOW-3600000).toISOString(),lastAttemptAt:new Date(NOW-3000000).toISOString(),nextAttemptAt:new Date(NOW-1000).toISOString(),route:'ratings_diary'};
 await Facts.updateDiaryIdentity(env,{set:{chg1:intent},expect:{chg1:null}});
 add('chg1','fixture-eps-2022','900051','Fixture Eps',2022);
 const before=JSON.stringify([admissionRows(file),evidence(file)]);
 const out=await Identity.resolve(env,[{lid:'chg1',slug:'fixture-eps-2022'}],opts({route:'ratings_diary'}));
 const outcome=out.outcomes.get('chg1');
 assert.deepEqual([outcome.class,outcome.reason,outcome.attempts],['definite','source_changed',1],JSON.stringify([...out.outcomes]));
 assert.equal(JSON.stringify([admissionRows(file),evidence(file)]),before,'no admission and no evidence row');
 assert.equal((await Facts.diaryLinks(env,['chg1'])).get('chg1').tmdb,null,'no link');
 // the same movie again is no change: the repaired intent proceeds to the admission
 await seed(env,'chg2');
 await Facts.updateDiaryIdentity(env,{set:{chg2:{...intent,tmdb:'900052',slug:'fixture-zeta-2023'}},expect:{chg2:null}});
 add('chg2','fixture-zeta-2023','900052','Fixture Zeta',2023);
 const again=await Identity.resolve(env,[{lid:'chg2',slug:'fixture-zeta-2023'}],opts({route:'ratings_diary'}));
 assert.equal(again.outcomes.get('chg2').class,'settled',JSON.stringify([...again.outcomes]));
 assert.ok(admissionRows(file).some(item=>item.source_code==='chg2'&&item.tmdb==='900052'),'the same movie as the intent is admitted');
}

// ===== H. review of PR #1018: the durable intent, reconcile BEFORE the fetch, proven evidence and the history fence, through the real Diary and Watchlist caller =====
{
 const entryOf=(tmdb,extra={})=>({reason:'linking',class:'intent',slug:'fixture-h-'+tmdb,tmdb,attempts:0,streak:0,queuedAt:new Date(NOW-3600000).toISOString(),lastAttemptAt:new Date(NOW-3000000).toISOString(),nextAttemptAt:new Date(NOW-1000).toISOString(),route:'ratings_diary',...extra});
 const putIntent=async(lid,tmdb,extra)=>Facts.updateDiaryIdentity(env,{set:{[lid]:entryOf(tmdb,extra)},expect:{[lid]:null}});
 const pendingReceipt=(lid,id,future)=>sqlite(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,settled_at,operation_key) VALUES ('"+id+"','film_admission','rated_admission_retention','film','film:tmdb:900060','"+'7'.repeat(64)+"',0,2,'pending',1,'"+new Date(NOW+(future?3600000:-3600000)).toISOString()+"','"+STAMP+"','"+STAMP+"',NULL,'admission:lid:"+lid+"')");
 const entry=async lid=>(await Facts.readDiaryIdentity(env)).films[lid]||null;
 const resolve1=(lid,slug,route='ratings_diary')=>Identity.resolve(env,[{lid,slug}],opts({route}));
 const intentOf8=e=>e?(e.reason==='linking'?e.tmdb:e.intent?.tmdb):null;
 const boxdCalls=()=>calls.filter(url=>url.includes('boxd.it')||url.includes('api.themoviedb.org')).length;

 // (1) a LIVE attempt of A under the key, the page now names B: the id waits WITHOUT a fetch and the durable intent A survives
 reset();
 await seed(env,'hw1');await putIntent('hw1','900060');add('hw1','fixture-h-900060','900061','Fixture HB',2020);pendingReceipt('hw1','live-A',true);
 const waited=await resolve1('hw1','fixture-h-900060');
 assert.deepEqual([waited.outcomes.get('hw1').class,waited.outcomes.get('hw1').reason],['not_now','in_flight'],JSON.stringify([...waited.outcomes]));
 assert.equal(boxdCalls(),0,'reconcile first: a live attempt means no fetch');
 const kept=await entry('hw1');
 assert.equal(kept.reason,'linking');assert.equal(kept.tmdb,'900060','the intended movie is untouched by the wait');

 // (2) the attempt of A EXPIRED (a crash): it is abandoned first, then the real check names B: source_changed, never an admission of B
 reset();
 await seed(env,'hw2');await putIntent('hw2','900060');add('hw2','fixture-h-900060','900062','Fixture HC',2021);pendingReceipt('hw2','stale-A',false);
 const changed=await resolve1('hw2','fixture-h-900060');
 assert.deepEqual([changed.outcomes.get('hw2').class,changed.outcomes.get('hw2').reason],['definite','source_changed'],JSON.stringify([...changed.outcomes]));
 assert.equal(rows(file,"SELECT state FROM canonical_write_receipt WHERE request_id='stale-A'")[0].state,'abandoned','the old attempt was settled before the check was believed');
 assert.equal(admissionRows(file).some(item=>item.source_code==='hw2'),false,'B is never admitted over an intent for A');

 // (3) an APPLIED attempt of A proves the work: the item finishes from the intent WITHOUT a fetch and without fresh evidence, even though the page now names B
 reset();
 await seed(env,'hw3');
 const admitted=await D1.admitVerifiedFilm(env,{kind:'lid',lid:'hw3',receipt:{tmdb:'900063',archiveSha256:'a'.repeat(64),title:'Fixture HD',year:2019},evidence:{subject:{kind:'letterboxd_lid',value:'hw3'},relation:'same_work',object:{kind:'tmdb_movie',value:'900063'},polarity:'asserts',route:'watchlist_admission',method:'page_check',sourceRoot:'c'.repeat(64),sourceRef:'diary:hw3',observedAt:new Date(NOW).toISOString()},now:()=>new Date(NOW).toISOString()});
 assert.equal(admitted.outcome,'admitted');
 await putIntent('hw3','900063');add('hw3','fixture-h-900063','900064','Fixture HE',2018);
 calls.length=0;
 const evAfterSetup=evidence(file).length;
 const settled=await resolve1('hw3','fixture-h-900063','watchlist_admission');
 assert.deepEqual([settled.outcomes.get('hw3').class,settled.outcomes.get('hw3').reason],['settled','verified'],JSON.stringify([...settled.outcomes]));
 assert.equal(boxdCalls(),0,'no fetch: the applied attempt proves the work');
 assert.notEqual((await Facts.diaryLinks(env,['hw3'])).get('hw3').tmdb,'900064','never linked to the movie the page names now');
 assert.equal(admissionRows(file).some(item=>item.tmdb==='900064'),false,'nor admitted');
 assert.equal(evidence(file).length,evAfterSetup,'a recovery that made no check writes no evidence');

 // (3b) the intent OWES its evidence (a NEW genuine check of an admitted pair whose invocation died before its evidence was written): the admission is applied and matches the intent, but the item is NOT settled
 // from the intent: a real check is due, and it records the evidence. The obligation is a flag set before the first effect; the evidence ledger is never read to decide it (ADR 0213 decision 8)
 reset();
 await seed(env,'hw3b');
 assert.equal((await D1.admitVerifiedFilm(env,{kind:'lid',lid:'hw3b',receipt:{tmdb:'900071',archiveSha256:'a'.repeat(64),title:'Fixture HK',year:2012},now:()=>new Date(NOW).toISOString()})).outcome,'admitted');
 await putIntent('hw3b','900071',{evidenceDue:true});add('hw3b','fixture-h-900071','900071','Fixture HK',2012);
 calls.length=0;
 const due=await resolve1('hw3b','fixture-h-900071','watchlist_admission');
 assert.equal(due.outcomes.get('hw3b').class,'settled',JSON.stringify([...due.outcomes]));
 assert.ok(boxdCalls()>0,'the obligation is not provably fulfilled: the source is really reacquired');
 assert.deepEqual(evidence(file).filter(item=>item.subject_value==='hw3b').map(item=>item.route),['watchlist_admission'],'and the evidence of that check is recorded');
 // the same intent, the real check now names ANOTHER movie: source_changed, never a link
 reset();
 await seed(env,'hw3c');
 assert.equal((await D1.admitVerifiedFilm(env,{kind:'lid',lid:'hw3c',receipt:{tmdb:'900072',archiveSha256:'a'.repeat(64),title:'Fixture HL',year:2011},now:()=>new Date(NOW).toISOString()})).outcome,'admitted');
 await putIntent('hw3c','900072',{evidenceDue:true});add('hw3c','fixture-h-900072','900073','Fixture HM',2010);
 const changed3c=await resolve1('hw3c','fixture-h-900072','watchlist_admission');
 assert.deepEqual([changed3c.outcomes.get('hw3c').class,changed3c.outcomes.get('hw3c').reason],['definite','source_changed'],JSON.stringify([...changed3c.outcomes]));

 // (4) a genuine SECOND check of an admitted pair is recorded through the keyed evidence-only operation
 reset();
 await seed(env,'hw4');
 const first=await D1.admitVerifiedFilm(env,{kind:'lid',lid:'hw4',receipt:{tmdb:'900065',archiveSha256:'a'.repeat(64),title:'Fixture HF',year:2017},now:()=>new Date(NOW).toISOString()});
 assert.equal(first.outcome,'admitted');
 add('hw4','fixture-h-900065','900065','Fixture HF',2017);
 const second=await resolve1('hw4','fixture-h-900065','watchlist_admission');
 assert.equal(second.outcomes.get('hw4').class,'settled',JSON.stringify([...second.outcomes]));
 const ev4=evidence(file).filter(item=>item.subject_value==='hw4');
 assert.deepEqual(ev4.map(item=>item.route),['watchlist_admission'],'the genuine second check is one evidence row');
 const keyed=receipts(file,'evidence:');
 assert.ok(keyed.some(item=>item.state==='applied'&&item.operation_key==='evidence:'+rows(file,"SELECT evidence_key FROM film_identity_evidence WHERE subject_value='hw4'")[0].evidence_key),'under its own key evidence:<evidence_key>');

 // (5) an evidence write that FAILS is never reported as success: the id is not linked, the intent keeps the evidence to record, and the next step records it WITHOUT a fetch and then links
 reset();
 await seed(env,'hw5');
 const a5=await D1.admitVerifiedFilm(env,{kind:'lid',lid:'hw5',receipt:{tmdb:'900066',archiveSha256:'a'.repeat(64),title:'Fixture HG',year:2016},now:()=>new Date(NOW).toISOString()});
 assert.equal(a5.outcome,'admitted');
 add('hw5','fixture-h-900066','900066','Fixture HG',2016);
 const realDb=env.DB;let failing=true;
 const lossy={...env,DB:{prepare:sql=>realDb.prepare(sql),batch:async statements=>{if(failing&&statements.some(item=>/INSERT INTO film_identity_evidence/.test(item.text||'')))throw new Error('D1_ERROR: evidence batch lost');return realDb.batch(statements);}}};
 const failed=await Identity.resolve(lossy,[{lid:'hw5',slug:'fixture-h-900066'}],opts({route:'ratings_diary'}));
 assert.deepEqual([failed.outcomes.get('hw5').class,failed.outcomes.get('hw5').reason],['not_now','evidence_unrecorded'],JSON.stringify([...failed.outcomes]));
 assert.equal((await Facts.diaryLinks(env,['hw5'])).get('hw5').tmdb,null,'not linked: the check is not proven recorded');
 const kept5=await entry('hw5');
 assert.equal(kept5.reason,'linking');assert.ok(kept5.pendingEvidence&&kept5.pendingEvidence.route==='ratings_diary','the evidence is kept for a recoverable retry');
 failing=false;calls.length=0;
 const healed=await Identity.resolve(env,[{lid:'hw5',slug:'fixture-h-900066'}],opts({route:'ratings_diary'}));
 assert.equal(healed.outcomes.get('hw5').class,'settled',JSON.stringify([...healed.outcomes]));
 assert.equal(boxdCalls(),0,'recorded from the kept evidence, without a fetch');
 assert.equal(evidence(file).filter(item=>item.subject_value==='hw5').length,1,'the evidence of the genuine check is no longer lost');

 // (6) a TERMINAL outcome is fenced by the operation history IN the same D1 batch that writes the entry: another attempt appears under the key meanwhile, the write is refused, the attempt replans
 reset();
 await seed(env,'hw6');await putIntent('hw6','900060');add('hw6','fixture-h-900060','900067','Fixture HH',2015);
 let injected=0;
 const racing={...env,DB:d1Standin(file,{onBatch:async statements=>{
  if(!injected&&statements.some(item=>DIARY_WRITE.test(item.text||''))&&statements.some(item=>/operation_key/.test(item.text||'')&&/admission:lid:hw6/.test(item.text||''))){
   injected++;pendingReceipt('hw6','late-A',false);
  }
 }})};
 const fenced=await Identity.resolve(racing,[{lid:'hw6',slug:'fixture-h-900060'}],opts({route:'ratings_diary'}));
 assert.equal(injected,1,'the history moved between the plan and the terminal write');
 assert.deepEqual([fenced.outcomes.get('hw6').class,fenced.outcomes.get('hw6').reason],['definite','source_changed'],JSON.stringify([...fenced.outcomes]));
 assert.equal(rows(file,"SELECT state FROM canonical_write_receipt WHERE request_id='late-A'")[0].state,'abandoned','the replan settled the newcomer before answering again');

 // (6b) an answer that COSTS an attempt (a 404) is fenced by the history like any terminal write: another attempt appears under the key before the entry is written -> refused, replanned, charged ONCE, one fetch
 reset();
 await seed(env,'hw6b');
 let injected6=0;
 const racing6={...env,DB:d1Standin(file,{onBatch:async statements=>{
  if(!injected6&&statements.some(item=>DIARY_WRITE.test(item.text||''))&&statements.some(item=>/operation_key/.test(item.text||'')&&/admission:lid:hw6b/.test(item.text||''))){injected6++;pendingReceipt('hw6b','late-6b',false);}
 }})};
 const charged=await Identity.resolve(racing6,[{lid:'hw6b',slug:'fixture-h-gone'}],opts({route:'ratings_diary'}));
 assert.equal(injected6,1,'the history moved between the plan and the charged write');
 assert.deepEqual([charged.outcomes.get('hw6b').class,charged.outcomes.get('hw6b').reason,charged.outcomes.get('hw6b').attempts],['gone','not_found',1],JSON.stringify([...charged.outcomes]));
 assert.equal(boxdCalls(),1,'the replan reused the answer: ONE source request');
 assert.equal(rows(file,"SELECT state FROM canonical_write_receipt WHERE request_id='late-6b'")[0].state,'abandoned');

 // (6c) a TRUSTED BRIDGE for the id names ANOTHER movie than its unresolved intent: the bridge shortcut (which performs no check) must neither replace the intent nor link: the coordinator settles it
 reset();
 await seed(env,'hw6c');await putIntent('hw6c','900080');add('hw6c','fixture-h-900080','900080','Fixture HN',2009);
 sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:900081',1,'tmdb:900081','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:900081','tmdb','900081',1,0),('film:tmdb:900081','letterboxd','hw6c',1,0)");
 const bridged=await resolve1('hw6c','fixture-h-900080');
 // AIR-1039: after the Stage A flip one Film holding both trusted claims IS the link, so the claimed movie settles the entry even over an unresolved intent for another movie; neither is admitted by it.
 assert.deepEqual([bridged.outcomes.get('hw6c').class,bridged.outcomes.get('hw6c').reason],['settled','linked'],JSON.stringify([...bridged.outcomes]));
 assert.equal((await Facts.diaryLinks(env,['hw6c'])).get('hw6c').tmdb,'900081');
 assert.equal(admissionRows(file).some(item=>item.source_code==='hw6c'),false,'nothing admitted');

 // (6d) the CRASH GAP: an admission of A from ANOTHER route exists; a genuine check of A writes its intent and the process dies before the evidence write. The intent was written with its evidence obligation, so
 // the restart is NOT settled from the intent: it reacquires the source for real and records the evidence
 reset();
 await seed(env,'hw6d');
 assert.equal((await D1.admitVerifiedFilm(env,{kind:'lid',lid:'hw6d',receipt:{tmdb:'900082',archiveSha256:'a'.repeat(64),title:'Fixture HO',year:2008},now:()=>new Date(NOW).toISOString()})).outcome,'admitted');
 add('hw6d','fixture-h-900082','900082','Fixture HO',2008);
 let dead=false;
 const dying={...env,DB:d1Standin(file,{onBatch:async statements=>{
  const text=statements.map(item=>item.text||'').join('\n');
  // the process dies when the evidence-only operation starts (the first write after the intent) and nothing after it commits
  if(dead||(/canonical_write_receipt/.test(text)&&/evidence:/.test(text))){dead=true;throw new Error('D1_ERROR: process died');}
 }})};
 await Identity.resolve(dying,[{lid:'hw6d',slug:'fixture-h-900082'}],opts({route:'watchlist_admission'}));
 assert.equal(evidence(file).filter(item=>item.subject_value==='hw6d').length,0,'the process died before the evidence write');
 const owed=await entry('hw6d');
 assert.equal(owed.reason,'linking');assert.equal(owed.evidenceDue,true,'the obligation was durable before the first effect');
 calls.length=0;
 // a restart after the dead step's check reservation has expired
 const restarted=await Identity.resolve(env,[{lid:'hw6d',slug:'fixture-h-900082'}],opts({route:'watchlist_admission',clock:()=>NOW+6*60000}));
 assert.equal(restarted.outcomes.get('hw6d').class,'settled',JSON.stringify([...restarted.outcomes]));
 assert.ok(boxdCalls()>0,'not settled from the intent alone: the source is really reacquired');
 assert.deepEqual(evidence(file).filter(item=>item.subject_value==='hw6d').map(item=>item.route),['watchlist_admission'],'and the evidence of the genuine check is recorded');

 // (7) a TRANSPORT stop (403) after the reconcile never discards the intent: the entry keeps `intent` A, and the next check that names B is still `source_changed`
 reset();
 await seed(env,'hw7');await putIntent('hw7','900060');add('hw7','fixture-h-900060','900068','Fixture HI',2014);site.get('hw7').status=403;
 const stop7=await resolve1('hw7','fixture-h-900060');
 assert.deepEqual([stop7.outcomes.get('hw7').class,stop7.outcomes.get('hw7').reason],['transport','forbidden'],JSON.stringify([...stop7.outcomes]));
 const after7=await entry('hw7');
 assert.equal(after7.intent?.tmdb,'900060','the transport stop kept the intended movie');
 delete site.get('hw7').status;
 await Facts.updateDiaryIdentity(env,{set:{hw7:{...after7,nextAttemptAt:new Date(NOW-1000).toISOString()}},expect:{hw7:JSON.stringify(after7)}});
 const again7=await resolve1('hw7','fixture-h-900060');
 assert.deepEqual([again7.outcomes.get('hw7').class,again7.outcomes.get('hw7').reason],['definite','source_changed'],JSON.stringify([...again7.outcomes]));

 // (8) a crash right after the check, before anything settles: the entry still names A (the intent is never replaced by the movie of an unsettled check)
 reset();
 await seed(env,'hw8');await putIntent('hw8','900060');add('hw8','fixture-h-900060','900069','Fixture HJ',2013);
 let thrown=0;
 const crashing={...env,DB:d1Standin(file,{onBatch:async statements=>{
  if(!thrown&&statements.some(item=>DIARY_WRITE.test(item.text||''))&&statements.some(item=>/operation_key/.test(item.text||'')&&/admission:lid:hw8/.test(item.text||''))){thrown++;throw new Error('D1_ERROR: process lost');}
 }})};
 await Identity.resolve(crashing,[{lid:'hw8',slug:'fixture-h-900060'}],opts({route:'ratings_diary'}));
 assert.equal(thrown,1);
 const after8=await entry('hw8');
 assert.equal(intentOf8(after8),'900060','the durable intent is still A, never B');
}

// ===== W. the Watchlist admission step (`letterboxd-sync-admission.js`, the real ledger of the Watchlist repository) over the real Diary check, at d1 =====
{
 reset();
 const publish=async(list,id,at)=>{const r=await WatchlistD1.publishSnapshot(env,list,{scanId:id,observedAt:at,runId:'r-'+id,slotKey:'k'},{now:Date.parse(at)});assert.equal(r.ok,true,JSON.stringify(r));return r;};
 const ledger=()=>Object.fromEntries(rows(file,'SELECT lid,state,attempts,last_reason,resolved_by FROM watchlist_admission_pending').map(r=>[r.lid,r]));
 const GUARD='INSERT INTO watchlist_cas (id, ok) SELECT 1, 1 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
 const identityBridge={MAX_ATTEMPTS:Identity.MAX_ATTEMPTS,resolve:(e,items,o)=>Identity.resolve(e,items,{...o,fetchImpl}),diaryLinks:(e,lids)=>Facts.diaryLinks(e,lids)};
 const stepCtx=(now)=>({env,epoch:1,now:()=>now,deadline:now+600000});
 const wnow=Date.now();
 await seed(env,'Wa1');await seed(env,'Wa2');
 add('Wa1','fixture-w-2001','900090','Fixture WA',2001);add('Wa2','fixture-w-2002','900091','Fixture WB',2002);
 // Wa2's code is held by another Film already
 assert.equal((await D1.admitVerifiedFilm(env,{kind:'lid',lid:'Wa2',receipt:{tmdb:'900099',archiveSha256:'a'.repeat(64),title:'Other WB',year:1999},now:()=>new Date(NOW).toISOString()})).outcome,'admitted');
 const film=(id,slug,year)=>({id,title:'T'+id,year,url:'https://letterboxd.com/film/'+slug+'/'});
 await publish([film('Wa1','fixture-w-2001',2001),film('Wa2','fixture-w-2002',2002)],'sw','2026-11-25T11:00:00.000Z');
 const step=admissionStep({repository:WatchlistD1,identity:identityBridge,epochGuard:()=>[GUARD,[]]});
 const out=await step(stepCtx(wnow),{limit:3,now:wnow});
 assert.equal(out.resolved,1,JSON.stringify(out));
 const rowsNow=ledger();
 assert.deepEqual([rowsNow.Wa1.state,rowsNow.Wa2.state,rowsNow.Wa2.last_reason,rowsNow.Wa2.attempts],['resolved','pending','admission_conflict',1],JSON.stringify(rowsNow));
 const evw=evidence(file).filter(item=>item.subject_value==='Wa1');
 assert.deepEqual(evw.map(item=>item.route),['watchlist_admission'],'the Watchlist caller\'s own route is on the evidence row');
 assert.equal(puts.includes(ADMISSIONS),false,'no R2 admissions object at d1');
 assert.equal(evidence(file).filter(item=>item.subject_value==='Wa2').length,0,'the conflict wrote no evidence');
}

// ===== W2. between the Diary write and the ledger settlement: a competing attempt reserves under the key -> the ledger refuses its settlement (the row keeps its token and is read again) =====
{
 reset();
 const GUARD='INSERT INTO watchlist_cas (id, ok) SELECT 1, 1 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
 // the shared Diary check document still holds the entries of the earlier scenarios; this one needs a queue that holds only its own id, whatever the sort order of the runtime
 sqlite(file,CLEAR_DIARY_IDENTITY_SQL);
 await seed(env,'Wb1');
 const film={id:'Wb1',title:'TWb1',year:2003,url:'https://letterboxd.com/film/fixture-wb-2003/'};
 const r=await WatchlistD1.publishSnapshot(env,[film],{scanId:'sw2',observedAt:'2026-11-25T11:30:00.000Z',runId:'r-sw2',slotKey:'k'},{now:Date.parse('2026-11-25T11:30:00.000Z')});
 assert.equal(r.ok,true,JSON.stringify(r));
 let competed=0;
 const settling={...env,DB:d1Standin(file,{onBatch:async statements=>{
  if(!competed&&statements.some(item=>/UPDATE watchlist_admission_pending/.test(item.text||''))){
   competed++;
   sqlite(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,settled_at,operation_key) VALUES ('late-wb','film_admission','rated_admission_retention','film','film:tmdb:900095','"+'7'.repeat(64)+"',0,2,'pending',1,'"+new Date(Date.now()-3600000).toISOString()+"','"+STAMP+"','"+STAMP+"',NULL,'admission:lid:Wb1')");
  }
 }})};
 const bridge={MAX_ATTEMPTS:Identity.MAX_ATTEMPTS,resolve:(e,items,o)=>Identity.resolve(e,items,{...o,fetchImpl}),diaryLinks:(e,lids)=>Facts.diaryLinks(e,lids)};
 const wnow=Date.now();
 const out=await admissionStep({repository:WatchlistD1,identity:bridge,epochGuard:()=>[GUARD,[]]})({env:settling,epoch:1,now:()=>wnow,deadline:wnow+600000},{limit:3,now:wnow});
 const ledgerRow=rows(file,"SELECT state,attempts,last_reason FROM watchlist_admission_pending WHERE lid='Wb1'")[0];
 assert.equal(competed,1,'a competing attempt appeared between the Diary write and the ledger settlement');
 assert.equal(out.counts.rowChanged>=1,true,JSON.stringify(out.counts));
 assert.deepEqual([ledgerRow.state,ledgerRow.attempts],['pending',0],'the ledger refused the settlement: the row is unchanged and is read again');
}

// ===== P1-3 (PR #1018 review): every R2 write of the moved families is preceded by a FRESH marker read; a write routed to R2 earlier is refused after a close or a flip, never switched to D1 =====
{
 reset();
 const SHAP='9'.repeat(64);
 const markerMover=(f,nth,toD1=false)=>{let reads=0,moved=false;return {moved:()=>moved,env:{DB:d1Standin(f,{onQuery:async text=>{
  if(!moved&&/FROM letterboxd_admission_authority/.test(text)&&++reads===nth){moved=true;sqlite(f,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1"+(toD1?";UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+STAMP+"'":''));}
 }}),BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:'fixture-token'}};};
 // These R2 write fences belong to the pre-flip document store, so their databases carry no recorded Stage C flip (a flipped C keeps the documents in rows).
 const unflippedC=f=>{sqlite(f,"DELETE FROM personal_stage WHERE stage='C'");return f;};
 // the inferred chunk intent (a chunk WITHOUT an admit item, which the closed check at the top does not cover): its R2 PUT is guarded too
 {
  const f=unflippedC(fresh('r2'));r2.clear();puts.length=0;
  // marker reads of this path: the replay read of the receipt (1), the route of the intent write (2), and the guard right before its PUT (3): the marker moves just before the guard
  const mover=markerMover(f,3);
  const response=await Facts.commitBaselineChunk(mover.env,{origin:{archiveSha256:SHAP,generatedAt:'2026-11-20T10:00:00.000Z',generatedAtSource:'archive_name'},chunk:7,items:[{lid:'lh1',facts:{watched:true},tmdb:'900190'}]}).catch(error=>error);
  assert.equal(mover.moved(),true);assert.equal(response.code,'admission_closed');
  assert.equal(puts.some(key=>key.includes('/chunks/7.')),false,'no R2 put of the chunk intent or receipt after the marker moved');
 }
}

// ===== PR #1018 review: the owned movie ids are read in keyset pages, complete however many Films are admitted (no 50,000 business cap) =====
{
 const f=fresh('d1'),big={DB:d1Standin(f)};
 const N=12003;
 sqlite(f,"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<"+N+") INSERT INTO film (id,contract_version,canonical_identity,updated_at) SELECT 'film:tmdb:'||(800000+i),1,'tmdb:'||(800000+i),'"+STAMP+"' FROM n;"
  +"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<"+N+") INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) SELECT 'film:tmdb:'||(800000+i),''||(800000+i),'bulk'||i,'"+'a'.repeat(64)+"','T',1999,'d1','tmdb_'||(800000+i),'"+STAMP+"','bulk-'||i,'"+STAMP+"' FROM n;");
 const all=await D1.admittedMovieIds(big);
 assert.equal(all.length,N,'every admitted movie id, across three pages');
 assert.equal(new Set(all).size,N);
 const without=await D1.admittedMovieIds(big,{exceptCode:'bulk7'});
 assert.equal(without.length,N-1);assert.equal(without.includes('800007'),false,'the admission of the excepted code is left out');
}

// ===== AIR-673 review: the Diary and the Watchlist ledger on a FRESH H1 lid-only admission (injected synthetic rules; the shipped rules stay empty), its recovery, and the current-ownership fence of both settlements =====
{
 const RULES={eligibleTypes:['video.movie'],idBlockMarker:'<section class="film-ids">'};
 const page=(lid,slug,title,year)=>'<html><head><link rel="canonical" href="https://letterboxd.com/film/'+slug+'/"><link rel="shortlink" href="https://boxd.it/'+lid+'"><meta property="og:type" content="video.movie"><meta property="og:title" content="'+title+' ('+year+')"><script type="application/ld+json">'+JSON.stringify({name:title,releasedEvent:[{startDate:String(year)}]})+'</script></head><body class="film"><section class="film-ids"></section></body></html>';
 const addPage=(lid,slug,title='Lid Only',year=1999)=>site.set(lid,{slug,html:page(lid,slug,title,year)});
 const entry=async lid=>(await Facts.readDiaryIdentity(env)).films[lid]||null;
 const lidRows=lid=>rows(file,"SELECT film_id FROM film_lid_admission WHERE lid='"+lid+"'");
 const diary=(e,lid,slug,extra={})=>Identity.resolve(e,[{lid,slug}],opts({route:'ratings_diary',lidOnlyRules:RULES,...extra}));
 const hooked=({onBatch})=>({DB:d1Standin(file,{onBatch:statements=>onBatch(statements.map(item=>item.text))}),BUCKET:bucket,TMDB_API_READ_ACCESS_TOKEN:'fixture-token'});

 // D1. A fresh H1 page through the Diary: admitted by the `lid_only` kind under the common key, ONE applied receipt, the entry cleared, the label `lidOnly`, no alias, the ownership assertion handed on.
 reset();
 await seed(env,'dq1');addPage('dq1','diary-lid-only-1999');
 const first=await diary(env,'dq1','diary-lid-only-1999');
 const o1=first.outcomes.get('dq1');
 assert.deepEqual([o1.class,o1.reason],['settled','lid_only'],JSON.stringify([...first.outcomes]));
 assert.equal(JSON.stringify(first.labels.get('dq1')),JSON.stringify({title:null,year:null,tmdb:null,lidOnly:true}));
 assert.ok(Array.isArray(o1.ownerGuard),'the Watchlist ledger receives the current-ownership assertion');
 assert.deepEqual(lidRows('dq1').map(r=>r.film_id),['film:lb:dq1']);
 assert.deepEqual(receipts(file,'admission:lid:dq1').map(r=>r.state),['applied'],'one applied receipt of its own');
 assert.equal((await Facts.diaryLinks(env,['dq1'])).get('dq1').tmdb,null);
 assert.equal(await entry('dq1'),null,'the intent is cleared with the outcome lid_only');

 // D2. Recovery: the admission applied, the entry (the durable intent) survived a crash. The next step settles it from the applied receipt, with the same single receipt and no second Film.
 const before=JSON.stringify([rows(file,'SELECT id FROM film ORDER BY id'),receipts(file,'admission:lid:dq1'),lidRows('dq1')]);
 await Facts.updateDiaryIdentity(env,{set:{dq1:{reason:'lid_only_intent',class:'intent',kind:'lid_only',tmdb:null,proofDigest:rows(file,"SELECT proof_digest FROM film_lid_admission WHERE lid='dq1'")[0].proof_digest,slug:'diary-lid-only-1999',attempts:0,streak:0,queuedAt:new Date(NOW).toISOString(),lastAttemptAt:new Date(NOW).toISOString(),nextAttemptAt:new Date(NOW).toISOString(),route:'ratings_diary'}},expect:{dq1:null}});
 assert.equal((await entry('dq1')).reason,'lid_only_intent');
 calls.length=0;
 const again=await diary(env,'dq1','diary-lid-only-1999');
 assert.deepEqual(calls,[],'lost-response recovery of the persisted LID intent makes NO source request');
 assert.deepEqual([again.outcomes.get('dq1').class,again.outcomes.get('dq1').reason],['settled','lid_only'],JSON.stringify([...again.outcomes]));
 assert.equal(await entry('dq1'),null,'the recovered intent is cleared');
 assert.equal(JSON.stringify([rows(file,'SELECT id FROM film ORDER BY id'),receipts(file,'admission:lid:dq1'),lidRows('dq1')]),before,'idempotent: nothing written twice');

 // D2b. A DIFFERENT durable digest with an existing applied receipt: the persisted intent names ANOTHER proof than the applied attempt. It is a changed source: never settled as this caller's replay, never silently a present result.
 reset();
 await seed(env,'dq6');addPage('dq6','diary-lid-only-1999');
 assert.equal((await diary(env,'dq6','diary-lid-only-1999')).outcomes.get('dq6').reason,'lid_only');
 const filmsAt6=JSON.stringify([rows(file,'SELECT id FROM film ORDER BY id'),receipts(file,'admission:lid:dq6'),lidRows('dq6')]);
 await Facts.updateDiaryIdentity(env,{set:{dq6:{reason:'lid_only_intent',class:'intent',kind:'lid_only',tmdb:null,proofDigest:'f'.repeat(64),slug:'diary-lid-only-1999',attempts:0,streak:0,queuedAt:new Date(NOW).toISOString(),lastAttemptAt:new Date(NOW).toISOString(),nextAttemptAt:new Date(NOW).toISOString(),route:'ratings_diary'}},expect:{dq6:null}});
 const mism=await diary(env,'dq6','diary-lid-only-1999');
 assert.notEqual(mism.outcomes.get('dq6').class,'settled',JSON.stringify([...mism.outcomes]));
 assert.equal(mism.labels.has('dq6'),false,'a mismatched intent is never reinterpreted as a present result');
 assert.equal((await entry('dq6')).reason,'source_changed');
 assert.equal(JSON.stringify([rows(file,'SELECT id FROM film ORDER BY id'),receipts(file,'admission:lid:dq6'),lidRows('dq6')]),filmsAt6,'nothing admitted or written');

 // D2c. The mismatch in BOTH directions, through the real entry point. (i) A LID-only intent meets a page that now names a movie. (ii) A TMDB intent meets a page that now proves a lid-only Film.
 reset();
 await seed(env,'dq7');add('dq7','mismatch-a-2001','900401','Mismatch A',2001);
 await Facts.updateDiaryIdentity(env,{set:{dq7:{reason:'lid_only_intent',class:'intent',kind:'lid_only',tmdb:null,proofDigest:'e'.repeat(64),slug:'mismatch-a-2001',attempts:0,streak:0,queuedAt:new Date(NOW).toISOString(),lastAttemptAt:new Date(NOW).toISOString(),nextAttemptAt:new Date(NOW).toISOString(),route:'ratings_diary'}},expect:{dq7:null}});
 const lidThenTmdb=await diary(env,'dq7','mismatch-a-2001');
 assert.notEqual(lidThenTmdb.outcomes.get('dq7').class,'settled',JSON.stringify([...lidThenTmdb.outcomes]));
 assert.equal((await entry('dq7')).reason,'source_changed');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM film_rated_admission WHERE source_code='dq7'")[0].n,0,'the LID-only intent never lets the TMDB movie be admitted');
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM film WHERE id='film:tmdb:900401'")[0].n,0);
 await seed(env,'dq8');addPage('dq8','mismatch-b-1999');
 await Facts.updateDiaryIdentity(env,{set:{dq8:{reason:'linking',class:'intent',tmdb:'900402',slug:'mismatch-b-1999',attempts:0,streak:0,queuedAt:new Date(NOW).toISOString(),lastAttemptAt:new Date(NOW).toISOString(),nextAttemptAt:new Date(NOW).toISOString(),route:'ratings_diary'}},expect:{dq8:null}});
 const tmdbThenLid=await diary(env,'dq8','mismatch-b-1999');
 assert.notEqual(tmdbThenLid.outcomes.get('dq8').class,'settled',JSON.stringify([...tmdbThenLid.outcomes]));
 assert.equal(lidRows('dq8').length,0,'the TMDB intent never lets a lid-only Film be admitted');
 assert.equal((await entry('dq8')).reason,'source_changed');

 // D2d. A persisted LID-only intent meets a canonical Film with both claims.
 reset();
 await seed(env,'dq9');add('dq9','bridge-lid-2001','900901','Bridge Lid',2001);
 await Facts.updateDiaryIdentity(env,{set:{dq9:{reason:'lid_only_intent',class:'intent',kind:'lid_only',tmdb:null,proofDigest:'d'.repeat(64),slug:'bridge-lid-2001',attempts:0,streak:0,queuedAt:new Date(NOW).toISOString(),lastAttemptAt:new Date(NOW).toISOString(),nextAttemptAt:new Date(NOW).toISOString(),route:'ratings_diary'}},expect:{dq9:null}});
 sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:900901',1,'tmdb:900901','"+STAMP+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:900901','tmdb','900901',1,0),('film:tmdb:900901','letterboxd','dq9',1,0)");
 // AIR-1039: the paths exist only after the Stage A flip, where one Film holding both trusted claims IS the link: the entry is settled from the claims with no source check and nothing admitted or written.
 const films9=JSON.stringify(rows(file,'SELECT id FROM film ORDER BY id'));
 calls.length=0;
 const bridged=await diary(env,'dq9','bridge-lid-2001');
 assert.deepEqual([bridged.outcomes.get('dq9').class,bridged.outcomes.get('dq9').reason],['settled','linked'],JSON.stringify([...bridged.outcomes]));
 assert.deepEqual(calls,[],'no source request');
 assert.equal((await Facts.diaryLinks(env,['dq9'])).get('dq9').tmdb,'900901');
 assert.equal(await entry('dq9'),null);
 assert.deepEqual([JSON.stringify(rows(file,'SELECT id FROM film ORDER BY id')),lidRows('dq9').length],[films9,0],'nothing admitted');

 // D2e. An interrupted settlement whose proof belongs to ANOTHER route: the persisted intent names digest X, the Film's proof row and applied receipt are digest Y (independently proved, the page still says Y). It is NOT
 // turned into this caller's own replay (no fabricated receipt): `source_changed`, finalized, nothing written.
 reset();
 await seed(env,'dq10');addPage('dq10','other-route-1999');
 const otherProof=await vm.runInContext('(async()=>{const html='+JSON.stringify(page('dq10','other-route-1999','Lid Only',1999))+';const landing=new URL("https://letterboxd.com/film/other-route-1999/");const evidence=LetterboxdIdentity.pageEvidence(html,landing,letterboxdPageTools());return LetterboxdLidOnlyProof.lidOnlyPageProof({lid:"dq10",redirect:{status:301},fetched:{html,landing},evidence,rules:'+JSON.stringify(RULES)+',checkedAt:"2026-11-27T10:00:00.000Z"});})()',ctx);
 const elsewhere=await D1.admitVerifiedLidOnly(env,{lid:'dq10',route:'watchlist_admission',reacquire:async()=>({ok:true,proof:otherProof.proof,links:await Facts.linksObservation(env,'dq10')}),now:()=>new Date(NOW).toISOString()});
 assert.equal(elsewhere.outcome,'admitted_lid_only');
 const before10=JSON.stringify([rows(file,'SELECT id FROM film ORDER BY id'),receipts(file,'admission:lid:dq10'),lidRows('dq10')]);
 await Facts.updateDiaryIdentity(env,{set:{dq10:{reason:'lid_only_intent',class:'intent',kind:'lid_only',tmdb:null,proofDigest:'c'.repeat(64),slug:'other-route-1999',attempts:0,streak:0,queuedAt:new Date(NOW).toISOString(),lastAttemptAt:new Date(NOW).toISOString(),nextAttemptAt:new Date(NOW).toISOString(),route:'ratings_diary'}},expect:{dq10:null}});
 const foreign=await diary(env,'dq10','other-route-1999');
 assert.notEqual(foreign.outcomes.get('dq10').class,'settled',JSON.stringify([...foreign.outcomes]));
 assert.equal(foreign.labels.has('dq10'),false);
 assert.equal((await entry('dq10')).reason,'source_changed');
 assert.equal(JSON.stringify([rows(file,'SELECT id FROM film ORDER BY id'),receipts(file,'admission:lid:dq10'),lidRows('dq10')]),before10,'no receipt fabricated, nothing written');

 // D2f. The equivalent INTERRUPTED PRESENT in the Diary: the persisted intent X, the Film independently proved by another route (digest Y), the page unchanged (still X). Settled on current ownership alone: entry cleared,
 // label `lidOnly`, no receipt of its own created or invented, never `source_changed`.
 reset();
 await seed(env,'dq11');addPage('dq11','present-lid-1999','Lid Only',1999);
 const proofX=await vm.runInContext('(async()=>{const html='+JSON.stringify(page('dq11','present-lid-1999','Lid Only',1999))+';const landing=new URL("https://letterboxd.com/film/present-lid-1999/");const evidence=LetterboxdIdentity.pageEvidence(html,landing,letterboxdPageTools());return LetterboxdLidOnlyProof.lidOnlyPageProof({lid:"dq11",redirect:{status:301},fetched:{html,landing},evidence,rules:'+JSON.stringify(RULES)+',checkedAt:"2026-11-27T10:00:00.000Z"});})()',ctx);
 const proofY=await vm.runInContext('(async()=>{const html='+JSON.stringify(page('dq11','present-lid-1999','Other Title',1999))+';const landing=new URL("https://letterboxd.com/film/present-lid-1999/");const evidence=LetterboxdIdentity.pageEvidence(html,landing,letterboxdPageTools());return LetterboxdLidOnlyProof.lidOnlyPageProof({lid:"dq11",redirect:{status:301},fetched:{html,landing},evidence,rules:'+JSON.stringify(RULES)+',checkedAt:"2026-11-27T10:00:00.000Z"});})()',ctx);
 assert.notEqual(proofX.proof.proofDigest,proofY.proof.proofDigest);
 assert.equal((await D1.admitVerifiedLidOnly(env,{lid:'dq11',route:'watchlist_admission',reacquire:async()=>({ok:true,proof:proofY.proof,links:await Facts.linksObservation(env,'dq11')}),now:()=>new Date(NOW).toISOString()})).outcome,'admitted_lid_only');
 await Facts.updateDiaryIdentity(env,{set:{dq11:{reason:'lid_only_intent',class:'intent',kind:'lid_only',tmdb:null,proofDigest:proofX.proof.proofDigest,slug:'present-lid-1999',attempts:0,streak:0,queuedAt:new Date(NOW).toISOString(),lastAttemptAt:new Date(NOW).toISOString(),nextAttemptAt:new Date(NOW).toISOString(),route:'ratings_diary'}},expect:{dq11:null}});
 const receipts11=receipts(file,'admission:lid:dq11').length;
 const present=await diary(env,'dq11','present-lid-1999');
 assert.deepEqual([present.outcomes.get('dq11').class,present.outcomes.get('dq11').reason],['settled','lid_only'],JSON.stringify([...present.outcomes]));
 assert.equal(JSON.stringify(present.labels.get('dq11')),JSON.stringify({title:null,year:null,tmdb:null,lidOnly:true}));
 assert.equal(receipts(file,'admission:lid:dq11').length,receipts11,'no receipt of its own created or invented');
 assert.equal(await entry('dq11'),null,'the intent is cleared');

 // D3. A COMPETING CLAIM of the lid arrives after the coordinator admitted and before the Diary write: the write's ownership assertion refuses it, the entry (intent) stays and NO settled outcome or label is returned.
 reset();
 await seed(env,'dq3');addPage('dq3','diary-lid-only-1999');
 sqlite(file,"INSERT OR IGNORE INTO film (id,contract_version,updated_at) VALUES ('film:other-owner-dq',1,'"+STAMP+"');INSERT OR IGNORE INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:other-owner-dq',1,'"+STAMP+"')");
 let admitted3=false,fired3=false;
 const raced=await diary(hooked({onBatch:async texts=>{if(texts.some(t=>/INSERT INTO film_lid_admission/.test(t)))admitted3=true;else if(admitted3&&!fired3&&texts.some(t=>DIARY_WRITE.test(t))){fired3=true;sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:other-owner-dq','letterboxd','dq3',0,0)");}}}),'dq3','diary-lid-only-1999');
 assert.equal(fired3,true,'the competing claim landed after the admission and before the Diary write');
 const o3=raced.outcomes.get('dq3');
 assert.notEqual(o3.class,'settled',JSON.stringify([...raced.outcomes]));
 assert.equal(raced.labels.has('dq3'),false,'no successful label for another consumer to trust');
 assert.equal(o3.ownerGuard,undefined);
 assert.ok(await entry('dq3'),'the intent entry is kept');

 // D4. The Watchlist ledger over the REAL repository: a fresh H1 lid-only admission settles the row `identity:lid_only` (ownership assertion in the ledger batch); a competing claim between the Diary result and the
 // ledger settlement leaves the row due, never resolved.
 reset();
 sqlite(file,CLEAR_DIARY_IDENTITY_SQL);
 const GUARD='INSERT INTO watchlist_cas (id, ok) SELECT 1, 1 WHERE 1 ON CONFLICT(id) DO UPDATE SET ok=excluded.ok';
 const ledger=()=>Object.fromEntries(rows(file,'SELECT lid,state,attempts,last_reason,resolved_by FROM watchlist_admission_pending').map(r=>[r.lid,r]));
 const bridge=(rules,e=env)=>({MAX_ATTEMPTS:Identity.MAX_ATTEMPTS,resolve:(env2,items,o)=>Identity.resolve(e,items,{...o,fetchImpl,lidOnlyRules:rules}),diaryLinks:(e2,lids)=>Facts.diaryLinks(e2,lids)});
 const wnow=Date.now();
 await seed(env,'dq4');await seed(env,'dq5');addPage('dq4','wl-lid-only-1999');addPage('dq5','wl-lid-only-2000','Lid Only Five',2000);
 const wfilm=(id,slug,year)=>({id,title:'T'+id,year,url:'https://letterboxd.com/film/'+slug+'/'});
 const pub=await WatchlistD1.publishSnapshot(env,[wfilm('dq4','wl-lid-only-1999',1999),wfilm('dq5','wl-lid-only-2000',2000)],{scanId:'sdq',observedAt:'2026-11-27T11:00:00.000Z',runId:'r-sdq',slotKey:'k'},{now:Date.parse('2026-11-27T11:00:00.000Z')});
 assert.equal(pub.ok,true,JSON.stringify(pub));
 const ctxOf=e=>({env:e,epoch:1,now:()=>wnow,deadline:wnow+600000});
 const out=await admissionStep({repository:WatchlistD1,identity:bridge(RULES),epochGuard:()=>[GUARD,[]]})(ctxOf(env),{limit:3,now:wnow});
 assert.equal(out.resolved,2,JSON.stringify(out)+JSON.stringify(ledger()));
 assert.deepEqual([ledger().dq4.state,ledger().dq4.resolved_by],['resolved','identity:lid_only']);
 assert.deepEqual(lidRows('dq4').map(r=>r.film_id),['film:lb:dq4']);
 // a stale ledger: the competing claim lands BETWEEN the Diary result and the ledger batch (injected in that very batch); the ledger refuses and the row stays due
 sqlite(file,"UPDATE watchlist_admission_pending SET state='pending',resolved_by=NULL WHERE lid='dq5'");
 sqlite(file,"INSERT OR IGNORE INTO film (id,contract_version,updated_at) VALUES ('film:other-owner-dq',1,'"+STAMP+"');INSERT OR IGNORE INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:other-owner-dq',1,'"+STAMP+"')");
 let injected=false;
 const ledgerEnv={...env,DB:d1Standin(file,{onBatch:statements=>{const texts=statements.map(item=>item.text);if(!injected&&texts.some(t=>/UPDATE watchlist_admission_pending/.test(t)&&/identity:lid_only/.test(t))){injected=true;sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:other-owner-dq','letterboxd','dq5',0,0)");}}})};
 const stale=await admissionStep({repository:WatchlistD1,identity:bridge(RULES),epochGuard:()=>[GUARD,[]]})(ctxOf(ledgerEnv),{limit:3,now:wnow});
 assert.equal(injected,true,'the competing claim was injected in the ledger batch itself');
 assert.equal(ledger().dq5.state,'pending',JSON.stringify([stale,ledger()]));
 assert.notEqual(ledger().dq5.resolved_by,'identity:lid_only','a competing claim in the ledger batch refuses the settlement');
}



// ===== G. review of PR #1043 (P1, ADR 0217 decision 8b): ONE common normalized root across the REAL page-check callers =====
// The Diary, the Watchlist step and the rated-archive step check the SAME page (one fixture, served by one offline site) on three separate databases. Each writes its evidence row; their roots must be the SAME common root (no route name in it), equal to the
// root the owner re-check computes for that page. The legacy digests stay: the admission receipt digest is the route's own, and the legacy digest rides on the row as route provenance (`source_ref`, never part of the key). No historical receipt is rewritten.
{
 reset();
 const LID='Cm1',SLUG='fixture-common-2020';
 add(LID,SLUG,'900020','Fixture Common',2020);
 const detail=JSON.parse(movies.get('900020'));
 const expected=(await attachRoot({lid:LID,slug:SLUG,path:'/film/'+SLUG+'/',tmdb:'900020',title:'Fixture Common',year:2020,finalUrl:'https://letterboxd.com/film/'+SLUG+'/',detail})).root;
 assert.match(expected,/^[0-9a-f]{64}$/);
 const legacyDiary=createHash('sha256').update(JSON.stringify({lid:LID,slug:SLUG,path:'/film/'+SLUG+'/',tmdb:'900020',title:'Fixture Common',year:2020,source:'letterboxd_diary_page'})).digest('hex');
 const evRows=db=>rows(db,"SELECT route,method,source_root,source_ref,source_scope,subject_value FROM film_identity_evidence WHERE subject_value='"+LID+"' ORDER BY seq");
 // the Diary
 const diaryDb=fresh('d1'),diaryEnv=world(diaryDb);
 await seed(diaryEnv,LID);
 const viaDiary=await Identity.resolve(diaryEnv,[{lid:LID,slug:SLUG}],opts({route:'ratings_diary'}));
 assert.equal(viaDiary.outcomes.get(LID).class,'settled',JSON.stringify([...viaDiary.outcomes]));
 // the Watchlist step
 const wlDb=fresh('d1'),wlEnv=world(wlDb);
 await seed(wlEnv,LID);
 const viaWatchlist=await Identity.resolve(wlEnv,[{lid:LID,slug:SLUG}],opts({route:'watchlist_admission'}));
 assert.equal(viaWatchlist.outcomes.get(LID).class,'settled',JSON.stringify([...viaWatchlist.outcomes]));
 const [diary]=evRows(diaryDb),[watchlist]=evRows(wlDb);
 assert.deepEqual([diary.route,watchlist.route],['ratings_diary','watchlist_admission'],'each caller keeps its own route');
 assert.deepEqual([diary.source_root,watchlist.source_root],[expected,expected],'the SAME common root from the two real callers on one page');
 // route provenance: the legacy digest rides on the row (never part of the key)
 assert.equal(diary.source_ref,'diary:'+LID+':legacy:'+legacyDiary);assert.equal(watchlist.source_ref,'diary:'+LID+':legacy:'+legacyDiary);
 // the admission receipt keeps the route's own digest: replay compatibility is untouched
 const archiveRow=rows(diaryDb,"SELECT archive_sha256 FROM film_rated_admission WHERE source_code='"+LID+"'")[0];
 assert.equal(archiveRow.archive_sha256,legacyDiary,'the Diary admission digest is still its legacy page-check digest');
 // the evidence KEY follows the root: the same page by the same route twice is one row; a different route is another row (ADR 0213: independence counts DISTINCT ROOTS, and these are one root)
 assert.equal(new Set([diary.source_root,watchlist.source_root]).size,1,'two callers, ONE root: no independent corroboration is manufactured');
 // the claim bridge row (Diary and Watchlist) is rooted in the same common root
 const bridge=rows(diaryDb,"SELECT source_root FROM film_identity_evidence WHERE method='alias_bridge' AND object_value='"+LID+"'");
 for(const row of bridge)assert.equal(row.source_root,expected,'the bridge row carries the common root too');
}

// ===== H. review of PR #1043 (P1-1 residual): receipt identity and root compatibility, on ONE database with a PRIOR legacy receipt and evidence =====
{
 reset();
 const LID='Lg1',SLUG='fixture-legacy-2019',TM='900030';
 add(LID,SLUG,TM,'Fixture Legacy',2019);
 const detail=JSON.parse(movies.get(TM));
 const common=(await attachRoot({lid:LID,slug:SLUG,path:'/film/'+SLUG+'/',tmdb:TM,title:'Fixture Legacy',year:2019,finalUrl:'https://letterboxd.com/film/'+SLUG+'/',detail})).root;
 const legacy=createHash('sha256').update(JSON.stringify({lid:LID,slug:SLUG,path:'/film/'+SLUG+'/',tmdb:TM,title:'Fixture Legacy',year:2019,source:'letterboxd_diary_page'})).digest('hex');
 const receipt={tmdb:TM,archiveSha256:legacy,title:'Fixture Legacy',year:2019,filmPath:'/film/'+SLUG+'/'};
 const row=(route,root,extra={})=>({subject:{kind:'letterboxd_lid',value:LID},relation:'same_work',object:{kind:'tmdb_movie',value:TM},polarity:'asserts',route,method:'page_check',sourceRoot:root,sourceRef:'diary:'+LID,observedAt:new Date(NOW).toISOString(),...extra});
 const NEWSTYLE=route=>row(route,common,{legacySourceRoot:legacy,legacyAlternates:[{route:'ratings_diary',sourceRoot:legacy},{route:'watchlist_admission',sourceRoot:legacy}]});
 const stamp=()=>new Date(NOW).toISOString();
 const lidKeyReceipts=db=>rows(db,"SELECT request_id,state,content_digest,operation_key FROM canonical_write_receipt WHERE operation_key='admission:lid:"+LID+"' ORDER BY created_at,request_id");

 // (1) the receipt CONTENT DIGEST: the same check made with the legacy-only input (the code before this change) and with the new input gives the SAME receipt digest
 const oldDb=fresh('d1'),oldEnv=world(oldDb),newDb=fresh('d1'),newEnv=world(newDb);
 const asOld=await D1.admitVerifiedFilm(oldEnv,{kind:'lid',lid:LID,receipt,evidence:row('ratings_diary',legacy),now:()=>stamp()});
 const asNew=await D1.admitVerifiedFilm(newEnv,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('ratings_diary'),now:()=>stamp()});
 assert.deepEqual([asOld.outcome,asNew.outcome],['admitted','admitted']);
 assert.equal(lidKeyReceipts(newDb)[0].content_digest,lidKeyReceipts(oldDb)[0].content_digest,'the receipt content digest is the LEGACY-keyed one, byte for byte (replay compatibility), not derived from the common root');
 assert.deepEqual([evidence(oldDb)[0].source_root,evidence(newDb)[0].source_root],[legacy,common],'while the evidence row of the new check is rooted in the common root');

 // (2) a PRIOR legacy receipt and evidence (written by the old code) is recovered by the new code: no new admission, no new receipt, no new evidence row
 const beforeRows=JSON.stringify([admissionRows(oldDb),lidKeyReceipts(oldDb),evidence(oldDb)]);
 const sameRoute=await D1.admitVerifiedFilm(oldEnv,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('ratings_diary'),now:()=>stamp()});
 assert.equal(sameRoute.outcome,'present',JSON.stringify(sameRoute));
 assert.equal(JSON.stringify([admissionRows(oldDb),lidKeyReceipts(oldDb),evidence(oldDb)]),beforeRows,'a new check of the same source by the same route adds no row: the legacy root is adopted and its key already exists');
 await seed(oldEnv,LID);
 const real=await Identity.resolve(oldEnv,[{lid:LID,slug:SLUG}],opts({route:'ratings_diary'}));
 assert.equal(real.outcomes.get(LID).class,'settled',JSON.stringify([...real.outcomes]));
 assert.equal(evidence(oldDb).length,1,'the REAL Diary caller on the prior-legacy database also adds no second root');
 assert.equal(lidKeyReceipts(oldDb).length,1,'and no second receipt under the key');

 // (3) the SIBLING route (the legacy digest was shared by the Diary and the Watchlist step): its new check joins the legacy root, so ONE root stands for the source and nothing is counted as independent proof
 const sibling=await D1.admitVerifiedFilm(oldEnv,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('watchlist_admission'),now:()=>stamp()});
 assert.equal(sibling.outcome,'present',JSON.stringify(sibling));
 const roots=rows(oldDb,"SELECT route,source_root FROM film_identity_evidence WHERE subject_value='"+LID+"' ORDER BY seq");
 assert.deepEqual(roots.map(r=>r.route),['ratings_diary','watchlist_admission'],'the genuinely new check of another route is its own row');
 assert.equal(new Set(roots.map(r=>r.source_root)).size,1,'but under ONE root: the independence calculation (distinct roots) counts this source once');
 assert.equal(roots[0].source_root,legacy);
 // a repeat of that sibling check is idempotent
 await D1.admitVerifiedFilm(oldEnv,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('watchlist_admission'),now:()=>stamp()});
 assert.equal(evidence(oldDb).length,2);
 // (3c) the claim bridge handoff carries the ADOPTED root of the evidence row (the coordinator names it), never an independent common root beside it
 {
  const out=await D1.admitVerifiedFilm(oldEnv,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('ratings_diary'),now:()=>stamp()});
  assert.equal(out.evidenceRoot,legacy,'the coordinator hands on the adopted root');
  const fresh2=await D1.admitVerifiedFilm(newEnv,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('ratings_diary'),now:()=>stamp()});
  assert.equal(fresh2.evidenceRoot,common,'and the common root where nothing legacy exists');
 }
 // (3d) an uncertain lookup never mints a second root: a failing ledger read is a failure of the check, not "no legacy row"; only an ABSENT ledger means no legacy row
 {
  const flaky=world(oldDb);
  const failing={...flaky,DB:d1Standin(oldDb,{onQuery:async text=>{if(/FROM film_identity_evidence WHERE evidence_key/.test(text))throw new Error('D1_ERROR: read failed');}})};
  await assert.rejects(()=>D1.admitVerifiedFilm(failing,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('watchlist_admission'),now:()=>stamp()}),()=>true,'the read failure surfaces');
  assert.equal(new Set(rows(oldDb,"SELECT source_root FROM film_identity_evidence WHERE subject_value='"+LID+"'").map(r=>r.source_root)).size,1,'no second root was minted');
 }

 // (4) a source with NO legacy row records under the common root for every route (the new database above): two routes, one root
 const second=await D1.admitVerifiedFilm(newEnv,{kind:'lid',lid:LID,receipt,evidence:NEWSTYLE('watchlist_admission'),now:()=>stamp()});
 assert.equal(second.outcome,'present');
 assert.deepEqual([...new Set(rows(newDb,"SELECT source_root FROM film_identity_evidence WHERE subject_value='"+LID+"'").map(r=>r.source_root))],[common]);

}
console.log('Letterboxd admission callers at r2 and d1 (AIR-602) passed.');
