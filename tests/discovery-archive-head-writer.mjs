// AIR-1059: the real planner, seal, 409 guards and owner operator against discovery_authority.archive_head_state. State `r2` (and absent columns) is today's
// behaviour; the cutover runs step by step; with the head in D1 the CAS, lost response, replay, race, held, old-writer and fail-closed cases are exercised.
// Sqlite stand-in of D1 and an in-memory bucket; no Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {context,call,sql,world,envOf,bootstrap,commit,runId,r2Union,plain,POINTER} from './discovery-bounded-lib.mjs';

const TOMBSTONE='retired-d1-head',sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const manifestKey=id=>'epg/discovery-archive/v1/manifests/'+id+'.json';
const operator=(env,args)=>call('handleDiscoveryArchiveHeadOperatorTool')(env,args).then(answer=>plain(answer.body));
const head=state=>sql(state.file,'SELECT archive_head_state AS state, archive_manifest_id AS manifestId, archive_manifest_sha256 AS sha256, archive_revision AS revision FROM discovery_authority')[0];
const marker=state=>sql(state.file,'SELECT generation, programme_run_id AS run FROM discovery_authority')[0];
const pointerId=state=>state.bkt.json(POINTER).manifestId;
const archiveKeys=state=>[...state.bkt.objects.keys()].filter(key=>key.startsWith('epg/discovery-archive/')).sort();
const quiet=state=>state.bkt.put('sync.json',JSON.stringify({runId:runId(0),stage:'complete'}));
// The published EPG authority of a D1 publication: the generation and run the head advance is bound to.
function published(state){
 context.PublishedEpg={
  async readAuthority(){return {cutover:'open',mode:'d1'};},
  async currentGeneration(){return state.published?{programmeRunId:state.published.programmeRunId,generation:state.generation,phase:'published',fence:state.published.fence}:null;},
 };
 sql(state.file,"UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+state.published.programmeRunId+"', generation="+state.generation+" WHERE id=1");
}
const columns=state=>sql(state.file,fs.readFileSync('migrations/0097_discovery_archive_head.sql','utf8').split('\n').filter(line=>line.startsWith('ALTER TABLE discovery_authority')).join('\n').replace(/;\s*$/,''));
async function day(state,n,options){
 if(state.hasPublishedTable)published(state);
 return commit(state,n,undefined,options);
}
async function make({schema=true,days=4}={}){
 const state=world();await bootstrap(state,0);state.hasPublishedTable=true;published(state);
 if(schema)columns(state);
 for(let n=1;n<=days;n++)assert.equal((await day(state,n)).done,true);
 return state;
}
const parity=state=>{const {map}=r2Union(state);assert.deepEqual(plain([...map.keys()].sort()),plain(state.full.map(item=>item.key).sort()),'active plus archive hold every key');};
const stops=async(state,n,match,label,options={})=>{
 const before={archive:archiveKeys(state),run:state.published.programmeRunId,head:state.schema===false?null:head(state)};
 const {error}=await day(state,n,{...options,expectThrow:true});
 assert.ok(match(error),label+': '+error.message+' '+(error.code||'')+' '+(error.reason||''));
 assert.equal(state.published.programmeRunId,before.run,label+': nothing published');
 return {before,error};
};
const code=(value,reason)=>error=>error.code===value&&(reason===undefined||error.reason===reason);
// Every statement of the head row goes through `intercept`.
const withDb=(state,intercept)=>{state.envFactory=(s,mode)=>{const env=envOf(s,mode);env.DB=intercept(env.DB);return env;};};

// ---- Inert: absent columns and state 'r2' do the same writes; neither sends a sha256 put option nor touches the head. ----
const shape=key=>key.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g,'*');
async function trace(schema){
 const state=world();await bootstrap(state,0);state.hasPublishedTable=true;published(state);if(schema)columns(state);
 const writes=[];state.bkt.onPut=async(key,options)=>{writes.push([shape(key),options?.onlyIf?Object.keys(options.onlyIf).join():'',Object.hasOwn(options||{},'sha256')]);};
 for(let n=1;n<=4;n++)await day(state,n);
 return {state,writes};
}
{
 const absent=await trace(false),r2=await trace(true);
 assert.deepEqual(r2.writes,absent.writes,'state r2 writes exactly what the schema without the columns writes');
 assert.ok(r2.writes.every(entry=>entry[2]===false),'no sha256 put option on the R2 arm');
 assert.ok(r2.writes.some(entry=>entry[0]===POINTER&&entry[1]==='etagMatches'),'the pointer still moves by etag');
 assert.deepEqual(plain(r2Union(r2.state).doc.items),plain(r2Union(absent.state).doc.items));
 assert.deepEqual(head(r2.state),{state:'r2',manifestId:null,sha256:null,revision:0});
 parity(r2.state);
 assert.equal((await operator(envOf(absent.state),{mode:'status'})).reason,'archive_head_schema_absent');
}

