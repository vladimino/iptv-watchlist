// AIR-776: the shared D1 Event publisher (src/event-record-store.js) on the REAL migrations 0001..0059, offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';

const exec=(file,text)=>{const result=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const world=()=>{const file=migrated();return {file,env:{DB:d1Standin(file)}};};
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
 const spy={DB:{prepare:file=>env.DB.prepare(file),batch:async list=>{sizes.push(list.length);return env.DB.batch(list);}}};
 await Store.publishEvent(spy,many);
 assert.deepEqual(sizes,[1+Math.ceil(30/Store.REFS_PER_STATEMENT)+1],'parent, ceil(30/7) child statements and the alias key are one batch');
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
 assert.equal((await Store.publishEvent(env,{...direct,occurredAt:'2026-12-05T11:00:01.000Z',details:{kind:'hour',z:1}})).outcome,'settled','anything over a final is a settled no-op (ADR 0240 decision 4)');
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
console.log('event record publisher ok');
