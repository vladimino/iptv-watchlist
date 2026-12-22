import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-906: the Stage B Diary production operator seam. Scratch D1 over the real migration chain; an injected binding
// and the REAL shared adapter over a fake HTTP endpoint. No production read or write.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {canonicalJson} from '../src/personal-baseline.js';
import {assembleFreezeBundle,manifestDigest,DOCUMENT_KEYS} from '../src/personal-diary-freeze.js';
import {planDiaryBaseline,buildImportPackage} from '../src/personal-diary-import.js';
import {world,markerSql,sql,one,claimSql} from './personal-facts-support.mjs';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const AT='2026-12-21T00:00:00.000Z';
const FROZEN=T(7);
const hex=ch=>ch.repeat(64);
const sha=value=>createHash('sha256').update(value).digest('hex');
const EVENT='events/items/1733400000000-run1.json';
const viewing=(over={})=>({key:over.key??'viewing:1001',keyBasis:over.keyBasis??'viewing_id',viewingId:over.viewingId??'1001',identity:{type:'letterboxd_lid',value:over.lid??'lidA'},aliases:[{type:'letterboxd_slug',value:over.slug??'film-a',firstObservedAt:T(1)}],watchedDate:over.watchedDate??'2026-11-02',viewings:over.viewings??1,viewingsCertain:true,ratingAtEntry:over.ratingAtEntry??3,ratingsAtEntry:[over.ratingAtEntry??3],rewatch:over.rewatch??false,firstObservedAt:T(1),observedAt:T(2),page:1,changes:[],...over});
const dayViewing=()=>viewing({key:'day:lidA|2026-11-03',keyBasis:'identity_date',viewingId:null,watchedDate:'2026-11-03',viewings:2,rewatchRows:1,rewatchUnknownRows:0,rewatch:true});
function diaryDocs(){
 return {
  [DOCUMENT_KEYS.diaryHistory]:{schemaVersion:1,entries:{
   'viewing:1001':viewing(),
   'day:lidA|2026-11-03':dayViewing(),
   'viewing:1002':viewing({key:'viewing:1002',viewingId:'1002',lid:'lidB',slug:'film-b',watchedDate:'2026-11-04'}),
   'viewing:1099':viewing({key:'viewing:1099',viewingId:'1099',lid:'lidZ',slug:'film-z',watchedDate:'2026-11-05'}),
   'viewing:1088':viewing({key:'viewing:1088',viewingId:'1088',lid:'lidC',slug:'film-c',watchedDate:'2026-11-06'}),
  }},
  [DOCUMENT_KEYS.diaryState]:{schemaVersion:2,coverage:{newestWatchedDate:'2026-11-09',oldestWatchedDate:'2026-11-01',reachedEnd:false,window:'recent'},resumePage:3,lastAttemptAt:T(3),lastSuccessAt:T(3),lastOutcome:'partial',stopReason:'step_budget',counts:{pages:1,rows:50},writer:{runId:'r1',step:'diary'}},
  [DOCUMENT_KEYS.removalQueue]:{schemaVersion:2,droppedRefs:2,pausedUntil:T(8),pausedBy:'rate_limited',legacyLink:{ids:['lidA'],cursor:null,startedAt:T(2)},
   films:{
    lidA:{url:'https://letterboxd.com/film/film-a/',state:'pending',attempts:1,enqueuedAt:T(2),nextAttemptAt:T(4),lastAttemptAt:T(3),lastResult:'claimed',claim:{token:'tok1',at:T(3)},refs:[{eventKey:EVENT,sourceRunId:'run1',at:T(2),resolved:false}]},
    lidB:{url:'https://letterboxd.com/film/film-b/',state:'rated',attempts:1,enqueuedAt:T(1),nextAttemptAt:null,lastAttemptAt:T(2),lastResult:'diary',rating:4,checkedAt:T(2),legacy:true,legacyLink:{done:true,at:T(2),matched:0},refs:[]},
    lidZ:{url:'https://letterboxd.com/film/film-z/',state:'pending',attempts:0,enqueuedAt:T(5),nextAttemptAt:T(5),lastAttemptAt:null,lastResult:null,refs:[{eventKey:'events/items/1733500000000-run2.json',sourceRunId:'run2',at:T(5),resolved:false}]},
   }},
 };
}
const FILMS=['film:a','film:b'];
const scratch=(opts={})=>{
 const w=world({films:FILMS,stageA:true,stageB:false,...opts});
 sql(w.file,'UPDATE schema_contract SET version=73 WHERE id=1');
 if(opts.stageBClosed!==false)sql(w.file,markerSql('B',{state:'closed',generation:1,flip:null}));
 sql(w.file,claimSql('film:a','letterboxd','lidA')+claimSql('film:a','letterboxd','lidC')+claimSql('film:b','letterboxd','lidB')+claimSql('film:b','letterboxd','lidC',{trusted:0,conflicting:1}));
 return {...w,db:w.env.DB};
};
const loadDocs=(file,docs=diaryDocs())=>{
 for(const [key,value] of Object.entries(docs)){
  const body=JSON.stringify(value);
  sql(file,`INSERT INTO ratings_document VALUES ('${key}',0,'${body.replace(/'/g,"''")}','etag-${key.slice(-8)}','${T(1)}');`);
 }
};
const countOf=(file,table)=>one(file,'SELECT COUNT(*) AS n FROM '+table).n;
const store=()=>{const x=scratch();loadDocs(x.file);return x;};

