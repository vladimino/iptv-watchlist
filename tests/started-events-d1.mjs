import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-784 / ADR 0240 decision 5 and follow-up 3: the D1 visibility adapter of `started` / `unstarted` (src/started-events-d1.js, class (b): the frozen `lastEvent` witness in the D1 mark row,
// an idempotent publication by the Event id, a verified readback as the acknowledgement). Offline: the REAL migrations on scratch sqlite, the REAL shared publisher
// (src/event-record-store.js), the REAL Events authority (src/event-authority.js) and the REAL Started store (src/started-d1.js). INERT: nothing in the Worker calls the adapter.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {switchEventsToD1,SWITCH_SQL} from './event-authority-lib.mjs';
import * as StartedD1 from '../src/started-d1.js';
import * as Adapter from '../src/started-events-d1.js';
import * as Store from '../src/event-record-store.js';
import {readEventAuthority} from '../src/event-authority.js';
import {mapLegacyObject} from '../src/event-history-import.js';

const AT=n=>new Date(Date.parse('2026-12-09T10:00:00.000Z')+n*1000).toISOString();
const film=(id='tmdb_11',extra={})=>({id,title:'Один',year:1999,tmdb:'11',...extra});
let uuid=0;
const ev=(type,n,over={})=>({id:'00000000-0000-4000-8000-'+String(++uuid).padStart(12,'0'),type,at:AT(n),film:film(),...over});
const markOf=(event,started=event.type==='started')=>({id:event.film.id,started,startedAt:started?event.at:null,lastEvent:event});
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};

// events: 'd1' (the marker has made its one transition) or 'r2'; started: the Started store is `d1`; writes 'held' is the Started import fence.
function world({events='d1',writes='open'}={}){
 const file=migrated();
 sql(file,"UPDATE started_authority SET mode='d1', generation=1, writes='"+writes+"' WHERE id=1");
 if(events==='d1')switchEventsToD1(file);
 const db=d1Standin(file);
 return {file,db,env:{DB:db}};
}
const legacy=()=>{const calls=[];return {calls,legacyWrite:async event=>{calls.push(event.id);}};};
const mark=async(env,id='tmdb_11')=>(await StartedD1.readMark(env,id)).mark;
const eventRow=(file,id)=>sql(file,`SELECT seq,type,origin,occurred_at,gen,rev,details FROM event_record WHERE id='${id}'`)[0]??null;
const refRow=(file,id)=>sql(file,`SELECT role,ord,source_kind,source_ref,title,year,tmdb,film_id FROM event_ref WHERE event_id='${id}'`);

// ---- AIR-720: the Worker reaches the adapter through the bundle scope only; the delivery stays the one of the marker route -------------------------------------------------------
{
 for(const file of ['src/worker.js','src/started-d1.js','src/letterboxd-sync.js'])assert.ok(!/from\s+'[^']*started-events-d1/.test(fs.readFileSync(file,'utf8')),file+' does not import the adapter module');
 assert.ok(fs.readFileSync('build.mjs','utf8').includes("src/started-events-d1.js"),'the bundle scopes the adapter');
 const worker=fs.readFileSync('src/worker.js','utf8');
 assert.ok(worker.includes('StartedEventsD1.commitMarkVisible')&&worker.includes('StartedEventsD1.repeatMark'),'the started route delivers through the adapter');
}

// ---- the mapping is the history import's own, so a witness replays an archive identity to the same digest ---------------------------------------------------------------------
{
 const event=ev('started',1,{pub:2});
 const mapped=Adapter.markEventInput(event);
 assert.equal(mapped.ok,true);
 assert.equal(mapped.input.type,'started');assert.equal(mapped.input.occurredAt,event.at);
 assert.deepEqual(mapped.input.details,{},'the publication envelope `pub` is dropped, nothing else is invented');
 assert.deepEqual(mapped.input.refs.map(({role,ord,sourceKind,sourceRef,title,year,tmdb})=>({role,ord,sourceKind,sourceRef,title,year,tmdb})),[{role:'film',ord:0,sourceKind:'tmdb',sourceRef:'tmdb_11',title:'Один',year:1999,tmdb:'11'}]);
 const direct=mapLegacyObject(Store.legacyKeyOf(event.id,event.at),new TextEncoder().encode(JSON.stringify({id:event.id,type:event.type,at:event.at,film:event.film})));
 assert.equal(await Store.admissionDigest(mapped.input),await Store.admissionDigest(direct.event),'the same gen as the import mapping');
 assert.equal(Adapter.markEventInput({...event,type:'watchlist'}).code,'not_a_mark_event');
 assert.equal(Adapter.markEventInput(event,{filmId:'x'}).code,'invalid_film_id');
 assert.equal(Adapter.markEventInput(event,{filmId:'film:tmdb:11'}).input.refs[0].filmId,'film:tmdb:11');
 const unresolved=Adapter.markEventInput(ev('unstarted',2,{film:{id:'lid',title:'U',year:null}}));
 assert.equal(unresolved.ok,true,'an unstarted keeps the film of the mark\'s own last event, with a null year');
}

