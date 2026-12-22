import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-776: the shared D1 Event publisher (src/event-record-store.js) on the REAL migrations 0001..0059, offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';

const exec=(file,text)=>{const result=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const world=()=>{const file=migratedD1(73);return {file,env:{DB:d1Standin(file)}};};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const code=async(promise)=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const AT='2026-12-05T10:00:00.000Z';
const slot=(over={})=>({
 id:'slot-2026-12-05T1800-watchlist',type:'watchlist',occurredAt:AT,details:{outcome:'ok',added:2,removed:1},
 refs:[
  {role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'abc',title:'Один',year:2001,tmdb:'11'},
  {role:'added',ord:1,sourceKind:'letterboxd',sourceRef:'def',title:'Два',year:2002},
  {role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'ghi',title:'Три',year:2003},
 ],...over,
});

// ---- schema probe ---------------------------------------------------------------------------------------------------------
{
 const old=migrated(58);
 assert.equal(await Store.readEventRecordSchema({DB:d1Standin(old)}),'absent');
 const {env,file}=world();
 assert.equal(await Store.readEventRecordSchema(env),'active');
 const broken=migrated();exec(broken,'DROP TRIGGER event_ref_no_delete;');
 assert.equal(await code(Store.readEventRecordSchema({DB:d1Standin(broken)})),'event_record_schema_invalid');
 const partial=migrated(58);exec(partial,'CREATE TABLE event_ref (x INTEGER);');
 assert.equal(await code(Store.readEventRecordSchema({DB:d1Standin(partial)})),'event_record_schema_invalid');
 assert.equal(count(file,'event_record'),0,'the probe writes nothing');
}

// ---- first publication, exact replay, lost reply --------------------------------------------------------------------------
{
 const {env,file}=world();
 const first=await Store.publishEvent(env,slot());
 assert.equal(first.outcome,'published');assert.equal(first.seq,1);assert.equal(first.rev,0);
 assert.match(first.publishedAt,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
 assert.equal(count(file,'event_record'),1);assert.equal(count(file,'event_ref'),3);
 assert.equal(count(file,'event_legacy_key'),1,'the derived legacy key is registered as an alias in the same batch');
 assert.equal(sql(file,'SELECT legacy_key FROM event_legacy_key')[0].legacy_key,Store.legacyKeyOf('slot-2026-12-05T1800-watchlist',AT));
 // Lost reply: the same body again. No new row, no new seq, no new published_at.
 const again=await Store.publishEvent(env,slot());
 assert.equal(again.outcome,'replayed');assert.equal(again.seq,1);assert.equal(again.publishedAt,first.publishedAt);
 assert.equal(count(file,'event_record'),1);assert.equal(count(file,'event_ref'),3);
 // A replay burns no seq: the next new Event is 2, not 4 (the probe of ADR 0240 decision 3).
 await Store.publishEvent(env,slot());await Store.publishEvent(env,slot());
 const next=await Store.publishEvent(env,slot({id:'slot-2',occurredAt:'2026-12-05T11:00:00Z'}));
 assert.equal(next.seq,2,'a replay consumes no seq');
 assert.equal(sql(file,"SELECT occurred_at FROM event_record WHERE id='slot-2'")[0].occurred_at,'2026-12-05T11:00:00.000Z','seconds-only UTC is normalised');
 // Reference order of the body does not matter for the digest.
 const shuffled=slot();shuffled.refs.reverse();
 assert.equal((await Store.publishEvent(env,shuffled)).outcome,'replayed');
 const stored=await Store.readEvent(env,'slot-2026-12-05T1800-watchlist');
 assert.equal(stored.refs.length,3);assert.equal(stored.refs[0].title,'Один','UTF-8 survives');
}

// ---- conflicts: id with another body, refs, time, type; nothing partial committed ------------------------------------------
{
 const {env,file}=world();
 await Store.publishEvent(env,slot());
 const before=sql(file,'SELECT * FROM event_record');
 for(const [label,variant] of [
  ['another detail',slot({details:{outcome:'ok',added:3,removed:1}})],
  ['another occurred_at',slot({occurredAt:'2026-12-05T10:00:01.000Z'})],
  ['another type',slot({type:'ratings'})],
  ['an extra reference',slot({refs:[...slot().refs,{role:'added',ord:2,sourceKind:'letterboxd',sourceRef:'zzz',title:'Четыре'}]})],
  ['another title',slot({refs:slot().refs.map((ref,i)=>i===0?{...ref,title:'Другой'}:ref)})],
  ['a rating on an added film',slot({refs:slot().refs.map((ref,i)=>i===0?{...ref,rating:4}:ref)})],
 ]){
  assert.equal(await code(Store.publishEvent(env,variant)),'event_identity_conflict',label);
  assert.deepEqual(sql(file,'SELECT * FROM event_record'),before,label+': the stored row is unchanged');
  assert.equal(count(file,'event_ref'),3,label+': no child row was added');
 }
 // epg and every other type have no mutation: a different body is a conflict.
 await Store.publishEvent(env,{id:'epg-1',type:'epg',occurredAt:AT,details:{a:1}});
 assert.equal(await code(Store.publishEvent(env,{id:'epg-1',type:'epg',occurredAt:AT,details:{a:2}})),'event_identity_conflict');
}

// ---- atomic rollback of parent plus children ------------------------------------------------------------------------------
{
 const {env,file}=world();
 // A canonical film that does not exist is refused by the foreign key on the LAST row: the parent and the earlier children roll back.
 const bad=slot({refs:[...slot().refs,{role:'film',ord:0,sourceKind:'film_id',sourceRef:'film:nope',filmId:'film:nope'}]});
 assert.equal(await code(Store.publishEvent(env,bad)),'event_record_unavailable');
 assert.equal(count(file,'event_record'),0);assert.equal(count(file,'event_ref'),0);assert.equal(count(file,'event_legacy_key'),0);
 assert.equal(sql(file,"SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='event_record'),0) AS n")[0].n,0,'a rolled-back batch consumes no seq');
 // Many children across several statements: still one batch.
 const many=slot({id:'many',refs:Array.from({length:30},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'r'+i,title:'Ф'+i}))});
 const sizes=[];
 const spy={DB:{prepare:text=>env.DB.prepare(text),batch:async list=>{if(list.some(item=>/^\s*INSERT INTO event_record/.test(item.text)))sizes.push(list.length);return env.DB.batch(list);}}};
 await Store.publishEvent(spy,many);
 assert.deepEqual(sizes,[1+1+1+Math.ceil(30/Store.REFS_PER_STATEMENT)+1+1],'the Events authority fence, parent, its change count, ceil(30/7) child statements, the alias key and the completeness assertion are ONE write batch');
 assert.equal(count(file,'event_ref',"event_id='many'"),30);
 // Direct SQL: a child under a missing parent, a duplicate ordinal with another body and a new ordinal after the parent is visible are refused.
 const stored=(await Store.readEvent(env,'many')).row;
 assert.throws(()=>exec(file,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('ghost','${stored.gen}','added',0,'other','x')`),/event_ref_orphan/);
 assert.throws(()=>exec(file,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('many','${stored.gen}','added',0,'other','changed')`),/event_ref_conflict/);
 assert.throws(()=>exec(file,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('many','${stored.gen}','added',99,'other','late')`),/event_ref_sealed/);
 assert.throws(()=>exec(file,`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) VALUES ('many','${'0'.repeat(64)}','added',99,'other','late')`),/event_ref_orphan/,'a child of another generation has no parent');
}

// ---- inline bound: refused whole, nothing written or truncated ------------------------------------------------------------
{
 const {env,file}=world();
 const refs=Array.from({length:Store.INLINE_MAX_REFS+1},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'r'+i}));
 assert.equal(await code(Store.publishEvent(env,slot({id:'big',refs}))),'event_inline_bound_exceeded');
 assert.equal(await code(Store.publishEvent(env,slot({id:'bigd',details:{text:'я'.repeat(Store.INLINE_MAX_DETAILS_BYTES)}}))),'event_inline_bound_exceeded','the bound counts UTF-8 bytes');
 assert.equal(count(file,'event_record'),0);
 // At the bound it still publishes, whole: no product cap (the list is not shortened).
 const atBound=Array.from({length:Store.INLINE_MAX_REFS},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'r'+i,title:'Ж'.repeat(200)}));
 const result=await Store.publishEvent(env,slot({id:'at-bound',refs:atBound}));
 assert.equal(result.outcome,'published');assert.equal(count(file,'event_ref',"event_id='at-bound'"),Store.INLINE_MAX_REFS);
 // Worst-case film under the eventFilmOf caps (id 80, title 200, tmdb 20, ratingObservedAt 40) of four-byte characters, as in the probe.
 const worst=slot({id:'worst',refs:[{role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'я'.repeat(80),title:'😀'.repeat(200),tmdb:'9'.repeat(20),rating:4.5,ratingObservedAt:'😀'.repeat(40),explainedBy:['watched','rated']}]});
 assert.equal((await Store.publishEvent(env,worst)).outcome,'published');
 assert.equal(sql(file,"SELECT title FROM event_ref WHERE event_id='worst'")[0].title,'😀'.repeat(200));
}

// ---- verified and unresolved Film references ------------------------------------------------------------------------------
{
 const {env,file}=world();
 exec(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:100',1,'2026-12-05T00:00:00.000Z')");
 const body=film=>slot({id:'film-refs',refs:[
  {role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'lid1',title:'A',...film},
  {role:'added',ord:1,sourceKind:'letterboxd',sourceRef:'lid2',title:'B'},
 ]});
 const first=await Store.publishEvent(env,body({filmId:'film:100'}));
 assert.equal(first.outcome,'published');
 const rows=sql(file,"SELECT ord,source_ref,film_id FROM event_ref WHERE event_id='film-refs' ORDER BY ord");
 assert.deepEqual(rows,[{ord:0,source_ref:'lid1',film_id:'film:100'},{ord:1,source_ref:'lid2',film_id:null}],'verified becomes film_id, unresolved keeps only the source reference');
 // The resolved film_id is not evidence: the same body without it, or with it, replays.
 assert.equal((await Store.publishEvent(env,body({}))).outcome,'replayed');
 // Events of this film: the indexed read by the resolved film_id.
 assert.deepEqual(sql(file,"SELECT DISTINCT event_id FROM event_ref WHERE film_id='film:100'").map(r=>r.event_id),['film-refs']);
 // Resolving later fills film_id once and never touches the reference as written, the digest or rev.
 exec(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:200','1','2026-12-05T00:00:00.000Z')");
 exec(file,"UPDATE event_ref SET film_id='film:200' WHERE event_id='film-refs' AND ord=1");
 assert.throws(()=>exec(file,"UPDATE event_ref SET film_id='film:100' WHERE event_id='film-refs' AND ord=1"),/event_ref_film_id/);
 assert.throws(()=>exec(file,"UPDATE event_ref SET source_ref='other' WHERE event_id='film-refs' AND ord=1"),/event_ref_immutable/);
 assert.equal((await Store.publishEvent(env,body({}))).outcome,'replayed');
 assert.equal(sql(file,"SELECT rev FROM event_record WHERE id='film-refs'")[0].rev,0);
 assert.equal(await code(Store.publishEvent(env,body({filmId:'x'}))),'event_invalid_ref');
}

// ---- legitimate watchlist mutation: rating on a removed film --------------------------------------------------------------
{
 const {env,file}=world();
 const first=await Store.publishEvent(env,slot());
 const removed=(over)=>slot({refs:slot().refs.map(ref=>ref.role==='removed'?{...ref,...over}:ref)});
 // none -> confirmed: value and metadata filled, rev 1, no new seq, no new published_at.
 const m1=await Store.publishEvent(env,removed({rating:4.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}));
 assert.equal(m1.outcome,'mutated');assert.equal(m1.rev,1);assert.equal(m1.seq,first.seq);assert.equal(m1.publishedAt,first.publishedAt);
 const row=sql(file,"SELECT rating,rating_observed_at,explained_by FROM event_ref WHERE role='removed'")[0];
 assert.deepEqual(row,{rating:4.5,rating_observed_at:'2026-12-05T12:00:00.000Z',explained_by:'["watched"]'});
 assert.notEqual(m1.revDigest,first.gen);
 // Replays: the current revision, and the ORIGINAL (also after later revisions), are no-ops.
 assert.equal((await Store.publishEvent(env,removed({rating:4.5,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}))).outcome,'replayed');
 assert.equal((await Store.publishEvent(env,slot())).outcome,'replayed','a replay of the original after a revision is not a conflict');
 // A stale earlier revision (value without metadata) is settled; nothing changes.
 assert.equal((await Store.publishEvent(env,removed({rating:4.5}))).outcome,'settled');
 assert.equal(sql(file,"SELECT rev FROM event_record")[0].rev,1);
 // The value is never changed or cleared; metadata never changed once present.
 assert.equal(await code(Store.publishEvent(env,removed({rating:3,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}))),'event_identity_conflict');
 assert.equal(await code(Store.publishEvent(env,removed({rating:4.5,ratingObservedAt:'2026-12-06T12:00:00.000Z'}))),'event_identity_conflict');
 assert.throws(()=>exec(file,"UPDATE event_ref SET rating=2 WHERE role='removed'"),/event_ref_rating/);
 assert.throws(()=>exec(file,"UPDATE event_ref SET rating=NULL WHERE role='removed'"),/event_ref_rating/);
 // Metadata is filled when absent, including for an already confirmed, unchanged value.
 const {env:env2,file:file2}=world();
 await Store.publishEvent(env2,slot());
 await Store.publishEvent(env2,slot({refs:slot().refs.map(ref=>ref.role==='removed'?{...ref,rating:4}:ref)}));
 const m2=await Store.publishEvent(env2,slot({refs:slot().refs.map(ref=>ref.role==='removed'?{...ref,rating:4,ratingObservedAt:'2026-12-05T12:00:00.000Z'}:ref)}));
 assert.equal(m2.outcome,'mutated');assert.equal(m2.rev,2);
 assert.equal(sql(file2,"SELECT rating_observed_at FROM event_record r JOIN event_ref c ON c.event_id=r.id WHERE c.role='removed'")[0].rating_observed_at,'2026-12-05T12:00:00.000Z');
 // A rating on an ADDED film is not a permitted mutation.
 assert.equal(await code(Store.publishEvent(env2,slot({refs:slot().refs.map((ref,i)=>i===0?{...ref,rating:5}:ref)}))),'event_identity_conflict');
 // The seq space is untouched by mutations.
 assert.equal(sql(file2,"SELECT seq FROM sqlite_sequence WHERE name='event_record'")[0].seq,1);
}

// ---- legitimate discovery graph -------------------------------------------------------------------------------------------
{
 const hour=(phase,over={})=>({id:'discovery-g1-2026120510',type:'discovery',occurredAt:AT,phase,details:{kind:phase==='report_failed'?'report_failed':'hour',phase,over},...over.top});
 const {env,file}=world();
 const notice=await Store.publishEvent(env,hour('report_failed'));
 assert.equal(notice.outcome,'published');
 // a notice over a notice is a replay; a notice never replaces anything
 assert.equal((await Store.publishEvent(env,hour('report_failed'))).outcome,'replayed');
 const prov=await Store.publishEvent(env,hour('provisional'));
 assert.equal(prov.outcome,'mutated');assert.equal(prov.seq,notice.seq);assert.equal(prov.publishedAt,notice.publishedAt);
 assert.equal((await Store.publishEvent(env,hour('report_failed'))).outcome,'replayed','the original is recognised by gen');
 assert.equal((await Store.publishEvent(env,hour('report_failed',{x:1}))).outcome,'settled','a notice over a provisional is a settled no-op');
 const final=await Store.publishEvent(env,hour('final'));
 assert.equal(final.outcome,'mutated');assert.equal(final.rev,2);
 assert.equal((await Store.publishEvent(env,hour('provisional',{x:2}))).outcome,'settled','a provisional over a final');
 assert.equal((await Store.publishEvent(env,hour('final',{x:3}))).outcome,'settled','anything over a final');
 assert.equal(sql(file,'SELECT phase FROM event_record')[0].phase,'final');
 assert.equal(JSON.parse(sql(file,'SELECT details FROM event_record')[0].details).phase,'final','the replaced body is not retained');
 // report_failed -> final directly.
 const direct={...hour('final'),id:'discovery-g1-2026120511',occurredAt:'2026-12-05T11:00:00.000Z'};
 await Store.publishEvent(env,{...direct,phase:'report_failed',details:{kind:'report_failed'}});
 assert.equal((await Store.publishEvent(env,direct)).outcome,'mutated');
 // Another hour time on the same id is a conflict, not a transition.
 const notice2={...direct,id:'discovery-g1-2026120512',occurredAt:'2026-12-05T12:00:00.000Z',phase:'report_failed',details:{kind:'report_failed'}};
 await Store.publishEvent(env,notice2);
 assert.equal(await code(Store.publishEvent(env,{...notice2,occurredAt:'2026-12-05T12:00:01.000Z',phase:'provisional',details:{kind:'hour',z:1}})),'event_identity_conflict');
 assert.equal(await code(Store.publishEvent(env,{...direct,occurredAt:'2026-12-05T11:00:01.000Z',details:{kind:'hour',z:1}})),'event_identity_conflict','a different frozen occurrence is never settled, whatever the phase');
 // Direct SQL cannot skip the revision step.
 assert.throws(()=>exec(file,"UPDATE event_record SET rev=rev+2"),/event_record_rev/);
 assert.throws(()=>exec(file,"UPDATE event_record SET published_at='2026-12-06T00:00:00.000Z'"),/event_record_immutable/);
 assert.throws(()=>exec(file,"DELETE FROM event_record"),/event_record_no_delete/);
}

// ---- monotone live publication order, archive order, alias compatibility --------------------------------------------------
{
 const {env,file}=world();
 const ids=[];
 for(let i=0;i<5;i++){const result=await Store.publishEvent(env,{id:'live-'+i,type:'epg',occurredAt:'2026-12-05T0'+i+':00:00.000Z',details:{i}});ids.push(result);}
 for(let i=1;i<ids.length;i++){assert.ok(ids[i].seq>ids[i-1].seq);assert.ok(ids[i].publishedAt>=ids[i-1].publishedAt,'published_at never decreases with seq');}
 // A future-dated head raises later published_at (never sorts behind an earlier seq).
 exec(file,"UPDATE sqlite_sequence SET seq=seq WHERE name='event_record'");
 const feed=sql(file,'SELECT id FROM event_record ORDER BY sort_key').map(row=>row.id);
 assert.deepEqual(feed,['live-4','live-3','live-2','live-1','live-0'],'later seq first among live rows published at the same instant');
 // Archive rows (written by the later import tool, here by direct SQL): the legacy order, live before archive at an equal time, whatever
 // the order of ingestion; the legacy keys of two ids and several keys naming one id.
 const archive=(id,at,seqHint)=>{
  const ms=Date.parse(at);
  const key=String(9999999999999-ms).padStart(13,'0')+'1'+id;
  const digest=(id.charCodeAt(0).toString(16).padStart(2,'0')).repeat(32);
  exec(file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count) VALUES (${seqHint},'${id}','watchlist','archive',0,'${at}','${at}','${key}','${digest}',0,'${digest}','{}',0)`);
 };
 const published=sql(file,'SELECT published_at FROM event_record WHERE id=\'live-0\'')[0].published_at;
 archive('B',published,100);archive('A',published,101);archive('C','2025-03-01T10:00:00.000Z',102);
 const order=sql(file,'SELECT id FROM event_record WHERE id IN (\'live-0\',\'A\',\'B\',\'C\') ORDER BY sort_key').map(row=>row.id);
 assert.deepEqual(order,['live-0','A','B','C'],'live before archive at an equal time, then the legacy id ascending, independent of ingestion order');
 // A wrong or hand-made sort_key is refused by the CHECK.
 assert.throws(()=>exec(file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count) VALUES (200,'Z','watchlist','archive',0,'${published}','${published}','not-a-key','${'a'.repeat(64)}',0,'${'a'.repeat(64)}','{}',0)`),/CHECK constraint failed/);
 // Live seq is above every stored one: the next live publish continues above the archive rows' numbers.
 const after=await Store.publishEvent(env,{id:'live-5',type:'epg',occurredAt:AT,details:{}});
 assert.ok(after.seq>102);
 // Aliases: several legacy keys name one id; a key names exactly one id; an alias is immutable.
 const row=(await Store.readEvent(env,'live-0')).row;
 const k=n=>'events/items/'+String(n).padStart(13,'0')+'-live-0.json';
 exec(file,`INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES ('${k(1)}','live-0','e1','2025-01-01T00:00:00.000Z')`);
 exec(file,`INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES ('${k(1)}','live-0','e1','2025-01-01T00:00:00.000Z')`);
 exec(file,`INSERT INTO event_legacy_key (legacy_key,event_id) VALUES ('${k(2)}','live-0')`);
 assert.equal(count(file,'event_legacy_key',"event_id='live-0'"),3,'the derived key plus two aliases');
 assert.throws(()=>exec(file,`INSERT INTO event_legacy_key (legacy_key,event_id) VALUES ('${k(1)}','live-1')`),/event_legacy_key_conflict/);
 assert.throws(()=>exec(file,`UPDATE event_legacy_key SET event_id='live-1' WHERE legacy_key='${k(1)}'`),/event_legacy_key_immutable/);
 assert.equal(row.id,'live-0');
 // A second publication of an id registers no duplicate alias.
 await Store.publishEvent(env,{id:'live-0',type:'epg',occurredAt:'2026-12-05T00:00:00.000Z',details:{i:0}});
 assert.equal(count(file,'event_legacy_key',"event_id='live-0'"),3);
}

// ---- same-D1 witness acknowledgement and the external failure boundary ----------------------------------------------------
{
 const {env,file}=world();
 exec(file,"CREATE TABLE witness (id TEXT PRIMARY KEY, state TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0)");
 exec(file,"INSERT INTO witness (id,state) VALUES ('w1','pending'),('w2','pending')");
 const flip=id=>env.DB.prepare("UPDATE witness SET state='delivered', delivered=1 WHERE id=?").bind(id);
 const done=await Store.publishEvent(env,slot(),{witness:[flip('w1')]});
 assert.equal(done.outcome,'published');
 assert.equal(sql(file,"SELECT state FROM witness WHERE id='w1'")[0].state,'delivered','visibility and the marker commit together');
 // A conflict aborts the whole batch: the marker stays pending.
 assert.equal(await code(Store.publishEvent(env,slot({details:{x:1}}),{witness:[flip('w2')]})),'event_identity_conflict');
 assert.equal(sql(file,"SELECT state FROM witness WHERE id='w2'")[0].state,'pending');
 // A lost reply: the marker is still pending but the Event is visible; the retry is a replay and acknowledges it.
 exec(file,"UPDATE witness SET state='pending', delivered=0 WHERE id='w1'");
 const retry=await Store.publishEvent(env,slot(),{witness:[flip('w1')]});
 assert.equal(retry.outcome,'replayed');
 assert.equal(sql(file,"SELECT state FROM witness WHERE id='w1'")[0].state,'delivered');
 assert.equal(count(file,'event_record'),1);
 // External witness: the call reports visibility only after the row is read back; an unreadable store is a fault, so no ack is made.
 const flaky={DB:{prepare:text=>env.DB.prepare(text),batch:async()=>{throw new Error('D1_ERROR: network');}}};
 let acked=false;
 try{const result=await Store.publishEvent(flaky,slot({id:'ext'}));acked=result.visible;}catch(error){assert.equal(error.code,'event_record_unavailable');}
 assert.equal(acked,false,'a failed publication is never acknowledged');
 assert.equal(count(file,'event_record',"id='ext'"),0);
 const ok=await Store.publishEvent(env,slot({id:'ext'}));
 assert.equal(ok.visible,true);
}

// ---- no new product cap: the stored list equals the written list; existing writers untouched ------------------------------
{
 const {env,file}=world();
 const refs=Array.from({length:250},(_,i)=>({role:i<130?'added':'removed',ord:i<130?i:i-130,sourceKind:'letterboxd',sourceRef:'r'+i}));
 await Store.publishEvent(env,slot({id:'uncapped',refs}));
 assert.equal(count(file,'event_ref',"event_id='uncapped'"),250,'more than FILM_CAP per role is stored whole');
 assert.equal(count(file,'event_publication'),0,'the 0057 index is not written');
}

// ---- ADVERSARIAL INTERLEAVINGS (review of 664851d): the classification and the acknowledgement are fenced inside the batch ----------
// `interleave(env, hook)` runs `hook` ONCE, right before the first WRITE batch of the wrapped caller: the other writer commits between this
// caller's planning read and its batch, which a sequential retry cannot reproduce.
const interleave=(env,hook)=>{let fired=false;return {DB:{prepare:text=>env.DB.prepare(text),batch:async list=>{if(!fired&&list.some(item=>/^\s*(INSERT|UPDATE)/.test(item.text))){fired=true;await hook();}return env.DB.batch(list);}}};};
const witnessWorld=()=>{const w=world();exec(w.file,"CREATE TABLE witness (id TEXT PRIMARY KEY, state TEXT NOT NULL, acks INTEGER NOT NULL DEFAULT 0); INSERT INTO witness (id,state) VALUES ('wa','pending'),('wb','pending')");
 w.ack=id=>w.env.DB.prepare("UPDATE witness SET state='delivered', acks=acks+1 WHERE id=?").bind(id);w.read=id=>sql(w.file,`SELECT state,acks FROM witness WHERE id='${id}'`)[0];return w;};
{
 // P1-1: two rating fills of DIFFERENT removed films at rev 0. B commits rev 1 between A's read and batch: A's batch aborts whole (its
 // witness with it), A re-plans from the coherent state and acknowledges exactly once with its own mutation.
 const two=over=>slot({refs:[{role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'f0',title:'Нуль'},{role:'removed',ord:1,sourceKind:'letterboxd',sourceRef:'f1',title:'Один'}].map((ref,i)=>({...ref,...(over[i]||{})}))});
 const w=witnessWorld();
 await Store.publishEvent(w.env,two([]));
 const wrapped=interleave(w.env,()=>Store.publishEvent(w.env,two([{rating:3,ratingObservedAt:'2026-12-05T12:00:00.000Z'}])));
 const a=await Store.publishEvent(wrapped,two([null,{rating:4.5,ratingObservedAt:'2026-12-05T12:01:00.000Z'}]),{witness:[w.ack('wa')]});
 assert.equal(a.outcome,'mutated');assert.equal(a.rev,2,'B took rev 1, A re-planned on it and took rev 2');
 assert.deepEqual(sql(w.file,"SELECT ord,rating FROM event_ref ORDER BY ord"),[{ord:0,rating:3},{ord:1,rating:4.5}]);
 assert.deepEqual(w.read('wa'),{state:'delivered',acks:1},'the witness committed exactly once, with the mutation that is really committed');
 // The same race where A's fill has become a no-op (B already filled the same value): settled, still acknowledged once.
 const w2=witnessWorld();
 await Store.publishEvent(w2.env,two([]));
 const same={rating:3,ratingObservedAt:'2026-12-05T12:00:00.000Z'};
 const settled=await Store.publishEvent(interleave(w2.env,()=>Store.publishEvent(w2.env,two([same]))),two([same]),{witness:[w2.ack('wa')]});
 assert.equal(settled.outcome,'replayed');assert.equal(settled.rev,1);assert.deepEqual(w2.read('wa'),{state:'delivered',acks:1});
 // A fill that loses to a CONFLICTING value of the other writer is a conflict and its witness stays pending.
 const w3=witnessWorld();
 await Store.publishEvent(w3.env,two([]));
 assert.equal(await code(Store.publishEvent(interleave(w3.env,()=>Store.publishEvent(w3.env,two([{rating:3}]))),two([{rating:5}]),{witness:[w3.ack('wa')]})),'event_identity_conflict');
 assert.deepEqual(w3.read('wa'),{state:'pending',acks:0});
}
{
 // P1-1: competing Discovery transitions.
 const hour=(phase,x=0)=>({id:'discovery-hour-20261205-2026120510',type:'discovery',occurredAt:AT,phase,details:{kind:phase==='report_failed'?'report_failed':'hour',phase,x}});
 const w=witnessWorld();
 await Store.publishEvent(w.env,hour('report_failed'));
 const toFinal=await Store.publishEvent(interleave(w.env,()=>Store.publishEvent(w.env,hour('provisional'))),hour('final'),{witness:[w.ack('wa')]});
 assert.equal(toFinal.outcome,'mutated');assert.equal(toFinal.rev,2);assert.equal(w.read('wa').acks,1);
 const w2=witnessWorld();
 await Store.publishEvent(w2.env,hour('report_failed'));
 const lost=await Store.publishEvent(interleave(w2.env,()=>Store.publishEvent(w2.env,hour('final'))),hour('provisional'),{witness:[w2.ack('wa')]});
 assert.equal(lost.outcome,'settled','a provisional that lost the race to the final is settled');
 assert.equal(sql(w2.file,'SELECT phase,rev FROM event_record')[0].phase,'final');assert.deepEqual(w2.read('wa'),{state:'delivered',acks:1});
 // The database itself refuses a phase that goes down, a phase for a row without one and details changing alone.
 assert.throws(()=>exec(w2.file,"UPDATE event_record SET rev=rev+1, phase='provisional'"),/event_record_phase/);
 assert.throws(()=>exec(w2.file,"UPDATE event_record SET rev=rev+1, details='{\"z\":1}'"),/event_record_details/);
}
{
 // Re-review P1.1: there is no unchecked witness. The default is exactly one changed row; a statement that may change none must carry the
 // owning domain's transaction-time `settled` postcondition, and 'any' no longer exists.
 const w=witnessWorld();
 const missing=w.env.DB.prepare("UPDATE witness SET state='delivered' WHERE id='nope'").bind();
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[missing]})),'event_witness_unmatched');
 assert.equal(count(w.file,'event_record'),0,'the first publication rolled back with the unmatched marker');
 assert.equal(count(w.file,'event_ref'),0);
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[{statement:missing,expect:'any'}]})),'event_invalid_witness','the escape hatch is gone');
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[{statement:missing,changes:0}]})),'event_invalid_witness');
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[{statement:missing,settled:{sql:''}}]})),'event_invalid_witness');
 assert.equal(count(w.file,'event_record'),0);
 // Exactly one: a statement that changes two rows is not the contract either.
 const both=w.env.DB.prepare("UPDATE witness SET state='delivered'").bind();
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[both]})),'event_witness_unmatched');
 assert.equal(count(w.file,'event_record'),0);
 // A zero-change success needs the domain's proof: the already delivered SAME witness passes, a missing, wrong or superseded one does not.
 const cas=id=>w.env.DB.prepare("UPDATE witness SET state='delivered', acks=acks+1 WHERE id=? AND state='pending'").bind(id);
 const proof=id=>({sql:"SELECT state='delivered' FROM witness WHERE id=?",binds:[id]});
 const first=await Store.publishEvent(w.env,slot(),{witness:[{statement:cas('wa'),settled:proof('wa')}]});
 assert.equal(first.outcome,'published');assert.deepEqual(w.read('wa'),{state:'delivered',acks:1});
 // Lost reply: the CAS changes nothing now, the settled proof (same witness delivered) accepts the replay; no second acknowledgement.
 const again=await Store.publishEvent(w.env,slot(),{witness:[{statement:cas('wa'),settled:proof('wa')}]});
 assert.equal(again.outcome,'replayed');assert.deepEqual(w.read('wa'),{state:'delivered',acks:1});
 // Wrong or missing evidence: the statement matches nothing and the proof is false (wb still pending / nope absent).
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[{statement:cas('nope'),settled:proof('wb')}]})),'event_witness_unmatched');
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[{statement:cas('nope'),settled:proof('nope')}]})),'event_witness_unmatched');
 assert.equal(await code(Store.publishEvent(w.env,slot(),{witness:[cas('wa')]})),'event_witness_unmatched','no proof, no zero-change success');
 assert.deepEqual(w.read('wb'),{state:'pending',acks:0});
 // The same on a mutation: it rolls back whole when the evidence is missing or wrong.
 const filled=slot({refs:slot().refs.map(ref=>ref.role==='removed'?{...ref,rating:4,ratingObservedAt:'2026-12-05T12:00:00.000Z'}:ref)});
 assert.equal(await code(Store.publishEvent(w.env,filled,{witness:[{statement:cas('nope'),settled:proof('wb')}]})),'event_witness_unmatched');
 assert.equal(sql(w.file,'SELECT rev FROM event_record')[0].rev,0,'the mutation rolled back with the unproven witness');
 assert.equal(sql(w.file,"SELECT rating FROM event_ref WHERE role='removed'")[0].rating,null);
 assert.equal((await Store.publishEvent(w.env,filled,{witness:[{statement:cas('wb'),settled:proof('wb')}]})).outcome,'mutated');
 assert.deepEqual(w.read('wb'),{state:'delivered',acks:1});
 assert.equal(w.read('wa').acks,1);
}
{
 // P1-2: two identical first publications. Both read absence; exactly one inserts. The other is a replay, not a second announcement.
 const w=world();
 const second=await Store.publishEvent(interleave(w.env,()=>Store.publishEvent(w.env,slot()).then(result=>{assert.equal(result.outcome,'published');})),slot());
 assert.equal(second.outcome,'replayed','the caller that did not insert the parent reports a replay');
 assert.equal(count(w.file,'event_record'),1);assert.equal(count(w.file,'event_ref'),3);assert.equal(count(w.file,'event_legacy_key'),1);
 // The replay of the ORIGINAL after a legal revision landed between its read and its batch: a replay, not a child-trigger failure.
 const w2=world();
 const revise=async()=>{await Store.publishEvent(w2.env,slot());const filled=await Store.publishEvent(w2.env,slot({refs:slot().refs.map(ref=>ref.role==='removed'?{...ref,rating:4,ratingObservedAt:'2026-12-05T12:00:00.000Z',explainedBy:['watched']}:ref)}));assert.equal(filled.outcome,'mutated');};
 const late=await Store.publishEvent(interleave(w2.env,revise),slot());
 assert.equal(late.outcome,'replayed');assert.equal(late.rev,1);assert.equal(count(w2.file,'event_ref'),3);
 // A stored generation that is not complete is never acknowledged (an archive-style parent that claims children it does not have).
 const w3=witnessWorld();
 const at='2025-03-01T10:00:00.000Z',h='e'.repeat(64);
 exec(w3.file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count) VALUES (50,'torn','watchlist','archive',0,'${at}','${at}','${String(9999999999999-Date.parse(at)).padStart(13,'0')}1torn','${h}',0,'${h}','{}',3)`);
 assert.equal(await code(Store.publishEvent(w3.env,{id:'torn',type:'watchlist',occurredAt:at,details:{}},{witness:[w3.ack('wa')]})),'event_record_inconsistent');
 assert.deepEqual(w3.read('wa'),{state:'pending',acks:0},'an incomplete generation is not acknowledged');
}
{
 // P1-3: Discovery outside the hourly report graph.
 const w=world();
 const start={id:'discovery-start-1',type:'discovery',occurredAt:AT,details:{kind:'start',n:1}};
 assert.equal((await Store.publishEvent(w.env,start)).outcome,'published');
 assert.equal((await Store.publishEvent(w.env,start)).outcome,'replayed');
 assert.equal(await code(Store.publishEvent(w.env,{...start,details:{kind:'start',n:2}})),'event_identity_conflict','a non-hour Discovery body is never settled over another');
 assert.equal(await code(Store.publishEvent(w.env,{...start,phase:'provisional',details:{kind:'hour'}})),'event_identity_conflict','a non-hour record is not overwritten by a report');
 assert.equal(await code(Store.publishEvent(w.env,{...start,phase:'final',details:{kind:'hour'}})),'event_identity_conflict');
 assert.equal(sql(w.file,"SELECT phase,rev FROM event_record WHERE id='discovery-start-1'")[0].phase,null);
 // Another occurrence, references or sources on an hour id are conflicts too, at every phase.
 const hour={id:'discovery-hour-1',type:'discovery',occurredAt:AT,phase:'report_failed',details:{kind:'report_failed'}};
 await Store.publishEvent(w.env,hour);
 for(const variant of [{occurredAt:'2026-12-05T10:00:01.000Z',phase:'final'},{phase:'final',sources:[{kind:'run',ref:'r'}]},{phase:'final',refs:[{role:'film',ord:0,sourceKind:'other',sourceRef:'x'}]}])
  assert.equal(await code(Store.publishEvent(w.env,{...hour,details:{kind:'hour'},...variant})),'event_identity_conflict');
 assert.equal(await code(Store.publishEvent(w.env,{...hour,phase:'bogus'})),'event_invalid_phase');
 assert.equal(await code(Store.publishEvent(w.env,{id:'w-phase',type:'watchlist',occurredAt:AT,phase:'final',details:{}})),'event_invalid_phase');
}
{
 // P1-4: the actual shapes. Uncapped EPG watchlist film (no 200-character title cap, an id above the slot grammar), ratings groups with
 // `previous` ratings, typed source relationships.
 const w=world();
 const epg={id:'epg-watchlist-1',type:'watchlist',occurredAt:AT,details:{total:2,baseline:false},sources:[{kind:'run',ref:'epg-run-9'}],refs:[
  {role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'film-id-'+'x'.repeat(292),title:'Я'.repeat(5000),year:2001,tmdb:'123456789012'},
  {role:'added',ord:1,sourceKind:'letterboxd',sourceRef:'abc',title:null,year:null},
  {role:'removed',ord:0,sourceKind:'letterboxd',sourceRef:'old',title:'Старый',year:1999,rating:3.5,ratingObservedAt:'2026-12-01T00:00:00.000Z',explainedBy:['rated']},
 ]};
 assert.equal((await Store.publishEvent(w.env,epg)).outcome,'published');
 const back=await Store.readEvent(w.env,'epg-watchlist-1');
 assert.equal(back.refs.find(r=>r.role==='added'&&r.ord===0).title.length,5000,'an uncapped EPG title is stored whole');
 assert.equal(back.refs.find(r=>r.role==='added'&&r.ord===0).source_ref.length,300);
 assert.equal(back.refs.find(r=>r.role==='added'&&r.ord===1).year,null);
 assert.deepEqual(back.sources.map(r=>({kind:r.kind,ref:r.ref})),[{kind:'run',ref:'epg-run-9'}]);
 // Ratings groups added, updated (with the previous rating), rated and resolved; writer, run and slot identities as typed sources.
 const ratings={id:'ratings-run-77',type:'ratings',occurredAt:AT,details:{runId:'run-77',state:'applied',more:{added:3}},
  sources:[{kind:'run',ref:'run-77'},{kind:'slot',ref:'2026-12-05T1800'},{kind:'writer',ref:'letterboxd_ratings'}],
  refs:[
   {role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'a1',rating:4},
   {role:'updated',ord:0,sourceKind:'letterboxd',sourceRef:'u1',rating:4.5,previousRating:3},
   {role:'rated',ord:0,sourceKind:'letterboxd',sourceRef:'r1',rating:5,title:'Оценён'},
   {role:'resolved',ord:0,sourceKind:'letterboxd',sourceRef:'v1'},
  ]};
 assert.equal((await Store.publishEvent(w.env,ratings)).outcome,'published');
 const got=sql(w.file,"SELECT role,source_ref,rating,previous_rating FROM event_ref WHERE event_id='ratings-run-77' ORDER BY role");
 assert.deepEqual(got.map(r=>r.role),['added','rated','resolved','updated']);
 assert.equal(got.find(r=>r.role==='updated').previous_rating,3);
 assert.deepEqual(sql(w.file,"SELECT event_id FROM event_source WHERE kind='run' AND ref='run-77'").map(r=>r.event_id),['ratings-run-77'],'the Event of a run is an indexed read by its typed source');
 assert.equal((await Store.publishEvent(w.env,ratings)).outcome,'replayed');
 assert.equal(await code(Store.publishEvent(w.env,{...ratings,sources:[{kind:'run',ref:'run-78'}]})),'event_identity_conflict','another source is another body');
 // A shape that does not fit is refused, never silently reduced: an unknown key, a value above the transport bound.
 assert.equal(await code(Store.publishEvent(w.env,{...ratings,id:'r2',refs:[{role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'a',extra:1}]})),'event_invalid_ref');
 assert.equal(await code(Store.publishEvent(w.env,{...ratings,id:'r3',refs:[{role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'a',title:'я'.repeat(Store.FIELD_BYTES)}]})),'event_inline_bound_exceeded');
 assert.equal(await code(Store.publishEvent(w.env,{...ratings,id:'r4',refs:[{role:'Added',ord:0,sourceKind:'letterboxd',sourceRef:'a'}]})),'event_invalid_ref');
 assert.equal(count(w.file,'event_record',"id IN ('r2','r3','r4')"),0);
 // Many large titles still go in several statements under the byte budget (no row is dropped or shortened).
 const heavy={id:'heavy',type:'watchlist',occurredAt:AT,details:{},refs:Array.from({length:40},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'h'+i,title:'Ж'.repeat(20000)}))};
 const batches=[];
 const spy={DB:{prepare:text=>w.env.DB.prepare(text),batch:async list=>{if(list.some(item=>/^\s*INSERT INTO event_record/.test(item.text)))batches.push(list.map(item=>item.text.length));return w.env.DB.batch(list);}}};
 assert.equal((await Store.publishEvent(spy,heavy)).outcome,'published');
 assert.equal(count(w.file,'event_ref',"event_id='heavy'"),40);
 assert.ok(batches[0].every(length=>length<100000),'every statement text stays below the 100,000-byte statement limit');
 // One ref can carry several individually valid 80,000-byte values: such a ref is alone in its statement (grouping only splits BETWEEN rows),
 // so the bytes bound to one statement are at most one ref's, never an aggregate of many; they stay far below the 2 MB row limit.
 const wide=Array.from({length:3},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'a'.repeat(70000)+i,title:'b'.repeat(70000)}));
 const sizes=[];
 const spy2={DB:{prepare:text=>w.env.DB.prepare(text),batch:async list=>{if(list.some(item=>/^\s*INSERT INTO event_record/.test(item.text)))for(const item of list)if(/^\s*INSERT INTO event_ref/.test(item.text))sizes.push(item.text.length);return w.env.DB.batch(list);}}};
 assert.equal((await Store.publishEvent(spy2,{id:'wide',type:'watchlist',occurredAt:AT,details:{},refs:wide})).outcome,'published');
 assert.equal(sizes.length,3,'a ref above the statement byte budget is alone in its statement');
 assert.ok(sizes.every(length=>length<2_000_000),'one statement binds one ref: far below the 2 MB row limit');
}
{
 // P1-5: the writer is fail-closed. A partially applied schema (a missing guard) admits and acknowledges nothing.
 const partial=migratedD1();exec(partial,'DROP TRIGGER event_ref_insert_guard;');
 const env=witnessWorldOn(partial);
 assert.equal(await code(Store.publishEvent(env.env,slot(),{witness:[env.ack('wa')]})),'event_record_schema_invalid');
 assert.equal(count(partial,'event_record'),0);assert.deepEqual(env.read('wa'),{state:'pending',acks:0});
 const noAssert=migratedD1();exec(noAssert,'DROP TRIGGER event_assert_insert;');
 assert.equal(await code(Store.publishEvent({DB:d1Standin(noAssert)},slot())),'event_record_schema_invalid');
 const absent=migrated(58);
 assert.equal(await code(Store.publishEvent({DB:d1Standin(absent)},slot())),'event_authority_legacy','a database below the marker migration is the legacy route: the D1 publisher refuses');
 const odd=migratedD1();exec(odd,"CREATE VIEW event_other AS SELECT 1 AS x; UPDATE schema_contract SET version=version;");
 assert.equal((await Store.publishEvent({DB:d1Standin(odd)},slot())).outcome,'published','an unrelated object is not a fault');
}
function witnessWorldOn(file){const env={DB:d1Standin(file)};exec(file,"CREATE TABLE witness (id TEXT PRIMARY KEY, state TEXT NOT NULL, acks INTEGER NOT NULL DEFAULT 0); INSERT INTO witness (id,state) VALUES ('wa','pending')");return {env,ack:id=>env.DB.prepare("UPDATE witness SET state='delivered', acks=acks+1 WHERE id=?").bind(id),read:id=>sql(file,`SELECT state,acks FROM witness WHERE id='${id}'`)[0]};}

