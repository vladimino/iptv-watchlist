import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903: Stage A catch-up, parity and the atomic flip. Scratch SQLite on the real migration chain. No production call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {planPersonalBaseline,sectionDigest} from '../src/personal-baseline.js';
import {assembleFreezeBundle,rowSetDigest,DOCUMENT_KEYS,RECORD_PREFIX} from '../src/personal-baseline-freeze.js';
import {buildImportPackage,createImportRun} from '../src/personal-baseline-import.js';
import {readFilms,writeObservation,observe} from '../src/personal-facts.js';
import {sliceFenceStatement} from '../src/ratings-d1.js';
import {readPersonalConsumerAuthority} from '../src/personal-consumers.js';
import {planStageACutover,applyCatchUp,classifyAttempt,proveParity,flipStageA,SYNTHETIC,PersonalCutoverError} from '../src/personal-baseline-stage-a-cutover.js';
import {paintFacts,writeObservations} from '../src/personal-stage-a-route.js';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {flipReadback,executionClosure,acceptCutover,intentFromReceipt} from '../scripts/personal-stage-a-production.mjs';
import {world,sql,rows} from './personal-facts-support.mjs';
import {LISTING_SQL} from './personal-g1-numbered.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const SCAN_AT=T(3);
const AT='2026-12-15T12:00:00.000Z';
const hex=ch=>ch.repeat(64);
const obs=async(factKey,fact,value,observedAt,source,{sourceRef=null,ingestedAt=null}={})=>{const o=await observe({factKey,fact,value,observedAt,source,sourceRef});return ingestedAt?{...o,ingestedAt}:o;};
const claim=(filmId,scheme,value)=>({film_id:filmId,scheme,value,trusted:1,conflicting:0});
const docRows=(key,value,etag='e1',size=4000)=>{const body=JSON.stringify(value);const out=[];for(let i=0,p=0;i<Math.max(body.length,1);i+=size,p++)out.push({key,part:p,body:body.slice(i,i+size),etag});return out;};