// ---- the legacy route is the unchanged order of today and touches no Event table ------------------------------------------------------------------------------------------
{
 const {file,env}=world({events:'r2'});
 const {calls,legacyWrite}=legacy();
 const e1=ev('started',1);
 const first=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),legacyWrite});
 assert.equal(first.ok,true);assert.equal(first.delivered.route,'legacy');assert.equal(first.rev,1);
 const e2=ev('unstarted',2);
 const second=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e2),legacyWrite});
 assert.equal(second.ok,true);
 assert.deepEqual(calls,[e1.id,e1.id,e2.id],'new mark: the event after the commit; a transition: the stored event first, then the commit, then the new event');
 assert.equal(count(file,'event_record'),0,'no D1 Event row while the legacy journal is authoritative');
 assert.equal((await mark(env)).rev,2);
 // the same-state repeat re-delivers the stored witness under its own id
 const repeat=await Adapter.repeatMark(env,await mark(env),{legacyWrite});
 assert.equal(repeat.ok,true);assert.deepEqual(calls.slice(-1),[e2.id]);
 // a legacy writer that fails after the commit is not a success; the mark and its witness stand
 const e3=ev('started',3);
 const failed=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e3),legacyWrite:async event=>{if(event.id===e3.id)throw Object.assign(new Error('r2 down'),{code:'r2_down'});}});
 assert.equal(failed.ok,false);assert.equal(failed.stage,'event');assert.equal(failed.committed,true);
 assert.equal((await mark(env)).lastEvent.id,e3.id,'the witness is durable');
 // no legacy writer at all is a refusal, never a silent skip
 const none=await Adapter.deliverMarkEvent(env,e3,{});
 assert.equal(none.ok,false);assert.equal(none.reason,'mark_event_legacy_writer_missing');assert.equal(none.retryable,false);
}

// ---- the d1 route: the shared publisher, no legacy write, a verified visible parent -------------------------------------------------------------------------------------------
{
 sql(migrated(),'SELECT 1');
 const {file,env}=world();
 sql(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:11',1,'tmdb:11','Original one','2026-11-01T00:00:00.000Z')");
 const {calls,legacyWrite}=legacy();
 const e1=ev('started',1,{pub:2});
 const first=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),filmId:'film:tmdb:11',legacyWrite});
 assert.equal(first.ok,true);assert.equal(first.delivered.route,'d1');assert.equal(first.delivered.outcome,'published');
 assert.deepEqual(calls,[],'no legacy write after the d1 route');
 const row=eventRow(file,e1.id);
 assert.equal(row.type,'started');assert.equal(row.origin,'live');assert.equal(row.occurred_at,e1.at);assert.equal(row.details,'{}');assert.ok(Number(row.seq)>=1);
 assert.deepEqual(refRow(file,e1.id),[{role:'film',ord:0,source_kind:'tmdb',source_ref:'tmdb_11',title:'Один',year:1999,tmdb:'11',film_id:'film:tmdb:11'}]);
 assert.equal(count(file,'event_legacy_key',`event_id='${e1.id}'`),1,'the derived legacy key is registered as an alias');
 assert.equal((await mark(env)).lastEvent.id,e1.id);
 // Nothing but the mark and the Event rows was written by the owner's direct path: no outbox, no carrier, no queue row.
 assert.equal(count(file,'event_record'),1);

 // a transition: the stored witness is awaited (an exact replay: no new row, no new seq) BEFORE the next mark commits
 const seq1=Number(row.seq);
 const e2=ev('unstarted',2);
 const second=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e2),legacyWrite});
 assert.equal(second.ok,true);assert.equal(second.delivered.outcome,'published');
 assert.equal(count(file,'event_record'),2);assert.equal(Number(eventRow(file,e1.id).seq),seq1,'the earlier Event was replayed, never re-numbered');
 assert.ok(Number(eventRow(file,e2.id).seq)>seq1,'chronology: a later transition is a later seq');
 assert.equal(eventRow(file,e2.id).type,'unstarted');

 // the same-state repeat is an exact replay: no new row, seq or announcement
 const again=await Adapter.repeatMark(env,await mark(env),{legacyWrite});
 assert.equal(again.ok,true);assert.equal(again.outcome,'replayed');assert.equal(again.seq,Number(eventRow(file,e2.id).seq));
 assert.equal(count(file,'event_record'),2);
 assert.deepEqual(calls,[]);
}