// ---- A failed head read is a failure; it never selects R2. ----
{
 const state=await make({days:2});let pointerReads=0;const get=state.bkt.get.bind(state.bkt);
 state.bkt.get=async(key,...rest)=>{if(key===POINTER)pointerReads++;return get(key,...rest);};
 withDb(state,db=>({...db,prepare(text){if(/archive_head_state/.test(text))throw new Error('D1_ERROR: network connection lost');return db.prepare(text);}}));
 await stops(state,3,code('discovery_unavailable'),'failed head read');
 assert.equal(pointerReads,0);
}

// ---- The cutover, step by step, with every writer fail-closed between the steps. ----
const state=await make();
const env=()=>envOf(state);
await quiet(state);
const baseline=pointerId(state);
{
 const puts=state.bkt.puts.length,status=await operator(env(),{}),dry=await operator(env(),{mode:'dry_run'});
 assert.equal(status.nextStep,'hold');assert.equal(dry.nextStep,'hold');assert.deepEqual(dry.blockers,[]);
 assert.equal(dry.baseline.sha256,sha(state.bkt.objects.get(manifestKey(baseline)).bytes));assert.ok(dry.baseline.segments>0);
 assert.equal(state.bkt.puts.length,puts,'status and dry run write no object');assert.equal(head(state).state,'r2');
 const pins={mode:'apply',confirmGo:true,requestId:'request-0001',...dry.expect};
 assert.equal((await operator(env(),{...pins,confirmGo:false})).reason,'confirm_required');
 assert.equal((await operator(env(),{...pins,expectedRevision:9})).reason,'expect_pins_moved');
 assert.equal((await operator(env(),{...pins,expectedPointer:'other'})).reason,'expect_pins_moved');
 await state.bkt.put('sync.json',JSON.stringify({runId:runId(4),stage:'epg'}));
 assert.deepEqual((await operator(env(),pins)).blockers,['epg_seal_running']);
 await quiet(state);
 const damaged=state.bkt.json(manifestKey(baseline)).segments.find(entry=>entry.object).object,saved=state.bkt.objects.get(damaged);
 state.bkt.objects.delete(damaged);
 assert.deepEqual((await operator(env(),pins)).blockers,['segment_missing']);
 state.bkt.objects.set(damaged,saved);
 assert.equal(head(state).state,'r2');
}
const apply=async(extra={})=>{const dry=await operator(env(),{mode:'dry_run'});return operator(env(),{mode:'apply',confirmGo:true,requestId:'request-0001',...dry.expect,...extra});};
assert.equal((await apply()).step,'hold');
await stops(state,5,code('discovery_archive_held'),'held refuses every archive commit');
// The abort path: back to r2, where the writer works again; a pointer moved during `held` releases the baseline by itself.
await quiet(state);
assert.equal((await apply({mode:'release'})).state,'r2');
await day(state,5);await quiet(state);
assert.equal((await apply()).step,'hold');
{const current=state.bkt.json(POINTER);await state.bkt.put(POINTER,JSON.stringify({manifestId:baseline}));assert.equal((await apply()).step,'release');await state.bkt.put(POINTER,JSON.stringify(current));}
assert.equal((await apply()).step,'hold');
const cutoverId=pointerId(state),objectsBefore=archiveKeys(state);
assert.equal((await apply()).step,'tombstone');
assert.equal(pointerId(state),TOMBSTONE);assert.equal(head(state).state,'held','the tombstone alone does not activate');
assert.equal((await operator(env(),{mode:'release',confirmGo:true,requestId:'request-0001',expectedState:'held',expectedRevision:0,expectedPointer:TOMBSTONE})).reason,'release_not_allowed');
{const done=await apply();assert.equal(done.step,'activate');assert.equal(done.state,'d1');}
assert.deepEqual(head(state),{state:'d1',manifestId:cutoverId,sha256:sha(state.bkt.objects.get(manifestKey(cutoverId)).bytes),revision:1});
assert.equal((await operator(env(),{mode:'status'})).nextStep,'none');
assert.equal((await apply()).step,'none');
assert.deepEqual(archiveKeys(state),objectsBefore,'the cutover creates and removes no archive object');