async function rawLegacy({later=false}={}){
 const aRating=await obs('tmdb-101','rating',4,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const newer=later?await obs('tmdb-101','rating',4.5,T(6),'owner'):aRating;
 const aWatched=await obs('tmdb-101','watched',true,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const history=[{kind:'first_observed',recordedAt:T(3),value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',sourceRef:'scan1',observationId:aRating.observationId,previous:null}];
 if(later)history.push({kind:'changed',recordedAt:T(6),value:4.5,observedAt:T(6),source:'owner',sourceRef:null,observationId:newer.observationId,previous:{value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',observationId:aRating.observationId}});
 const records={
  'tmdb-101':{schemaVersion:1,factKey:'tmdb-101',links:{letterboxd:'aaa',tmdb:'101'},rating:newer,watched:aWatched,ratingHistory:history},
 };
 const documents=[
  ...docRows(DOCUMENT_KEYS.links,{'letterboxd:aaa':'tmdb-101','tmdb:101':'tmdb-101'}),
  ...docRows(DOCUMENT_KEYS.filmsListScan,{schemaVersion:1,scanId:'scan1',observedAt:SCAN_AT,total:1,films:{aaa:4}},'e2',40),
  ...Object.entries(records).flatMap(([k,v])=>docRows(RECORD_PREFIX+k+'.json',v,'r-'+k)),
 ];
 const claims=[claim('film:a','letterboxd','aaa'),claim('film:a','tmdb','101')];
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
const planOf=async(raw,id)=>planPersonalBaseline(await bundleOf(raw,id));

const base=await planOf(await rawLegacy(),'base');
const next=await planOf(await rawLegacy({later:true}),'next');
await assert.rejects(planStageACutover(base,next,{}),e=>e instanceof PersonalCutoverError&&e.code==='generation_unpinned');
await assert.rejects(planStageACutover(base,next,{approved:{ratingsGeneration:7,listing:{generation:1,capturedThrough:1,pointerVersion:1,legacyFacts:[]}}}),e=>e.code==='package_required');
await assert.rejects(planStageACutover(base,next,{synthetic:true,approved:{ratingsGeneration:7,listing:{generation:1,capturedThrough:1,pointerVersion:1,legacyFacts:[]}}}),e=>e.code==='synthetic_refused');
const blocked=JSON.parse(JSON.stringify(next));
blocked.plannedHistory.shift();
{const {digest:_ignored,...rest}=blocked;blocked.digest=await sectionDigest(rest);}

const {file,env}=world({films:['film:a'],stageA:false});
const pointerVersion=rows(file,'SELECT version FROM watchlist_current WHERE id=1')[0].version;
const stageImage={B:{n:1,state:'closed',generation:0,flip:null},C:{n:0,state:'closed',generation:0,flip:null}};
const approved={ratingsGeneration:7,listing:{generation:1,capturedThrough:pointerVersion,pointerVersion,legacyFacts:[]},stages:stageImage};
const cutover=await planStageACutover(base,next,{synthetic:SYNTHETIC,approved});
assert.equal(cutover.delta.safeForCatchUp,true);
assert.equal(cutover.delta.rows.facts.changed,1);
await assert.rejects(planStageACutover(base,blocked,{synthetic:SYNTHETIC,approved}),e=>e.code==='delta_blocked');
const db=env.DB;
const pkg=await buildImportPackage(base,{at:AT,manifestDigest:null});
const nextFreeze=await bundleOf(await rawLegacy({later:true}),'next');
const verified=await planStageACutover(base,next,{approved,baselinePackage:pkg,nextFreeze});
await assert.rejects(planStageACutover(base,next,{approved:{...approved,ratingsGeneration:9},baselinePackage:pkg,nextFreeze}),e=>e.code==='freeze_generation_mismatch');
const round=JSON.parse(JSON.stringify(verified));
assert.equal(round.baselinePackage.packageDigest,pkg.packageDigest);
assert.equal(round.plan.packageDigest,pkg.packageDigest);
assert.equal(round.plan.digest,verified.plan.digest);
const other=await buildImportPackage(next,{at:AT,manifestDigest:null});
await assert.rejects(planStageACutover(base,next,{approved,baselinePackage:other}),e=>e.code==='package_plan_mismatch');
const mutated=JSON.parse(JSON.stringify(pkg));
mutated.chunks[0].digest='0'.repeat(64);
await assert.rejects(planStageACutover(base,next,{synthetic:SYNTHETIC,approved,baselinePackage:mutated}),e=>e.code==='chunk_digest_mismatch'||e.code==='package_content_mismatch');
assert.ok((await (await createImportRun(pkg,base,{packageDigest:pkg.packageDigest})).runAll(db)).every(r=>r.outcome==='applied'));
sql(file,'UPDATE ratings_domain_authority SET generation=7 WHERE id=1');
const beforeRead=(await readFilms(env,['film:a']))[0];
assert.equal(beforeRead.coverage.state,'unavailable');
assert.equal(beforeRead.rating.state,'unknown');
await assert.rejects(writeObservation(env,{filmId:'film:a',kind:'rating',observation:await obs('tmdb-101','rating',5,T(9),'owner'),sourceKey:'tmdb:101'}),e=>e.code==='stage_not_open');
const closureDigest=createHash('sha256').update(executionClosure().join('\n')).digest('hex');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stage-a-'));
fs.writeFileSync(path.join(dir,'base.json'),JSON.stringify(base));
fs.writeFileSync(path.join(dir,'next.json'),JSON.stringify(next));
fs.writeFileSync(path.join(dir,'pins.json'),JSON.stringify(approved));
fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify(pkg));
fs.writeFileSync(path.join(dir,'freeze.json'),JSON.stringify(nextFreeze));
const cli=spawnSync(process.execPath,['scripts/personal-stage-a-cutover.mjs','plan',path.join(dir,'base.json'),path.join(dir,'next.json'),'--pins',path.join(dir,'pins.json'),'--package',path.join(dir,'package.json'),'--freeze',path.join(dir,'freeze.json')],{encoding:'utf8'});
assert.equal(cli.status,0,cli.stderr);
const emitted=JSON.parse(cli.stdout);
assert.equal(emitted.plan.digest,round.plan.digest);
await acceptCutover(emitted,{expectDigest:emitted.plan.digest,closureDigest});
await acceptCutover(round,{expectDigest:round.plan.digest,closureDigest});
await assert.rejects(acceptCutover(round,{expectDigest:round.plan.digest,closureDigest:'0'.repeat(64)}),e=>e.message==='closure_mismatch');
const batches=[];
const lostPath=path.join(dir,'lost-before.jsonl');
const lostFd=fs.openSync(lostPath,'wx',0o600);
const lostBefore={prepare:text=>db.prepare(text),async batch(){const error=new Error('lost before commit');error.code='outcome_unknown';throw error;}};
await assert.rejects(applyCatchUp(lostBefore,round,{at:AT,onBatch:batch=>fs.writeSync(lostFd,JSON.stringify({at:AT,batch})+'\n')}));
fs.closeSync(lostFd);
const lostIntent=intentFromReceipt(fs.readFileSync(lostPath,'utf8'));
assert.equal(await classifyAttempt(db,lostIntent),'unknown');
const first=await applyCatchUp(db,round,{at:AT,onBatch:batch=>batches.push(batch)});
const intent=batches.find(batch=>batch.phase==='intent'&&batch.items?.length);
assert.ok(intent.items.every(item=>item.table&&item.key&&item.expect&&Object.hasOwn(item,'preimage')));
assert.equal(await classifyAttempt(db,intent),'applied_after_error');
const changed=intent.items.find(item=>item.preimage&&JSON.stringify(item.preimage)!==JSON.stringify(item.expect));
assert.ok(changed);
assert.equal(await classifyAttempt(db,{items:[{...changed,expect:changed.preimage,preimage:changed.expect}]}),'unknown');
assert.equal(await classifyAttempt(db,{provedNoncommit:true,items:[{...changed,expect:{...changed.expect,value:-1},preimage:changed.expect}]}),'not_applied');
assert.equal(await classifyAttempt(db,{items:[{table:'personal_fact',key:{film_id:'film:missing',kind:'rating'},expect:{value:1},preimage:null}]}),'unknown');
assert.equal(await classifyAttempt(db,{provedNoncommit:true,items:[{table:'personal_fact',key:{film_id:'film:missing',kind:'rating'},expect:{value:1},preimage:null}]}),'not_applied');
assert.equal(await classifyAttempt(db,{items:[{table:'personal_lineage',key:{legacy_key:'letterboxd:aaa'},expect:{film_id:'film:a',manifest_id:'not-the-imported-manifest'},preimage:{film_id:'film:a',manifest_id:'base'}}]}),'unknown');
const receipt=batches.filter(batch=>batch.phase==='intent').map(batch=>JSON.stringify({at:AT,batch})).join('\n')+'\n';
const durable=intentFromReceipt(receipt);
assert.equal(durable?.digest,batches.filter(batch=>batch.phase==='intent').at(-1).digest);
assert.ok(durable.items.length);
assert.equal(batches.filter(batch=>batch.phase==='committed').length,batches.filter(batch=>batch.phase==='intent').length);
assert.ok(first.written>0);
const again=await applyCatchUp(db,cutover,{at:AT});
assert.equal(again.written,0);
const parity=await proveParity(db,cutover);
assert.equal(parity.ok,true,JSON.stringify(parity.mismatches));
sql(file,`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','closed',0,NULL,'${AT}');`);
await assert.rejects(flipStageA(db,cutover,{at:AT}),e=>e.code==='listing_not_sealed');
sql(file,LISTING_SQL);
sql(file,`INSERT INTO watchlist_listing_capability (id,mode,generation,captured_through,updated_at) VALUES (1,'sealed',1,${pointerVersion},'${AT}');`);
const movedClaims={prepare(text){const stmt=db.prepare(text);if(text.includes('FROM film_person_authority'))return {bind(){return this;},async first(){return {mode:'r2',cutover:'open',generation:9};},async all(){return {results:[]};},async run(){return {};}};return stmt;},batch:list=>db.batch(list)};
await assert.rejects(flipStageA(movedClaims,round,{at:AT}),e=>e.code==='claims_moved');
const generationBefore=rows(file,'SELECT generation FROM ratings_domain_authority')[0].generation;
const racing={prepare:sql=>db.prepare(sql),batch(list){sql(file,'UPDATE ratings_domain_authority SET generation=generation+9 WHERE id=1');return db.batch(list);}};
await assert.rejects(flipStageA(racing,cutover,{at:AT}),e=>e.code==='ratings_generation_moved');
sql(file,`UPDATE ratings_domain_authority SET generation=${generationBefore} WHERE id=1`);
const flipped=await flipStageA(db,round,{at:AT});
assert.equal(flipped.outcome,'flipped');
assert.equal(flipped.generation,1);
const b=rows(file,"SELECT state,generation,flip_generation FROM personal_stage WHERE stage='B'")[0];
assert.equal(b.state,'closed');assert.equal(b.flip_generation,null);
assert.equal(rows(file,'SELECT generation FROM ratings_domain_authority')[0].generation,8);
const after=(await readFilms(env,['film:a']))[0];
assert.equal(after.rating.state,'known');assert.equal(after.rating.value,4.5);
sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','tmdb','101',1,0),('film:a','letterboxd','aaa',1,0);");
const painted=await paintFacts(env,{'tmdb_101':{watched:false,actualRating:1,watchlist:true}});
const added=await paintFacts(env,{});
assert.equal(painted['tmdb_101'].actualRating,4.5);
assert.equal(painted['tmdb_101'].watched,true);
assert.equal(painted['tmdb_101'].watchlist,true);
assert.equal(added['tmdb_101'].actualRating,4.5);
assert.equal(added['tmdb_101'].watched,true);
await assert.rejects(writeObservations(env,{factKey:'tmdb:101',links:{tmdb:'101'},observations:[],extra:[['UPDATE personal_guard SET ok=0 WHERE id=1',[]]]}),e=>/CHECK constraint failed/i.test(String(e.message)));
assert.equal(after.coverage.state,'complete');
assert.equal((await readPersonalConsumerAuthority(env)).authority,'d1');
await assert.rejects(db.batch([db.prepare(sliceFenceStatement('A')[0]).bind('A')]),e=>/CHECK constraint failed/i.test(String(e.message)));
const replay=await flipStageA(db,cutover,{at:AT});
assert.equal(replay.outcome,'already_open');
await assert.rejects(applyCatchUp(db,cutover,{at:AT}),e=>e.code==='catchup_after_flip');
sql(file,"UPDATE personal_stage SET state='held' WHERE stage='A'");
assert.equal((await readPersonalConsumerAuthority(env)).authority,'unavailable');
await assert.rejects(flipStageA(db,cutover,{at:AT}),e=>e.code==='roll_forward_only');
for(const fileName of ['src/worker.js','build.mjs'])assert.equal(fs.readFileSync(fileName,'utf8').includes('personal-baseline-stage-a-cutover'),false,fileName);
const expectedFlip={flipGeneration:1,compatGeneration:8,compatBefore:7,preimage:{state:'closed',generation:0,flip_generation:null},provedNoncommit:false};
assert.equal(flipReadback({stage:{state:'open',generation:1,flip_generation:1},ratings:{generation:8},expected:expectedFlip}),'applied_after_error');
assert.equal(flipReadback({stage:{state:'open',generation:1,flip_generation:1},ratings:{generation:8},expected:{...expectedFlip,flipGeneration:8}}),'unknown');
assert.equal(flipReadback({stage:{state:'closed',generation:0,flip_generation:null},ratings:{generation:7},expected:expectedFlip}),'unknown');
assert.equal(flipReadback({stage:{state:'closed',generation:0,flip_generation:null},ratings:{generation:7},expected:{...expectedFlip,provedNoncommit:true}}),'not_applied');
assert.ok(executionClosure().some(line=>line.startsWith('scripts/personal-stage-a-production.mjs ')));
console.log('personal-stage-a-cutover ok');
