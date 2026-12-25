// AIR-1059 / AIR-1061: the real planner, seal and 409 guards against the D1 head. The head advances by CAS; a lost response, replay, race, every state other than
// `d1`, a failed head read and the integrity failures only the head can see all fail closed. `current.json` is never read or written.
// Sqlite stand-in of D1 and an in-memory bucket; no Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {context,call,sql,world,envOf,bootstrap,commit,runId,r2Union,plain,POINTER} from './discovery-bounded-lib.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const manifestKey=id=>'epg/discovery-archive/v1/manifests/'+id+'.json';
const head=state=>sql(state.file,'SELECT archive_head_state AS state, archive_manifest_id AS manifestId, archive_manifest_sha256 AS sha256, archive_revision AS revision FROM discovery_authority')[0];
const marker=state=>sql(state.file,'SELECT generation, programme_run_id AS run FROM discovery_authority')[0];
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
async function day(state,n,options){
 if(state.hasPublishedTable)published(state);
 return commit(state,n,undefined,options);
}
async function make({days=4}={}){
 const state=world();await bootstrap(state,0);state.hasPublishedTable=true;published(state);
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

// ---- A failed head read is a failure; `current.json` is never consulted. ----
{
 const state=await make({days:2});let pointerReads=0;const get=state.bkt.get.bind(state.bkt);
 state.bkt.get=async(key,...rest)=>{if(key===POINTER)pointerReads++;return get(key,...rest);};
 withDb(state,db=>({...db,prepare(text){if(/archive_head_state/.test(text))throw new Error('D1_ERROR: network connection lost');return db.prepare(text);}}));
 await stops(state,3,code('discovery_unavailable'),'failed head read');
 assert.equal(pointerReads,0);
}

// ---- The D1 head: from a proven empty archive the writer starts a chain, advances by CAS and never touches `current.json`. ----
const state=await make();
const env=()=>envOf(state);
assert.equal(state.bkt.objects.has(POINTER),false,'no current.json is created');
assert.ok(head(state).revision>0);parity(state);
{
 const checked=[];
 state.bkt.onPut=async(key,options)=>{if(key.startsWith('epg/discovery-archive/'))checked.push([key,options.sha256]);};
 const before=head(state);
 await day(state,5);
 state.bkt.onPut=null;
 assert.equal(head(state).revision,before.revision+1);assert.notEqual(head(state).manifestId,before.manifestId);
 assert.ok(checked.length>1);for(const [key,digest] of checked)assert.equal(digest,sha(state.bkt.objects.get(key).bytes),key);
 assert.equal(r2Union(state).manifestId,head(state).manifestId);parity(state);
}
const ancestor=head(state).manifestId;
await day(state,6);

// ---- Every head state other than `d1` refuses the commit, and a tombstoned or live `current.json` changes nothing. ----
for(const pointer of [null,'retired-d1-head',ancestor])for(const other of ['r2','held']){
 if(pointer)await state.bkt.put(POINTER,JSON.stringify({manifestId:pointer}));
 sql(state.file,"UPDATE discovery_authority SET archive_head_state='"+other+"'");
 const {before}=await stops(state,7,code('discovery_archive_integrity','head_not_d1'),'head '+other);
 assert.deepEqual(archiveKeys(state),before.archive,other+': no archive write');
 sql(state.file,"UPDATE discovery_authority SET archive_head_state='d1'");
 state.bkt.objects.delete(POINTER);
}
// A schema without the head columns is a failed read, never an R2 archive.
withDb(state,db=>({...db,prepare(text){if(/archive_head_state/.test(text))return db.prepare(text.replaceAll('archive_head_state','archive_absent_column'));return db.prepare(text);}}));
await stops(state,7,code('discovery_unavailable'),'absent columns');
state.envFactory=null;

// AIR-1056, and the two failures only the head can see.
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
 sql(state.file,"UPDATE discovery_authority SET archive_manifest_id='"+ancestor+"', archive_manifest_sha256='"+sha(state.bkt.objects.get(manifestKey(ancestor)).bytes)+"'");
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
 await state.bkt.put(POINTER,JSON.stringify({manifestId:kept.manifestId}));
 assert.equal(await present(),false,'d1 with a proven empty archive, whatever current.json holds');
 for(const other of ['held','r2']){
  sql(state.file,"UPDATE discovery_authority SET archive_head_state='"+other+"'");
  assert.equal(await present(),true,other+' answers present');
 }
 sql(state.file,"UPDATE discovery_authority SET archive_head_state='d1', archive_manifest_id='"+kept.manifestId+"', archive_manifest_sha256='"+kept.sha256+"'");
}
console.log('discovery archive head writer: ok');
