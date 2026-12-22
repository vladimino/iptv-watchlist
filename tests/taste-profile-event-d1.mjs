import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-787 / ADR 0240 decision 5 and follow-up 3: the D1 visibility adapter of the `taste_profile` Event (src/taste-profile-event-d1.js, class (b), idempotent publication).
// Offline: the REAL migrations on scratch sqlite behind the D1 stand-in, the REAL shared publisher and reader, the REAL Events authority marker. INERT: nothing in the Worker calls the adapter.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import * as T from '../src/taste-profile-event-d1.js';
import * as Store from '../src/event-record-store.js';
import {mapLegacyObject} from '../src/event-history-import.js';

const AT='2026-12-09T10:00:00.123Z';
const count=(file,where='1=1')=>Number(sql(file,`SELECT count(*) AS n FROM event_record WHERE ${where}`)[0].n);
const row=(file,id)=>sql(file,`SELECT seq,id,type,origin,occurred_at,phase,details,child_count,source_count FROM event_record WHERE id='${id}'`)[0]??null;
function world({events='d1'}={}){
 const file=migrated();
 if(events==='d1')switchEventsToD1(file);
 const db=d1Standin(file);
 return {file,db,env:{DB:db}};
}
// A committed record exactly as `publishProfile` stores it (version body + lineage), with the server-written marker.
const record=(version,over={})=>({version,schemaVersion:1,updatedAt:AT,profileHash:'h'+version,profile:{ratingScale:'SECRET PROFILE BODY'},changeImpact:version>1?{scope:'selective',changedFields:['horrorPreferences']}:null,tasteProfileEventExpected:true,
 lineage:version>1?[{version:version-1},{version}]:[{version}],...over});
const live=current=>async()=>current;

// ---- inert: nothing of the runtime reaches the adapter ------------------------------------------------------------------------------------------------------------------------------
// ---- AIR-720: the runtime reaches the adapter only through the bundle scope, behind the marker route ----------------------------------------------------------------------------------
for(const file of ['src/worker.js','src/prediction-d1.js','src/event-publication.js'])assert.ok(!fs.readFileSync(file,'utf8').includes('taste-profile-event-d1'),file+' does not reference the adapter');
assert.ok(fs.readFileSync('build.mjs','utf8').includes('src/taste-profile-event-d1.js'),'the bundle scopes the adapter');
{
 const enrichment=fs.readFileSync('src/enrichment.js','utf8');
 assert.ok(!/from\s+'[^']*taste-profile-event-d1/.test(enrichment));
 const at=enrichment.indexOf('TasteProfileEventD1.publishTasteProfileEvent');
 assert.ok(at>0&&enrichment.lastIndexOf("route==='d1'",at)>enrichment.lastIndexOf('async function ensureTasteProfileEvent',at),'ensureTasteProfileEvent uses it only on the d1 route');
}