console.log('event record publisher ok');

// ---- Re-review P1.2: different admissible bodies racing on first visibility are classified against the visible row ---------------------
{
 const hour=(phase,sources=[])=>({id:'discovery-hour-20261205-2026120510',type:'discovery',occurredAt:AT,phase,details:{kind:phase==='report_failed'?'report_failed':'hour',phase},sources});
 // A read absence for the FINAL report; B publishes the notice first. Sequentially that is a legal mutation, not a conflict.
 const w=witnessWorld();
 const a=await Store.publishEvent(interleave(w.env,()=>Store.publishEvent(w.env,hour('report_failed'))),hour('final'),{witness:[w.ack('wa')]});
 assert.equal(a.outcome,'mutated');assert.equal(a.rev,1);assert.equal(a.seq,1,'one announcement: the notice kept its seq');
 assert.equal(count(w.file,'event_record'),1);assert.deepEqual(w.read('wa'),{state:'delivered',acks:1});
 // The converse: A read absence for the NOTICE while B publishes the final. The notice is a stale outcome: settled, acknowledged once.
 const w2=witnessWorld();
 const b=await Store.publishEvent(interleave(w2.env,()=>Store.publishEvent(w2.env,hour('final'))),hour('report_failed'),{witness:[w2.ack('wa')]});
 assert.equal(b.outcome,'settled');assert.equal(sql(w2.file,'SELECT phase FROM event_record')[0].phase,'final');
 assert.equal(count(w2.file,'event_record'),1);assert.deepEqual(w2.read('wa'),{state:'delivered',acks:1});
 // A GENUINE conflict stays one, its witness is not flipped, and nothing is announced twice.
 const w3=witnessWorld();
 assert.equal(await code(Store.publishEvent(interleave(w3.env,()=>Store.publishEvent(w3.env,{...hour('final'),occurredAt:'2026-12-05T09:00:00.000Z'})),hour('provisional'),{witness:[w3.ack('wa')]})),'event_identity_conflict');
 assert.equal(count(w3.file,'event_record'),1);assert.deepEqual(w3.read('wa'),{state:'pending',acks:0});
 // A first watchlist admission racing its legitimate rating fill, both directions.
 const filled=slot({refs:slot().refs.map(ref=>ref.role==='removed'?{...ref,rating:4,ratingObservedAt:'2026-12-05T12:00:00.000Z'}:ref)});
 const w4=witnessWorld();
 const c=await Store.publishEvent(interleave(w4.env,()=>Store.publishEvent(w4.env,slot())),filled,{witness:[w4.ack('wa')]});
 assert.equal(c.outcome,'mutated');assert.equal(sql(w4.file,"SELECT rating FROM event_ref WHERE role='removed'")[0].rating,4);assert.deepEqual(w4.read('wa'),{state:'delivered',acks:1});
 const w5=witnessWorld();
 const d=await Store.publishEvent(interleave(w5.env,()=>Store.publishEvent(w5.env,filled)),slot(),{witness:[w5.ack('wa')]});
 assert.equal(d.outcome,'settled','an admission without the fill that lost to the filled one is settled');assert.equal(count(w5.file,'event_record'),1);
}