// ---- awaited visibility: a witness that never became visible is published BEFORE the next mark transition, and a failure leaves nothing committed -----------------------------------
{
 const {file,env}=world();
 const e1=ev('started',1);
 // The mark of e1 committed but its Event never reached the journal (the request died in between): only the witness exists.
 assert.equal((await StartedD1.commitMark(env,{expectedRev:0,mark:markOf(e1)})).ok,true);
 assert.equal(count(file,'event_record'),0);
 const e2=ev('unstarted',2);
 // an unavailable publisher for the earlier witness: no transition, no new Event, the mark unchanged
 const down=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e2),ports:{publish:async()=>{throw Object.assign(new Error('d1 down'),{code:'event_record_unavailable'});}}});
 assert.equal(down.ok,false);assert.equal(down.stage,'previous');assert.equal(down.retryable,true);assert.equal(down.reason,'event_record_unavailable');
 assert.equal((await mark(env)).rev,1,'the transition did not commit');assert.equal((await mark(env)).lastEvent.id,e1.id);
 assert.equal(count(file,'event_record'),0);
 // the real path: e1 becomes visible first (published, not replayed), then the mark commits, then e2
 const ok=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e2)});
 assert.equal(ok.ok,true);
 assert.ok(Number(eventRow(file,e1.id).seq)<Number(eventRow(file,e2.id).seq),'the earlier transition is announced before the later one');
 assert.equal((await mark(env)).rev,2);
}

// ---- no false success: the Event is acknowledged only by a visible readback; a failure after the commit is repaired by the repeat -------------------------------------------------
{
 const {file,env}=world();
 const e1=ev('started',1);
 const result=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),ports:{publish:async()=>({outcome:'published',visible:false,id:e1.id})}});
 assert.equal(result.ok,false);assert.equal(result.stage,'event');assert.equal(result.committed,true);assert.equal(result.reason,'event_record_not_read_back');
 assert.equal((await mark(env)).rev,1,'the mark stands with its durable witness');assert.equal(count(file,'event_record'),0);
 const wrongId=await Adapter.deliverMarkEvent(env,e1,{ports:{publish:async()=>({outcome:'replayed',visible:true,id:'someone-else'})}});
 assert.equal(wrongId.ok,false);
 // the repeat repairs: published once, then replays
 const repaired=await Adapter.repeatMark(env,await mark(env));
 assert.equal(repaired.ok,true);assert.equal(repaired.outcome,'published');
 const replay=await Adapter.repeatMark(env,await mark(env));
 assert.equal(replay.outcome,'replayed');assert.equal(count(file,'event_record'),1);
 // a mark with no stored witness has nothing to deliver
 assert.deepEqual(await Adapter.repeatMark(env,null),{ok:true,route:null,delivered:false});
}

// ---- lost reply: the batch committed and the reply was lost; the retry is an exact replay ---------------------------------------------------------------------------------------
{
 const {file,db}=world();
 let lose=true;
 const env={DB:{prepare:sql=>db.prepare(sql),batch:async statements=>{const result=await db.batch(statements);if(lose&&statements.some(item=>/INSERT INTO event_record/.test(item.text))){lose=false;throw new Error('network connection lost');}return result;}}};
 const e1=ev('started',1);
 const lost=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1)});
 assert.equal(lost.ok,false);assert.equal(lost.stage,'event');assert.equal(lost.retryable,true);assert.equal(lost.committed,true);
 assert.equal(count(file,'event_record'),1,'the Event did commit; only the reply was lost');
 const seq=Number(eventRow(file,e1.id).seq);
 const retry=await Adapter.repeatMark(env,await mark(env));
 assert.equal(retry.ok,true);assert.equal(retry.outcome,'replayed');assert.equal(retry.seq,seq);assert.equal(count(file,'event_record'),1,'no second Event, no second announcement');
}