// ---- the mapping: the legacy object, the history import's own map, and no profile content -------------------------------------------------------------------------------------------
{
 const v3=record(3);
 assert.deepEqual(T.legacyEventOf(v3),{id:'taste-profile-3',type:'taste_profile',at:AT,fromVersion:2,toVersion:3,changedFields:['horrorPreferences'],scope:'selective'},'byte-for-byte the legacy derivation');
 const mapped=T.tasteProfileEventInput(v3);
 assert.equal(mapped.ok,true);
 assert.deepEqual(mapped.input,{id:'taste-profile-3',type:'taste_profile',occurredAt:AT,phase:null,details:{fromVersion:2,toVersion:3,changedFields:['horrorPreferences'],scope:'selective'},refs:[],sources:[]});
 const text=JSON.stringify(mapped.input);
 assert.ok(!/SECRET|profileHash|"h3"|approval|declaration/.test(text),'the profile body, hash, approval and declaration are not copied');
 const legacyBytes=new TextEncoder().encode(JSON.stringify(mapped.event));
 const imported=mapLegacyObject(Store.legacyKeyOf(mapped.event.id,mapped.event.at),legacyBytes);
 assert.equal(imported.ok,true);
 assert.equal(await Store.admissionDigest(mapped.input),await Store.admissionDigest(imported.event),'a live and an imported taste_profile Event have one generation');
 // first version, identity scope, unknown scope, non-string field names, missing predecessor
 assert.deepEqual(T.legacyEventOf(record(1)),{id:'taste-profile-1',type:'taste_profile',at:AT,fromVersion:null,toVersion:1,changedFields:[],scope:null});
 assert.equal(T.legacyEventOf(record(5,{changeImpact:{scope:'identity',changedFields:[]}})).scope,'identity');
 assert.equal(T.legacyEventOf(record(5,{changeImpact:{scope:'weird',changedFields:['a',7,null]}})).scope,null);
 assert.deepEqual(T.legacyEventOf(record(5,{changeImpact:{scope:'global',changedFields:['a',7,null]}})).changedFields,['a']);
 assert.equal(T.legacyEventOf(record(5,{lineage:undefined})).fromVersion,null);
 // owed only for a marker this publisher wrote
 for(const over of [{tasteProfileEventExpected:false},{tasteProfileEventExpected:'true'},{tasteProfileEventExpected:undefined}])assert.equal(T.tasteProfileEventInput(record(3,over)).code,'taste_event_not_expected');
 for(const bad of [null,[],'x'])assert.equal(T.tasteProfileEventInput(bad).ok,false);
 for(const over of [{version:0},{version:1.5},{updatedAt:'nope'},{updatedAt:undefined}])assert.equal(T.tasteProfileEventInput(record(3,over)).code,'taste_event_version_invalid');
}

// ---- publish once: one D1 Event, exact replay, no second Event ----------------------------------------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const current=record(3);
 const first=await T.publishTasteProfileEvent(env,current,{readLive:live(current)});
 assert.equal(first.recorded,true);assert.equal(first.outcome,'published');assert.equal(first.id,'taste-profile-3');assert.ok(first.seq>=1);
 const stored=row(file,'taste-profile-3');
 assert.equal(stored.type,'taste_profile');assert.equal(stored.origin,'live');assert.equal(stored.occurred_at,AT);assert.equal(stored.phase,null);assert.equal(stored.child_count,0);assert.equal(stored.source_count,0);
 assert.deepEqual(JSON.parse(stored.details),{changedFields:['horrorPreferences'],fromVersion:2,scope:'selective',toVersion:3});
 // the identical request repairs/replays: the stored Event is already visible and nothing is appended
 const again=await T.publishTasteProfileEvent(env,current,{readLive:live(current)});
 assert.equal(again.recorded,true);assert.equal(again.outcome,'already_visible');assert.equal(count(file),1);
 assert.equal(row(file,'taste-profile-3').seq,stored.seq,'the same seq: no new announcement');
}

// ---- not owed: a version without the marker, historical or caller-supplied ------------------------------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const historical=record(3,{tasteProfileEventExpected:undefined});
 const out=await T.publishTasteProfileEvent(env,historical,{readLive:live(historical)});
 assert.deepEqual([out.recorded,out.outcome,out.retryable],[false,'not_owed',false]);
 assert.equal(count(file),0,'legacy writes none either');
}