// ---- Re-review P1.3: typed source relationships coexist with the Discovery mutation ------------------------------------------------------
{
 const sources=[{kind:'writer',ord:0,ref:'discovery-workflow'},{kind:'hour',ord:0,ref:'2026120510'}];
 const hour=(phase,srcs=sources)=>({id:'discovery-hour-20261205-2026120510',type:'discovery',occurredAt:AT,phase,details:{kind:phase==='report_failed'?'report_failed':'hour',phase},sources:srcs});
 const w=witnessWorld();
 assert.equal((await Store.publishEvent(w.env,hour('report_failed'))).outcome,'published');
 assert.equal(count(w.file,'event_source'),2);
 const up=await Store.publishEvent(w.env,hour('final'),{witness:[w.ack('wa')]});
 assert.equal(up.outcome,'mutated');assert.equal(up.rev,1);assert.equal(count(w.file,'event_source'),2,'the frozen relationships are kept');
 const read=await Store.readEvent(w.env,hour('final').id);
 assert.deepEqual(read.sources.map(row=>row.ref).sort(),['2026120510','discovery-workflow'],'the revision digest preserves the sources');
 assert.equal((await Store.publishEvent(w.env,hour('final'))).outcome,'replayed','the final replays against its own digest, sources included');
 assert.equal((await Store.publishEvent(w.env,hour('provisional'))).outcome,'settled','a stale provisional with the same sources is settled');
 // Changed identity or relationships stay conflicts: other keys, a dropped set, an added one.
 const other=[{kind:'writer',ord:0,ref:'another-writer'},sources[1]];
 assert.equal(await code(Store.publishEvent(w.env,hour('final',other))),'event_identity_conflict');
 assert.equal(await code(Store.publishEvent(w.env,hour('final',[]))),'event_identity_conflict');
 const w2=world();
 await Store.publishEvent(w2.env,hour('report_failed',[]));
 assert.equal(await code(Store.publishEvent(w2.env,hour('final'))),'event_identity_conflict','sources cannot be added by a transition');
 // The report with no sources still mutates exactly as before; start/resumed (no phase) stay immutable.
 assert.equal((await Store.publishEvent(w2.env,hour('final',[]))).outcome,'mutated');
 await Store.publishEvent(w2.env,{id:'discovery-start-1',type:'discovery',occurredAt:AT,details:{kind:'start'},sources});
 assert.equal(await code(Store.publishEvent(w2.env,{id:'discovery-start-1',type:'discovery',occurredAt:AT,phase:'final',details:{kind:'start'},sources})),'event_identity_conflict');
}
