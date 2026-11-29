// AIR-657: prediction_film_diagnostics resolves the requested spelling to its canonical Film and authorized storage ids, and computes queue membership by the rebuild's own contract.
// Every external read is a stub; the module under test is the shipped source.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const context=vm.createContext({Date,Map,Set,JSON,Promise,Object,Array,Number,String,Error,encodeURIComponent,decodeURIComponent});
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);

const QUEUE_KEY=vm.runInContext('predictionQueueKey',context),PROFILE_KEY=vm.runInContext('profileKey',context),strictFreshness=vm.runInContext('strictFreshness',context);
const same=(a,b,m)=>assert.equal(JSON.stringify(a),JSON.stringify(b),m);
const NOW=Date.parse('2026-11-29T08:00:00.000Z');
const PROFILE={version:3,profileHash:'hash-zz',updatedAt:'2026-11-29T07:00:00.000Z'};
const LID='AbCd1',TMDB='tmdb_603';
const queue=(extra={})=>({schemaVersion:3,profileVersion:3,profileHash:'hash-zz',programmeRunId:'run-zz',refreshedAt:'2026-11-29T08:00:00.000Z',hotPending:[],coldPending:[],pending:[],priority:{},priorityCount:0,retries:{},...extra});
const fingerprint={fingerprintSchemaVersion:1,fingerprintHash:'fp-zz'};

const world={queue:queue(),records:{},statements:0,fenceOk:true,resolution:null,resolver:true};
const aliasesOf=resolution=>{
 const a=resolution.authorized,over=new Set(resolution.aliasOverflow||[]);
 const lidOverflow=over.has('letterboxd_lid'),movieOverflow=over.has('tmdb_movie');
 return {storageIds:[...a.letterboxd_lid,...a.tmdb_movie.map(n=>'tmdb_'+n)].sort(),overflow:lidOverflow||movieOverflow};
};
const install=()=>{
 context.pinEpg=async env=>env;
 context.loadJSON=async(env,key)=>{
  if(key===QUEUE_KEY)return world.queue;
  if(key===PROFILE_KEY)return PROFILE;
  if(key==='programme.json')return {runId:'run-zz',films:[]};
  return null;
 };
 context.predictionFreshness=async(env,profile)=>strictFreshness(profile);
 context.readFilmState=async(env,id)=>{
  const record=world.records[id];
  if(record==='throw')throw new Error('unreadable');
  return record||{fingerprint:null,predictions:null};
 };
 if(world.resolver){
  context.FilmAggregateResolver={
   REQUEST_STATEMENT_BUDGET:40,IDENTITY_FENCE_STATEMENTS:1,
   createStatementBudget:()=>({reserve:()=>true}),
   resolveFilmIdentity:async()=>{world.statements++;return world.resolution;},
   fenceFilmIdentity:async()=>world.fenceOk?{ok:true}:{ok:false,reason:'identity_moved'},
  };
  context.FilmAggregate={aliases:aliasesOf};
 }else{delete context.FilmAggregateResolver;delete context.FilmAggregate;}
};
const found=(over={})=>({http:200,verdict:'found',filmId:'film:abc',redirectedFrom:[],authorized:{tmdb_movie:['603'],tmdb_tv:[],letterboxd_lid:[LID]},aliasOverflow:[],...over});
const diagnose=async(filmId,options=null)=>{install();return context.predictionFilmDiagnostic(await context.loadPredictionDiagnosticSnapshot({},filmId,options),filmId,NOW);};
const reset=()=>{world.queue=queue();world.records={};world.fenceOk=true;world.resolution=found();world.resolver=true;};

// 1. A tmdb_<n> request while the Prediction and the queue entry are stored under the Letterboxd id (the AIR-627 defect).
reset();
world.records[LID]={fingerprint,predictions:{current:{tasteProfileVersion:3,tasteProfileHash:'hash-zz',fingerprintHash:'fp-zz',fingerprintSchemaVersion:1,predictionPromptVersion:1}}};
world.queue=queue({hotPending:[LID],pending:[LID],priorityCount:1});
let out=await diagnose(TMDB);
assert.equal(out.filmId,TMDB);
assert.equal(out.storageId,LID);
assert.equal(out.identity.status,'present');
same([...out.identity.storageIds].sort(),[LID,TMDB].sort());
assert.equal(out.identity.pointer.record,LID);
assert.equal(out.identity.pointer.queue,LID);
assert.equal(out.fingerprint.presence,'recorded');
assert.equal(out.lane,'hot');
assert.equal(out.cause,'ready');
assert.equal(out.eligibleNow,true);
assert.equal(out.retry.classification,'not_recorded');