// ---- version replacement: only the current version is owed --------------------------------------------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const v3=record(3),v4=record(4);
 const replaced=await T.publishTasteProfileEvent(env,v3,{readLive:live(v4)});
 assert.deepEqual([replaced.recorded,replaced.outcome,replaced.reason,replaced.currentVersion],[false,'superseded','taste_event_not_current',4]);
 assert.equal(count(file),0,'nothing is written for a replaced version');
 const sameNumberOtherHash=await T.publishTasteProfileEvent(env,v3,{readLive:live(record(3,{profileHash:'other'}))});
 assert.equal(sameNumberOtherHash.outcome,'superseded','the same number under another hash is not this version');
 const none=await T.publishTasteProfileEvent(env,v3,{readLive:live(null)});
 assert.deepEqual([none.outcome,none.reason],['superseded','taste_event_pointer_absent']);
 assert.equal(count(file),0);
 // the replacement is then published for itself, once
 const done=await T.publishTasteProfileEvent(env,v4,{readLive:live(v4)});
 assert.equal(done.outcome,'published');assert.equal(count(file),1);assert.equal(row(file,'taste-profile-4').type,'taste_profile');
 // a version replaced WHILE it publishes is a true, immutable fact: reported, never rewritten
 const {file:f2,env:e2}=world();
 let reads=0;
 const raced=await T.publishTasteProfileEvent(e2,v3,{readLive:async()=>++reads===1?v3:v4});
 assert.equal(raced.recorded,true);assert.equal(raced.pointerMoved,true);assert.equal(count(f2),1);
}

// ---- a live reader that fails or is missing: refused, nothing written, never thrown --------------------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const current=record(3);
 const failing=await T.publishTasteProfileEvent(env,current,{readLive:async()=>{throw new Error('r2 down');}});
 assert.deepEqual([failing.recorded,failing.reason,failing.retryable],[false,'taste_event_pointer_unreadable',true]);
 const missing=await T.publishTasteProfileEvent(env,current,{});
 assert.deepEqual([missing.recorded,missing.reason],[false,'taste_event_live_reader_missing']);
 assert.equal(count(file),0);
}

// ---- lost reply and failed write: the version stays current, the repeat records exactly one Event ---------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const current=record(3);
 // the batch commits, the reply is lost
 const lostAfter=await T.publishTasteProfileEvent(env,current,{readLive:live(current),ports:{publish:async(e,input)=>{await Store.publishEvent(e,input);throw Object.assign(new Error('reply lost'),{code:'event_visibility_unavailable'});}}});
 assert.deepEqual([lostAfter.recorded,lostAfter.outcome,lostAfter.retryable],[false,'refused',true]);
 assert.equal(count(file),1,'the Event is durable although the reply was lost');
 const repair=await T.publishTasteProfileEvent(env,current,{readLive:live(current)});
 assert.deepEqual([repair.recorded,repair.outcome],[true,'already_visible']);
 assert.equal(count(file),1,'no duplicate');
 // the write fails before the commit
 const {file:f2,env:e2}=world();
 const lostBefore=await T.publishTasteProfileEvent(e2,current,{readLive:live(current),ports:{publish:async()=>{throw Object.assign(new Error('transport'),{code:'event_visibility_unavailable'});}}});
 assert.deepEqual([lostBefore.recorded,lostBefore.retryable],[false,true]);
 assert.equal(count(f2),0);
 assert.equal((await T.publishTasteProfileEvent(e2,current,{readLive:live(current)})).outcome,'published');assert.equal(count(f2),1);
 // an unacknowledged answer is not a success
 const {file:f3,env:e3}=world();
 const unread=await T.publishTasteProfileEvent(e3,current,{readLive:live(current),ports:{publish:async()=>({visible:false,id:'taste-profile-3'})}});
 assert.deepEqual([unread.recorded,unread.reason],[false,'event_record_not_read_back']);
 assert.equal(count(f3),0);
}

// ---- the freeze of the switch window: no D1 Event unless the Events marker proves d1 ------------------------------------------------------------------------------------------------------------
{
 const {file,env}=world({events:'r2'});
 const current=record(3);
 const out=await T.publishTasteProfileEvent(env,current,{readLive:live(current)});
 assert.equal(out.recorded,false);assert.equal(out.outcome,'refused');assert.equal(out.reason,'event_authority_legacy');assert.equal(out.retryable,true);
 assert.equal(count(file),0);
 // the marker cannot be read at all: still a refusal, never a legacy fallback
 const broken={DB:{prepare(){throw new Error('D1 down');},batch(){throw new Error('D1 down');}}};
 const down=await T.publishTasteProfileEvent(broken,current,{readLive:live(current)});
 assert.equal(down.recorded,false);assert.equal(down.retryable,true);
 // after the window the identical request repairs it
 switchEventsToD1(file);
 assert.equal((await T.publishTasteProfileEvent({DB:d1Standin(file)},current,{readLive:live(current)})).outcome,'published');
 assert.equal(count(file),1);
}