// ---- frozen identity: the stored witness is the Event; another body under its id is a refusal that blocks the transition ----------------------------------------------------------
{
 const {file,env}=world();
 const e1=ev('started',1);
 assert.equal((await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1)})).ok,true);
 const round=JSON.parse(JSON.stringify((await mark(env)).lastEvent));
 const replay=await Adapter.deliverMarkEvent(env,round);
 assert.equal(replay.ok,true);assert.equal(replay.outcome,'replayed','the witness read back from the row replays to the same generation');
 const different=await Adapter.deliverMarkEvent(env,{...e1,film:{...e1.film,title:'Другой'}});
 assert.equal(different.ok,false);assert.equal(different.reason,'event_identity_conflict');assert.equal(different.retryable,false);
 assert.equal(count(file,'event_record'),1);
 // a stored witness that now conflicts blocks the next transition: nothing is committed
 sql(file,`UPDATE started_mark SET last_event_json=json_set(last_event_json,'$.film.title','Подмена') WHERE id='tmdb_11'`);
 const e2=ev('unstarted',2);
 const blocked=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e2)});
 assert.equal(blocked.ok,false);assert.equal(blocked.stage,'previous');assert.equal(blocked.reason,'event_identity_conflict');assert.equal(blocked.retryable,false);
 assert.equal((await mark(env)).rev,1);assert.equal(eventRow(file,e2.id),null);
}

// ---- an unknown canonical film id is refused whole; an invalid one is refused before the publisher ---------------------------------------------------------------------------------
{
 const {file,env}=world();
 const e1=ev('started',1);
 const unknown=await Adapter.deliverMarkEvent(env,Adapter.witnessOf(e1,'film:nope'));
 assert.equal(unknown.ok,false);assert.equal(count(file,'event_record'),0,'nothing partial is visible');
 const invalid=await Adapter.deliverMarkEvent(env,{...e1,canonicalFilmId:'nope'});
 assert.equal(invalid.ok,false);assert.equal(invalid.retryable,false);assert.equal(invalid.reason,'mark_event_invalid_film_id');
 const input=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),filmId:'nope'});
 assert.equal(input.ok,false);assert.equal(input.stage,'input');assert.equal(input.retryable,false);assert.equal(await mark(env),null,'nothing was committed');
}

// ---- mark CAS and concurrency: one winner, the loser publishes nothing, then repeats the winner's witness ---------------------------------------------------------------------------
{
 const {file,env}=world();
 const a=ev('started',1),b=ev('started',2);
 const [ra,rb]=await Promise.all([Adapter.commitMarkVisible(env,{previous:null,mark:markOf(a)}),Adapter.commitMarkVisible(env,{previous:null,mark:markOf(b)})]);
 const winner=[ra,rb].filter(result=>result.ok),loser=[ra,rb].filter(result=>!result.ok);
 assert.equal(winner.length,1);assert.equal(loser.length,1);
 assert.equal(loser[0].stage,'commit');assert.equal(loser[0].reason,'conflict');
 const stored=await mark(env);
 const won=stored.lastEvent.id===a.id?a:b,lost=won===a?b:a;
 assert.equal(count(file,'event_record'),1);assert.ok(eventRow(file,won.id));assert.equal(eventRow(file,lost.id),null,'the loser\'s Event was never published');
 const repeat=await Adapter.repeatMark(env,await mark(env));
 assert.equal(repeat.outcome,'replayed');
 // a stale revision of a later transition conflicts the same way
 const c=ev('unstarted',3),d=ev('unstarted',4);
 const previous=await mark(env);
 assert.equal((await Adapter.commitMarkVisible(env,{previous,mark:markOf(c)})).ok,true);
 const stale=await Adapter.commitMarkVisible(env,{previous,mark:markOf(d)});
 assert.equal(stale.ok,false);assert.equal(eventRow(file,d.id),null);
}