const op=await import('../scripts/personal-diary-production.mjs');
const {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID}=await import('../scripts/published-epg-production.mjs');
const PIN=op.manifestSha256();
const argv=(...a)=>['node','op',...a];
const exec=(deps,...a)=>op.runPersonalDiaryProduction({argv:argv(...a),deps,env:{}});

{
 const pins=await exec(null);
 assert.equal(pins.exit,0);assert.equal(pins.result.offline,true);assert.equal(pins.result.liveExecution,false);assert.equal(pins.result.manifestSha256,PIN);
 for(const dep of ['scripts/personal-diary-production.mjs','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs','src/personal-diary-import.js','src/personal-diary-freeze.js','src/personal-baseline.js'])
  assert.ok(pins.result.dependencies.some(l=>l.startsWith(dep+' ')),'pinned '+dep);
}

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'personal-diary-op-'));
try{
 const mode=file=>fs.statSync(file).mode&0o777;
 {
  const w=store();
  const status=await exec({binding:w.db},'--status','--target','iptv');
  assert.equal(status.exit,0);assert.ok(status.result.facts.schemaVersion>=73);assert.equal(status.result.facts.ratings.open,true);
  assert.equal(status.result.writeState,'none');assert.equal(status.result.liveExecution,false);
 }
 {
  const w=store();
  const ro=op.guardedBinding(w.db,{writable:false});
  assert.throws(()=>ro.prepare("INSERT INTO personal_guard (id,ok) VALUES (1,1)"),e=>e.reason==='not_read_only');
  await assert.rejects(ro.batch([{text:"INSERT INTO personal_viewing (film_id) VALUES ('x')"}]),e=>e.reason==='not_read_only');
 }

 const freezeArgs=out=>['--freeze','--target','iptv','--out',out,'--id','freeze-906','--at',FROZEN,'--confirm','freeze','--manifest-sha256',PIN];
 const frozenStore=store();
 const rawFile=path.join(dir,'raw.json');
 {
  const frozen=await exec({binding:frozenStore.db},...freezeArgs(rawFile));
  assert.equal(frozen.exit,0,JSON.stringify(frozen.result));assert.equal(frozen.result.validated,true);assert.equal(frozen.result.liveExecution,false);
  assert.equal(mode(rawFile),0o600);assert.equal(frozen.result.rawSha256,sha(fs.readFileSync(rawFile)));
  assert.equal((await exec({binding:frozenStore.db},...freezeArgs(rawFile))).result.reason,'out_exists');
 }

 const raw=JSON.parse(fs.readFileSync(rawFile,'utf8'));
 const bundle=await assembleFreezeBundle(raw,{manifestId:'freeze-906',frozenAt:FROZEN});
 const plan=await planDiaryBaseline(bundle);
 const pkg=await buildImportPackage(plan,{at:AT,chunkStatements:24,manifestDigest:await manifestDigest(bundle)});
 assert.equal(pkg.chunks.at(-1).kind,'cursor');
 assert.ok(pkg.chunks.length>=2);
 const bundleFile=path.join(dir,'bundle.json'),planFile=path.join(dir,'plan.json'),pkgFile=path.join(dir,'package.json');
 fs.writeFileSync(bundleFile,JSON.stringify(bundle));fs.writeFileSync(planFile,JSON.stringify(plan));fs.writeFileSync(pkgFile,JSON.stringify(pkg));
 const pinsOf=()=>[
  '--raw',rawFile,'--raw-sha256',sha(fs.readFileSync(rawFile)),
  '--bundle',bundleFile,'--bundle-sha256',sha(fs.readFileSync(bundleFile)),
  '--plan',planFile,'--plan-sha256',sha(fs.readFileSync(planFile)),'--plan-digest',plan.digest,
  '--package',pkgFile,'--package-sha256',sha(fs.readFileSync(pkgFile)),'--package-digest',pkg.packageDigest,
  '--manifest-digest',pkg.manifestDigest,'--freeze-pins-sha256',op.freezePinsSha256(raw.pins.before),
  '--at',AT,'--frozen-at',FROZEN,'--id','freeze-906',
  '--chunk-statements',String(pkg.chunkStatements),'--chunk-count',String(pkg.chunks.length),
  '--manifest-sha256',PIN,
 ];
 const without=(list,flag)=>{const i=list.indexOf(flag);return [...list.slice(0,i),...list.slice(i+2)];};

 {
  const base=pinsOf();
  const missing=await exec(null,'--import-apply','--target','iptv',...without(base,'--freeze-pins-sha256'),'--confirm','apply','--receipts',path.join(dir,'no-go.jsonl'));
  assert.equal(missing.exit,2);assert.equal(missing.result.reason,'go_pins_required');assert.equal(missing.result.liveExecution,false);assert.equal(missing.result.writes,false);
  const noConfirm=await exec(null,'--import-apply','--target','iptv',...base,'--receipts',path.join(dir,'no-confirm.jsonl'));
  assert.equal(noConfirm.exit,2);assert.equal(noConfirm.result.reason,'confirm');assert.equal(noConfirm.result.writes,false);
  let requests=0;const noNetwork=async()=>{requests++;throw new Error('no request expected');};
  const local=(...a)=>op.runPersonalDiaryProduction({argv:argv(...a),env:{},fetchImpl:noNetwork});
  assert.equal((await local('--import-apply','--target','iptv',...base.slice(0,-1),hex('0'),'--confirm','apply','--receipts',path.join(dir,'bad-pin.jsonl'))).result.reason,'pin_mismatch');
  assert.equal(requests,0);
  const wrongPins=[...base];wrongPins[wrongPins.indexOf('--freeze-pins-sha256')+1]=hex('0');
  assert.equal((await exec({binding:store().db},'--import-check','--target','iptv',...wrongPins)).result.reason,'freeze_pins_mismatch');
  const wrongDigest=[...base];wrongDigest[wrongDigest.indexOf('--package-digest')+1]=hex('1');
  assert.equal((await exec({binding:store().db},'--import-check','--target','iptv',...wrongDigest)).result.reason,'package_digest_mismatch');
 }

 let seq=0;const rc=()=>path.join(dir,'receipts-'+(seq++)+'.jsonl');
 const check=deps=>exec(deps,'--import-check','--target','iptv',...pinsOf());
 const apply=(deps,...extra)=>{const file=rc();return exec(deps,'--import-apply','--target','iptv',...pinsOf(),'--confirm','apply','--receipts',file,...extra).then(r=>({...r,file}));};
 const receiptsOf=file=>fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));

 {
  const closed=scratch({stageA:false});loadDocs(closed.file);
  const refused=await apply({binding:closed.db});
  assert.equal(refused.result.reason,'stage_a_not_open');assert.equal(refused.result.writeState,'none');assert.equal(countOf(closed.file,'personal_viewing'),0);
  const flipped=store();sql(flipped.file,"UPDATE personal_stage SET state='open',flip_generation=1 WHERE stage='B'");
  const flip=await apply({binding:flipped.db});
  assert.equal(flip.result.reason,'stage_b_flipped');assert.equal(countOf(flipped.file,'personal_viewing'),0);
  const held=store();sql(held.file,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
  assert.equal((await apply({binding:held.db})).result.reason,'ratings_authority_not_open');
 }

 {
  const w=store();
  const ready=await check({binding:w.db});assert.equal(ready.exit,0,JSON.stringify(ready.result));assert.equal(ready.result.verdict,'ready');assert.equal(ready.result.liveExecution,false);
  const factsBefore=countOf(w.file,'personal_fact');
  const first=await apply({binding:w.db},'--stop-after','1');
  assert.equal(first.exit,0,JSON.stringify(first.result));assert.equal(first.result.verdict,'bounded_partial');assert.equal(first.result.writeState,'committed');
  assert.equal(receiptsOf(first.file).length,1);assert.equal(mode(first.file),0o600);
  const rest=await apply({binding:w.db});
  assert.equal(rest.exit,0,JSON.stringify(rest.result));assert.equal(rest.result.verdict,'applied');assert.equal(rest.result.complete,true);
  assert.equal(rest.result.cursorLast,true);assert.equal(rest.result.acceptance.complete,true);
  assert.equal(countOf(w.file,'personal_viewing'),plan.viewings.length);
  assert.equal(countOf(w.file,'personal_diary_cursor'),1);
  assert.equal(countOf(w.file,'personal_fact'),factsBefore,'G2 Stage B writes no fact row');
  assert.equal(one(w.file,"SELECT state,flip_generation FROM personal_stage WHERE stage='B'").state,'closed');
  assert.equal(one(w.file,"SELECT flip_generation FROM personal_stage WHERE stage='B'").flip_generation,null);
  const done=await check({binding:w.db});assert.equal(done.exit,0);assert.equal(done.result.verdict,'applied');
  const replay=await apply({binding:w.db});assert.equal(replay.exit,0);assert.equal(replay.result.writeState,'none');
 }

 {
  const w=store();assert.equal((await apply({binding:w.db})).exit,0);
  sql(w.file,"INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:a','viewing:extra','viewing_id','9','2026-11-02',1,1,3,'[3]','false',0,0,'lidA','[]','[]','2026-01-01T10:00:00.000Z','2026-01-02T10:00:00.000Z',1,1,'2026-12-21T00:00:00.000Z')");
  const extra=await check({binding:w.db});assert.equal(extra.exit,3);assert.equal(extra.result.reason,'acceptance_failed');
 }

 const env={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'tok-secret'};
 const fakeD1=(w,{failWrite=null,bookmarkFail=null,readFail=null}={})=>{
  const log={writes:0,reads:0,bookmarks:0,requests:0,bodies:[]};
  const reply=(body,status=200)=>({ok:status<400,status,json:async()=>body});
  const fetchImpl=async(url,init)=>{
   log.requests++;
   const u=new URL(url),method=init.method||'GET';
   if(u.pathname.endsWith('/time_travel/bookmark')){log.bookmarks++;return bookmarkFail&&bookmarkFail(log.bookmarks)?reply({},500):reply({success:true,result:{bookmark:'bm'+log.bookmarks}});}
   if(method==='GET')return reply({success:true,result:{uuid:PRODUCTION_DATABASE_ID,name:'iptv'}});
   const body=JSON.parse(init.body);
   if(body.batch){
    const items=body.batch.map(x=>x.sql.replace(/;\s*$/,''));
    if(items.every(t=>/^\s*SELECT/i.test(t))){log.reads++;if(readFail&&readFail(log))return reply({},500);return reply({success:true,result:items.map(t=>({success:true,results:w.db.sql(t),meta:{rows_written:0}}))});}
    log.writes++;log.bodies.push(items);
    const fault=failWrite&&failWrite(log.writes,items);
    if(fault==='refuse')return reply({success:false,errors:[{message:'D1_ERROR: statement refused'}]},400);
    if(fault==='drop')throw new Error('request timed out');
    try{await w.db.batch(items.map(text=>({text})));}catch(error){return reply({success:false,errors:[{message:'D1_ERROR: '+String(error.message).slice(0,80)}]},400);}
    if(fault==='lost')return reply({},502);
    return reply({success:true,result:items.map(()=>({success:true}))});
   }
   log.reads++;if(readFail&&readFail(log))return reply({},500);
   return reply({success:true,result:[{success:true,results:w.db.sql(body.sql.replace(/;\s*$/,'')),meta:{rows_written:0}}]});
  };
  return {fetchImpl,log};
 };
 const prod=(w,opts={},...extra)=>{const fake=fakeD1(w,opts);const file=rc();return op.runPersonalDiaryProduction({argv:argv('--import-apply','--target','iptv',...pinsOf(),'--confirm','apply','--receipts',file,...extra),env,fetchImpl:fake.fetchImpl}).then(r=>({...r,file,log:fake.log}));};
 {
  const w=store();
  const r=await prod(w);
  assert.equal(r.exit,0,JSON.stringify(r.result));assert.equal(r.result.verdict,'applied');assert.equal(r.log.writes,pkg.chunks.length);
  for(const batch of r.log.bodies){
   assert.ok(/^INSERT INTO personal_guard\b/.test(batch[0]),'every batch opens with the guard');
   assert.ok(batch.slice(1).every(t=>/^INSERT INTO /.test(t)||/^UPDATE personal_removal_control\b/.test(t)),'create-only inserts or the seed CAS');
   assert.ok(batch.every(t=>!/ON CONFLICT(?!\(id\))/i.test(t)||/personal_guard/.test(t)));
  }
  assert.equal(r.result.bookmarkBefore,'bm1');assert.ok(r.result.bookmarkAfter);assert.ok(!JSON.stringify(r).includes('tok-secret'));
  assert.equal(one(w.file,'SELECT resume_page FROM personal_diary_cursor WHERE id=1').resume_page,3);
 }
 {
  const w=store();const r=await prod(w,{failWrite:n=>n===1?'refuse':null});
  assert.equal(r.exit,3);assert.equal(r.result.reason,'chunk_failed');assert.equal(r.result.writeState,'none');assert.equal(r.log.writes,1);
  assert.equal(countOf(w.file,'personal_viewing'),0);
 }
 {
  const w=store();const r=await prod(w,{failWrite:n=>n===1?'lost':null});
  assert.equal(r.exit,3);assert.equal(r.result.reason,'lost_reply_applied_after_error');assert.equal(r.result.writeState,'partial');assert.equal(r.log.writes,1);
 }
 {
  const w=store();const r=await prod(w,{failWrite:n=>n===1?'drop':null});
  assert.equal(r.exit,3);assert.equal(r.result.reason,'chunk_outcome_unknown');assert.equal(r.result.writeState,'unknown');assert.equal(r.result.writes,null);assert.equal(r.result.retry,false);
 }
 {
  const w=store();const fake=fakeD1(w);
  const r=await op.runPersonalDiaryProduction({argv:argv('--import-apply','--target','iptv',...pinsOf().slice(0,-1),hex('0'),'--confirm','apply','--receipts',rc()),env,fetchImpl:fake.fetchImpl});
  assert.equal(r.result.reason,'pin_mismatch');assert.equal(fake.log.requests,0);
 }

 const proc=(...a)=>spawnSync(process.execPath,['scripts/personal-diary-production.mjs',...a],{encoding:'utf8',env:{PATH:process.env.PATH}});
 {
  const pr=proc();assert.equal(pr.status,0);const printed=JSON.parse(pr.stdout);
  assert.equal(printed.manifestSha256,PIN);assert.equal(printed.liveExecution,false);
  assert.equal(proc('--status').status,2);
  const noGo=proc('--import-apply','--target','iptv','--confirm','apply','--manifest-sha256',PIN,'--receipts','r');
  assert.equal(noGo.status,2);assert.equal(noGo.stderr.trim(),'go_pins_required');
  assert.equal(JSON.parse(noGo.stdout).liveExecution,false);
 }
}finally{fs.rmSync(dir,{recursive:true,force:true});}

const refs=fs.readdirSync('src').filter(f=>f.endsWith('.js')&&/personal-diary-production/.test(fs.readFileSync('src/'+f,'utf8')));
assert.deepEqual(refs,[]);
assert.ok(!/personal-diary-production/.test(fs.readFileSync('build.mjs','utf8')));
assert.ok(!/personal-diary-production/.test(fs.readFileSync('src/worker.js','utf8')));
assert.equal(canonicalJson({b:1,a:2}),canonicalJson({a:2,b:1}));
console.log('personal-diary-production: ok');