// ---- identity: a different Event under the id is a conflict, never an overwrite ----------------------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const current=record(3);
 assert.equal((await T.publishTasteProfileEvent(env,current,{readLive:live(current)})).outcome,'published');
 const before=sql(file,"SELECT gen,rev,details FROM event_record WHERE id='taste-profile-3'")[0];
 const other=record(3,{changeImpact:{scope:'global',changedFields:['pace']}});
 const out=await T.publishTasteProfileEvent(env,other,{readLive:live(other)});
 assert.deepEqual([out.recorded,out.reason,out.retryable],[false,'event_identity_conflict',false]);
 assert.deepEqual(sql(file,"SELECT gen,rev,details FROM event_record WHERE id='taste-profile-3'")[0],before,'the stored Event is untouched');
 assert.equal(count(file),1);
}

// ---- concurrency: two publishers of the same version commit one Event ---------------------------------------------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const current=record(3);
 const outs=await Promise.all([1,2,3].map(()=>T.publishTasteProfileEvent(env,current,{readLive:live(current)})));
 assert.ok(outs.every(out=>out.recorded===true),JSON.stringify(outs));
 assert.equal(outs.filter(out=>out.outcome==='published').length,1,'exactly one publisher made it visible');
 assert.equal(count(file),1);
}

// ---- the sizing gate: a real measurement, nothing truncated or staged ---------------------------------------------------------------------------------------------------------------------------
{
 const small=T.measureTasteProfileEvent(record(3));
 assert.equal(small.fits,true);assert.equal(small.inlineBoundBytes,Store.INLINE_MAX_DETAILS_BYTES);assert.equal(small.fields,1);
 // synthetic names, the same count as the profile's fields: the actual field set is asserted in taste-profile-event-d1-producer.mjs
 const synthetic=T.measureTasteProfileEvent(record(3,{changeImpact:{scope:'global',changedFields:Array.from({length:14},(_,i)=>'field'+i)}}));
 assert.equal(synthetic.fits,true);assert.ok(synthetic.detailsBytes<1000);
 const huge=record(3,{changeImpact:{scope:'global',changedFields:Array.from({length:3000},(_,i)=>'x'.repeat(40)+i)}});
 assert.equal(T.measureTasteProfileEvent(huge).fits,false);
 const {file,env}=world();
 const out=await T.publishTasteProfileEvent(env,huge,{readLive:live(huge)});
 assert.equal(out.recorded,false);assert.equal(out.reason,'event_inline_bound_exceeded');assert.equal(out.retryable,false);
 assert.equal(count(file),0,'an oversize Event is refused whole, never truncated');
 assert.equal(T.measureTasteProfileEvent(record(3,{tasteProfileEventExpected:false})).fits,false);
}

// ---- no new carrier, queue or acknowledgement ---------------------------------------------------------------------------------------------------------------------------------------------------
{
 const source=fs.readFileSync('src/taste-profile-event-d1.js','utf8');
 assert.ok(!/CREATE TABLE|ALTER TABLE|\.put\(|BUCKET|setTimeout|setInterval|fetch\(/.test(source.replace(/^\/\/.*$/gm,'')),'no table, R2 write, timer or external call');
 const {file,env}=world();
 const tables=()=>sql(file,"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(r=>r.name).join();
 const before=tables();
 const current=record(3);
 await T.publishTasteProfileEvent(env,current,{readLive:live(current)});
 assert.equal(tables(),before,'the publication adds no table');
}
console.log('taste-profile-event-d1: ok');