// 2. A redirected Film resolves to its survivor and names the chain.
reset();
world.resolution=found({verdict:'redirected',redirectedFrom:['film:old']});
world.records[TMDB]={fingerprint,predictions:null};
out=await diagnose(TMDB);
assert.equal(out.identity.status,'present');
same(out.identity.redirectedFrom,['film:old']);
assert.equal(out.identity.survivor,'film:abc');
assert.equal(out.storageId,undefined);
assert.equal(out.fingerprint.presence,'recorded');

// 3. Two aliases that both hold a record are never resolved by picking one.
reset();
world.records[LID]={fingerprint,predictions:null};
world.records[TMDB]={fingerprint:{...fingerprint,fingerprintHash:'other'},predictions:null};
out=await diagnose(TMDB);
assert.equal(out.identity.status,'conflict');
assert.equal(out.identity.reason,'multiple_pointers');
assert.equal(out.identity.pointer.record,'multiple');
assert.equal(out.fingerprint.presence,'unknown');
assert.equal(out.prediction.presence,'unknown');
// ... and two queue entries are a conflict, not a lane.
reset();
world.queue=queue({hotPending:[LID],coldPending:[TMDB],pending:[LID,TMDB],priorityCount:1});
out=await diagnose(TMDB);
assert.equal(out.identity.status,'conflict');
assert.equal(out.identity.reason,'multiple_queue_entries');
assert.equal(out.lane,'unknown');
assert.equal(out.eligibleNow,null);
assert.equal(out.cause,'identity_conflict');

// 4. A capped alias set (15 historical bridge keys, 8 read) is reported partial, never complete.
reset();
const lids=Array.from({length:8},(_,i)=>'Lid'+i);
world.resolution=found({authorized:{tmdb_movie:['603'],tmdb_tv:[],letterboxd_lid:lids},aliasOverflow:['letterboxd_lid']});
out=await diagnose(TMDB);
assert.equal(out.identity.status,'partial');
assert.equal(out.identity.reason,'alias_set_capped');
assert.equal(out.identity.storageIds.length,9);

// 5. Every other verdict is explicit.
for(const [verdict,reason,status] of [['absent',null,'none'],['retired','tmdb_retired','none'],['conflict','competing_owner','conflict'],['unverified','untrusted_only','conflict'],['cycle','redirect_cycle','conflict'],['unavailable','film_person_held','unavailable']]){
 reset();
 world.resolution={http:{absent:404,retired:410,conflict:409,unverified:409,cycle:409,unavailable:503}[verdict],verdict,reason};
 world.records[TMDB]={fingerprint,predictions:null};
 out=await diagnose(TMDB);
 assert.equal(out.identity.status,status,verdict);
 assert.equal(out.identity.reason,reason||verdict,verdict);
 same(out.identity.storageIds,[TMDB],verdict);
 assert.equal(out.fingerprint.presence,'recorded','the requested spelling is still read: '+verdict);
}

// 6. Authority moved or held during the read: the identity is unavailable and only the requested spelling is used.
reset();
world.fenceOk=false;
world.records[LID]={fingerprint,predictions:null};
world.queue=queue({hotPending:[LID],pending:[LID],priorityCount:1});
out=await diagnose(TMDB);
assert.equal(out.identity.status,'unavailable');
assert.equal(out.identity.reason,'identity_moved');
assert.equal(out.storageId,undefined);
assert.equal(out.fingerprint.presence,'not_recorded');
assert.equal(out.lane,'none');

// 7. The normal case: the requested spelling is the stored one and nothing else differs.
reset();
world.resolution=found({authorized:{tmdb_movie:[],tmdb_tv:[],letterboxd_lid:[LID]}});
world.records[LID]={fingerprint,predictions:null};
world.queue=queue({coldPending:[LID],pending:[LID]});
out=await diagnose(LID);
assert.equal(out.storageId,undefined);
assert.equal(out.identity.status,'present');
assert.equal(out.lane,'cold');
assert.equal(out.fingerprint.presence,'recorded');