// ---- Old-writer exclusion: code without the head (the head read answers as a schema without the columns) stops on the tombstone. ----
withDb(state,db=>({...db,prepare(text){if(/archive_head_state/.test(text))return db.prepare(text.replaceAll('archive_head_state','archive_absent_column'));return db.prepare(text);}}));
{const {before}=await stops(state,6,code('discovery_archive_integrity','manifest_missing'),'old writer');assert.deepEqual(archiveKeys(state),before.archive);}
state.envFactory=null;

// ---- The D1 arm: the head advances, current.json never changes, puts are checked by the store. ----
{
 const tombstone=state.bkt.objects.get(POINTER).etag,checked=[];
 state.bkt.onPut=async(key,options)=>{if(key.startsWith('epg/discovery-archive/'))checked.push([key,options.sha256]);};
 const generation=marker(state).generation;
 await day(state,6);
 state.bkt.onPut=null;
 assert.equal(head(state).revision,2);assert.notEqual(head(state).manifestId,cutoverId);
 assert.equal(state.bkt.objects.get(POINTER).etag,tombstone,'current.json is neither read for its value nor written');
 assert.ok(checked.length>1);for(const [key,digest] of checked)assert.equal(digest,sha(state.bkt.objects.get(key).bytes),key);
 assert.equal(r2Union(state).manifestId,head(state).manifestId);parity(state);
 assert.ok(marker(state).generation>=generation);
}
// AIR-1056 on the D1 arm, and the two failures only the head can see.
{
 const id=head(state).manifestId,manifest=state.bkt.json(manifestKey(id));
 const restore=async(key,damage,reason,label)=>{const saved=state.bkt.objects.get(key);damage(saved);await stops(state,7,code('discovery_archive_integrity',reason),label);state.bkt.objects.set(key,saved);};
 for(const entry of manifest.segments.filter(entry=>entry.object).slice(0,1)){
  // Every commit of this day rewrites or re-reads some segment; damage them all so one is certainly reached.
  const saved=manifest.segments.filter(item=>item.object).map(item=>[item.object,state.bkt.objects.get(item.object)]);
  for(const [key,value] of saved)state.bkt.objects.set(key,{...value,bytes:Buffer.from('{"items":{}}')});
  await stops(state,7,code('discovery_archive_integrity','segment_corrupt'),'corrupt segment');
  for(const [key,value] of saved)state.bkt.objects.set(key,value);
  void entry;
 }
 await restore(manifestKey(id),()=>state.bkt.objects.delete(manifestKey(id)),'manifest_missing','missing manifest');
 await restore(manifestKey(id),value=>state.bkt.objects.set(manifestKey(id),{...value,bytes:Buffer.concat([value.bytes,Buffer.from(' ')])}),'manifest_corrupt','manifest differs from the recorded digest');
 // A head rewound to an ancestor of the manifest the published ledger names fails closed.
 const old=head(state);
 sql(state.file,"UPDATE discovery_authority SET archive_manifest_id='"+cutoverId+"', archive_manifest_sha256='"+sha(state.bkt.objects.get(manifestKey(cutoverId)).bytes)+"'");
 await stops(state,7,code('discovery_archive_integrity','head_behind'),'head behind');
 sql(state.file,'UPDATE discovery_authority SET archive_manifest_id=NULL, archive_manifest_sha256=NULL');
 await stops(state,7,code('discovery_archive_integrity','head_behind'),'empty head behind a named manifest');
 sql(state.file,"UPDATE discovery_authority SET archive_manifest_id='"+old.manifestId+"', archive_manifest_sha256='"+old.sha256+"'");
}
// CAS: each fence of the one statement, moved after the writer read it and just before the manifest is stored.
for(const [label,move,undo] of [
 ['another revision (race)','UPDATE discovery_authority SET archive_revision=archive_revision+1','UPDATE discovery_authority SET archive_revision=archive_revision-1'],
 ['held during the write',"UPDATE discovery_authority SET archive_head_state='held'","UPDATE discovery_authority SET archive_head_state='d1'"],
 ['another published generation','UPDATE published_epg_authority SET generation=generation+1','SELECT 1'],
 ['lost lease',"UPDATE discovery_lease SET lease_id='other-writer'",'SELECT 1'],
 ['expired lease','UPDATE discovery_lease SET expires_at=1','SELECT 1'],
]){
 // Moved between the last Worker fence and the batch, so only the statement itself can see it.
 const before=head(state).manifestId;
 withDb(state,db=>({...db,async batch(statements){if(statements.some(item=>/SET archive_manifest_id/.test(item.text)))sql(state.file,move);return db.batch(statements);}}));
 await stops(state,7,code('archive_head_fence'),label);
 state.envFactory=null;sql(state.file,undo);
 assert.equal(head(state).manifestId,before,label+': the head did not move');
}
// Lost response: not applied is unknown and publishes nothing; applied is success.
const lossy=apply=>db=>({...db,async batch(statements){if(statements.some(item=>/SET archive_manifest_id/.test(item.text))){if(apply)await db.batch(statements);throw new Error('D1_ERROR: network connection lost');}return db.batch(statements);}});
{
 const before=head(state);
 withDb(state,lossy(false));
 await stops(state,7,code('archive_head_unknown'),'lost and not applied');
 assert.deepEqual(head(state),before);
 withDb(state,lossy(true));
 assert.equal((await day(state,7)).done,true);
 assert.equal(head(state).revision,before.revision+1);parity(state);
 state.envFactory=null;
}
// Replay: the head advanced and the run died before publication; the retry starts from that head, an ancestor check passes and the archive stays whole.
{
 const before=head(state);
 state.bkt.onPut=async key=>{if(key.endsWith('/discovery-latest.json')&&key.startsWith('epg/generations/')){state.bkt.onPut=null;throw new Error('killed before publication');}};
 await stops(state,8,error=>/killed/.test(error.message),'killed after the advance');
 assert.equal(head(state).revision,before.revision+1);
 assert.equal((await day(state,8)).done,true);parity(state);
}

// ---- The guards of the routes that are not archive-aware. ----
{
 const present=()=>call('discoveryArchivePresent')(env());
 assert.equal(await present(),true,'d1 with a manifest');
 const kept=head(state);
 sql(state.file,'UPDATE discovery_authority SET archive_manifest_id=NULL, archive_manifest_sha256=NULL');
 assert.equal(await present(),false,'d1 with a proven empty archive, whatever current.json holds');
 sql(state.file,"UPDATE discovery_authority SET archive_head_state='held'");
 assert.equal(await present(),true,'held');
 sql(state.file,"UPDATE discovery_authority SET archive_head_state='r2'");
 assert.equal(await present(),true,'r2 asks the pointer object');
 const saved=state.bkt.objects.get(POINTER);state.bkt.objects.delete(POINTER);
 assert.equal(await present(),false);
 state.bkt.objects.set(POINTER,saved);
 sql(state.file,"UPDATE discovery_authority SET archive_head_state='d1', archive_manifest_id='"+kept.manifestId+"', archive_manifest_sha256='"+kept.sha256+"'");
}
console.log('discovery archive head writer: ok');
