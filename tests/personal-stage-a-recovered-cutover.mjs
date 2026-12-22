import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903: the Stage A cutover from a RECOVERED base (the retained capture of the imported rows) instead of the lost AIR-902 plan and package.
// Scratch SQLite on the real migration chain. No production call, no credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {planPersonalBaseline,sectionDigest} from '../src/personal-baseline.js';
import {assembleFreezeBundle,rowSetDigest,DOCUMENT_KEYS,RECORD_PREFIX} from '../src/personal-baseline-freeze.js';
import {buildImportPackage,createImportRun} from '../src/personal-baseline-import.js';
import {collectRecoveryCapture,recoverFromCapture} from '../src/personal-baseline-recovery-capture.js';
import {observe} from '../src/personal-facts.js';
import {planStageACutover,applyCatchUp,proveParity,flipStageA,assertBound,SYNTHETIC,RECOVERED_TEST,PersonalCutoverError} from '../src/personal-baseline-stage-a-cutover.js';
import {executionClosure,acceptCutover,readPrivate} from '../scripts/personal-stage-a-production.mjs';
import {readPrivateFile} from '../scripts/private-file-read.mjs';
import {spawnSync} from 'node:child_process';
import {world,sql,rows} from './personal-facts-support.mjs';
import {LISTING_SQL} from './personal-g1-numbered.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const SCAN_AT=T(3);
const AT='2026-12-15T12:00:00.000Z';
const hex=ch=>ch.repeat(64);
const sha256=b=>createHash('sha256').update(b).digest('hex');
const obs=async(factKey,fact,value,observedAt,source,{sourceRef=null,ingestedAt=null}={})=>{const o=await observe({factKey,fact,value,observedAt,source,sourceRef});return ingestedAt?{...o,ingestedAt}:o;};
const claim=(filmId,scheme,value)=>({film_id:filmId,scheme,value,trusted:1,conflicting:0});
const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};
const code=async fn=>{try{await fn();}catch(e){return e.code||e.message;}return 'no_error';};