// 8. Without the resolver (a build or a stand-in that lacks it) the answer is the legacy one plus an explicit unavailable identity.
reset();
world.resolver=false;
world.records[LID]={fingerprint,predictions:null};
out=await diagnose(LID);
assert.equal(out.identity.status,'unavailable');
assert.equal(out.identity.reason,'resolver_unavailable');
assert.equal(out.fingerprint.presence,'recorded');
// An unreadable record stays unavailable, not absent.
reset();
world.records[TMDB]='throw';
out=await diagnose(TMDB);
assert.equal(out.fingerprint.presence,'unknown');

// 9. Queue membership by the rebuild's own builder.
const membershipWorld={expected:{hotPending:[],coldPending:[],recoveryRevision:null},films:[],gate:null,pinned:{epgPin:{authority:'d1',programmeRunId:'run-zz'}},throws:false,builds:0};
const installMembership=()=>{
 context.queuePin=async()=>membershipWorld.pinned;
 context.queueAdvanceGate=()=>membershipWorld.gate;
 context.fingerprintRegistryDigests=async()=>({registry:'digest'});
 context.predictionRecoveryOverlay=async()=>({revision:1});
 context.buildPredictionQueue=async(env,report,trigger,previous,capture)=>{
  membershipWorld.builds++;
  if(membershipWorld.throws)throw new Error('unreadable');
  capture.films=membershipWorld.films;
  return membershipWorld.expected;
 };
};
const member=async(filmId)=>{installMembership();return diagnose(filmId,{filmMembership:true,now:NOW});};
const resetMember=()=>{reset();Object.assign(membershipWorld,{expected:{hotPending:[],coldPending:[],recoveryRevision:null},films:[],gate:null,pinned:{epgPin:{authority:'d1',programmeRunId:'run-zz'}},throws:false,builds:0});};

// Not requested: the rebuild is never run.
resetMember();installMembership();
out=await diagnose(TMDB);
assert.equal(out.membership,undefined);
assert.equal(membershipWorld.builds,0);

// Missing film context is explicit, never a negative.
resetMember();
out=await member(TMDB);
assert.equal(out.membership.status,'evaluated');
assert.equal(out.membership.filmContext,'film_context_missing');
assert.equal(out.membership.expectedLane,null);
assert.equal(out.membership.parity,'not_comparable');

// A Watchlist film outside the programme (recovery overlay) admitted hot by the rebuild while the stored queue has not yet seen it.
resetMember();
membershipWorld.films=[{id:LID}];
membershipWorld.expected={hotPending:[LID],coldPending:[],recoveryRevision:1};
world.queue=queue();
out=await member(TMDB);
assert.equal(out.membership.filmContext,'present');
assert.equal(out.membership.expectedLane,'hot');
assert.equal(out.membership.storedLane,'none');
assert.equal(out.membership.parity,'differs');
same(out.membership.expectedStorageIds,[LID]);

// Parity at the same generation.
resetMember();
membershipWorld.films=[{id:LID}];
membershipWorld.expected={hotPending:[LID],coldPending:[],recoveryRevision:1};
world.queue=queue({hotPending:[LID],pending:[LID],priorityCount:1});
out=await member(TMDB);
assert.equal(out.membership.parity,'match');
assert.equal(out.lane,'hot');

// A queue the rebuild would not keep (the gate) is reported, not compared.
resetMember();
membershipWorld.films=[{id:LID}];
membershipWorld.gate='recovery_changed';
membershipWorld.expected={hotPending:[LID],coldPending:[],recoveryRevision:2};
out=await member(TMDB);
assert.equal(out.membership.parity,'not_comparable');
assert.equal(out.membership.notComparableReason,'recovery_changed');

// Authority not d1, an unreadable source and a missing queue never become a negative.
resetMember();
membershipWorld.pinned={epgPin:{authority:'r2'}};
out=await member(TMDB);
assert.equal(out.membership.status,'not_comparable');
assert.equal(out.membership.reason,'epg_authority_not_d1');
resetMember();
membershipWorld.throws=true;
out=await member(TMDB);
assert.equal(out.membership.status,'unavailable');
assert.equal(out.membership.reason,'source_unreadable');
assert.equal(out.membership.expectedLane,null);

// Read only and bounded: the shipped diagnostics source never writes, and identity reads are the resolver's counted statements.
const source=fs.readFileSync('src/prediction-diagnostics.js','utf8');
assert.doesNotMatch(source,/\b(put|delete|saveJSON|storeJSON|fetch)\(/);
resetMember();
world.statements=0;
await diagnose(TMDB);
assert.equal(world.statements,1);
console.log('prediction-diagnostics-identity ok');