// ---- refusals: an Events marker that cannot be proven, the Started import fence, and no fallback ---------------------------------------------------------------------------------
{
 const {file,env}=world();
 const {calls,legacyWrite}=legacy();
 sql(file,'DROP TRIGGER event_authority_keep');
 const e1=ev('started',1);
 const refused=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),legacyWrite});
 assert.equal(refused.ok,false);assert.equal(refused.stage,'route');assert.equal(refused.reason,'event_authority_unavailable');assert.equal(refused.retryable,true);
 assert.equal(await mark(env),null,'nothing was committed');assert.deepEqual(calls,[],'an unreadable marker never defaults to the legacy writer');assert.equal(count(file,'event_record'),0);
 const delivery=await Adapter.deliverMarkEvent(env,e1,{legacyWrite});
 assert.equal(delivery.reason,'event_authority_unavailable');assert.deepEqual(calls,[]);
}
{
 const {file,env}=world({writes:'held'});
 const e1=ev('started',1);
 const held=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1)});
 assert.equal(held.ok,false);assert.equal(held.stage,'commit');assert.equal(held.reason,'writes_held');assert.equal(held.retryable,true);
 assert.equal(await mark(env),null);assert.equal(count(file,'event_record'),0,'a held Started store publishes no Event for a mark that was not made');
 // released: the same request now succeeds
 sql(file,"UPDATE started_authority SET writes='open' WHERE id=1");
 assert.equal((await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1)})).ok,true);
}

// ---- the switch window: the route is read fresh at every delivery, never copied ---------------------------------------------------------------------------------------------------
{
 const {file,env}=world({events:'r2'});
 const calls=[];
 const e1=ev('started',1),e2=ev('unstarted',2);
 // the request starts on the legacy route; the switch lands while the earlier witness is being written by the legacy writer
 await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),legacyWrite:async event=>{calls.push(event.id);}});
 const during=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e2),legacyWrite:async event=>{calls.push(event.id);if(event.id===e1.id)sql(file,SWITCH_SQL);}});
 assert.equal(during.ok,true);
 assert.deepEqual(calls,[e1.id,e1.id],'the legacy writer is never called after the switch: the new Event takes the d1 route');
 assert.equal(during.delivered.route,'d1');assert.ok(eventRow(file,e2.id),'the Event of the transition is a live D1 Event');
 assert.equal(eventRow(file,e1.id),null,'the earlier Event reached the legacy journal (the import settles it) and is not invented in D1');
 // a request that still meets a stale legacy write after the switch is refused by the publisher fence, never written to the legacy journal by this module
 const stale=await Adapter.deliverMarkEvent(env,e2,{ports:{route:async()=>({route:'d1',authority:await readEventAuthority(env)})}});
 assert.equal(stale.ok,true);assert.equal(stale.outcome,'replayed');
}

// ---- a legacy object imported as an ARCHIVE identity: the witness replays it (a lost acknowledgement across the switch) ----------------------------------------------------------
{
 const {file,env}=world({events:'r2'});
 const e0=ev('started',1,{id:'legacy-mark-event-0001'});
 const mapped=Adapter.markEventInput(e0);
 const authority=await readEventAuthority(env);
 const archived=await Store.publishEvent(env,mapped.input,{archive:{authority,legacyKey:Store.legacyKeyOf(e0.id,e0.at),etag:'etag-1',uploadedAt:'2026-12-09T10:00:05.000Z'}});
 assert.equal(archived.visible,true);assert.equal(eventRow(file,e0.id).origin,'archive');
 sql(file,SWITCH_SQL);
 assert.equal((await StartedD1.commitMark(env,{expectedRev:0,mark:markOf(e0)})).ok,true);
 const e1=ev('unstarted',2);
 const result=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e1)});
 assert.equal(result.ok,true);
 assert.equal(count(file,'event_record'),2);assert.equal(eventRow(file,e0.id).origin,'archive','the archive identity stayed archive: replayed, neither re-created as live nor a conflict');
 assert.equal(eventRow(file,e1.id).origin,'live');
 assert.equal(count(file,'event_record',"origin='live' AND id='"+e0.id+"'"),0);
}