// A legacy store with open (pending/conflict), settled (attributed, non-effective) and later-promoted evidence.
async function rawLegacy({later=false}={}){
 const aRating=await obs('tmdb-101','rating',4,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const newer=later?await obs('tmdb-101','rating',4.5,T(6),'owner'):aRating;
 const aWatched=await obs('tmdb-101','watched',true,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const aHistory=[{kind:'first_observed',recordedAt:T(3),value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',sourceRef:'scan1',observationId:aRating.observationId,previous:null}];
 if(later)aHistory.push({kind:'changed',recordedAt:T(6),value:4.5,observedAt:T(6),source:'owner',sourceRef:null,observationId:newer.observationId,previous:{value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',observationId:aRating.observationId}});
 const bFirst={kind:'first_observed',recordedAt:T(2),value:2.5,observedAt:T(2),source:'owner',sourceRef:null,observationId:hex('b'),previous:null};
 const records={
  'tmdb-101':{schemaVersion:1,factKey:'tmdb-101',links:{letterboxd:'aaa',tmdb:'101'},rating:newer,watched:aWatched,ratingHistory:aHistory},
  'lb-bbb':{schemaVersion:1,factKey:'lb-bbb',links:{letterboxd:'bbb',tmdb:null},rating:await obs('lb-bbb','rating',2.5,T(4),'owner'),watched:await obs('lb-bbb','watched',false,T(4),'owner'),ratingHistory:[bFirst]},
  'tmdb-202':{schemaVersion:1,factKey:'tmdb-202',links:{letterboxd:'bbb',tmdb:'202'},rating:await obs('tmdb-202','rating',2,T(1),'owner'),
   ratingHistory:[JSON.parse(JSON.stringify(bFirst)),{kind:'changed',recordedAt:T(2,30),value:2,observedAt:T(3),source:'owner',sourceRef:null,observationId:hex('c'),previous:{value:2.5,observedAt:T(2),source:'owner',observationId:hex('b')}},
    {kind:'rolled_back',recordedAt:T(2,40),value:2.5,observedAt:T(2),source:'owner',sourceRef:null,observationId:hex('d'),previous:{value:2,observedAt:T(3),source:'owner',observationId:hex('c')}}]},
  'lb-ccc':{schemaVersion:1,factKey:'lb-ccc',links:{letterboxd:'ccc',tmdb:null},rating:await obs('lb-ccc','rating',1.5,T(4),'letterboxd_diary',{sourceRef:'entry-c',ingestedAt:T(4,10)})},
  'lb-ggg':{schemaVersion:1,factKey:'lb-ggg',links:{letterboxd:'ggg',tmdb:null},rating:await obs('lb-ggg','rating',1.5,T(5),'letterboxd_diary',{sourceRef:'entry-1'})},
  'tmdb-606':{schemaVersion:1,factKey:'tmdb-606',links:{letterboxd:'ggg',tmdb:'606'},rating:await obs('tmdb-606','rating',2,T(5),'letterboxd_diary',{sourceRef:'entry-1'})},
 };
 const documents=[
  ...docRows(DOCUMENT_KEYS.links,{'letterboxd:aaa':'tmdb-101','tmdb:101':'tmdb-101','letterboxd:bbb':'lb-bbb','tmdb:202':'tmdb-202','letterboxd:ccc':'lb-ccc','letterboxd:ggg':'lb-ggg','tmdb:606':'tmdb-606'}),
  ...docRows(DOCUMENT_KEYS.filmsListScan,{schemaVersion:1,scanId:'scan1',observedAt:SCAN_AT,total:2,films:{aaa:4,bbb:2.5}},'e2',40),
  ...docRows(DOCUMENT_KEYS.conflicts,{}),
  ...Object.entries(records).flatMap(([k,v])=>docRows(RECORD_PREFIX+k+'.json',v,'r-'+k)),
 ];
 const claims=[claim('film:a','letterboxd','aaa'),claim('film:a','tmdb','101'),claim('film:b','letterboxd','bbb'),claim('film:b','tmdb','202'),claim('film:g','letterboxd','ggg'),claim('film:g','tmdb','606')];
 // the later freeze learns the claim of the pending observation: a promotion
 if(later)claims.push(claim('film:c','letterboxd','ccc'));
 const watchlist={current:{version:0,snapshot_id:null,revision:1,effects_drained_version:0},snapshots:[],members:[],changes:[],ledger:[]};
 return {pins:{before:{ratings:{mode:'d1',cutover:'open',generation:7},claimAuthority:{mode:'r2',cutover:'open',generation:0},watchlistCurrent:watchlist.current},after:{}},documents,claims,watchlist};
}
const setsOf=raw=>({documents:raw.documents,claims:raw.claims,snapshots:raw.watchlist.snapshots,members:raw.watchlist.members,changes:raw.watchlist.changes,ledger:raw.watchlist.ledger});
const digestsOf=async raw=>Object.fromEntries(await Promise.all(Object.entries(setsOf(raw)).map(async([k,v])=>[k,await rowSetDigest(v)])));
const repin=async raw=>{
 const enc=new TextEncoder(),w=raw.watchlist;
 const pin={ratings:raw.pins.before.ratings,claimAuthority:raw.pins.before.claimAuthority,watchlistCurrent:raw.pins.before.watchlistCurrent,
  inventory:{documents:{parts:raw.documents.length,keys:new Set(raw.documents.map(d=>d.key)).size,bytes:raw.documents.reduce((n,d)=>n+enc.encode(d.body).length,0)},
   claims:{n:raw.claims.length,trusted:raw.claims.reduce((n,c)=>n+c.trusted,0),conflicting:raw.claims.reduce((n,c)=>n+c.conflicting,0)},
   watchlist:{snapshots:w.snapshots.length,members:w.members.length,changes:w.changes.length,ledger:w.ledger.length}},rowSets:await digestsOf(raw)};
 return {...raw,pins:{before:pin,after:JSON.parse(JSON.stringify(pin))}};
};
const bundleOf=async(raw,id)=>assembleFreezeBundle(await repin(raw),{manifestId:id,frozenAt:T(8)});

const base=await planPersonalBaseline(await bundleOf(await rawLegacy(),'base'));
const nextFreeze=await bundleOf(await rawLegacy({later:true}),'next');
const next=await planPersonalBaseline(nextFreeze);
assert.ok(base.sourceObservations.length>=1&&base.dispositions.some(d=>d.disposition==='attributed'&&d.effective===false),'the fixture holds open and settled evidence');

// ---- import the baseline from a package whose envelope we know, read it back, retain it ----
const FILMS=['film:a','film:b','film:c','film:g'];
const pkg=await buildImportPackage(base,{at:AT,manifestDigest:hex('7')});
const accepted={[RECOVERED_TEST]:true,pins:{planDigest:pkg.planDigest,manifestId:pkg.manifestId,manifestDigest:hex('7'),at:AT,chunkStatements:pkg.chunkStatements,packageDigest:pkg.packageDigest,chunks:pkg.chunks.length,rows:pkg.accounting.rows},
 counts:{personal_fact:base.plannedFacts.length,personal_floor:base.plannedFloors.length,personal_rating_history:base.plannedHistory.length,personal_source_observation:base.sourceObservations.length+pkg.accounting.counts.settledEvidence,personal_lineage:base.lineage.length}};
const prepare=async()=>{
 const w=world({films:FILMS,stageA:false});
 assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(w.env.DB)).every(r=>r.outcome==='applied'));
 sql(w.file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
 return w;
};
const w1=await prepare();
const capture=await collectRecoveryCapture(w1.env.DB);
const {baselineRows:_rows,...summary}=await recoverFromCapture(capture,accepted);
const bytes=new TextEncoder().encode(JSON.stringify({kind:'recovery_capture',tables:capture.tables,evidence:summary})+'\n');
const captureSha256=sha256(bytes);

const pointerVersion=rows(w1.file,'SELECT version FROM watchlist_current WHERE id=1')[0].version;
const approved={ratingsGeneration:7,listing:{generation:1,capturedThrough:pointerVersion,pointerVersion,legacyFacts:[]},stages:{B:{n:1,state:'closed',generation:0,flip:null},C:{n:0,state:'closed',generation:0,flip:null}}};
const recoveredOf=()=>({bytes,captureSha256,accepted});
const plan=()=>planStageACutover(null,next,{approved,nextFreeze,recovered:recoveredOf()});

// ---- planning: the delta equals the one against the original plan, the plan binds the capture, nothing is fabricated ----
const cutover=await plan();
const originalCutover=await planStageACutover(base,next,{approved,nextFreeze,baselinePackage:pkg});
assert.equal(cutover.plan.version,3);assert.equal(cutover.plan.base.kind,'recovered');assert.equal(cutover.plan.base.captureSha256,captureSha256);
assert.equal(cutover.plan.basePlanDigest,null);assert.equal(cutover.plan.packageDigest,pkg.packageDigest,'the accepted commitment, not a made-up package');
assert.equal(cutover.basePlan,null);assert.equal(cutover.baselinePackage,null);
assert.equal(originalCutover.plan.version,2);assert.equal('base' in originalCutover.plan,false,'the original plan shape is unchanged');
assert.deepEqual(cutover.delta.rows,originalCutover.delta.rows);assert.deepEqual(cutover.delta.detail,originalCutover.delta.detail);
assert.ok(cutover.delta.detail.sourceObservations.promoted.length>=1,'the pending observation is promoted by the later freeze');
assert.equal(cutover.delta.safeForCatchUp,true);
assert.equal((await plan()).plan.digest,cutover.plan.digest,'deterministic');

// ---- the two variants never mix; a recovered plan is never synthetic ----
assert.equal(await code(()=>planStageACutover(base,next,{approved,nextFreeze,recovered:recoveredOf()})),'base_variant_mixed');
assert.equal(await code(()=>planStageACutover(null,next,{approved,nextFreeze,baselinePackage:pkg,recovered:recoveredOf()})),'base_variant_mixed');
assert.equal(await code(()=>planStageACutover(null,next,{approved,synthetic:SYNTHETIC,recovered:recoveredOf()})),'recovered_synthetic_refused');
assert.match(await code(()=>planStageACutover(null,next,{approved,nextFreeze,recovered:{bytes,captureSha256}})),/^(recovery_|capture_)/,'the fixed production envelope never accepts a scratch capture');
assert.equal(await code(()=>planStageACutover(null,next,{approved,nextFreeze,recovered:{bytes,captureSha256,accepted:{pins:accepted.pins,counts:accepted.counts}}})),'recovered_envelope_refused','an envelope without the test symbol is refused');
assert.equal(await code(()=>planStageACutover(null,next,{approved,nextFreeze,recovered:{bytes:JSON.parse(JSON.stringify(Array.from(bytes))),captureSha256,accepted}})),'recovered_input_required','bytes must be a real Uint8Array');
assert.equal(await code(()=>planStageACutover(null,next,{approved,nextFreeze,recovered:{bytes,captureSha256:hex('1'),accepted}})),'capture_provenance');
assert.equal(await code(()=>planStageACutover(null,next,{approved,nextFreeze,recovered:{bytes,captureSha256:undefined,accepted}})),'capture_provenance');
{
 const flipped=new Uint8Array(bytes);flipped[10]^=1;
 assert.equal(await code(()=>planStageACutover(null,next,{approved,nextFreeze,recovered:{bytes:flipped,captureSha256,accepted}})),'capture_provenance','a changed byte');
}
assert.equal(await code(()=>assertBound({...originalCutover,recovered:recoveredOf()})),'base_variant_mixed');
assert.equal(await code(()=>assertBound({...cutover,basePlan:base})),'base_variant_mixed');
assert.equal(await code(()=>assertBound({...cutover,baselinePackage:pkg})),'base_variant_mixed');

// ---- every boundary re-verifies the retained bytes and the digest binding BEFORE any database access ----
const noDb={prepare(){throw new Error('database touched');},batch(){throw new Error('database touched');}};
const view=await assertBound(cutover);
assert.equal(view.kind,'recovered');assert.equal(view.facts.length,base.plannedFacts.length);
{
 const json=JSON.parse(JSON.stringify(cutover));
 assert.equal(await code(()=>assertBound(json)),'recovered_input_required','the JSON never carries the bytes');
 json.recovered={bytes,captureSha256};
 assert.match(await code(()=>assertBound(json)),/^(recovery_|capture_)/,'without the test symbol the fixed envelope applies');
}
{
 const tamper=(mutate)=>{const c={...cutover,plan:JSON.parse(JSON.stringify(cutover.plan)),recovered:recoveredOf()};mutate(c);return c;};
 assert.equal(await code(()=>assertBound(tamper(c=>{c.plan.base.captureSha256=hex('2');}))),'cutover_digest_mismatch');
 assert.equal(await code(()=>assertBound(tamper(c=>{c.plan.deltaDigest=hex('3');}))),'cutover_digest_mismatch');
 assert.equal(await code(()=>assertBound(tamper(c=>{c.plan.base.acceptedDigest=hex('4');}))),'cutover_digest_mismatch');
 // a re-signed plan still has to match the retained bytes and the accepted envelope
 const resigned=async mutate=>{const c=tamper(mutate);const {digest:_,...r}=c.plan;c.plan.digest=await sectionDigest(r);return c;};
 assert.equal(await code(async()=>assertBound(await resigned(c=>{c.plan.base.captureSha256=hex('2');}))),'capture_provenance');
 assert.equal(await code(async()=>assertBound(await resigned(c=>{c.plan.base.acceptedDigest=hex('4');}))),'envelope_substituted');
 assert.equal(await code(async()=>assertBound(await resigned(c=>{c.plan.base.packageDigest=hex('5');}))),'base_substituted');
 assert.equal(await code(async()=>assertBound(await resigned(c=>{c.plan.deltaDigest=hex('6');}))),'delta_substituted');
 assert.equal(await code(async()=>assertBound(await resigned(c=>{c.plan.basePlanDigest=hex('7');}))),'base_variant_mixed');
 assert.equal(await code(async()=>assertBound(await resigned(c=>{c.plan.synthetic=true;}))),'recovered_synthetic_refused');
 assert.equal(await code(async()=>assertBound(await resigned(c=>{c.plan.nextPlanDigest=hex('8');}))),'plan_substituted');

 // mandatory fences are derived from the verified freeze and checked at the shared boundary, for BOTH variants, before any database access
 for(const [name,source,fresh] of [['recovered',cutover,()=>({recovered:recoveredOf()})],['original',originalCutover,()=>({})]]){
  const sign=async mutate=>{const c={...source,...fresh(),plan:JSON.parse(JSON.stringify(source.plan)),approved:JSON.parse(JSON.stringify(source.approved))};mutate(c);const {digest:_,...r}=c.plan;c.plan.digest=await sectionDigest(r);return c;};
  const cases=[
   ['freeze_claims_unbound',c=>{c.plan.freezeClaims=null;}],
   ['freeze_claims_unbound',c=>{c.plan.freezeClaims={...c.plan.freezeClaims,generation:99};}],
   ['freeze_watchlist_unbound',c=>{c.plan.freezeWatchlistVersion=null;}],
   ['stage_pins_required',c=>{delete c.plan.approved.stages;}],
   ['stage_pins_required',c=>{delete c.plan.approved.stages.C;}],
   ['generation_unpinned',c=>{c.approved.ratingsGeneration=c.plan.approved.ratingsGeneration=c.plan.freezeGeneration+1;}],
  ];
  for(const [want,mutate] of cases){
   assert.equal(await code(async()=>assertBound(await sign(mutate))),want,name+' '+want);
   assert.equal(await code(async()=>applyCatchUp(noDb,await sign(mutate),{at:AT})),want,name+' catch-up refuses before the database');
   assert.equal(await code(async()=>flipStageA(noDb,await sign(mutate),{at:AT})),want,name+' flip refuses before the database');
  }
  assert.equal(await code(async()=>assertBound(await sign(c=>{c.approved.stages.B={...c.approved.stages.B,generation:42};}))),'approved_image_mismatch',name+' approved image');
  // malformed RAW pins with the plan and its digest untouched: nothing is coerced into a valid-looking image
  const raw=[
   ['approved_pins_malformed',c=>{c.approved.stages.C={n:null,state:'closed',generation:null};}],
   ['approved_pins_malformed',c=>{c.approved.stages.C={...c.approved.stages.C,flip:undefined};delete c.approved.stages.C.flip;}],
   ['approved_pins_malformed',c=>{c.approved.stages.B={...c.approved.stages.B,flip:'x'};}],
   ['approved_pins_malformed',c=>{c.approved.stages.B={...c.approved.stages.B,n:2};}],
   ['approved_pins_malformed',c=>{c.approved.listing={...c.approved.listing,generation:null};}],
   ['approved_pins_malformed',c=>{c.approved.listing={...c.approved.listing,capturedThrough:false};}],
   ['approved_pins_malformed',c=>{c.approved.ratingsGeneration='7';}],
  ];
  const keep=async mutate=>{const c={...source,...fresh(),approved:JSON.parse(JSON.stringify(source.approved))};mutate(c);return c;};
  for(const [want,mutate] of raw){
   assert.equal(await code(async()=>assertBound(await keep(mutate))),want,name+' raw '+want);
   assert.equal(await code(async()=>applyCatchUp(noDb,await keep(mutate),{at:AT})),want,name+' raw catch-up before the database');
  }
  for(const mutate of [c=>{c.nextFreeze=JSON.parse(JSON.stringify(c.nextFreeze));c.nextFreeze.manifest.freeze.authority.watchlist.version=null;},c=>{c.nextFreeze=JSON.parse(JSON.stringify(c.nextFreeze));c.nextFreeze.manifest.freeze.authority.claims.mode='';}]){
   const code2=await code(async()=>assertBound(await keep(mutate)));
   assert.ok(['freeze_pins_malformed','freeze_substituted'].includes(code2),name+' raw freeze authority '+code2);
  }
 }
 assert.equal(await code(()=>applyCatchUp(noDb,tamper(c=>{c.recovered.bytes=new Uint8Array(bytes).fill(0);}),{at:AT})),'capture_provenance','catch-up refuses before touching the database');
 assert.equal(await code(()=>flipStageA(noDb,tamper(c=>{c.recovered=null;}),{at:AT})),'recovered_input_required','the flip refuses before touching the database');
 assert.equal(await code(()=>proveParity(noDb,tamper(c=>{c.recovered=null;}))),'recovered_input_required');
}

// ---- real-schema execution: catch-up, replay, parity, flip, against a database holding the imported baseline ----
{
 const batches=[];
 const done=await applyCatchUp(w1.env.DB,cutover,{at:AT,onBatch:b=>batches.push(b)});
 assert.ok(done.written>0);
 assert.equal((await applyCatchUp(w1.env.DB,cutover,{at:AT})).written,0,'a replay writes nothing');
 const parity=await proveParity(w1.env.DB,cutover);
 assert.equal(parity.ok,true,JSON.stringify(parity.mismatches));
 // the original path against an identical database leaves identical rows
 const w2=await prepare();
 await applyCatchUp(w2.env.DB,originalCutover,{at:AT});
 const dump=file=>Object.fromEntries(['personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage'].map(t=>[t,JSON.stringify(rows(file,`SELECT * FROM ${t} ORDER BY 1,2,3`))]));
 assert.deepEqual(dump(w1.file),dump(w2.file),'the recovered base writes exactly what the original base writes');
 assert.equal((await proveParity(w2.env.DB,originalCutover)).ok,true);
 // flip
 sql(w1.file,`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','closed',0,NULL,'${AT}');`);
 sql(w1.file,LISTING_SQL);
 sql(w1.file,`INSERT INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) VALUES (1,'sealed',1,${pointerVersion},'${AT}');`);
 const flipped=await flipStageA(w1.env.DB,cutover,{at:AT});
 assert.equal(flipped.outcome,'flipped');
 assert.equal((await flipStageA(w1.env.DB,cutover,{at:AT})).outcome,'already_open');
 assert.equal(await code(()=>applyCatchUp(w1.env.DB,cutover,{at:AT})),'catchup_after_flip');
}

// ---- the operator: the independent pins and the separate private file, nothing from the JSON ----
{
 const closureDigest=sha256(executionClosure().join('\n'));
 const json=()=>JSON.parse(JSON.stringify(cutover));
 const accept=(extra={},cut=json())=>acceptCutover(cut,{expectDigest:cut.plan.digest,closureDigest,captureSha256,retainedBytes:bytes,...extra});
 assert.equal(await code(()=>accept({retainedBytes:undefined})),'retained_required');
 assert.equal(await code(()=>accept({captureSha256:hex('9')})),'capture_pin_mismatch');
 assert.equal(await code(()=>accept({captureSha256:undefined})),'capture_pin_mismatch');
 assert.equal(await code(()=>accept({closureDigest:hex('0')})),'closure_mismatch');
 assert.equal(await code(()=>accept({expectDigest:hex('0')})),'digest_mismatch');
 assert.equal(await code(()=>accept({retainedBytes:'text'})),'retained_required','a string is not the retained bytes');
 const original=JSON.parse(JSON.stringify(originalCutover));
 assert.equal(await code(()=>acceptCutover(original,{expectDigest:original.plan.digest,closureDigest,captureSha256,retainedBytes:bytes})),'base_variant_mixed','an original plan refuses retained input');
 original.recovered={bytes:{}};
 assert.equal(await code(()=>acceptCutover(original,{expectDigest:original.plan.digest,closureDigest})),'base_variant_mixed','an original plan refuses a recovered field');
 // production uses the one reviewed envelope: this scratch capture cannot satisfy it, with a typed refusal and nothing accepted
 const refusal=await code(()=>accept());
 assert.ok(/^(recovery_|capture_|envelope_)/.test(refusal),'typed refusal, got '+refusal);
 // the retained file is a private regular file, read as bytes
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stage-a-recovered-'));
 const good=path.join(dir,'capture.json');fs.writeFileSync(good,bytes,{mode:0o600});
 assert.equal(sha256(readPrivate(good)),captureSha256);assert.ok(readPrivate(good) instanceof Uint8Array);
 const open=path.join(dir,'open.json');fs.writeFileSync(open,bytes,{mode:0o644});
 assert.throws(()=>readPrivate(open),/retained_unreadable/);
 const link=path.join(dir,'link.json');fs.symlinkSync(good,link);
 assert.throws(()=>readPrivate(link),/retained_unreadable/);
  const dirLike=path.join(dir,'sub');fs.mkdirSync(dirLike,{mode:0o700});
 assert.throws(()=>readPrivate(dirLike),/retained_unreadable/,'a directory is not a regular file');
 assert.throws(()=>readPrivate(path.join(dir,'missing.json')),/retained_unreadable/);
 const fifo=path.join(dir,'fifo');if(spawnSync('mkfifo',[fifo]).status===0)assert.throws(()=>readPrivate(fifo),/retained_unreadable/,'a FIFO is refused without blocking');
 assert.throws(()=>readPrivateFile(good,{maxBytes:bytes.length-1}),/retained_unreadable/,'a file over the bound is refused');
 assert.equal(readPrivateFile(good,{maxBytes:bytes.length}).length,bytes.length);
 // growth after the descriptor check is still bounded: the read loop itself enforces the limit
 const growing={...fs,fstatSync:fd=>({...fs.fstatSync(fd),size:1,isFile:()=>true,mode:0o100600})};
 assert.throws(()=>readPrivateFile(good,{maxBytes:10,fsImpl:growing}),/retained_unreadable/,'a file larger than its stat says is bounded by the loop');
 // the descriptor, not the pathname, is validated: a swap after open cannot change the object that was checked
 let closed=0;const spy={...fs,closeSync:fd=>{closed++;return fs.closeSync(fd);}};
 readPrivateFile(good,{fsImpl:spy});assert.equal(closed,1);
 assert.throws(()=>readPrivateFile(open,{fsImpl:spy}),/retained_unreadable/);assert.equal(closed,2,'the descriptor is closed on every path');
 // the planner CLI emits no bytes and no synthetic switch
 fs.writeFileSync(path.join(dir,'next.json'),JSON.stringify(next));fs.writeFileSync(path.join(dir,'pins.json'),JSON.stringify(approved));fs.writeFileSync(path.join(dir,'freeze.json'),JSON.stringify(nextFreeze));
 const cli=(...extra)=>spawnSync(process.execPath,['scripts/personal-stage-a-cutover.mjs','plan-recovered',path.join(dir,'next.json'),'--retained',good,'--capture-sha256',captureSha256,'--pins',path.join(dir,'pins.json'),'--freeze',path.join(dir,'freeze.json'),...extra],{encoding:'utf8'});
 assert.equal(cli('--synthetic').status,2);assert.equal(cli('--package','x').status,2);assert.equal(cli('--apply').status,2);
 const production=cli();
 assert.notEqual(production.status,0,'the production CLI uses the fixed envelope, which this scratch capture cannot satisfy');
}

// ---- the closure fails closed and covers the recovery modules ----
{
 const closure=executionClosure();
 for(const file of ['src/personal-baseline-recovery-delta.js','src/personal-baseline-recovery.js','src/personal-baseline-recovery-capture.js','src/personal-baseline-stage-a-cutover.js'])assert.ok(closure.some(line=>line.startsWith(file+' ')),file+' is in the pinned closure');
 assert.throws(()=>executionClosure(undefined,{limit:3}),/closure_too_large/,'a closure that outgrows its bound is an error, never a silent truncation');
 assert.equal(executionClosure(undefined,{limit:closure.length}).length,closure.length,'a bound equal to the closure size is enough');
}
for(const fileName of ['src/worker.js','build.mjs'])assert.equal(/personal-baseline-recovery-delta|personal-baseline-stage-a-cutover/.test(fs.readFileSync(fileName,'utf8')),false,fileName);
console.log('personal-stage-a-recovered-cutover ok');