// ---- a started mark in the R2 store (witness external): delivery is the same publication, no atomicity is claimed -----------------------------------------------------------------
{
 const {file,env}=world();
 const e1=ev('started',1);
 const delivered=await Adapter.deliverMarkEvent(env,e1);
 assert.equal(delivered.ok,true);assert.equal(delivered.outcome,'published');assert.equal(count(file,'event_record'),1);
}


// ---- P1.1: the VERIFIED canonical film travels with the durable witness (a failure before the Event insert loses nothing) ------------------------------------------------------------
const FILM_A='film:tmdb:11',FILM_B='film:tmdb:12';
const seedFilms=file=>{for(const [id,tmdb] of [[FILM_A,11],[FILM_B,12]])sql(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${id}',1,'tmdb:${tmdb}','Original ${tmdb}','2026-11-01T00:00:00.000Z')`);};
const filmIdOf=(file,id)=>sql(file,`SELECT film_id FROM event_ref WHERE event_id='${id}'`)[0]?.film_id??null;
const failing=(count=1)=>{let left=count;return {publish:async(env,input)=>{if(left>0){left--;throw Object.assign(new Error('d1 down'),{code:'event_record_unavailable'});}return Store.publishEvent(env,input);}};};
{
 // the legacy payload and the digest never see the proof
 const e=ev('started',1);
 const stored=Adapter.witnessOf(e,FILM_A);
 assert.deepEqual(Adapter.splitWitness(stored),{event:e,filmId:FILM_A});
 assert.deepEqual(Adapter.splitWitness(e),{event:e,filmId:null});
 assert.equal(Adapter.splitWitness({...e,canonicalFilmId:7}).error,'mark_event_invalid_film_id');
 assert.equal(await Store.admissionDigest(Adapter.markEventInput(e).input),await Store.admissionDigest(Adapter.markEventInput(e,{filmId:FILM_A}).input),'the proof is not part of the admission digest');
 const {env,file}=world({events:'r2'});
 const seen=[];
 assert.equal((await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e),filmId:FILM_A,legacyWrite:async event=>{seen.push(event);}})).ok,true);
 assert.deepEqual(seen,[e],'the legacy writer receives the Event without the reserved key, byte for byte');
 assert.equal(JSON.parse(sql(file,"SELECT last_event_json AS j FROM started_mark")[0].j).canonicalFilmId,FILM_A,'the proof is in the durable witness');
}
{
 // commit, then a failure BEFORE the Event insert: the same-state repeat keeps the verified film
 const {file,env}=world();seedFilms(file);
 const e1=ev('started',1);
 const lost=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),filmId:FILM_A,ports:failing()});
 assert.equal(lost.ok,false);assert.equal(lost.stage,'event');assert.equal(lost.committed,true);assert.equal(count(file,'event_record'),0);
 const repaired=await Adapter.repeatMark(env,await mark(env));
 assert.equal(repaired.ok,true);assert.equal(repaired.outcome,'published');
 assert.equal(filmIdOf(file,e1.id),FILM_A,'the repeat needs no out-of-band film id');
}
{
 // commit, then a failure before the insert, then the OPPOSITE transition: the earlier witness is published with its own verified film, and the unstarted inherits it
 const {file,env}=world();seedFilms(file);
 const e1=ev('started',1),e2=ev('unstarted',2);
 await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),filmId:FILM_A,ports:failing()});
 assert.equal(count(file,'event_record'),0);
 const next=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(e2)});
 assert.equal(next.ok,true);
 assert.equal(filmIdOf(file,e1.id),FILM_A,'the earlier witness kept the film verified at its admission');
 assert.equal(filmIdOf(file,e2.id),FILM_A,'an unstarted of the same film inherits the proof of the witness it cancels');
}
{
 // another film's id is never attached to an earlier witness, and a reassigned or unresolved identity stays an unresolved source reference
 const {file,env}=world();seedFilms(file);
 const e1=ev('started',1);
 await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1),filmId:FILM_A,ports:failing()});
 const other=ev('unstarted',2,{film:film('tmdb_11',{title:'Два',tmdb:'12'})});
 const moved=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(other,false),filmId:FILM_B});
 assert.equal(moved.ok,true);
 assert.equal(filmIdOf(file,e1.id),FILM_A,'the new transition\'s film id did not reach the earlier witness');
 assert.equal(filmIdOf(file,other.id),FILM_B);
 // an explicit null states "no verified film": nothing is inherited
 const third=ev('started',3,{film:film('tmdb_11',{title:'Два',tmdb:'12'})});
 const none=await Adapter.commitMarkVisible(env,{previous:await mark(env),mark:markOf(third),filmId:null});
 assert.equal(none.ok,true);assert.equal(filmIdOf(file,third.id),null,'an unresolved identity keeps a null film id, which stays valid');
 // a contradiction for the very film the earlier witness proved differently is refused before anything is committed
 const again=ev('unstarted',4,{film:film('tmdb_11',{title:'Два',tmdb:'12'})});
 const before=(await mark(env)).rev;
 const clash=await Adapter.commitMarkVisible(env,{previous:{...(await mark(env)),lastEvent:Adapter.witnessOf((await mark(env)).lastEvent,FILM_B)},mark:markOf(again,false),filmId:FILM_A});
 assert.equal(clash.ok,false);assert.equal(clash.stage,'input');assert.equal(clash.reason,'mark_event_film_id_mismatch');assert.equal(clash.retryable,false);
 assert.equal((await mark(env)).rev,before);
}
{
 // an imported ARCHIVE identity (no resolved film) replays with a proof-carrying witness: neither a conflict nor a rewrite of the archive reference
 const {file,env}=world({events:'r2'});seedFilms(file);
 const e0=ev('started',1,{id:'legacy-mark-event-0002'});
 const authority=await readEventAuthority(env);
 await Store.publishEvent(env,Adapter.markEventInput(e0).input,{archive:{authority,legacyKey:Store.legacyKeyOf(e0.id,e0.at),etag:'etag-2',uploadedAt:'2026-12-09T10:00:05.000Z'}});
 sql(file,SWITCH_SQL);
 const replay=await Adapter.deliverMarkEvent(env,Adapter.witnessOf(e0,FILM_A));
 assert.equal(replay.ok,true);assert.equal(replay.outcome,'replayed');
 assert.equal(eventRow(file,e0.id).origin,'archive');assert.equal(filmIdOf(file,e0.id),null,'a replay never rewrites the stored reference');
}

// ---- P1.2: the classification is by explicit reason; a partial schema is retryable and recovers ------------------------------------------------------------------------------------
{
 const {file,env}=world();
 const e1=ev('started',1);
 const probe=async code=>(await Adapter.deliverMarkEvent(env,e1,{ports:{publish:async()=>{throw Object.assign(new Error(code),{code});}}}));
 for(const code of ['event_identity_conflict','event_witness_unmatched','event_inline_bound_exceeded','event_invalid_ref','event_invalid_id']){
  const result=await probe(code);assert.equal(result.reason,code);assert.equal(result.retryable,false,code+' is final');
 }
 for(const code of ['event_record_schema_invalid','event_record_schema_absent','event_record_unavailable','event_record_contended','event_record_incomplete','event_record_inconsistent','event_authority_stale','event_authority_unavailable','event_record_not_read_back','event_something_new']){
  const result=await probe(code);assert.equal(result.reason,code);assert.equal(result.retryable,true,code+' is retryable');
 }
 // the REAL partial schema: the shared publisher throws event_record_schema_invalid
 const index=sql(file,"SELECT sql FROM sqlite_master WHERE name='event_record_live_seq'")[0].sql;
 sql(file,'DROP INDEX event_record_live_seq');
 const partial=await Adapter.commitMarkVisible(env,{previous:null,mark:markOf(e1)});
 assert.equal(partial.ok,false);assert.equal(partial.stage,'event');assert.equal(partial.committed,true,'the mark and its witness stand');
 assert.equal(partial.reason,'event_record_schema_invalid');assert.equal(partial.retryable,true);
 assert.equal(count(file,'event_record'),0,'nothing is visible and no legacy fallback ran');
 // recovery: the schema is whole again and the same frozen witness is published
 sql(file,index);
 const repaired=await Adapter.repeatMark(env,await mark(env));
 assert.equal(repaired.ok,true,JSON.stringify(repaired));assert.equal(repaired.outcome,'published');assert.equal(count(file,'event_record'),1);
}

console.log('started-events-d1: ok');
